"""Tests for the blocked-asks API: questions that wait on the owner, answered from the Office UI.

Everything runs offline against a fake runner CLI written into the test's temp directory and injected
through TT_RUNNER_CLI. The fake answers from a JSON state file and logs every call (argv, stdin, the
session variables it could see), so the tests assert on what a real runner would have received.

Covers:
- GET /api/office/blocked-asks: runner items (decisions / replies / recommended), decision gates and local
  tasks in one normalized list, a linked task folded into its item, a paused bot's item listed but kept out
  of the count, badly named bots never queried, snoozed items last, the 12 s runner cache and ?refresh=1,
  graceful degradation (no runner, failing runner, failing gates, a runner that hangs)
  (workers and coding-tool sessions parked on a prompt: test_owner_waits.py)
- POST /api/office/blocked-asks/answer: Host / Origin / CSRF, strict identifier and answer validation,
  free text only ever on stdin or inside --resolution=, idempotent request_id (sequential, concurrent,
  conflicting, retry after a failure), all three kinds end to end, scrubbed 502, 503 without a runner
"""
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

from ttenv import FIXTURES, load
from tt.ui import blocked_asks as asks_mod, events as events_mod, projects as projects_mod
import ui_synth

SERVER = load('server')
EVENTS = vars(events_mod)
PROJECTS = vars(projects_mod)
MIGRATE = load('migrate')

FAKE_RUNNER = r'''
import json, os, re, sys, time
here = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(here, 'state.json'), encoding='utf-8') as fh:
    state = json.load(fh)
argv = sys.argv[1:]
verb = ' '.join(argv[:3]) if argv[:2] == ['bot', 'item'] else ' '.join(argv[:2])
stdin_text = sys.stdin.read() if '-' in argv else ''
UUID_RE = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
with open(os.path.join(here, 'calls.jsonl'), 'a', encoding='utf-8') as fh:
    fh.write(json.dumps({
        'argv': argv, 'verb': verb, 'stdin': stdin_text,
        'session_env': sorted(k for k in os.environ if k in (
            'ORCA_SESSION_ID', 'ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_SESSION_ID',
            'ORCA_AGENT_SESSION_TOOL_TOKEN', 'ORCA_SHARED_TOOL_PROCESS_PROVIDER',
        )),
    }, ensure_ascii=False) + '\n')
delay = state.get('delay', {}).get(verb)
if delay:
    time.sleep(delay)

def out(result):
    print(json.dumps({'id': 'rpc-1', 'ok': True, 'result': result}, ensure_ascii=False))
    sys.exit(0)

def fail(code, message):
    print(json.dumps({'ok': False, 'error': {'code': code, 'message': message}}, ensure_ascii=False))
    sys.stderr.write('error: ' + code + '\n')
    sys.exit(1)

if verb in state.get('fail', {}):
    fail(*state['fail'][verb])
if verb == 'bot list':
    out({'bots': state.get('bots', []), 'unreachable': [], 'clients': []})
if verb == 'bot item list':
    bot = argv[argv.index('--bot') + 1]
    if '--environment' in argv:  # a bot on a paired server is only known there
        bot = bot + '@' + argv[argv.index('--environment') + 1]
    elif bot in state.get('remote_only', []):
        fail('not_found', 'No bot named ' + bot)
    out({'botName': bot, 'counts': {}, 'items': state.get('items', {}).get(bot, [])})
if verb == 'worktree ps':
    out({'worktrees': state.get('worktrees', []), 'truncated': False})
if verb == 'terminal switch':
    out({'terminal': argv[argv.index('--terminal') + 1], 'shown': True})
if verb == 'orchestration gate-list':
    out({'gates': state.get('gates', [])})
if verb in ('orchestration send', 'orchestration gate-resolve'):
    if '--from' not in argv and not os.environ.get('ORCA_TERMINAL_HANDLE'):
        fail('no_active_sender_terminal', 'Could not determine the calling terminal; pass --from.')
    if '--retry-request' in argv:
        retry_val = argv[argv.index('--retry-request') + 1]
        if not UUID_RE.fullmatch(retry_val):
            fail('invalid_argument', '--retry-request must be a canonical UUID.')
if verb == 'orchestration send':
    out({'message': {'id': 'msg_' + str(state.get('seq', 1))}, 'delivered': True})
if verb == 'orchestration gate-resolve':
    out({'gate': {'id': argv[argv.index('--id') + 1], 'status': 'resolved'}})
fail('invalid_argument', 'unknown command')
'''

FAKE_RELAY = r'''
import json, os, sys
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'relay.jsonl'), 'a', encoding='utf-8') as fh:
    fh.write(json.dumps({'argv': sys.argv[1:]}, ensure_ascii=False) + '\n')
'''


def item(number, bot, title='請決定部署方式', **extra):
    """One runner item in "needs you" state, shaped like the runner's own JSON (millisecond timestamps)."""
    row = {
        'uid': f'uid-{number}', 'number': number, 'owner': {'botId': f'id-{bot}', 'name': bot},
        'title': title, 'description': '背景說明', 'status': 'needs_you', 'version': 7,
        'question': {
            'eventId': f'ev{number}',
            'gist': '需要你決定下一步',
            'text': '要用哪一種方式上線？\n1. 直接上\n2. 先灰度',
            'decisions': [{
                'question': '上線方式',
                'replies': [
                    {'label': '直接上線', 'detail': '最快，但沒有緩衝', 'recommended': False},
                    {'label': '先灰度 10%', 'detail': '多一天，風險最低', 'recommended': True},
                ],
            }],
        },
        'snoozedUntil': None, 'updatedAt': int(time.time() * 1000) - 60000, 'createdAt': 1,
    }
    row.update(extra)
    return row


class BlockedAsksApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-blocked-asks-test-')
        self.addCleanup(self.folder.cleanup)
        root = Path(self.folder.name)
        self.db_path = ui_synth.new_db(self.folder.name, name='tasks.sqlite3', migrated=True)
        PROJECTS['apply_004'](self.db_path)
        MIGRATE['ensure_req_groups'](self.db_path)
        self.hub_path = root / 'hub.sqlite3'
        self.relay_path = root / 'relay.json'
        self.now = int(time.time())

        self.runner_dir = root / 'runner'
        self.runner_dir.mkdir()
        self.cli = self.runner_dir / 'fake-runner'
        self.cli.write_text(f'#!{sys.executable}\n{FAKE_RUNNER}', encoding='utf-8')
        self.cli.chmod(self.cli.stat().st_mode | stat.S_IXUSR)
        self.relay_cli = self.runner_dir / 'fake-relay'
        self.relay_cli.write_text(f'#!{sys.executable}\n{FAKE_RELAY}', encoding='utf-8')
        self.relay_cli.chmod(self.relay_cli.stat().st_mode | stat.S_IXUSR)
        self.state = {
            'bots': [
                {'id': 'b1', 'name': 'alpha-bot', 'paused': False},
                {'id': 'b2', 'name': 'beta-bot', 'paused': False},
                {'id': 'b3', 'name': 'paused-bot', 'paused': True},
                {'id': 'b4', 'name': 'bad name; --json', 'paused': False},
            ],
            'items': {
                'alpha-bot': [item(413, 'alpha-bot')],
                'beta-bot': [item(77, 'beta-bot', title='已延後的提問', snoozedUntil=int(time.time() * 1000) + 3600000)],
                'paused-bot': [item(900, 'paused-bot')],
            },
            'gates': [
                {'id': 'gate_ab12', 'prompt': '是否合併這批變更？', 'options': ['合併', '退回'], 'taskId': 'task_x1',
                 'owner': 'alpha-bot', 'status': 'pending', 'createdAt': int(time.time() * 1000) - 5000},
                {'id': 'gate_done', 'prompt': '舊關卡', 'options': [], 'status': 'resolved'},
            ],
        }
        self._write_state()

        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(db, 'alpha-1', 'alpha', 'blocked', self.now, title='等待決定部署方式',
                          priority=1, segment='dev', next_action='請老闆選擇上線方式', handoff_ref='complexity=C2|item=413')
        ui_synth.add_task(db, 'gamma-1', 'gamma', 'decision', self.now, title='資料保留政策待拍板',
                          priority=0, segment='spec', next_action='保留 30 天還是 90 天？')
        ui_synth.add_task(db, 'gamma-2', 'gamma', 'waiting', self.now, title='等你回覆預算',
                          priority=2, segment='dev', wait_for='owner', next_action='確認預算上限')
        ui_synth.add_task(db, 'gamma-3', 'gamma', 'running', self.now, title='正常進行中的任務', priority=2, segment='dev')
        ui_synth.add_task(db, 'gamma-4', 'gamma', 'blocked', self.now, title='暫停中的卡住任務', priority=2, paused=1)
        db.commit()
        db.close()

        # No test may reach a real runner: the only CLI is the fake, and the session variables are set on
        # purpose so their absence in the child can be asserted.
        env = patch.dict(os.environ, {
            'TT_RUNNER_CLI': str(self.cli), 'ORCA_SESSION_ID': 'session-under-test',
            'ORCA_TERMINAL_HANDLE': 'term-under-test',
        })
        env.start()
        self.addCleanup(env.stop)
        asks_mod.reset_state()
        self.addCleanup(asks_mod.reset_state)

    # ------------------------------------------------------------ helpers

    def _write_state(self):
        (self.runner_dir / 'state.json').write_text(json.dumps(self.state, ensure_ascii=False), encoding='utf-8')

    def _calls(self, verb=None):
        path = self.runner_dir / 'calls.jsonl'
        if not path.exists():
            return []
        rows = [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]
        return [r for r in rows if verb is None or r['verb'] == verb]

    def _start_server(self):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.hub_path)
        srv.office_relay_path = str(self.relay_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](srv.database, srv.stop_event, tick=0.05, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False, host=None, origin=None, token=None, drop=()):
        host = host or f'127.0.0.1:{srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({
                'Origin': origin if origin is not None else 'http://' + host,
                'X-CSRF-Token': token if token is not None else srv.csrf,
                'Content-Type': 'application/json',
            })
            for name in drop:
                headers.pop(name, None)
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=30)
        try:
            conn.request(method, path, None if body is None else json.dumps(body), headers)
            resp = conn.getresponse()
            raw = resp.read()
            ctype = resp.getheader('Content-Type', '')
            return resp.status, (json.loads(raw) if raw and ctype.startswith('application/json') else raw)
        finally:
            conn.close()

    def _get(self, srv, refresh=False):
        status, body = self._call(srv, 'GET', '/api/office/blocked-asks' + ('?refresh=1' if refresh else ''))
        self.assertEqual(status, 200, body)
        return body

    def _answer(self, srv, **fields):
        body = {'request_id': uuid.uuid4().hex, **fields}
        return self._call(srv, 'POST', '/api/office/blocked-asks/answer', body, csrf=True)

    @staticmethod
    def _item_answer(**extra):
        body = dict(kind='runner_item', ask_id='runner_item:413', bot_name='alpha-bot', item_number=413,
                    answer_text='照建議做')
        body.update(extra)
        return body

    def _by_id(self, payload):
        return {a['ask_id']: a for a in payload['asks']}

    # ------------------------------------------------------------ GET: aggregation

    def test_get_merges_runner_items_gates_and_local_tasks(self):
        srv = self._start_server()
        body = self._get(srv)
        self.assertTrue(body['ok'])
        self.assertTrue(body['runner_available'])
        self.assertTrue(body['gates_available'])
        self.assertFalse(body['partial'])
        self.assertIsInstance(body['updated_at'], int)
        asks = self._by_id(body)
        self.assertEqual(
            set(asks),
            {'runner_item:413', 'runner_item:77', 'runner_item:900', 'runner_gate:gate_ab12',
             'tt_task:gamma-1', 'tt_task:gamma-2'},
        )
        for ask in body['asks']:
            self.assertLessEqual(
                {'ask_id', 'kind', 'bot_name', 'item_number', 'gate_id', 'task_id', 'project', 'title', 'context',
                 'question', 'options', 'updated_at', 'can_answer'},
                set(ask),
            )

        one = asks['runner_item:413']
        self.assertEqual((one['kind'], one['bot_name'], one['item_number'], one['gate_id']), ('runner_item', 'alpha-bot', 413, None))
        self.assertEqual(one['title'], '請決定部署方式')
        self.assertEqual(one['context'], '需要你決定下一步')
        self.assertIn('要用哪一種方式上線？', one['question'])
        self.assertIn('\n', one['question'])  # the question keeps its line breaks
        self.assertEqual(one['options'], [
            {'label': '直接上線', 'detail': '最快，但沒有緩衝', 'recommended': False},
            {'label': '先灰度 10%', 'detail': '多一天，風險最低', 'recommended': True},
        ])
        self.assertTrue(one['can_answer'])
        self.assertFalse(one['snoozed'])
        self.assertAlmostEqual(one['updated_at'], self.now - 60, delta=5)  # milliseconds became seconds

        # The local task that links item 413 is folded into it: one card, with the task's project
        self.assertEqual(one['task_id'], 'alpha-1')
        self.assertEqual(one['linked_task_ids'], ['alpha-1'])
        self.assertEqual(one['project'], 'alpha')
        self.assertNotIn('tt_task:alpha-1', asks)

        gate = asks['runner_gate:gate_ab12']
        self.assertEqual((gate['kind'], gate['gate_id'], gate['bot_name']), ('runner_gate', 'gate_ab12', 'alpha-bot'))
        self.assertEqual(gate['question'], '是否合併這批變更？')
        self.assertEqual([o['label'] for o in gate['options']], ['合併', '退回'])
        self.assertEqual(gate['project'], 'alpha')  # "alpha-bot" names exactly one open project

        decision = asks['tt_task:gamma-1']
        self.assertEqual((decision['kind'], decision['task_id'], decision['project']), ('tt_task', 'gamma-1', 'gamma'))
        self.assertEqual(decision['question'], '保留 30 天還是 90 天？')
        self.assertIn('等你拍板', decision['context'])
        self.assertEqual(decision['options'], [])
        self.assertIn('等你回覆', asks['tt_task:gamma-2']['context'])

        # Snoozed items are flagged and sorted after everything else; kinds keep a fixed order before that
        self.assertTrue(asks['runner_item:77']['snoozed'])
        self.assertEqual(body['asks'][-1]['ask_id'], 'runner_item:77')
        self.assertEqual(body['asks'][0]['ask_id'], 'runner_item:413')

        # What a paused bot asked before it was paused still waits on the owner: listed, marked, after the
        # live ones, and kept out of the number the badges show (so is the snoozed item)
        parked = asks['runner_item:900']
        self.assertTrue(parked['bot_paused'])
        self.assertFalse(parked['approval'])
        self.assertFalse(parked['can_answer'])
        self.assertEqual([a['ask_id'] for a in body['asks'][-2:]], ['runner_item:900', 'runner_item:77'])
        self.assertFalse(asks['runner_item:77']['approval'])
        self.assertTrue(all(asks[k]['approval'] for k in
                            ('runner_item:413', 'runner_gate:gate_ab12', 'tt_task:gamma-1', 'tt_task:gamma-2')))
        self.assertEqual(body['counts']['total'], 4)
        self.assertEqual(body['counts']['listed'], 6)
        self.assertEqual(body['counts']['by_source'],
                         {'runner_item': 1, 'runner_gate': 1, 'tt_decision': 1, 'tt_owner_wait': 1})
        self.assertEqual(
            {k: asks[k]['source'] for k in asks},
            {'runner_item:413': 'runner_item', 'runner_item:77': 'runner_item', 'runner_item:900': 'runner_item',
             'runner_gate:gate_ab12': 'runner_gate', 'tt_task:gamma-1': 'tt_decision', 'tt_task:gamma-2': 'tt_owner_wait'})
        self.assertEqual(body['counts']['oldest_since'], min(a['waiting_since'] for a in body['asks'] if a['approval']))
        self.assertEqual(body['now'], body['updated_at'])

        # Every well-named bot is queried, paused or not; the session variables never reach the child
        queried = sorted(c['argv'][c['argv'].index('--bot') + 1] for c in self._calls('bot item list'))
        self.assertEqual(queried, ['alpha-bot', 'beta-bot', 'paused-bot'])
        self.assertEqual(self._calls('bot item list')[0]['argv'],
                         ['bot', 'item', 'list', '--bot', self._calls('bot item list')[0]['argv'][4], '--status', 'needs-you', '--json'])
        self.assertEqual(self._calls('bot list')[0]['argv'], ['bot', 'list', '--json'])
        self.assertEqual(self._calls('orchestration gate-list')[0]['argv'], ['orchestration', 'gate-list', '--json'])
        self.assertTrue(all(c['session_env'] == [] for c in self._calls()))
        self.assertEqual(os.environ.get('ORCA_SESSION_ID'), 'session-under-test')  # only the child's copy was scrubbed

    def test_get_flattens_several_decisions_into_grouped_options(self):
        row = item(413, 'alpha-bot')
        row['question']['decisions'].append({'question': '通知對象', 'replies': [{'label': '全員', 'recommended': True}]})
        self.state['items']['alpha-bot'] = [row]
        self._write_state()
        srv = self._start_server()
        options = self._by_id(self._get(srv))['runner_item:413']['options']
        self.assertEqual([(o['group'], o['group_index'], o['label']) for o in options],
                         [('上線方式', 0, '直接上線'), ('上線方式', 0, '先灰度 10%'), ('通知對象', 1, '全員')])

    def test_get_scrubs_runner_text(self):
        home_path = '/' + 'Users/someone/private/notes.md'
        row = item(413, 'alpha-bot', title='看 ' + home_path)
        row['question']['text'] = 'token=' + 'abcd1234efgh' + ' 請確認\x00\x1b[31m'
        self.state['items']['alpha-bot'] = [row]
        self._write_state()
        srv = self._start_server()
        one = self._by_id(self._get(srv))['runner_item:413']
        self.assertNotIn('someone', one['title'])
        self.assertNotIn('abcd1234efgh', one['question'])
        self.assertNotIn('\x00', one['question'])
        self.assertNotIn('\x1b', one['question'])

    # ------------------------------------------------------------ GET: cache

    def test_get_cache_ttl_and_forced_refresh(self):
        srv = self._start_server()
        first = self._get(srv)
        self.assertFalse(first['cached'])
        n_calls = len(self._calls())
        self.assertEqual(n_calls, 6)  # bot list + 3 bots + gate-list + worker list

        second = self._get(srv)
        self.assertTrue(second['cached'])
        self.assertEqual(second['asks'], first['asks'])
        self.assertEqual(len(self._calls()), n_calls)  # served from memory

        forced = self._get(srv, refresh=True)
        self.assertFalse(forced['cached'])
        self.assertEqual(len(self._calls()), n_calls * 2)

        with patch.object(asks_mod, 'CACHE_TTL_SEC', 0.0):
            self.assertFalse(self._get(srv)['cached'])  # past its TTL the cache is not used
        self.assertEqual(len(self._calls()), n_calls * 3)

    def test_get_rejects_other_queries_and_methods(self):
        srv = self._start_server()
        for path in ('/api/office/blocked-asks?refresh=2', '/api/office/blocked-asks?refresh=1&refresh=1',
                     '/api/office/blocked-asks?x=1', '/api/office/blocked-asks?'):
            status, _ = self._call(srv, 'GET', path)
            self.assertEqual(status, 400, path)
        status, _ = self._call(srv, 'POST', '/api/office/blocked-asks', {}, csrf=True)
        self.assertEqual(status, 405)
        status, _ = self._call(srv, 'GET', '/api/office/blocked-asks/answer')
        self.assertEqual(status, 405)
        status, _ = self._call(srv, 'GET', '/api/office/blocked-asks', host='evil.example:80')
        self.assertEqual(status, 403)
        self.assertEqual(self._calls(), [])

    # ------------------------------------------------------------ GET: degradation

    def test_get_without_runner_falls_back_to_local_tasks(self):
        srv = self._start_server()
        with patch.dict(os.environ):
            os.environ.pop('TT_RUNNER_CLI')
            body = self._get(srv)
        self.assertTrue(body['ok'])
        self.assertFalse(body['runner_available'])
        self.assertEqual({a['ask_id'] for a in body['asks']}, {'tt_task:alpha-1', 'tt_task:gamma-1', 'tt_task:gamma-2'})
        self.assertEqual(self._by_id(body)['tt_task:alpha-1']['item_number'], 413)  # the link survives for later
        self.assertEqual(self._calls(), [])

    def test_get_sandbox_ignores_a_runner_that_was_not_injected(self):
        with patch.dict(os.environ, {'TT_RUNNER_CLI': str(self.runner_dir / 'missing-runner')}):
            self.assertIsNone(asks_mod.default_runner())
        with patch.dict(os.environ):
            os.environ.pop('TT_RUNNER_CLI')
            self.assertIsNone(asks_mod.default_runner())
        self.assertEqual(asks_mod.default_runner().cli_path, str(self.cli))

    def test_get_with_failing_runner_does_not_fail_the_page(self):
        self.state['fail'] = {'bot list': ['internal', 'runner is down']}
        self._write_state()
        srv = self._start_server()
        body = self._get(srv)
        self.assertFalse(body['runner_available'])
        self.assertEqual({a['kind'] for a in body['asks'] if a['kind'] != 'runner_gate'}, {'tt_task'})
        self.assertEqual(self._calls('bot item list'), [])

    def test_get_keeps_items_when_gates_or_one_bot_fail(self):
        self.state['fail'] = {'orchestration gate-list': ['run_required', 'not bound to a run']}
        self._write_state()
        srv = self._start_server()
        body = self._get(srv)
        self.assertTrue(body['runner_available'])
        self.assertFalse(body['gates_available'])
        self.assertIn('runner_item:413', self._by_id(body))
        self.assertFalse(any(a['kind'] == 'runner_gate' for a in body['asks']))

        self.state['fail'] = {'bot item list': ['internal', 'boom']}
        self._write_state()
        body = self._get(srv, refresh=True)
        self.assertTrue(body['runner_available'])
        self.assertTrue(body['partial'])
        self.assertIn('runner_gate:gate_ab12', self._by_id(body))
        self.assertIn('tt_task:alpha-1', self._by_id(body))  # its item is not listed now, so the task shows itself

    def test_get_is_bounded_when_the_runner_hangs(self):
        self.state['delay'] = {'bot item list': 20, 'orchestration gate-list': 20}
        self._write_state()
        srv = self._start_server()
        with patch.object(asks_mod, 'CMD_TIMEOUT_SEC', 0.6), patch.object(asks_mod, 'LIST_BUDGET_SEC', 1.2):
            started = time.monotonic()
            body = self._get(srv)
            took = time.monotonic() - started
        self.assertLess(took, 4.0)
        self.assertTrue(body['ok'])
        self.assertTrue(body['runner_available'])
        self.assertTrue(body['partial'])
        self.assertFalse(body['gates_available'])
        self.assertEqual({a['kind'] for a in body['asks']}, {'tt_task'})

    def test_get_on_a_database_without_ui_columns_still_answers(self):
        bare = ui_synth.new_db(self.folder.name, name='bare.sqlite3', migrated=False)
        body = asks_mod.list_blocked_asks(str(bare), runner=None)
        self.assertTrue(body['ok'])
        self.assertTrue(all(a['kind'] != 'tt_task' for a in body['asks']))

    # ------------------------------------------------------------ POST: origin / csrf

    def test_answer_requires_host_origin_and_csrf(self):
        srv = self._start_server()
        body = {'request_id': uuid.uuid4().hex, **self._item_answer()}
        path = '/api/office/blocked-asks/answer'
        cases = [
            dict(drop=('Origin',)),
            dict(origin='http://evil.example'),
            dict(origin=f'http://localhost:{srv.server_port}'),  # not the Host this request names
            dict(origin='null'),
            dict(drop=('X-CSRF-Token',)),
            dict(token='wrong-token'),
            dict(token=''),
            dict(host='evil.example:80'),
        ]
        for case in cases:
            status, _ = self._call(srv, 'POST', path, body, csrf=True, **case)
            self.assertEqual(status, 403, case)
        status, _ = self._call(srv, 'POST', path + '?x=1', body, csrf=True)
        self.assertEqual(status, 404)
        self.assertEqual(self._calls(), [])  # nothing was sent, nothing was even looked up
        status, ok = self._call(srv, 'POST', path, body, csrf=True)
        self.assertEqual(status, 200, ok)

    # ------------------------------------------------------------ POST: validation

    def test_answer_rejects_bad_identifiers_and_empty_answers(self):
        srv = self._start_server()
        bad = []
        for name in ('alpha bot', 'alpha/bot', 'alpha;bot', '-alpha', '--to', '', 'a' * 65, 'alpha\nbot', 'bot:alpha', None, 7):
            bad.append(self._item_answer(bot_name=name))
        for number in ('413', 413.0, 0, -1, True, None, 10 ** 10, [413]):
            bad.append(self._item_answer(item_number=number))
        for gate in ('gate ab', 'gate/ab', 'gate;ab', '-gate', '--id', '', 'g' * 97, 'gate\nab', None, 5):
            bad.append(dict(kind='runner_gate', ask_id=f'runner_gate:{gate}', gate_id=gate, answer_text='同意'))
        for task in ('', '-alpha-1', 'a b', 'a/b', None, 3, 'x' * 129):
            bad.append(dict(kind='tt_task', ask_id=f'tt_task:{task}', task_id=task, answer_text='同意'))
        bad.extend([
            self._item_answer(answer_text=''),
            self._item_answer(answer_text='   \n\t  '),
            self._item_answer(answer_text='   ', selected_option='  '),
            self._item_answer(answer_text=None),
            self._item_answer(answer_text=12),
            self._item_answer(answer_text='字' * 2001),
            self._item_answer(selected_option='選' * (asks_mod.MAX_OPTION_CHARS + 1)),
            self._item_answer(selected_option=['直接上線']),
            self._item_answer(kind='runner'),
            self._item_answer(kind=None),
            self._item_answer(ask_id='runner_item:999'),
            self._item_answer(ask_id=None),
            self._item_answer(extra_field='x'),
            self._item_answer(answer_text='api_key=' + 'abcdefgh12345678'),
        ])
        for body in bad:
            status, payload = self._answer(srv, **body)
            self.assertEqual(status, 400, (body, payload))
        for request_id in (None, '', 'short', 'has space 12345', '-leading-dash-1234', 'x' * 65, 'semi;colon;1234', 12345678):
            status, payload = self._call(srv, 'POST', '/api/office/blocked-asks/answer',
                                         {**self._item_answer(), 'request_id': request_id}, csrf=True)
            self.assertEqual(status, 400, (request_id, payload))
        status, _ = self._call(srv, 'POST', '/api/office/blocked-asks/answer', self._item_answer(), csrf=True)
        self.assertEqual(status, 400)  # request_id is required
        self.assertEqual(self._calls(), [])

        # Exactly 2000 characters and an option alone are both fine
        status, payload = self._answer(srv, **self._item_answer(answer_text='字' * 2000))
        self.assertEqual(status, 200, payload)
        status, payload = self._answer(srv, **self._item_answer(answer_text='', selected_option='先灰度 10%'))
        self.assertEqual(status, 200, payload)

    def test_answer_text_that_looks_like_flags_only_travels_on_stdin(self):
        srv = self._start_server()
        hostile = '--danger --to bot:someone-else\n-rf\n--body-file /etc/hosts'
        status, payload = self._answer(srv, **self._item_answer(answer_text=hostile, selected_option='--force'))
        self.assertEqual(status, 200, payload)
        call = self._calls('orchestration send')[0]
        self.assertEqual(call['argv'][:13], [
            'orchestration', 'send', '--to', 'bot:alpha-bot', '--item', '413', '--type', 'handoff',
            '--subject', 'Owner decision on item #413', '--body-file', '-', '--retry-request',
        ])
        self.assertEqual(call['argv'][14:], ['--from', 'sys:tt', '--json'])
        self.assertEqual(len(call['argv']), 17)
        self.assertFalse(any('danger' in part or 'force' in part or '/etc/hosts' in part for part in call['argv']))
        self.assertIn(hostile, call['stdin'])
        self.assertIn('Selected option: --force', call['stdin'])
        self.assertTrue(call['stdin'].startswith('Owner decision on item #413'))

        # A gate resolution is one argv element that starts with its own flag name, on one line, capped
        status, payload = self._answer(srv, kind='runner_gate', ask_id='runner_gate:gate_ab12', gate_id='gate_ab12',
                                       answer_text='--danger\n--id other\x00\x1b[0m ' + '長' * 3000)
        self.assertEqual(status, 400)  # over 2000 characters
        status, payload = self._answer(srv, kind='runner_gate', ask_id='runner_gate:gate_ab12', gate_id='gate_ab12',
                                       answer_text='--danger\n--id other\x00\x1b[0m', selected_option='--resolution=x')
        self.assertEqual(status, 200, payload)
        gate_call = self._calls('orchestration gate-resolve')[0]
        self.assertEqual(gate_call['argv'][:4], ['orchestration', 'gate-resolve', '--id', 'gate_ab12'])
        resolution = gate_call['argv'][4]
        self.assertTrue(resolution.startswith('--resolution=--resolution=x — --danger --id other'))
        self.assertLessEqual(len(resolution), len('--resolution=') + 2000)
        self.assertFalse(any(ord(ch) < 32 for ch in resolution))
        self.assertEqual(gate_call['argv'][5], '--retry-request')
        self.assertEqual(gate_call['argv'][7:], ['--from', 'sys:tt', '--json'])
        self.assertEqual(gate_call['stdin'], '')

    # ------------------------------------------------------------ POST: idempotency

    def test_answer_is_idempotent_per_request_id(self):
        srv = self._start_server()
        path = '/api/office/blocked-asks/answer'
        body = {'request_id': 'req-' + uuid.uuid4().hex, **self._item_answer()}
        status1, first = self._call(srv, 'POST', path, body, csrf=True)
        status2, second = self._call(srv, 'POST', path, body, csrf=True)
        self.assertEqual((status1, status2), (200, 200))
        self.assertEqual(len(self._calls('orchestration send')), 1)  # the bot was woken once
        self.assertEqual(second['message_id'], first['message_id'])
        self.assertEqual(second['answered_at'], first['answered_at'])
        self.assertTrue(second['replayed'])
        self.assertNotIn('replayed', first)
        sent = self._calls('orchestration send')[0]['argv']
        self.assertEqual(sent[sent.index('--retry-request') + 1], asks_mod._retry_request_uuid(body['request_id']))
        self.assertEqual(sent[sent.index('--from') + 1], 'sys:tt')

        # The same id with a different answer is a conflict, not a second delivery
        status3, third = self._call(srv, 'POST', path, {**body, 'answer_text': '改用另一個方案'}, csrf=True)
        self.assertEqual(status3, 409, third)
        self.assertEqual(len(self._calls('orchestration send')), 1)

        # A fresh id sends again
        status4, _ = self._call(srv, 'POST', path, {**body, 'request_id': 'req-' + uuid.uuid4().hex}, csrf=True)
        self.assertEqual(status4, 200)
        self.assertEqual(len(self._calls('orchestration send')), 2)

    def test_answer_concurrent_duplicates_send_once(self):
        self.state['delay'] = {'orchestration send': 0.6}
        self._write_state()
        srv = self._start_server()
        body = {'request_id': 'req-' + uuid.uuid4().hex, **self._item_answer()}
        results = []

        def post():
            results.append(self._call(srv, 'POST', '/api/office/blocked-asks/answer', body, csrf=True))

        threads = [threading.Thread(target=post) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(20)
        self.assertEqual([status for status, _ in results], [200] * 4)
        self.assertEqual(len(self._calls('orchestration send')), 1)
        self.assertEqual(len({payload['message_id'] for _, payload in results}), 1)
        self.assertEqual(sum(1 for _, payload in results if payload.get('replayed')), 3)

    def test_answer_failure_is_reported_and_can_be_retried(self):
        leaked = '/' + 'Users/someone/.config/runner/secret.json'
        fake_tok = 'token=' + 'abcd1234efgh'
        self.state['fail'] = {'orchestration send': ['delivery_failed', f'cannot reach bot, see {leaked} {fake_tok}']}
        self._write_state()
        srv = self._start_server()
        path = '/api/office/blocked-asks/answer'
        body = {'request_id': 'req-' + uuid.uuid4().hex, **self._item_answer()}
        status, payload = self._call(srv, 'POST', path, body, csrf=True)
        self.assertEqual(status, 502, payload)
        self.assertFalse(payload['ok'])
        self.assertEqual(payload['code'], 'runner_failed')
        self.assertIn('delivery_failed', payload['detail'])
        self.assertNotIn('someone', json.dumps(payload, ensure_ascii=False))
        self.assertNotIn('abcd1234efgh', json.dumps(payload, ensure_ascii=False))
        self.assertLessEqual(len(payload['detail']), 200)
        self.assertIn('runner_item:413', self._by_id(self._get(srv, refresh=True)))  # still waiting for an answer

        # The failure was not remembered: the same request id goes out again once the runner is back
        self.state.pop('fail')
        self._write_state()
        status, payload = self._call(srv, 'POST', path, body, csrf=True)
        self.assertEqual(status, 200, payload)
        self.assertNotIn('replayed', payload)
        self.assertEqual(len(self._calls('orchestration send')), 2)

        self.state['delay'] = {'orchestration gate-resolve': 5}
        self._write_state()
        with patch.object(asks_mod, 'SEND_TIMEOUT_SEC', 0.5):
            status, payload = self._answer(srv, kind='runner_gate', ask_id='runner_gate:gate_ab12',
                                           gate_id='gate_ab12', answer_text='同意')
        self.assertEqual((status, payload['code']), (502, 'runner_timeout'))

    def test_answer_without_runner_is_503_for_runner_kinds(self):
        srv = self._start_server()
        with patch.dict(os.environ):
            os.environ.pop('TT_RUNNER_CLI')
            status, payload = self._answer(srv, **self._item_answer())
            self.assertEqual((status, payload['code']), (503, 'runner_unavailable'))
            status, payload = self._answer(srv, kind='runner_gate', ask_id='runner_gate:gate_ab12',
                                           gate_id='gate_ab12', answer_text='同意')
            self.assertEqual(status, 503)
            # A local task needs no runner
            status, payload = self._answer(srv, kind='tt_task', ask_id='tt_task:gamma-1', task_id='gamma-1',
                                           answer_text='保留 90 天')
            self.assertEqual(status, 200, payload)
        self.assertEqual(self._calls(), [])

    # ------------------------------------------------------------ POST: the three kinds

    def test_answer_for_a_listed_item_cannot_be_routed_to_another_bot(self):
        srv = self._start_server()
        self.assertEqual(self._by_id(self._get(srv))['runner_item:413']['bot_name'], 'alpha-bot')
        status, payload = self._answer(srv, **self._item_answer(bot_name='beta-bot'))
        self.assertEqual((status, payload['code']), (409, 'ask_changed'), payload)
        self.assertEqual(self._calls('orchestration send'), [])
        status, payload = self._answer(srv, **self._item_answer())  # the asker the page showed still gets it
        self.assertEqual((status, payload['delivery']), (200, 'dispatched'), payload)
        self.assertEqual(len(self._calls('orchestration send')), 1)

    def test_answer_runner_item_wakes_the_bot_and_refreshes_the_list(self):
        srv = self._start_server()
        self.assertIn('runner_item:413', self._by_id(self._get(srv)))
        self.assertTrue(self._get(srv)['cached'])

        request_id = str(uuid.uuid4())
        status, payload = self._call(srv, 'POST', '/api/office/blocked-asks/answer', {
            'request_id': request_id, 'kind': 'runner_item', 'ask_id': 'runner_item:413', 'bot_name': 'alpha-bot',
            'item_number': 413, 'selected_option': '先灰度 10%', 'answer_text': '週五前完成\n有問題先停',
        }, csrf=True)
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload['ok'], True)
        self.assertEqual(payload['ask_id'], 'runner_item:413')
        self.assertEqual(payload['delivery'], 'dispatched')
        self.assertEqual(payload['message_id'], 'msg_1')
        self.assertEqual(payload['bot_name'], 'alpha-bot')
        self.assertAlmostEqual(payload['answered_at'], int(time.time()), delta=5)

        call = self._calls('orchestration send')[0]
        self.assertEqual(call['argv'], [
            'orchestration', 'send', '--to', 'bot:alpha-bot', '--item', '413', '--type', 'handoff',
            '--subject', 'Owner decision on item #413', '--body-file', '-', '--retry-request', request_id,
            '--from', 'sys:tt', '--json',
        ])
        self.assertEqual(call['stdin'], '\n'.join([
            'Owner decision on item #413 (answered in the tt office).',
            'Question ref: ev413',
            '',
            'Selected option: 先灰度 10%',
            'Owner answer:',
            '週五前完成',
            '有問題先停',
            '',
            'Please continue from this decision.',
            '',
        ]))
        self.assertEqual(call['session_env'], [])

        # The cache was dropped; the runner still lists the item, but an answered question is not offered twice
        after = self._get(srv)
        self.assertFalse(after['cached'])
        self.assertNotIn('runner_item:413', self._by_id(after))
        self.assertGreaterEqual(after['answered_recent'], 1)
        self.assertNotIn('tt_task:alpha-1', self._by_id(after))  # its linked task is the same matter: answered too

        self.state['items']['alpha-bot'] = []
        self._write_state()
        self.assertNotIn('tt_task:alpha-1', self._by_id(self._get(srv, refresh=True)))

        # A new question on the same item (new event id) is a new ask
        self.state['items']['alpha-bot'] = [item(413, 'alpha-bot', question={
            'eventId': 'ev413b', 'gist': '第二個問題', 'text': '那回滾門檻呢？', 'decisions': []})]
        self._write_state()
        again = self._by_id(self._get(srv, refresh=True))
        self.assertIn('runner_item:413', again)
        self.assertEqual(again['runner_item:413']['question'], '那回滾門檻呢？')
        self.assertEqual(again['runner_item:413']['options'], [])

    def test_answer_before_any_listing_hides_only_the_question_that_was_answered(self):
        srv = self._start_server()  # nothing listed yet (e.g. right after a restart)
        status, payload = self._answer(srv, **self._item_answer())
        self.assertEqual((status, payload['delivery']), (200, 'dispatched'), payload)
        self.assertNotIn('Question ref', self._calls('orchestration send')[0]['stdin'])
        self.assertNotIn('runner_item:413', self._by_id(self._get(srv)))  # still listed by the runner, already answered
        self.state['items']['alpha-bot'] = [item(413, 'alpha-bot', question={
            'eventId': 'ev413b', 'gist': '第二個問題', 'text': '那回滾門檻呢？', 'decisions': []})]
        self._write_state()
        self.assertIn('runner_item:413', self._by_id(self._get(srv, refresh=True)))  # a new question is a new ask

    def test_answer_runner_gate_resolves_it(self):
        srv = self._start_server()
        self._get(srv)
        request_id = str(uuid.uuid4())
        status, payload = self._call(srv, 'POST', '/api/office/blocked-asks/answer', {
            'request_id': request_id, 'kind': 'runner_gate', 'ask_id': 'runner_gate:gate_ab12',
            'gate_id': 'gate_ab12', 'selected_option': '合併', 'answer_text': '合併後記得通知',
        }, csrf=True)
        self.assertEqual(status, 200, payload)
        self.assertEqual((payload['delivery'], payload['kind'], payload['bot_name']), ('dispatched', 'runner_gate', 'alpha-bot'))
        call = self._calls('orchestration gate-resolve')[0]
        self.assertEqual(call['argv'], [
            'orchestration', 'gate-resolve', '--id', 'gate_ab12', '--resolution=合併 — 合併後記得通知',
            '--retry-request', request_id, '--from', 'sys:tt', '--json',
        ])
        self.assertEqual(call['stdin'], '')
        self.assertEqual(call['session_env'], [])
        after = self._get(srv)
        self.assertFalse(after['cached'])
        self.assertNotIn('runner_gate:gate_ab12', self._by_id(after))

    def test_answer_tt_task_records_the_reply_and_uses_the_relay(self):
        self.relay_path.write_text(json.dumps({
            'default': {'mode': 'cli', 'command': [str(self.relay_cli), '{task_id}', '{project}', '{role}', '{message}']},
        }), encoding='utf-8')
        srv = self._start_server()
        self.assertIn('tt_task:gamma-1', self._by_id(self._get(srv)))
        request_id = 'req-' + uuid.uuid4().hex
        body = {'request_id': request_id, 'kind': 'tt_task', 'ask_id': 'tt_task:gamma-1', 'task_id': 'gamma-1',
                'answer_text': '--danger 保留 90 天\n到期自動清除'}
        path = '/api/office/blocked-asks/answer'
        status, payload = self._call(srv, 'POST', path, body, csrf=True)
        self.assertEqual(status, 200, payload)
        self.assertEqual((payload['ask_id'], payload['kind'], payload['task_id'], payload['project']),
                         ('tt_task:gamma-1', 'tt_task', 'gamma-1', 'gamma'))
        self.assertEqual(payload['delivery'], 'dispatched')
        self.assertEqual(payload['relay']['mode'], 'cli')
        self.assertEqual(payload['relay']['status'], 'queued')  # handed to the relay thread, result recorded later
        self.assertIsNone(payload['message_id'])

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        events = db.execute("SELECT * FROM event WHERE task_id='gamma-1' AND kind='owner_answer'").fetchall()
        self.assertEqual(len(events), 1)
        self.assertEqual((events[0]['source'], events[0]['event_key']), ('ui', f'owner_answer:{request_id}'))
        self.assertEqual(events[0]['evidence_ref'], '老闆回覆：--danger 保留 90 天 到期自動清除')
        task = db.execute("SELECT state, ui_rev FROM task WHERE id='gamma-1'").fetchone()
        self.assertEqual((task['state'], task['ui_rev']), ('decision', 1))  # the reply does not move the task itself

        relay_log = self.runner_dir / 'relay.jsonl'
        for _ in range(100):
            if relay_log.exists():
                break
            time.sleep(0.05)
        relay_argv = json.loads(relay_log.read_text(encoding='utf-8').splitlines()[0])['argv']
        self.assertEqual(relay_argv[:3], ['gamma-1', 'gamma', 'spec'])
        self.assertEqual(relay_argv[3], '老闆回覆：--danger 保留 90 天 到期自動清除')  # never an argv that starts with "-"

        # Answered: off the list until the task itself moves on
        after = self._get(srv)
        self.assertFalse(after['cached'])
        self.assertNotIn('tt_task:gamma-1', self._by_id(after))
        self.assertIn('tt_task:gamma-2', self._by_id(after))
        self.assertEqual(self._calls('orchestration send'), [])  # a local task never goes through the runner

        # Replay (same id, even after the in-memory table is gone): one event, no second relay
        asks_mod.reset_state()
        status, replay = self._call(srv, 'POST', path, body, csrf=True)
        self.assertEqual(status, 200, replay)
        self.assertTrue(replay['replayed'])
        self.assertEqual(db.execute("SELECT count(*) FROM event WHERE kind='owner_answer'").fetchone()[0], 1)
        self.assertEqual(db.execute("SELECT ui_rev FROM task WHERE id='gamma-1'").fetchone()[0], 1)
        time.sleep(0.3)
        self.assertEqual(len(relay_log.read_text(encoding='utf-8').splitlines()), 1)

        # The task changed afterwards (the bot came back with something new): it asks again
        db.execute("UPDATE task SET last_at=? WHERE id='gamma-1'", (int(time.time()) + 5,))
        db.commit()
        db.close()
        self.assertIn('tt_task:gamma-1', self._by_id(self._get(srv, refresh=True)))

    def test_answer_tt_task_without_a_wake_route_is_recorded_only(self):
        self.relay_path.write_text(json.dumps({'default': {'mode': 'none'}}), encoding='utf-8')
        srv = self._start_server()
        status, payload = self._answer(srv, kind='tt_task', ask_id='tt_task:gamma-2', task_id='gamma-2',
                                       selected_option='', answer_text='上限 5 萬')
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload['delivery'], 'recorded')  # honest: written down, nobody was woken
        self.assertEqual(payload['relay']['status'], 'task_only')
        self.assertEqual(payload['bot_name'], '')

        status, payload = self._answer(srv, kind='tt_task', ask_id='tt_task:nope-1', task_id='nope-1', answer_text='x')
        self.assertEqual(status, 404, payload)
        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(db, 'gamma-9', 'gamma', 'closed', self.now)
        db.commit()
        db.close()
        status, payload = self._answer(srv, kind='tt_task', ask_id='tt_task:gamma-9', task_id='gamma-9', answer_text='x')
        self.assertEqual(status, 409, payload)
        status, payload = self._answer(srv, kind='tt_task', ask_id='tt_task:gamma-2', task_id='gamma-2',
                                       answer_text='寄到 ' + 'someone' + '@' + 'example.invalid')
        self.assertEqual((status, payload['code']), (400, 'sensitive'))  # stored text goes through the store's scan

    def test_answer_paused_bot_item_is_refused_without_calling_runner_send(self):
        srv = self._start_server()
        body = self._get(srv)
        parked = self._by_id(body)['runner_item:900']
        self.assertTrue(parked['bot_paused'])
        self.assertFalse(parked['can_answer'])
        self.assertFalse(parked['approval'])

        status, payload = self._answer(
            srv,
            kind='runner_item',
            ask_id='runner_item:900',
            bot_name='paused-bot',
            item_number=900,
            selected_option='',
            answer_text='用推薦處理',
        )
        self.assertEqual(status, 409, payload)
        self.assertEqual(payload['code'], 'bot_paused')
        self.assertIn('暫停', payload['message'])
        self.assertEqual(self._calls('orchestration send'), [])


if __name__ == '__main__':
    unittest.main()
