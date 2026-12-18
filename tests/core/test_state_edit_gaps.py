"""tt-set-state-test-gaps: set-title text checks and event on every open state, set-state from saved / review / draft,
a direct wake assertion for waiting (late-progress N-a), and set-title vs the wake / overdue signals (Part B)."""
import json
import sqlite3
import time
import unittest
from ttenv import load  # noqa: F401
from test_state_edit import Base, core

SECRETS = ('api_key=' + 'sk-' + 'abc123456789', 'pushed with ' + 'ghp_' + 'abcdefghijklmnop1234', 'password: hunter2x')
CONTROL = ('line1\nline2', 'bell\x07x', 'tab\tx', 'del\x7fx', 'nel\x85x')


class GapBase(Base):
    def title(self, task, rev, text):
        return self.track('set-title', '--task', task, '--expect-rev', str(rev), '--title', text)

    def put(self, key, **cols):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute('UPDATE task SET '+','.join(k+'=?' for k in cols)+' WHERE id=?', (*cols.values(), key))
        db.close()

    def link(self, child, parent='t-parent'):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute('INSERT INTO dep VALUES (?,?,?,?)', (child, parent, 'MERGED', parent+'-r1'))
        db.close()

    def wakes(self, key):
        with sqlite3.connect(self.db_path) as db:
            return sorted(db.execute("SELECT reason,condition_key FROM wake WHERE task_id=? AND delivery='pending'",
                                     (key,)).fetchall())

    def refresh(self, now=None):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            core['refresh'](db, now or int(time.time()))
        db.close()

    def orca_calls(self):
        return self.orca_log.read_text().splitlines() if self.orca_log.exists() else []


class SetTitleText(GapBase):
    def test_title_secret_refused_and_never_echoed(self):
        for text in SECRETS:
            with self.subTest(text=text):
                result = self.title('t-run', 1, text)
                self.refused(4, 'add_invalid', result)
                self.assertEqual(json.loads(result.stderr.strip().splitlines()[-1])['detail'], {'field': 'title'})
                self.assertNotIn(text, result.stderr + result.stdout)
                t = self.task('t-run')
                self.assertEqual((t['title'], t['rev']), ('t-run', 1))
                self.assertEqual(self.events('t-run'), [])

    def test_title_control_chars_refused_edges_stripped(self):
        for text in CONTROL:
            with self.subTest(text=text):
                self.refused(4, 'add_invalid', self.title('t-run', 1, text))
                self.assertEqual((self.task('t-run')['title'], self.task('t-run')['rev']), ('t-run', 1))
        self.assertEqual(self.events('t-run'), [])
        # Leading / trailing whitespace (newline included) is stripped first, same as track add (cli.py:2147).
        self.assertEqual(self.title('t-ready', 1, '  新標題\n').returncode, 0)
        self.assertEqual(self.task('t-ready')['title'], '新標題')


class SetTitleEvent(GapBase):
    def test_event_on_every_open_state_title_never_in_event(self):
        # set-title is not limited to EDITABLE_STATES: any open row, one action event whose text is the task id.
        for state, term in (('ready', None), ('draft', None), ('decision', None), ('claiming', 'term_a53c4a51'),
                            ('saved', 'term_b53c4a52'), ('review', None), ('blocked', None), ('waiting', None)):
            with self.subTest(state=state):
                self.put('t-other', state=state, term=term, rev=1)
                with sqlite3.connect(self.db_path) as db:
                    db.execute("DELETE FROM event WHERE task_id='t-other'")
                result = self.title('t-other', 1, '標題 '+state)
                self.assertEqual(result.returncode, 0, result.stderr)
                t = self.task('t-other')
                self.assertEqual((t['title'], t['rev'], t['state'], t['term']), ('標題 '+state, 2, state, term))
                self.assertEqual(self.events('t-other'), [('action', 'set-title', 't-other')])
        self.assertEqual(self.orca_calls(), [])


