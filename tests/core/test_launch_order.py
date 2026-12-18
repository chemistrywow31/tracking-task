"""spec tt-launch-order-receipt-before-brief PR-2: `tt-helpers.sh launch` / `check-brief-ready` (temp copy of the
helper, fake-orca-launch, a logging `track` shim, sandbox DB) and `set-term` refusing the placeholder session.
Never calls the real Orca: every helper call gets ORCA_BIN and TT_BIN."""
import datetime as dt
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import unittest
from test_close_cascade import BIN, Env, HELPER, TA, TB, core  # noqa: E402

FAKE = Path(__file__).resolve().parent/'fixtures'/'fake-orca-launch'
PENDING = 'tt-session-pending'
SESS = '-'.join(('33333333', '3333', '4333', '8333', '333333333333'))
SESS2 = '-'.join(('44444444', '4444', '4444', '8444', '444444444444'))
ME = 'term_ffff0000'


def sha8(text):
    return hashlib.sha256(text.encode()).hexdigest()[:8]


class Launch(Env):
    def setUp(self):
        super().setUp()
        self.helper = self.root/'tt-helpers.sh'
        shutil.copyfile(HELPER, self.helper)
        self.log = self.root/'calls.jsonl'
        self.watch = self.root/'cc-watch'
        self.shim = self.root/'track-shim'
        # logs every call; FAKE_SHOW_FAIL_AFTER=n makes `show` fail after n successful ones;
        # FAKE_RECEIPT_MISMATCH=1 makes `receipt` refuse like fix/tt-receipt-session-silent-noop (b6724c8) does when
        # the task is already bound to a different session (exit 5 receipt_session_mismatch)
        self.shim.write_text('''#!/usr/bin/python3
import json, os, sys
args, log = sys.argv[1:], os.environ['FAKE_ORCA_LOG']
with open(log, 'a') as out:
    out.write(json.dumps(dict(bin='track', argv=args)) + '\\n')
limit = os.environ.get('FAKE_SHOW_FAIL_AFTER')
if args[0] == 'show' and limit:
    shows = sum(1 for line in open(log) if json.loads(line)['argv'][:1] == ['show'])
    if shows > int(limit):
        sys.stderr.write('{"error":"db_error","message":"fake show failure","detail":{}}\\n')
        sys.exit(3)
if args[0] == 'receipt' and os.environ.get('FAKE_RECEIPT_MISMATCH'):
    sys.stderr.write('{"error":"receipt_session_mismatch","message":"fake: bound to another session","detail":{}}\\n')
    sys.exit(5)
os.execv(%r, [%r] + args)
''' % (str(BIN/'track'), str(BIN/'track')))
        self.shim.chmod(0o755)

    def sh(self, *args, **extra):
        base = dict(TT_BIN=str(self.shim), ORCA_BIN=str(FAKE), FAKE_ORCA_LOG=str(self.log),
                    CC_WATCH_DIR=str(self.watch), TT_LAUNCH_SESSION_WAIT='0', FAKE_LAUNCH_TERM=TA)
        base.update(extra)
        return subprocess.run(['/bin/bash', str(self.helper), *args], capture_output=True, text=True,
                              env=self.env(**base), cwd=str(self.root))

    def launch(self, task, *more, request=None, session=SESS, **extra):
        args = ['launch', '--task', task, '--request', request or task+'-r2', '--brief-text', 'do the work']
        if '--term' not in more:
            args += ['--agent', 'claude']
            args += [] if '--new-worktree' in more else ['--worktree', 'path:/fake/wt-agent']
        if session:
            args += ['--session', session]
        if '--transport' not in more and '--from' not in more:
            args += ['--from', ME]
        extra.setdefault('FAKE_SNAPSHOT_TASK', task)
        return self.sh(*args, *more, **extra)

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def steps(self):
        """Orca calls and tt writes in order (reads such as `track show` left out)."""
        out = []
        for c in self.calls():
            if c['bin'] == 'orca':
                out.append('orca ' + ' '.join(c['argv'][:2]))
            elif c['argv'][0] != 'show':
                out.append('track ' + c['argv'][0])
        return out

    def orca_calls(self):
        return [c['argv'] for c in self.calls() if c['bin'] == 'orca']

    def sends(self):
        return [c for c in self.calls() if c['bin'] == 'orca' and c['argv'][1] == 'send']

    def failed(self, r, status, step):
        p = self.refused(r, status, 'launch_step_failed')
        self.assertEqual(p['failed_step'], step)
        return p

    def events(self, key, source):
        return self.sql('SELECT event_key, kind FROM event WHERE task_id=? AND source=? ORDER BY rowid', (key, source))


