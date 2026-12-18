"""Per-project merge ref, `track close` (no-repo / duplicate close) and `track set-term`."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from ttenv import BIN, load  # noqa: E402,F401

core = load('track')
merge = load('merge')
TERM = 'term_' + '-'.join(('00002222', '3333', '4444', '8555', '666677778888'))
RUN_TERM = 'term_' + '-'.join(('00001111', '2222', '4333', '8444', '555566667777'))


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
        # A never-pushed repository: refs/heads/main has a commit, refs/remotes/origin/main does not exist.
        self.repo = self.root/'local'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'base')
        self.sha = git(self.repo, 'rev-parse', 'HEAD')
        self.db_path = self.root/'tasks.sqlite3'
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            for key, project, state, term in (('t-local', 'localonly', 'ready', None),
                                              ('t-norepo', 'norepo', 'ready', None),
                                              ('t-repo', 'hasrepo', 'ready', None),
                                              ('t-run', 'norepo', 'running', RUN_TERM),
                                              ('t-child', 'norepo', 'waiting', None)):
                db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                    last_at,check_at) VALUES (?,?,?,?,'dispatcher',?,?,'x','fixture',100,100)""",
                           (key, project, key, state, term, key+'-r1'))
            db.execute("INSERT INTO dep VALUES ('t-child','t-norepo','MERGED','t-norepo-r1')")
        db.close()
        self.profile = self.root/'profile.json'
        self.write_profile(repositories=dict(localonly=str(self.repo), hasrepo=str(self.repo)),
                           merge_refs=dict(localonly='refs/heads/main'))

    def write_profile(self, **data):
        self.profile.write_text(json.dumps(data))
        self.profile.chmod(0o600)

    def run_track(self, *args):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile))
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'),
                               *args], capture_output=True, text=True, env=env)

    def row(self, task):
        with sqlite3.connect(self.db_path) as db:
            return db.execute('SELECT state,rev,term,run_id FROM task WHERE id=?', (task,)).fetchone()

    def count(self, table, task, col='task_id'):
        with sqlite3.connect(self.db_path) as db:
            return db.execute('SELECT count(*) FROM %s WHERE %s=?' % (table, col), (task,)).fetchone()[0]

    def refused(self, message, *args):
        result = self.run_track(*args)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        self.assertNotIn(str(self.root), result.stderr)


class MergeRef(Base):
    def merged(self, task, sha):
        return self.run_track('merged', '--task', task, '--expect-rev', '1', '--scope', task+'-r1',
                              '--branch', 'main', '--evidence', sha)

    def test_configured_local_ref_is_accepted(self):
        result = self.merged('t-local', self.sha[:8])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.row('t-local')[:2], ('closed', 2))

    def test_default_ref_unchanged_without_merge_refs(self):
        # same repository, no merge_refs entry: still origin/main, which does not exist here
        self.refused('origin/main ref unavailable', 'merged', '--task', 't-repo', '--expect-rev', '1',
                     '--scope', 't-repo-r1', '--branch', 'main', '--evidence', self.sha[:8])
        self.assertEqual(self.row('t-repo')[:2], ('ready', 1))

    def test_bad_ref_values_refused(self):
        for bad in ('main', 'refs/tags/x', 'refs/heads/../x', 5):
            with self.assertRaises(ValueError, msg=bad):
                merge['verify_merge']('p', self.sha[:8], {'p': str(self.repo)}, {'p': bad})

    def test_missing_configured_ref(self):
        with self.assertRaisesRegex(ValueError, 'configured merge ref ref unavailable'):
            merge['verify_merge']('p', self.sha[:8], {'p': str(self.repo)}, {'p': 'refs/heads/nope'})

    def test_sha_not_on_configured_ref(self):
        git(self.repo, 'checkout', '-q', '-b', 'side')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'side')
        side = git(self.repo, 'rev-parse', 'HEAD')
        with self.assertRaisesRegex(ValueError, 'not on configured merge ref first-parent'):
            merge['verify_merge']('p', side[:8], {'p': str(self.repo)}, {'p': 'refs/heads/main'})


