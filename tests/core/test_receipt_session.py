"""tt-receipt-session-silent-noop: a `receipt` replayed on a running task either binds the session it carries or
refuses (exit 5 `receipt_session_mismatch`, one JSON line on stderr); it never exits 0 with the session unchanged.
A replay carrying the already-bound session stays an idempotent exit 0. Temporary DB, profile and state only
(Env from test_close_cascade)."""
import hashlib
import json
import unittest
from test_close_cascade import Env, TA, TB  # noqa: E402


def sess(value):
    """The stored form of a session (cli.digest of one value)."""
    return hashlib.sha256(json.dumps([value], ensure_ascii=False).encode()).hexdigest()


class ReceiptSession(Env):
    def receipt(self, key, request, term, session, rev=None):
        rev = self.row(key)['rev'] if rev is None else rev
        return self.track('receipt', '--task', key, '--expect-rev', str(rev), '--request', request, '--term', term,
                          '--session', session)

    def dispatched(self, key):
        self.task(key)
        self.ok(self.track('dispatch', '--task', key, '--expect-rev', '1', '--request', key+'-r2'))

    def test_plain_replay_same_session_is_idempotent(self):
        self.dispatched('a')
        self.ok(self.receipt('a', 'a-r2', TA, 's1'))
        before, kinds = self.row('a'), self.kinds('a')
        self.assertEqual((before['state'], before['session']), ('running', sess('s1')))
        self.ok(self.receipt('a', 'a-r2', TA, 's1', rev=2))  # the launch script's stale expect-rev
        self.assertEqual((self.row('a'), self.kinds('a')), (before, kinds))

    def test_plain_replay_new_session_refuses(self):
        # lock-retry: dispatch replays (early return), the new cc session's receipt must not vanish silently.
        self.dispatched('a')
        self.ok(self.receipt('a', 'a-r2', TA, 's1'))
        self.ok(self.track('dispatch', '--task', 'a', '--expect-rev', '1', '--request', 'a-r2'))
        before, kinds = self.row('a'), self.kinds('a')
        p = self.refused(self.receipt('a', 'a-r2', TA, 's2', rev=2), 5, 'receipt_session_mismatch', 'set-term')
        self.assertEqual((p['detail']['task'], p['detail']['state'], p['detail']['request']), ('a', 'running', 'a-r2'))
        self.assertEqual((self.row('a'), self.kinds('a')), (before, kinds))

    def test_plain_replay_after_set_term_rebind_refuses_stale_session(self):
        self.dispatched('a')
        self.ok(self.receipt('a', 'a-r2', TA, 's1'))
        self.ok(self.track('set-term', '--task', 'a', '--expect-rev', str(self.row('a')['rev']), '--term', TA,
                           '--session', 's2'))
        self.assertEqual(self.row('a')['session'], sess('s2'))
        self.refused(self.receipt('a', 'a-r2', TA, 's1', rev=2), 5, 'receipt_session_mismatch')
        self.assertEqual(self.row('a')['session'], sess('s2'))
        self.ok(self.receipt('a', 'a-r2', TA, 's2', rev=2))  # the rebound session replays cleanly

    def test_plain_replay_binds_empty_session(self):
        # set-term pre-binds term + run, progress starts it (implicit-start, session NULL); the receipt then binds.
        self.task('a')
        self.ok(self.track('set-term', '--task', 'a', '--expect-rev', '1', '--term', TA, '--run-id', 'a-r1'))
        self.ok(self.track('progress', '--task', 'a', '--expect-rev', '2', '--request', 'a-r1', '--evidence', 'start',
                           '--handle', TA))
        self.assertEqual((self.row('a')['state'], self.row('a')['session']), ('running', None))
        rev = self.row('a')['rev']
        self.ok(self.receipt('a', 'a-r1', TA, 's1', rev=rev))
        row = self.row('a')
        self.assertEqual((row['state'], row['term'], row['session']), ('running', TA, sess('s1')))
        self.assertIn('receipt', self.kinds('a'))

    def test_implicit_receipt_different_session_refuses(self):
        # FX-1 path: progress took the receipt, set-term --session bound s1; a receipt for s2 must not exit 0.
        self.dispatched('a')
        self.ok(self.track('progress', '--task', 'a', '--expect-rev', '2', '--request', 'a-r2', '--evidence', 'go',
                           '--handle', TA))
        self.ok(self.track('set-term', '--task', 'a', '--expect-rev', str(self.row('a')['rev']), '--term', TA,
                           '--session', 's1'))
        before, kinds = self.row('a'), self.kinds('a')
        self.refused(self.receipt('a', 'a-r2', TA, 's2', rev=2), 5, 'receipt_session_mismatch', 'set-term')
        self.assertEqual((self.row('a'), self.kinds('a')), (before, kinds))
        out = self.ok(self.receipt('a', 'a-r2', TA, 's1', rev=2))
        self.assertTrue(out['implicit_receipt'])
        self.assertEqual(self.row('a'), before)

    def test_implicit_receipt_binds_empty_session(self):
        self.dispatched('a')
        self.ok(self.track('progress', '--task', 'a', '--expect-rev', '2', '--request', 'a-r2', '--evidence', 'go'))
        out = self.ok(self.receipt('a', 'a-r2', TB, 's1', rev=2))
        self.assertTrue(out['implicit_receipt'])
        self.assertEqual((self.row('a')['term'], self.row('a')['session']), (TB, sess('s1')))


if __name__ == '__main__':
    unittest.main()
