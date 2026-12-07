"""Run the original cases with synthetic inventory sources."""
import contextlib
import importlib.util
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]


@contextlib.contextmanager
def isolated_sources(phase):
    """Run the original phase-one cases against a synthetic, profile-declared source set."""
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder).resolve()
        names = ['briefs/demo/followups.md','briefs/demo/demo-followups-plan.md','briefs/alpha/followups.md',
                 'briefs/beta/followups.md','coordinator/dispatch-sample.md']
        for name in names:
            path = root/name
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text('## 樣本\n- (a) 合成樣本\n')
        sources = dict(roots=[['',str(root)]],files=names)
        paths = phase.load('paths')
        original_open = Path.open
        def checked_open(path,*args,**kwargs):
            resolved = path.resolve()
            if not (resolved.is_relative_to(Path(tempfile.gettempdir()).resolve()) or resolved.is_relative_to(REPO)):
                raise AssertionError('unexpected source outside fixture')
            return original_open(path,*args,**kwargs)
        with patch.dict(paths['profile'],sources=sources), patch.dict(phase.core['consume'].__globals__,ROOT=root), \
             patch.object(Path,'open',checked_open):
            yield


class OriginalSuite(unittest.TestSuite):
    def run(self,result,debug=False):
        spec = importlib.util.spec_from_file_location('tracker_phase_one', HERE/'test_phase1.py')
        phase = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(phase)
        with isolated_sources(phase):
            return unittest.defaultTestLoader.loadTestsFromModule(phase).run(result,debug)


import json
import sqlite3
import subprocess
import time
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401
from concurrent.futures import ThreadPoolExecutor

core = load('track')


