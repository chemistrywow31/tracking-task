"""tt-set-next-keeps-signals: a next-step note is not progress. set-next must not move last_at / last_action, which
feed query 3 (running overdue), verify-handoff, the card-reply wake, the card-timeout skip and the hook / stall guards
(cli.py:136-154, :276, :303, dashboard.py:116). The action event stays."""
import datetime as dt
import time
import unittest
from ttenv import load  # noqa: F401
from test_state_edit_gaps import GapBase, core

SESSION = '-'.join(('33333333', '3333', '4333', '8333', '333333333333'))


class SetNextBase(GapBase):
    def next(self, task, rev, text='下一步：核對交接'):
        return self.track('set-next', '--task', task, '--expect-rev', str(rev), '--text', text)

    def done_hook(self, task, term, at):
        data = dict(hook='Stop', ts=dt.datetime.fromtimestamp(at, dt.timezone.utc).isoformat(), eid='%d-%s' % (at, task),
                    handle=term, session=SESSION, extra=dict(bg=0), kw_lines=['DONE '+task+' 41'])
        db = core['connect'](self.db_path)
        try:
            with core['transaction'](db):
                core['consume'](db, data, 'hook-20261212.jsonl')
        finally:
            db.close()


class SetNextKeepsSignals(SetNextBase):
    def test_next_on_stale_running_row_keeps_overdue_wake(self):
        now = int(time.time())
        self.put('t-run', last_at=now-3*core['LIMIT']['running'], check_at=0)
        self.refresh(now)
        self.assertEqual(self.wakes('t-run'), [('running', '1')])
        before = self.task('t-run')
        result = self.next('t-run', 1)
        self.assertEqual(result.returncode, 0, result.stderr)
        t = self.task('t-run')
        self.assertEqual((t['next_action'], t['rev']), ('下一步：核對交接', 2))
        self.assertEqual((t['last_at'], t['last_action']), (before['last_at'], before['last_action']))
        self.assertEqual(self.events('t-run'), [('action', 'set-next', 'next-receipt')])  # the audit event stays
        self.refresh(now)
        self.assertEqual(self.wakes('t-run'), [('running', '2')])  # rev re-keys the wake; it does not hide it

    def test_next_keeps_card_markers(self):
        # card-reply lands on review (normal project) or blocked (pause project), cli.py:677; card-timeout on blocked.
        for state, marker, expected in (('review', 'card-reply', [('card-reply', '2')]),
                                        ('blocked', 'card-reply', [('blocked', '2'), ('card-reply', '2')]),
                                        ('blocked', 'card-timeout', [])):
            with self.subTest(state=state, marker=marker):
                self.setUp()
                self.put('t-ready', state=state, wait_for='manual' if state == 'blocked' else None,
                         last_action=marker, check_at=0, rev=1)
                self.refresh()
                self.assertEqual(self.next('t-ready', 1).returncode, 0)
                self.refresh()
                self.assertEqual(self.task('t-ready')['last_action'], marker)
                self.assertEqual(self.wakes('t-ready'), expected)

    def test_next_keeps_verify_handoff_due(self):
        now = int(time.time())
        self.put('t-other', state='saved', term='term_b53c4a52', runner='unknown', check_at=0,
                 last_at=now-2*core['LIMIT']['unknown'])
        self.refresh(now)
        self.assertEqual(self.wakes('t-other'), [('verify-handoff', '1')])
        self.assertEqual(self.next('t-other', 1).returncode, 0)
        self.refresh(now)
        self.assertEqual(self.wakes('t-other'), [('verify-handoff', '2')])

    def test_next_does_not_drop_an_earlier_hook(self):
        # A DONE stamped before the note but ingested after it must still move the row (cli.py:303 at<last_at).
        now = int(time.time())
        self.put('t-run', last_at=now-600, check_at=now+core['LIMIT']['running'], session=core['digest'](SESSION))
        self.assertEqual(self.next('t-run', 1).returncode, 0)
        self.done_hook('t-run', self.task('t-run')['term'], now-300)
        t = self.task('t-run')
        self.assertEqual((t['state'], t['last_action'], t['last_at']), ('review', 'DONE', now-300))

    def test_next_on_closed_row_keeps_last_at(self):
        # set-next has no closed guard (pinned, OQ-4); its last_at must not move the closed-window numbers
        # (dashboard.py:254-261).
        self.put('t-other', state='closed', last_at=100, last_action='close')
        self.assertEqual(self.next('t-other', 1).returncode, 0)
        t = self.task('t-other')
        self.assertEqual((t['state'], t['last_at'], t['last_action'], t['rev']), ('closed', 100, 'close', 2))


if __name__ == '__main__':
    unittest.main()
