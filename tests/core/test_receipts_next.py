"""`merged --shared-receipt`, `fix-receipt`, `set-next` and the .md allowance in the sensitive-text scan."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from ttenv import BIN, load  # noqa: E402,F401

core = load('track')
store = load('store')


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root/'local'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        self.shas = []
        for n in range(3):
            git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'c%d' % n)
            self.shas.append(git(self.repo, 'rev-parse', 'HEAD'))
        git(self.repo, 'checkout', '-q', '-b', 'side')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'side')
        self.side = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', 'main')
        self.db_path = self.root/'tasks.sqlite3'
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            for key in ('t-a', 't-b', 't-c'):
                db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                    last_at,check_at) VALUES (?,'p',?,'review','dispatcher','term_0088951f',?,'x','fixture',100,100)""",
                           (key, key, key+'-r1'))
        db.close()
        self.profile = self.root/'profile.json'
        self.profile.write_text(json.dumps(dict(repositories=dict(p=str(self.repo)),
                                                merge_refs=dict(p='refs/heads/main'))))
        self.profile.chmod(0o600)

    def run_track(self, *args):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile))
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'),
                               *args], capture_output=True, text=True, env=env)

    def merged(self, task, sha, *extra, rev=1):
        return self.run_track('merged', '--task', task, '--expect-rev', str(rev), '--scope', task+'-r1',
                              '--branch', 'main', '--evidence', sha, *extra)

    def q(self, sql, *args):
        with sqlite3.connect(self.db_path) as db:
            return db.execute(sql, args).fetchall()

    def row(self, task):
        return self.q('SELECT state,rev FROM task WHERE id=?', task)[0]

    def ok(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)

    def refused(self, result, message):
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertNotIn('Traceback', result.stderr)


class SharedReceipt(Base):
    def test_plain_reuse_is_refused_including_prefix_overlap(self):
        self.ok(self.merged('t-a', self.shas[1][:8]))
        before = self.q('SELECT count(*) FROM event')
        self.refused(self.merged('t-b', self.shas[1][:8]), 'receipt already used')
        self.refused(self.merged('t-b', self.shas[1][:12]), 'receipt already used')
        self.refused(self.merged('t-b', self.shas[1][:7]), 'receipt already used')
        self.assertEqual(self.row('t-b'), ('review', 1))
        self.assertEqual(self.q('SELECT count(*) FROM event'), before)

    def test_shared_receipt_closes_a_second_item_and_names_the_sharing(self):
        self.ok(self.merged('t-a', self.shas[1][:8]))
        self.ok(self.merged('t-b', self.shas[1][:8], '--shared-receipt', '--reason', 'one squash covers both'))
        self.assertEqual(self.row('t-b'), ('closed', 2))
        (key, ref), = self.q("SELECT event_key,evidence_ref FROM event WHERE source='merge' AND task_id='t-b'")
        self.assertEqual(key, 'shared:'+self.shas[1][:8]+':t-b')
        self.assertIn('first holder: t-a', ref)
        self.assertIn('one squash covers both', ref)
        self.assertEqual(self.q("SELECT evidence FROM milestone WHERE task_id='t-b'"), [(self.shas[1][:8],)])
        # a shared receipt does not make the sha free for plain reuse
        self.refused(self.merged('t-c', self.shas[1][:8]), 'receipt already used')

    def test_shared_needs_reason_and_a_sha_on_the_merge_ref(self):
        result = self.merged('t-b', self.shas[1][:8], '--shared-receipt')
        self.assertEqual(result.returncode, 2)
        self.assertIn('requires --reason', result.stderr)
        self.refused(self.merged('t-b', self.side[:8], '--shared-receipt', '--reason', 'not on main'),
                     'not on configured merge ref')
        self.assertEqual(self.row('t-b'), ('review', 1))
        self.assertEqual(self.q("SELECT count(*) FROM event WHERE task_id='t-b'"), [(0,)])