class LaunchOrder(Launch):
    def test_launch_enforces_order_and_sends_brief_last(self):
        self.task('t')
        out = self.ok(self.launch('t'))
        self.assertEqual(self.steps(), ['orca agent launch', 'track dispatch', 'track receipt', 'track progress',
                                        'orca orchestration send'])
        launch = self.orca_calls()[0]
        self.assertNotIn('--prompt', launch)
        self.assertEqual(launch[launch.index('--surface')+1], 'terminal')
        send = self.sends()[0]
        self.assertEqual(send['snapshot'], dict(state='running', term=TA, rev=4, run_id='t-r2',
                                                session=core['digest'](SESS)))
        argv = send['argv']
        for flag, value in (('--from', ME), ('--to', TA), ('--type', 'handoff'), ('--subject', 't brief'),
                            ('--body', 'do the work')):
            self.assertEqual(argv[argv.index(flag)+1], value)
        ev = 't-launch-%s-aaaa1111' % sha8('t-r2')
        self.assertEqual(out, dict(ok=True, task='t', request='t-r2', term=TA, rev=4, evidence=ev, brief_sent=True,
                                   worktree='/fake/wt-agent'))
        self.assertEqual([k for _, k in self.sql("SELECT source, kind FROM event WHERE task_id='t' ORDER BY rowid")],
                         ['dispatch', 'receipt', 'progress'])
        # the worker's first write-back right after the brief: exit 0, no rc=4 / rc=5
        worker = self.sh('prog', 't', 't-worker-start', TT_BIN=str(BIN/'track'), ORCA_TERMINAL_HANDLE=TA)
        self.assertEqual(worker.returncode, 0, worker.stderr)
        self.assertEqual(self.row('t')['rev'], 5)

    def test_launch_fail_closed_never_sends_brief(self):
        self.task('w', state='waiting')  # (a) not ready: refused before any Orca call
        r = self.launch('w')
        self.assertEqual(r.returncode, 4, r.stderr)
        self.assertEqual(json.loads(r.stderr)['error'], 'not_ready_for_launch')
        self.assertEqual(self.steps(), [])
        self.task('h', state='running', term=TA)  # (b) the new terminal is held by another task
        self.task('t')
        p = self.failed(self.launch('t'), 5, 3)
        self.assertEqual(p['cause']['error'], 'term_in_use')
        self.task('p')
        self.task('u')
        self.dep('u', 'p')  # (c) dispatch refuses (unmet dependency), which the preflight cannot see
        self.failed(self.launch('u', FAKE_LAUNCH_TERM=TB), 4, 2)
        self.assertEqual(self.sends(), [])
        self.assertEqual((self.row('t')['state'], self.row('u')['state']), ('claiming', 'ready'))
        # usage errors are all caught before the terminal opens
        self.task('n')
        for args, code in ((('--transport', 'orchestration'), 'send_from_required'),
                           (('--evidence', 'start'), 'usage_error'),
                           (('--effort', 'high'), 'usage_error')):
            before = len(self.calls())
            self.refused(self.launch('n', *args), 2, code)
            self.assertEqual(len(self.calls()), before)

    def test_launch_resume_idempotent_with_existing_term(self):
        self.task('t')
        p = self.failed(self.launch('t', FAKE_SEND_FAIL='1'), 3, 5)
        self.assertEqual((p['term'], p['tt_bound']), (TA, True))
        rev = self.row('t')['rev']
        n = len(self.calls())
        # running on the same term + run_id: dispatch/receipt are skipped, so a receipt that refuses a re-sent
        # session (b6724c8, exit 5) is never reached
        out = self.ok(self.launch('t', '--term', TA, session=None, FAKE_RECEIPT_MISMATCH='1'))
        again = self.calls()[n:]
        self.assertFalse([c for c in again if c['bin'] == 'track' and c['argv'][0] in ('dispatch', 'receipt')])
        self.assertFalse([c for c in again if c['bin'] == 'orca' and c['argv'][1] in ('launch', 'create')])
        self.assertEqual(len([c for c in again if c['bin'] == 'orca']), 1)
        self.assertEqual((out['brief_sent'], out['rev'], self.row('t')['rev']), (True, rev, rev))
        self.assertEqual([k for _, k in self.events('t', 'progress')], ['progress'])
        self.assertEqual(self.sends()[-1]['snapshot']['state'], 'running')

    def test_launch_resume_from_ready_still_dispatches_and_receipts(self):
        self.task('t')  # --term resume on a task that never got dispatched: nothing to skip
        out = self.ok(self.launch('t', '--term', TA))
        self.assertEqual(self.steps(), ['track dispatch', 'track receipt', 'track progress', 'orca orchestration send'])
        self.assertEqual((out['term'], out['rev']), (TA, 4))
        self.assertEqual({f: self.row('t')[f] for f in ('state', 'term', 'run_id')},
                         dict(state='running', term=TA, run_id='t-r2'))

    def test_launch_resume_claiming_on_same_term_still_receipts(self):
        self.task('t', state='claiming', term=TA)  # dispatched on this term + run_id, receipt never landed
        out = self.ok(self.launch('t', '--term', TA, request='t-r1'))
        self.assertEqual(self.steps(), ['track dispatch', 'track receipt', 'track progress', 'orca orchestration send'])
        self.assertEqual([k for _, k in self.events('t', 'gg')], ['receipt'])
        self.assertEqual((out['term'], self.row('t')['state'], self.row('t')['session']),
                         (TA, 'running', core['digest'](SESS)))

    def test_launch_resume_running_on_other_run_refused_before_any_write(self):
        self.task('t')
        self.ok(self.track('dispatch', '--task', 't', '--expect-rev', '1', '--request', 't-r2'))
        self.ok(self.track('receipt', '--task', 't', '--expect-rev', '2', '--request', 't-r2', '--term', TA,
                           '--session', SESS))
        # same term, another run_id: never skipped into progress, never re-dispatched; refused at the preflight
        self.refused(self.launch('t', '--term', TA, request='t-r9'), 4, 'not_ready_for_launch')
        self.assertEqual((self.steps(), self.sends(), self.row('t')['rev']), ([], [], 3))

    def test_launch_resume_running_on_other_term_does_not_skip(self):
        self.task('t')
        self.ok(self.track('dispatch', '--task', 't', '--expect-rev', '1', '--request', 't-r2'))
        self.ok(self.track('receipt', '--task', 't', '--expect-rev', '2', '--request', 't-r2', '--term', TB,
                           '--session', SESS))
        before = self.row('t')
        # same run_id but another term: the skip must not fire; receipt refuses the foreign term, nothing is sent
        p = self.failed(self.launch('t', '--term', TA), 4, 3)
        self.assertEqual((p['term'], p['tt_bound']), (TA, False))
        self.assertEqual(self.steps(), ['track dispatch', 'track receipt', 'track note'])
        self.assertEqual(self.sends(), [])
        self.assertEqual({f: self.row('t')[f] for f in ('state', 'term', 'run_id', 'session')},
                         {f: before[f] for f in ('state', 'term', 'run_id', 'session')})

    def test_launch_two_tasks_generate_distinct_evidence(self):
        self.task('t1')
        self.task('t2')
        self.ok(self.launch('t1'))
        self.ok(self.launch('t2', FAKE_LAUNCH_TERM=TB, session=SESS2))
        k1, k2 = self.events('t1', 'progress')[0][0], self.events('t2', 'progress')[0][0]
        self.assertNotEqual(k1, k2)
        self.assertTrue(k1.startswith('t1-') and k2.startswith('t2-'), (k1, k2))
        self.assertEqual((self.row('t1')['rev'], self.row('t2')['rev']), (4, 4))
        self.task('t3')
        n = len(self.calls())
        self.refused(self.launch('t3', '--evidence', 't1-borrowed'), 2, 'usage_error')
        self.refused(self.launch('t3', '--evidence', 't3-' + 'x' * 100), 2, 'usage_error')
        self.assertEqual(len(self.calls()), n)
        self.ok(self.launch('t3', '--evidence', 't3-launch-custom', FAKE_LAUNCH_TERM='term_cccc3333',
                            session=SESS2[:-1] + '5'))
        self.assertEqual(self.events('t3', 'progress')[0][0], 't3-launch-custom')

    def test_check_brief_ready_blocks_claiming_and_ready(self):
        self.task('t')
        self.refused(self.sh('check-brief-ready', 't', TA), 4, 'not_ready_for_brief')
        self.ok(self.track('dispatch', '--task', 't', '--expect-rev', '1', '--request', 't-r2'))
        self.refused(self.sh('check-brief-ready', 't', TA, 't-r2'), 4, 'not_ready_for_brief')
        self.ok(self.track('receipt', '--task', 't', '--expect-rev', '2', '--request', 't-r2', '--term', TA,
                           '--session', SESS))
        out = self.ok(self.sh('check-brief-ready', 't', TA, 't-r2'))
        self.assertEqual(out, dict(ok=True, task='t', state='running', term=TA, run_id='t-r2', rev=3))
        self.refused(self.sh('check-brief-ready', 't', TB), 4, 'not_ready_for_brief')
        self.refused(self.sh('check-brief-ready', 't', TA, 't-r9'), 4, 'not_ready_for_brief')
        self.refused(self.sh('check-brief-ready', 't', 'term1'), 2, 'usage_error')

    def test_launch_step2to4_failure_leaves_handle_and_event(self):
        self.task('o')
        self.ok(self.track('dispatch', '--task', 'o', '--expect-rev', '1', '--request', 't-r2'))
        self.task('t')  # (a) step 2: the request is already used by another task
        p = self.failed(self.launch('t'), 4, 2)
        self.assertEqual((p['term'], p['tt_bound'], p['event_written'], p['worktree'], p['request']),
                         (TA, False, True, '/fake/wt-agent', 't-r2'))
        self.assertEqual(p['cause']['error'], 'validation_error')
        self.assertEqual(p['cause']['message'], 'track: ValueError: request already in use')  # tt's own JSON, cli.py:816
        self.task('h', state='running', term=TB)
        self.task('v')  # (b) step 3: the new terminal is held by a running task
        p = self.failed(self.launch('v', FAKE_LAUNCH_TERM=TB), 5, 3)
        self.assertEqual((p['term'], p['tt_bound'], p['event_written']), (TB, False, True))
        self.assertEqual(p['cause']['error'], 'term_in_use')
        self.assertEqual(self.sql("SELECT event_key, kind FROM event WHERE source='action' AND task_id IN ('t','v')"
                                  " ORDER BY rowid"),
                         [('t-r2-launch-fail-s2-aaaa1111', 'reported'), ('v-r2-launch-fail-s3-bbbb2222', 'reported')])
        self.assertEqual(self.sends(), [])
        self.assertFalse([c for c in self.calls() if c['bin'] == 'orca' and c['argv'][:2] == ['terminal', 'close']])

    def test_launch_placeholder_session_replaced_before_brief(self):
        self.task('t')  # no --session: placeholder at receipt, real session from the term's hook evidence (4b)
        out = self.ok(self.launch('t', session=None, FAKE_LAUNCH_SESSION=SESS))
        self.assertEqual(self.steps(), ['orca agent launch', 'track dispatch', 'track receipt', 'track progress',
                                        'track set-term', 'orca orchestration send'])
        receipt = [c['argv'] for c in self.calls() if c['bin'] == 'track' and c['argv'][0] == 'receipt'][0]
        self.assertEqual(receipt[receipt.index('--session')+1], PENDING)
        self.assertEqual(self.sends()[0]['snapshot']['session'], core['digest'](SESS))
        self.assertEqual((out['rev'], self.row('t')['session']), (5, core['digest'](SESS)))

    def test_launch_no_session_source_fails_closed_at_4b(self):
        self.task('t')
        p = self.failed(self.launch('t', session=None), 4, '4b')
        self.assertEqual((p['tt_bound'], p['event_written'], p['cause']['error']), (True, True, 'session_unavailable'))
        self.assertEqual(self.sends(), [])
        self.assertEqual(self.row('t')['session'], core['digest'](PENDING))
        self.assertEqual(self.events('t', 'action'), [('t-r2-launch-fail-s4b-aaaa1111', 'reported')])

    def test_worktree_create_mode(self):
        self.task('t')
        out = self.ok(self.launch('t', '--new-worktree', 'wt-new', '--repo', 'name:tt', '--base-branch', 'main'))
        launch = self.orca_calls()[0]
        self.assertEqual(launch[:2], ['worktree', 'create'])
        self.assertNotIn('--prompt', launch)
        self.assertEqual((out['worktree'], out['term']), ('/fake/wt-new', TA))

    def test_dry_run_writes_nothing(self):
        self.task('t')
        out = self.ok(self.launch('t', '--dry-run'))
        self.assertEqual((out['dry_run'], self.calls()[0]['argv'][0]), (True, 'show'))
        self.assertEqual(self.steps(), [])
        self.assertEqual(self.row('t')['rev'], 1)


