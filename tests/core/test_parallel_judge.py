"""task-parallel external judgment (PR-4, spec §4 / §10 J01, J03, J04, J05 and one J06 case).
Temporary DB, synthetic profile and the offline fake adapter only; no real harness is registered."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from ttenv import BIN, load  # noqa: E402

core = load('track')
migrate = load('migrate')
reconcile = load('reconcile')
judges = vars(sys.modules['tt.parallel_judge'])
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


    # --- F-1: timeout kills the whole process group, reconcile runs judgments on a bounded worker -------

    def adapter(self, mode, timeout):
        return {'argv': [sys.executable, FAKE, mode, str(self.dump)], 'cwd': None, 'timeout': timeout}

    def wire(self):
        return json.dumps({'request_id': 'r1', 'context': 'c1', 'tasks': [{'id': 'T1'}, {'id': 'T2'}],
                           'targets': ['T1']}).encode()

    def gone(self, pid, within=2.0):
        end = time.monotonic() + within
        while time.monotonic() < end:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
            time.sleep(0.05)
        return False

    def test_f1_grandchild_holding_stdout_returns_within_three_seconds(self):
        start = time.monotonic()
        pidfile = self.dump/'grandchild.pid'
        try:
            out, error = judges['run_adapter'](self.adapter('grandchild', 1), self.wire())
            elapsed = time.monotonic() - start
            self.assertEqual((out, error), (None, 'timeout'))
            self.assertLessEqual(elapsed, 3.0)
            self.assertTrue(self.gone(int(pidfile.read_text())), 'grandchild survived the group kill')
        finally:
            if pidfile.exists():
                try:
                    os.kill(int(pidfile.read_text()), 9)  # cleanup: only the exact PID this test started
                except (ProcessLookupError, ValueError):
                    pass

    def test_f1_success_returns_answer(self):
        out, error = judges['run_adapter'](self.adapter('can', 10), self.wire())
        self.assertIsNone(error)
        self.assertEqual(json.loads(out)['results'][0]['verdict'], 'can_parallel')

    def test_f1_plain_timeout(self):
        start = time.monotonic()
        self.assertEqual(judges['run_adapter'](self.adapter('sleep', 1), self.wire()), (None, 'timeout'))
        self.assertLessEqual(time.monotonic() - start, 2.0)

    def test_f1_reconcile_judge_runs_in_background_and_drains(self):
        self.add('a')
        migrate['ensure_task_parallel'](self.path)
        config = {'auto_unknown': True, 'auto_unknown_harness': 'fake-offline',
                  'adapters': {'fake-offline': self.adapter('sleep', 1)}}
        worker = reconcile['WORKER']
        self.addCleanup(worker.drain, 5)
        start = time.monotonic()
        self.assertIsNone(reconcile['auto_judge'](self.db, int(time.time()), config))
        self.assertLess(time.monotonic() - start, 0.9)  # the poll does not wait on the adapter
        self.assertTrue(worker.busy())
        self.assertIsNone(reconcile['auto_judge'](self.db, int(time.time()), config))  # busy: only queues
        done = worker.drain(5)
        self.assertFalse(worker.busy())
        row = self.db.execute('SELECT request_id,status,error_code FROM parallel_request').fetchall()
        self.assertEqual([(r[0], r[1], r[2]) for r in row], [(done, 'failed', 'timeout')])

    def auto_sleep_request(self):
        self.add('a')
        migrate['ensure_task_parallel'](self.path)
        self.profile('sleep', auto=True, timeout=1)

    def statuses(self):
        return [tuple(r) for r in self.db.execute('SELECT trigger_source,status,error_code FROM parallel_request')]

    def test_f1_event_source_default_exit_waits_for_judgment(self):
        self.auto_sleep_request()
        r = self.run_bin('event-source', '--watch', str(self.dir/'watch'))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.statuses(), [('auto', 'failed', 'timeout')])  # never left running

    def test_f1_event_source_post_exit_waits_for_judgment(self):
        import socket
        with socket.socket() as s:  # a random local port nobody listens on
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        hook = self.dir/'webhook.env'
        hook.write_text('GG_TRACKING_WEBHOOK_URL=http://127.0.0.1:%d/hook\nGG_TRACKING_WEBHOOK_SECRET=test-only\n' % port)
        hook.chmod(0o600)
        self.auto_sleep_request()
        self.env['GG_TRACKING_WEBHOOK_CONFIG'] = str(hook)
        r = self.run_bin('event-source', '--watch', str(self.dir/'watch'), '--post')
        self.assertIn(r.returncode, (0, 1), r.stderr)  # 1 only if a batch met the closed port
        self.assertEqual(self.statuses(), [('auto', 'failed', 'timeout')])

    def test_f1_reconcile_cli_exit_waits_for_judgment(self):
        self.auto_sleep_request()
        self.assertEqual(self.run_bin('reconcile', '--watch', str(self.dir/'watch')).returncode, 0)
        self.assertEqual(self.statuses(), [('auto', 'failed', 'timeout')])


    def stuck(self):
        """A fresh Worker whose job is still alive; the returned Event releases it."""
        import threading
        gate = threading.Event()
        worker = reconcile['Worker']()
        worker.thread = threading.Thread(target=gate.wait, daemon=True)
        worker.thread.start()
        self.addCleanup(worker.thread.join, 5)
        self.addCleanup(gate.set)
        return worker, gate

    def test_fu_submit_counts_skipped_and_overdue_rounds(self):
        import contextlib
        import io
        worker, _ = self.stuck()
        adapters = {'fake-offline': self.adapter('sleep', 1)}
        worker.deadline = time.monotonic() + 60  # busy, not yet overdue: only queues
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertIsNone(worker.submit(self.db, adapters, 100, None))
            worker.deadline = time.monotonic() - 1  # overdue
            self.assertIsNone(worker.submit(self.db, adapters, 100, None))
            self.assertIsNone(worker.submit(self.db, adapters, 100, None))
        self.assertEqual((worker.skipped, worker.overdue), (3, 2))
        lines = err.getvalue().splitlines()
        self.assertEqual(lines.count('reconcile: auto_judge worker overdue; skipped this round'), 2)  # unchanged
        self.assertIn('reconcile: auto_judge worker overdue count=2 skipped=3', lines)


    def test_fu_shadow_poll_abandons_judgment_left_on_snapshot(self):
        import threading
        from unittest import mock
        shadow = load('shadow')
        self.add('a')
        migrate['ensure_task_parallel'](self.path)
        config = {'auto_unknown': True, 'auto_unknown_harness': 'fake-offline',
                  'adapters': {'fake-offline': self.adapter('sleep', 1)}}
        worker = reconcile['WORKER']
        self.addCleanup(worker.drain, 5)
        module = dict(reconcile)
        module['reconcile'] = lambda db, watch, now: reconcile['auto_judge'](db, now, config)
        module['drain'] = lambda: worker.drain(0.2)  # times out: the adapter is still sleeping
        real = reconcile['core']['transaction']
        late = []
        returned = threading.Event()

        def recording(db):
            if returned.is_set() and threading.current_thread().name == 'tt-judge':
                late.append(1)
            return real(db)
        with mock.patch.dict(reconcile['core'], transaction=recording):
            shadow['poll'](module, self.path, self.dir/'watch', int(time.time()))
            returned.set()
            worker.drain(5)
            self.assertFalse(worker.busy())
        self.assertEqual(late, [])  # no use of the removed snapshot after poll returned


    def test_fu_busy_and_drain_read_under_lock_and_join_outside_it(self):
        import threading

        class Recording:
            def __init__(self):
                self.inner = threading.Lock()
                self.taken = 0

            def __enter__(self):
                self.inner.acquire()
                self.taken += 1
                return self

            def __exit__(self, *exc):
                self.inner.release()

        worker, gate = self.stuck()
        worker.lock = Recording()
        worker.deadline = time.monotonic() + 60
        self.assertTrue(worker.busy())
        self.assertGreaterEqual(worker.lock.taken, 1)  # busy reads thread under the lock
        before = worker.lock.taken
        out = []
        drainer = threading.Thread(target=lambda: out.append(worker.drain(5)))
        drainer.start()
        time.sleep(0.2)  # drainer is now joining the stuck job
        self.assertGreater(worker.lock.taken, before)  # drain read thread/deadline under the lock
        free = worker.lock.inner.acquire(timeout=1)
        self.assertTrue(free, 'drain held the lock while joining')
        worker.lock.inner.release()
        gate.set()
        drainer.join(5)
        self.assertEqual(out, [None])

    def test_fu2_abandon_waits_for_transaction_past_cancel_check(self):
        import contextlib
        import threading
        from unittest import mock
        migrate['ensure_task_parallel'](self.path)
        worker = reconcile['Worker']()
        self.addCleanup(worker.drain, 5)
        real = reconcile['core']['transaction']
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        order = []

        @contextlib.contextmanager
        def stalling(db):  # reached only after the cancel check passed
            if threading.current_thread().name != 'tt-judge':
                with real(db):
                    yield
                return
            order.append('enter')
            entered.set()
            release.wait(5)  # e.g. BEGIN IMMEDIATE waiting, or a slow write-back
            with real(db):
                yield
            order.append('exit')
        with mock.patch.dict(reconcile['core'], transaction=stalling):
            worker.submit(self.db, {'fake-offline': self.adapter('sleep', 1)}, int(time.time()), None)
            self.assertTrue(entered.wait(5))
            abandoner = threading.Thread(target=lambda: (worker.abandon(), order.append('abandoned')))
            abandoner.start()
            time.sleep(0.2)  # abandon() has set the Event; the job is still inside its transaction
            release.set()
            abandoner.join(5)
            worker.drain(5)
            self.assertFalse(worker.busy())
        self.assertEqual(order, ['enter', 'exit', 'abandoned'])  # no transaction still open when abandon returned


if __name__ == '__main__':
    unittest.main()
