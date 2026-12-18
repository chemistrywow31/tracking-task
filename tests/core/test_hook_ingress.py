"""PR-2C hook ingress, transports (hook_cli, file_inbox, unix_socket), notification_outbox, and security tests."""
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, load  # noqa: E402

core = load('track')
paths = load('paths')
migrate_mod = load('migrate')
import tt.core_ops as ops  # noqa: E402
import tt.handoff as handoff_mod  # noqa: E402
from tt.harnesses import hooks, notifiers, spi, transports  # noqa: E402


def _git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


def _synthetic_secrets():
    return (
        'sk-' + 'secretvalue1234567890',
        '-----BEGIN ' + 'PRIVATE KEY-----',
        'dev' + '@' + 'example.invalid',
        'password' + '=topsecret99',
        'Bearer ' + 'AbCdEf1234567890',
        'ghp_' + 'AbCdEf1234567890',
        'AKIA' + 'IOSFODNN7EXAMPLE',
        'xoxb-' + '1234567890-abcdef',
    )


def _dump_all_text(db):
    tables = [r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")]
    parts = []
    for tbl in tables:
        for row in db.execute(f'SELECT * FROM "{tbl}"').fetchall():
            parts.append(' '.join(str(x) for x in tuple(row) if x is not None))
    return '\n'.join(parts)


class HookBaseEnv(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root / 'repo'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        (self.repo / 'app.py').write_text('x = 1\n', encoding='utf-8')
        _git(self.repo, 'add', 'app.py')
        _git(self.repo, 'commit', '-q', '-m', 'init')
        self.head_sha = _git(self.repo, 'rev-parse', 'HEAD')

        self.state = self.root / 'state'
        self.state.mkdir(mode=0o700)
        self.db_path = self.root / 'tasks.sqlite3'
        self.db = core['connect'](self.db_path)
        self.addCleanup(self.db.close)
        migrate_mod['ensure_ai_native'](self.db_path)

        self.cat_path = self.root / 'cat.json'
        self.cat_path.write_text(EXAMPLES.joinpath('model-catalog.example.json').read_text(), encoding='utf-8')
        self.cat_path.chmod(0o600)

        self.profile_data = dict(
            state=str(self.state),
            repositories=dict(
                gitp=dict(path=str(self.repo), target_kind='local', target_branch='main', push_policy='owner-gated'),
            ),
        )
        self.profile = self.root / 'profile.json'
        self.profile.write_text(json.dumps(self.profile_data), encoding='utf-8')
        self.profile.chmod(0o600)
        p = mock.patch.dict(paths['profile'], self.profile_data, clear=True)
        p.start()
        self.addCleanup(p.stop)

    def env(self, **extra):
        out = dict(os.environ, TT_PROFILE=str(self.profile), TT_DB=str(self.db_path),
                   TT_STATE_ROOT=str(self.state), TT_MODEL_CATALOG=str(self.cat_path))
        out.pop('ORCA_TERMINAL_HANDLE', None)
        out.pop('TT_HARNESSES_CONFIG', None)
        out.update(extra)
        return out

    def track(self, *args, stdin_text=None, **extra):
        return subprocess.run([str(BIN / 'track'), *args], input=stdin_text, capture_output=True,
                              text=True, env=self.env(**extra))

    def create_running_task(self, tid='hk-1', *, harness='claude-code', now=1000):
        ops.intake(self.db, dict(task_id=tid, project='gitp', title='Hook test ' + tid, new_project=True), now=now)
        res = ops.claim_task(self.db, dict(task_id=tid, expect_rev=1, actor=dict(harness=harness)), now=now + 10)
        return res['task']['run_id'], res['task']['rev']


class SixCanonicalEventsTests(HookBaseEnv):
    def test_all_six_canonical_events_and_metrics_session_quota_outbox(self):
        # 1. session_started promotes claiming -> running and binds external_session_id.
        ops.intake(self.db, dict(task_id='t-claim', project='gitp', title='Claiming task', new_project=True), now=1000)
        self.db.execute("UPDATE task SET state='claiming',rev=rev+1,run_id='t-claim-r1' WHERE id='t-claim'")
        self.db.commit()
        r1 = hooks.ingest_hook(
            self.db, 'claude-code', 'SessionStart',
            {'task_id': 't-claim', 'run_id': 't-claim-r1', 'session_id': 'cc-sess-01', 'native_event_id': 'ev-start-1'},
            now=1100,
        )
        self.assertTrue(r1['ok'])
        self.assertEqual((r1['canonical_event'], r1['detail_code'], r1['task_state']), ('session_started', 'promoted_running', 'running'))
        sess = self.db.execute("SELECT external_session_id,state FROM harness_session WHERE task_id='t-claim'").fetchone()
        self.assertEqual((sess['external_session_id'], sess['state']), ('cc-sess-01', 'active'))

        # 2. progress / heartbeat updates last_seen_at and settles harness_task_metrics.active_sec.
        r2 = hooks.ingest_hook(
            self.db, 'claude-code', 'heartbeat',
            {'session_id': 'cc-sess-01', 'summary': 'Running unit tests', 'native_event_id': 'ev-prog-1'},
            now=1250,
        )
        self.assertEqual((r2['canonical_event'], r2['task_id'], r2['status']), ('progress', 't-claim', 'applied'))
        m_row = self.db.execute("SELECT active_sec,last_progress_at FROM harness_task_metrics WHERE task_id='t-claim'").fetchone()
        self.assertEqual((m_row['active_sec'], m_row['last_progress_at']), (150, 1250))

        # 3a. completed WITHOUT verified evidence (or fake commit SHA) does NOT blindly move to review.
        r3a = hooks.ingest_hook(
            self.db, 'claude-code', 'Stop',
            {'task_id': 't-claim', 'run_id': 't-claim-r1', 'summary': 'All done trust me', 'native_event_id': 'ev-comp-unver'},
            now=1300,
        )
        self.assertEqual((r3a['canonical_event'], r3a['detail_code'], r3a['task_state']), ('completed', 'needs_verification', 'running'))
        r3_fake = hooks.ingest_hook(
            self.db, 'claude-code', 'completed',
            {'task_id': 't-claim', 'run_id': 't-claim-r1', 'native_event_id': 'ev-comp-fakesha',
             'evidence': {'commit_sha': 'deadbeef1234'}},
            now=1305,
        )
        self.assertEqual((r3_fake['detail_code'], r3_fake['task_state']), ('needs_verification', 'running'))

        # 3b. completed WITH verified commit SHA + blocking high findings -> DOES NOT promote to review (P0 outbox).
        r3b = hooks.ingest_hook(
            self.db, 'claude-code', 'completed',
            {
                'task_id': 't-claim', 'run_id': 't-claim-r1', 'native_event_id': 'ev-comp-high',
                'evidence': {
                    'commit_sha': self.head_sha,
                    'not_run': [{'check': 'e2e', 'reason': 'offline env'}],
                    'findings': {'high': [{'summary': 'Security bug', 'code': 'sec_bug'}], 'advisory': ['Nit']},
                },
            },
            now=1310,
        )
        self.assertEqual((r3b['detail_code'], r3b['task_state']), ('blocking_findings', 'running'))
        self.assertTrue(r3b['verification']['blocking'])
        ob_high = self.db.execute('SELECT priority,kind,payload_json FROM notification_outbox WHERE id=?', (r3b['outbox_id'],)).fetchone()
        self.assertEqual((ob_high['priority'], ob_high['kind']), ('P0', 'needs_verification'))
        ob_payload = json.loads(ob_high['payload_json'])
        self.assertEqual(ob_payload['verification']['not_run'][0]['check'], 'e2e')
        self.assertEqual(len(ob_payload['verification']['findings']['high']), 1)

        # 3c. completed WITH verified commit SHA + guardrail deny -> DOES NOT promote.
        r3c = hooks.ingest_hook(
            self.db, 'claude-code', 'completed',
            {
                'task_id': 't-claim', 'run_id': 't-claim-r1', 'native_event_id': 'ev-comp-deny',
                'evidence': {'commit_sha': self.head_sha},
                'guardrail': {'decision': 'deny', 'reason_code': 'policy_deny', 'summary': 'Denied by guardrail'},
            },
            now=1315,
        )
        self.assertEqual((r3c['detail_code'], r3c['task_state']), ('guardrail_denied', 'running'))

        # 3d. completed WITH verified commit SHA + ONLY advisory findings + explicit not_run -> promotes to review!
        r3d = hooks.ingest_hook(
            self.db, 'claude-code', 'completed',
            {
                'task_id': 't-claim', 'run_id': 't-claim-r1', 'native_event_id': 'ev-comp-ok',
                'evidence': {
                    'commit_sha': self.head_sha,
                    'not_run': [{'check': 'perf', 'reason': 'skipped in unit mode'}],
                    'findings': {'high': [], 'advisory': [{'summary': 'Doc typo', 'code': 'doc'}]},
                },
                'guardrail': {'decision': 'allow', 'reason_code': 'ok', 'summary': 'Passed'},
            },
            now=1350,
        )
        self.assertEqual((r3d['detail_code'], r3d['task_state']), ('promoted_review', 'review'))
        self.assertFalse(r3d['verification']['blocking'])
        self.assertEqual(r3d['verification']['not_run'][0]['check'], 'perf')
        sess_end = self.db.execute("SELECT state,ended_at FROM harness_session WHERE task_id='t-claim'").fetchone()
        self.assertEqual((sess_end['state'], sess_end['ended_at']), ('completed', 1350))

        # 4. blocked transitions task to blocked, ends session, and writes P0 outbox.
        run_b, _ = self.create_running_task('t-blk', harness='codex', now=2000)
        r4 = hooks.ingest_hook(
            self.db, 'codex', 'turn.failed',
            {'task_id': 't-blk', 'run_id': run_b, 'blocker_code': 'dep_missing', 'summary': 'Build tool missing',
             'native_event_id': 'ev-blk-1'},
            now=2100,
        )
        self.assertEqual((r4['canonical_event'], r4['task_state'], r4['detail_code']), ('blocked', 'blocked', 'dep_missing'))
        ob_b = self.db.execute('SELECT priority,kind FROM notification_outbox WHERE id=?', (r4['outbox_id'],)).fetchone()
        self.assertEqual((ob_b['priority'], ob_b['kind']), ('P0', 'hook_blocked'))

        # 5. decision_needed opens card, transitions to decision, writes P0 outbox.
        run_d, _ = self.create_running_task('t-dec', harness='agy', now=3000)
        r5 = hooks.ingest_hook(
            self.db, 'agy', 'decision_needed',
            {
                'task_id': 't-dec', 'run_id': run_d, 'native_event_id': 'ev-dec-1',
                'summary': 'Need API choice',
                'decision': {'question': 'Use v1 or v2?', 'options': ['v1', 'v2'], 'advice': 'v2', 'due_sec': 3600},
            },
            now=3100,
        )
        self.assertEqual((r5['canonical_event'], r5['task_state']), ('decision_needed', 'decision'))
        card = self.db.execute('SELECT question,status,advice FROM card WHERE id=?', (r5['card_id'],)).fetchone()
        self.assertEqual((card['question'], card['status'], card['advice']), ('Use v1 or v2?', 'open', 'v2'))

        # 6. quota_limited updates quota_snapshot transactionally (works even without task_id).
        r6 = hooks.ingest_hook(
            self.db, 'claude-code', '429',
            {'quota_signal': {'state': 'exhausted', 'pool': 'default', 'cooldown_sec': 1200, 'detail_code': 'http_429'},
             'native_event_id': 'ev-q-1'},
            now=4000,
        )
        self.assertEqual((r6['canonical_event'], r6['quota']['state'], r6['quota']['expires_at']),
                         ('quota_limited', 'exhausted', 5200))
        qrow = self.db.execute("SELECT state,source,expires_at FROM quota_snapshot WHERE harness='claude-code' AND pool='default'").fetchone()
        self.assertEqual((qrow['state'], qrow['source'], qrow['expires_at']), ('exhausted', 'hook:claude-code', 5200))

    def test_duplicate_event_idempotency_and_stale_run_id_fencing(self):
        run_id, _ = self.create_running_task('t-fence', harness='codex', now=1000)
        # First delivery applies.
        first = hooks.ingest_hook(
            self.db, 'codex', 'progress',
            {'task_id': 't-fence', 'run_id': run_id, 'summary': 'Step 1', 'native_event_id': 'dup-id-1'},
            now=1100,
        )
        self.assertFalse(first['deduplicated'])
        rev_after_first = self.db.execute("SELECT rev FROM task WHERE id='t-fence'").fetchone()[0]
        ev_count = self.db.execute('SELECT count(*) FROM event').fetchone()[0]

        # Duplicate delivery is idempotent no-op (same dedupe key).
        second = hooks.ingest_hook(
            self.db, 'codex', 'progress',
            {'task_id': 't-fence', 'run_id': run_id, 'summary': 'Step 1', 'native_event_id': 'dup-id-1'},
            now=1110,
        )
        self.assertTrue(second['deduplicated'])
        self.assertEqual(self.db.execute("SELECT rev FROM task WHERE id='t-fence'").fetchone()[0], rev_after_first)
        self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0], ev_count)

        # Also idempotent without native_event_id within the same 60s bucket (including outbox-enqueuing events).
        a = hooks.ingest_hook(self.db, 'codex', 'progress', {'task_id': 't-fence', 'run_id': run_id, 'summary': 'Step 2'}, now=1205)
        b = hooks.ingest_hook(self.db, 'codex', 'progress', {'task_id': 't-fence', 'run_id': run_id, 'summary': 'Step 2'}, now=1230)
        self.assertFalse(a['deduplicated'])
        self.assertTrue(b['deduplicated'])
        qa = hooks.ingest_hook(self.db, 'codex', 'quota_limited', {'state': 'low', 'cooldown_sec': 300}, now=1205)
        qb = hooks.ingest_hook(self.db, 'codex', 'quota_limited', {'state': 'low', 'cooldown_sec': 300}, now=1230)
        self.assertFalse(qa['deduplicated'])
        self.assertTrue(qb['deduplicated'])

        # Stale run_id fencing: old run event is isolated without mutating active task/metrics/outbox.
        snap_before = dict(self.db.execute("SELECT state,rev,run_id,next_action FROM task WHERE id='t-fence'").fetchone())
        ob_before = self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0]
        stale = hooks.ingest_hook(
            self.db, 'codex', 'blocked',
            {'task_id': 't-fence', 'run_id': 't-fence-r0', 'summary': 'Old run died', 'native_event_id': 'stale-1'},
            now=1300,
        )
        self.assertTrue(stale['ignored_stale_run'])
        self.assertEqual(stale['status'], 'ignored_stale_run')
        self.assertEqual(dict(self.db.execute("SELECT state,rev,run_id,next_action FROM task WHERE id='t-fence'").fetchone()), snap_before)
        self.assertEqual(self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0], ob_before)
        hd = self.db.execute("SELECT status,detail_code FROM hook_delivery WHERE harness='codex' AND dedupe_key='ev:blocked:stale-1'").fetchone()
        self.assertEqual((hd['status'], hd['detail_code']), ('ignored_stale_run', 'stale_run_id'))

    def test_cross_run_stale_external_session_cannot_hijack_active_run2(self):
        # Run 1 starts on claude-code with external_session_id='sess-run1'.
        ops.intake(self.db, dict(task_id='t-xrun', project='gitp', title='Cross-run fencing', new_project=True), now=1000)
        c1 = ops.claim_task(
            self.db,
            dict(task_id='t-xrun', expect_rev=1, actor=dict(harness='claude-code', session_id='sess-run1')),
            now=1010,
        )
        run1 = c1['task']['run_id']
        # Move task to review so Run 1 ends cleanly (harness_session marked completed), then claim Run 2 WITHOUT session_id yet.
        ops.complete(
            self.db,
            dict(task_id='t-xrun', expect_rev=c1['task']['rev'], run_id=run1, outcome='review',
                 evidence=dict(commit_sha=self.head_sha)),
            now=1050,
        )
        c2 = ops.claim_task(
            self.db,
            dict(task_id='t-xrun', expect_rev=self.db.execute("SELECT rev FROM task WHERE id='t-xrun'").fetchone()[0],
                 actor=dict(harness='claude-code')),
            now=1100,
        )
        run2 = c2['task']['run_id']
        self.assertNotEqual(run1, run2)

        # Snapshot active Run 2 state, active session (external_session_id=NULL), metrics, and outbox.
        task_before = dict(self.db.execute("SELECT state,rev,run_id,next_action FROM task WHERE id='t-xrun'").fetchone())
        sess2_before = dict(self.db.execute(
            "SELECT session_key,run_id,external_session_id,state,last_seen_at FROM harness_session WHERE task_id='t-xrun' AND state='active'"
        ).fetchone())
        self.assertIsNone(sess2_before['external_session_id'])
        ob_before = self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0]
        cards_before = self.db.execute('SELECT count(*) FROM card').fetchone()[0]

        # Delayed Run 1 hooks carrying ONLY Run 1 external_session_id (no task_id, no run_id) must be fenced as stale.
        for raw_ev, extra in (
            ('progress', {'summary': 'late r1 progress', 'native_event_id': 'late-r1-1'}),
            ('completed', {'evidence': {'commit_sha': self.head_sha}, 'native_event_id': 'late-r1-2'}),
            ('blocked', {'blocker_code': 'late_err', 'summary': 'late r1 fail', 'native_event_id': 'late-r1-3'}),
            ('decision_needed', {'summary': 'late r1 ask', 'native_event_id': 'late-r1-4'}),
        ):
            res = hooks.ingest_hook(
                self.db, 'claude-code', raw_ev,
                dict(session_id='sess-run1', **extra),
                now=1120,
            )
            self.assertTrue(res['ignored_stale_run'], (raw_ev, res))
            self.assertEqual((res['status'], res['run_id'], res['active_run_id']), ('ignored_stale_run', run1, run2))

        # Delayed Run 1 hook carrying explicit task_id + Run 1 session_id (no run_id) must ALSO be fenced.
        res_with_tid = hooks.ingest_hook(
            self.db, 'claude-code', 'blocked',
            {'task_id': 't-xrun', 'session_id': 'sess-run1', 'summary': 'late with tid', 'native_event_id': 'late-r1-5'},
            now=1125,
        )
        self.assertTrue(res_with_tid['ignored_stale_run'])

        # Run 2 task, active session (still unbound NULL, NOT hijacked by sess-run1), outbox, and cards untouched.
        self.assertEqual(dict(self.db.execute("SELECT state,rev,run_id,next_action FROM task WHERE id='t-xrun'").fetchone()), task_before)
        self.assertEqual(dict(self.db.execute(
            "SELECT session_key,run_id,external_session_id,state,last_seen_at FROM harness_session WHERE task_id='t-xrun' AND state='active'"
        ).fetchone()), sess2_before)
        self.assertEqual(self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0], ob_before)
        self.assertEqual(self.db.execute('SELECT count(*) FROM card').fetchone()[0], cards_before)

        # Now Run 2 binds its own session via SessionStart and receives progress by session_id alone cleanly.
        s2_start = hooks.ingest_hook(
            self.db, 'claude-code', 'SessionStart',
            {'task_id': 't-xrun', 'run_id': run2, 'session_id': 'sess-run2', 'native_event_id': 'r2-start'},
            now=1130,
        )
        self.assertEqual((s2_start['status'], s2_start['ignored_stale_run']), ('applied', False))
        s2_prog = hooks.ingest_hook(
            self.db, 'claude-code', 'progress',
            {'session_id': 'sess-run2', 'summary': 'Run 2 making progress', 'native_event_id': 'r2-prog'},
            now=1160,
        )
        self.assertEqual((s2_prog['status'], s2_prog['task_id'], s2_prog['run_id']), ('applied', 't-xrun', run2))

        # Foreign session cannot hijack Run 2's already-bound external_session_id either.
        hijack = hooks.ingest_hook(
            self.db, 'claude-code', 'progress',
            {'task_id': 't-xrun', 'run_id': run2, 'session_id': 'sess-rogue', 'summary': 'hijack', 'native_event_id': 'r2-hijack'},
            now=1170,
        )
        self.assertTrue(hijack['ignored_stale_run'])
        self.assertEqual(hijack['detail_code'], 'session_mismatch')
        self.assertEqual(
            self.db.execute("SELECT external_session_id FROM harness_session WHERE session_key=?", (sess2_before['session_key'],)).fetchone()[0],
            'sess-run2',
        )

        # Task with task.run_id IS NULL still fences events carrying an old run_id or ended session.
        ops.intake(self.db, dict(task_id='t-nullrun', project='gitp', title='Null run test'), now=1200)
        self.db.execute("UPDATE task SET run_id=NULL WHERE id='t-nullrun'")
        self.db.commit()
        null_res = hooks.ingest_hook(
            self.db, 'claude-code', 'blocked',
            {'task_id': 't-nullrun', 'run_id': 't-nullrun-r1', 'summary': 'old run on null task', 'native_event_id': 'null-r1'},
            now=1210,
        )
        self.assertTrue(null_res['ignored_stale_run'])
        self.assertEqual((null_res['status'], null_res['active_run_id']), ('ignored_stale_run', None))
        self.assertEqual(self.db.execute("SELECT state FROM task WHERE id='t-nullrun'").fetchone()[0], 'ready')

    def test_turn_id_dedupe_distinguishes_lifecycle_events(self):
        # Same turn_id across turn.progress -> turn.completed must NOT collide, while true duplicates still dedupe.
        run1, _ = self.create_running_task('t-turn-ok', harness='codex', now=1000)
        p1 = hooks.ingest_hook(
            self.db, 'codex', 'turn.progress',
            {'task_id': 't-turn-ok', 'run_id': run1, 'turn_id': 'turn-42', 'summary': 'Working on turn 42'},
            now=1100,
        )
        self.assertEqual((p1['deduplicated'], p1['canonical_event'], p1['dedupe_key']), (False, 'progress', 'ev:progress:turn-42'))
        p1_dup = hooks.ingest_hook(
            self.db, 'codex', 'turn.progress',
            {'task_id': 't-turn-ok', 'run_id': run1, 'turn_id': 'turn-42', 'summary': 'Working on turn 42'},
            now=1105,
        )
        self.assertTrue(p1_dup['deduplicated'])

        c1 = hooks.ingest_hook(
            self.db, 'codex', 'turn.completed',
            {'task_id': 't-turn-ok', 'run_id': run1, 'turn_id': 'turn-42', 'evidence': {'commit_sha': self.head_sha}},
            now=1150,
        )
        self.assertEqual((c1['deduplicated'], c1['canonical_event'], c1['dedupe_key'], c1['task_state']),
                         (False, 'completed', 'ev:completed:turn-42', 'review'))
        c1_dup = hooks.ingest_hook(
            self.db, 'codex', 'turn.completed',
            {'task_id': 't-turn-ok', 'run_id': run1, 'turn_id': 'turn-42', 'evidence': {'commit_sha': self.head_sha}},
            now=1155,
        )
        self.assertTrue(c1_dup['deduplicated'])

        # Same turn-id across turn.progress -> turn.failed must also apply both lifecycle events cleanly.
        run2, _ = self.create_running_task('t-turn-fail', harness='codex', now=2000)
        p2 = hooks.ingest_hook(
            self.db, 'codex', 'turn.progress',
            {'task_id': 't-turn-fail', 'run_id': run2, 'turn-id': 'turn-43', 'summary': 'Starting turn 43'},
            now=2100,
        )
        self.assertEqual((p2['deduplicated'], p2['canonical_event']), (False, 'progress'))
        f2 = hooks.ingest_hook(
            self.db, 'codex', 'turn.failed',
            {'task_id': 't-turn-fail', 'run_id': run2, 'turn-id': 'turn-43', 'blocker_code': 'compile_err', 'summary': 'Failed'},
            now=2150,
        )
        self.assertEqual((f2['deduplicated'], f2['canonical_event'], f2['dedupe_key'], f2['task_state']),
                         (False, 'blocked', 'ev:blocked:turn-43', 'blocked'))

    def test_completed_artifact_nofollow_rejects_symlink(self):
        run_id, _ = self.create_running_task('t-art', harness='claude-code', now=1000)
        outside = self.root / 'outside.txt'
        outside.write_text('outside content\n', encoding='utf-8')
        os.symlink(outside, self.repo / 'evil-link.md')
        with self.assertRaises(hooks.HookError) as ctx:
            hooks.ingest_hook(
                self.db, 'claude-code', 'completed',
                {'task_id': 't-art', 'run_id': run_id, 'evidence': {'artifact_path': 'evil-link.md'}},
                now=1100,
            )
        self.assertEqual(ctx.exception.code, 'artifact_unsafe')
        self.assertEqual(self.db.execute("SELECT state FROM task WHERE id='t-art'").fetchone()[0], 'running')

        # Regular artifact file succeeds and promotes to review.
        (self.repo / 'report.md').write_text('# Verified report\n', encoding='utf-8')
        ok = hooks.ingest_hook(
            self.db, 'claude-code', 'completed',
            {'task_id': 't-art', 'run_id': run_id, 'native_event_id': 'art-ok-1',
             'evidence': {'artifact_path': 'report.md', 'not_run': [{'check': 'ui', 'reason': 'cli only'}]}},
            now=1120,
        )
        self.assertEqual((ok['detail_code'], ok['task_state']), ('promoted_review', 'review'))


