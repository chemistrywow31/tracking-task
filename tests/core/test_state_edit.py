"""`track set-state` (blocked / waiting only) and `track set-title`: manual edits without touching the DB by hand."""
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import subprocess
import unittest
from ttenv import BIN, load  # noqa: E402,F401

core = load('track')
TERM = 'term_' + '-'.join(('00001111', '2222', '4333', '8444', '555566667777'))
BOUND = 'term_c53c4a53'
FAKE_ORCA = Path(__file__).resolve().parent/'fixtures'/'fake-orca'


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.db_path = self.root/'tasks.sqlite3'
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            for key, state, term in (('t-parent', 'ready', None), ('t-run', 'running', TERM), ('t-ready', 'ready', None),
                                     ('t-child', 'blocked', None), ('t-card', 'decision', None),
                                     ('t-other', 'ready', None), ('t-bound', 'ready', BOUND)):
                db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                    last_at,check_at,session) VALUES (?,'norepo',?,?,'dispatcher',?,?,'x','fixture',100,100,'s1')""",
                           (key, key, state, term, key+'-r1'))
            db.execute("INSERT INTO dep VALUES ('t-child','t-parent','MERGED','t-parent-r1')")
        db.close()
        self.profile = self.root/'profile.json'
        self.profile.write_text('{}')
        self.profile.chmod(0o600)
        self.orca_terms = {TERM: 'live'}  # handle -> fake-orca mode; never the real Orca
        self.orca_log = self.root/'orca-calls.jsonl'

    def track(self, *args):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile), TT_ORCA_BIN=str(FAKE_ORCA),
                   FAKE_ORCA_TERMS=json.dumps(self.orca_terms), FAKE_ORCA_LOG=str(self.orca_log), TT_ORCA_TIMEOUT='2')
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'), *args],
                              capture_output=True, text=True, env=env)

    def set_state(self, task, rev, state, *extra):
        return self.track('set-state', '--task', task, '--expect-rev', str(rev), '--state', state,
                          '--reason', 'manual edit by operator', *extra)

    def task(self, key):
        with sqlite3.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute('SELECT * FROM task WHERE id=?', (key,)).fetchone())

    def events(self, key):
        with sqlite3.connect(self.db_path) as db:
            return db.execute('SELECT source,kind,evidence_ref FROM event WHERE task_id=? ORDER BY rowid',
                              (key,)).fetchall()

    def refused(self, status, code, result):
        self.assertEqual(result.returncode, status, result.stderr)
        self.assertEqual(json.loads(result.stderr.strip().splitlines()[-1])['error'], code)
        self.assertNotIn('Traceback', result.stderr)


class SetState(Base):
    def test_ready_to_blocked_clears_term_and_records_event(self):
        result = self.set_state('t-bound', 1, 'blocked')
        self.assertEqual(result.returncode, 0, result.stderr)
        t = self.task('t-bound')
        self.assertEqual((t['state'], t['rev'], t['term'], t['run_id'], t['wait_for']),
                         ('blocked', 2, None, 't-bound-r1', 'manual'))
        self.assertEqual(t['last_action'], 'set-state')
        self.assertGreater(t['check_at'], 100)
        self.assertEqual(self.events('t-bound'), [('action', 'set-state', 'ready->blocked: manual edit by operator')])
        # The freed term is not held by a half-dead row: another task can take it (live_term index not bypassed).
        result = self.track('set-term', '--task', 't-other', '--expect-rev', '1', '--term', BOUND)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_non_active_transitions_to_waiting_and_blocked_clear_residual_term(self):
        for start, target in (('blocked', 'waiting'), ('waiting', 'blocked'), ('ready', 'waiting')):
            with self.subTest(start=start, target=target):
                self.setUp()
                db = core['connect'](self.db_path)
                with core['transaction'](db):
                    db.execute("UPDATE task SET state=?,term=?,runner='idle',term_idle=1 WHERE id='t-child'",
                               (start, BOUND))
                db.close()
                result = self.set_state('t-child', 1, target)
                self.assertEqual(result.returncode, 0, result.stderr)
                t = self.task('t-child')
                self.assertEqual((t['state'], t['rev'], t['term'], t['runner'], t['term_idle']),
                                 (target, 2, None, 'unknown', 0))
                # The freed residual handle can now be bound elsewhere.
                rebound = self.track('set-term', '--task', 't-other', '--expect-rev', '1', '--term', BOUND)
                self.assertEqual(rebound.returncode, 0, rebound.stderr)

    def test_next_action_set_together_and_limited_to_200(self):
        self.assertEqual(self.set_state('t-ready', 1, 'blocked', '--next-action', '等 owner 決定').returncode, 0)
        self.assertEqual(self.task('t-ready')['next_action'], '等 owner 決定')
        self.refused(4, 'add_invalid', self.set_state('t-other', 1, 'blocked', '--next-action', 'x'*201))
        self.assertEqual((self.task('t-other')['rev'], self.task('t-other')['state']), (1, 'ready'))

    def test_waiting_needs_an_unmet_parent(self):
        self.refused(4, 'add_invalid', self.set_state('t-bound', 1, 'waiting'))
        t = self.task('t-bound')
        self.assertEqual((t['state'], t['rev'], t['term']), ('ready', 1, BOUND))
        self.assertEqual(self.events('t-bound'), [])
        result = self.set_state('t-child', 1, 'waiting')
        self.assertEqual(result.returncode, 0, result.stderr)
        t = self.task('t-child')
        self.assertEqual((t['state'], t['rev'], t['wait_for']), ('waiting', 2, 'dependency'))

    def test_waiting_refused_once_parent_is_met(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO milestone VALUES ('t-parent','MERGED','t-parent-r1','sha1',100)")
        db.close()
        self.refused(4, 'add_invalid', self.set_state('t-child', 1, 'waiting'))
        self.assertEqual(self.task('t-child')['state'], 'blocked')

    def close_parent(self, key):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("UPDATE task SET state='closed',rev=rev+1 WHERE id=?", (key,))
        db.close()

    def test_waiting_refused_when_every_unmet_parent_is_closed(self):
        # A closed parent never writes its milestone: waiting on it would never clear. Point to unlink / blocked.
        self.close_parent('t-parent')
        result = self.set_state('t-child', 1, 'waiting')
        self.refused(4, 'add_invalid', result)
        err = json.loads(result.stderr.strip().splitlines()[-1])
        self.assertIn('unlink', err['message'])
        self.assertIn('blocked', err['message'])
        self.assertEqual(err['detail']['closed_parents'], ['t-parent'])
        t = self.task('t-child')
        self.assertEqual((t['state'], t['rev']), ('blocked', 1))
        self.assertEqual(self.events('t-child'), [])

    def test_waiting_refused_when_both_unmet_parents_are_closed(self):
        # Two closed parents: same refusal as the single-parent case, closed_parents lists both ids, sorted.
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('t-child','t-other','MERGED','t-other-r1')")
        db.close()
        self.close_parent('t-parent')
        self.close_parent('t-other')
        result = self.set_state('t-child', 1, 'waiting')
        self.refused(4, 'add_invalid', result)
        err = json.loads(result.stderr.strip().splitlines()[-1])
        self.assertIn('unlink', err['message'])
        self.assertIn('blocked', err['message'])
        self.assertEqual(err['detail']['closed_parents'], ['t-other', 't-parent'])
        t = self.task('t-child')
        self.assertEqual((t['state'], t['rev']), ('blocked', 1))
        self.assertEqual(self.events('t-child'), [])

    def test_waiting_allowed_while_one_unmet_parent_is_still_open(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('t-child','t-other','MERGED','t-other-r1')")
        db.close()
        self.close_parent('t-parent')
        result = self.set_state('t-child', 1, 'waiting')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.task('t-child')['state'], 'waiting')

    def test_worker_states_refused(self):
        # A live worker (claiming / running / saved) is never edited from under it (same rule as PR-1C close).
        # running with a live term is refused as term_alive (set-state-running-null-term); claiming / saved as before.
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('t-run','t-parent','MERGED','t-parent-r1')")
            db.execute("UPDATE task SET state='claiming',term='term_a53c4a51' WHERE id='t-ready'")
            db.execute("UPDATE task SET state='saved',term='term_b53c4a52' WHERE id='t-other'")
        db.close()
        for key, state, term in (('t-ready', 'claiming', 'term_a53c4a51'), ('t-run', 'running', TERM),
                                 ('t-other', 'saved', 'term_b53c4a52')):
            for target in ('blocked', 'waiting'):
                with self.subTest(state=state, target=target):
                    self.refused(4, 'term_alive' if state == 'running' else 'state_invalid', self.set_state(key, 1, target))
                    t = self.task(key)
                    self.assertEqual((t['state'], t['rev'], t['term']), (state, 1, term))
                    self.assertEqual(self.events(key), [])

    def test_late_progress_keeps_manual_state_and_check_at(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('t-bound','t-parent','MERGED','t-parent-r1')")
        db.close()
        for key, target in (('t-ready', 'blocked'), ('t-bound', 'waiting')):
            with self.subTest(target=target):
                self.assertEqual(self.set_state(key, 1, target).returncode, 0)
                before = self.task(key)
                # A late progress from the old run is recorded but moves neither the state nor the manual check_at.
                result = self.track('progress', '--task', key, '--expect-rev', '2', '--request', key+'-r1',
                                    '--evidence', 'late-'+key)
                self.assertEqual(result.returncode, 0, result.stderr)
                t = self.task(key)
                self.assertEqual((t['state'], t['term'], t['check_at']), (target, None, before['check_at']))
                self.assertIn(('progress', 'progress', 'progress-receipt'), self.events(key))

    def test_reason_secret_scanned_like_add(self):
        for reason in ('api_key=' + 'sk-' + 'abc123456789', 'pushed with ' + 'ghp_' + 'abcdefghijklmnop1234', 'password: hunter2x'):
            with self.subTest(reason=reason):
                result = self.track('set-state', '--task', 't-ready', '--expect-rev', '1', '--state', 'blocked',
                                    '--reason', reason)
                self.refused(4, 'add_invalid', result)
                self.assertNotIn(reason, result.stderr)
                self.assertEqual((self.task('t-ready')['state'], self.task('t-ready')['rev']), ('ready', 1))
                self.assertEqual(self.events('t-ready'), [])
        result = self.track('set-state', '--task', 't-ready', '--expect-rev', '1', '--state', 'blocked',
                            '--reason', 'waiting on owner decision')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.events('t-ready'), [('action', 'set-state', 'ready->blocked: waiting on owner decision')])

    def test_same_state_refused_keeps_wait_for(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("UPDATE task SET wait_for='parent-closed:t-parent:abandoned' WHERE id='t-child'")
        db.close()
        self.refused(4, 'state_invalid', self.set_state('t-child', 1, 'blocked'))
        t = self.task('t-child')
        self.assertEqual((t['rev'], t['wait_for']), (1, 'parent-closed:t-parent:abandoned'))
        self.assertEqual(self.events('t-child'), [])

    def test_stale_rev_exits_5_and_changes_nothing(self):
        self.refused(5, 'task revision changed', self.set_state('t-run', 7, 'blocked'))
        self.assertEqual(self.task('t-run')['state'], 'running')
        self.assertEqual(self.events('t-run'), [])

    def test_closed_and_decision_refused(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("UPDATE task SET state='closed',term=NULL WHERE id='t-ready'")
        db.close()
        self.refused(4, 'task_closed', self.set_state('t-ready', 1, 'blocked'))
        self.refused(4, 'state_invalid', self.set_state('t-card', 1, 'blocked'))
        self.assertEqual(self.events('t-ready') + self.events('t-card'), [])

    def test_other_target_states_are_usage_errors(self):
        for state in ('running', 'merged', 'closed', 'ready'):
            self.assertEqual(self.set_state('t-ready', 1, state).returncode, 2, state)
        self.assertEqual(self.task('t-ready')['rev'], 1)

    # --- tt-late-progress-last-action ---
    def backdate(self, key, **cols):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute('UPDATE task SET '+','.join(k+'=?' for k in cols)+' WHERE id=?', (*cols.values(), key))
        db.close()

    def wakes(self, key):
        with sqlite3.connect(self.db_path) as db:
            return sorted(db.execute("SELECT reason,condition_key FROM wake WHERE task_id=? AND delivery='pending'",
                                     (key,)).fetchall())

    def refresh(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            core['refresh'](db, int(time.time()))
        db.close()

    def late(self, key, rev, evidence):
        result = self.track('progress', '--task', key, '--expect-rev', str(rev), '--request', key+'-r1',
                            '--evidence', evidence)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_late_progress_keeps_last_action_last_at_and_rev(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('t-bound','t-parent','MERGED','t-parent-r1')")
        db.close()
        for key, target in (('t-ready', 'blocked'), ('t-bound', 'waiting')):
            with self.subTest(target=target):
                self.assertEqual(self.set_state(key, 1, target).returncode, 0)
                self.backdate(key, last_at=100)  # set-state and progress may land in the same second
                before = self.task(key)
                self.late(key, 2, 'late-'+key)
                t = self.task(key)
                keep = ('state', 'term', 'rev', 'last_action', 'last_at', 'check_at', 'next_action', 'wait_for')
                self.assertEqual({k: t[k] for k in keep}, {k: before[k] for k in keep})
                self.assertEqual((t['last_action'], t['last_at']), ('set-state', 100))
                self.assertIn(('progress', 'progress', 'progress-receipt'), self.events(key))

    def test_late_progress_does_not_rearm_wakes(self):
        # Wake identity is (task, reason, rev) and reason reads last_action (cli.py:136-154).
        for marker, expected in (('set-state', [('blocked', '1')]),
                                 ('card-reply', [('blocked', '1'), ('card-reply', '1')]),
                                 ('card-timeout', [])):
            with self.subTest(marker=marker):
                with sqlite3.connect(self.db_path) as db:
                    db.execute("DELETE FROM wake WHERE task_id='t-ready'")  # each marker starts from no wake
                self.backdate('t-ready', state='blocked', wait_for='manual', last_action=marker, last_at=100,
                              check_at=100, rev=1)
                self.refresh()
                self.assertEqual(self.wakes('t-ready'), expected)
                self.late('t-ready', 1, 'late-'+marker)
                self.refresh()
                self.assertEqual(self.wakes('t-ready'), expected)
                self.assertEqual(self.task('t-ready')['last_action'], marker)

    def test_progress_on_running_still_moves_last_action(self):
        # Control: the hold is blocked / waiting only; a running row keeps today's writes (query 3 reads its last_at).
        self.late('t-run', 1, 'step-1')
        t = self.task('t-run')
        self.assertEqual((t['state'], t['last_action'], t['rev']), ('running', 'progress', 2))
        self.assertGreater(t['last_at'], 100)
        self.assertEqual(t['check_at'], t['last_at']+core['LIMIT']['running'])


class RunningHold(Base):
    """set-state on a running row whose term is NULL or dead (Orca cannot find it / orphaned / not connected)."""
    DEAD = 'term_d0d0d0d0'

    def setUp(self):
        super().setUp()
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("UPDATE task SET state='running',term=NULL,session='s-old',runner='active',term_idle=1 WHERE id='t-ready'")
            db.execute("UPDATE task SET state='running',term=?,session='s-old',runner='idle',term_idle=1 WHERE id='t-child'",
                       (self.DEAD,))
        db.close()

    def calls(self):
        return [json.loads(line) for line in self.orca_log.read_text().splitlines()] if self.orca_log.exists() else []

    def test_null_term_to_blocked_with_wait_for_and_event(self):
        result = self.set_state('t-ready', 1, 'blocked', '--wait-for', 'owner', '--next-action', '等 owner 決定')
        self.assertEqual(result.returncode, 0, result.stderr)
        t = self.task('t-ready')
        self.assertEqual((t['state'], t['rev'], t['term'], t['run_id'], t['wait_for'], t['next_action']),
                         ('blocked', 2, None, 't-ready-r1', 'owner', '等 owner 決定'))
        self.assertEqual((t['runner'], t['term_idle'], t['session']), ('unknown', 0, 's-old'))
        self.assertEqual(self.events('t-ready'),
                         [('action', 'set-state', 'running->blocked: manual edit by operator [term=null]')])
        self.assertEqual(self.calls(), [])  # NULL term: no Orca call at all

    def test_dead_term_to_waiting_frees_the_handle(self):
        for mode in ('stale', 'orphaned', 'disconnected'):
            with self.subTest(mode=mode):
                self.setUp()
                self.orca_terms[self.DEAD] = mode
                result = self.set_state('t-child', 1, 'waiting')
                self.assertEqual(result.returncode, 0, result.stderr)
                t = self.task('t-child')
                self.assertEqual((t['state'], t['rev'], t['term'], t['run_id'], t['wait_for'], t['runner'], t['term_idle']),
                                 ('waiting', 2, None, 't-child-r1', 'dependency', 'unknown', 0))
                self.assertEqual(self.events('t-child'), [('action', 'set-state',
                                 'running->waiting: manual edit by operator [term=dead:%s:%s]' % (self.DEAD, mode))])
                self.assertEqual(self.calls(), [['terminal', 'show', '--terminal', self.DEAD, '--json']])
                # The dead handle is no longer held: another task can bind it (no term_in_use).
                result = self.track('set-term', '--task', 't-other', '--expect-rev', '1', '--term', self.DEAD)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_live_term_refused(self):
        self.orca_terms[self.DEAD] = 'live'
        result = self.set_state('t-child', 1, 'blocked', '--wait-for', 'owner')
        self.refused(4, 'term_alive', result)
        detail = json.loads(result.stderr.strip().splitlines()[-1])['detail']
        self.assertEqual((detail['state'], detail['term'], detail['target']), ('running', self.DEAD, 'blocked'))
        t = self.task('t-child')
        self.assertEqual((t['state'], t['rev'], t['term'], t['wait_for']), ('running', 1, self.DEAD, None))
        self.assertEqual(self.events('t-child'), [])

    def test_unknown_term_status_refused(self):
        # Fail closed: an Orca reader error is never read as a dead terminal.
        for mode in ('error', 'garbage', 'hang'):
            with self.subTest(mode=mode):
                self.orca_terms[self.DEAD] = mode
                self.refused(4, 'term_status_unknown', self.set_state('t-child', 1, 'blocked'))
                t = self.task('t-child')
                self.assertEqual((t['state'], t['rev'], t['term']), ('running', 1, self.DEAD))
                self.assertEqual(self.events('t-child'), [])
        env_missing = self.track  # binary missing: TT_ORCA_BIN pointing nowhere
        self.track = lambda *a: subprocess.run(
            [str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'), *a], capture_output=True,
            text=True, env=dict(os.environ, GG_TRACKING_PROFILE=str(self.profile), TT_ORCA_BIN=str(self.root/'no-orca')))
        self.refused(4, 'term_status_unknown', self.set_state('t-child', 1, 'blocked'))
        self.track = env_missing
        self.assertEqual(self.task('t-child')['rev'], 1)

    def test_cheap_refusals_before_orca(self):
        # waiting without an unmet parent / bad text: refused without asking Orca.
        self.refused(4, 'add_invalid', self.set_state('t-child', 1, 'blocked', '--wait-for', 'x'*201))
        self.refused(4, 'add_invalid', self.set_state('t-child', 1, 'blocked', '--wait-for', 'parent-closed:t-parent:x'))
        self.refused(4, 'add_invalid', self.set_state('t-ready', 1, 'waiting'))
        self.assertEqual(self.calls(), [])

    def test_claiming_and_saved_never_ask_orca(self):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("UPDATE task SET state='claiming',term=NULL WHERE id='t-ready'")
            db.execute("UPDATE task SET state='saved',term=NULL WHERE id='t-other'")
        db.close()
        for key in ('t-ready', 't-other'):
            self.refused(4, 'state_invalid', self.set_state(key, 1, 'blocked'))
        self.assertEqual(self.calls(), [])

    def test_decision_target_still_usage_error(self):
        # decision stays card-driven (open-card); set-state does not offer it.
        self.assertEqual(self.set_state('t-ready', 1, 'decision').returncode, 2)
        self.assertEqual(self.task('t-ready')['rev'], 1)


class WaitForOnEditableStates(Base):
    def test_wait_for_on_ready_row_and_default_kept(self):
        result = self.set_state('t-ready', 1, 'blocked', '--wait-for', 'owner')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.task('t-ready')['wait_for'], 'owner')
        # Non-running rows keep the exact event text (no term suffix).
        self.assertEqual(self.events('t-ready'), [('action', 'set-state', 'ready->blocked: manual edit by operator')])
        self.assertEqual(self.set_state('t-bound', 1, 'blocked').returncode, 0)
        self.assertEqual(self.task('t-bound')['wait_for'], 'manual')


class SetTitle(Base):
    def title(self, task, rev, text):
        return self.track('set-title', '--task', task, '--expect-rev', str(rev), '--title', text)

    def test_title_changed_with_event(self):
        result = self.title('t-run', 1, '新標題')
        self.assertEqual(result.returncode, 0, result.stderr)
        t = self.task('t-run')
        self.assertEqual((t['title'], t['rev'], t['state'], t['term']), ('新標題', 2, 'running', TERM))
        self.assertEqual(self.events('t-run'), [('action', 'set-title', 't-run')])

    def test_refusals(self):
        self.refused(4, 'add_invalid', self.title('t-run', 1, 'x'*121))
        self.refused(5, 'task revision changed', self.title('t-run', 3, 'ok title'))
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("UPDATE task SET state='closed',term=NULL WHERE id='t-ready'")
        db.close()
        self.refused(4, 'task_closed', self.title('t-ready', 1, 'ok title'))
        self.assertEqual(self.task('t-run')['title'], 't-run')
        self.assertEqual(self.events('t-run') + self.events('t-ready'), [])


if __name__ == '__main__':
    unittest.main()