class LaunchEdges(Launch):
    def test_step1_failure_writes_nothing(self):
        self.task('t')
        r = self.launch('t', FAKE_LAUNCH_FAIL='1')
        p = self.failed(r, 3, 1)
        self.assertEqual((p['term'], p['event_written']), (None, False))
        self.assertEqual(self.steps(), ['orca agent launch'])
        self.assertEqual((self.row('t')['rev'], self.kinds('t')), (1, []))

    def test_lookup_failure_after_launch_still_names_the_term(self):
        self.task('t')
        r = self.launch('t', FAKE_SHOW_FAIL_AFTER='1')
        self.assertEqual((r.returncode, r.stdout), (3, ''))
        p = json.loads(r.stderr)
        self.assertEqual((p['error'], p['term'], p['worktree'], p['request']),
                         ('helper_lookup_failed', TA, '/fake/wt-agent', 't-r2'))
        self.assertEqual(self.sends(), [])

    def test_brief_file_over_orchestration_and_terminal(self):
        brief = self.root/'brief.md'
        self.refused(self.launch('t', '--brief-file', str(brief)), 2, 'usage_error')  # missing file
        brief.write_text('# brief\n')
        self.task('t')
        args = ['launch', '--task', 't', '--request', 't-r2', '--brief-file', str(brief), '--agent', 'claude',
                '--worktree', 'path:/x', '--session', SESS, '--from', ME]
        self.ok(self.sh(*args))
        argv = self.sends()[-1]['argv']
        self.assertEqual(argv[argv.index('--body-file')+1], str(brief))
        self.task('u')
        args = ['launch', '--task', 'u', '--request', 'u-r2', '--brief-file', str(brief), '--agent', 'claude',
                '--worktree', 'path:/x', '--session', SESS2, '--transport', 'terminal']
        self.ok(self.sh(*args, FAKE_LAUNCH_TERM=TB))
        argv = self.sends()[-1]['argv']
        self.assertEqual(argv[:4], ['terminal', 'send', '--terminal', TB])
        self.assertEqual(argv[argv.index('--text')+1], '請讀並照做這份派工單：' + str(brief))
        self.assertIn('--enter', argv)