class SetStateStartStates(GapBase):
    def test_saved_refused_with_or_without_term(self):
        self.link('t-other')
        for term in ('term_b53c4a52', None):
            for target in ('blocked', 'waiting'):
                with self.subTest(term=term, target=target):
                    self.put('t-other', state='saved', term=term, rev=1)
                    self.refused(4, 'state_invalid', self.set_state('t-other', 1, target))
                    t = self.task('t-other')
                    self.assertEqual((t['state'], t['rev'], t['term'], t['wait_for']), ('saved', 1, term, None))
        self.assertEqual(self.events('t-other'), [])
        self.assertEqual(self.orca_calls(), [])  # saved never asks Orca, even with a term

    def test_draft_refused(self):
        self.link('t-other')
        self.put('t-other', state='draft')
        for target in ('blocked', 'waiting'):
            with self.subTest(target=target):
                result = self.set_state('t-other', 1, target)
                self.refused(4, 'state_invalid', result)
                # The state_invalid message is one fixed string for every start state; detail names the actual one.
                d = json.loads(result.stderr.strip().splitlines()[-1])['detail']
                self.assertEqual((d['state'], d['target']), ('draft', target))
                self.assertEqual((self.task('t-other')['state'], self.task('t-other')['rev']), ('draft', 1))
        self.assertEqual(self.events('t-other'), [])

    def test_review_to_blocked_and_waiting(self):
        self.link('t-other')
        for target, wait in (('blocked', 'manual'), ('waiting', 'dependency')):
            with self.subTest(target=target):
                self.setUp()
                self.link('t-other')
                self.put('t-other', state='review', term='term_e53c4a5e')  # review is outside live_term
                result = self.set_state('t-other', 1, target)
                self.assertEqual(result.returncode, 0, result.stderr)
                t = self.task('t-other')
                self.assertEqual((t['state'], t['rev'], t['term'], t['run_id'], t['wait_for'], t['last_action']),
                                 (target, 2, None, 't-other-r1', wait, 'set-state'))
                self.assertEqual(self.events('t-other'),
                                 [('action', 'set-state', 'review->%s: manual edit by operator' % target)])
                self.assertEqual(self.orca_calls(), [])

    def test_review_to_waiting_needs_an_unmet_parent(self):
        self.put('t-other', state='review')
        self.refused(4, 'add_invalid', self.set_state('t-other', 1, 'waiting'))
        self.assertEqual((self.task('t-other')['state'], self.task('t-other')['rev']), ('review', 1))
        self.assertEqual(self.events('t-other'), [])


class WaitingWake(GapBase):
    def test_late_progress_does_not_rearm_waiting_wakes(self):
        # late-progress N-a: direct wake assertion for waiting. A waiting row only wakes through card-reply
        # (cli.py:153-154; query 3 never lists waiting), so card-reply is the marker a broken hold would move.
        self.link('t-bound')
        for marker, expected in (('set-state', []), ('card-reply', [('card-reply', '1')])):
            with self.subTest(marker=marker):
                with sqlite3.connect(self.db_path) as db:
                    db.execute("DELETE FROM wake WHERE task_id='t-bound'")
                self.put('t-bound', state='waiting', wait_for='dependency', term=None, last_action=marker,
                         last_at=100, check_at=100, rev=1)
                self.refresh()
                self.assertEqual(self.wakes('t-bound'), expected)
                result = self.track('progress', '--task', 't-bound', '--expect-rev', '1', '--request', 't-bound-r1',
                                    '--evidence', 'late-waiting-'+marker)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.refresh()
                self.assertEqual(self.wakes('t-bound'), expected)
                t = self.task('t-bound')
                self.assertEqual((t['state'], t['rev'], t['last_action'], t['last_at']), ('waiting', 1, marker, 100))


class SetTitleKeepsSignals(GapBase):
    """Part B (red on main): a title edit is not progress. It must not move last_at / last_action, which feed
    query 3 (running overdue), the card-reply wake and the card-timeout skip (cli.py:136-154, dashboard.py:115-116)."""

    def test_title_on_stale_running_row_keeps_overdue_wake(self):
        now = int(time.time())
        self.put('t-run', last_at=now-3*core['LIMIT']['running'], check_at=0)
        self.refresh(now)
        self.assertEqual(self.wakes('t-run'), [('running', '1')])
        before = self.task('t-run')
        self.assertEqual(self.title('t-run', 1, 'renamed').returncode, 0)
        t = self.task('t-run')
        self.assertEqual((t['last_at'], t['last_action'], t['rev']), (before['last_at'], before['last_action'], 2))
        self.refresh(now)
        self.assertEqual(self.wakes('t-run'), [('running', '2')])  # rev re-keys the wake; it does not hide it

    def test_title_keeps_card_markers(self):
        for marker, expected in (('card-reply', [('blocked', '2'), ('card-reply', '2')]), ('card-timeout', [])):
            with self.subTest(marker=marker):
                self.setUp()
                self.put('t-ready', state='blocked', wait_for='manual', last_action=marker, check_at=0, rev=1)
                self.refresh()
                self.assertEqual(self.title('t-ready', 1, 'renamed').returncode, 0)
                self.refresh()
                self.assertEqual(self.task('t-ready')['last_action'], marker)
                self.assertEqual(self.wakes('t-ready'), expected)


if __name__ == '__main__':
    unittest.main()
