"""Cross-direction integration tests (Direction 1: 006_req_groups + Direction 2: 005_ai_native_harness & MCP)."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import ttenv
from ttenv import BIN, SRC, load

if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from tt import group_bridge, groups, metrics, migrate
from tt.harnesses import spi as harness_spi
from tt.ui import events, groups_api, server as ui_server

SCHEMA = (SRC / 'tt' / 'schema.sql').read_text(encoding='utf-8')


def _task_table_hash(db_path):
    con = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    try:
        schema_sql = con.execute("SELECT sql FROM sqlite_schema WHERE type='table' AND name='task'").fetchone()[0]
        h = hashlib.sha256()
        rows = con.execute('SELECT * FROM task ORDER BY id').fetchall()
        for r in rows:
            h.update(json.dumps(list(r), ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
        return len(rows), h.hexdigest(), hashlib.sha256(schema_sql.encode('utf-8')).hexdigest()
    finally:
        con.close()


class CrossDirectionBase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix='tt-v2-e2e-')
        self.root = Path(self._tmp.name)
        self.db_path = self.root / 'tasks.sqlite3'
        con = sqlite3.connect(str(self.db_path))
        try:
            con.executescript(SCHEMA)
            con.commit()
        finally:
            con.close()
        os.chmod(self.db_path, 0o600)
        self.env = dict(os.environ)
        self.env['GG_TRACKING_STATE_ROOT'] = str(self.root)
        self.env['TT_STATE_ROOT'] = str(self.root)

    def tearDown(self):
        self._tmp.cleanup()

    def track(self, *args, check=True):
        proc = subprocess.run(
            [str(BIN / 'track'), '--db', str(self.db_path), *args],
            capture_output=True, text=True, env=self.env, timeout=30,
        )
        if check and proc.returncode != 0:
            self.fail(f'track {args} failed rc={proc.returncode}\nstdout={proc.stdout}\nstderr={proc.stderr}')
        return proc

    def track_json(self, *args):
        return json.loads(self.track(*args).stdout)


class CrossDirectionMigrationTests(CrossDirectionBase):
    def _seed_legacy_task(self):
        now = int(time.time())
        con = sqlite3.connect(str(self.db_path))
        try:
            con.execute(
                "INSERT INTO task(id,project,title,state,driver,wait_for,next_action,baseline,resumed_at,"
                "last_action,last_at,check_at,rev) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                ('legacy-t1', 'alpha', 'Legacy task', 'ready', 'codex', None, 'keep working',
                 now - 600, now - 600, 'seed', now - 300, now + 600, 1),
            )
            con.commit()
        finally:
            con.close()

    def _assert_all_tables_and_integrity(self, pre_count, pre_hash):
        con = sqlite3.connect(f'file:{self.db_path}?mode=ro', uri=True)
        try:
            self.assertEqual(con.execute('PRAGMA quick_check').fetchall(), [('ok',)])
            self.assertEqual(con.execute('PRAGMA foreign_key_check').fetchall(), [])
            tables = {r[0] for r in con.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
            expected = {
                'req_group', 'req_group_task', 'task_metrics',
                'harness_task_metrics', 'harness_session', 'handoff_packet',
                'hook_delivery', 'notification_outbox',
            }
            self.assertTrue(expected <= tables, f'missing tables: {expected - tables}')
            migs = {r[0] for r in con.execute('SELECT name FROM schema_migration')}
            self.assertTrue({'001_ui_controls', '002_model_routing', '005_ai_native_harness', '006_req_groups'} <= migs)
            self.assertTrue(groups.supported(con))
            self.assertTrue(migrate.ai_native_supported(con))
        finally:
            con.close()
        bdir = self.root / 'backup'
        self.assertTrue(bdir.is_dir())
        self.assertEqual(stat.S_IMODE(bdir.stat().st_mode), 0o700)
        bfiles = list(bdir.iterdir())
        self.assertGreaterEqual(len(bfiles), 1)
        for bf in bfiles:
            self.assertEqual(stat.S_IMODE(bf.stat().st_mode), 0o600)
        post_count, post_hash, _ = _task_table_hash(self.db_path)
        self.assertEqual(post_count, pre_count)
        self.assertEqual(post_hash, pre_hash)

    def test_order_006_then_005_idempotent(self):
        self.track_json('migrate')
        self._seed_legacy_task()
        pre_count, pre_hash, pre_schema = _task_table_hash(self.db_path)

        r1 = self.track_json('migrate', '--req-groups')
        self.assertEqual((r1['name'], r1['status']), ('006_req_groups', 'applied'))
        r2 = self.track_json('migrate', '--ai-native')
        self.assertEqual((r2['name'], r2['status']), ('005_ai_native_harness', 'applied'))
        self.assertEqual(self.track_json('migrate', '--req-groups')['status'], 'already_applied')
        self.assertEqual(self.track_json('migrate', '--ai-native')['status'], 'already_applied')

        self._assert_all_tables_and_integrity(pre_count, pre_hash)
        _, _, post_schema = _task_table_hash(self.db_path)
        self.assertEqual(post_schema, pre_schema)

    def test_order_005_then_006_idempotent(self):
        self.track_json('migrate')
        self._seed_legacy_task()
        pre_count, pre_hash, pre_schema = _task_table_hash(self.db_path)

        r1 = self.track_json('migrate', '--ai-native')
        self.assertEqual((r1['name'], r1['status']), ('005_ai_native_harness', 'applied'))
        r2 = self.track_json('migrate', '--req-groups')
        self.assertEqual((r2['name'], r2['status']), ('006_req_groups', 'applied'))
        self.assertEqual(self.track_json('migrate', '--ai-native')['status'], 'already_applied')
        self.assertEqual(self.track_json('migrate', '--req-groups')['status'], 'already_applied')

        self._assert_all_tables_and_integrity(pre_count, pre_hash)
        _, _, post_schema = _task_table_hash(self.db_path)
        self.assertEqual(post_schema, pre_schema)

    def test_combined_flags_ai_native_and_req_groups_idempotent(self):
        self.track_json('migrate')
        self._seed_legacy_task()
        pre_count, pre_hash, pre_schema = _task_table_hash(self.db_path)

        r1 = self.track_json('migrate', '--ai-native', '--req-groups')
        self.assertEqual((r1['name'], r1['status']), ('006_req_groups', 'applied'))
        r2 = self.track_json('migrate', '--ai-native', '--req-groups')
        self.assertEqual((r2['name'], r2['status']), ('006_req_groups', 'already_applied'))

        self._assert_all_tables_and_integrity(pre_count, pre_hash)
        _, _, post_schema = _task_table_hash(self.db_path)
        self.assertEqual(post_schema, pre_schema)


class CrossDirectionFlowTests(CrossDirectionBase):
    def _mcp_exchange(self, messages, extra_top_args=()):
        inp = '\n'.join(json.dumps(m, separators=(',', ':')) for m in messages) + '\n'
        proc = subprocess.run(
            [str(BIN / 'track'), '--db', str(self.db_path), *extra_top_args, 'mcp'],
            input=inp, capture_output=True, text=True, env=self.env, timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]

    def test_full_e2e_group_intake_claim_handoff_mcp_and_groups_api(self):
        self.track_json('migrate', '--req-groups')
        self.track_json('migrate', '--ai-native')

        refined = 'Build unified cross-direction task tracking with zero ALTER TABLE task.'
        quote = 'Owner quote: keep group specs portable across every harness handoff.'
        criteria = 'PR1 implements core engine; PR2 adds end-to-end verification.'
        rationale_1 = 'Core engine implementation slice for alpha.'
        rationale_2 = 'Integration verification slice depending on PR1.'
        expected_sha = hashlib.sha256(refined.encode('utf-8')).hexdigest()

        # 1. track group create
        grp = self.track_json(
            'group', 'create',
            '--id', 'grp-v2', '--project', 'alpha', '--title', 'Cross-direction v2 rollout',
            '--refined-spec', refined, '--original-quote', quote, '--split-criteria', criteria,
            '--priority', '1',
        )
        self.assertEqual(grp['id'], 'grp-v2')

        # 2. track intake --group (2 tasks in group)
        in1 = self.track_json(
            'intake', '--task', 'alpha-pr1', '--project', 'alpha', '--title', 'Implement core bridge',
            '--segment', 'dev', '--next-action', 'start impl', '--new-project',
            '--group', 'grp-v2', '--split-rationale', rationale_1, '--pr-order', '1', '--group-role', 'impl',
        )
        self.assertTrue(in1['ok'])
        in2 = self.track_json(
            'intake', '--task', 'alpha-pr2', '--project', 'alpha', '--title', 'Verify cross-direction flow',
            '--segment', 'dev', '--state', 'waiting', '--depends-on', 'alpha-pr1:MERGED',
            '--next-action', 'wait for PR1',
            '--group', 'grp-v2', '--split-rationale', rationale_2, '--pr-order', '2', '--group-role', 'test',
        )
        self.assertTrue(in2['ok'])

        # 3. track claim --task
        claimed = self.track_json(
            'claim', '--task', 'alpha-pr1', '--expect-rev', '1',
            '--harness', 'codex', '--model', 'gpt-5.4', '--effort', 'high', '--role', 'dev',
        )
        self.assertTrue(claimed['ok'])
        run_id = claimed['result']['run_id']
        rev_after_claim = claimed['task']['rev']
        self.assertEqual(claimed['result']['group']['group_id'], 'grp-v2')
        self.assertEqual(claimed['result']['group']['group_spec_sha256'], expected_sha)

        # 4. track handoff create -> verify auto-populated Direction 1 group fields
        ho = self.track_json(
            'handoff', 'create',
            '--task', 'alpha-pr1', '--expect-rev', str(rev_after_claim), '--run-id', run_id,
            '--target-role', 'review', '--transition', 'review',
            '--next-instruction', 'Review PR1 bridge changes',
            '--summary', 'PR1 ready for review',
        )
        self.assertTrue(ho['ok'])
        pkt = ho['result']['packet']
        pkt_id = pkt['packet_id']
        rg = pkt['requirement_group']
        self.assertEqual(rg['group_id'], 'grp-v2')
        self.assertEqual(rg['refined_spec'], refined)
        self.assertEqual(rg['split_rationale'], rationale_1)
        self.assertEqual(rg['group_spec_sha256'], expected_sha)
        self.assertEqual(rg['original_quote']['ref'], 'group:grp-v2#quote')
        self.assertEqual(rg['original_quote']['excerpt'], quote)
        self.assertEqual(rg['original_quote']['sha256'], hashlib.sha256(quote.encode('utf-8')).hexdigest())

        # 5. track mcp: read tt://group/grp-v2 and tt://handoff/alpha-pr1 (and verify top-level --harnesses doesn't break mcp)
        mcp_resps = self._mcp_exchange([
            {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18'}},
            {'jsonrpc': '2.0', 'id': 2, 'method': 'resources/list', 'params': {}},
            {'jsonrpc': '2.0', 'id': 3, 'method': 'resources/read', 'params': {'uri': 'tt://group/grp-v2'}},
            {'jsonrpc': '2.0', 'id': 4, 'method': 'resources/read', 'params': {'uri': 'tt://handoff/alpha-pr1'}},
            {'jsonrpc': '2.0', 'id': 5, 'method': 'resources/read', 'params': {'uri': f'tt://handoff/{pkt_id}'}},
        ], extra_top_args=('--harnesses', str(self.root / 'nonexistent-harnesses.json')))
        by_id = {r['id']: r for r in mcp_resps}
        uris = {r['uri'] for r in by_id[2]['result']['resources']}
        self.assertIn('tt://group/grp-v2', uris)
        self.assertIn(f'tt://handoff/{pkt_id}', uris)

        mcp_group = json.loads(by_id[3]['result']['contents'][0]['text'])
        self.assertEqual(mcp_group['group_id'], 'grp-v2')
        self.assertEqual(mcp_group['refined_spec'], refined)
        self.assertEqual(mcp_group['original_quote']['excerpt'], quote)
        self.assertEqual(mcp_group['group_spec_sha256'], expected_sha)
        self.assertEqual([t['id'] for t in mcp_group['tasks']], ['alpha-pr1', 'alpha-pr2'])

        mcp_ho_by_task = json.loads(by_id[4]['result']['contents'][0]['text'])
        mcp_ho_by_pkt = json.loads(by_id[5]['result']['contents'][0]['text'])
        self.assertEqual(mcp_ho_by_task['packet_id'], pkt_id)
        self.assertEqual(mcp_ho_by_pkt['packet_sha256'], pkt['packet_sha256'])
        self.assertEqual(mcp_ho_by_task['requirement_group']['group_spec_sha256'], expected_sha)
        self.assertEqual(mcp_ho_by_task['requirement_group']['split_rationale'], rationale_1)

        # 6. GET /api/groups: verify consistency, synced task_metrics, and O(1) SQL query count
        db = events.read_only(self.db_path)
        sqls = []
        db.set_trace_callback(lambda s: sqls.append(s))
        try:
            db.execute('BEGIN')
            tree = groups_api.list_tree(db, [('infer_legacy', '1')])
            db.rollback()
        finally:
            db.close()
        inner_sqls = [s for s in sqls if s.strip().upper() not in ('BEGIN', 'ROLLBACK')]
        self.assertLessEqual(len(inner_sqls), 16, f'Expected O(1) SQL count <= 16, got {len(inner_sqls)}')
        # Because task_metrics is populated live on AI-native transitions, no fallback event table scan occurs.
        self.assertFalse(any('FROM event WHERE' in s for s in inner_sqls),
                         f'Unexpected event fallback query in list_tree: {inner_sqls}')

        self.assertTrue(tree['req_groups_table'])
        self.assertTrue(tree['metrics_table'])
        self.assertEqual(len(tree['groups']), 1)
        g_api = tree['groups'][0]
        self.assertEqual(g_api['id'], 'grp-v2')
        self.assertEqual(g_api['refined_spec'], refined)
        self.assertEqual(g_api['original_quote'], quote)
        self.assertEqual(g_api['progress']['total'], 2)
        self.assertEqual(g_api['progress']['open'], 2)
        t_by_id = {t['id']: t for t in g_api['tasks']}
        self.assertEqual(t_by_id['alpha-pr1']['state'], 'review')
        self.assertEqual(t_by_id['alpha-pr1']['split_rationale'], rationale_1)
        self.assertEqual(t_by_id['alpha-pr1']['pr_order'], 1)
        self.assertEqual(t_by_id['alpha-pr1']['role'], 'impl')
        m1 = t_by_id['alpha-pr1']['metrics']
        self.assertEqual(m1['metrics_quality'], 'exact')
        self.assertEqual(m1['created_at_source'], 'exact')
        self.assertIsNotNone(m1['started_at'])
        self.assertIsNotNone(m1['active_run_sec'])
        self.assertEqual(m1['dispatch_count'], 1)
        self.assertEqual(m1['handoff_count'], 1)
        self.assertEqual(m1['review_rounds'], 1)
        self.assertEqual(m1['last_harness'], 'codex')
        self.assertEqual(t_by_id['alpha-pr2']['metrics']['metrics_quality'], 'exact')

        # Also test actual loopback HTTP GET /api/groups through ui_server.bind(0)
        srv = ui_server.bind(0)
        srv.database = self.db_path
        srv.csrf = 'test-csrf-token'
        srv.catalog_path = None
        th = threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True)
        th.start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=5)
            conn.request('GET', '/api/groups', headers={'Host': f'127.0.0.1:{srv.server_port}'})
            resp = conn.getresponse()
            body = json.loads(resp.read().decode('utf-8'))
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertEqual(body['groups'][0]['id'], 'grp-v2')
            self.assertEqual([t['id'] for t in body['groups'][0]['tasks']], ['alpha-pr1', 'alpha-pr2'])
        finally:
            ui_server.stop_live(srv)
            srv.shutdown()
            srv.server_close()

        # 7. Spec drift propagation: update Direction 1 group spec -> Direction 2 bridge detects drift
        self.track_json('group', 'update', 'grp-v2', '--expect-rev', '1', '--refined-spec', refined + ' v2')
        con = sqlite3.connect(f'file:{self.db_path}?mode=ro', uri=True)
        con.row_factory = sqlite3.Row
        try:
            drifted, grow = group_bridge.check_spec_drift(con, 'alpha-pr1')
            self.assertTrue(drifted)
            self.assertNotEqual(grow['group_spec_sha256'], expected_sha)
        finally:
            con.close()

    def test_backfill_handles_prior_ai_native_events_when_006_installed_after_005(self):
        self.track_json('migrate', '--ai-native')
        self.track_json(
            'intake', '--task', 'beta-1', '--project', 'beta', '--title', 'AI native first',
            '--segment', 'dev', '--next-action', 'start', '--new-project',
        )
        claimed = self.track_json(
            'claim', '--task', 'beta-1', '--expect-rev', '1',
            '--harness', 'claude-code', '--model', 'opus', '--effort', 'high', '--role', 'dev',
        )
        self.track_json(
            'handoff', 'create',
            '--task', 'beta-1', '--expect-rev', str(claimed['task']['rev']),
            '--run-id', claimed['result']['run_id'],
            '--target-role', 'review', '--transition', 'review',
            '--next-instruction', 'review beta-1', '--summary', 'ready',
        )
        # Install 006 after AI-native events already exist, then backfill task_metrics
        self.assertEqual(self.track_json('migrate', '--req-groups')['status'], 'applied')
        bf = self.track_json('metrics', 'backfill')
        self.assertEqual(bf['written'], 1)
        shown = self.track_json('metrics', 'show', '--task', 'beta-1')['metrics']
        self.assertEqual(shown['created_at_source'], 'exact')
        self.assertIsNotNone(shown['started_at'])
        self.assertIsNotNone(shown['active_run_sec'])
        self.assertEqual(shown['dispatch_count'], 1)
        self.assertEqual(shown['handoff_count'], 1)
        self.assertEqual(shown['review_rounds'], 1)
        self.assertEqual(shown['last_harness'], 'claude-code')
        self.assertEqual(shown['metrics_quality'], 'backfilled')

    def test_cli_mcp_harnesses_flag_precedence_and_spi_regex_compat(self):
        # Top-level --harnesses must not be clobbered by `mcp` subparser default
        cli = load('track')
        p = cli['parser']()
        a_top = p.parse_args(['--harnesses', '/tmp/h.json', 'mcp'])
        self.assertEqual(a_top.harnesses, '/tmp/h.json')
        a_sub = p.parse_args(['mcp', '--harnesses', '/tmp/h2.json'])
        self.assertEqual(a_sub.harnesses, '/tmp/h2.json')
        a_none = p.parse_args(['mcp'])
        self.assertIsNone(a_none.harnesses)

        # EXTRA_SECRET_RE compiles on Python 3.9..3.13+ and preserves prefix + case-insensitive auth matching
        fake_gh = 'ghp' + '_' + 'a1b2c3d4e5f6g7h8'
        fake_auth = 'Auth' + 'orization: Bear' + 'er sampleValue123'
        self.assertIsNotNone(harness_spi.EXTRA_SECRET_RE.search(fake_gh))
        self.assertIsNotNone(harness_spi.EXTRA_SECRET_RE.search(fake_auth))
        self.assertIsNone(harness_spi.EXTRA_SECRET_RE.search('ordinary task description'))


if __name__ == '__main__':
    unittest.main()
