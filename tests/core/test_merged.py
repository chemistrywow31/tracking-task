"""`track merged` against a throwaway local repository (no real worktree, no network)."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest import mock
from ttenv import BIN, load  # noqa: E402,F401

core = load('track')
merge = load('merge')


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class MergedReceipt(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        # main: base -> merge(side); origin/main points at the merge commit.
        work = self.root/'work'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(work)], check=True)
        git(work, 'commit', '-q', '--allow-empty', '-m', 'base')
        self.base = git(work, 'rev-parse', 'HEAD')
        git(work, 'checkout', '-q', '-b', 'side')
        git(work, 'commit', '-q', '--allow-empty', '-m', 'side work')
        self.side = git(work, 'rev-parse', 'HEAD')
        git(work, 'checkout', '-q', 'main')
        git(work, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
        self.merge_sha = git(work, 'rev-parse', 'HEAD')
        # Keep only a bare common git dir, as a long-lived clone would be configured.
        self.repo = self.root/'repo.git'
        subprocess.run(['git', 'clone', '-q', '--bare', str(work), str(self.repo)], check=True, capture_output=True)
        git(self.repo, 'update-ref', 'refs/remotes/origin/main', self.merge_sha)
        git(self.repo, 'update-ref', 'refs/remotes/origin/side', self.side)
        subprocess.run(['rm', '-rf', str(work)], check=True)
        self.bare_noref = self.root/'noref.git'
        subprocess.run(['git', 'init', '-q', '--bare', str(self.bare_noref)], check=True)
        self.db_path = self.root/'tasks.sqlite3'
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            for key, project in (('t-main', 'demo'), ('t-other', 'unknown-project'), ('t-gone', 'gone'),
                                 ('t-noref', 'noref')):
                db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                    last_at,check_at) VALUES (?,?,?,'review','dispatcher','term-x',?,'確認','fixture',100,100)""",
                           (key, project, key, key+'-r1'))
        db.close()
        self.profile = self.root/'profile.json'
        self.profile.write_text(json.dumps(dict(repositories=dict(
            demo=str(self.repo), gone=str(self.root/'missing.git'), noref=str(self.bare_noref)))))
        self.profile.chmod(0o600)

    def run_track(self, *args):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile))
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'),
                               *args], capture_output=True, text=True, env=env)

    def run_merged(self, task, evidence):
        return self.run_track('merged', '--task', task, '--expect-rev', '1', '--scope', task+'-r1',
                              '--branch', 'main', '--evidence', evidence)

    def snapshot(self, task):
        with sqlite3.connect(self.db_path) as db:
            return (db.execute('SELECT state,rev FROM task WHERE id=?', (task,)).fetchone(),
                    db.execute('SELECT count(*) FROM event WHERE task_id=?', (task,)).fetchone()[0],
                    db.execute('SELECT count(*) FROM milestone WHERE task_id=?', (task,)).fetchone()[0])

    def refused(self, task, evidence, message):
        before = self.snapshot(task)
        result = self.run_merged(task, evidence)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertNotIn(str(self.root), result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        self.assertEqual(self.snapshot(task), before)

    def test_merge_commit_closes_once(self):
        result = self.run_merged('t-main', self.merge_sha[:7])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.snapshot('t-main'), (('closed', 2), 1, 1))
        again = self.run_merged('t-main', self.merge_sha[:7])
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(self.snapshot('t-main'), (('closed', 2), 1, 1))

    def test_first_parent_base_is_accepted_side_commit_is_not(self):
        self.refused('t-main', self.side, 'not on origin/main first-parent history')
        self.assertEqual(self.run_merged('t-main', self.base).returncode, 0)

    def test_unknown_project(self):
        self.refused('t-other', self.merge_sha, 'no local repository configured')

    def test_missing_repository(self):
        self.refused('t-gone', self.merge_sha, 'configured local repository is missing')

    def test_missing_origin_main_ref(self):
        self.refused('t-noref', self.merge_sha, 'origin/main ref unavailable')

    def test_short_or_malformed_evidence(self):
        self.refused('t-main', self.merge_sha[:6], '7-40 lowercase hex')
        self.refused('t-main', self.merge_sha[:7].upper(), '7-40 lowercase hex')

    def test_ambiguous_prefix(self):
        fake = subprocess.CompletedProcess([], 0, 'abcdef1000\nabcdef1999\n', '')
        ok = subprocess.CompletedProcess([], 0, '', '')
        with mock.patch.dict(merge, _git=lambda root, *args: ok if args[0] == 'rev-parse' else fake):
            with self.assertRaisesRegex(ValueError, 'ambiguous'):
                merge['verify_merge']('demo', 'abcdef1', {'demo': str(self.repo)})
            merge['verify_merge']('demo', 'abcdef10', {'demo': str(self.repo)})

    def test_direct_task_note_progress_and_merged(self):
        added = self.run_track('add', '--task', 't-direct', '--project', 'demo', '--title', 'direct task',
                               '--state', 'ready', '--next-action', 'work directly', '--segment', 'dev')
        self.assertEqual(added.returncode, 0, added.stderr)
        with sqlite3.connect(self.db_path) as db:
            row = db.execute('SELECT driver,term,state,rev,run_id FROM task WHERE id=?', ('t-direct',)).fetchone()
        self.assertEqual(row, (core['paths'].driver, None, 'ready', 1, 't-direct-r1'))
        noted = self.run_track('note', '--task', 't-direct', '--expect-rev', '1', '--kind', 'reported',
                               '--evidence', 'note-1')
        self.assertEqual(noted.returncode, 0, noted.stderr)
        self.assertEqual(self.snapshot('t-direct'), (('ready', 1), 2, 0))
        progressed = self.run_track('progress', '--task', 't-direct', '--expect-rev', '1',
                                    '--request', 't-direct-r1', '--evidence', 'prog-1')
        self.assertEqual(progressed.returncode, 0, progressed.stderr)
        self.assertEqual(self.snapshot('t-direct'), (('ready', 2), 3, 0))
        before = self.snapshot('t-direct')
        for args in (
            ('note', '--task', 't-direct', '--expect-rev', '1', '--kind', 'reviewed', '--evidence', 'note-stale'),
            ('progress', '--task', 't-direct', '--expect-rev', '1', '--request', 't-direct-r1', '--evidence', 'prog-stale'),
            ('merged', '--task', 't-direct', '--expect-rev', '1', '--scope', 't-direct-r1', '--branch', 'main',
             '--evidence', self.merge_sha[:7]),
        ):
            stale = self.run_track(*args)
            self.assertNotEqual(stale.returncode, 0)
            self.assertIn('task revision changed', stale.stderr)
            self.assertEqual(self.snapshot('t-direct'), before)
        merged = self.run_track('merged', '--task', 't-direct', '--expect-rev', '2', '--scope', 't-direct-r1',
                                '--branch', 'main', '--evidence', self.merge_sha[:7])
        self.assertEqual(merged.returncode, 0, merged.stderr)
        self.assertEqual(self.snapshot('t-direct'), (('closed', 3), 4, 1))
        replay = self.run_track('merged', '--task', 't-direct', '--expect-rev', '2', '--scope', 't-direct-r1',
                                '--branch', 'main', '--evidence', self.merge_sha[:7])
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual(self.snapshot('t-direct'), (('closed', 3), 4, 1))

    def task_term(self, task):
        with sqlite3.connect(self.db_path) as db:
            return db.execute('SELECT term FROM task WHERE id=?', (task,)).fetchone()[0]

    def insert_task(self, task, state, term, driver=None):
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                last_at,check_at) VALUES (?,'demo',?,?,?,?,?,?,'fixture',100,100)""",
                       (task, task, state, driver or core['paths'].driver, term, task+'-r1', '確認'))
        db.close()

    def test_residual_term_on_waiting_blocked_ready_can_merge_and_clears_term(self):
        for state in ('waiting', 'blocked', 'ready'):
            for driver in (core['paths'].driver, 'cc'):
                with self.subTest(state=state, driver=driver):
                    self.setUp()
                    self.insert_task('t-res', state, 'term_deadbeef', driver=driver)
                    res = self.run_merged('t-res', self.merge_sha[:7])
                    self.assertEqual(res.returncode, 0, res.stderr)
                    self.assertEqual(self.snapshot('t-res'), (('closed', 2), 1, 1))
                    self.assertIsNone(self.task_term('t-res'))
                    replay = self.run_merged('t-res', self.merge_sha[:7])
                    self.assertEqual(replay.returncode, 0, replay.stderr)
                    self.assertEqual(self.snapshot('t-res'), (('closed', 2), 1, 1))
                    self.assertIsNone(self.task_term('t-res'))

    def test_merged_clears_term_on_running_and_review(self):
        for state in ('running', 'review'):
            with self.subTest(state=state):
                self.setUp()
                self.insert_task('t-act', state, 'term_deadbeef', driver='cc')
                res = self.run_merged('t-act', self.merge_sha[:7])
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(self.snapshot('t-act'), (('closed', 2), 1, 1))
                self.assertIsNone(self.task_term('t-act'))

    def test_merged_still_refuses_claiming_saved_draft_and_decision(self):
        for state in ('claiming', 'saved', 'draft', 'decision'):
            for term in (None, 'term_deadbeef'):
                with self.subTest(state=state, term=term):
                    self.setUp()
                    self.insert_task('t-no', state, term)
                    self.refused('t-no', self.merge_sha[:7], 'merge scope, target or state mismatch')

    def test_set_state_then_merged_unblocked(self):
        self.insert_task('t-parent', 'ready', None)
        for target in ('blocked', 'waiting'):
            with self.subTest(target=target):
                self.setUp()
                self.insert_task('t-parent', 'ready', None)
                self.insert_task('t-flow', 'ready', 'term_deadbeef', driver='cc')
                if target == 'waiting':
                    db = core['connect'](self.db_path)
                    with core['transaction'](db):
                        db.execute("INSERT INTO dep VALUES ('t-flow','t-parent','MERGED','t-parent-r1')")
                    db.close()
                moved = self.run_track('set-state', '--task', 't-flow', '--expect-rev', '1',
                                       '--state', target, '--reason', 'hold before merge')
                self.assertEqual(moved.returncode, 0, moved.stderr)
                self.assertIsNone(self.task_term('t-flow'))
                merged = self.run_track('merged', '--task', 't-flow', '--expect-rev', '2',
                                        '--scope', 't-flow-r1', '--branch', 'main', '--evidence', self.merge_sha[:7])
                self.assertEqual(merged.returncode, 0, merged.stderr)
                self.assertEqual(self.snapshot('t-flow'), (('closed', 3), 2, 1))
                self.assertIsNone(self.task_term('t-flow'))


if __name__ == '__main__':
    unittest.main()