class Close(Base):
    def close(self, task, rev, evidence, reason, expect='1'):
        return self.run_track('close', '--task', task, '--expect-rev', str(rev), '--evidence', evidence,
                              '--reason', reason)

    def test_close_no_repo_item_records_receipt_and_unlocks_children(self):
        result = self.close('t-norepo', 1, 'cc-watch-agy-live', 'live in ~/.cc-watch since 12-10')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.row('t-norepo')[:2], ('closed', 2))
        self.assertEqual(self.count('event', 't-norepo'), 1)
        self.assertEqual(self.count('milestone', 't-norepo'), 1)
        self.assertEqual(self.row('t-child')[:2], ('ready', 2))  # MERGED dep satisfied
        with sqlite3.connect(self.db_path) as db:
            self.assertEqual(db.execute("SELECT kind,evidence_ref FROM event WHERE task_id='t-norepo'").fetchone(),
                             ('closed', 'live in ~/.cc-watch since 12-10'))
            self.assertEqual(db.execute("SELECT name,scope,evidence FROM milestone").fetchone(),
                             ('MERGED', 't-norepo-r1', 'cc-watch-agy-live'))

    def test_repo_project_refused_unless_duplicate_or_superseded(self):
        self.refused('use merged', 'close', '--task', 't-repo', '--expect-rev', '1', '--evidence', 'e1',
                     '--reason', 'finished long ago')
        self.assertEqual(self.row('t-repo')[:2], ('ready', 1))
        self.assertEqual(self.count('event', 't-repo'), 0)
        result = self.close('t-repo', 1, 'dup-of-other', 'duplicate')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.row('t-repo')[:2], ('closed', 2))
        self.assertEqual(self.count('event', 't-repo'), 1)
        self.assertEqual(self.count('milestone', 't-repo'), 0)  # a duplicate is not a merge

    def test_duplicate_does_not_unlock_children(self):
        self.assertEqual(self.close('t-norepo', 1, 'dup-x', 'duplicate').returncode, 0)
        self.assertEqual(self.count('milestone', 't-norepo'), 0)
        # PR-1C (NM1.4): no MERGED, and the waiting child is cascaded to blocked:parent-closed (not left waiting)
        self.assertEqual(self.row('t-child')[:2], ('blocked', 2))

    def test_stale_rev_closed_twice_and_bad_arguments_change_nothing(self):
        self.refused('revision changed', 'close', '--task', 't-norepo', '--expect-rev', '9', '--evidence', 'e2',
                     '--reason', 'no repo here')
        self.assertEqual(self.close('t-norepo', 1, 'e3', 'no repo here').returncode, 0)
        self.refused('already closed', 'close', '--task', 't-norepo', '--expect-rev', '2', '--evidence', 'e4',
                     '--reason', 'again please')
        for args in (('--evidence', 'bad evidence', '--reason', 'fine reason'),
                     ('--evidence', 'e5', '--reason', 'x'),
                     ('--evidence', 'e5')):
            result = self.run_track('close', '--task', 't-run', '--expect-rev', '1', *args)
            self.assertNotEqual(result.returncode, 0)
        self.refused('unknown task', 'close', '--task', 'nope', '--expect-rev', '1', '--evidence', 'e6',
                     '--reason', 'no such thing')
        self.assertEqual(self.row('t-run')[:2], ('running', 1))
        self.assertEqual(self.row('t-norepo')[:2], ('closed', 2))
        self.assertEqual(self.count('event', 't-norepo'), 1)


class SetTerm(Base):
    def set_term(self, task, rev, *args):
        return self.run_track('set-term', '--task', task, '--expect-rev', str(rev), *args)

    def test_repoint_bumps_rev_and_records_receipt(self):
        result = self.set_term('t-run', 1, '--term', TERM)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.row('t-run'), ('running', 2, TERM, 't-run-r1'))
        with sqlite3.connect(self.db_path) as db:
            self.assertEqual(db.execute("SELECT kind FROM event WHERE task_id='t-run'").fetchall(), [('set-term',)])
            check_at, last_action = db.execute("SELECT check_at,last_action FROM task WHERE id='t-run'").fetchone()
        self.assertEqual(last_action, 'set-term')
        self.assertGreater(check_at, 1000)  # stall check restarted from now

    def test_run_id_and_clear(self):
        self.assertEqual(self.set_term('t-run', 1, '--term', 'term_a53c4a51', '--run-id', 't-run-r2').returncode, 0)
        self.assertEqual(self.row('t-run'), ('running', 2, 'term_a53c4a51', 't-run-r2'))
        self.assertEqual(self.set_term('t-run', 2, '--clear').returncode, 0)
        self.assertEqual(self.row('t-run'), ('running', 3, None, 't-run-r2'))
        self.assertEqual(self.count('event', 't-run'), 2)

    def test_bad_handle_stale_rev_closed_and_missing_target_refused(self):
        for bad in ('11112222', 'term_' + '11112222-3333', 'term_XYZ12345', 'term_11112222; rm', 'term_'):
            self.assertNotEqual(self.set_term('t-run', 1, '--term', bad).returncode, 0, bad)
        self.assertNotEqual(self.set_term('t-run', 1).returncode, 0)
        self.assertNotEqual(self.set_term('t-run', 1, '--term', TERM, '--clear').returncode, 0)
        self.refused('revision changed', 'set-term', '--task', 't-run', '--expect-rev', '5', '--term', TERM)
        self.assertEqual(self.row('t-run')[:3], ('running', 1, RUN_TERM))
        self.assertEqual(self.close_it('t-norepo').returncode, 0)
        self.refused('already closed', 'set-term', '--task', 't-norepo', '--expect-rev', '2', '--term', TERM)
        self.assertEqual(self.count('event', 't-run'), 0)

    def close_it(self, task):
        return self.run_track('close', '--task', task, '--expect-rev', '1', '--evidence', 'e1', '--reason', 'no repo here')


