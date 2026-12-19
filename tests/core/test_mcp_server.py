"""PR-2E tests: zero-dependency stdio MCP server (`track mcp`), 7 core tools, 3 resources, framing and zero stdout pollution."""
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, load  # noqa: E402

core = load('track')
migrate_mod = load('migrate')
paths = load('paths')
import tt.core_ops as ops  # noqa: E402
import tt.mcp_server as mcp  # noqa: E402

DDL_D1 = """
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


def git(repo, *args):
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_SYSTEM=os.devnull,
               GIT_AUTHOR_NAME='tester', GIT_AUTHOR_EMAIL='', GIT_COMMITTER_NAME='tester', GIT_COMMITTER_EMAIL='',
               GIT_AUTHOR_DATE='2026-01-01T00:00:00Z', GIT_COMMITTER_DATE='2026-01-01T00:00:00Z')
    return subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True,
                          env=env).stdout.strip()


def encode_cl(obj):
    raw = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return ('Content-Length: %d\r\n\r\n' % len(raw)).encode('ascii') + raw


def decode_cl_stream(data):
    """Parse a byte buffer containing strictly Content-Length framed JSON-RPC messages."""
    buf = io.BytesIO(data)
    messages = []
    while True:
        hdr = buf.readline()
        if not hdr:
            break
        if not hdr.lower().startswith(b'content-length:'):
            raise AssertionError(f'Unexpected non-header bytes on stdout: {hdr!r}')
        length = int(hdr.split(b':', 1)[1].strip())
        blank = buf.readline()
        if blank not in (b'\r\n', b'\n'):
            raise AssertionError(f'Missing blank line after Content-Length header: {blank!r}')
        body = buf.read(length)
        if len(body) != length:
            raise AssertionError(f'Truncated Content-Length body: expected {length}, got {len(body)}')
        messages.append(json.loads(body.decode('utf-8')))
    return messages


class MCPClient:
    """Real subprocess stdio client for `bin/track ... mcp`, recording every raw stdout line for zero-pollution checks."""

    def __init__(self, argv, env):
        self.proc = subprocess.Popen(
            argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
        )
        self.raw_stdout_lines = []
        self._next_id = 1
        self.stderr_bytes = b''
        self.returncode = None

    def send_raw(self, data):
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def notify(self, method, params=None):
        msg = {'jsonrpc': '2.0', 'method': method}
        if params is not None:
            msg['params'] = params
        self.send_raw((json.dumps(msg, ensure_ascii=False) + '\n').encode('utf-8'))

    def request(self, method, params=None, req_id=None):
        rid = self._next_id if req_id is None else req_id
        if req_id is None:
            self._next_id += 1
        msg = {'jsonrpc': '2.0', 'id': rid, 'method': method}
        if params is not None:
            msg['params'] = params
        self.send_raw((json.dumps(msg, ensure_ascii=False) + '\n').encode('utf-8'))
        return self.read_ndjson()

    def read_ndjson(self):
        line = self.proc.stdout.readline()
        if not line:
            raise AssertionError('Unexpected EOF from MCP server stdout')
        self.raw_stdout_lines.append(line)
        return json.loads(line.decode('utf-8'))

    def call_tool(self, name, arguments=None):
        resp = self.request('tools/call', {'name': name, 'arguments': {} if arguments is None else arguments})
        return resp

    def close(self):
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        tail = self.proc.stdout.read()
        if tail:
            self.raw_stdout_lines.extend(tail.splitlines(keepends=True))
        self.stderr_bytes = self.proc.stderr.read()
        self.proc.stdout.close()
        self.proc.stderr.close()
        self.returncode = self.proc.wait(timeout=10)
        return self.returncode

    def assert_clean_stdout(self, testcase):
        testcase.assertTrue(self.raw_stdout_lines, 'Expected at least one JSON-RPC response on stdout')
        for raw in self.raw_stdout_lines:
            testcase.assertTrue(raw.endswith(b'\n'), f'Non-terminated stdout line: {raw!r}')
            obj = json.loads(raw.decode('utf-8'))
            testcase.assertIsInstance(obj, dict)
            testcase.assertEqual(obj.get('jsonrpc'), '2.0')
            testcase.assertTrue(('result' in obj) ^ ('error' in obj), f'Invalid JSON-RPC frame: {obj}')


class MCPTestBase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.repo = self.root / 'repo'
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.repo)], check=True)
        (self.repo / 'app.py').write_text('x = 1\n')
        git(self.repo, 'add', 'app.py')
        git(self.repo, 'commit', '-q', '-m', 'base')
        self.base_sha = git(self.repo, 'rev-parse', 'HEAD')
        (self.repo / 'app.py').write_text('x = 2\n')
        git(self.repo, 'add', 'app.py')
        git(self.repo, 'commit', '-q', '-m', 'feature')
        self.head_sha = git(self.repo, 'rev-parse', 'HEAD')

        self.state = self.root / 'state'
        self.watch = self.root / 'watch'
        self.watch.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db_path = self.root / 'tasks.sqlite3'
        self.cat_path = self.root / 'cat.json'
        self.cat_path.write_text(EXAMPLES.joinpath('model-catalog.example.json').read_text(encoding='utf-8'))
        self.cat_path.chmod(0o600)

        self.profile_data = dict(
            state=str(self.state),
            repositories=dict(
                demo=dict(path=str(self.repo), target_kind='local', target_branch='main', push_policy='owner-gated'),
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
        out = dict(os.environ, TT_PROFILE=str(self.profile), TT_STATE_ROOT=str(self.state),
                   TT_MODEL_CATALOG=str(self.cat_path))
        out.pop('TT_DB', None)
        out.pop('GG_TRACKING_DB', None)
        out.pop('ORCA_TERMINAL_HANDLE', None)
        out.update(extra)
        return out

    def start_mcp(self, *, flags_before=True, extra_env=None):
        if flags_before:
            argv = [str(BIN / 'track'), '--db', str(self.db_path), '--watch', str(self.watch),
                    '--catalog', str(self.cat_path), 'mcp']
        else:
            argv = [str(BIN / 'track'), 'mcp', '--db', str(self.db_path), '--watch', str(self.watch),
                    '--catalog', str(self.cat_path)]
        client = MCPClient(argv, self.env(**(extra_env or {})))
        self.addCleanup(lambda: client.close() if client.returncode is None else None)
        return client


class MCPSubprocessLifecycleAndToolsTest(MCPTestBase):
    def test_handshake_tools_list_budget_and_flag_positions(self):
        for flags_before in (True, False):
            client = self.start_mcp(flags_before=flags_before)
            init = client.request('initialize', {
                'protocolVersion': '2024-11-05',
                'capabilities': {},
                'clientInfo': {'name': 'mcp-test', 'version': '0.1'},
            })
            self.assertEqual(init['jsonrpc'], '2.0')
            self.assertEqual(init['id'], 1)
            self.assertEqual(init['result']['protocolVersion'], '2024-11-05')
            self.assertEqual(init['result']['serverInfo']['name'], 'tracking-task')
            self.assertIn('tools', init['result']['capabilities'])
            self.assertIn('resources', init['result']['capabilities'])

            # Notification must produce zero output; the immediate ping reply proves no stray frame was emitted.
            client.notify('notifications/initialized')
            pong = client.request('ping')
            self.assertEqual(pong['result'], {})

            listed = client.request('tools/list')
            tools = listed['result']['tools']
            names = [t['name'] for t in tools]
            self.assertEqual(names, ['tt_intake', 'tt_next', 'tt_claim', 'tt_checkpoint',
                                     'tt_handoff', 'tt_complete', 'tt_block'])
            for tool in tools:
                self.assertTrue(tool['description'])
                self.assertEqual(tool['inputSchema']['type'], 'object')
                self.assertIsInstance(tool['inputSchema']['properties'], dict)
            # Ensure compact schema token budget (spec target: ~1,000-1,300 tokens).
            serialized = json.dumps(listed['result'], ensure_ascii=False, separators=(',', ':'))
            self.assertLessEqual(len(serialized), 5200, f'tools/list schema too large: {len(serialized)} bytes')
            self.assertLessEqual(len(serialized) / 4.0, 1300.0)
            # Public canonical enum only in schema.
            complete_schema = next(t for t in tools if t['name'] == 'tt_complete')
            self.assertIn('owner-decided', complete_schema['inputSchema']['properties']['close_reason']['enum'])

            self.assertEqual(client.close(), 0)
            client.assert_clean_stdout(self)
            self.assertEqual(client.stderr_bytes, b'')

    def test_full_seven_tool_round_trip_conflicts_and_secret_scan(self):
        client = self.start_mcp(flags_before=True)
        client.request('initialize', {'protocolVersion': '2025-03-26'})
        client.notify('notifications/initialized')

        # 1. tt_intake: batch with parent + waiting child.
        r_intake = client.call_tool('tt_intake', {
            'new_project': True,
            'idempotency_key': 'mcp-intake-1',
            'tasks': [
                {'task_id': 'mcp-p1', 'project': 'demo', 'title': 'Implement feature', 'segment': 'dev', 'state': 'ready'},
                {'task_id': 'mcp-c1', 'project': 'demo', 'title': 'Followup task', 'segment': 'dev', 'state': 'waiting',
                 'depends_on': ['mcp-p1']},
                {'task_id': 'mcp-b1', 'project': 'artp', 'title': 'Artifact item', 'segment': 'dev', 'state': 'ready',
                 'new_project': True},
            ],
        })
        self.assertFalse(r_intake['result']['isError'])
        env_intake = json.loads(r_intake['result']['content'][0]['text'])
        self.assertTrue(env_intake['ok'])
        self.assertEqual((env_intake['v'], env_intake['op'], env_intake['result']['count']), (1, 'intake', 3))

        # Idempotent replay on tt_intake.
        r_replay = client.call_tool('tt_intake', {
            'new_project': True,
            'idempotency_key': 'mcp-intake-1',
            'tasks': [
                {'task_id': 'mcp-p1', 'project': 'demo', 'title': 'Implement feature', 'segment': 'dev', 'state': 'ready'},
                {'task_id': 'mcp-c1', 'project': 'demo', 'title': 'Followup task', 'segment': 'dev', 'state': 'waiting',
                 'depends_on': ['mcp-p1']},
                {'task_id': 'mcp-b1', 'project': 'artp', 'title': 'Artifact item', 'segment': 'dev', 'state': 'ready',
                 'new_project': True},
            ],
        })
        env_replay = json.loads(r_replay['result']['content'][0]['text'])
        self.assertTrue(env_replay['ok'])
        self.assertTrue(env_replay['idempotent_replay'])

        # Idempotency conflict: same key, different parameters.
        r_idem_conf = client.call_tool('tt_intake', {
            'new_project': True, 'idempotency_key': 'mcp-intake-1',
            'task_id': 'mcp-other', 'project': 'demo', 'title': 'Conflicting payload',
        })
        self.assertTrue(r_idem_conf['result']['isError'])
        self.assertEqual(json.loads(r_idem_conf['result']['content'][0]['text'])['error']['code'],
                         'idempotency_conflict')

        # 2. tt_next: read-only queue.
        r_next = client.call_tool('tt_next', {'project': 'demo', 'limit': 5, 'view': 'compact'})
        self.assertFalse(r_next['result']['isError'])
        env_next = json.loads(r_next['result']['content'][0]['text'])
        self.assertTrue(env_next['ok'])
        self.assertEqual(env_next['result']['candidates'][0]['task']['id'], 'mcp-p1')

        # 3. tt_claim: ready -> running.
        r_claim = client.call_tool('tt_claim', {
            'task_id': 'mcp-p1', 'expect_rev': 1,
            'actor': {'harness': 'claude-code', 'model': 'opus', 'effort': 'medium', 'role': 'author'},
            'idempotency_key': 'mcp-claim-1',
        })
        self.assertFalse(r_claim['result']['isError'])
        env_claim = json.loads(r_claim['result']['content'][0]['text'])
        self.assertEqual((env_claim['task']['state'], env_claim['task']['rev']), ('running', 2))
        run_id = env_claim['task']['run_id']

        # 4. tt_checkpoint: progress + verified local git_head + checks.
        r_cp = client.call_tool('tt_checkpoint', {
            'task_id': 'mcp-p1', 'expect_rev': 2, 'run_id': run_id,
            'summary': 'Implemented core logic and unit tests',
            'evidence': {
                'git_head': self.head_sha,
                'checks': [{'kind': 'test', 'cmd': 'scripts/test', 'exit_code': 0, 'summary': '12 passed'}],
            },
            'idempotency_key': 'mcp-cp-1',
        })
        self.assertFalse(r_cp['result']['isError'])
        env_cp = json.loads(r_cp['result']['content'][0]['text'])
        self.assertTrue(env_cp['result']['git_head_verified'])
        self.assertEqual(env_cp['task']['rev'], 3)

        # Optimistic lock conflict: stale expect_rev returns structured rev_conflict with current snapshot.
        r_stale = client.call_tool('tt_checkpoint', {
            'task_id': 'mcp-p1', 'expect_rev': 2, 'run_id': run_id,
            'summary': 'Stale update should fail', 'idempotency_key': 'mcp-cp-stale',
        })
        self.assertTrue(r_stale['result']['isError'])
        env_stale = json.loads(r_stale['result']['content'][0]['text'])
        self.assertFalse(env_stale['ok'])
        self.assertEqual(env_stale['error']['code'], 'rev_conflict')
        self.assertTrue(env_stale['error']['retryable'])
        self.assertEqual(env_stale['error']['current']['rev'], 3)
        self.assertEqual(env_stale['error']['next_action_hint']['suggested_args']['expect_rev'], 3)

        # store.scan() rejection across tools; secret must never appear in stdout or stderr.
        secret_tok = 'sk-' + 'q9' * 12
        for tool_name, payload in (
            ('tt_intake', {'task_id': 'mcp-sec', 'project': 'demo', 'title': 'Leak ' + secret_tok}),
            ('tt_checkpoint', {'task_id': 'mcp-p1', 'expect_rev': 3, 'run_id': run_id, 'summary': 'Key ' + secret_tok}),
        ):
            r_sec = client.call_tool(tool_name, payload)
            self.assertTrue(r_sec['result']['isError'])
            env_sec = json.loads(r_sec['result']['content'][0]['text'])
            self.assertFalse(env_sec['ok'])
            self.assertEqual(env_sec['error']['code'], 'sensitive_input')

        # 5. tt_handoff before 005 migration -> honest ai_native_unavailable.
        r_ho_unavail = client.call_tool('tt_handoff', {
            'task_id': 'mcp-p1', 'expect_rev': 3, 'run_id': run_id,
            'target_role': 'reviewer', 'next_instruction': 'Review changes',
        })
        self.assertTrue(r_ho_unavail['result']['isError'])
        self.assertEqual(json.loads(r_ho_unavail['result']['content'][0]['text'])['error']['code'],
                         'ai_native_unavailable')

        # Apply 005_ai_native_harness while MCP subprocess stays alive; server detects it immediately.
        self.assertEqual(migrate_mod['ensure_ai_native'](self.db_path), 'applied')
        r_ho = client.call_tool('tt_handoff', {
            'task_id': 'mcp-p1', 'expect_rev': 3, 'run_id': run_id,
            'target_role': 'reviewer', 'preferred_harness': 'codex', 'exclude_harnesses': ['claude-code'],
            'transition': 'review',
            'next_instruction': {'objective': 'Perform read-only review', 'constraints': ['do not push']},
            'idempotency_key': 'mcp-ho-1',
        })
        self.assertFalse(r_ho['result']['isError'])
        env_ho = json.loads(r_ho['result']['content'][0]['text'])
        self.assertEqual((env_ho['task']['state'], env_ho['task']['rev']), ('review', 4))
        pkt_id = env_ho['result']['packet_id']
        self.assertEqual(env_ho['result']['packet']['schema'], 'tt.handoff.v1')

        # tt_handoff secret scan rejection.
        r_ho_sec = client.call_tool('tt_handoff', {
            'task_id': 'mcp-p1', 'expect_rev': 4, 'run_id': run_id,
            'target_role': 'reviewer', 'next_instruction': 'Use ' + secret_tok,
        })
        self.assertTrue(r_ho_sec['result']['isError'])
        self.assertEqual(json.loads(r_ho_sec['result']['content'][0]['text'])['error']['code'], 'sensitive_input')

        # tt_handoff render action works cleanly via the same tool.
        r_render = client.call_tool('tt_handoff', {'action': 'render', 'packet_id': pkt_id, 'format': 'prompt'})
        self.assertFalse(r_render['result']['isError'])
        env_render = json.loads(r_render['result']['content'][0]['text'])
        self.assertIn(pkt_id, env_render['result']['content'])

        # 6. tt_complete: merge mcp-p1 with verified local git merge SHA -> unlocks child mcp-c1.
        r_comp = client.call_tool('tt_complete', {
            'task_id': 'mcp-p1', 'expect_rev': 4, 'run_id': run_id,
            'outcome': 'merged',
            'evidence': {'merge_sha': self.head_sha, 'branch': 'main'},
            'idempotency_key': 'mcp-comp-1',
        })
        self.assertFalse(r_comp['result']['isError'])
        env_comp = json.loads(r_comp['result']['content'][0]['text'])
        self.assertEqual(env_comp['task']['state'], 'closed')
        self.assertEqual(env_comp['result']['unlocked'], ['mcp-c1'])

        # 7. tt_block: open a structured decision card on mcp-b1.
        r_blk = client.call_tool('tt_block', {
            'task_id': 'mcp-b1', 'expect_rev': 1, 'kind': 'decision',
            'reason_code': 'scope_choice', 'summary': 'Choose rollout strategy',
            'decision': {'question': 'Rollout mode?', 'options': ['gradual', 'immediate'], 'advice': 'gradual'},
            'idempotency_key': 'mcp-blk-1',
        })
        self.assertFalse(r_blk['result']['isError'])
        env_blk = json.loads(r_blk['result']['content'][0]['text'])
        self.assertEqual(env_blk['task']['state'], 'decision')
        self.assertTrue(env_blk['result']['card_id'].startswith('card-'))

        # Concurrent external write triggers optimistic lock conflict cleanly on the next MCP call.
        ext_db = core['connect'](self.db_path)
        try:
            ops.block(ext_db, {'task_id': 'mcp-c1', 'expect_rev': 2, 'kind': 'blocked',
                               'reason_code': 'ext_pause', 'summary': 'External update'}, now=2000)
        finally:
            ext_db.close()
        r_ext_conflict = client.call_tool('tt_claim', {'task_id': 'mcp-c1', 'expect_rev': 2})
        self.assertTrue(r_ext_conflict['result']['isError'])
        env_ec = json.loads(r_ext_conflict['result']['content'][0]['text'])
        self.assertEqual(env_ec['error']['code'], 'rev_conflict')
        self.assertEqual(env_ec['error']['current']['rev'], 3)

        self.assertEqual(client.close(), 0)
        client.assert_clean_stdout(self)
        all_out = b''.join(client.raw_stdout_lines) + client.stderr_bytes
        self.assertNotIn(secret_tok.encode('utf-8'), all_out)


class MCPResourcesTest(MCPTestBase):
    def test_three_readonly_resources_and_group_degradation(self):
        client = self.start_mcp(flags_before=True)
        client.request('initialize', {'protocolVersion': '2024-11-05'})
        client.notify('notifications/initialized')

        # Resource templates advertise all 3 read-only patterns.
        tmpls = client.request('resources/templates/list')
        uris = [t['uriTemplate'] for t in tmpls['result']['resourceTemplates']]
        self.assertEqual(uris, ['tt://task/{id}', 'tt://handoff/{id}', 'tt://group/{id}'])

        # Seed a task through tt_intake.
        client.call_tool('tt_intake', {
            'new_project': True, 'task_id': 'res-t1', 'project': 'demo', 'title': 'Resource test task',
        })
        client.call_tool('tt_claim', {'task_id': 'res-t1', 'expect_rev': 1, 'actor': {'harness': 'codex'}})

        # 1. tt://task/<id> (default standard + ?view=compact + missing + bad query + sensitive URI).
        r_task = client.request('resources/read', {'uri': 'tt://task/res-t1'})
        task_body = json.loads(r_task['result']['contents'][0]['text'])
        self.assertEqual((task_body['id'], task_body['state'], task_body['rev']), ('res-t1', 'running', 2))
        self.assertIn('dependencies', task_body)

        r_compact = client.request('resources/read', {'uri': 'tt://task/res-t1?view=compact'})
        compact_body = json.loads(r_compact['result']['contents'][0]['text'])
        self.assertNotIn('dependencies', compact_body)
        self.assertEqual(compact_body['id'], 'res-t1')

        r_missing_t = client.request('resources/read', {'uri': 'tt://task/does-not-exist'})
        self.assertEqual(r_missing_t['error']['code'], mcp.ERR_RESOURCE_NOT_FOUND)
        self.assertEqual(r_missing_t['error']['data']['error']['code'], 'missing')

        r_bad_q = client.request('resources/read', {'uri': 'tt://task/res-t1?view=bogus'})
        self.assertEqual(r_bad_q['error']['code'], mcp.ERR_INVALID_PARAMS)

        secret_uri_tok = 'sk-' + 'z8' * 12
        r_sec_uri = client.request('resources/read', {'uri': 'tt://task/' + secret_uri_tok})
        self.assertEqual(r_sec_uri['error']['code'], mcp.ERR_INVALID_PARAMS)
        self.assertEqual(r_sec_uri['error']['data']['error']['code'], 'sensitive_input')

        # 2. tt://handoff/<task_id> before 005 -> honest unavailable, no crash.
        r_ho_pre = client.request('resources/read', {'uri': 'tt://handoff/res-t1'})
        self.assertEqual(r_ho_pre['error']['code'], mcp.ERR_RESOURCE_NOT_FOUND)
        self.assertEqual(r_ho_pre['error']['data']['error']['code'], 'ai_native_unavailable')

        # Install 005 and create two handoff packets for res-t1.
        self.assertEqual(migrate_mod['ensure_ai_native'](self.db_path), 'applied')
        r1 = json.loads(client.call_tool('tt_handoff', {
            'task_id': 'res-t1', 'expect_rev': 2, 'run_id': 'res-t1-r1',
            'target_role': 'reviewer', 'next_instruction': 'First handoff', 'idempotency_key': 'res-ho-1',
        })['result']['content'][0]['text'])
        r2 = json.loads(client.call_tool('tt_handoff', {
            'task_id': 'res-t1', 'expect_rev': 3, 'run_id': 'res-t1-r1',
            'target_role': 'reviewer', 'next_instruction': 'Second handoff', 'idempotency_key': 'res-ho-2',
        })['result']['content'][0]['text'])
        pkt1, pkt2 = r1['result']['packet_id'], r2['result']['packet_id']

        # Read by task_id returns the latest verified packet (pkt2); read by packet_id returns exact pkt1.
        ho_by_task = client.request('resources/read', {'uri': 'tt://handoff/res-t1'})
        pkt_latest = json.loads(ho_by_task['result']['contents'][0]['text'])
        self.assertEqual((pkt_latest['schema'], pkt_latest['packet_id']), ('tt.handoff.v1', pkt2))
        self.assertEqual(ho_by_task['result']['contents'][0]['uri'], 'tt://handoff/res-t1')

        ho_by_pkt = client.request('resources/read', {'uri': 'tt://handoff/' + pkt1})
        pkt_exact = json.loads(ho_by_pkt['result']['contents'][0]['text'])
        self.assertEqual(pkt_exact['packet_id'], pkt1)

        ho_missing = client.request('resources/read', {'uri': 'tt://handoff/no-such-task'})
        self.assertEqual(ho_missing['error']['code'], mcp.ERR_RESOURCE_NOT_FOUND)
        self.assertEqual(ho_missing['error']['data']['error']['code'], 'packet_missing')

        # 3. tt://group/<id> WITHOUT Direction 1 (006) tables -> honest unavailable error, server stays healthy!
        r_grp_unavail = client.request('resources/read', {'uri': 'tt://group/grp_auth_01'})
        self.assertEqual(r_grp_unavail['error']['code'], mcp.ERR_RESOURCE_NOT_FOUND)
        self.assertEqual(r_grp_unavail['error']['data']['error']['code'], 'requirement_groups_unavailable')
        # Prove server did not crash and still answers subsequent requests.
        self.assertEqual(client.request('ping')['result'], {})

        # resources/list succeeds cleanly even without Direction 1 tables.
        r_list_no_d1 = client.request('resources/list')
        listed_uris = {item['uri'] for item in r_list_no_d1['result']['resources']}
        self.assertIn('tt://task/res-t1', listed_uris)
        self.assertIn('tt://handoff/' + pkt2, listed_uris)

        # Install Direction 1 req_group tables and seed a group + attached task.
        db = core['connect'](self.db_path)
        try:
            db.executescript(DDL_D1)
            db.execute(
                'INSERT INTO req_group(id,project,title,refined_spec,original_quote,split_criteria,'
                'status,priority,sort_key,rev,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                ('grp_auth_01', 'demo', 'Auth group', 'Rotate refresh tokens cleanly.',
                 'Keep users signed in safely.', 'by component', 'active', 1, 0.0, 1, 1000, 1000),
            )
            db.execute(
                'INSERT INTO req_group_task(task_id,group_id,split_rationale,pr_order,role,attached_at,updated_at)'
                ' VALUES (?,?,?,?,?,?,?)',
                ('res-t1', 'grp_auth_01', 'Core rotation logic', 1, 'impl', 1000, 1000),
            )
            db.commit()
        finally:
            db.close()

        r_grp = client.request('resources/read', {'uri': 'tt://group/grp_auth_01'})
        grp_body = json.loads(r_grp['result']['contents'][0]['text'])
        self.assertEqual(grp_body['group_id'], 'grp_auth_01')
        self.assertEqual(grp_body['refined_spec'], 'Rotate refresh tokens cleanly.')
        self.assertEqual(grp_body['progress']['open'], 1)
        self.assertEqual([t['id'] for t in grp_body['tasks']], ['res-t1'])

        r_grp_missing = client.request('resources/read', {'uri': 'tt://group/grp_missing'})
        self.assertEqual(r_grp_missing['error']['code'], mcp.ERR_RESOURCE_NOT_FOUND)
        self.assertEqual(r_grp_missing['error']['data']['error']['code'], 'group_missing')

        # Empty group (0 tasks attached) returns clean zeroed progress without error.
        db2 = core['connect'](self.db_path)
        try:
            db2.execute(
                'INSERT INTO req_group(id,project,title,refined_spec,original_quote,split_criteria,'
                'status,priority,sort_key,rev,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                ('grp_empty_01', 'demo', 'Empty group', 'Planned work.', 'Original quote.',
                 'none', 'active', 2, 1.0, 1, 1000, 1000),
            )
            db2.commit()
        finally:
            db2.close()
        r_grp_empty = client.request('resources/read', {'uri': 'tt://group/grp_empty_01'})
        empty_body = json.loads(r_grp_empty['result']['contents'][0]['text'])
        self.assertEqual(empty_body['tasks'], [])
        self.assertEqual(empty_body['progress']['open'], 0)

        # Malformed URIs rejected with -32602.
        for bad_uri in ('file:///etc/passwd', 'tt://task/a/b', 'tt://task/res-t1#frag', 'tt://unknown/res-t1'):
            r_bad = client.request('resources/read', {'uri': bad_uri})
            self.assertEqual(r_bad['error']['code'], mcp.ERR_INVALID_PARAMS)

        r_list_d1 = client.request('resources/list')
        self.assertIn('tt://group/grp_auth_01', {item['uri'] for item in r_list_d1['result']['resources']})

        self.assertEqual(client.close(), 0)
        client.assert_clean_stdout(self)
        self.assertNotIn(secret_uri_tok.encode('utf-8'), b''.join(client.raw_stdout_lines) + client.stderr_bytes)


class MCPFramingAndSafetyTest(MCPTestBase):
    def test_content_length_framing_multibyte_and_pipeline(self):
        payload = b''.join([
            encode_cl({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2024-11-05'}}),
            encode_cl({'jsonrpc': '2.0', 'method': 'notifications/initialized'}),
            encode_cl({'jsonrpc': '2.0', 'id': 0, 'method': 'tools/call', 'params': {
                'name': 'tt_intake',
                'arguments': {'new_project': True, 'task_id': 'utf8-1', 'project': 'demo',
                              'title': '修復登入驗證流程'},
            }}),
            encode_cl({'jsonrpc': '2.0', 'id': 'res-read', 'method': 'resources/read',
                       'params': {'uri': 'tt://task/utf8-1?view=compact'}}),
        ])
        proc = subprocess.run(
            [str(BIN / 'track'), '--db', str(self.db_path), 'mcp'],
            input=payload, capture_output=True, env=self.env(), timeout=15,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode('utf-8', 'replace'))
        self.assertEqual(proc.stderr, b'')
        msgs = decode_cl_stream(proc.stdout)
        self.assertEqual(len(msgs), 3)
        self.assertEqual(msgs[0]['id'], 1)
        self.assertEqual(msgs[1]['id'], 0)  # falsy id=0 preserved
        self.assertFalse(msgs[1]['result']['isError'])
        self.assertEqual(json.loads(msgs[1]['result']['content'][0]['text'])['task']['title'], '修復登入驗證流程')
        self.assertEqual(msgs[2]['id'], 'res-read')
        self.assertEqual(json.loads(msgs[2]['result']['contents'][0]['text'])['id'], 'utf8-1')

    def test_protocol_errors_oversized_and_zero_stdout_pollution(self):
        # Malformed JSON, duplicate JSON keys, NaN, bad jsonrpc, bool id, unknown method, unknown tool, oversized line.
        huge_line = (b'{"jsonrpc":"2.0","id":99,"method":"ping","pad":"'
                     + b'a' * (mcp.MAX_MESSAGE_BYTES + 64) + b'"}\n')
        raw_input = b''.join([
            b'{not valid json\n',
            b'{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}\n',
            b'{"jsonrpc":"2.0","id":3,"method":"ping","params":{"x":NaN}}\n',
            b'{"jsonrpc":"1.0","id":4,"method":"ping"}\n',
            b'{"jsonrpc":"2.0","id":true,"method":"ping"}\n',
            b'{"jsonrpc":"2.0","id":5,"method":"no/such/method"}\n',
            b'{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"legacy_dispatch","arguments":{}}}\n',
            b'{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"tt_next","arguments":["bad"]}}\n',
            huge_line,
            b'{"jsonrpc":"2.0","id":8,"method":"ping"}\n',
        ])
        proc = subprocess.run(
            [str(BIN / 'track'), '--db', str(self.db_path), 'mcp'],
            input=raw_input, capture_output=True, env=self.env(), timeout=15,
        )
        self.assertEqual(proc.returncode, 0)
        lines = proc.stdout.splitlines()
        self.assertEqual(len(lines), 10)
        parsed = [json.loads(ln.decode('utf-8')) for ln in lines]
        self.assertEqual(parsed[0]['error']['code'], mcp.ERR_PARSE)
        self.assertEqual(parsed[1]['error']['code'], mcp.ERR_PARSE)
        self.assertEqual(parsed[2]['error']['code'], mcp.ERR_PARSE)
        self.assertEqual(parsed[3]['error']['code'], mcp.ERR_INVALID_REQUEST)
        self.assertEqual(parsed[4]['error']['code'], mcp.ERR_INVALID_REQUEST)
        self.assertEqual(parsed[5]['error']['code'], mcp.ERR_METHOD_NOT_FOUND)
        self.assertEqual(parsed[6]['error']['code'], mcp.ERR_INVALID_PARAMS)
        self.assertEqual(parsed[7]['error']['code'], mcp.ERR_INVALID_PARAMS)
        self.assertEqual(parsed[8]['error']['code'], mcp.ERR_INVALID_REQUEST)
        # Server recovered cleanly after oversized line and answered id=8.
        self.assertEqual(parsed[9], {'jsonrpc': '2.0', 'id': 8, 'result': {}})

        # Content-Type + Content-Length dual header works, and oversized Content-Length is rejected safely.
        init_body = json.dumps({'jsonrpc': '2.0', 'id': 10, 'method': 'ping'}, separators=(',', ':')).encode('utf-8')
        dual_hdr = (b'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n'
                    + ('Content-Length: %d\r\n\r\n' % len(init_body)).encode('ascii')
                    + init_body
                    + b'Content-Length: 999999999\r\n\r\n')
        proc2 = subprocess.run(
            [str(BIN / 'track'), '--db', str(self.db_path), 'mcp'],
            input=dual_hdr, capture_output=True, env=self.env(), timeout=15,
        )
        self.assertEqual(proc2.returncode, 0)
        self.assertEqual(proc2.stderr, b'')
        msgs2 = decode_cl_stream(proc2.stdout)
        self.assertEqual(len(msgs2), 2)
        self.assertEqual(msgs2[0], {'jsonrpc': '2.0', 'id': 10, 'result': {}})
        self.assertEqual(msgs2[1]['error']['code'], mcp.ERR_INVALID_REQUEST)

    def test_inprocess_stdout_redirect_and_internal_error_hides_traceback_and_secrets(self):
        logged = []
        secret_val = 'sk-' + 'm7' * 12

        def noisy_dispatch(*_args, **_kwargs):
            print('ACCIDENTAL_STDOUT_PRINT_POLLUTION')
            raise RuntimeError('boom token=' + secret_val)

        in_buf = io.BytesIO(
            (json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                         'params': {'name': 'tt_next', 'arguments': {}}}) + '\n').encode('utf-8')
        )
        out_buf = io.BytesIO()
        err_buf = io.StringIO()
        server = mcp.MCPServer(
            db_path=self.db_path, connect_fn=core['connect'], catalog_path=str(self.cat_path),
            scrub_fn=core['scrub'], log_exc_fn=logged.append,
        )
        with mock.patch.object(ops, 'dispatch_op', side_effect=noisy_dispatch):
            server.serve(in_stream=in_buf, out_stream=out_buf, err_stream=err_buf)

        raw_out = out_buf.getvalue().decode('utf-8')
        self.assertNotIn('ACCIDENTAL_STDOUT_PRINT_POLLUTION', raw_out)
        self.assertIn('ACCIDENTAL_STDOUT_PRINT_POLLUTION', err_buf.getvalue())
        self.assertNotIn('Traceback', raw_out)
        self.assertNotIn(secret_val, raw_out)
        resp = json.loads(raw_out.strip())
        self.assertTrue(resp['result']['isError'])
        env = json.loads(resp['result']['content'][0]['text'])
        self.assertEqual(env['error']['code'], 'internal_error')
        self.assertEqual(len(logged), 1)

    def test_example_client_configs_valid_json_and_clients(self):
        cfg_path = EXAMPLES / 'mcp-client-configs.json'
        data = json.loads(cfg_path.read_text(encoding='utf-8'))
        self.assertEqual(data['schema'], 'tracking-task.mcp-client-configs/1')
        self.assertEqual(data['transport'], 'stdio')
        for client_id in ('claude-code', 'codex', 'antigravity', 'gemini-cli', 'opencode'):
            self.assertIn(client_id, data['clients'])
            serialized = json.dumps(data['clients'][client_id])
            self.assertIn('mcp', serialized)


if __name__ == '__main__':
    unittest.main()
