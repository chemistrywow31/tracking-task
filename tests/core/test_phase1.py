import datetime as dt
import json
import runpy
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

core=load('track')


class RegisterTest(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.path=self.root/'tasks.db'
        self.db=core['connect'](self.path)
        self.addCleanup(self.db.close)
        self.watch=self.root/'watch'
        (self.watch/'ledger').mkdir(parents=True)
        (self.watch/'events').mkdir()
        (self.watch/'ledger/dispatch.jsonl').touch()
        self.log=self.watch/'events/hook-20261206.jsonl'

    def task(self,key,state,project='demo'):
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,last_at,check_at)
                           VALUES (?,?,?,?,?,?,?,?,?,100,100)""",(key,project,key,state,'dispatcher','term-'+key,key+'-r1','確認','fixture'))

    def cli(self,name,*args):
        return subprocess.run([str(BIN/name),'--db',str(self.path),'--watch',str(self.watch),*args],capture_output=True)

    def command(self,*args,now=200):
        a=core['parser']().parse_args(args)
        with core['transaction'](self.db):
            return core['handle_command'](self.db,a,now)

    def event(self,key,kind,at,hook='Stop',bg=0,session='s'):
        return dict(hook=hook,ts=dt.datetime.fromtimestamp(at,dt.timezone.utc).isoformat(),
                    eid=str(at)+hook,handle='term-'+key,session=session,extra=dict(bg=bg),
                    kw_lines=[kind+' '+key+(' abc1234' if kind=='READY-LOCAL' else '')])

    def apply(self,data):
        with core['transaction'](self.db):
            core['consume'](self.db,data,self.log.name)

    def test_merge_orders_and_replay(self):
        receipt_check=patch.dict(core['handle_command'].__globals__,verify_merge=lambda project,sha:None)
        receipt_check.start()
        self.addCleanup(receipt_check.stop)
        for order in ('merge-first','ready-first'):
            b,c,pr,fix=[order+s for s in ('-6b','-6c','-pr','-89')]
            for key in (b,c):
                self.task(key,'running')
            for key in (pr,fix):
                self.task(key,'waiting')
                self.db.execute('INSERT INTO dep VALUES (?,?,?,?)',(key,b,'MERGED',b+'-r1'))
            self.db.execute('INSERT INTO dep VALUES (?,?,?,?)',(pr,c,'READY-LOCAL',c+'-r1'))
            merge=lambda:self.command('merged','--task',b,'--expect-rev','1','--scope',b+'-r1','--branch','main','--evidence',order)
            ready=lambda:self.apply(self.event(c,'READY-LOCAL',200))
            first,second=(merge,ready) if order=='merge-first' else (ready,merge)
            first()
            self.assertEqual(core['one'](self.db,pr)['state'],'waiting')
            second()
            merge()
            ready()
            self.apply(self.event(c,'DONE',190))
            self.assertEqual(core['one'](self.db,c)['last_action'],'READY-LOCAL')
            self.assertEqual(core['one'](self.db,pr)['state'],'ready')
            batch=self.command('claim')
            self.assertEqual({r['task'] for r in batch if r['reason']=='ready'},{fix,pr})
            self.assertFalse(self.command('claim'))

    def test_interrupted_dispatch_and_competing_receipts(self):
        self.task('a','ready')
        args=('dispatch','--task','a','--expect-rev','1','--request','round-1')
        self.command(*args)
        self.assertEqual(self.command(*args)['state'],'claiming')
        self.assertEqual(self.command('claim',now=501)[0]['reason'],'claiming')
        def receipt(term):
            return self.cli('track','receipt','--task','a','--request','round-1','--expect-rev','2','--term',term,'--session','new')
        self.db.execute("UPDATE task SET term=NULL WHERE id='a'")
        with ThreadPoolExecutor(2) as pool:
            results=sorted(pool.map(receipt,['x','y']),key=lambda r:r.returncode)
        self.assertEqual([r.returncode for r in results],[0,5])
        self.assertIn(b'task revision changed',results[1].stdout+results[1].stderr)
        t=core['one'](self.db,'a')
        self.assertEqual(t['state'],'running')
        self.assertIn(t['term'],('x','y'))
        self.apply(self.event('a','DONE',210,session='old'))
        self.assertEqual(core['one'](self.db,'a')['state'],'running')

    def test_saved_while_busy_and_duplicates(self):
        self.task('a','running')
        self.apply(self.event('a','SAVED',200,bg=1))
        self.apply(self.event('a','SAVED',201,hook='SubagentStop',bg=1))
        self.assertFalse(self.command('claim',now=999))
        self.assertEqual(self.db.execute("SELECT count(*) FROM event WHERE kind='SAVED'").fetchone()[0],1)
        self.apply(self.event('a','SAVED',1000))
        self.assertEqual(self.command('claim',now=1001)[0]['reason'],'verify-handoff')
        self.assertFalse(self.command('claim',now=1002))

    def test_empty_stdout_and_failed_poll(self):
        result=self.cli('event-source')
        self.assertEqual((result.returncode,result.stdout,result.stderr),(0,b'',b''))
        self.log.write_text('{bad}\n')
        result=self.cli('event-source')
        self.assertNotEqual(result.returncode,0)
        self.assertTrue(result.stderr)
        self.assertFalse(result.stdout)

    def test_partial_line_then_replay_and_old_scope(self):
        self.task('a','running')
        self.db.execute('UPDATE task SET baseline=250')
        raw=json.dumps(self.event('a','DONE',200)).encode()
        self.log.write_bytes(raw)
        self.assertEqual(self.cli('track','ingest-ledger').returncode,0)
        self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0],0)
        self.log.write_bytes(raw+b'\n'+raw+b'\n')
        self.assertEqual(self.cli('track','ingest-ledger').returncode,0)
        self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0],1)
        self.assertEqual(core['one'](self.db,'a')['state'],'running')

    def test_lease_batch_limit_and_project_rotation(self):
        for i in range(14):
            self.task(str(i),'ready','p'+str(i).zfill(2))
        first=self.command('claim')
        second=self.command('claim')
        self.assertEqual((len(first),len(second)),(10,4))
        self.assertEqual(set(first[0]),{'batch','task','project','rev','reason','next','evidence'})
        self.assertFalse(self.command('claim',now=499))
        self.assertEqual(len(self.command('claim',now=501)),10)

    def test_card_deadline_and_skip(self):
        self.task('a','blocked','review_gate')
        self.command('open-card','--task','a','--expect-rev','1','--card','c','--scope','push-r1')
        self.assertFalse(self.command('claim',now=200+14399))
        self.assertEqual(self.command('claim',now=200+14400)[0]['reason'],'card-overdue')
        self.command('card-reply','--card','c','--choice','skip','--reply','reply-1')
        self.assertEqual(core['one'](self.db,'a')['state'],'blocked')
        self.assertEqual(self.db.execute('SELECT answer FROM card').fetchone()[0],'pause')

    def test_import_and_source_drift(self):
        m=load('import-existing')
        inv=m['Inventory']()
        src='briefs/demo/followups.md'
        for i in (1,2):
            inv.add(src,'sample/'+str(i),'- (a) 合成樣本 '+str(i),'demo-item-'+str(i),'合成樣本 '+str(i),'demo')
        inv.edge('demo-item-2','demo-item-1')
        inv.files[src]=m['fingerprint']('## 樣本\n- (a) 合成樣本\n')
        with core['transaction'](self.db):
            self.assertGreater(m['load'](self.db,inv,200),0)
            self.assertEqual(m['load'](self.db,inv,201),0)
            src=next(iter(inv.files))
            inv.files[src]='changed'
            m['difference'](self.db,inv,202)
            m['difference'](self.db,inv,203)
        self.assertEqual(self.db.execute("SELECT count(*) FROM task WHERE last_action='來源差異'").fetchone()[0],1)
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(),[])

    def test_scan_files_replaces_invalid_utf8(self):
        m=load('import-existing')
        base=self.root.resolve()/'src'
        base.mkdir()
        valid=base/'valid.md'
        valid.write_text('合法 UTF-8 內容\n',encoding='utf-8')
        bad=base/'bad.md'
        bad.write_bytes(b'prefix \x80 suffix\n')
        sources={'roots':[('src/',str(base))],'files':['src/valid.md','src/bad.md']}
        with patch.dict(m['paths'].profile,{'sources':sources}):
            snap=m['scan_files'](200)
        self.assertEqual(snap.files['src/valid.md'],m['fingerprint']('合法 UTF-8 內容\n'))
        self.assertEqual(snap.files['src/bad.md'],m['fingerprint']('prefix \ufffd suffix\n'))

    def test_saved_handoff_requires_idle_and_unchanged_file(self):
        folder=self.root/'briefs/demo'
        folder.mkdir(parents=True)
        handoff=folder/'handoff-a.md'
        handoff.write_text('handoff version 1')
        self.task('a','running')
        with patch.dict(core['consume'].__globals__,ROOT=self.root):
            self.apply(self.event('a','SAVED',200))
            self.assertFalse(self.command('claim',now=200))
            idle=self.event('a','',220,hook='Notification')
            idle['extra']={'notification_type':'idle_prompt'}
            self.apply(idle)
            self.assertEqual(self.command('claim',now=220)[0]['reason'],'resume')
            handoff.write_text('handoff version 2')
            self.assertFalse(self.command('claim',now=221))
            self.apply(self.event('a','',230,hook='UserPromptSubmit'))
            self.assertEqual(core['one'](self.db,'a')['term_idle'],0)

    def test_ack_needs_matching_action_and_batch(self):
        self.task('a','ready')
        row=self.command('claim')[0]
        args=('ack','--task','a','--batch',row['batch'],'--result','dispatch-recorded')
        with self.assertRaises(ValueError):
            self.command(*args)
        self.command('dispatch','--task','a','--request','req-a','--expect-rev','1')
        self.command(*args)
        self.command(*args)
        self.assertEqual(self.db.execute('SELECT delivery FROM wake').fetchone()[0],'acked')

    def test_approval_scope_and_single_use(self):
        self.task('a','blocked','review_gate')
        self.command('open-card','--task','a','--expect-rev','1','--card','c','--scope','push-r1')
        self.command('card-reply','--card','c','--choice','approve','--reply','rep')
        args=('use-card','--card','c','--task','a','--scope')
        with self.assertRaises(ValueError):
            self.command(*args,'push-r2')
        self.command(*args,'push-r1')
        with self.assertRaises(ValueError):
            self.command(*args,'push-r1')
