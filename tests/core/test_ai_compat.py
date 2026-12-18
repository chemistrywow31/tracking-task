"""PR-2A backward compatibility: zero DB migration, legacy claim/CLI, owner-* aliases and TT_* env fallback."""
import importlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, load  # noqa: E402

core = load('track')
paths_mod = importlib.import_module('tt.paths')
catalog_mod = importlib.import_module('tt.catalog')
delivery_mod = importlib.import_module('tt.delivery')
quota_mod = importlib.import_module('tt.quota')
import tt.core_ops as ops  # noqa: E402

TA = 'term_aaaa1111'


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class LegacyCompatTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root / 'repo'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'init')
        self.sha = git(self.repo, 'rev-parse', 'HEAD')
        self.state = self.root / 'state'
        self.db_path = self.root / 'tasks.sqlite3'
        self.db = core['connect'](self.db_path)
        self.addCleanup(self.db.close)
        self.cat_path = self.root / 'catalog.json'
        self.cat_path.write_text(EXAMPLES.joinpath('model-catalog.example.json').read_text())
        self.cat_path.chmod(0o600)
        self.profile = self.root / 'profile.json'
        self.profile.write_text(json.dumps(dict(
            state=str(self.state),
            legacy_push_policies=['legacy-gated'],
            legacy_close_reasons=['legacy-decided'],
            repositories=dict(
                gitp=dict(path=str(self.repo), target_kind='local', target_branch='main', push_policy='owner-gated'),
                legp=dict(path=str(self.repo), target_kind='local', target_branch='main', push_policy='legacy-gated'),
            ),
        )))
        self.profile.chmod(0o600)

    def env(self, **extra):
        out = dict(os.environ, TT_PROFILE=str(self.profile), TT_DB=str(self.db_path),
                   TT_STATE_ROOT=str(self.state), TT_MODEL_CATALOG=str(self.cat_path))
        out.pop('ORCA_TERMINAL_HANDLE', None)
        out.update(extra)
        return out

    def track(self, *args, **extra):
        return subprocess.run([str(BIN / 'track'), *args], capture_output=True, text=True, env=self.env(**extra))

    def test_zero_schema_migration_and_legacy_rows_readable(self):
        tables_before = sorted(r[0] for r in self.db.execute("SELECT name FROM sqlite_schema WHERE type='table'"))
        # Simulate historical rows with baseline=0 and no ai-op events.
        self.db.execute(
            "INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at,baseline)"
            " VALUES ('hist-closed','demo','Old closed','closed','dispatcher','hist-closed-r1','done','close',500,500,0)"
        )
        self.db.execute(
            "INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at,baseline)"
            " VALUES ('hist-ready','demo','Old ready','ready','dispatcher','hist-ready-r1','go','fixture',600,600,0)"
        )
        self.db.commit()
        snap_c = ops.task_snapshot(self.db, self.db.execute("SELECT * FROM task WHERE id='hist-closed'").fetchone(), 900)
        self.assertEqual((snap_c['metrics']['created_at'], snap_c['metrics']['closed_at']), (500, 500))
        nxt = ops.next(self.db, dict(project='demo'), now=900, catalog_path=str(self.cat_path))
        self.assertEqual([c['task']['id'] for c in nxt['result']['candidates']], ['hist-ready'])
        self.assertEqual(nxt['task']['metrics']['queue_wait_sec'], 300)
        tables_after = sorted(r[0] for r in self.db.execute("SELECT name FROM sqlite_schema WHERE type='table'"))
        self.assertEqual(tables_before, tables_after)

    def test_legacy_claim_without_task_or_input_unchanged(self):
        self.assertEqual(self.track('add', '--task', 'leg-1', '--project', 'demo', '--title', 'Legacy',
                                    '--state', 'ready', '--next-action', 'go', '--segment', 'dev',
                                    '--new-project').returncode, 0)
        # Bare `track claim` returns original wake-batch list (NOT tt.ai.v1 envelope).
        r = self.track('claim')
        self.assertEqual(r.returncode, 0, r.stderr)
        items = json.loads(r.stdout)
        self.assertIsInstance(items, list)
        self.assertEqual(len(items), 1)
        self.assertEqual(set(items[0]), {'batch', 'task', 'project', 'rev', 'reason', 'next', 'evidence'})
        self.assertEqual(items[0]['task'], 'leg-1')

        # `track claim --route --extended` keeps exact legacy shape.
        self.assertEqual(self.track('add', '--task', 'leg-2', '--project', 'demo', '--title', 'Legacy 2',
                                    '--state', 'ready', '--next-action', 'go', '--segment', 'dev').returncode, 0)
        r2 = self.track('claim', '--route', '--extended')
        self.assertEqual(r2.returncode, 0, r2.stderr)
        items2 = json.loads(r2.stdout)
        self.assertIsInstance(items2, list)
        self.assertIn('route', items2[0])
        self.assertIn('parallel', items2[0])

        # Combining --task with --route or passing --expect-rev without --task is a usage error (exit 2).
        self.assertEqual(self.track('claim', '--task', 'leg-1', '--route').returncode, 2)
        self.assertEqual(self.track('claim', '--expect-rev', '1').returncode, 2)

        # Single-task `claim --input` triggers AI-Native path cleanly.
        payload_file = self.root / 'claim.json'
        payload_file.write_text(json.dumps(dict(task_id='leg-2', expect_rev=1, actor=dict(harness='claude-code'))))
        ai_r = self.track('claim', '--input', str(payload_file))
        self.assertEqual(ai_r.returncode, 0, ai_r.stderr)
        env = json.loads(ai_r.stdout)
        self.assertEqual((env['ok'], env['op'], env['task']['state']), (True, 'claim', 'running'))

    def test_legacy_cli_and_ai_interoperability(self):
        # Create decision card with AI `block`, answer it with legacy `card-reply`.
        self.assertEqual(self.track('intake', '--task', 'mix-1', '--project', 'demo', '--title', 'Mixed',
                                    '--new-project').returncode, 0)
        bk = self.track('block', '--task', 'mix-1', '--expect-rev', '1', '--kind', 'decision',
                        '--reason-code', 'confirm', '--summary', 'Confirm deploy',
                        '--question', 'Proceed?', '--option', 'approve', '--option', 'pause')
        self.assertEqual(bk.returncode, 0, bk.stderr)
        card_id = json.loads(bk.stdout)['result']['card_id']
        rep = self.track('card-reply', '--card', card_id, '--reply', 'rep-1', '--choice', 'approve')
        self.assertEqual(rep.returncode, 0, rep.stderr)
        sh = self.track('show', '--task', 'mix-1')
        self.assertEqual(json.loads(sh.stdout)['state'], 'review')

        # AI `complete --outcome merged` is visible to legacy `show` and `publish-check`.
        self.assertEqual(self.track('intake', '--task', 'gm-1', '--project', 'gitp', '--title', 'Git merge',
                                    '--new-project').returncode, 0)
        mg = self.track('complete', '--task', 'gm-1', '--expect-rev', '1', '--run-id', 'gm-1-r1',
                        '--outcome', 'merged', '--merge-sha', self.sha, '--reason', 'via ai complete')
        self.assertEqual(mg.returncode, 0, mg.stderr)
        shown = json.loads(self.track('show', '--task', 'gm-1').stdout)
        self.assertEqual((shown['state'], shown['merge_reason']), ('closed', 'via ai complete'))

    def test_owner_decided_and_owner_gated_with_legacy_aliases(self):
        # PUSH_POLICIES accepts never, owner-gated by default, plus profile-configured legacy_push_policies.
        for pol in (None, 'never', 'owner-gated'):
            entry = dict(repositories=dict(p=dict(path=str(self.repo), target_kind='local', push_policy=pol)))
            self.assertEqual(paths_mod.repository('p', entry)['push_policy'], pol)
        legacy_entry = dict(
            legacy_push_policies=['legacy-gated'],
            repositories=dict(p=dict(path=str(self.repo), target_kind='local', push_policy='legacy-gated')),
        )
        self.assertEqual(paths_mod.repository('p', legacy_entry)['push_policy'], 'legacy-gated')
        with self.assertRaises(ValueError):
            paths_mod.repository('p', dict(repositories=dict(p=dict(path=str(self.repo), target_kind='local',
                                                                    push_policy='legacy-gated'))))
        with self.assertRaises(ValueError):
            paths_mod.repository('p', dict(repositories=dict(p=dict(path=str(self.repo), target_kind='local',
                                                                    push_policy='always'))))

        # CLOSE_REASONS: owner-decided on no-repo unlocks child (writes MERGED); on git repo cascades parent-closed.
        self.assertEqual(self.track('add', '--task', 'np', '--project', 'norepo', '--title', 'No repo',
                                    '--state', 'ready', '--next-action', 'x', '--segment', 'dev',
                                    '--new-project').returncode, 0)
        self.assertEqual(self.track('add', '--task', 'nc', '--project', 'norepo', '--title', 'Child',
                                    '--state', 'waiting', '--next-action', 'x', '--segment', 'dev',
                                    '--parent', 'np').returncode, 0)
        r = self.track('close', '--task', 'np', '--expect-rev', '1', '--evidence', 'ev-np',
                       '--reason', 'owner approved', '--close-reason', 'owner-decided')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(self.track('show', '--task', 'nc').stdout)['state'], 'ready')

        # On git repo, owner-decided never forges MERGED and parks child with parent-closed:<id>:owner-decided.
        self.assertEqual(self.track('add', '--task', 'gp', '--project', 'gitp', '--title', 'Git parent',
                                    '--state', 'ready', '--next-action', 'x', '--segment', 'dev',
                                    '--new-project').returncode, 0)
        self.assertEqual(self.track('add', '--task', 'gc', '--project', 'gitp', '--title', 'Git child',
                                    '--state', 'waiting', '--next-action', 'x', '--segment', 'dev',
                                    '--parent', 'gp').returncode, 0)
        r = self.track('close', '--task', 'gp', '--expect-rev', '1', '--evidence', 'ev-gp',
                       '--reason', 'owner cancelled', '--close-reason', 'owner-decided')
        self.assertEqual(r.returncode, 0, r.stderr)
        gc = json.loads(self.track('show', '--task', 'gc').stdout)
        self.assertEqual((gc['state'], gc['wait_for']), ('blocked', 'parent-closed:gp:owner-decided'))
        # Profile-configured legacy close_reason alias also remains accepted.
        self.assertEqual(self.track('add', '--task', 'gp2', '--project', 'gitp', '--title', 'Git parent 2',
                                    '--state', 'ready', '--next-action', 'x', '--segment', 'dev').returncode, 0)
        r2 = self.track('close', '--task', 'gp2', '--expect-rev', '1', '--evidence', 'ev-gp2',
                        '--reason', 'legacy reason', '--close-reason', 'legacy-decided')
        self.assertEqual(r2.returncode, 0, r2.stderr)


class EnvFallbackTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()

    def test_paths_tt_env_precedence_and_legacy_fallback(self):
        p_tt = self.root / 'tt-prof.json'
        p_leg = self.root / 'legacy-prof.json'
        p_tt.write_text(json.dumps(dict(driver='tt-driver')))
        p_leg.write_text(json.dumps(dict(driver='legacy-driver')))
        p_tt.chmod(0o600)
        p_leg.chmod(0o600)
        with mock.patch.dict(os.environ, {'TT_PROFILE': str(p_tt), 'GG_TRACKING_PROFILE': str(p_leg)}, clear=False):
            self.assertEqual(paths_mod.load_profile()['driver'], 'tt-driver')
        env_only_leg = {k: v for k, v in os.environ.items() if k != 'TT_PROFILE'}
        env_only_leg['GG_TRACKING_PROFILE'] = str(p_leg)
        with mock.patch.dict(os.environ, env_only_leg, clear=True):
            self.assertEqual(paths_mod.load_profile()['driver'], 'legacy-driver')

        # location() prefers TT_* over GG_TRACKING_*.
        st_tt, st_gg = str(self.root / 'st-tt'), str(self.root / 'st-gg')
        with mock.patch.dict(os.environ, {'TT_STATE_ROOT': st_tt, 'GG_TRACKING_STATE_ROOT': st_gg}, clear=False):
            self.assertEqual(paths_mod.location('state', self.root / 'def', ('TT_STATE_ROOT', 'GG_TRACKING_STATE_ROOT')),
                             Path(st_tt))
        with mock.patch.dict(os.environ, {'TT_STATE_ROOT': '', 'GG_TRACKING_STATE_ROOT': st_gg}, clear=False):
            self.assertEqual(paths_mod.location('state', self.root / 'def', ('TT_STATE_ROOT', 'GG_TRACKING_STATE_ROOT')),
                             Path(st_gg))

    def test_catalog_locate_env_precedence(self):
        c_tt, c_gg = str(self.root / 'cat-tt.json'), str(self.root / 'cat-gg.json')
        with mock.patch.dict(os.environ, {'TT_MODEL_CATALOG': c_tt, 'GG_TRACKING_MODEL_CATALOG': c_gg}, clear=False):
            self.assertEqual(catalog_mod.locate(), Path(c_tt))
        clean = {k: v for k, v in os.environ.items() if k != 'TT_MODEL_CATALOG'}
        clean['GG_TRACKING_MODEL_CATALOG'] = c_gg
        with mock.patch.dict(os.environ, clean, clear=True):
            self.assertEqual(catalog_mod.locate(), Path(c_gg))

    def test_delivery_settings_tt_and_legacy_env(self):
        w_tt = self.root / 'hook-tt.cfg'
        w_gg = self.root / 'hook-gg.cfg'
        w_tt.write_text('TT_WEBHOOK_URL=http://127.0.0.1:9991/tt\nTT_WEBHOOK_SECRET=sec-tt\n')
        w_gg.write_text('GG_TRACKING_WEBHOOK_URL=http://127.0.0.1:9992/gg\nGG_TRACKING_WEBHOOK_SECRET=sec-gg\n')
        w_tt.chmod(0o600)
        w_gg.chmod(0o600)
        with mock.patch.dict(os.environ, {'TT_WEBHOOK_CONFIG': str(w_tt), 'GG_TRACKING_WEBHOOK_CONFIG': str(w_gg)},
                             clear=False):
            url, secret = delivery_mod.settings()
            self.assertEqual((url.path, secret), ('/tt', b'sec-tt'))
        clean = {k: v for k, v in os.environ.items() if k != 'TT_WEBHOOK_CONFIG'}
        clean['GG_TRACKING_WEBHOOK_CONFIG'] = str(w_gg)
        with mock.patch.dict(os.environ, clean, clear=True):
            url, secret = delivery_mod.settings()
            self.assertEqual((url.path, secret), ('/gg', b'sec-gg'))

    def test_quota_search_dirs_env_precedence(self):
        with mock.patch.dict(os.environ, {'TT_QUOTA_SEARCH_DIRS': '/a:/b', 'GG_TRACKING_QUOTA_SEARCH_DIRS': '/c'},
                             clear=False):
            self.assertEqual(quota_mod.default_search_dirs(self.root), ['/a', '/b'])
        # Empty TT_QUOTA_SEARCH_DIRS disables fallback cleanly (does not fall through to legacy).
        with mock.patch.dict(os.environ, {'TT_QUOTA_SEARCH_DIRS': '', 'GG_TRACKING_QUOTA_SEARCH_DIRS': '/c'},
                             clear=False):
            self.assertEqual(quota_mod.default_search_dirs(self.root), [])
        clean = {k: v for k, v in os.environ.items() if k != 'TT_QUOTA_SEARCH_DIRS'}
        clean['GG_TRACKING_QUOTA_SEARCH_DIRS'] = '/c:/d'
        with mock.patch.dict(os.environ, clean, clear=True):
            self.assertEqual(quota_mod.default_search_dirs(self.root), ['/c', '/d'])


if __name__ == '__main__':
    unittest.main()
