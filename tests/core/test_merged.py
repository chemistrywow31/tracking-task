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

    def run_merged(self, task, evidence):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile))
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'),
                               'merged', '--task', task, '--expect-rev', '1', '--scope', task+'-r1',
                               '--branch', 'main', '--evidence', evidence], capture_output=True, text=True, env=env)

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


if __name__ == '__main__':
    unittest.main()