class FixReceipt(Base):
    def fix(self, task, rev, sha, reason='wrong commit recorded'):
        return self.run_track('fix-receipt', '--task', task, '--expect-rev', str(rev), '--evidence', sha,
                              '--reason', reason)

    def test_fix_supersedes_old_receipt_keeps_history_and_frees_the_sha(self):
        self.ok(self.merged('t-a', self.shas[2][:7]))
        rows_before = self.q('SELECT count(*) FROM event')[0][0]
        self.ok(self.fix('t-a', 2, self.shas[1][:7]))
        self.assertEqual(self.row('t-a'), ('closed', 3))
        self.assertEqual(self.q("SELECT evidence FROM milestone WHERE task_id='t-a'"), [(self.shas[1][:7],)])
        self.assertEqual(self.q("SELECT source,kind FROM event WHERE task_id='t-a' AND event_key=?", self.shas[2][:7]),
                         [('merge-superseded', 'merged-superseded')])
        new = self.q("SELECT evidence_ref FROM event WHERE source='merge' AND task_id='t-a'")
        self.assertEqual(new, [('fix-receipt: wrong commit recorded (supersedes '+self.shas[2][:7]+')',)])
        self.assertEqual(self.q("SELECT evidence_ref FROM event WHERE source='action' AND task_id='t-a'"),
                         [('wrong commit recorded',)])
        self.assertEqual(self.q('SELECT count(*) FROM event')[0][0], rows_before+2)  # nothing deleted
        self.ok(self.merged('t-b', self.shas[2][:7]))  # the freed sha closes the right item plainly
        self.assertEqual(self.row('t-b'), ('closed', 2))

    def test_refusals_change_nothing(self):
        self.ok(self.merged('t-a', self.shas[2][:7]))
        self.ok(self.merged('t-b', self.shas[0][:7]))
        snapshot = (self.q('SELECT * FROM event ORDER BY source,event_key'), self.q('SELECT * FROM milestone ORDER BY task_id'))
        self.refused(self.fix('t-c', 1, self.shas[1][:7]), 'no merge receipt to correct')  # not closed
        self.refused(self.fix('t-a', 2, self.shas[2][:7]), 'equals the current receipt')
        self.refused(self.fix('t-a', 2, self.side[:7]), 'not on configured merge ref')
        self.refused(self.fix('t-a', 2, self.shas[0][:7]), 'receipt already used')  # held by t-b
        self.refused(self.fix('t-a', 9, self.shas[1][:7]), 'revision changed')
        self.assertEqual((self.q('SELECT * FROM event ORDER BY source,event_key'),
                          self.q('SELECT * FROM milestone ORDER BY task_id')), snapshot)
        self.assertEqual(self.row('t-a'), ('closed', 2))


class SetNext(Base):
    def set_next(self, task, rev, text):
        return self.run_track('set-next', '--task', task, '--expect-rev', str(rev), '--text', text)

    def test_set_next_updates_text_with_receipt(self):
        text = '依 cc-dev-svcreq-26-pagecss-20261211.md 派工；剩 #9 等 owner'
        self.ok(self.set_next('t-a', 1, text))
        self.assertEqual(self.q("SELECT next_action,rev,state,last_action FROM task WHERE id='t-a'"),
                         [(text, 2, 'review', 'fixture')])  # a note is not progress: last_action stays
        self.assertEqual(self.q("SELECT kind FROM event WHERE task_id='t-a'"), [('set-next',)])

    def test_secret_like_or_bad_text_refused_without_change(self):
        for bad in ('token: abc', 'ghp_' + 'a1'*10, 'x' + 'a1b2'*9, 'ghp_' + 'a1'*10 + '.md', '', 'a\x07b',
                    'see ' + 'someone' + '@example.com', 'z'*201):
            result = self.set_next('t-a', 1, bad)
            self.assertNotEqual(result.returncode, 0, bad)
            self.assertNotIn('Traceback', result.stderr)
        self.refused(self.set_next('t-a', 4, 'fine text'), 'revision changed')
        self.assertEqual(self.q("SELECT next_action,rev FROM task WHERE id='t-a'"), [('x', 1)])
        self.assertEqual(self.q("SELECT count(*) FROM event WHERE task_id='t-a'"), [(0,)])

    def test_scan_allows_md_and_slug_ids(self):
        self.assertEqual(store['scan']('see cc-dev-svcreq-26-pagecss-20261211.md now'), [])
        self.assertEqual(store['scan']('briefs/demo-proj/REQ-95-svcreq-notes-20261210-v2x.md'), [])
        for ok in ('cc-dev-svcreq-26-pagecss-20261211', 'cc-dev-svcreq-26-pagecss-20261211.mdx',
                   'cc-dev-svcreq-26-pagecss-20261211.md5'):
            self.assertEqual(store['scan'](ok), [], ok)
        for bad in ('cc-dev-svcreq-26-pagecss-20261211-v2x.mdx', 'cc-dev-svcreq-26-pagecss-20261211-v2x.md5',
                    'ghp_' + 'a1'*10 + '.md'):
            self.assertTrue(store['scan'](bad), bad)