class Unlink(Base):
    def setUp(self):
        super().setUp()
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('t-repo','t-norepo','MERGED','t-norepo-r1')")
            db.execute("INSERT INTO dep VALUES ('t-child','t-run','MERGED','t-run-r1')")
        db.close()

    def unlink(self, task, rev, parent, reason='spec never merges'):
        return self.run_track('unlink', '--task', task, '--expect-rev', str(rev), '--parent', parent,
                              '--reason', reason)

    def test_unlink_removes_only_that_dependency_without_a_merge_receipt(self):
        result = self.unlink('t-repo', 1, 't-norepo')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.row('t-repo')[:2], ('ready', 2))
        self.assertEqual(self.count('dep', 't-repo', 'child'), 0)
        self.assertEqual(self.count('milestone', 't-norepo'), 0)
        self.assertEqual(self.count('event', 't-repo'), 1)

    def test_waiting_child_becomes_ready_only_when_no_dependency_is_left(self):
        self.assertEqual(self.unlink('t-child', 1, 't-run').returncode, 0)
        self.assertEqual(self.row('t-child')[:2], ('waiting', 2))
        self.assertEqual(self.unlink('t-child', 2, 't-norepo').returncode, 0)
        self.assertEqual(self.row('t-child')[:2], ('ready', 3))

    def test_refusals_change_nothing(self):
        self.refused('no such dependency', 'unlink', '--task', 't-repo', '--expect-rev', '1', '--parent', 't-run',
                     '--reason', 'not a parent')
        self.refused('revision changed', 'unlink', '--task', 't-repo', '--expect-rev', '4', '--parent', 't-norepo',
                     '--reason', 'stale rev here')
        self.assertEqual(self.row('t-repo')[:2], ('ready', 1))
        self.assertEqual(self.count('dep', 't-repo', 'child'), 1)
        self.assertEqual(self.count('event', 't-repo'), 0)


SECRETS = ('api_key=' + 'sk-' + 'abc123456789', 'pushed with ' + 'ghp_' + 'abcdefghijklmnop1234', 'password: hunter2x')


class ReasonScan(Base):
    """close / unlink --reason go through the same scanner as track add (add_invalid, exit 4), before any write."""
    def setUp(self):
        super().setUp()
        with sqlite3.connect(self.db_path) as db:
            db.execute("INSERT INTO dep VALUES ('t-repo','t-norepo','MERGED','t-norepo-r1')")

    def assert_add_invalid(self, result, reason):
        self.assertEqual(result.returncode, 4, result.stderr)
        self.assertEqual(json.loads(result.stderr)['error'], 'add_invalid')
        self.assertEqual(json.loads(result.stderr)['detail'], {'field': 'reason'})
        self.assertNotIn(reason, result.stderr)

    def test_close_reason_scanned(self):
        for reason in SECRETS:
            with self.subTest(reason=reason):
                r = self.run_track('close', '--task', 't-norepo', '--expect-rev', '1', '--evidence', 'e1', '--reason', reason)
                self.assert_add_invalid(r, reason)
                self.assertEqual(self.row('t-norepo')[:2], ('ready', 1))
                self.assertEqual((self.count('event', 't-norepo'), self.count('milestone', 't-norepo')), (0, 0))
                self.assertEqual(self.row('t-child')[:2], ('waiting', 1))

    def test_unlink_reason_scanned(self):
        for reason in SECRETS:
            with self.subTest(reason=reason):
                r = self.run_track('unlink', '--task', 't-repo', '--expect-rev', '1', '--parent', 't-norepo', '--reason', reason)
                self.assert_add_invalid(r, reason)
                self.assertEqual(self.row('t-repo')[:2], ('ready', 1))
                self.assertEqual(self.count('dep', 't-repo', 'child'), 1)   # dep row kept
                self.assertEqual(self.count('event', 't-repo'), 0)

    def test_ids_and_shas_still_accepted(self):  # after the scanner false-positive fix (9175939)
        reason = 'dup of 8f114cb04a02e091be5cacd8acbf645031f3ef80, see spec-tt-close-unlink-reason-secret-scan-20261212.md'
        r = self.run_track('unlink', '--task', 't-repo', '--expect-rev', '1', '--parent', 't-norepo', '--reason', reason)
        self.assertEqual(r.returncode, 0, r.stderr)
        with sqlite3.connect(self.db_path) as db:
            self.assertEqual(db.execute("SELECT evidence_ref FROM event WHERE task_id='t-repo'").fetchone(), (reason,))


if __name__ == '__main__':
    unittest.main()
