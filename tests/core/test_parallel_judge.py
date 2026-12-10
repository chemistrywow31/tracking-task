"""task-parallel external judgment (PR-4, spec §4 / §10 J01, J03, J04, J05 and one J06 case).
Temporary DB, synthetic profile and the offline fake adapter only; no real harness is registered."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from ttenv import BIN, load  # noqa: E402

core = load('track')
migrate = load('migrate')
FAKE = str(Path(__file__).resolve().parent/'fake_judge.py')
MARK = 'PRIVMARK7'


class JudgeTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.dump = self.dir/'dump'
        self.dump.mkdir()
        self.path = self.dir/'tasks.sqlite3'
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        (self.dir/'watch/ledger').mkdir(parents=True)
        (self.dir/'watch/ledger/dispatch.jsonl').touch()
        (self.dir/'watch/events').mkdir()
        self.profile('can')

    def profile(self, mode, auto=False, timeout=30, adapters=True):
        tp = {'domains': {'repo-a': {}}, 'resources': {'full-suite-queue': {'capacity': 1},
                                                       MARK.lower() + '-pool': {'capacity': 2}}}
        if adapters:
            tp['adapters'] = {'fake-offline': {'argv': [sys.executable, FAKE, mode, str(self.dump)], 'timeout': timeout}}
        if auto:
            tp.update(auto_unknown=True, auto_unknown_harness='fake-offline')
        f = self.dir/'local.json'
        f.write_text(json.dumps({'task_parallel': tp}))
        f.chmod(0o600)
        self.env = dict(os.environ, GG_TRACKING_PROFILE=str(f))

    def add(self, *ids, title='合成任務'):
        for task in ids:
            self.db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at)
                VALUES (?,'demo',?,'ready','cc',?,'派開發','fixture',100,100)""", (task, title, task + '-r1'))

    def run_bin(self, name, *args):
        return subprocess.run([str(BIN/name), '--db', str(self.path), *args], capture_output=True, text=True, env=self.env)

    def track(self, *args):
        return self.run_bin('track', 'parallel', *args)

    def ok(self, r):
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def scope(self, task, pattern, resources=()):
        f = self.dir/'edit.json'
        f.write_text(json.dumps({'revision': 0, 'depends_known': True,
                                 'touches': [{'kind': 'path', 'domain': 'repo-a', 'pattern': pattern}],
                                 'resources': list(resources)}))
        self.ok(self.track('edit', task, '--file', str(f)))

    def dumps(self):
        return [json.loads(p.read_text()) for p in sorted(self.dump.iterdir())]

    def facts(self):
        return (self.db.execute('SELECT id,state,rev FROM task ORDER BY id').fetchall(),
                self.db.execute('SELECT * FROM wake ORDER BY task_id').fetchall())

    def test_without_003_refused_and_auto_poll_is_inert(self):
        self.add('a')
        r = self.track('judge', '--by', 'fake-offline', '--task', 'a')
        self.assertEqual((r.returncode, json.loads(r.stderr)['error']), (4, 'task_parallel_unavailable'))
        self.profile('can', auto=True)
        self.assertEqual(self.run_bin('reconcile', '--watch', str(self.dir/'watch')).returncode, 0)
        self.assertEqual(self.dumps(), [])
        self.assertEqual(self.ok(self.run_bin('track', 'parallel', 'show', 'a'))['id'], 'a')

    def test_j01_fake_adapter_round_trip(self):
        self.add('a', 'b')
        migrate['ensure_task_parallel'](self.path)
        self.scope('a', 'src/a.py')
        self.scope('b', 'src/b.py')
        before = self.facts()
        req = self.ok(self.track('judge', '--by', 'fake-offline', '--task', 'a'))
        self.assertEqual((req['status'], req['attempt'], req['targets'], req['created']), ('queued', 1, ['a'], True))
        self.assertEqual(self.dumps(), [])  # queuing never starts a process
        done = self.ok(self.track('judge-work', '--once'))
        self.assertEqual(done['status'], 'succeeded')
        self.assertEqual({(j['task_id'], j['judged_by'], j['verdict']) for j in done['judgments']},
                         {('a', 'rule', 'can_parallel'), ('a', 'fake-offline', 'can_parallel')})
        sent = json.loads(self.dumps()[0]['stdin'])
        self.assertEqual((sent['schema_version'], sent['targets'], sorted(t['id'] for t in sent['tasks'])),
                         (1, ['T1'], ['T1', 'T2']))
        kinds = [r[0] for r in self.db.execute("SELECT kind FROM event WHERE source='track-parallel' ORDER BY kind")]
        self.assertEqual(kinds, ['parallel_requested', 'parallel_returned'])
        self.assertEqual(self.facts(), before)  # task state, rev and wakes untouched
        groups = self.ok(self.track('groups'))
        self.assertEqual(groups['tasks']['a']['external']['judged_by'], 'fake-offline')
        self.assertEqual(groups['tasks']['a']['effective']['verdict'], 'can_parallel')
        self.assertEqual(groups['disagreements'], [])

    def test_j03_auto_off_no_process_auto_on_once_per_snapshot(self):
        self.add('a')
        migrate['ensure_task_parallel'](self.path)
        self.assertEqual(self.run_bin('reconcile', '--watch', str(self.dir/'watch')).returncode, 0)
        self.assertEqual((self.dumps(), self.db.execute('SELECT count(*) FROM parallel_request').fetchone()[0]), ([], 0))
        self.profile('unknown', auto=True)
        self.ok(self.track('groups'))  # read-only listing never starts a process even with auto on
        self.assertEqual(self.dumps(), [])
        for _ in range(2):
            self.assertEqual(self.run_bin('reconcile', '--watch', str(self.dir/'watch')).returncode, 0)
        rows = self.db.execute('SELECT trigger_source,status FROM parallel_request').fetchall()
        self.assertEqual([tuple(r) for r in rows], [('auto', 'succeeded')])
        self.assertEqual(len(self.dumps()), 1)
        self.assertEqual(self.ok(self.track('groups'))['tasks']['a']['effective']['verdict'], 'unknown')

    def test_j04_timeout_keeps_rule_unknown_and_retry_adds_one_attempt(self):
        self.add('a')
        migrate['ensure_task_parallel'](self.path)
        self.profile('sleep', timeout=1)
        req = self.ok(self.track('judge', '--by', 'fake-offline', '--unknown'))
        done = self.ok(self.track('judge-work', '--once'))
        self.assertEqual((done['status'], done['error_code']), ('failed', 'timeout'))
        groups = self.ok(self.track('groups'))
        self.assertEqual([u['task_id'] for u in groups['unknown']], ['a'])
        again = self.ok(self.track('retry', req['request_id']))
        self.assertEqual((again['attempt'], again['status']), (2, 'queued'))
        r = self.track('retry', again['request_id'])
        self.assertEqual((r.returncode, json.loads(r.stderr)['error']), (4, 'retry_invalid'))
        self.assertEqual(self.db.execute('SELECT count(*) FROM parallel_request').fetchone()[0], 2)

    def test_j05_external_can_parallel_cannot_lift_overlap_and_manual_split(self):
        self.add('a', 'b', 'c')
        migrate['ensure_task_parallel'](self.path)
        self.scope('a', 'src/shared.py')
        self.scope('b', 'src/shared.py')
        self.scope('c', 'docs/')
        self.ok(self.track('judge', '--by', 'fake-offline', '--task', 'a'))
        self.assertEqual(self.ok(self.track('judge-work', '--once'))['status'], 'succeeded')
        groups = self.ok(self.track('groups'))
        self.assertTrue(any(c['tasks'] == ['a', 'b'] for c in groups['pair_conflicts']))
        self.assertFalse(any({'a', 'b'} <= set(g['members']) for g in groups['groups']))
        warn = [d for d in groups['disagreements'] if d['task_id'] == 'a']
        self.assertEqual([d['warning'] for d in warn], ['external_unproven'])
        self.assertEqual(groups['tasks']['a']['effective']['reason'][0]['peers'], ['c'])
        # A manual must_serial on a task that the rule grouped splits it off; it cannot be lifted back.
        member = next(g['members'] for g in groups['groups'] if len(g['members']) > 1)
        self.ok(self.track('judge', '--by', 'manual', '--task', member[0], '--verdict', 'must_serial',
                           '--reason', 'serial_policy'))
        after = self.ok(self.track('groups'))
        self.assertIn([member[0]], [g['members'] for g in after['groups']])
        self.assertEqual(after['tasks'][member[0]]['effective']['verdict'], 'must_serial')
        self.assertEqual(after['tasks'][member[0]]['manual']['verdict'], 'must_serial')

    def test_j06_stdin_argv_env_carry_no_private_marker(self):
        tid = MARK.lower() + '-task'
        self.add(tid, 'other-task-9', title=MARK + ' 合成標題')
        migrate['ensure_task_parallel'](self.path)
        self.scope(tid, MARK + '/**', [{'key': MARK.lower() + '-pool', 'mode': 'shared', 'units': 1}])
        self.ok(self.track('judge', '--by', 'fake-offline', '--task', tid))
        self.assertEqual(self.ok(self.track('judge-work', '--once'))['status'], 'succeeded')
        seen = json.dumps(self.dumps()[0])
        for secret in (MARK, MARK.lower(), str(self.path), self.env['GG_TRACKING_PROFILE'], 'other-task-9'):
            self.assertNotIn(secret, seen)
        # An unregistered harness is marked unavailable and starts nothing.
        req = self.ok(self.track('judge', '--by', 'not-registered', '--task', 'other-task-9'))
        self.assertEqual((req['status'], req['error_code']), ('unavailable', 'harness_unregistered'))
        self.assertEqual(len(self.dumps()), 1)


if __name__ == '__main__':
    unittest.main()