SECRETS = ('api_key=' + 'sk-' + 'abc123456789', 'password: hunter2x')


class ReasonScan(Base):
    def assert_add_invalid(self, result, reason):
        self.assertEqual(result.returncode, 4, result.stderr)
        self.assertEqual(json.loads(result.stderr)['error'], 'add_invalid')
        self.assertEqual(json.loads(result.stderr)['detail'], {'field': 'reason'})
        self.assertNotIn(reason, result.stderr)

    def test_merged_reason_scanned_plain_and_shared(self):
        self.ok(self.merged('t-a', self.shas[1][:8]))
        for extra in ((), ('--shared-receipt',)):
            for reason in SECRETS:
                with self.subTest(extra=extra, reason=reason):
                    before = self.q('SELECT count(*) FROM event')
                    r = self.merged('t-b', self.shas[1 if extra else 2][:8], *extra, '--reason', reason)
                    self.assert_add_invalid(r, reason)
                    self.assertEqual(self.row('t-b'), ('review', 1))
                    self.assertEqual(self.q('SELECT count(*) FROM event'), before)

    def test_fix_receipt_reason_scanned_before_relabel(self):
        self.ok(self.merged('t-a', self.shas[2][:7]))
        for reason in SECRETS:
            with self.subTest(reason=reason):
                r = self.run_track('fix-receipt', '--task', 't-a', '--expect-rev', '2', '--evidence', self.shas[1][:7],
                                   '--reason', reason)
                self.assert_add_invalid(r, reason)
                self.assertEqual(self.q("SELECT source FROM event WHERE task_id='t-a' AND event_key=?", self.shas[2][:7]),
                                 [('merge',)])                         # old receipt not relabelled
                self.assertEqual(self.q("SELECT evidence FROM milestone WHERE task_id='t-a'"), [(self.shas[2][:7],)])
                self.assertEqual(self.row('t-a'), ('closed', 2))
        self.ok(self.run_track('fix-receipt', '--task', 't-a', '--expect-rev', '2', '--evidence', self.shas[1][:7],
                               '--reason', 'wrong commit recorded'))

    def test_scan_precedes_lookup_replay_and_git(self):
        """The reason is checked once at the top of handle_command: before the task lookup, the merged replay
        and git verify_merge (each of those would otherwise answer first: missing / rc 0 / merge_refused)."""
        secret = SECRETS[1]
        with self.subTest('before task lookup'):
            r = self.run_track('close', '--task', 'nope', '--expect-rev', '1', '--evidence', 'e1', '--reason', secret)
            self.assert_add_invalid(r, secret)
        with self.subTest('before merged replay'):
            self.ok(self.merged('t-a', self.shas[1][:8]))
            before = self.q('SELECT count(*) FROM event')
            r = self.merged('t-a', self.shas[1][:8], '--reason', secret)
            self.assert_add_invalid(r, secret)
            self.assertEqual(self.q('SELECT count(*) FROM event'), before)
        with self.subTest('before git verify_merge'):
            self.ok(self.merged('t-b', self.shas[2][:7]))
            r = self.run_track('fix-receipt', '--task', 't-b', '--expect-rev', '2', '--evidence', self.side[:7],
                               '--reason', secret)
            self.assert_add_invalid(r, secret)
            self.assertNotIn('merge_refused', r.stderr)


if __name__ == '__main__':
    unittest.main()
