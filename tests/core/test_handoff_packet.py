"""PR-2B tests: 005_ai_native_harness migration, harness_task_metrics, tt.handoff.v1, O_NOFOLLOW, and security."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, SRC, load  # noqa: E402

core = load('track')
paths = load('paths')
migrate_mod = load('migrate')
import tt.core_ops as ops  # noqa: E402
import tt.handoff as handoff_mod  # noqa: E402

TABLES_005 = ['handoff_packet', 'harness_session', 'harness_task_metrics', 'hook_delivery', 'notification_outbox']
INDEXES_005 = [
    'handoff_packet_group', 'handoff_packet_task',
    'harness_session_ext', 'harness_session_task',
    'harness_task_metrics_completed', 'harness_task_metrics_started',
    'hook_delivery_task',
    'notification_outbox_due', 'notification_outbox_task',
]
CORE_MIGRATIONS = ['001_ui_controls', '002_model_routing']


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


def dump_db(path):
    db = sqlite3.connect(path)
    try:
        objs = sorted(db.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema').fetchall(), key=repr)
        tables = [r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")]
        rows = {t: db.execute(f'SELECT * FROM "{t}"').fetchall() for t in tables}
        return objs, rows
    finally:
        db.close()


class HandoffBaseEnv(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root / 'repo'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        (self.repo / 'README.md').write_text('hello\n')
        git(self.repo, 'add', 'README.md')
        git(self.repo, 'commit', '-q', '-m', 'init')
        self.base_sha = git(self.repo, 'rev-parse', 'HEAD')
        git(self.repo, 'checkout', '-q', '-b', 'feat/handoff-demo')
        (self.repo / 'src_demo.py').write_text('def ok():\n    return 1\n')
        git(self.repo, 'add', 'src_demo.py')
        git(self.repo, 'commit', '-q', '-m', 'add demo')
        self.head_sha = git(self.repo, 'rev-parse', 'HEAD')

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

    def install_005(self):
        self.assertIn(migrate_mod['ensure_ai_native'](self.db_path), ('applied', 'already_applied'))


class Migration005Tests(HandoffBaseEnv):
    def test_migrate_005_additive_0600_backup_quick_check_and_idempotent(self):
        ops.intake(self.db, dict(task_id='legacy-1', project='gitp', title='Pre-005 task', new_project=True), now=1000)
        self.assertFalse(migrate_mod['ai_native_supported'](self.db))
        before_objs, before_rows = dump_db(self.db_path)
        bdir = self.db_path.parent / 'backup'
        prior_backups = sorted(bdir.iterdir()) if bdir.exists() else []

        status = migrate_mod['ensure_ai_native'](self.db_path)
        self.assertEqual(status, 'applied')
        self.assertTrue(migrate_mod['ai_native_supported'](self.db))

        after_objs, after_rows = dump_db(self.db_path)
        added = set(after_objs) - set(before_objs)
        self.assertEqual(sorted(n for t, n, _, _ in added if t == 'table'), TABLES_005)
        self.assertEqual(sorted(n for t, n, _, _ in added if t == 'index' and not n.startswith('sqlite_')), INDEXES_005)
        # Never create task_metrics (owned by Direction 1) and never ALTER task table.
        self.assertNotIn('task_metrics', after_rows)
        self.assertEqual([o for o in after_objs if o[1] == 'task'], [o for o in before_objs if o[1] == 'task'])
        self.assertEqual(after_rows['task'], before_rows['task'])
        self.assertEqual([tuple(r) for r in self.db.execute('PRAGMA quick_check').fetchall()], [('ok',)])
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(), [])

        # Backup directory 0700, single new 0600 backup passing quick_check.
        self.assertEqual(bdir.stat().st_mode & 0o777, 0o700)
        copies = [p for p in sorted(bdir.iterdir()) if p not in prior_backups]
        self.assertEqual(len(copies), 1)
        self.assertTrue(copies[0].name.startswith('tasks.pre-005-'))
        self.assertEqual(copies[0].stat().st_mode & 0o777, 0o600)
        with sqlite3.connect(copies[0]) as bdb:
            self.assertEqual(bdb.execute('PRAGMA quick_check').fetchall(), [('ok',)])

        # Re-run is idempotent: already_applied, zero DB diff, no second backup.
        all_after_first = sorted(bdir.iterdir())
        self.assertEqual(migrate_mod['ensure_ai_native'](self.db_path), 'already_applied')
        self.assertEqual(dump_db(self.db_path), (after_objs, after_rows))
        self.assertEqual(sorted(bdir.iterdir()), all_after_first)

        # Bare `track migrate` stays core-only; `track migrate --ai-native` reports 005.
        bare = self.track('migrate')
        self.assertEqual(bare.returncode, 0, bare.stderr)
        self.assertEqual(json.loads(bare.stdout), dict(name='002_model_routing', status='already_applied', applied=CORE_MIGRATIONS))
        cli_005 = self.track('migrate', '--ai-native')
        self.assertEqual(cli_005.returncode, 0, cli_005.stderr)
        self.assertEqual(json.loads(cli_005.stdout), dict(
            name='005_ai_native_harness', status='already_applied', applied=CORE_MIGRATIONS + ['005_ai_native_harness']))

    def test_migrate_005_from_phase_one_and_rollback_and_incompatible(self):
        p1 = self.root / 'phase1.sqlite3'
        with sqlite3.connect(p1) as db:
            db.executescript((SRC / 'tt' / 'schema.sql').read_text())
        db.close()
        # Broken DDL rolls back completely before commit.
        broken = list(migrate_mod['DDL_005_AI']) + ['CREATE INDEX bad_idx ON harness_task_metrics(no_such_col)']
        with self.assertRaises(sqlite3.OperationalError):
            migrate_mod['ensure_ai_native'](p1, ddl=broken)
        with sqlite3.connect(p1) as db:
            self.assertNotIn('harness_task_metrics', [r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")])
        db.close()

        # Clean install on phase-1 DB applies 001 + 002 + 005 in one transaction.
        self.assertEqual(migrate_mod['ensure_ai_native'](p1), 'applied')
        with sqlite3.connect(p1) as db:
            applied = [r[0] for r in db.execute('SELECT name FROM schema_migration ORDER BY name')]
            self.assertEqual(applied, CORE_MIGRATIONS + ['005_ai_native_harness'])
        db.close()

        # Incompatible existing table rejected before any backup is taken.
        bad_db = self.root / 'incompat.sqlite3'
        core['connect'](bad_db).close()
        with sqlite3.connect(bad_db) as db:
            db.execute('CREATE TABLE handoff_packet (packet_id TEXT PRIMARY KEY)')
            db.commit()
        db.close()
        bdir = bad_db.parent / 'backup'
        before_b = sorted(bdir.iterdir()) if bdir.exists() else []
        with self.assertRaises(ValueError):
            migrate_mod['ensure_ai_native'](bad_db)
        after_b = sorted(bdir.iterdir()) if bdir.exists() else []
        self.assertEqual(before_b, after_b)

    def test_migrate_005_coexists_with_direction1_task_metrics_zero_conflict(self):
        # Install Direction 1 tables (including its own task_metrics) first, then apply 005_ai_native_harness.
        self.db.executescript("""
            CREATE TABLE req_group (
              id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL,
              refined_spec TEXT NOT NULL DEFAULT '', original_quote TEXT NOT NULL DEFAULT '',
              split_criteria TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
              priority INTEGER NOT NULL DEFAULT 2, sort_key REAL NOT NULL DEFAULT 0,
              rev INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE TABLE req_group_task (
              task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
              group_id TEXT NOT NULL REFERENCES req_group(id),
              split_rationale TEXT NOT NULL DEFAULT '', pr_order INTEGER NOT NULL DEFAULT 0,
              role TEXT, attached_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE TABLE task_metrics (
              task_id TEXT PRIMARY KEY NOT NULL REFERENCES task(id),
              created_at INTEGER, updated_at INTEGER NOT NULL
            );
        """)
        self.db.commit()
        self.assertEqual(migrate_mod['ensure_ai_native'](self.db_path), 'applied')
        tables = {r[0] for r in self.db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        self.assertTrue({'task_metrics', 'harness_task_metrics', 'req_group', 'req_group_task', 'handoff_packet'} <= tables)


class HarnessTaskMetricsTests(HandoffBaseEnv):
    def test_full_state_transitions_and_o1_table_consistency(self):
        self.install_005()
        ops.intake(self.db, dict(new_project=True, tasks=[
            dict(task_id='mt-1', project='gitp', title='Metrics main'),
            dict(task_id='mt-child', project='gitp', title='Child task', state='waiting', depends_on=['mt-1']),
        ]), now=1000)

        # Claim at 1400 -> queue_wait_sec=400, harness_run_count=1.
        c1 = ops.claim_task(self.db, dict(task_id='mt-1', expect_rev=1,
                                          actor=dict(harness='claude-code', model='opus', effort='medium', role='author')),
                            now=1400, catalog_path=str(self.cat_path))
        self.assertIn('session_key', c1['result'])

        # Checkpoint at 1700 (+300 active, 0 stall), then at 3200 (+1500 active, +300 stall).
        ops.checkpoint(self.db, dict(task_id='mt-1', expect_rev=2, run_id='mt-1-r1', summary='cp1'), now=1700)
        ops.checkpoint(self.db, dict(task_id='mt-1', expect_rev=3, run_id='mt-1-r1', summary='cp2'), now=3200)

        # Handoff to saved at 3300 (+100 active => 1900; handoff_count=1).
        h1 = ops.handoff(self.db, dict(
            task_id='mt-1', expect_rev=4, run_id='mt-1-r1', target_role='author',
            transition='saved', next_instruction='Resume after pause',
        ), now=3300)
        self.assertEqual((h1['task']['state'], h1['task']['metrics']['handoff_count'], h1['task']['metrics']['active_sec']),
                         ('saved', 1, 1900))

        # Resume saved at 3500 (+200 stall during saved => 500; same harness => 0 switches, 0 rework).
        c2 = ops.claim_task(self.db, dict(task_id='mt-1', expect_rev=5,
                                          actor=dict(harness='claude-code', role='author')), now=3500)
        self.assertEqual(c2['result']['handoff_packet_id'], h1['result']['packet_id'])
        consumed = self.db.execute('SELECT consumed_at,consumed_by_session FROM handoff_packet WHERE packet_id=?',
                                   (h1['result']['packet_id'],)).fetchone()
        self.assertEqual((consumed['consumed_at'], consumed['consumed_by_session']), (3500, c2['result']['session_key']))

        # Handoff to review at 3700 (+200 active => 2100; handoff_count=2).
        h2 = ops.handoff(self.db, dict(
            task_id='mt-1', expect_rev=6, run_id='mt-1-r1', target_role='reviewer',
            preferred_harness='codex', exclude_harnesses=['claude-code'],
            transition='review', next_instruction='Review diff',
        ), now=3700)
        self.assertEqual(h2['result']['parent_packet_id'], h1['result']['packet_id'])

        # Claim from review by codex at 3800 => rework=1, harness_switches=1, harnesses_used=['claude-code','codex'].
        c3 = ops.claim_task(self.db, dict(task_id='mt-1', expect_rev=7, actor=dict(harness='codex', role='reviewer')), now=3800)
        self.assertEqual((c3['task']['metrics']['rework_count'], c3['task']['metrics']['harness_switches']), (1, 1))

        # Block at 3900 (+100 active => 2200), resume_blocked by agy at 4200 (+300 blocked, rework=2, switches=2).
        ops.block(self.db, dict(task_id='mt-1', expect_rev=8, kind='blocked', reason_code='dep', summary='wait'), now=3900)
        c4 = ops.claim_task(self.db, dict(task_id='mt-1', expect_rev=9, resume_blocked=True,
                                          actor=dict(harness='agy', role='fixer')), now=4200)
        self.assertEqual(c4['task']['metrics']['blocked_sec'], 300)

        # Complete review at 4300 (+100 active => 2300), changes_requested at 4350 (rework=3), re-claim at 4450 (+100 queue_wait => 500, rework STILL 3).
        ops.complete(self.db, dict(task_id='mt-1', expect_rev=10, run_id=c4['task']['run_id'], outcome='review'), now=4300)
        ops.complete(self.db, dict(task_id='mt-1', expect_rev=11, outcome='changes_requested',
                                   evidence=dict(reason='fix nit')), now=4350)
        c5 = ops.claim_task(self.db, dict(task_id='mt-1', expect_rev=12, actor=dict(harness='agy')), now=4450)
        self.assertEqual((c5['task']['metrics']['rework_count'], c5['task']['metrics']['queue_wait_sec']), (3, 500))

        # Close via closed/owner-decided at 4550 (+100 active => 2400); mt-child cascades to blocked at 4550.
        done = ops.complete(self.db, dict(task_id='mt-1', expect_rev=13, outcome='closed',
                                          close_reason='owner-decided'), now=4550)
        # Verify raw harness_task_metrics SQL row directly.
        mrow = dict(self.db.execute("SELECT * FROM harness_task_metrics WHERE task_id='mt-1'").fetchone())
        self.assertEqual(mrow['created_at'], 1000)
        self.assertEqual(mrow['first_started_at'], 1400)
        self.assertEqual(mrow['completed_at'], 4550)
        self.assertEqual(mrow['active_sec'], 2400)
        self.assertEqual(mrow['queue_wait_sec'], 500)
        self.assertEqual(mrow['blocked_sec'], 300)
        self.assertEqual(mrow['stall_sec'], 500)
        self.assertEqual(mrow['rework_count'], 3)
        self.assertEqual(mrow['handoff_count'], 2)
        self.assertEqual(mrow['harness_run_count'], 5)
        self.assertEqual(mrow['harness_switch_count'], 2)
        self.assertEqual(mrow['last_harness'], 'agy')
        self.assertEqual(json.loads(mrow['harnesses_used_json']), ['claude-code', 'codex', 'agy'])

        # O(1) read_metrics matches event-derived compute_metrics identically, and freezes after close.
        trow = self.db.execute("SELECT * FROM task WHERE id='mt-1'").fetchone()
        self.assertEqual(handoff_mod.read_metrics(self.db, trow, 9999), done['task']['metrics'])
        self.assertEqual(handoff_mod.read_metrics(self.db, trow, 9999), ops.compute_metrics(self.db, trow, 9999)[0])

        # Child's harness_task_metrics.last_state_at was updated on cascade to blocked (4550).
        cm = dict(self.db.execute("SELECT * FROM harness_task_metrics WHERE task_id='mt-child'").fetchone())
        self.assertEqual(cm['last_state_at'], 4550)

    def test_legacy_task_seeded_on_first_post_005_transition(self):
        ops.intake(self.db, dict(task_id='pre-1', project='gitp', title='Before 005', new_project=True), now=1000)
        self.install_005()
        self.assertIsNone(self.db.execute("SELECT 1 FROM harness_task_metrics WHERE task_id='pre-1'").fetchone())
        c = ops.claim_task(self.db, dict(task_id='pre-1', expect_rev=1, actor=dict(harness='codex')), now=1350)
        mrow = dict(self.db.execute("SELECT * FROM harness_task_metrics WHERE task_id='pre-1'").fetchone())
        self.assertEqual((mrow['created_at'], mrow['first_started_at'], mrow['queue_wait_sec'], mrow['harness_run_count']),
                         (1000, 1350, 350, 1))
        self.assertEqual(c['task']['metrics']['queue_wait_sec'], 350)


class HandoffPacketTests(HandoffBaseEnv):
    def setUp(self):
        super().setUp()
        self.install_005()
        ops.intake(self.db, dict(task_id='h-1', project='gitp', title='Add handoff flow', new_project=True), now=1000)
        ops.claim_task(self.db, dict(
            task_id='h-1', expect_rev=1,
            actor=dict(harness='claude-code', model='opus', effort='medium', role='author', session_id='sess-cc-1'),
        ), now=1200, catalog_path=str(self.cat_path))
        ops.checkpoint(self.db, dict(
            task_id='h-1', expect_rev=2, run_id='h-1-r1', summary='Unit tests passing',
            evidence=dict(checks=[dict(kind='test', cmd='scripts/test', exit_code=0, summary='23 passed')]),
        ), now=1500)

    def test_create_show_list_render_git_outside_tx_not_run_and_severity(self):
        # Create an untracked/modified file and an artifact file inside repo.
        (self.repo / 'dirty.txt').write_text('pending work\n')
        art = self.repo / 'docs_spec.md'
        art.write_text('# Spec\nAll invariants listed.\n')

        tx_states = []
        real_run = subprocess.run

        def spy_run(*a, **kw):
            tx_states.append(self.db.in_transaction)
            return real_run(*a, **kw)

        with mock.patch.object(subprocess, 'run', side_effect=spy_run):
            res = ops.handoff(self.db, dict(
                task_id='h-1', expect_rev=3, run_id='h-1-r1',
                target_role='reviewer', preferred_harness='codex', exclude_harnesses=['claude-code'],
                transition='review', dispatch='propose', idempotency_key='idem-ho-1',
                evidence=dict(
                    not_run=[dict(check='e2e-browser', kind='e2e', reason='offline sandbox has no browser')],
                    findings=dict(
                        high=[dict(summary='Missing rate limit guard', code='sec', ref='src_demo.py:1')],
                        advisory=[dict(summary='Rename helper for clarity', path='src_demo.py')],
                    ),
                    artifacts=[dict(kind='spec', path='docs_spec.md')],
                ),
                open_items=dict(blockers=[], decisions_needed=[], known_risks=['Clock skew untested']),
                next_instruction=dict(
                    objective='Review feature branch against spec',
                    constraints=['read-only review', 'do not push'],
                ),
            ), now=1800)

        self.assertTrue(tx_states)
        self.assertFalse(any(tx_states), f'git ran inside write tx: {tx_states}')
        self.assertTrue(res['ok'])
        pkt = res['result']['packet']
        self.assertEqual(pkt['schema'], 'tt.handoff.v1')
        self.assertTrue(handoff_mod.verify_packet(pkt))
        self.assertLessEqual(res['result']['bytes'], 4096)

        # Offline git context populated without leaking local absolute path.
        self.assertEqual(pkt['git']['repo_alias'], 'gitp')
        self.assertEqual(pkt['git']['branch'], 'feat/handoff-demo')
        self.assertEqual(pkt['git']['base_sha'], self.base_sha)
        self.assertEqual(pkt['git']['head_sha'], self.head_sha)
        self.assertTrue(pkt['git']['dirty'])
        self.assertIn('src_demo.py', pkt['git']['changed_files'])
        self.assertIn('dirty.txt', pkt['git']['changed_files'])
        self.assertNotIn(str(self.repo), json.dumps(pkt))

        # Auto-collected checkpoint check + explicit not_run + high/advisory findings + artifact sha256.
        self.assertEqual(len(pkt['evidence']['verified_checks']), 1)
        self.assertEqual(pkt['evidence']['verified_checks'][0]['summary'], '23 passed')
        self.assertEqual(pkt['evidence']['not_run'], [dict(check='e2e-browser', kind='e2e', reason='offline sandbox has no browser')])
        self.assertEqual(len(pkt['evidence']['findings']['high']), 1)
        self.assertEqual(len(pkt['evidence']['findings']['advisory']), 1)
        self.assertEqual(len(pkt['evidence']['artifacts'][0]['sha256']), 64)

        # Outbox row created with P0 priority due to high finding.
        ob = self.db.execute('SELECT priority,kind,state FROM notification_outbox WHERE packet_id=?',
                             (pkt['packet_id'],)).fetchone()
        self.assertEqual(tuple(ob), ('P0', 'handoff_dispatch_propose', 'pending'))

        # Show, list and render in json | prompt | md.
        shown = ops.handoff(self.db, dict(action='show', packet_id=pkt['packet_id']), now=1810)
        self.assertEqual(shown['result']['packet'], pkt)
        listed = ops.handoff(self.db, dict(action='list', task_id='h-1'), now=1810)
        self.assertEqual(listed['result']['count'], 1)

        for fmt in ('json', 'prompt', 'md'):
            ren = ops.handoff(self.db, dict(action='render', packet_id=pkt['packet_id'], format=fmt), now=1810)
            content = ren['result']['content']
            if fmt == 'json':
                self.assertEqual(json.loads(content), pkt)
            elif fmt == 'prompt':
                self.assertIn('Not run (unverified):', content)
                self.assertIn('e2e-browser: offline sandbox has no browser', content)
                self.assertIn('High findings (blocking):', content)
                self.assertIn('Advisory findings (non-blocking):', content)
                self.assertIn('packet_sha256=' + pkt['packet_sha256'], content)
            else:
                self.assertIn('### Not Run', content)
                self.assertIn('### Blocking Findings (High)', content)
                self.assertIn('### Advisory Findings', content)
                self.assertIn('## Metrics', content)

        # List-style findings with severity also normalizes cleanly, and invalid severity is rejected.
        res2 = ops.handoff(self.db, dict(
            task_id='h-1', expect_rev=4, target_role='fixer', transition='stay',
            evidence=dict(findings=[
                dict(severity='high', summary='Blocker item'),
                dict(severity='advisory', summary='Nice to have'),
            ]),
            next_instruction='Fix blocker',
        ), now=1850)
        self.assertEqual(res2['result']['packet']['evidence']['findings'], dict(
            high=[dict(summary='Blocker item')], advisory=[dict(summary='Nice to have')]))
        with self.assertRaises(ops.OpError) as caught:
            ops.handoff(self.db, dict(
                task_id='h-1', expect_rev=5, target_role='fixer',
                evidence=dict(findings=[dict(severity='medium', summary='bad')]),
                next_instruction='Fix',
            ), now=1860)
        self.assertEqual(caught.exception.code, 'invalid_input')

    def test_4kib_budget_compaction_preserves_high_and_not_run_and_refuses_oversize(self):
        # Bulky non-critical prose + advisory items + many files => compacts cleanly <= 4096 bytes.
        for i in range(25):
            (self.repo / f'very_long_changed_file_name_segment_{i:02d}_padding_for_budget.py').write_text('x\n')
        res = ops.handoff(self.db, dict(
            task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer',
            requirement_group=dict(
                group_id='grp_budget',
                refined_spec='R' * 980,
                original_quote='Q' * 980,
                split_rationale='S' * 390,
            ),
            evidence=dict(
                not_run=[dict(check='full-e2e', reason='sandbox offline')],
                findings=dict(
                    high=[dict(summary='Critical invariant must remain intact')],
                    advisory=[dict(summary=f'Advisory note {i} ' + 'a' * 120) for i in range(12)],
                ),
            ),
            open_items=dict(known_risks=[f'Risk {i} ' + 'k' * 120 for i in range(10)]),
            next_instruction='Verify invariant',
        ), now=1900)
        self.assertIn('packet_truncated', res['warnings'])
        pkt = res['result']['packet']
        raw_bytes = len(json.dumps(pkt, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8'))
        self.assertLessEqual(raw_bytes, 4096)
        self.assertTrue(handoff_mod.verify_packet(pkt))
        # High findings, not_run, and SHA digests are preserved!
        self.assertEqual(pkt['evidence']['findings']['high'], [dict(summary='Critical invariant must remain intact')])
        self.assertEqual(pkt['evidence']['not_run'], [dict(check='full-e2e', reason='sandbox offline')])
        self.assertEqual(len(pkt['requirement_group']['group_spec_sha256']), 64)
        self.assertEqual(len(pkt['requirement_group']['original_quote']['sha256']), 64)

        # Unshrinkable > 4 KiB high findings + not_run => refused with packet_too_large and zero DB writes.
        before_cnt = self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0]
        before_rev = self.db.execute("SELECT rev FROM task WHERE id='h-1'").fetchone()[0]
        with self.assertRaises(ops.OpError) as caught:
            ops.handoff(self.db, dict(
                task_id='h-1', expect_rev=before_rev, run_id='h-1-r1', target_role='reviewer',
                evidence=dict(
                    findings=dict(high=[dict(summary=f'High {i} ' + 'h' * 240) for i in range(18)]),
                ),
                next_instruction='Cannot shrink high blockers',
            ), now=1950)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('packet_too_large', 4))
        self.assertEqual(self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0], before_cnt)
        self.assertEqual(self.db.execute("SELECT rev FROM task WHERE id='h-1'").fetchone()[0], before_rev)

    def test_packet_sha256_tamper_detected(self):
        res = ops.handoff(self.db, dict(
            task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer', next_instruction='Check',
        ), now=1900)
        pid = res['result']['packet_id']
        tampered = dict(res['result']['packet'])
        tampered['next_instruction']['objective'] = 'Tampered objective'
        self.db.execute('UPDATE handoff_packet SET body_json=? WHERE packet_id=?',
                        (json.dumps(tampered, sort_keys=True, separators=(',', ':')), pid))
        self.db.commit()
        for act in ('show', 'render'):
            with self.assertRaises(ops.OpError) as caught:
                ops.handoff(self.db, dict(action=act, packet_id=pid), now=1910)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('packet_corrupt', 3))

    def test_artifact_nofollow_blocks_leaf_and_parent_symlinks_and_traversal(self):
        outside = self.root / 'outside_secret.txt'
        outside.write_text('outside content\n')
        real = self.repo / 'sub' / 'spec.md'
        real.parent.mkdir()
        real.write_text('real spec\n')
        leaf_link = self.repo / 'leaf_link.md'
        leaf_link.symlink_to(outside)
        dir_link = self.repo / 'dir_link'
        dir_link.symlink_to(self.root)

        before_cnt = self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0]
        for bad_path, expected_code in (
            ('leaf_link.md', 'artifact_unsafe'),
            ('dir_link/outside_secret.txt', 'artifact_unsafe'),
            ('../outside_secret.txt', 'artifact_outside'),
            ('/etc/hosts', 'artifact_outside'),
            ('missing.md', 'artifact_missing'),
        ):
            with self.assertRaises(ops.OpError, msg=bad_path) as caught:
                ops.handoff(self.db, dict(
                    task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer',
                    evidence=dict(artifacts=[bad_path]), next_instruction='Check artifact',
                ), now=1900)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), (expected_code, 4))
            self.assertEqual(self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0], before_cnt)

        # Wrong expected sha256 rejected cleanly.
        with self.assertRaises(ops.OpError) as caught:
            ops.handoff(self.db, dict(
                task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer',
                evidence=dict(artifacts=[dict(kind='spec', path='sub/spec.md', sha256='0' * 64)]),
                next_instruction='Check hash',
            ), now=1900)
        self.assertEqual(caught.exception.code, 'artifact_hash_mismatch')
        self.assertEqual(self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0], before_cnt)

        # Regular nested file succeeds.
        ok = ops.handoff(self.db, dict(
            task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer',
            evidence=dict(artifacts=[dict(kind='spec', path='sub/spec.md')]),
            next_instruction='Check valid artifact',
        ), now=1900)
        self.assertEqual(ok['result']['packet']['evidence']['artifacts'][0]['path'], 'sub/spec.md')

        # CLI --input symlink is also rejected by O_NOFOLLOW with zero DB writes.
        payload_real = self.root / 'ho_input.json'
        payload_real.write_text(json.dumps(dict(task_id='h-1', expect_rev=4, run_id='h-1-r1',
                                                target_role='reviewer', next_instruction='sym')))
        payload_link = self.root / 'ho_link.json'
        payload_link.symlink_to(payload_real)
        r_sym = self.track('handoff', '--input', str(payload_link))
        self.assertEqual((r_sym.returncode, r_sym.stdout), (4, ''))
        self.assertEqual(json.loads(r_sym.stderr)['error']['code'], 'invalid_input')

    def test_security_full_field_secret_scan_zero_writes(self):
        before_task = dict(self.db.execute("SELECT * FROM task WHERE id='h-1'").fetchone())
        before_pkts = self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0]
        before_ev = self.db.execute('SELECT count(*) FROM event').fetchone()[0]
        before_ob = self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0]
        before_m = dict(self.db.execute("SELECT * FROM harness_task_metrics WHERE task_id='h-1'").fetchone())

        def assert_zero_writes():
            self.assertEqual(dict(self.db.execute("SELECT * FROM task WHERE id='h-1'").fetchone()), before_task)
            self.assertEqual(self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0], before_pkts)
            self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0], before_ev)
            self.assertEqual(self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0], before_ob)
            self.assertEqual(dict(self.db.execute("SELECT * FROM harness_task_metrics WHERE task_id='h-1'").fetchone()), before_m)

        sk = 'sk-' + 'x' * 20
        pem = '-----BEGIN ' + 'PRIVATE KEY-----'
        mail = 'dev' + '@' + 'example.invalid'
        pw = 'password' + '=topsecret9'
        bearer = 'Bearer ' + 'AbCdEf1234567890'
        pad_sk = (' ' * 9000) + sk
        pad_pw = (' ' * 9000) + pw

        base = dict(task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer', next_instruction='Review cleanly')
        cases = [
            dict(base, next_instruction=sk),
            dict(base, next_instruction=pad_sk),
            dict(base, next_instruction=dict(objective=pad_pw)),
            dict(base, next_instruction=dict(objective='ok', constraints=[pem])),
            dict(base, next_instruction=dict(objective='ok', constraints=[pad_sk])),
            dict(base, summary=mail),
            dict(base, summary=pad_pw),
            dict(base, open_items=dict(blockers=[pw])),
            dict(base, open_items=dict(blockers=[pad_sk])),
            dict(base, open_items=dict(decisions_needed=[bearer])),
            dict(base, open_items=dict(known_risks=[sk])),
            dict(base, evidence=dict(verified_checks=[dict(kind='test', summary=sk)])),
            dict(base, evidence=dict(not_run=[dict(check='e2e', reason=pw)])),
            dict(base, evidence=dict(not_run=[dict(check='e2e', reason=pad_pw)])),
            dict(base, evidence=dict(not_run=[dict(check=mail, reason='skipped')])),
            dict(base, evidence=dict(findings=dict(high=[sk]))),
            dict(base, evidence=dict(findings=dict(high=[pad_sk]))),
            dict(base, evidence=dict(findings=dict(advisory=[dict(summary='ok', ref=bearer)]))),
            dict(base, evidence=dict(findings=dict(advisory=[pad_pw]))),
            dict(base, evidence=dict(artifacts=[sk])),
            dict(base, preferred_harness=sk),
            dict(base, exclude_harnesses=[sk]),
            dict(base, **{'from': dict(harness='claude-code', model=sk)}),
            dict(base, requirement_group=dict(group_id='grp_1', refined_spec=pem)),
            dict(base, requirement_group=dict(group_id='grp_1', refined_spec=pad_sk)),
            dict(base, requirement_group=dict(group_id='grp_1', original_quote=mail)),
            dict(base, requirement_group=dict(group_id='grp_1', original_quote=pad_pw)),
            dict(base, requirement_group=dict(group_id='grp_1', split_rationale=pw)),
            dict(base, requirement_group=dict(group_id='grp_1', split_rationale=pad_sk)),
            dict(base, idempotency_key=sk),
            dict(base, idempotency_key=pad_pw),
        ]
        for payload in cases:
            with self.assertRaises(ops.OpError, msg=payload) as caught:
                ops.handoff(self.db, payload, now=1900)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
            assert_zero_writes()

        # Verify padded secret in actor.session_id (harness_session.external_session_id) is also rejected with zero writes.
        ops.intake(self.db, dict(task_id='h-sess', project='gitp', title='Session pad check'), now=1910)
        before_sess = self.db.execute('SELECT count(*) FROM harness_session').fetchone()[0]
        for padded in (pad_sk, pad_pw):
            with self.assertRaises(ops.OpError) as caught:
                ops.claim_task(self.db, dict(task_id='h-sess', expect_rev=1,
                                             actor=dict(harness='claude-code', session_id=padded)), now=1920)
            self.assertEqual((caught.exception.code, caught.exception.exit_code), ('sensitive_input', 4))
            self.assertEqual(self.db.execute('SELECT count(*) FROM harness_session').fetchone()[0], before_sess)
            self.assertEqual(self.db.execute("SELECT state,rev FROM task WHERE id='h-sess'").fetchone()[:], ('ready', 1))

    def test_idempotency_and_cli_and_rpc_roundtrip(self):
        req = dict(task_id='h-1', expect_rev=3, run_id='h-1-r1', target_role='reviewer',
                   next_instruction='Inspect commit', idempotency_key='ho-idem-1')
        r1 = ops.handoff(self.db, req, now=1900)
        r2 = ops.handoff(self.db, req, now=1920)
        self.assertFalse(r1['idempotent_replay'])
        self.assertTrue(r2['idempotent_replay'])
        self.assertEqual(r1['result']['packet_id'], r2['result']['packet_id'])
        self.assertEqual(r2['task']['metrics']['handoff_count'], 1)
        with self.assertRaises(ops.OpError) as caught:
            ops.handoff(self.db, dict(req, next_instruction='Changed instruction'), now=1930)
        self.assertEqual((caught.exception.code, caught.exception.exit_code), ('idempotency_conflict', 5))

        # CLI handoff create + show + list + render (json | prompt | md).
        c = self.track(
            'handoff', '--task', 'h-1', '--expect-rev', '4', '--run-id', 'h-1-r1',
            '--target-role', 'reviewer', '--preferred-harness', 'codex', '--transition', 'review',
            '--next-instruction', 'Check edge cases', '--constraint', 'read-only',
            '--not-run', 'ui-smoke:headless env', '--high-finding', 'Check null path',
            '--advisory-finding', 'Tighten docstring',
        )
        self.assertEqual(c.returncode, 0, c.stderr)
        env = json.loads(c.stdout)
        pid = env['result']['packet_id']
        self.assertEqual(env['task']['state'], 'review')

        sh = self.track('handoff', 'show', pid)
        self.assertEqual(sh.returncode, 0, sh.stderr)
        self.assertEqual(json.loads(sh.stdout)['result']['packet_id'], pid)

        ls = self.track('handoff', 'list', '--task', 'h-1')
        self.assertEqual(ls.returncode, 0, ls.stderr)
        self.assertEqual(json.loads(ls.stdout)['result']['count'], 2)

        rj = self.track('handoff', 'render', pid, '--format', 'json')
        self.assertEqual(rj.returncode, 0, rj.stderr)
        self.assertTrue(handoff_mod.verify_packet(json.loads(rj.stdout)))
        rp = self.track('handoff', 'render', pid, '--format', 'prompt')
        self.assertEqual(rp.returncode, 0, rp.stderr)
        self.assertIn('ui-smoke: headless env', rp.stdout)
        self.assertIn('Check null path', rp.stdout)
        rm = self.track('handoff', 'render', pid, '--format', 'md')
        self.assertEqual(rm.returncode, 0, rm.stderr)
        self.assertIn('### Blocking Findings (High)', rm.stdout)

        # RPC handoff show & render.
        rpc_in = '\n'.join([
            json.dumps(dict(id='r1', op='handoff', params=dict(action='show', packet_id=pid))),
            json.dumps(dict(id='r2', op='handoff', params=dict(action='render', packet_id=pid, format='md'))),
        ]) + '\n'
        rpc_out = self.track('rpc', stdin_text=rpc_in)
        self.assertEqual(rpc_out.returncode, 0, rpc_out.stderr)
        lines = [json.loads(ln) for ln in rpc_out.stdout.splitlines()]
        self.assertEqual((lines[0]['ok'], lines[0]['id'], lines[0]['result']['packet_id']), (True, 'r1', pid))
        self.assertEqual((lines[1]['ok'], lines[1]['id'], lines[1]['result']['format']), (True, 'r2', 'md'))


if __name__ == '__main__':
    unittest.main()
