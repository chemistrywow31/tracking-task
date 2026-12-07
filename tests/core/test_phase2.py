import json
import runpy
import tempfile
import unittest
from pathlib import Path
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

HERE = Path(__file__).resolve().parents[1]
core = load('track')


class PhaseTwo(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = core['connect'](self.root / 'task.db')
        self.addCleanup(self.db.close)

    def add(self, key, project='paper', state='blocked'):
        self.db.execute("""INSERT INTO task(id,title,project,state,driver,next_action,last_action,last_at,check_at)
            VALUES (?,?,?,?,'dispatcher','待核對：fixture','fixture',100,100)""",(key,key,project,state))

    def test_spread(self):
        self.add('a')
        self.add('b')
        self.add('c','atlas')
        self.db.execute("UPDATE task SET priority=0 WHERE id='b'")
        args = core['parser']().parse_args(['recheck-spread','--batch','2','--start','2026-12-07T09:00:00+08:00','--dry-run'])
        schedule = core['recheck_spread'](self.db,args)
        self.assertEqual([x['tasks'] for x in schedule],[['c','b'],['a']])
        self.assertEqual(self.db.execute('SELECT max(check_at) FROM task').fetchone()[0],100)
        args.dry_run = False
        core['recheck_spread'](self.db,args)
        changes = self.db.total_changes
        self.assertEqual(schedule,core['recheck_spread'](self.db,args))
        self.assertEqual(changes,self.db.total_changes)

    def test_sender_config_and_retry(self):
        import hashlib
        import hmac
        import os
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread
        from unittest.mock import patch
        delivery = load('delivery')
        requests = []

        class Receiver(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers['Content-Length']))
                requests.append((body,self.headers['X-Tracker-Signature']))
                self.send_response(503 if len(requests)==1 else 204)
                self.end_headers()

            def log_message(self,*args):
                pass

        with HTTPServer(('127.0.0.1',0),Receiver) as server, patch.dict(os.environ,HOME=str(self.root)):
            thread=Thread(target=server.serve_forever)
            thread.start()
            try:
                path=self.root/'.config/tt/webhook.env'
                path.parent.mkdir(parents=True)
                with self.assertRaises(FileNotFoundError):
                    delivery['settings']()
                path.write_text('GG_TRACKING_WEBHOOK_URL=http://127.0.0.1:'+str(server.server_port)+'/\nGG_TRACKING_WEBHOOK_SECRET=fixture\n')
                path.chmod(0o644)
                with self.assertRaises(ValueError):
                    delivery['settings']()
                path.chmod(0o600)
                config=delivery['settings']()
                send=lambda now: delivery['post'](self.db,core,config,now)
                send(100)
                self.assertEqual(requests,[])
                self.add('t',state='ready')
                with self.assertRaises(ValueError):
                    send(200)
                send(201)
                self.assertEqual(len(requests),1)
                send(501)
                self.assertEqual(len(requests),2)
                first,second=[json.loads(body) for body,_ in requests]
                self.assertEqual(first['items'],second['items'])
                for body,signature in requests:
                    self.assertEqual(signature,'sha256='+hmac.new(b'fixture',body,hashlib.sha256).hexdigest())
                self.assertEqual(self.db.execute('SELECT delivery,attempts FROM wake').fetchone()[:],('leased',2))
            finally:
                server.shutdown()
                thread.join()

    def test_reply_keys_and_timeout(self):
        def command(args,now=100):
            with core['transaction'](self.db):
                return core['handle_command'](self.db,core['parser']().parse_args(args.split()),now)
        for key,project in [('a','paper'),('b','review_gate')]:
            self.add(key,project)
            command(f'open-card --task {key} --card card-{key} --scope push --expect-rev 1')
        command('claim',14600)
        self.assertEqual(core['one'](self.db,'b')['state'],'blocked')
        for key in ('a','b'):
            args=f'card-reply --reply r1 --card card-{key} --choice skip'
            command(args,14601)
            rev=core['one'](self.db,key)['rev']
            command(args,14602)
            self.assertEqual(core['one'](self.db,key)['rev'],rev)
        self.assertEqual(self.db.execute("SELECT count(*) FROM card WHERE answer='pause'").fetchone()[0],2)

    def test_strict_status_and_stall(self):
        self.add('t',state='running')
        self.db.execute("UPDATE task SET term='term-t',run_id='t1',check_at=7400")
        data=dict(ts='1970-01-01T00:05:00+00:00',handle='term-t',run_id='t1',eid='h-0123456789ab')
        core['consume'](self.db,dict(data,state='stall-20m'),'hook-19700101.jsonl')
        self.assertEqual(core['one'](self.db,'t')['check_at'],300)
        for line in ('DONE t pending review','SAVED t eventually','READY-LOCAL t pending'):
            core['consume'](self.db,dict(data,hook='Stop',kw_lines=[line]),'hook-19700101.jsonl')
        self.assertEqual(core['one'](self.db,'t')['last_at'],100)
        for hook in ('Stop','SubagentStop'):
            core['consume'](self.db,dict(data,hook=hook,kw_lines=['DONE t PR#1 abc1234']),'hook-19700101.jsonl')
        self.assertEqual(core['one'](self.db,'t')['state'],'review')
        self.assertEqual(self.db.execute("SELECT evidence_ref FROM event WHERE kind='DONE'").fetchall()[0][0],data['eid'])
        self.assertEqual(self.db.execute("SELECT count(*) FROM event WHERE kind='DONE'").fetchone()[0],1)

    def test_shadow_preserves_live_state_and_compares_receipts(self):
        shadow=load('shadow')
        module=load('reconcile')
        watch=self.root/'watch'
        (watch/'events').mkdir(parents=True)
        (watch/'ledger').mkdir()
        (watch/'ledger/dispatch.jsonl').touch()
        self.add('sample',state='ready')
        before=list(self.db.iterdump())
        for at in [100,220]:
            shadow['poll'](module,self.root/'task.db',watch,at)
        self.assertEqual(before,list(self.db.iterdump()))
        directory=self.root/'shadow'
        self.assertEqual(len((directory/'batches.jsonl').read_text().splitlines()),1)
        (directory/'legacy.jsonl').write_text(json.dumps(dict(at=90,items=[dict(task='sample',reason='ready')]))+'\n')
        self.assertEqual(shadow['compare'](directory,'1970-01-01')[0]['delay_s'],10)
