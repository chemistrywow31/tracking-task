"""track add: main-flow tests (spec tt-track-add r2 §9). Temporary DB only."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from ttenv import BIN, load  # noqa: E402

core = load('track')


class TrackAddTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)/'tasks.sqlite3'
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)

    def add(self, task, *extra, project='demo', title='標題', state='ready', step='派開發 cc',
            segment='dev'):
        return subprocess.run([str(BIN/'track'), '--db', str(self.path), 'add', '--task', task,
                               '--project', project, '--title', title, '--state', state,
                               '--next-action', step, '--segment', segment, *extra], capture_output=True, text=True)

    def count(self, sql, *args):
        return self.db.execute(sql, args).fetchone()[0]

    def test_add_and_new_project_flag(self):
        r = self.add('demo-1')
        self.assertEqual(r.returncode, 4, r.stderr)
        self.assertEqual(json.loads(r.stderr)['error'], 'add_invalid')
        self.assertEqual(self.count('SELECT count(*) FROM task'), 0)
        r = self.add('demo-1', '--new-project')
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual((out['rev'], out['run_id'], out['parents']), (1, 'demo-1-r1', []))
        row = self.db.execute('SELECT * FROM task WHERE id=?', ('demo-1',)).fetchone()
        self.assertEqual((row['project'], row['title'], row['state'], row['next_action'], row['run_id'], row['rev']),
                         ('demo', '標題', 'ready', '派開發 cc', 'demo-1-r1', 1))
        self.assertEqual(self.count("SELECT count(*) FROM event WHERE source='track-add' AND kind='add' AND task_id='demo-1'"), 1)
        self.assertEqual(self.add('demo-2').returncode, 0)

    def test_existing_id_is_refused_and_untouched(self):
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,last_at,check_at)
                           VALUES ('old','demo','舊標題','running','cc','term-old','old-r1','確認','fixture',100,100)""")
        before = tuple(self.db.execute("SELECT * FROM task WHERE id='old'").fetchone())
        events = self.count('SELECT count(*) FROM event')
        r = self.add('old', title='改名')
        self.assertEqual(r.returncode, 5, r.stderr)
        self.assertEqual(r.stdout, '')
        err = json.loads(r.stderr)
        self.assertEqual(err['error'], 'task_exists')
        self.assertEqual(err['detail'], dict(id='old', project='demo', title='舊標題', state='running', rev=1,
                                             last_action='fixture'))
        self.assertEqual(tuple(self.db.execute("SELECT * FROM task WHERE id='old'").fetchone()), before)
        self.assertEqual(self.count('SELECT count(*) FROM event'), events)

    def test_waiting_with_parent_unlocks_on_merge(self):
        self.assertEqual(self.add('base', '--new-project').returncode, 0)
        r = self.add('child', '--parent', 'base', state='waiting')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)['parents'], ['base'])
        self.assertEqual(tuple(self.db.execute("SELECT * FROM dep WHERE child='child'").fetchone()),
                         ('child', 'base', 'MERGED', 'base-r1'))
        self.assertEqual(self.count("SELECT count(*) FROM unmet WHERE child='child'"), 1)
        with core['transaction'](self.db):
            core['milestone'](self.db, 'base', 'MERGED', 'base-r1', 300, 'abc1234')
        self.assertEqual(self.db.execute("SELECT state FROM task WHERE id='child'").fetchone()[0], 'ready')
        r = self.add('lonely', state='waiting')
        self.assertEqual(r.returncode, 4, r.stderr)
        self.assertEqual(self.count("SELECT count(*) FROM task WHERE id='lonely'"), 0)

    def test_missing_parent_rolls_back(self):
        self.assertEqual(self.add('base', '--new-project').returncode, 0)
        events = self.count('SELECT count(*) FROM event')
        r = self.add('orphan', '--parent', 'no-such', state='blocked')
        self.assertEqual(r.returncode, 4, r.stderr)
        self.assertEqual(json.loads(r.stderr)['error'], 'parent_missing')
        self.assertEqual(self.count("SELECT count(*) FROM task WHERE id='orphan'"), 0)
        self.assertEqual(self.count('SELECT count(*) FROM event'), events)


    def close(self, task):
        with core['transaction'](self.db):
            self.db.execute("UPDATE task SET state='closed',rev=rev+1 WHERE id=?", (task,))

    def assert_closed_parents_refused(self, result, closed):
        # Same rule as set-state waiting (refusewait): a closed parent never writes its milestone. Nothing is written.
        self.assertEqual(result.returncode, 4, result.stderr)
        self.assertEqual(result.stdout, '')
        err = json.loads(result.stderr.strip().splitlines()[-1])
        self.assertEqual(err['error'], 'add_invalid')
        self.assertIn('unlink', err['message'])
        self.assertIn('blocked', err['message'])
        self.assertEqual(err['detail']['closed_parents'], closed)
        self.assertEqual(self.count("SELECT count(*) FROM task WHERE id='child'"), 0)
        self.assertEqual(self.count("SELECT count(*) FROM dep WHERE child='child'"), 0)
        self.assertEqual(self.count("SELECT count(*) FROM event WHERE task_id='child'"), 0)

    def test_waiting_refused_when_only_parent_is_closed(self):
        self.assertEqual(self.add('base', '--new-project').returncode, 0)
        self.close('base')
        self.assert_closed_parents_refused(self.add('child', '--parent', 'base', state='waiting'), ['base'])

    def test_waiting_refused_when_both_parents_are_closed(self):
        self.assertEqual(self.add('base', '--new-project').returncode, 0)
        self.assertEqual(self.add('other').returncode, 0)
        self.close('base')
        self.close('other')
        r = self.add('child', '--parent', 'other', '--parent', 'base', state='waiting')
        self.assert_closed_parents_refused(r, ['base', 'other'])

    def test_waiting_allowed_while_one_parent_is_still_open(self):
        self.assertEqual(self.add('base', '--new-project').returncode, 0)
        self.assertEqual(self.add('other').returncode, 0)
        self.close('base')
        r = self.add('child', '--parent', 'base', '--parent', 'other', state='waiting')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.db.execute("SELECT state FROM task WHERE id='child'").fetchone()[0], 'waiting')
        self.assertEqual(self.count("SELECT count(*) FROM unmet WHERE child='child'"), 2)

    def test_closed_parent_allowed_for_blocked(self):
        # Only waiting depends on the parent clearing; blocked with a closed parent is still accepted.
        self.assertEqual(self.add('base', '--new-project').returncode, 0)
        self.close('base')
        self.assertEqual(self.add('child', '--parent', 'base', state='blocked').returncode, 0)

if __name__ == '__main__':
    unittest.main()
