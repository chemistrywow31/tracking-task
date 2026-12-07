from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import runpy
import tempfile
import unittest
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
fixture = runpy.run_path(str(FIXTURES/'make_fixture_db.py'))
store = fixture['store']


class StoreTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = fixture['make_fixture_db'](folder.name)
        self.db = store['connection'](self.path)
        self.addCleanup(self.db.close)
        self.seq = 0
        self.key = None
        self.rev = 0
        self.apply('create',project='toy',title='測試草稿')

    def apply(self,action,**values):
        values['request_id'] = str(uuid.uuid4())
        if self.key:
            values['expected_ui_rev'] = self.rev
        result = store['write'](self.path,self.key,action,values)
        replay = store['write'](self.path,self.key,action,values)
        self.assertEqual(result,replay)
        self.rev,self.key = result['ui_rev'],result['id']
        self.assertEqual(self.db.execute("SELECT count(*) FROM event WHERE source='ui'").fetchone()[0],self.rev)
        return result

    def ready(self,draft):
        return self.apply('draft/ready',body_hash=draft['body_hash'],draft_rev=draft['draft_rev'])

    def test_sensitive_and_lifecycle(self):
        d = self.apply('draft/save',body='a@sample.test\r\n0912-345-678\nsk-'+'x'*16+'\nhttps://sample.test/?%73ig=x')
        with self.assertRaises(store['Error']) as failure:
            self.ready(d)
        self.assertEqual([i['line'] for i in failure.exception.payload['issues']],[1,2,3,4])
        body = '虛構辨識句\n'
        d = self.apply('draft/save',body=body)
        self.ready(d)
        self.apply('draft/unready')
        self.ready(d)
        self.db.execute('DELETE FROM wake WHERE task_id=?',(self.key,))
        for _ in range(2):
            store['repair'](self.db,100)
        self.assertEqual(self.db.execute('SELECT count(*) FROM wake WHERE task_id=?',(self.key,)).fetchone()[0],1)
        self.db.execute("UPDATE wake SET delivery='leased',attempts=1,batch_id='toy' WHERE task_id=?",(self.key,))
        with self.assertRaises(store['Error']):
            self.apply('draft/unready')
        self.apply('draft/ack',version=1)
        self.apply('draft/ack',version=1)
        self.apply('draft/save',body='另一稿')
        self.assertEqual(self.ready(self.apply('draft/save',body=body))['status'],'consumed')
        self.assertEqual(self.ready(self.apply('draft/save',body='新版本'))['ready_version'],2)
        self.assertNotIn(body,str(store['read'](self.db)))
        self.assertNotIn(body,str([tuple(r) for r in self.db.execute('SELECT * FROM event')]))

    def test_move_pause_conflict(self):
        d = self.apply('priority',priority=0)
        self.apply('move',priority=0,before_id='LAB-05')
        self.apply('move',priority=0,before_id=None)
        self.apply('priority',priority=2)
        self.apply('pause')
        self.apply('resume')
        self.assertEqual(d['last_at'],store['read'](self.db,self.key)['last_at'])
        def compete(p):
            try:
                store['write'](self.path,self.key,'priority',dict(request_id=str(uuid.uuid4()),priority=p,expected_ui_rev=self.rev))
                return 200
            except store['Error'] as exc:
                return exc.status
        with ThreadPoolExecutor(2) as pool:
            self.assertCountEqual(pool.map(compete,[1,3]),[200,409])

    def test_busy_retry(self):
        values = dict(request_id=str(uuid.uuid4()),expected_ui_rev=self.rev)
        self.db.execute('BEGIN IMMEDIATE')
        with self.assertRaises(store['Error']) as failure:
            store['write'](self.path,self.key,'pause',values)
        self.assertEqual(failure.exception.status,503)
        self.db.rollback()
        self.assertTrue(store['write'](self.path,self.key,'pause',values)['paused'])
