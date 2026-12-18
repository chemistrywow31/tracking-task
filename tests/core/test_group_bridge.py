"""PR-2B tests: Direction 1 group_bridge dual-mode (with & without req_group/req_group_task), drift and progress."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, load  # noqa: E402

core = load('track')
paths = load('paths')
migrate_mod = load('migrate')
import tt.core_ops as ops  # noqa: E402
import tt.group_bridge as gb  # noqa: E402
import tt.handoff as handoff_mod  # noqa: E402

DDL_D1_6COL = """
CREATE TABLE req_group (
  id TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  refined_spec TEXT NOT NULL DEFAULT '',
  original_quote TEXT NOT NULL DEFAULT '',
  split_criteria TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  priority INTEGER NOT NULL DEFAULT 2,
  sort_key REAL NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE req_group_task (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  group_id TEXT NOT NULL REFERENCES req_group(id),
  split_rationale TEXT NOT NULL DEFAULT '',
  pr_order INTEGER NOT NULL DEFAULT 0,
  role TEXT,
  attached_at INTEGER NOT NULL
);
"""

DDL_D1_7COL = """
CREATE TABLE req_group (
  id TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  refined_spec TEXT NOT NULL DEFAULT '',
  original_quote TEXT NOT NULL DEFAULT '',
  split_criteria TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  priority INTEGER NOT NULL DEFAULT 2,
  sort_key REAL NOT NULL DEFAULT 0,
  source_channel TEXT,
  rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE req_group_task (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
  group_id TEXT NOT NULL REFERENCES req_group(id),
  split_rationale TEXT NOT NULL DEFAULT '',
  pr_order INTEGER NOT NULL DEFAULT 0,
  role TEXT,
  attached_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
"""


class GroupBridgeBase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.state = self.root / 'state'
        self.db_path = self.root / 'tasks.sqlite3'
        self.db = core['connect'](self.db_path)
        self.addCleanup(self.db.close)
        self.assertEqual(migrate_mod['ensure_ai_native'](self.db_path), 'applied')

        self.cat_path = self.root / 'cat.json'
        self.cat_path.write_text(EXAMPLES.joinpath('model-catalog.example.json').read_text())
        self.cat_path.chmod(0o600)

        self.profile_data = dict(state=str(self.state), repositories={})
        self.profile = self.root / 'profile.json'
        self.profile.write_text(json.dumps(self.profile_data))
        self.profile.chmod(0o600)
        patch = mock.patch.dict(paths['profile'], self.profile_data, clear=True)
        patch.start()
        self.addCleanup(patch.stop)

    def env(self, **extra):
        out = dict(os.environ, TT_PROFILE=str(self.profile), TT_DB=str(self.db_path),
                   TT_STATE_ROOT=str(self.state), TT_MODEL_CATALOG=str(self.cat_path))
        out.pop('ORCA_TERMINAL_HANDLE', None)
        out.update(extra)
        return out

    def track(self, *args, **extra):
        return subprocess.run([str(BIN / 'track'), *args], capture_output=True, text=True, env=self.env(**extra))

    def install_d1(self, ddl=DDL_D1_7COL):
        self.db.executescript(ddl)
        self.db.commit()

    def seed_group(self, gid='grp_auth_01', project='demo', title='Auth rotation',
                   refined_spec='Rotate refresh tokens with 7-day sliding TTL.',
                   original_quote='Keep users logged in 7 days and revoke on reuse.', now=1000):
        self.db.execute(
            'INSERT INTO req_group(id,project,title,refined_spec,original_quote,split_criteria,'
            'status,priority,sort_key,rev,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
            (gid, project, title, refined_spec, original_quote, 'by component', 'active', 1, 0.0, 1, now, now),
        )
        self.db.commit()


class GroupBridgeUnavailableTests(GroupBridgeBase):
    def test_without_direction1_intake_next_handoff_and_inline_group(self):
        self.assertFalse(gb.available(self.db))

        # intake without group_id succeeds.
        r = ops.intake(self.db, dict(task_id='u-1', project='demo', title='Ungrouped', new_project=True), now=1000)
        self.assertIsNone(r['task']['group_id'])

        # intake with group_id refuses cleanly with requirement_groups_unavailable (exit 4) and zero writes.
        before = self.db.execute('SELECT count(*) FROM task').fetchone()[0]
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(task_id='u-2', project='demo', title='Grouped', group_id='grp_01'), now=1010)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('requirement_groups_unavailable', 4))
        self.assertEqual(self.db.execute('SELECT count(*) FROM task').fetchone()[0], before)

        # next without group works; next with group_id refuses (exit 4).
        nxt = ops.next(self.db, dict(project='demo'), now=1020, catalog_path=str(self.cat_path))
        self.assertEqual([c['task']['id'] for c in nxt['result']['candidates']], ['u-1'])
        self.assertIsNone(nxt['result']['candidates'][0]['group'])
        with self.assertRaises(ops.OpError) as caught:
            ops.next(self.db, dict(group_id='grp_01'), now=1020)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('requirement_groups_unavailable', 4))

        # handoff works with requirement_group=None AND with optional inline requirement_group.
        ops.claim_task(self.db, dict(task_id='u-1', expect_rev=1, actor=dict(harness='claude-code')), now=1100)
        h_null = ops.handoff(self.db, dict(
            task_id='u-1', expect_rev=2, run_id='u-1-r1', target_role='reviewer', next_instruction='Review null group',
        ), now=1200)
        self.assertIsNone(h_null['result']['packet']['requirement_group'])

        h_inline = ops.handoff(self.db, dict(
            task_id='u-1', expect_rev=3, run_id='u-1-r1', target_role='reviewer',
            requirement_group=dict(
                group_id='inline_g1',
                refined_spec='Inline spec text',
                original_quote='User quote verbatim',
                split_rationale='Focused unit',
            ),
            expect_group_spec_sha256='0' * 64,
            next_instruction='Review inline group',
        ), now=1250)
        rg = h_inline['result']['packet']['requirement_group']
        self.assertEqual(rg['group_id'], 'inline_g1')
        self.assertEqual(rg['group_spec_sha256'], gb.spec_sha256('Inline spec text'))
        self.assertEqual(rg['original_quote']['sha256'], gb.spec_sha256('User quote verbatim'))
        self.assertIn('group_spec_drifted', h_inline['warnings'])

        # complete & block work without group_progress.
        bk = ops.block(self.db, dict(task_id='u-1', expect_rev=4, kind='blocked', reason_code='ext', summary='wait'), now=1300)
        self.assertNotIn('group_progress', bk['result'])
        done = ops.complete(self.db, dict(task_id='u-1', expect_rev=5, outcome='closed', close_reason='owner-decided'), now=1350)
        self.assertNotIn('group_progress', done['result'])


class GroupBridgeAvailableTests(GroupBridgeBase):
    def test_intake_next_handoff_drift_and_progress_7col_schema(self):
        self.install_d1(DDL_D1_7COL)
        self.assertTrue(gb.available(self.db))
        self.seed_group('grp_auth_01', project='demo')
        self.seed_group('grp_other', project='demo', title='Other group', refined_spec='Other spec')

        # Atomic batch intake writes task + req_group_task together.
        res = ops.intake(self.db, dict(
            new_project=True,
            tasks=[
                dict(task_id='a-store', project='demo', title='Token store', group_id='grp_auth_01',
                     split_rationale='Storage layer only; middleware is sibling a-mw', pr_order=1, group_role='impl'),
                dict(task_id='a-mw', project='demo', title='Auth middleware', group_id='grp_auth_01',
                     split_rationale='Middleware validation only', pr_order=2, group_role='impl'),
                dict(task_id='a-other', project='demo', title='Unrelated', group_id='grp_other',
                     split_rationale='Other scope'),
            ],
        ), now=1000)
        self.assertEqual(res['result']['count'], 3)
        self.assertEqual(res['task']['group_id'], 'grp_auth_01')
        rgt = self.db.execute("SELECT group_id,split_rationale,pr_order,role FROM req_group_task WHERE task_id='a-store'").fetchone()
        self.assertEqual(tuple(rgt), ('grp_auth_01', 'Storage layer only; middleware is sibling a-mw', 1, 'impl'))

        # Missing group or project mismatch rolls back atomically.
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(task_id='bad-g', project='demo', title='Bad', group_id='grp_missing'), now=1010)
        self.assertEqual(caught.exception.code, 'group_missing')
        self.assertIsNone(self.db.execute("SELECT 1 FROM task WHERE id='bad-g'").fetchone())
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(task_id='bad-p', project='otherproj', title='Bad proj',
                                     new_project=True, group_id='grp_auth_01'), now=1010)
        self.assertEqual(caught.exception.code, 'group_project_mismatch')
        self.assertIsNone(self.db.execute("SELECT 1 FROM task WHERE id='bad-p'").fetchone())

        # `next --group grp_auth_01` via CLI filters strictly to group members and returns group summary.
        cli_nxt = self.track('next', '--group', 'grp_auth_01')
        self.assertEqual(cli_nxt.returncode, 0, cli_nxt.stderr)
        nxt = json.loads(cli_nxt.stdout)
        self.assertEqual([c['task']['id'] for c in nxt['result']['candidates']], ['a-mw', 'a-store'])
        by_id = {c['task']['id']: c for c in nxt['result']['candidates']}
        self.assertEqual(by_id['a-store']['group'], dict(
            group_id='grp_auth_01',
            split_rationale='Storage layer only; middleware is sibling a-mw',
            spec_drifted=False,
        ))
        self.assertNotIn('group_spec_drifted', nxt['warnings'])

        # Claim a-store when refined_spec is v1 -> records baseline group_spec_sha256.
        c1 = ops.claim_task(self.db, dict(task_id='a-store', expect_rev=1, actor=dict(harness='claude-code')), now=1100)
        sha_v1 = gb.spec_sha256('Rotate refresh tokens with 7-day sliding TTL.')
        self.assertEqual(c1['result']['group'], dict(group_id='grp_auth_01', group_spec_sha256=sha_v1))

        # Update refined_spec mid-flight to v2 => checkpoint, handoff, and next all detect group_spec_drifted!
        v2_spec = 'Rotate refresh tokens with 14-day TTL and strict family revocation.'
        sha_v2 = gb.spec_sha256(v2_spec)
        self.db.execute("UPDATE req_group SET refined_spec=?,rev=2,updated_at=1200 WHERE id='grp_auth_01'", (v2_spec,))
        self.db.commit()

        cp = ops.checkpoint(self.db, dict(task_id='a-store', expect_rev=2, run_id='a-store-r1', summary='halfway'), now=1300)
        self.assertIn('group_spec_drifted', cp['warnings'])

        ho = ops.handoff(self.db, dict(
            task_id='a-store', expect_rev=3, run_id='a-store-r1', target_role='reviewer',
            transition='review', next_instruction='Verify against updated v2 spec',
        ), now=1400)
        self.assertIn('group_spec_drifted', ho['warnings'])
        pkt_rg = ho['result']['packet']['requirement_group']
        self.assertEqual(pkt_rg['group_id'], 'grp_auth_01')
        self.assertEqual(pkt_rg['refined_spec'], v2_spec)
        self.assertEqual(pkt_rg['split_rationale'], 'Storage layer only; middleware is sibling a-mw')
        self.assertEqual(pkt_rg['group_spec_sha256'], sha_v2)
        self.assertEqual(pkt_rg['original_quote']['ref'], 'group:grp_auth_01#quote')
        self.assertEqual(pkt_rg['original_quote']['excerpt'], 'Keep users logged in 7 days and revoke on reuse.')
        self.assertEqual(pkt_rg['original_quote']['sha256'], gb.spec_sha256('Keep users logged in 7 days and revoke on reuse.'))

        # `next` sees a-mw drifted (intake baseline v1 != current v2) while a-store handoff recorded v2!
        nxt2 = ops.next(self.db, dict(group_id='grp_auth_01'), now=1450, catalog_path=str(self.cat_path))
        self.assertIn('group_spec_drifted', nxt2['warnings'])
        by_id2 = {c['task']['id']: c for c in nxt2['result']['candidates']}
        self.assertTrue(by_id2['a-mw']['group']['spec_drifted'])
        self.assertFalse(by_id2['a-store']['group']['spec_drifted'])

        # Progress aggregation on block and complete across the group.
        # a-store currently has 300s active (1100 -> 1400). Re-claim from review (rework=1) then close (+100s => 400s).
        ops.claim_task(self.db, dict(task_id='a-store', expect_rev=4, actor=dict(harness='codex')), now=1500)
        done1 = ops.complete(self.db, dict(task_id='a-store', expect_rev=5, outcome='closed',
                                           close_reason='owner-decided'), now=1600)
        self.assertEqual(done1['result']['group_progress'], dict(
            group_id='grp_auth_01', closed=1, open=1, blocked=0, total_active_sec=400, total_rework_count=1))

        # Claim a-mw at 1600, run 200s, block at 1800 => group_progress reflects 1 closed, 1 open, 1 blocked, 600s active, 1 rework.
        ops.claim_task(self.db, dict(task_id='a-mw', expect_rev=1, actor=dict(harness='claude-code')), now=1600)
        bk2 = ops.block(self.db, dict(task_id='a-mw', expect_rev=2, kind='blocked',
                                      reason_code='api_wait', summary='Waiting on spec confirmation'), now=1800)
        self.assertEqual(bk2['result']['group_progress'], dict(
            group_id='grp_auth_01', closed=1, open=1, blocked=1, total_active_sec=600, total_rework_count=1))

    def test_6col_req_group_task_layout_and_secret_scan_in_db_group(self):
        self.install_d1(DDL_D1_6COL)
        self.assertTrue(gb.available(self.db))
        self.seed_group('grp_6col', project='demo', refined_spec='Clean 6-col spec')
        res = ops.intake(self.db, dict(
            task_id='s6-1', project='demo', title='Six col task', new_project=True,
            group_id='grp_6col', split_rationale='Works without updated_at column',
        ), now=1000)
        self.assertEqual(res['task']['group_id'], 'grp_6col')
        ops.claim_task(self.db, dict(task_id='s6-1', expect_rev=1, actor=dict(harness='claude-code')), now=1100)
        ho = ops.handoff(self.db, dict(
            task_id='s6-1', expect_rev=2, run_id='s6-1-r1', target_role='reviewer', next_instruction='Review 6-col',
        ), now=1200)
        self.assertEqual(ho['result']['packet']['requirement_group']['refined_spec'], 'Clean 6-col spec')

        # Secret injected into req_group.refined_spec is refused by handoff with zero writes.
        bad_secret = 'leaked ' + 'sk-' + 'z' * 20
        self.db.execute("UPDATE req_group SET refined_spec=? WHERE id='grp_6col'", (bad_secret,))
        self.db.commit()
        before_pkts = self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0]
        with self.assertRaises(ops.OpError) as caught:
            ops.handoff(self.db, dict(
                task_id='s6-1', expect_rev=3, run_id='s6-1-r1', target_role='reviewer', next_instruction='Should refuse',
            ), now=1250)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
        self.assertEqual(self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0], before_pkts)


if __name__ == '__main__':
    unittest.main()
