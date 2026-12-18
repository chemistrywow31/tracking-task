"""PR-G1 tt-term-in-use-guard: a plain `receipt` and a `dispatch` of a task that already carries a term refuse with
exit 5 `term_in_use` (detail.holder={task,state,term,run_id}) instead of leaking the live_term IntegrityError as
exit 3 `db_error`. Temporary DB, profile and state only (Env from test_close_cascade)."""
import unittest
from test_close_cascade import Env, TA  # noqa: E402


class TermInUseGuard(Env):
    def receipt(self, key, rev, request, term, session='sess-1'):
        return self.track('receipt', '--task', key, '--expect-rev', str(rev), '--request', request, '--term', term,
                          '--session', session)

    def test_plain_receipt_term_in_use(self):
        self.task('a', state='running', term=TA)
        self.task('b')
        self.ok(self.track('dispatch', '--task', 'b', '--expect-rev', '1', '--request', 'b-r2'))
        before = self.row('b')
        p = self.refused(self.receipt('b', before['rev'], 'b-r2', TA), 5, 'term_in_use')
        self.assertEqual(p['detail']['holder'], dict(task='a', state='running', term=TA, run_id='a-r1'))
        self.assertEqual({k: p['detail'][k] for k in ('task', 'state', 'term', 'run_id', 'rev', 'request')},
                         dict(task='b', state='claiming', term=None, run_id='b-r2', rev=before['rev'], request='b-r2'))
        self.assertEqual(self.row('b'), before)
        self.assertEqual((self.row('b')['state'], self.row('b')['term']), ('claiming', None))
        self.assertNotIn('receipt', self.kinds('b'))

    def test_saved_receipt_term_in_use(self):
        self.task('a', state='running', term=TA)
        self.task('b', state='saved')
        before, kinds = self.row('b'), self.kinds('b')
        p = self.refused(self.receipt('b', before['rev'], 'b-r1', TA), 5, 'term_in_use')
        self.assertEqual(p['detail']['holder'], dict(task='a', state='running', term=TA, run_id='a-r1'))
        self.assertEqual((p['detail']['task'], p['detail']['state'], p['detail']['request']), ('b', 'saved', 'b-r1'))
        self.assertEqual(self.row('b'), before)
        self.assertEqual(self.kinds('b'), kinds)

    def test_dispatch_prebound_term_in_use(self):
        self.task('a')
        self.task('b')
        for key in ('b', 'a'):  # b is pre-bound while a is still ready
            self.ok(self.track('set-term', '--task', key, '--expect-rev', str(self.row(key)['rev']), '--term', TA))
        a = self.row('a')
        self.ok(self.track('progress', '--task', 'a', '--expect-rev', str(a['rev']), '--request', a['run_id'],
                           '--evidence', 'step-1', '--handle', TA))
        self.assertEqual(self.row('a')['state'], 'running')
        before, kinds = self.row('b'), self.kinds('b')
        p = self.refused(self.track('dispatch', '--task', 'b', '--expect-rev', str(before['rev']), '--request', 'b-r2'),
                         5, 'term_in_use')
        self.assertEqual(p['detail']['holder']['task'], 'a')
        self.assertEqual(p['detail']['holder'], dict(task='a', state='running', term=TA, run_id='a-r1'))
        self.assertEqual((p['detail']['task'], p['detail']['state'], p['detail']['request']), ('b', 'ready', 'b-r2'))
        self.assertEqual(self.row('b'), before)
        self.assertEqual(self.kinds('b'), kinds)
        self.assertNotIn('dispatch', self.kinds('b'))
        self.assertEqual(self.sql("SELECT count(*) FROM event WHERE event_key='b-r2'"), [(0,)])

    def test_dispatch_prebound_term_free_still_works(self):
        self.task('b')
        self.ok(self.track('set-term', '--task', 'b', '--expect-rev', '1', '--term', TA))
        self.ok(self.track('dispatch', '--task', 'b', '--expect-rev', str(self.row('b')['rev']), '--request', 'b-r2'))
        self.assertEqual((self.row('b')['state'], self.row('b')['term']), ('claiming', TA))


if __name__ == '__main__':
    unittest.main()