class Integration(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.path = root/'tasks.db'
        self.watch = root/'watch'
        (self.watch/'events').mkdir(parents=True)
        (self.watch/'ledger').mkdir()
        (self.watch/'ledger/dispatch.jsonl').touch()
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        self.key = None

    def cli(self, program, *args, ok=True):
        result = subprocess.run([str(BIN/program),'--db',str(self.path),'--watch',str(self.watch),*args],
                                cwd='/',capture_output=True,timeout=8)
        self.assertEqual(result.returncode==0,ok,result.stderr)
        return result.stdout

    def task(self,key,state='ready'):
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
            VALUES (?,'paper','紙船',?,'dispatcher','試航','fixture',1,1)""",(key,state))

    def draft(self,action,**fields):
        data = dict(request_id=str(uuid.uuid4()),**fields)
        if self.key:
            data['expected_ui_rev'] = core['one'](self.db,self.key)['ui_rev']
        result = core['ui']['write'](self.path,self.key,action,data)
        self.key = result['id']
        return result

    def ready(self,body):
        d=self.draft('draft/save',body=body)
        return self.draft('draft/ready',draft_rev=d['draft_rev'],body_hash=d['body_hash'])

    def test_delivery(self):
        self.draft('create',project='atlas',title='試航記錄')
        self.cli('track','pause',self.key)
        body = '合成草稿全文'
        draft = self.ready(body)
        self.db.execute("DELETE FROM wake WHERE reason='DRAFT_READY'")
        for _ in range(2):
            self.cli('reconcile')
        with ThreadPoolExecutor(2) as pool:
            batches = list(pool.map(lambda _:self.cli('event-source'),range(2)))
        self.assertEqual(sum(bool(b) for b in batches),1)
        row, = json.loads(next(b for b in batches if b))
        self.assertEqual(set(row),{'batch','project','task','reason','next','evidence','rev'})
        self.assertEqual((row['reason'],row['next'],row['evidence']),('DRAFT_READY','track draft show '+self.key,
                                                                  'draft:v1 sha256:'+draft['body_hash'][:12]))
        self.assertEqual(self.cli('event-source'),b'')
        got = json.loads(self.cli('track','draft','show',self.key))
        self.assertEqual((got['body'],got['ready_version'],got['body_hash']),(body,1,draft['body_hash']))
        self.assertNotIn('body',json.loads(self.cli('track','draft','list'))[0])
        with self.assertRaises(core['ui']['Error']):
            self.draft('draft/unready')
        self.cli('track','draft','ack',self.key,'--version','2',ok=False)
        self.db.execute("UPDATE wake SET lease_until=0,retry_at=0")
        self.assertEqual(json.loads(self.cli('event-source'))[0]['evidence'],row['evidence'])
        for _ in range(2):
            self.cli('track','draft','ack',self.key,'--version','1')
        self.assertEqual(self.cli('event-source'),b'')
        self.draft('draft/save',body='新版')
        self.assertEqual(self.ready(body)['status'],'consumed')
        self.assertEqual(self.cli('event-source'),b'')
        self.assertEqual(self.ready('新版')['ready_version'],2)

    def test_pause_and_order(self):
        for key,state in [('a','ready'),('b','ready'),('saved','saved'),('blocked','blocked'),
                          ('draft','draft'),('review','review'),('card','decision'),('reply','closed')]:
            self.task(key,state)
        self.db.execute("UPDATE task SET last_action='card-reply' WHERE id='reply'")
        self.db.execute("""INSERT INTO card VALUES ('c','card','s','q','[]','a','r','f','open',NULL,1,1,NULL)""")
        core['refresh'](self.db,9000)
        self.cli('track','priority','a','0')
        self.cli('track','priority','b','3')
        self.db.execute("UPDATE wake SET retry_at=0 WHERE task_id='b'")
        for key in ('saved','blocked','draft','review','card','reply'):
            self.cli('track','pause',key)
        rows=core['claim'](self.db,9001)
        self.assertEqual([r['task'] for r in rows],['a','b'])
        self.cli('track','pause','a')
        self.cli('track','dispatch','--task','a','--expect-rev','1','--request','req',ok=False)
        self.assertFalse(core['claim'](self.db,9400)[0]['task']=='a')
        self.assertEqual(core['one'](self.db,'a')['rev'],1)
        self.assertEqual(core['one'](self.db,'a')['last_at'],1)
        self.db.execute("UPDATE wake SET delivery='acked' WHERE task_id='b'")
        self.cli('track','resume','a')
        self.assertEqual([r['task'] for r in core['claim'](self.db,9800)],['a'])
        for n in (2,3,5):
            self.assertFalse(core['query'](self.db,n,9800))
        self.assertFalse(self.db.execute("SELECT 1 FROM wake WHERE delivery='obsolete' AND task_id='saved'").fetchone())

    def test_audit_and_ack_isolation(self):
        self.draft('create',project='paper',title='紙船')
        self.ready('試航內容')
        self.db.execute("UPDATE task SET state='review' WHERE id=?",(self.key,))
        queued=json.loads(self.cli('event-source'))
        self.assertCountEqual([r['reason'] for r in queued],['review','DRAFT_READY'])
        batch=queued[0]['batch']
        now=int(time.time())
        for source in ('ui','track-ui'):
            self.db.execute("INSERT INTO event VALUES (?,?,?,NULL,'reviewed',?,?,'v1')",(source,'spoof',self.key,now,now))
        ack=('ack','--batch',batch,'--task',self.key,'--result','reviewed-recorded')
        self.cli('track',*ack,ok=False)
        self.cli('track','note','--task',self.key,'--expect-rev','1','--kind','reviewed','--evidence','ok')
        self.cli('track',*ack)
        self.assertEqual(self.db.execute("SELECT delivery FROM wake WHERE reason='DRAFT_READY'").fetchone()[0],'leased')
        self.cli('track','draft','ack',self.key,'--version','1')
        self.assertEqual(self.cli('event-source'),b'')
        self.assertEqual(self.db.execute('SELECT count(*) FROM milestone').fetchone()[0],0)

    def test_withdraw_claim_race(self):
        self.draft('create',project='paper',title='試作')
        d = self.ready('第一次試航')
        with ThreadPoolExecutor(2) as pool:
            poll = pool.submit(self.cli,'event-source')
            withdraw = pool.submit(core['ui']['write'],self.path,self.key,'draft/unready',
                                   dict(request_id=str(uuid.uuid4()),expected_ui_rev=d['ui_rev']))
            claimed = bool(poll.result())
            if claimed:
                with self.assertRaises(core['ui']['Error']) as outcome:
                    withdraw.result()
                self.assertEqual(outcome.exception.status,409)
            else:
                self.assertEqual(withdraw.result()['status'],'editing')
                self.assertEqual(self.cli('event-source'),b'')
                self.assertEqual(self.ready('第一次試航')['ready_version'],1)
            self.assertEqual(self.db.execute("SELECT count(*) FROM wake WHERE reason='DRAFT_READY'").fetchone()[0],1)

    def test_readonly_preview(self):
        self.task('paper')
        self.cli('reconcile')
        before=list(self.db.iterdump())
        self.assertEqual(json.loads(self.cli('event-source','--readonly'))[0]['task'],'paper')
        self.assertEqual(list(self.db.iterdump()),before)


def load_tests(loader, tests, pattern):
    suite=unittest.TestSuite()
    suite.addTests(tests)
    suite.addTest(OriginalSuite())
    return suite