class TransportsAndOutboxTests(HookBaseEnv):
    def test_cli_hook_file_symlink_oversized_invalid_json_and_zero_secret_leak(self):
        run_id, _ = self.create_running_task('t-cli', harness='claude-code', now=1000)
        # Normal CLI stdin roundtrip.
        ok = self.track(
            'hook', 'claude-code', 'progress', '--task', 't-cli', '--run', run_id,
            stdin_text=json.dumps({'summary': 'CLI progress ok', 'native_event_id': 'cli-1'}),
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        body = json.loads(ok.stdout)
        self.assertEqual((body['ok'], body['canonical_event'], body['status']), (True, 'progress', 'applied'))

        # Symlink --file rejected via O_NOFOLLOW.
        real_f = self.root / 'payload.json'
        real_f.write_text('{"summary":"hi"}', encoding='utf-8')
        link_f = self.root / 'link.json'
        os.symlink(real_f, link_f)
        bad_link = self.track('hook', 'claude-code', 'progress', '--task', 't-cli', '--file', str(link_f))
        self.assertEqual(bad_link.returncode, 4)
        self.assertEqual(json.loads(bad_link.stderr)['code'], 'symlink_rejected')

        # Oversized stdin (> 64 KiB) rejected.
        big = '{"summary":"' + ('a' * (65 * 1024)) + '"}'
        bad_big = self.track('hook', 'claude-code', 'progress', '--task', 't-cli', stdin_text=big)
        self.assertEqual(bad_big.returncode, 4)
        self.assertEqual(json.loads(bad_big.stderr)['code'], 'input_too_large')

        # Invalid JSON & duplicate JSON keys rejected.
        bad_json = self.track('hook', 'claude-code', 'progress', '--task', 't-cli', stdin_text='{bad')
        self.assertEqual(bad_json.returncode, 4)
        self.assertEqual(json.loads(bad_json.stderr)['code'], 'invalid_json')
        dup_json = self.track('hook', 'claude-code', 'progress', '--task', 't-cli',
                              stdin_text='{"summary":"a","summary":"b"}')
        self.assertEqual(dup_json.returncode, 4)
        self.assertEqual(json.loads(dup_json.stderr)['code'], 'invalid_json')

        # Zero secret leakage (normal & 9000-space-padded secrets) across DB, stdout, stderr, and logs!
        before_counts = {
            t: self.db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0]
            for t in ('event', 'hook_delivery', 'notification_outbox', 'card')
        }
        for sec in _synthetic_secrets():
            padded = (' ' * 9000) + sec
            for payload in (
                {'summary': sec},
                {'summary': padded},
                {'metadata': {'nested': padded}},
                {'not_run': [{'check': 'lint', 'reason': padded}]},
                {'findings': {'high': [padded]}},
            ):
                r = self.track('hook', 'claude-code', 'progress', '--task', 't-cli', '--run', run_id,
                               stdin_text=json.dumps(payload))
                self.assertEqual(r.returncode, 4, (sec, r.stdout, r.stderr))
                self.assertEqual(r.stdout, '')
                self.assertEqual(json.loads(r.stderr)['code'], 'sensitive_input')
                self.assertNotIn(sec, r.stderr)
        after_counts = {
            t: self.db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0]
            for t in ('event', 'hook_delivery', 'notification_outbox', 'card')
        }
        self.assertEqual(after_counts, before_counts)
        db_text = _dump_all_text(self.db)
        log_path = self.state / 'logs' / 'cli-errors.log'
        log_text = log_path.read_text(encoding='utf-8') if log_path.exists() else ''
        for sec in _synthetic_secrets():
            self.assertNotIn(sec, db_text)
            self.assertNotIn(sec, log_text)

    def test_file_inbox_transport_nofollow_size_limit_and_cli_drain(self):
        run_id, _ = self.create_running_task('t-inb', harness='codex', now=1000)
        inbox = self.state / 'inbox'
        tpt = transports.FileInboxTransport()
        tpt.enqueue_file(inbox, 'codex', 'evt-01', {
            'raw_event': 'progress',
            'payload': {'summary': 'From inbox', 'native_event_id': 'inb-1'},
            'task_id': 't-inb',
            'run_id': run_id,
        })
        # Plant a symlink file and an oversized file inside codex inbox.
        outside = self.root / 'ext.json'
        outside.write_text('{"raw_event":"progress","summary":"evil"}', encoding='utf-8')
        os.symlink(outside, inbox / 'codex' / 'evt-02-symlink.json')
        big = inbox / 'codex' / 'evt-03-big.json'
        big.write_bytes(b'{"raw_event":"progress","summary":"' + (b'x' * (260 * 1024)) + b'"}')

        r = self.track('hook', '--drain-inbox', '--inbox-dir', str(inbox))
        self.assertEqual(r.returncode, 0, r.stderr)
        res = json.loads(r.stdout)
        self.assertEqual((res['applied'], res['rejected']), (1, 2))
        by_file = {item['file']: item for item in res['results']}
        self.assertTrue(by_file['evt-01.json']['ok'])
        self.assertEqual(by_file['evt-02-symlink.json']['code'], 'symlink_rejected')
        self.assertEqual(by_file['evt-03-big.json']['code'], 'input_too_large')
        self.assertTrue((inbox / '.processed' / 'codex' / 'evt-01.json').is_file())

    def test_file_inbox_enqueue_and_drain_reject_secrets_and_never_archive_wrapper_secrets(self):
        run_id, _ = self.create_running_task('t-inb-sec', harness='codex', now=1000)
        inbox = self.state / 'inbox-sec'
        tpt = transports.FileInboxTransport()
        sec = 'sk-' + 'inboxsecretvalue12345'
        padded_sec = (' ' * 9000) + sec

        # 1. enqueue_file rejects secrets (plain, padded, key, event_id) with ZERO files written to disk.
        for ev_id, bad_payload in (
            ('evt-val', {'raw_event': 'progress', 'payload': {'summary': sec}}),
            ('evt-pad', {'raw_event': 'progress', 'payload': {'summary': padded_sec}}),
            ('evt-wrap', {'raw_event': 'progress', 'payload': {'summary': 'safe'}, 'wrapper_note': padded_sec}),
            ('evt-key', {'raw_event': 'progress', sec: 'benign'}),
            (sec, {'raw_event': 'progress', 'payload': {'summary': 'safe'}}),
        ):
            with self.assertRaises(spi.SpiError) as ctx:
                tpt.enqueue_file(inbox, 'codex', ev_id, bad_payload)
            self.assertEqual(ctx.exception.code, 'sensitive_input')
        self.assertFalse(inbox.exists())

        # 2. Externally dropped inbox files with secrets in outer wrapper value OR wrapper key
        #    are rejected by drain_inbox, write ZERO DB rows, are NEVER moved to .processed/, and leak ZERO secrets.
        codex_dir = inbox / 'codex'
        codex_dir.mkdir(parents=True, mode=0o700)
        wrap_val_file = codex_dir / 'evt-wrap-val.json'
        wrap_val_file.write_text(json.dumps({
            'raw_event': 'progress',
            'task_id': 't-inb-sec',
            'run_id': run_id,
            'payload': {'summary': 'benign inner payload', 'native_event_id': 'wrap-val-1'},
            'extra_wrapper': padded_sec,
        }), encoding='utf-8')
        wrap_key_file = codex_dir / 'evt-wrap-key.json'
        wrap_key_file.write_text(json.dumps({
            'raw_event': 'progress',
            'task_id': 't-inb-sec',
            'run_id': run_id,
            'payload': {'summary': 'benign inner payload', 'native_event_id': 'wrap-key-1'},
            sec: 'outer key secret',
        }), encoding='utf-8')

        before_events = self.db.execute('SELECT count(*) FROM event').fetchone()[0]
        before_deliv = self.db.execute('SELECT count(*) FROM hook_delivery').fetchone()[0]
        r = self.track('hook', '--drain-inbox', '--inbox-dir', str(inbox))
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual((out['applied'], out['rejected']), (0, 2))
        by_f = {x['file']: x for x in out['results']}
        self.assertEqual(by_f['evt-wrap-val.json']['code'], 'sensitive_input')
        self.assertEqual(by_f['evt-wrap-key.json']['code'], 'sensitive_input')
        self.assertNotIn(sec, r.stdout)
        self.assertNotIn(sec, r.stderr)
        # Neither file was moved to .processed/ and ZERO rows were written to DB.
        self.assertFalse((inbox / '.processed' / 'codex' / 'evt-wrap-val.json').exists())
        self.assertFalse((inbox / '.processed' / 'codex' / 'evt-wrap-key.json').exists())
        self.assertEqual(self.db.execute('SELECT count(*) FROM event').fetchone()[0], before_events)
        self.assertEqual(self.db.execute('SELECT count(*) FROM hook_delivery').fetchone()[0], before_deliv)
        self.assertNotIn(sec, _dump_all_text(self.db))

        # 3. CLI error output when harnesses config has a secret parent key + credential key never echoes secret.
        bad_cfg = self.root / 'bad-harnesses.json'
        bad_cfg.write_text(json.dumps({'schema': 'tracking-task.harnesses/1', 'role_policies': {sec: {'token': 'x'}}}),
                           encoding='utf-8')
        bad_cfg.chmod(0o600)
        rc = self.track('hook', 'codex', 'progress', '--task', 't-inb-sec', '--harnesses', str(bad_cfg), stdin_text='{}')
        self.assertEqual(rc.returncode, 4)
        self.assertEqual(json.loads(rc.stderr)['code'], 'credential_in_config')
        self.assertNotIn(sec, rc.stderr)

    def test_unix_socket_transport_0600_roundtrip_and_rejections(self):
        run_id, _ = self.create_running_task('t-sock', harness='agy', now=1000)
        # Short /tmp path for macOS AF_UNIX 104-byte limit.
        sock_dir = tempfile.TemporaryDirectory(prefix='tt-sk-', dir='/tmp')
        self.addCleanup(sock_dir.cleanup)
        sock_path = Path(sock_dir.name) / 'tt.sock'
        srv = transports.UnixSocketHookServer(
            sock_path,
            lambda: core['connect'](self.db_path),
            now_fn=lambda: 1500,
        ).start()
        self.addCleanup(srv.stop)

        self.assertEqual(stat.S_IMODE(sock_path.lstat().st_mode), 0o600)
        resp = transports.send_unix_socket(sock_path, {
            'harness': 'agy', 'raw_event': 'progress',
            'task_id': 't-sock', 'run_id': run_id,
            'payload': {'summary': 'Via unix socket', 'native_event_id': 'sock-1'},
        })
        self.assertTrue(resp['ok'])
        self.assertEqual((resp['canonical_event'], resp['status']), ('progress', 'applied'))

        # Secret over unix socket rejected cleanly without leaking secret.
        sec = 'sk-' + 'unixsocketsecret1234'
        bad = transports.send_unix_socket(sock_path, {
            'harness': 'agy', 'raw_event': 'progress',
            'task_id': 't-sock', 'run_id': run_id,
            'payload': {'summary': (' ' * 9000) + sec},
        })
        self.assertFalse(bad['ok'])
        self.assertEqual(bad['code'], 'sensitive_input')
        self.assertNotIn(sec, json.dumps(bad))

    def test_notification_outbox_priority_idempotency_backoff_dead_letter_and_cli(self):
        # Enqueue P2, P0, P1 out of order; verify idempotency and P0 -> P1 -> P2 dispatch order.
        id2, ins2 = notifiers.enqueue_notification(self.db, idempotency_key='k-p2', kind='info', payload={'n': 2}, priority='P2', now=1000)
        id0, ins0 = notifiers.enqueue_notification(self.db, idempotency_key='k-p0', kind='alert', payload={'n': 0}, priority='P0', now=1000)
        id1, ins1 = notifiers.enqueue_notification(self.db, idempotency_key='k-p1', kind='warn', payload={'n': 1}, priority='P1', now=1000)
        id0_dup, ins0_dup = notifiers.enqueue_notification(self.db, idempotency_key='k-p0', kind='alert', payload={'n': 0}, priority='P0', now=1001)
        self.assertEqual((ins2, ins0, ins1, ins0_dup), (True, True, True, False))
        self.assertEqual(id0_dup, id0)

        mem = notifiers.MemoryNotifier()
        d = notifiers.dispatch_due(self.db, sinks=[mem], now=1000)
        self.assertEqual((d['sent'], d['retried'], d['dead_letter']), (3, 0, 0))
        self.assertEqual([x['priority'] for x in mem.delivered], ['P0', 'P1', 'P2'])

        # Exponential backoff & dead-letter after max_attempts=3, scrubbing any secret in error message!
        leaked_err = 'upstream failed with Bearer ' + 'AbCdEf1234567890'
        fail_sink = notifiers.MemoryNotifier(callback=lambda _item: (_ for _ in ()).throw(RuntimeError(leaked_err)))
        fid, _ = notifiers.enqueue_notification(self.db, idempotency_key='k-fail', kind='alert', payload={'n': 9}, priority='P0', now=2000)

        r1 = notifiers.dispatch_due(self.db, sinks=[fail_sink], now=2000, max_attempts=3, base_backoff=30)
        self.assertEqual((r1['retried'], r1['results'][0]['next_attempt_at']), (1, 2030))
        # Too early at 2029 -> 0 due.
        self.assertEqual(notifiers.dispatch_due(self.db, sinks=[fail_sink], now=2029, max_attempts=3, base_backoff=30)['due'], 0)
        # Attempt 2 at 2030 -> backoff 60s -> next 2090.
        r2 = notifiers.dispatch_due(self.db, sinks=[fail_sink], now=2030, max_attempts=3, base_backoff=30)
        self.assertEqual((r2['retried'], r2['results'][0]['next_attempt_at']), (1, 2090))
        # Attempt 3 at 2090 -> dead_letter!
        r3 = notifiers.dispatch_due(self.db, sinks=[fail_sink], now=2090, max_attempts=3, base_backoff=30)
        self.assertEqual((r3['dead_letter'], r3['results'][0]['state']), (1, 'dead_letter'))
        err_stored = self.db.execute('SELECT last_error FROM notification_outbox WHERE id=?', (fid,)).fetchone()[0]
        self.assertNotIn('AbCdEf1234567890', err_stored)

        # CLI `track outbox list`, `retry`, `dispatch --drop-dir`, `ack`.
        ls = json.loads(self.track('outbox', 'list', '--state', 'dead_letter').stdout)
        self.assertEqual([x['id'] for x in ls['items']], [fid])
        ret = self.track('outbox', 'retry', fid)
        self.assertEqual(ret.returncode, 0, ret.stderr)
        drop_dir = self.state / 'outbox-drop'
        disp = self.track('outbox', 'dispatch', '--drop-dir', str(drop_dir))
        self.assertEqual(disp.returncode, 0, disp.stderr)
        self.assertEqual(json.loads(disp.stdout)['sent'], 1)
        dropped = drop_dir / f'P0-{fid}.json'
        self.assertTrue(dropped.is_file())
        self.assertEqual(stat.S_IMODE(dropped.lstat().st_mode), 0o600)
        ack = self.track('outbox', 'ack', fid)
        self.assertEqual(ack.returncode, 0, ack.stderr)
        self.assertEqual(json.loads(ack.stdout)['notification']['state'], 'acked')


if __name__ == '__main__':
    unittest.main()
