"""PR-1A: structured repositories, local/remote/artifact merge targets, local-only publish-check and
non-shared merge reasons (AT-F2a (1), AT-F2c (1)(3), AT-SEC zero fetch/push). Temp repos and fixture DB only."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest import mock
from ttenv import BIN, load  # noqa: E402,F401

core = load('track')
merge = load('merge')
paths = load('paths')
projects = vars(__import__('tt.ui.projects', fromlist=['x']))

NETWORK = ('fetch', 'push', 'pull', 'ls-remote')


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


TASKS = {'t-str': 'tt_str', 't-gitdir': 'tt_git', 't-never': 'tt_never', 't-legacy': 'legacy',
         't-remote': 'remote_p', 't-art': 'cc-watch', 't-bad': 'bad', 't-reason': 'tt_str', 't-plain': 'tt_git'}


class LocalMerge(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.work = work = self.root/'work'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(work)], check=True)
        self.commits = []
        for n in range(5):
            git(work, 'commit', '-q', '--allow-empty', '-m', 'c%d' % n)
            self.commits.append(git(work, 'rev-parse', 'HEAD'))
        git(work, 'checkout', '-q', '-b', 'side')
        git(work, 'commit', '-q', '--allow-empty', '-m', 'side work')
        self.side = git(work, 'rev-parse', 'HEAD')
        git(work, 'checkout', '-q', 'main')
        git(work, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
        self.merge_sha = git(work, 'rev-parse', 'HEAD')
        self.artifact = self.root/'artifact-dir'
        self.artifact.mkdir()
        self.repos = dict(
            tt_str=str(work),
            tt_git=dict(path=str(work/'.git'), target_kind='local', target_branch='main', remote='origin',
                        push_policy='owner-gated'),
            tt_never=dict(path=str(work), target_kind='local', push_policy='never', briefs_root=str(self.root)),
            legacy=str(work),
            remote_p=dict(path=str(work/'.git'), target_kind='remote', remote='origin', target_branch='main'),
            **{'cc-watch': dict(path=str(self.artifact), target_kind='artifact')},
            bad=dict(path=str(work), target_kind='weird'))
        self.merge_refs = dict(tt_str='refs/heads/main')
        self.profile = self.root/'profile.json'
        self.profile.write_text(json.dumps(dict(repositories=self.repos, merge_refs=self.merge_refs)))
        self.profile.chmod(0o600)
        self.db_path = self.root/'tasks.sqlite3'
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            for key, project in TASKS.items():
                db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                    last_at,check_at) VALUES (?,?,?,'review','dispatcher','term-x',?,'確認','fixture',100,100)""",
                           (key, project, key, key+'-r1'))
        db.close()
        self.env = dict(os.environ, GG_TRACKING_PROFILE=str(self.profile))

    def run_track(self, *args):
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), '--watch', str(self.root/'watch'),
                               *args], capture_output=True, text=True, env=self.env)

    def merged(self, task, sha, *extra, rev='1'):
        return self.run_track('merged', '--task', task, '--expect-rev', rev, '--scope', task+'-r1',
                              '--branch', 'main', '--evidence', sha, *extra)

    def rows(self, sql, *params):
        with sqlite3.connect(self.db_path) as db:
            return db.execute(sql, params).fetchall()

    def state(self, task):
        return self.rows('SELECT state,rev FROM task WHERE id=?', task)[0]

    def show(self, task):
        result = self.run_track('show', '--task', task)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    # ------------------------------------------------------------ AT-F2a (1): resolver + verify_merge

    def test_resolver_keeps_string_and_merge_refs(self):
        resolve = paths['repository']
        profile = dict(repositories=self.repos, merge_refs=self.merge_refs)
        self.assertEqual(resolve('tt_str', profile), dict(
            path=str(self.work), target_kind='local', target_branch='main', remote='origin', push_policy=None,
            briefs_root=None))
        self.assertEqual(resolve('legacy', profile)['target_kind'], 'remote')
        self.assertEqual(resolve('tt_git', profile)['push_policy'], 'owner-gated')
        self.assertEqual(resolve('cc-watch', profile)['target_kind'], 'artifact')
        self.assertIsNone(resolve('nope', profile))
        with self.assertRaises(ValueError):
            resolve('bad', profile)
        with self.assertRaises(ValueError):
            resolve('x', dict(repositories=dict(x=dict(path=str(self.work), target_kind='local', target_branch='a..b'))))
        with self.assertRaises(ValueError):  # a structured entry must name its target kind
            resolve('x', dict(repositories=dict(x=dict(path=str(self.work)))))
        self.assertEqual(merge['merge_ref']('tt_str', self.merge_refs), 'refs/heads/main')
        self.assertEqual(merge['merge_ref']('legacy', self.merge_refs), merge['REF'])

    def test_local_merge_on_working_tree_string_with_merge_refs(self):
        result = self.merged('t-str', self.merge_sha[:8])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state('t-str'), ('closed', 2))

    def test_local_merge_on_git_dir(self):
        refused = self.merged('t-gitdir', self.side)
        self.assertEqual(refused.returncode, 4)
        self.assertIn('first-parent history', refused.stderr)
        self.assertNotIn(str(self.root), refused.stderr)
        result = self.merged('t-gitdir', self.commits[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state('t-gitdir'), ('closed', 2))

    def test_legacy_string_without_merge_refs_still_needs_origin_main(self):
        refused = self.merged('t-legacy', self.merge_sha)
        self.assertEqual(refused.returncode, 4)
        self.assertIn('origin/main ref unavailable', refused.stderr)

    def test_remote_kind_uses_local_remote_tracking_ref(self):
        self.assertEqual(self.merged('t-remote', self.commits[2]).returncode, 4)
        git(self.work, 'update-ref', 'refs/remotes/origin/main', self.merge_sha)
        result = self.merged('t-remote', self.commits[2])
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_artifact_refused_exit_4(self):
        self.assertEqual(core['EXIT']['artifact_project_no_git_merge'], 4)
        result = self.merged('t-art', self.merge_sha)
        self.assertEqual(result.returncode, 4)
        self.assertEqual(json.loads(result.stderr.strip().splitlines()[-1])['error'], 'artifact_project_no_git_merge')
        self.assertEqual(self.state('t-art'), ('review', 1))
        with self.assertRaises(merge['MergeError']) as caught:
            merge['verify_merge']('cc-watch', self.merge_sha, self.repos, self.merge_refs)
        self.assertEqual(caught.exception.code, 'artifact_project_no_git_merge')

    def test_invalid_entry_refused(self):
        result = self.merged('t-bad', self.merge_sha)
        self.assertEqual(result.returncode, 4)
        self.assertIn('repository entry', result.stderr)
        self.assertNotIn(str(self.root), result.stderr)

    # ------------------------------------------------------------ AT-F2a (1): publish-check

    def test_publish_check_local_only(self):
        self.assertEqual(self.merged('t-gitdir', self.commits[1]).returncode, 0)
        self.assertEqual(self.merged('t-never', self.commits[2]).returncode, 0)
        before = self.run_track('publish-check')
        self.assertEqual(before.returncode, 0, before.stderr)
        out = json.loads(before.stdout)
        self.assertEqual(out['published'], [])
        skipped = {s['project']: s['reason'] for s in out['skipped']}
        self.assertEqual(skipped['tt_git'], 'remote_ref_unavailable')
        self.assertEqual(skipped['tt_never'], 'push_policy_never')
        self.assertEqual(skipped['cc-watch'], 'artifact')
        self.assertEqual(skipped['remote_p'], 'remote_target')
        self.assertNotIn(str(self.root), before.stdout)
        git(self.work, 'update-ref', 'refs/remotes/origin/main', self.commits[0])
        behind = json.loads(self.run_track('publish-check').stdout)
        self.assertEqual((behind['published'], behind['pending']), ([], ['t-gitdir']))
        git(self.work, 'update-ref', 'refs/remotes/origin/main', self.merge_sha)
        after = json.loads(self.run_track('publish-check').stdout)
        self.assertEqual(after['published'], [dict(task='t-gitdir', sha=self.commits[1])])
        self.assertEqual(self.rows("SELECT task_id,scope,evidence FROM milestone WHERE name='PUBLISHED'"),
                         [('t-gitdir', 't-gitdir-r1', self.commits[1])])
        self.assertEqual(self.state('t-gitdir'), ('closed', 2))
        again = json.loads(self.run_track('publish-check', '--project', 'tt_git').stdout)
        self.assertEqual(again['published'], [])
        self.assertEqual(len(self.rows("SELECT 1 FROM milestone WHERE name='PUBLISHED'")), 1)

    # ------------------------------------------------------------ AT-SEC: zero fetch/push

    def test_no_network_git_via_path_shim(self):
        shim = self.root/'shim'
        shim.mkdir()
        log = self.root/'git.log'
        (shim/'git').write_text('#!/bin/sh\nprintf "%%s\\n" "$*" >> %s\nexec %s "$@"\n' % (log, shutil.which('git')))
        (shim/'git').chmod(0o700)
        self.env['PATH'] = str(shim)+os.pathsep+self.env.get('PATH', '')
        self.assertEqual(self.merged('t-gitdir', self.commits[1]).returncode, 0)
        self.merged('t-art', self.merge_sha)
        self.merged('t-remote', self.commits[2])
        git(self.work, 'update-ref', 'refs/remotes/origin/main', self.merge_sha)
        self.assertEqual(self.run_track('publish-check').returncode, 0)
        calls = log.read_text().splitlines()
        self.assertTrue(calls)
        self.assertFalse([c for c in calls if set(c.split()) & set(NETWORK)], calls)

    def test_no_network_git_in_process(self):
        calls = []
        real = subprocess.run

        def recording(argv, *args, **kwargs):
            calls.append(list(argv))
            return real(argv, *args, **kwargs)
        git(self.work, 'update-ref', 'refs/remotes/origin/main', self.merge_sha)
        db = core['connect'](self.db_path)
        with core['transaction'](db):
            core['milestone'](db, 't-plain', 'MERGED', 't-plain-r1', 100, self.commits[3])
            db.execute("UPDATE task SET state='closed' WHERE id='t-plain'")
        with mock.patch.object(subprocess, 'run', recording):
            merge['verify_merge']('tt_git', self.commits[3], self.repos, self.merge_refs)
            with core['transaction'](db):
                out = core['publish_check'](db, 200, repositories=self.repos, merge_refs=self.merge_refs)
        db.close()
        self.assertIn(dict(task='t-plain', sha=self.commits[3]), out['published'])
        self.assertTrue(calls)
        self.assertFalse([c for c in calls if set(c) & set(NETWORK)], calls)

    # ------------------------------------------------------------ AT-F2c (1)(3)

    def test_non_shared_reason_persisted_and_shown(self):
        reason = 'local squash: after review (PASS)'
        result = self.merged('t-reason', self.commits[4], '--reason', reason)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.rows("SELECT event_key,evidence_ref FROM event WHERE source='merge' AND task_id='t-reason'"),
                         [(self.commits[4], 'merge-receipt: '+reason)])
        self.assertEqual(self.rows("SELECT evidence FROM milestone WHERE task_id='t-reason' AND name='MERGED'"),
                         [(self.commits[4],)])
        db = core['connect'](self.db_path)
        self.assertEqual(core['merge_holder'](db, self.commits[4]), 't-reason')
        db.close()
        self.assertEqual(self.show('t-reason')['merge_reason'], reason)
        # AT-F2c (3): fix-receipt reason replaces it.
        fixed = self.run_track('fix-receipt', '--task', 't-reason', '--expect-rev', '2', '--evidence', self.commits[0],
                               '--reason', 'corrected squash sha')
        self.assertEqual(fixed.returncode, 0, fixed.stderr)
        self.assertEqual(self.rows("SELECT evidence_ref FROM event WHERE source='merge' AND task_id='t-reason'"),
                         [('fix-receipt: corrected squash sha (supersedes '+self.commits[4]+')',)])
        self.assertEqual(self.show('t-reason')['merge_reason'], 'fix-receipt: corrected squash sha')
        self.assertEqual(self.rows("SELECT evidence FROM milestone WHERE task_id='t-reason' AND name='MERGED'"),
                         [(self.commits[0],)])

    def test_merge_without_reason_shows_null(self):
        self.assertEqual(self.merged('t-str', self.merge_sha).returncode, 0)
        self.assertEqual(self.rows("SELECT evidence_ref FROM event WHERE source='merge' AND task_id='t-str'"),
                         [('merge-receipt',)])
        self.assertIsNone(self.show('t-str')['merge_reason'])
        self.assertIsNone(self.show('t-art')['merge_reason'])

    def test_merge_reason_parse(self):
        parse = core['merge_reason']
        self.assertEqual(parse('shared-receipt (first holder: none): a: b (c)'), 'a: b (c)')
        self.assertEqual(parse('fix-receipt: x (y) (supersedes abcdef1)'), 'fix-receipt: x (y)')
        self.assertIsNone(parse('fix-receipt; supersedes abcdef1'))
        self.assertIsNone(parse('merge-receipt'))

    # ------------------------------------------------------------ projects UI

    def test_projects_reads_structured_entries_without_paths(self):
        for key in ('tt_git', 'tt_never', 'cc-watch', 'tt_str'):
            bound, display = projects['repo_status'](key, self.repos)
            self.assertTrue(bound, key)
            self.assertNotIn(str(self.root), display)
        self.assertEqual(projects['repo_status']('bad', self.repos), (False, projects['UNBOUND']))
        self.assertEqual(projects['repo_status']('tt_never', self.repos)[1], '~/…/work')


if __name__ == '__main__':
    unittest.main()
