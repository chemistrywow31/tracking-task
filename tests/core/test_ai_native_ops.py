"""PR-2A AI-Native core operations (tt.ai.v1), core-clock metrics, idempotency, rev conflicts and RPC."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, load  # noqa: E402

core = load('track')
paths = load('paths')
import tt.core_ops as ops  # noqa: E402

TA, TB = 'term_aaaa1111', 'term_bbbb2222'


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


class BaseEnv(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root / 'repo'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'base')
        self.base_sha = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'feature')
        self.head_sha = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', '-b', 'side')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'side-only')
        self.side_sha = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', 'main')

        self.state = self.root / 'state'
        self.db_path = self.root / 'tasks.sqlite3'
        self.db = core['connect'](self.db_path)
        self.addCleanup(self.db.close)

        self.cat_path = self.root / 'cat.json'
        self.cat_path.write_text(EXAMPLES.joinpath('model-catalog.example.json').read_text())
        self.cat_path.chmod(0o600)

        self.profile_data = dict(
            state=str(self.state),
            repositories=dict(
                gitp=dict(path=str(self.repo), target_kind='local', target_branch='main', push_policy='owner-gated'),
                artp=dict(path=str(self.root), target_kind='artifact'),
            ),
        )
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

    def track(self, *args, stdin_text=None, **extra):
        return subprocess.run([str(BIN / 'track'), *args], input=stdin_text, capture_output=True,
                              text=True, env=self.env(**extra))

    def row(self, tid):
        return dict(self.db.execute('SELECT * FROM task WHERE id=?', (tid,)).fetchone())


class AtomicVerbsTest(BaseEnv):
    def test_intake_batch_intra_deps_and_cycle_rollback(self):
        res = ops.intake(self.db, dict(
            new_project=True,
            idempotency_key='idem-intake-1',
            tasks=[
                dict(task_id='p-spec', project='demo', title='Write spec', segment='spec', state='ready'),
                dict(task_id='p-dev', project='demo', title='Build feature', segment='dev', state='waiting',
                     depends_on=['p-spec']),
            ],
        ), now=1000, catalog_path=str(self.cat_path))
        self.assertTrue(res['ok'])
        self.assertEqual((res['v'], res['op'], res['idempotent_replay']), (1, 'intake', False))
        self.assertEqual(res['result']['count'], 2)
        self.assertEqual(res['task']['id'], 'p-spec')
        self.assertEqual(res['task']['metrics']['created_at'], 1000)
        self.assertEqual(res['next_action_hint']['op'], 'claim')
        dep = self.db.execute("SELECT parent,needs,scope FROM dep WHERE child='p-dev'").fetchone()
        self.assertEqual(tuple(dep), ('p-spec', 'SPEC-READY', 'p-spec-r1'))

        # Cycle in a batch rolls back every row atomically.
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(tasks=[
                dict(task_id='cyc-a', project='demo', title='Cycle A', state='waiting', depends_on=['cyc-b']),
                dict(task_id='cyc-b', project='demo', title='Cycle B', state='waiting', depends_on=['cyc-a']),
            ]), now=1010)
        self.assertEqual(caught.exception.code, 'cyclic_dependency')
        self.assertIsNone(self.db.execute("SELECT 1 FROM task WHERE id IN ('cyc-a','cyc-b')").fetchone())

        # Secret scan rejects sensitive title.
        bad_secret = 'leak ' + 'sk-' + 'a' * 20
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(task_id='sec-1', project='demo', title=bad_secret), now=1020)
        self.assertEqual(caught.exception.code, 'sensitive_input')

        # Explicit group_id refused cleanly when direction 1 table is absent.
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(task_id='grp-1', project='demo', title='Grouped', group_id='grp_01'), now=1030)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('requirement_groups_unavailable', 4))

    def test_intake_route_hint_and_waiting_closed_parent_guard(self):
        ops.intake(self.db, dict(task_id='base', project='demo', title='Base', new_project=True,
                                 route_hint=dict(harness='claude-code', model='opus', effort='medium')),
                   now=1000, catalog_path=str(self.cat_path))
        tm = self.db.execute("SELECT harness,model,effort,origin FROM task_model WHERE task_id='base'").fetchone()
        self.assertEqual(tuple(tm), ('claude-code', 'opus', 'medium', 'cli'))
        ops.complete(self.db, dict(task_id='base', expect_rev=1, outcome='closed', close_reason='abandoned'), now=1010)
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(task_id='child', project='demo', title='Child', state='waiting',
                                     depends_on=['base']), now=1020)
        self.assertEqual(caught.exception.code, 'waiting_closed_parents')

    def test_next_is_readonly_filters_and_explains(self):
        ops.intake(self.db, dict(new_project=True, tasks=[
            dict(task_id='t-low', project='demo', title='Low', segment='dev', priority=3),
            dict(task_id='t-high', project='demo', title='High', segment='spec', priority=0),
            dict(task_id='t-wait', project='demo', title='Wait', segment='dev', state='waiting', depends_on=['t-high']),
        ]), now=1000)
        self.db.execute("UPDATE task SET paused=1 WHERE id='t-low'")
        before = list(self.db.iterdump())
        out = ops.next(self.db, dict(project='demo', explain=True, view='standard'),
                       now=1150, catalog_path=str(self.cat_path))
        self.assertEqual(list(self.db.iterdump()), before)
        self.assertTrue(out['ok'])
        self.assertEqual([c['task']['id'] for c in out['result']['candidates']], ['t-high'])
        self.assertEqual(out['task']['metrics']['queue_wait_sec'], 150)
        self.assertEqual(out['next_action_hint']['op'], 'claim')
        self.assertEqual(out['next_action_hint']['suggested_args']['task_id'], 't-high')
        self.assertIn(dict(task_id='t-low', reason='paused'), out['result']['excluded'])

        # Degrades gracefully without catalog.
        nocat = ops.next(self.db, dict(project='demo'), now=1150, catalog_path=str(self.root / 'missing.json'))
        self.assertTrue(nocat['ok'])
        self.assertIn('catalog_unavailable', nocat['warnings'])

    def test_claim_checkpoint_complete_and_no_subprocess_in_tx(self):
        ops.intake(self.db, dict(new_project=True, tasks=[
            dict(task_id='g1', project='gitp', title='Feature 1', segment='dev'),
            dict(task_id='g2', project='gitp', title='Follow up', segment='dev', state='waiting', depends_on=['g1']),
        ]), now=1000)
        c = ops.claim_task(self.db, dict(
            task_id='g1', expect_rev=1,
            actor=dict(harness='claude-code', model='opus', effort='medium', role='author', session_id='sess-1'),
            idempotency_key='idem-claim-1',
        ), now=1200, catalog_path=str(self.cat_path))
        self.assertEqual((c['task']['state'], c['task']['rev'], c['task']['ui_rev']), ('running', 2, 2))
        self.assertIsNone(self.row('g1')['term'])  # non-terminal harness leaves term NULL
        self.assertEqual(c['task']['metrics']['queue_wait_sec'], 200)

        # Verify git subprocess runs strictly OUTSIDE BEGIN IMMEDIATE for both checkpoint and complete(merged).
        tx_states = []
        real_run = subprocess.run

        def spy_run(*a, **kw):
            tx_states.append(self.db.in_transaction)
            return real_run(*a, **kw)

        with mock.patch.object(subprocess, 'run', side_effect=spy_run):
            cp = ops.checkpoint(self.db, dict(
                task_id='g1', expect_rev=2, run_id='g1-r1', summary='Implemented core logic',
                evidence=dict(git_head=self.head_sha, changed_files=['src/a.py'],
                              checks=[dict(kind='test', exit_code=0, summary='ok')]),
                idempotency_key='idem-cp-1',
            ), now=1500)
            self.assertTrue(cp['result']['git_head_verified'])
            self.assertEqual((cp['task']['rev'], cp['task']['ui_rev']), (3, 3))
            self.assertEqual(cp['task']['metrics']['active_sec'], 300)

            rv = ops.complete(self.db, dict(
                task_id='g1', expect_rev=3, run_id='g1-r1', outcome='review',
                evidence=dict(commit_sha=self.head_sha), idempotency_key='idem-rev-1',
            ), now=1700)
            self.assertEqual((rv['task']['state'], rv['result']['milestones']), ('review', ['READY-LOCAL']))

            mg = ops.complete(self.db, dict(
                task_id='g1', expect_rev=4, run_id='g1-r1', outcome='merged',
                evidence=dict(merge_sha=self.head_sha, reason='landed on main'),
                idempotency_key='idem-mg-1',
            ), now=1800)
        self.assertTrue(tx_states)
        self.assertFalse(any(tx_states), f'subprocess ran inside write tx: {tx_states}')
        self.assertEqual((mg['task']['state'], mg['task']['rev'], mg['task']['ui_rev']), ('closed', 5, 5))
        self.assertEqual(mg['result']['unlocked'], ['g2'])
        self.assertEqual(mg['next_action_hint']['suggested_args']['task_id'], 'g2')
        g2 = self.row('g2')
        self.assertEqual((g2['state'], g2['rev'], g2['ui_rev']), ('ready', 2, 2))
        # Child queue_wait_sec starts at unlock (1800), not intake (1000).
        g2_snap = ops.task_snapshot(self.db, self.db.execute("SELECT * FROM task WHERE id='g2'").fetchone(), 1950)
        self.assertEqual(g2_snap['metrics']['queue_wait_sec'], 150)

        # Side-branch commit is refused by offline first-parent check.
        ops.claim_task(self.db, dict(task_id='g2', expect_rev=2, actor=dict(harness='codex')), now=2000)
        with self.assertRaises(ops.OpError) as caught:
            ops.complete(self.db, dict(task_id='g2', expect_rev=3, run_id='g2-r1', outcome='merged',
                                       evidence=dict(merge_sha=self.side_sha)), now=2100)
        self.assertEqual(caught.exception.code, 'merge_refused')

        # Unshared merge SHA reuse is refused; shared_receipt with reason succeeds.
        with self.assertRaises(ops.OpError) as caught:
            ops.complete(self.db, dict(task_id='g2', expect_rev=3, run_id='g2-r1', outcome='merged',
                                       evidence=dict(merge_sha=self.head_sha)), now=2100)
        self.assertEqual(caught.exception.code, 'receipt_reused')
        sh = ops.complete(self.db, dict(task_id='g2', expect_rev=3, run_id='g2-r1', outcome='merged',
                                        evidence=dict(merge_sha=self.head_sha, shared_receipt=True,
                                                      reason='same squash as g1')), now=2100)
        self.assertEqual(sh['task']['state'], 'closed')

    def test_spec_approved_artifact_nofollow_and_advance(self):
        spec_file = self.repo / 'spec.md'
        spec_file.write_text('# Spec\nnext-actions: code, test\ntargets: repo\n')
        link = self.repo / 'link.md'
        link.symlink_to(spec_file)
        ops.intake(self.db, dict(new_project=True, tasks=[
            dict(task_id='s1', project='gitp', title='Spec 1', segment='spec'),
            dict(task_id='d1', project='gitp', title='Dev 1', segment='dev', state='waiting', depends_on=['s1']),
            dict(task_id='s2', project='gitp', title='Spec 2', segment='spec'),
        ]), now=1000)
        with self.assertRaises(ops.OpError) as caught:
            ops.complete(self.db, dict(task_id='s1', expect_rev=1, outcome='spec_approved',
                                       evidence=dict(artifact_path='link.md')), now=1050)
        self.assertEqual(caught.exception.code, 'artifact_unsafe')
        ap = ops.complete(self.db, dict(task_id='s1', expect_rev=1, outcome='spec_approved',
                                        evidence=dict(artifact_path='spec.md')), now=1100)
        self.assertEqual(ap['result']['milestones'], ['SPEC-READY', 'PLAN-READY'])
        self.assertEqual(ap['result']['unlocked'], ['d1'])
        self.assertEqual(len(ap['result']['artifact_sha256']), 64)

        # Advance spec -> dev -> ship.
        ops.claim_task(self.db, dict(task_id='s2', expect_rev=1, actor=dict(harness='claude-code')), now=1200)
        ops.complete(self.db, dict(task_id='s2', expect_rev=2, run_id='s2-r1', outcome='review'), now=1300)
        adv = ops.complete(self.db, dict(task_id='s2', expect_rev=3, outcome='advance'), now=1350)
        self.assertEqual((adv['task']['state'], adv['task']['segment']), ('ready', 'dev'))

    def test_block_kinds_and_decision_card_without_subprocess(self):
        ops.intake(self.db, dict(new_project=True, tasks=[
            dict(task_id='p1', project='demo', title='Parent'),
            dict(task_id='b0', project='demo', title='Active target'),
            dict(task_id='b1', project='demo', title='Dep target', depends_on=['p1']),
        ]), now=1000)
        # Claiming b1 while p1 is unmet is refused.
        with self.assertRaises(ops.OpError) as caught:
            ops.claim_task(self.db, dict(task_id='b1', expect_rev=1, actor=dict(harness='claude-code')), now=1050)
        self.assertEqual(caught.exception.code, 'unmet_dependency')

        # Claiming b0 with handle TA then blocking to decision releases handle without calling any subprocess.
        ops.claim_task(self.db, dict(task_id='b0', expect_rev=1, actor=dict(harness='claude-code', handle=TA)), now=1100)
        with mock.patch.object(subprocess, 'run', side_effect=AssertionError('no subprocess in block')):
            bk = ops.block(self.db, dict(
                task_id='b0', expect_rev=2, kind='decision', reason_code='api_choice',
                summary='Need owner choice on API version',
                decision=dict(question='Use v1 or v2?', options=['v1', 'v2'], advice='v2', fallback='v1', due_sec=3600),
                idempotency_key='idem-dec-1',
            ), now=1200)
        self.assertEqual((bk['task']['state'], bk['task']['rev'], bk['task']['ui_rev']), ('decision', 3, 3))
        self.assertIsNone(self.row('b0')['term'])
        cid = bk['result']['card_id']
        card = self.db.execute('SELECT status,advice,fallback FROM card WHERE id=?', (cid,)).fetchone()
        self.assertEqual(tuple(card), ('open', 'v2', 'v1'))

        # Waiting works while p1 is open; once p1 closes without milestone, waiting on closed parent is refused.
        wt = ops.block(self.db, dict(task_id='b1', expect_rev=1, kind='waiting', reason_code='dep', summary='wait p1'), now=1220)
        self.assertEqual(wt['task']['state'], 'waiting')
        ops.complete(self.db, dict(task_id='p1', expect_rev=1, outcome='closed', close_reason='abandoned'), now=1250)
        self.assertEqual(self.row('b1')['state'], 'blocked')  # cascaded by parent close
        with self.assertRaises(ops.OpError) as caught:
            ops.block(self.db, dict(task_id='b1', expect_rev=self.row('b1')['rev'], kind='waiting',
                                    reason_code='dep', summary='still wait'), now=1300)
        self.assertEqual(caught.exception.code, 'waiting_closed_parents')

    def test_claim_guards_and_checkpoint_fencing_and_scope_003(self):
        ops.intake(self.db, dict(new_project=True, tasks=[
            dict(task_id='g1', project='gitp', title='Guard 1'),
            dict(task_id='g2', project='gitp', title='Guard 2'),
        ]), now=1000)
        # Placeholder session refused.
        with self.assertRaises(ops.OpError) as caught:
            ops.claim_task(self.db, dict(task_id='g1', expect_rev=1,
                                         actor=dict(harness='claude-code', session_id='tt-session-pending')), now=1050)
        self.assertEqual(caught.exception.code, 'session_placeholder')

        ops.claim_task(self.db, dict(task_id='g1', expect_rev=1,
                                     actor=dict(harness='claude-code', handle=TA)), now=1100)
        # Already claimed refused (exit 5); term_in_use refused (exit 5).
        with self.assertRaises(ops.OpError) as caught:
            ops.claim_task(self.db, dict(task_id='g1', expect_rev=2, actor=dict(harness='codex')), now=1110)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('already_claimed', 5))
        with self.assertRaises(ops.OpError) as caught:
            ops.claim_task(self.db, dict(task_id='g2', expect_rev=1,
                                         actor=dict(harness='codex', handle=TA)), now=1120)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('term_in_use', 5))

        # Checkpoint run_mismatch returns active run_id hint; bad git_head rejected offline.
        with self.assertRaises(ops.OpError) as caught:
            ops.checkpoint(self.db, dict(task_id='g1', expect_rev=2, run_id='g1-r9', summary='wrong run'), now=1130)
        self.assertEqual(caught.exception.code, 'run_mismatch')
        self.assertEqual(caught.exception.next_action_hint['suggested_args']['run_id'], 'g1-r1')
        with self.assertRaises(ops.OpError) as caught:
            ops.checkpoint(self.db, dict(task_id='g1', expect_rev=2, run_id='g1-r1', summary='bad sha',
                                         evidence=dict(git_head='deadbeef1234')), now=1140)
        self.assertEqual(caught.exception.code, 'git_head_not_found')

        # Without 003, scope_patch is refused; after 003 migration, scope_patch works atomically.
        with self.assertRaises(ops.OpError) as caught:
            ops.checkpoint(self.db, dict(task_id='g1', expect_rev=2, run_id='g1-r1', summary='scope',
                                         scope_patch=dict(depends_known=True)), now=1150)
        self.assertEqual(caught.exception.code, 'task_parallel_unavailable')
        core['migration']['ensure_task_parallel'](self.db_path)
        cp = ops.checkpoint(self.db, dict(task_id='g1', expect_rev=2, run_id='g1-r1', summary='scope ok',
                                          scope_patch=dict(depends_known=True)), now=1160)
        self.assertTrue(cp['result']['scope_updated'])
        # Backward clock skew never yields negative durations.
        skew = ops.task_snapshot(self.db, self.db.execute("SELECT * FROM task WHERE id='g1'").fetchone(), 500)
        for k in ('queue_wait_sec', 'active_sec', 'blocked_sec', 'stall_sec'):
            self.assertGreaterEqual(skew['metrics'][k], 0)

    def test_core_clock_metrics_full_lifecycle_and_forged_time_ignored(self):
        # Pass forged timestamp/metric fields — core must completely ignore them.
        ops.intake(self.db, dict(
            task_id='m1', project='demo', title='Metrics task', new_project=True,
            created_at=1, active_sec=999999, metrics=dict(active_sec=999999),
        ), now=1000)
        c1 = ops.claim_task(self.db, dict(task_id='m1', expect_rev=1, actor=dict(harness='claude-code')), now=1600)
        self.assertEqual(c1['task']['metrics']['created_at'], 1000)
        self.assertEqual(c1['task']['metrics']['first_started_at'], 1600)
        self.assertEqual(c1['task']['metrics']['queue_wait_sec'], 600)
        self.assertEqual(c1['task']['metrics']['active_sec'], 0)

        # Checkpoint within threshold (300s) then after threshold (1500s => 300s stall).
        cp1 = ops.checkpoint(self.db, dict(task_id='m1', expect_rev=2, run_id='m1-r1', summary='step 1'), now=1900)
        self.assertEqual((cp1['task']['metrics']['active_sec'], cp1['task']['metrics']['stall_sec']), (300, 0))
        cp2 = ops.checkpoint(self.db, dict(task_id='m1', expect_rev=3, run_id='m1-r1', summary='step 2'), now=3400)
        self.assertEqual((cp2['task']['metrics']['active_sec'], cp2['task']['metrics']['stall_sec']), (1800, 300))

        # Block for 500s, then resume with different harness (codex) => rework + harness_switch.
        ops.block(self.db, dict(task_id='m1', expect_rev=4, kind='blocked', reason_code='ext', summary='waiting'), now=3500)
        snap_blk = ops.task_snapshot(self.db, self.db.execute("SELECT * FROM task WHERE id='m1'").fetchone(), 3800)
        self.assertEqual(snap_blk['metrics']['blocked_sec'], 300)
        c2 = ops.claim_task(self.db, dict(task_id='m1', expect_rev=5, resume_blocked=True, actor=dict(harness='codex')), now=4000)
        m2 = c2['task']['metrics']
        self.assertEqual((m2['blocked_sec'], m2['rework_count'], m2['harness_runs'], m2['harness_switches']), (500, 1, 2, 1))
        self.assertEqual(m2['harnesses_used'], ['claude-code', 'codex'])

        # Review -> changes_requested -> re-claim must increment rework_count ONCE (not twice).
        ops.complete(self.db, dict(task_id='m1', expect_rev=6, run_id=c2['task']['run_id'], outcome='review'), now=4200)
        cr = ops.complete(self.db, dict(task_id='m1', expect_rev=7, outcome='changes_requested',
                                        evidence=dict(reason='fix edge case')), now=4300)
        self.assertEqual(cr['task']['metrics']['rework_count'], 2)
        c3 = ops.claim_task(self.db, dict(task_id='m1', expect_rev=8, actor=dict(harness='codex')), now=4400)
        self.assertEqual(c3['task']['metrics']['rework_count'], 2)
        self.assertEqual(c3['task']['metrics']['queue_wait_sec'], 700)

        # Close and confirm metrics freeze thereafter.
        done = ops.complete(self.db, dict(task_id='m1', expect_rev=9, outcome='closed', close_reason='owner-decided'), now=4600)
        mf = done['task']['metrics']
        self.assertEqual((mf['active_sec'], mf['closed_at'], mf['completed_at']), (2300, 4600, 4600))
        later = ops.task_snapshot(self.db, self.db.execute("SELECT * FROM task WHERE id='m1'").fetchone(), 9999)
        self.assertEqual(later['metrics'], mf)

    def test_idempotency_replay_and_conflict(self):
        p = dict(task_id='i1', project='demo', title='Idem task', new_project=True, idempotency_key='k-intake')
        r1 = ops.intake(self.db, p, now=1000)
        r2 = ops.intake(self.db, p, now=1050)
        self.assertFalse(r1['idempotent_replay'])
        self.assertTrue(r2['idempotent_replay'])
        self.assertEqual(r2['task']['id'], 'i1')

        # Same key with different payload => idempotency_conflict (exit 5).
        with self.assertRaises(ops.OpError) as caught:
            ops.intake(self.db, dict(p, title='Different title'), now=1060)
        self.assertEqual((caught.exception.code, caught.exception.exit_code, caught.exception.retryable),
                         ('idempotency_conflict', 5, False))

        # Claim replay works even after rev has advanced!
        cp_req = dict(task_id='i1', expect_rev=1, actor=dict(harness='claude-code'), idempotency_key='k-claim')
        c1 = ops.claim_task(self.db, cp_req, now=1100)
        self.assertEqual(c1['task']['rev'], 2)
        c2 = ops.claim_task(self.db, cp_req, now=1120)
        self.assertTrue(c2['idempotent_replay'])
        self.assertEqual(c2['task']['rev'], 2)

        # Same key used for a different op => idempotency_conflict.
        with self.assertRaises(ops.OpError) as caught:
            ops.checkpoint(self.db, dict(task_id='i1', expect_rev=2, run_id='i1-r1', summary='hi',
                                         idempotency_key='k-claim'), now=1130)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('idempotency_conflict', 5))

    def test_rev_conflict_returns_current_and_retry_hint(self):
        ops.intake(self.db, dict(task_id='r1', project='demo', title='Rev test', new_project=True), now=1000)
        ops.claim_task(self.db, dict(task_id='r1', expect_rev=1, actor=dict(harness='claude-code')), now=1100)
        with self.assertRaises(ops.OpError) as caught:
            ops.checkpoint(self.db, dict(task_id='r1', expect_rev=1, run_id='r1-r1', summary='stale'), now=1200)
        env = caught.exception.envelope()
        err = env['error']
        self.assertFalse(env['ok'])
        self.assertEqual((err['code'], err['legacy_code'], err['exit_code'], err['retryable']),
                         ('rev_conflict', 'task revision changed', 5, True))
        self.assertEqual(err['current']['rev'], 2)
        self.assertEqual(err['detail']['current']['rev'], 2)
        self.assertEqual(err['current']['state'], 'running')
        self.assertEqual(err['next_action_hint']['suggested_args']['expect_rev'], 2)

    def test_handoff_requires_migration_005(self):
        with self.assertRaises(ops.OpError) as caught:
            ops.dispatch_op(self.db, 'handoff', {})
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('ai_native_unavailable', 4))

    def test_security_actor_and_reason_code_and_id_validation_zero_writes(self):
        ops.intake(self.db, dict(task_id='sec-t', project='demo', title='Security check', new_project=True), now=1000)
        before_task = self.row('sec-t')
        before_events = self.db.execute('SELECT count(*) FROM event').fetchone()[0]
        before_cards = self.db.execute('SELECT count(*) FROM card').fetchone()[0]

        def assert_no_writes():
            self.assertEqual(self.row('sec-t'), before_task)
            self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0], before_events)
            self.assertEqual(self.db.execute('SELECT count(*) FROM card').fetchone()[0], before_cards)

        # Build sensitive test payloads dynamically so audit-public stays at 0 hits.
        sk_tok = 'sk-' + 'a' * 20
        pem_hdr = '-----BEGIN ' + 'PRIVATE KEY-----'
        pem_multi = pem_hdr + '\nMIIE\n-----END ' + 'PRIVATE KEY-----'
        email = 'owner' + '@' + 'example.invalid'
        pw_kv = 'password' + '=hunter2'
        tok_colon = 'token' + ':secret123'

        # 1. claim_task actor.*: secrets, PEM, email, password=, non-string nested dict/list/int, control chars, over-length.
        for field in ('model', 'effort', 'role', 'substrate'):
            for bad_secret in (sk_tok, pem_hdr, pem_multi, email, pw_kv):
                with self.assertRaises(ops.OpError, msg=(field, bad_secret)) as caught:
                    ops.claim_task(self.db, dict(task_id='sec-t', expect_rev=1,
                                                 actor={'harness': 'claude-code', field: bad_secret}), now=1050)
                self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
                assert_no_writes()
            for bad_val in ({'nested': 'obj'}, ['a', 'b'], 123, True, '', 'bad\nline', 'a' * 200):
                with self.assertRaises(ops.OpError, msg=(field, bad_val)) as caught:
                    ops.claim_task(self.db, dict(task_id='sec-t', expect_rev=1,
                                                 actor={'harness': 'claude-code', field: bad_val}), now=1050)
                self.assertEqual((caught.exception.code, caught.exception.exit_code), ('invalid_input', 4))
                assert_no_writes()

        # Non-dict actor or unknown actor keys rejected with zero DB writes.
        for bad_actor in (['list'], 'str', dict(harness='claude-code', extra={'leak': sk_tok}), dict(harness=sk_tok)):
            with self.assertRaises(ops.OpError) as caught:
                ops.claim_task(self.db, dict(task_id='sec-t', expect_rev=1, actor=bad_actor), now=1050)
            self.assertEqual(caught.exception.exit_code, 4)
            assert_no_writes()

        # 2. block reason_code and decision.scope / card_id: secrets and non-strings rejected with zero DB writes.
        for bad_rc in (tok_colon, sk_tok, pem_hdr, email, pw_kv):
            with self.assertRaises(ops.OpError, msg=bad_rc) as caught:
                ops.block(self.db, dict(task_id='sec-t', expect_rev=1, kind='blocked',
                                        reason_code=bad_rc, summary='blocked safely'), now=1060)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
            assert_no_writes()
        for bad_rc in ({'nested': 1}, ['x'], 'bad\nval', 'a' * 80):
            with self.assertRaises(ops.OpError) as caught:
                ops.block(self.db, dict(task_id='sec-t', expect_rev=1, kind='blocked',
                                        reason_code=bad_rc, summary='blocked safely'), now=1060)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('invalid_input', 4))
            assert_no_writes()
        with self.assertRaises(ops.OpError) as caught:
            ops.block(self.db, dict(task_id='sec-t', expect_rev=1, kind='decision', reason_code='confirm',
                                    summary='choose', decision=dict(question='Pick?', options=['a', 'b'],
                                                                    scope=tok_colon)), now=1060)
        self.assertEqual(caught.exception.code, 'sensitive_input')
        assert_no_writes()
        with self.assertRaises(ops.OpError) as caught:
            ops.block(self.db, dict(task_id='sec-t', expect_rev=1, kind='decision', reason_code='confirm',
                                    summary='choose', decision=dict(question='Pick?', options=['a', 'b'],
                                                                    card_id='')), now=1060)
        self.assertEqual(caught.exception.code, 'invalid_input')
        assert_no_writes()

        # 3. Other DB-writing inputs: intake task_id/project/route_hint/idem, complete artifact_path/branch, rpc unknown op.
        for bad_intake in (
            dict(task_id=sk_tok, project='demo', title='t'),
            dict(task_id='ok-1', project=sk_tok, title='t', new_project=True),
            dict(task_id='ok-2', project='demo', title='t', idempotency_key=sk_tok),
            dict(task_id='ok-3', project='demo', title='t', route_hint=dict(harness='claude-code', model=sk_tok, effort='high')),
        ):
            with self.assertRaises(ops.OpError) as caught:
                ops.intake(self.db, bad_intake, now=1070)
            self.assertEqual(caught.exception.code, 'sensitive_input')
            assert_no_writes()
        with self.assertRaises(ops.OpError) as caught:
            ops.complete(self.db, dict(task_id='sec-t', expect_rev=1, outcome='closed', close_reason='abandoned',
                                       evidence=dict(artifact_path=sk_tok)), now=1080)
        self.assertEqual(caught.exception.code, 'sensitive_input')
        assert_no_writes()
        with self.assertRaises(ops.OpError) as caught:
            ops.dispatch_op(self.db, sk_tok, {})
        self.assertEqual(caught.exception.op, 'rpc')
        self.assertNotIn(sk_tok, json.dumps(caught.exception.envelope()))
        assert_no_writes()

        # 4. Leading whitespace padding (>=8192 spaces) before secrets must never bypass store.scan().
        pad_sk = (' ' * 9000) + sk_tok
        pad_pw = (' ' * 9000) + pw_kv
        for bad_padded in (
            lambda: ops.intake(self.db, dict(task_id='pad-1', project='demo', title=pad_sk), now=1090),
            lambda: ops.intake(self.db, dict(task_id='pad-2', project='demo', title='ok', next_action=pad_pw), now=1090),
            lambda: ops.intake(self.db, dict(task_id='pad-3', project='demo', title='ok', idempotency_key=pad_sk), now=1090),
            lambda: ops.intake(self.db, dict(task_id='pad-4', project='demo', title='ok',
                                             scope=dict(touches=['src/' + ('a' * 50) + f'/{i}.py' for i in range(160)] + [sk_tok])), now=1090),
            lambda: ops.claim_task(self.db, dict(task_id='sec-t', expect_rev=1,
                                                 actor=dict(harness='claude-code', session_id=pad_sk)), now=1090),
            lambda: ops.claim_task(self.db, dict(task_id='sec-t', expect_rev=1,
                                                 actor=dict(harness='claude-code', handle=pad_pw)), now=1090),
            lambda: ops.block(self.db, dict(task_id='sec-t', expect_rev=1, kind='blocked',
                                            reason_code='ext', summary=pad_pw, wait_for='ok'), now=1090),
            lambda: ops.block(self.db, dict(task_id='sec-t', expect_rev=1, kind='blocked',
                                            reason_code='ext', summary='ok', wait_for=pad_sk), now=1090),
            lambda: ops.complete(self.db, dict(task_id='sec-t', expect_rev=1, outcome='closed',
                                               close_reason='abandoned', evidence=dict(reason=pad_pw)), now=1090),
        ):
            with self.assertRaises(ops.OpError) as caught:
                bad_padded()
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
            assert_no_writes()

        # Also verify checkpoint summary with >=8192 leading spaces + secret is rejected with zero writes.
        ops.claim_task(self.db, dict(task_id='sec-t', expect_rev=1, actor=dict(harness='claude-code')), now=1100)
        cp_task_before = self.row('sec-t')
        cp_ev_before = self.db.execute('SELECT count(*) FROM event').fetchone()[0]
        for padded in (pad_sk, pad_pw):
            with self.assertRaises(ops.OpError) as caught:
                ops.checkpoint(self.db, dict(task_id='sec-t', expect_rev=2, run_id='sec-t-r1', summary=padded), now=1110)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
            self.assertEqual(self.row('sec-t'), cp_task_before)
            self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0], cp_ev_before)


class CliAndRpcTest(BaseEnv):
    def test_cli_full_flow_and_error_envelope(self):
        r = self.track('intake', '--task', 'c1', '--project', 'demo', '--title', 'CLI task',
                       '--segment', 'dev', '--new-project', '--idempotency-key', 'cli-in-1')
        self.assertEqual(r.returncode, 0, r.stderr)
        in_env = json.loads(r.stdout)
        self.assertTrue(in_env['ok'])
        self.assertEqual(in_env['task']['rev'], 1)

        r = self.track('next', '--project', 'demo')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)['task']['id'], 'c1')

        r = self.track('claim', '--task', 'c1', '--expect-rev', '1', '--harness', 'claude-code',
                       '--idempotency-key', 'cli-cl-1')
        self.assertEqual(r.returncode, 0, r.stderr)
        cl_env = json.loads(r.stdout)
        self.assertEqual((cl_env['task']['state'], cl_env['task']['rev']), ('running', 2))

        # Stale rev via CLI outputs single-line tt.ai.v1 error on stderr, empty stdout, exit 5.
        bad = self.track('checkpoint', '--task', 'c1', '--expect-rev', '1', '--run-id', 'c1-r1', '--summary', 'stale')
        self.assertEqual((bad.returncode, bad.stdout), (5, ''))
        err_env = json.loads(bad.stderr)
        self.assertFalse(err_env['ok'])
        self.assertEqual(err_env['error']['current']['rev'], 2)

        r = self.track('checkpoint', '--task', 'c1', '--expect-rev', '2', '--run-id', 'c1-r1', '--summary', 'progress 1')
        self.assertEqual(r.returncode, 0, r.stderr)
        r = self.track('complete', '--task', 'c1', '--expect-rev', '3', '--outcome', 'closed',
                       '--close-reason', 'owner-decided')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)['task']['state'], 'closed')

    def test_rpc_single_pretty_json_and_ndjson_with_error_isolation(self):
        # Single pretty-printed JSON object.
        pretty = json.dumps(dict(id='req-1', op='intake', params=dict(
            task_id='rpc-1', project='demo', title='Pretty RPC', new_project=True)), indent=2)
        r = self.track('rpc', stdin_text=pretty)
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual((out['ok'], out['id'], out['task']['id']), (True, 'req-1', 'rpc-1'))

        # NDJSON batch including one malformed JSON line and one rev_conflict.
        ndjson = '\n'.join([
            json.dumps(dict(id='r2', op='claim', task_id='rpc-1', expect_rev=1, actor=dict(harness='codex'))),
            '{not valid json',
            json.dumps(dict(id='r3', op='checkpoint', task_id='rpc-1', expect_rev=1, run_id='rpc-1-r1', summary='stale')),
            json.dumps(dict(id='r4', op='checkpoint', task_id='rpc-1', expect_rev=2, run_id='rpc-1-r1', summary='ok')),
            json.dumps(dict(id='r5', op='complete', task_id='rpc-1', expect_rev=3, outcome='closed',
                            close_reason='owner-decided')),
        ]) + '\n'
        r = self.track('rpc', stdin_text=ndjson)
        self.assertEqual(r.returncode, 0, r.stderr)
        lines = [json.loads(line) for line in r.stdout.splitlines()]
        self.assertEqual(len(lines), 5)
        self.assertTrue(lines[0]['ok'])
        self.assertEqual((lines[1]['ok'], lines[1]['error']['code']), (False, 'invalid_json'))
        self.assertEqual((lines[2]['ok'], lines[2]['error']['code'], lines[2]['error']['current']['rev']),
                         (False, 'rev_conflict', 2))
        self.assertEqual((lines[3]['ok'], lines[3]['task']['rev']), (True, 3))
        self.assertEqual((lines[4]['ok'], lines[4]['task']['state']), (True, 'closed'))

    def test_symlink_input_refused(self):
        real = self.root / 'payload.json'
        real.write_text(json.dumps(dict(task_id='sym-1', project='demo', title='Sym', new_project=True)))
        link = self.root / 'link.json'
        link.symlink_to(real)
        r = self.track('intake', '--input', str(link))
        self.assertEqual((r.returncode, r.stdout), (4, ''))
        self.assertEqual(json.loads(r.stderr)['error']['code'], 'invalid_input')


if __name__ == '__main__':
    unittest.main()