class PlaceholderSession(Launch):
    def running_on_placeholder(self, key, term):
        self.task(key)
        self.ok(self.track('dispatch', '--task', key, '--expect-rev', '1', '--request', key+'-r2'))
        self.ok(self.track('receipt', '--task', key, '--expect-rev', '2', '--request', key+'-r2', '--term', term,
                           '--session', PENDING))

    def hook(self, **data):
        at = max(self.row('x')['last_at'], self.row('y')['last_at']) + 5
        data.update(ts=dt.datetime.fromtimestamp(at, dt.timezone.utc).isoformat(), eid='e%d%s' % (at, data['hook']))
        db = core['connect'](self.db_path)
        try:
            with core['transaction'](db):
                core['consume'](db, data, 'hook-20261212.jsonl')
        finally:
            db.close()

    def test_placeholder_session_hook_not_misclaimed(self):
        self.running_on_placeholder('x', TA)
        self.running_on_placeholder('y', TB)
        before = {k: {f: self.row(k)[f] for f in ('state', 'rev', 'check_at')} for k in ('x', 'y')}
        self.hook(hook='Stop', handle='term_99999999', session=PENDING, extra=dict(bg=0), kw_lines=['DONE x', 'DONE y'])
        self.hook(hook='Stop', handle=None, session=PENDING, extra=dict(bg=0), kw_lines=[])
        self.assertEqual({k: {f: self.row(k)[f] for f in ('state', 'rev', 'check_at')} for k in ('x', 'y')}, before)

    def test_set_term_rejects_placeholder_session(self):
        self.running_on_placeholder('t', TA)
        before = self.row('t')
        r = self.track('set-term', '--task', 't', '--expect-rev', '3', '--term', TA, '--session', PENDING)
        p = self.refused(r, 4, 'session_placeholder')
        self.assertEqual((p['detail']['task'], p['detail']['rev']), ('t', 3))
        self.assertEqual(self.row('t'), before)
        self.ok(self.track('set-term', '--task', 't', '--expect-rev', '3', '--term', TA, '--session', SESS))
        self.assertEqual((self.row('t')['rev'], self.row('t')['session']), (4, core['digest'](SESS)))


if __name__ == '__main__':
    unittest.main()
