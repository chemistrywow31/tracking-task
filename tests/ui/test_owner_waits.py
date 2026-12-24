"""Tests for "who is waiting on the owner": sessions parked on a prompt, from the hook to the one list.

Everything runs offline in a temp directory: a synthetic ledger, the fake runner CLI of
test_blocked_asks_api.py injected through TT_RUNNER_CLI, and hook events written through
``tt.ops.hook_ping`` exactly as a coding tool's hook would write them.

Hook side (``tt hook-ping``)
- a permission request / question / input prompt opens one wait row per session; a second event for the same
  prompt refreshes it; the next heartbeat of any kind ends it, even inside the tool_use throttle window
- a Notification is read from its payload (a prompt, the idle prompt, or nothing at all)
- the question event wired on every tool only counts for a question tool
- only the tool's name is kept, never what it was asked to run; no hook prints anything for a wait
- a parked session is not an active worker; its task session is parked and un-parked with it

List side (GET /api/office/blocked-asks)
- runner workers parked on a prompt (state, wait verdict, live terminal), ghosts of dead terminals left out
- coding-tool waits with proof of life (process alive / time window), read fresh past the runner cache
- one session, one entry: paired by pane, dropped when the runner saw the pane working, folded by worktree
- bots on a paired server: queried and answered there, numbered apart from the local ones
- review tasks only when they wait on the owner; one count for every badge
- POST .../dismiss and .../locate: guarded like every other write, and neither approves anything
"""
import hashlib
import http.client
import io
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import ui_synth
from test_blocked_asks_api import FAKE_RUNNER, item
from test_hook_ping import _SseClient
from ttenv import FIXTURES, load

from tt.ops import hook_ping
from tt.ui import blocked_asks as asks_mod
from tt.ui import events as events_mod
from tt.ui import projects as projects_mod
from tt.ui import sense as sense_mod

SERVER = load('server')
EVENTS = vars(events_mod)
PROJECTS = vars(projects_mod)
MIGRATE = load('migrate')

SECRET_COMMAND = 'deploy --password PRIVATE-COMMAND-TEXT'


def agent(pane, state, **extra):
    """One agent of a runner worker row, shaped like the runner's own JSON."""
    ms = int(time.time() * 1000)
    row = {
        'paneKey': pane, 'address': 'term_' + pane, 'orcaSessionId': 'sess-' + pane, 'state': state,
        'agentType': 'claude', 'taskTitle': '重構登入流程', 'conversationName': '', 'lastAssistantMessage': '需要你確認才能繼續',
        'toolName': 'Bash', 'toolInput': {'command': SECRET_COMMAND},
        'stateStartedAt': ms - 90000, 'updatedAt': ms - 30000,
    }
    row.update(extra)
    return row


def worker(name, agents, **extra):
    row = {'path': '/srv/work/' + name, 'displayName': name, 'repo': 'alpha', 'bot': 'alpha-bot',
           'hostId': 'local', 'isArchived': False, 'terminalVerdict': 'live', 'agents': agents}
    row.update(extra)
    return row


def worker_ask_id(pane):
    return 'runner_worker:' + hashlib.sha256(hook_ping.pane_ref(pane).encode()).hexdigest()[:16]


def dead_pid():
    """A process id that named a process a moment ago and names none now."""
    proc = subprocess.Popen([sys.executable, '-c', 'pass'])
    proc.wait()
    return proc.pid


class _Base(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-owner-waits-test-')
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.db_path = ui_synth.new_db(self.folder.name, name='tasks.sqlite3', migrated=True)
        PROJECTS['apply_004'](self.db_path)
        MIGRATE['ensure_req_groups'](self.db_path)
        MIGRATE['ensure_ai_native'](self.db_path)
        self.hub_path = self.root / 'hub.sqlite3'
        self.now = int(time.time())

    def _worktree(self, project, name):
        path = self.root / 'workspaces' / project / name
        path.mkdir(parents=True, exist_ok=True)
        return str(path)

    def _beat(self, event, session, cwd, runtime='claude', at=None, **extra):
        return hook_ping.record_heartbeat(
            runtime=runtime, event=event, cwd=cwd, session_id=session, db_path=str(self.db_path),
            now=self.now if at is None else at, **extra)

    def _rows(self, session=None):
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        try:
            sql = 'SELECT * FROM hook_delivery'
            args = ()
            if session:
                sql, args = sql + ' WHERE external_session_id = ?', (session,)
            return [dict(r) for r in db.execute(sql + ' ORDER BY rowid', args).fetchall()]
        finally:
            db.close()

    def _add_task(self, tid, project, state, **values):
        db = sqlite3.connect(self.db_path)
        try:
            ui_synth.add_task(db, tid, project, state, self.now, **values)
            db.commit()
        finally:
            db.close()


class OwnerWaitHookTests(_Base):
    def test_a_prompt_opens_one_wait_and_the_next_tool_use_ends_it_inside_the_throttle_window(self):
        cwd = self._worktree('alpha', 'alpha-dev-1')
        self.assertEqual(self._beat('session_start', 's1', cwd)['action'], 'written')
        opened = self._beat('PermissionRequest', 's1', cwd, at=self.now + 5, wait_tool='Bash', agent_pid=4242,
                            pane_key='pane-a')
        self.assertEqual((opened['action'], opened['event']), ('written', 'wait_permission'))
        # The notification for the same prompt a few seconds later refreshes the row; it does not add a second
        again = self._beat('wait_permission', 's1', cwd, at=self.now + 9, wait_tool='Edit', agent_pid=5555)
        self.assertEqual(again['action'], 'written')

        rows = self._rows('claude:s1')
        self.assertEqual([r['canonical_event'] for r in rows], ['heartbeat_active', 'owner_wait.permission'])
        wait = rows[1]
        self.assertEqual((wait['occurred_at'], wait['seen_at']), (self.now + 5, self.now + 9))
        self.assertEqual(hook_ping.decode_wait_meta(wait['run_id']),
                         {'pid': 4242, 'tool': 'Bash', 'pane': hook_ping.pane_ref('pane-a')})
        self.assertEqual((wait['harness'], wait['raw_event'], wait['detail_code']), ('claude', 'alpha-dev-1', 'alpha:dev'))

        # Parked on a prompt is not "working": the session leaves the live worker list while it waits
        self.assertEqual(sense_mod.read_direct_sessions(self.db_path, now=self.now + 9), [])

        # The tool ran: 5 s after the wait began and well inside the 15 s tool_use throttle, yet it is written
        resumed = self._beat('PostToolUse', 's1', cwd, at=self.now + 10)
        self.assertEqual((resumed['action'], resumed['cleared_wait']), ('written', True))
        self.assertEqual([r['canonical_event'] for r in self._rows('claude:s1')],
                         ['heartbeat_active', 'owner_wait.permission', 'heartbeat_active'])
        self.assertEqual(len(sense_mod.read_direct_sessions(self.db_path, now=self.now + 11)), 1)
        # With nothing left to clear the throttle is back
        self.assertEqual(self._beat('PostToolUse', 's1', cwd, at=self.now + 12)['action'], 'throttled')

    def test_every_later_heartbeat_ends_the_wait(self):
        cwd = self._worktree('alpha', 'alpha-dev-2')
        for index, event in enumerate(('UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SessionEnd',
                                       'StopFailure', 'Interrupt', 'post_commit')):
            session = f's-{index}'
            self._beat('wait_question', session, cwd, at=self.now + 1, wait_tool='AskUserQuestion')
            self.assertEqual(self._rows(f'claude:{session}')[-1]['canonical_event'], 'owner_wait.question', event)
            done = self._beat(event, session, cwd, at=self.now + 2)
            self.assertEqual(done['action'], 'written', event)
            self.assertTrue(done['cleared_wait'], event)
            self.assertTrue(self._rows(f'claude:{session}')[-1]['canonical_event'].startswith('heartbeat_'), event)

    def test_a_task_session_is_parked_with_its_wait_and_released_with_it(self):
        self._add_task('alpha-1', 'alpha', 'running')
        cwd = self._worktree('alpha', 'alpha-dev-3')

        def state():
            db = sqlite3.connect(self.db_path)
            try:
                return db.execute("SELECT state, ended_at FROM harness_session WHERE session_key='claude:s1'").fetchone()
            finally:
                db.close()

        self._beat('session_start', 's1', cwd)
        self.assertEqual(state(), ('active', None))
        self._beat('wait_input', 's1', cwd, at=self.now + 3)
        self.assertEqual(state(), ('blocked', None))
        self._beat('tool_use', 's1', cwd, at=self.now + 4)
        self.assertEqual(state(), ('active', None))
        self._beat('wait_permission', 's1', cwd, at=self.now + 6)
        self._beat('stop', 's1', cwd, at=self.now + 7)
        self.assertEqual(state(), ('idle', self.now + 7))

    def test_main_reads_what_kind_of_prompt_it_is_from_the_payload(self):
        cwd = self._worktree('alpha', 'alpha-dev-4')

        def run(session, argv_event, payload, runtime='claude'):
            out = io.StringIO()
            argv = ['--runtime', runtime, '--db', str(self.db_path), '--cwd', cwd]
            if argv_event:
                argv += ['--event', argv_event]
            body = dict(payload, session_id=session)
            with patch.dict(os.environ, {'TT_AGENT_PID': '4242', 'TT_PANE_KEY': 'pane-main'}):
                self.assertEqual(hook_ping.main(argv, stdin=io.StringIO(json.dumps(body)), stdout=out), 0)
            rows = self._rows(f'{runtime}:{session}')
            return (rows[-1]['canonical_event'] if rows else None), out.getvalue()

        command = {'tool_name': 'Bash', 'tool_input': {'command': SECRET_COMMAND}}
        cases = [
            ('PermissionRequest', dict(command), 'owner_wait.permission'),
            ('permission_request', dict(command), 'owner_wait.permission'),
            (None, dict(command, hook_event_name='PermissionRequest'), 'owner_wait.permission'),
            ('Notification', {'notification_type': 'permission_prompt', 'message': SECRET_COMMAND}, 'owner_wait.permission'),
            ('Notification', {'notification_type': 'elicitation_dialog'}, 'owner_wait.input'),
            ('Notification', {'notification_type': 'idle_prompt'}, 'heartbeat_idle'),
            ('Notification', {'notification_type': 'auth_success'}, None),
            ('Notification', {}, None),
            ('question', {'tool_name': 'AskUserQuestion'}, 'owner_wait.question'),
            ('question', {'tool_name': 'request_user_input'}, 'owner_wait.question'),
            # Wired on every tool by mistake: an ordinary tool is ordinary work, never a wait
            ('question', dict(command), 'heartbeat_active'),
        ]
        for index, (event, payload, expected) in enumerate(cases):
            got, printed = run(f'm-{index}', event, payload)
            self.assertEqual(got, expected, (event, payload))
            self.assertEqual(printed, '', 'a wait hook must not print: its output could be read as a decision')
        for runtime in ('codex', 'grok'):
            got, printed = run('m-rt', 'PermissionRequest', dict(command), runtime=runtime)
            self.assertEqual((got, printed), ('owner_wait.permission', ''))

        # What the tool was asked to run never reaches the ledger: only its name does
        dump = json.dumps(self._rows(), ensure_ascii=False)
        self.assertNotIn('PRIVATE-COMMAND-TEXT', dump)
        self.assertNotIn('--password', dump)
        first = self._rows('claude:m-0')[0]
        self.assertEqual(hook_ping.decode_wait_meta(first['run_id']),
                         {'pid': 4242, 'tool': 'Bash', 'pane': hook_ping.pane_ref('pane-main')})
        self.assertNotIn('pane-main', dump)  # the pane is kept as a fingerprint, not by its key

    def test_wait_meta_round_trip_and_junk(self):
        ref = hook_ping.pane_ref('some pane key')
        self.assertRegex(ref, r'^[0-9a-f]{12}$')
        self.assertEqual(hook_ping.pane_ref(''), '')
        meta = hook_ping.encode_wait_meta(4242, 'mcp__files__write file; rm', ref)
        self.assertEqual(hook_ping.decode_wait_meta(meta), {'pid': 4242, 'tool': 'mcp__files__write_file_rm', 'pane': ref})
        self.assertIsNone(hook_ping.encode_wait_meta(None, '', ''))
        self.assertIsNone(hook_ping.encode_wait_meta(1, None, 'not-a-ref'))
        self.assertEqual(hook_ping.encode_wait_meta(True, 'Bash'), 'tool=Bash')
        self.assertLessEqual(len(hook_ping.encode_wait_meta(99, 'x' * 500, ref)), 128)
        for junk in (None, '', 'pid=abc', 'pid=1', 'tool=a b', 'pane=XYZ', ';;;', 'pid', 'pid=7;tool=;pane='):
            self.assertIn(hook_ping.decode_wait_meta(junk), ({}, {'pid': 7}), junk)
        self.assertTrue(hook_ping.is_question_tool('AskUserQuestion'))
        self.assertTrue(hook_ping.is_question_tool('request_user_input'))
        self.assertFalse(hook_ping.is_question_tool('Bash'))
        self.assertEqual(hook_ping.resolve_notification_event('PERMISSION_PROMPT'), 'wait_permission')
        self.assertEqual(hook_ping.resolve_notification_event('idle_prompt'), 'stop')
        self.assertIsNone(hook_ping.resolve_notification_event('anything-else'))

    def test_the_parked_process_is_the_nearest_ancestor_that_is_not_a_shell(self):
        tree = {100: (90, 'zsh'), 90: (80, 'sh'), 80: (70, 'claude'), 70: (1, 'launcher')}
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('TT_AGENT_PID', None)
            with patch.object(hook_ping, '_process_parent', side_effect=lambda pid: tree.get(pid)):
                self.assertEqual(hook_ping.resolve_agent_pid(100), 80)
                self.assertEqual(hook_ping.resolve_agent_pid(80), 80)
                self.assertIsNone(hook_ping.resolve_agent_pid(555))  # a process we cannot read
            shells = {pid: (pid - 1, 'bash') for pid in range(2, 50)}
            with patch.object(hook_ping, '_process_parent', side_effect=lambda pid: shells.get(pid)):
                self.assertIsNone(hook_ping.resolve_agent_pid(40))  # bounded walk, never the whole tree
            # The real process table: this test process is its own nearest non-shell ancestor
            self.assertEqual(hook_ping.resolve_agent_pid(os.getpid()), os.getpid())
            with patch.dict(os.environ, {'TT_AGENT_PID': '31337'}):
                self.assertEqual(hook_ping.resolve_agent_pid(100), 31337)

    def test_a_wait_nobody_ended_is_pruned_with_the_old_heartbeats(self):
        cwd = self._worktree('alpha', 'alpha-dev-5')
        self._beat('wait_permission', 'old', cwd, at=self.now - hook_ping.PRUNE_AGE_SEC - 60)
        self.assertEqual(len(self._rows('claude:old')), 1)
        self._beat('session_start', 'new', cwd)
        self.assertEqual(self._rows('claude:old'), [])

    def test_a_bare_notification_or_an_unknown_wait_kind_records_nothing(self):
        cwd = self._worktree('alpha', 'alpha-dev-6')
        self.assertEqual(self._beat('notification', 's1', cwd)['action'], 'noop')
        self.assertEqual(self._rows(), [])
        # An event nobody knows is still an ordinary heartbeat, as before
        self.assertEqual(self._beat('SomethingNew', 's1', cwd)['event'], 'tool_use')

    def test_a_wait_and_its_end_are_pushed_to_the_page(self):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.hub_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](srv.database, srv.stop_event, tick=0.05, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        client = _SseClient(srv.server_port, timeout=3)
        self.addCleanup(client.close)
        hello = client.frame()
        rev0 = json.loads(hello[2][len('data: '):])['rev']
        cwd = self._worktree('alpha', 'alpha-dev-7')

        seen = []
        for event in ('session_start', 'wait_permission', 'tool_use'):
            self._beat(event, 's1', cwd, at=int(time.time()))
            frame = client.frame()
            self.assertEqual(frame[0], 'event: sense', event)
            data = json.loads(frame[1][len('data: '):])
            self.assertEqual(data['rev'], rev0, 'a wait is live state: the content revision does not move')
            seen.append(data['sense_rev'])
        self.assertEqual(len(set(seen)), 3)


class OwnerWaitsApiTests(_Base):
    def setUp(self):
        super().setUp()
        self.runner_dir = self.root / 'runner'
        self.runner_dir.mkdir()
        self.cli = self.runner_dir / 'fake-runner'
        self.cli.write_text(f'#!{sys.executable}\n{FAKE_RUNNER}', encoding='utf-8')
        self.cli.chmod(self.cli.stat().st_mode | stat.S_IXUSR)
        self.state = {'bots': [{'id': 'b1', 'name': 'alpha-bot', 'paused': False}], 'items': {}, 'gates': [],
                      'worktrees': []}
        self._write_state()
        env = patch.dict(os.environ, {'TT_RUNNER_CLI': str(self.cli)})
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
        srv.office_relay_path = str(self.root / 'relay.json')
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](srv.database, srv.stop_event, tick=0.05, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False, origin=None, token=None):
        host = f'127.0.0.1:{srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({'Origin': origin if origin is not None else 'http://' + host,
                            'X-CSRF-Token': token if token is not None else srv.csrf,
                            'Content-Type': 'application/json'})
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

    def _post(self, srv, action, **fields):
        body = {'request_id': uuid.uuid4().hex, **fields}
        return self._call(srv, 'POST', '/api/office/blocked-asks/' + action, body, csrf=True)

    @staticmethod
    def _by_id(payload):
        return {a['ask_id']: a for a in payload['asks']}

    # ------------------------------------------------------------ source C: runner workers

    def test_runner_workers_parked_on_a_prompt_are_listed_and_ghosts_are_not(self):
        since_ms = (self.now - 300) * 1000
        self.state['worktrees'] = [
            worker('alpha-dev-1', [agent('pane-approval', 'blocked', hasLivePty=True,
                                         agentWait={'source': 'hook', 'reason': 'agent-approval-prompt', 'since': since_ms})]),
            worker('alpha-dev-2', [agent('pane-question', 'waiting', hasLivePty=True, agentType='codex',
                                         toolName='request_user_input')]),
            # The runner read a prompt off the screen although the state had already moved on
            worker('alpha-dev-3', [agent('pane-screen', 'done', hasLivePty=True,
                                         agentWait={'source': 'prompt-text', 'reason': 'agent-trust-workspace'})]),
            # A chat the runner hosts itself has no terminal to be alive; its state is all there is
            worker('alpha-dev-4', [agent('pane-chat', 'blocked', structuredHostOwned=True)]),
            # Ghosts: the last state of a terminal that is gone, an archived workspace, a pane found working
            worker('alpha-dev-5', [agent('pane-dead', 'blocked')], terminalVerdict='none'),
            worker('alpha-dev-6', [agent('pane-archived', 'blocked', hasLivePty=True)], isArchived=True),
            worker('alpha-dev-7', [agent('pane-working', 'working', hasLivePty=True, agentWait=None),
                                   agent('pane-finished', 'done', hasLivePty=True, agentWait=None)]),
            worker('alpha-dev-8', [agent('', 'blocked', hasLivePty=True), 'not-an-agent']),
            'not-a-row',
        ]
        self._write_state()
        self._add_task('alpha-1', 'alpha', 'running')
        srv = self._start_server()
        body = self._get(srv)
        self.assertTrue(body['workers_available'])
        asks = self._by_id(body)
        self.assertEqual(set(asks), {worker_ask_id(p) for p in ('pane-approval', 'pane-question', 'pane-screen', 'pane-chat')})

        one = asks[worker_ask_id('pane-approval')]
        self.assertEqual((one['kind'], one['source'], one['can_answer'], one['approval']),
                         ('runner_worker', 'runner_worker', False, True))
        self.assertEqual((one['harness'], one['worktree'], one['repo'], one['bot_name'], one['host']),
                         ('claude', 'alpha-dev-1', 'alpha', 'alpha-bot', 'local'))
        self.assertEqual((one['wait_kind'], one['tool'], one['evidence'], one['terminal']),
                         ('permission', 'Bash', 'hook', 'term_pane-approval'))
        self.assertEqual(one['waiting_since'], self.now - 300)  # the runner's own "since", milliseconds -> seconds
        self.assertEqual(one['title'], '重構登入流程')
        self.assertIn('等你批准', one['context'])
        self.assertIn('agent-approval-prompt', one['context'])
        self.assertEqual(one['project'], 'alpha')  # the bot / repository names exactly one open project
        self.assertEqual(one['options'], [])

        asked = asks[worker_ask_id('pane-question')]
        self.assertEqual((asked['wait_kind'], asked['harness'], asked['evidence']), ('question', 'codex', 'state'))
        self.assertAlmostEqual(asked['waiting_since'], self.now - 90, delta=3)  # when the state began
        self.assertEqual(asks[worker_ask_id('pane-screen')]['evidence'], 'prompt-text')
        self.assertEqual(asks[worker_ask_id('pane-chat')]['evidence'], 'state')

        # The page gets the tool's name, never what it was asked to run, the pane key or a local path
        dump = json.dumps(body, ensure_ascii=False)
        for private in ('PRIVATE-COMMAND-TEXT', 'pane-approval"', '/srv/work', 'sess-pane'):
            self.assertNotIn(private, dump.replace('term_pane-approval', ''))
        self.assertTrue(all('pane' not in a for a in body['asks']))
        self.assertEqual(body['counts'], {'total': 4, 'by_source': {'runner_worker': 4},
                                          'oldest_since': self.now - 300, 'listed': 4})
        self.assertEqual(self._calls('worktree ps')[0]['argv'],
                         ['worktree', 'ps', '--agent-wait', '--since', '7d', '--limit', '200', '--json'])

    def test_nested_wait_and_terminal_handle_fold_only_within_the_right_project(self):
        w = agent('pane-one', 'working', hasLivePty=True, toolName='request_user_input',
                  observation={'agentWait': {'reason': 'question'}})
        self.state['worktrees'] = [worker('dev-1', [w, w]), worker('dev-2', [
            agent('pane-old', 'done', hasLivePty=False, agentWait={'reason': 'stale'})])]
        self._write_state()
        self._beat('question', 'one', self._worktree('alpha', 'dev-1'), pane_key=w['address'])
        self._beat('question', 'two', self._worktree('beta', 'dev-1'))
        asks = self._by_id(self._get(self._start_server()))
        self.assertEqual(set(asks), {worker_ask_id('pane-one'), asks_mod.cli_ask_id('claude:two')})
        self.assertEqual(asks[worker_ask_id('pane-one')]['wait_kind'], 'question')
        self.assertTrue(asks[worker_ask_id('pane-one')]['cli_linked'])

    def test_structured_host_can_prompt_without_a_pty(self):
        chat = agent('pane-chat', 'working', structuredHostOwned=True, hasLivePty=False,
                     observation={'agentWait': {'reason': 'permission'}})
        self.state['worktrees'] = [worker('chat', [chat])]
        self._write_state()
        self.assertEqual(set(self._by_id(self._get(self._start_server()))), {worker_ask_id('pane-chat')})

    def test_a_runner_that_cannot_list_workers_only_loses_that_source(self):
        self.state['fail'] = {'worktree ps': ['invalid_argument', 'unknown command']}
        self.state['items'] = {'alpha-bot': [item(413, 'alpha-bot')]}
        self._write_state()
        srv = self._start_server()
        body = self._get(srv)
        self.assertTrue(body['runner_available'])
        self.assertFalse(body['workers_available'])
        self.assertFalse(body['partial'])
        self.assertEqual(set(self._by_id(body)), {'runner_item:413'})

    # ------------------------------------------------------------ source D: coding-tool sessions

    def test_cli_waits_need_proof_of_life_and_are_read_past_the_runner_cache(self):
        srv = self._start_server()
        first = self._get(srv)
        self.assertEqual((first['asks'], first['cached'], first['cli_available']), ([], False, True))
        n_runner_calls = len(self._calls())

        cwd = self._worktree('alpha', 'alpha-dev-1')
        self._beat('session_start', 'live', cwd, at=self.now - 120)
        self._beat('PermissionRequest', 'live', cwd, at=self.now - 100, wait_tool='Bash', agent_pid=os.getpid())
        # The terminal was closed while the prompt was open: no event ever ended this wait
        self._beat('PermissionRequest', 'closed', self._worktree('alpha', 'alpha-dev-2'), at=self.now - 90,
                   wait_tool='Bash', agent_pid=dead_pid())
        # No process to check (the hook could not tell): believed for two hours, not longer
        self._beat('wait_question', 'recent', self._worktree('beta', 'beta-spec-1'), runtime='codex',
                   at=self.now - 600, wait_tool='request_user_input')
        self._beat('wait_question', 'stale', self._worktree('beta', 'beta-spec-2'), runtime='codex',
                   at=self.now - asks_mod.CLI_WAIT_UNVERIFIED_TTL_SEC - 60)
        # With its process alive a prompt can sit open for hours and still be real
        self._beat('wait_input', 'patient', self._worktree('gamma', 'gamma-review-1'), runtime='grok',
                   at=self.now - asks_mod.CLI_WAIT_UNVERIFIED_TTL_SEC - 600, agent_pid=os.getpid())

        body = self._get(srv)
        self.assertTrue(body['cached'], 'the runner part still comes from the cache')
        self.assertEqual(len(self._calls()), n_runner_calls)
        asks = self._by_id(body)
        live_id, recent_id, patient_id = (asks_mod.cli_ask_id(k) for k in ('claude:live', 'codex:recent', 'grok:patient'))
        self.assertEqual(set(asks), {live_id, recent_id, patient_id})
        one = asks[live_id]
        self.assertEqual((one['kind'], one['source'], one['can_answer'], one['approval']),
                         ('cli_session', 'cli_session', False, True))
        self.assertEqual((one['harness'], one['worktree'], one['project'], one['stage'], one['wait_kind'], one['tool']),
                         ('claude', 'alpha-dev-1', 'alpha', 'dev', 'permission', 'Bash'))
        self.assertEqual((one['liveness'], one['waiting_since'], one['title']), ('process', self.now - 100, 'alpha-dev-1'))
        self.assertIn('等你批准', one['context'])
        self.assertIn('Bash', one['context'])
        self.assertRegex(live_id, r'^cli_session:[0-9a-f]{16}$')
        self.assertNotIn('claude:live', json.dumps(body))  # the session id stays in the ledger
        self.assertEqual((asks[recent_id]['liveness'], asks[recent_id]['wait_kind'], asks[recent_id]['harness']),
                         ('window', 'question', 'codex'))
        self.assertEqual((asks[patient_id]['liveness'], asks[patient_id]['wait_kind']), ('process', 'input'))
        self.assertEqual(body['counts']['total'], 3)
        self.assertEqual(body['counts']['by_source'], {'cli_session': 3})
        self.assertEqual(body['counts']['oldest_since'], self.now - asks_mod.CLI_WAIT_UNVERIFIED_TTL_SEC - 600)

        # The owner approved in the terminal and the tool ran: gone from the very next response, cache or not
        self._beat('PostToolUse', 'live', cwd, at=self.now - 95)
        after = self._get(srv)
        self.assertTrue(after['cached'])
        self.assertEqual(set(self._by_id(after)), {recent_id, patient_id})
        self._beat('Stop', 'recent', self._worktree('beta', 'beta-spec-1'), runtime='codex', at=self.now - 10)
        self._beat('SessionEnd', 'patient', self._worktree('gamma', 'gamma-review-1'), runtime='grok', at=self.now - 5)
        gone = self._get(srv)
        self.assertEqual((gone['asks'], gone['counts']['total'], gone['counts']['oldest_since']), ([], 0, None))

    def test_a_ledger_without_the_hook_table_still_answers(self):
        bare = ui_synth.new_db(self.folder.name, name='bare.sqlite3', migrated=True)
        body = asks_mod.list_blocked_asks(bare, runner=lambda *a, **k: (1, '', 'nope'))
        self.assertFalse(body['cli_available'])
        self.assertEqual(body['asks'], [])

    # ------------------------------------------------------------ one session, one entry

    def test_a_session_the_runner_also_reports_is_listed_once(self):
        self.state['worktrees'] = [
            worker('alpha-dev-1', [agent('pane-a', 'blocked', hasLivePty=True, toolName='')]),
            # The runner looked at this pane and found the agent working: the prompt was answered
            worker('alpha-dev-2', [agent('pane-b', 'working', hasLivePty=True, agentWait=None)]),
            worker('alpha-dev-3', [agent('pane-c', 'waiting', hasLivePty=True, agentType='antigravity')]),
        ]
        self._write_state()
        srv = self._start_server()
        pid = os.getpid()
        self._beat('PermissionRequest', 'in-pane', self._worktree('alpha', 'alpha-dev-1'), at=self.now - 400,
                   wait_tool='Edit', agent_pid=pid, pane_key='pane-a')
        self._beat('PermissionRequest', 'answered', self._worktree('alpha', 'alpha-dev-2'), at=self.now - 50,
                   wait_tool='Bash', agent_pid=pid, pane_key='pane-b')
        # A hook that could not name its pane: same coding tool (under another spelling), same worktree
        self._beat('wait_question', 'no-pane', self._worktree('alpha', 'alpha-dev-3'), runtime='gemini',
                   at=self.now - 30, agent_pid=pid)
        # A pane the runner does not list at all, and a session outside any runner
        self._beat('PermissionRequest', 'other-pane', self._worktree('alpha', 'alpha-dev-1'), at=self.now - 20,
                   wait_tool='Bash', agent_pid=pid, pane_key='pane-unlisted')
        self._beat('PermissionRequest', 'outside', self._worktree('beta', 'beta-dev-9'), at=self.now - 10,
                   wait_tool='Bash', agent_pid=pid)

        body = self._get(srv)
        asks = self._by_id(body)
        self.assertEqual(set(asks), {
            worker_ask_id('pane-a'), worker_ask_id('pane-c'),
            asks_mod.cli_ask_id('claude:other-pane'), asks_mod.cli_ask_id('claude:outside'),
        })
        paired = asks[worker_ask_id('pane-a')]
        self.assertTrue(paired['cli_linked'])
        self.assertEqual(paired['tool'], 'Edit')  # the hook knew the tool; the runner's row did not
        self.assertIn('Edit', paired['context'])
        self.assertEqual(paired['waiting_since'], self.now - 400)  # whichever of the two saw the wait first
        self.assertEqual(paired['project'], 'alpha')
        self.assertTrue(asks[worker_ask_id('pane-c')]['cli_linked'])
        self.assertEqual(body['counts']['total'], 4)
        self.assertEqual(body['counts']['by_source'], {'runner_worker': 2, 'cli_session': 2})

    def test_family_names_compare_equal_across_spellings(self):
        for a, b in (('antigravity', 'gemini'), ('agy', 'Gemini'), ('claude-code', 'claude'), ('grok-cli', 'grok')):
            self.assertEqual(asks_mod.harness_family(a), asks_mod.harness_family(b))
        self.assertNotEqual(asks_mod.harness_family('codex'), asks_mod.harness_family('claude'))

    # ------------------------------------------------------------ source E: tasks, and the one count

    def test_a_review_task_counts_only_when_it_waits_on_the_owner(self):
        self._add_task('alpha-1', 'alpha', 'review', title='登入流程審查完成', wait_for='owner', next_action='請核准合併')
        self._add_task('alpha-2', 'alpha', 'review', title='還在審查中')
        self._add_task('alpha-3', 'alpha', 'decision', title='資料保留政策待拍板')
        self._add_task('alpha-4', 'alpha', 'blocked', title='流程卡住')
        self._add_task('alpha-5', 'alpha', 'waiting', title='等別的任務', wait_for='alpha-1')
        self._add_task('alpha-6', 'alpha', 'running', title='有確認卡')
        db = sqlite3.connect(self.db_path)
        ui_synth.add_card(db, 'card-1', 'alpha-6', 'open', self.now + 3600)
        db.commit()
        db.close()
        self.state['bots'] = []
        self._write_state()
        srv = self._start_server()
        body = self._get(srv)
        asks = self._by_id(body)
        self.assertEqual({k: (a['source'], a['approval']) for k, a in asks.items()}, {
            'tt_task:alpha-1': ('tt_review', True),
            'tt_task:alpha-3': ('tt_decision', True),
            'tt_task:alpha-4': ('tt_blocked', False),
            'tt_task:alpha-6': ('tt_owner_wait', True),
        })
        self.assertIn('等你核准', asks['tt_task:alpha-1']['context'])
        self.assertEqual(asks['tt_task:alpha-1']['question'], '請核准合併')
        self.assertEqual(asks['tt_task:alpha-1']['state'], 'review')
        self.assertEqual(body['counts']['total'], 3)
        self.assertEqual(body['counts']['listed'], 4)
        self.assertEqual(body['counts']['by_source'], {'tt_review': 1, 'tt_decision': 1, 'tt_owner_wait': 1})
        self.assertEqual({a['source'] for a in body['asks']} - set(asks_mod.SOURCES), set())

        # Approved from the page: recorded once, and gone from the next response although the runner part is cached
        status, done = self._call(srv, 'POST', '/api/office/blocked-asks/answer', {
            'request_id': uuid.uuid4().hex, 'kind': 'tt_task', 'ask_id': 'tt_task:alpha-1', 'task_id': 'alpha-1',
            'selected_option': '核准'}, csrf=True)
        self.assertEqual((status, done['ok'], done['kind']), (200, True, 'tt_task'))
        after = self._get(srv)
        self.assertNotIn('tt_task:alpha-1', self._by_id(after))
        self.assertEqual(after['counts']['total'], 2)

    # ------------------------------------------------------------ bots on a paired server

    def test_a_bot_on_a_paired_server_is_queried_and_answered_there(self):
        self.state['bots'] = [
            {'id': 'b1', 'name': 'alpha-bot', 'paused': False},
            {'id': 'b2', 'name': 'edge-bot', 'paused': False, 'server': {'name': 'edge-1'}},
            {'id': 'b3', 'name': 'evil-bot', 'paused': False, 'server': {'name': '--json; rm'}},
        ]
        self.state['remote_only'] = ['edge-bot', 'evil-bot']
        # The paired server numbers its items on its own: 413 exists on both sides
        self.state['items'] = {'alpha-bot': [item(413, 'alpha-bot')],
                               'edge-bot@edge-1': [item(413, 'edge-bot', title='遠端的另一件事')]}
        self._write_state()
        self._add_task('alpha-1', 'alpha', 'blocked', handoff_ref='complexity=C1|item=413')
        srv = self._start_server()
        body = self._get(srv)
        self.assertFalse(body['partial'], 'a bot on a paired server is not a failed query any more')
        asks = self._by_id(body)
        self.assertEqual(set(asks), {'runner_item:413', 'runner_item:413@edge-1'})
        local, remote = asks['runner_item:413'], asks['runner_item:413@edge-1']
        self.assertEqual((local['server'], remote['server'], remote['bot_name'], remote['title']),
                         ('', 'edge-1', 'edge-bot', '遠端的另一件事'))
        # A task names an item by its bare number: that is the local one, never the remote namesake
        self.assertEqual((local['linked_task_ids'], remote['linked_task_ids']), (['alpha-1'], []))
        queried = {tuple(c['argv'][3:]) for c in self._calls('bot item list')}
        self.assertEqual(queried, {
            ('--bot', 'alpha-bot', '--status', 'needs-you', '--json'),
            ('--bot', 'edge-bot', '--status', 'needs-you', '--environment', 'edge-1', '--json'),
        })

        def answer(**fields):
            base = {'request_id': uuid.uuid4().hex, 'kind': 'runner_item', 'ask_id': 'runner_item:413@edge-1',
                        'bot_name': 'edge-bot', 'item_number': 413, 'server': 'edge-1', 'answer_text': '照建議做'}
            base.update(fields)
            return self._call(srv, 'POST', '/api/office/blocked-asks/answer', base, csrf=True)

        self.assertEqual(answer(server='--evil')[0], 400)
        self.assertEqual(answer(ask_id='runner_item:413')[0], 400)  # the id must say which server
        status, wrong = answer(server='edge-2', ask_id='runner_item:413@edge-2')
        self.assertEqual((status, wrong['code']), (409, 'ask_changed'))  # only a server the listing itself named
        self.assertEqual(self._calls('orchestration send'), [])
        status, sent = answer()
        self.assertEqual((status, sent['ok'], sent['ask_id']), (200, True, 'runner_item:413@edge-1'))
        argv = self._calls('orchestration send')[0]['argv']
        self.assertEqual(argv[argv.index('--environment') + 1], 'edge-1')
        self.assertEqual(argv[argv.index('--to') + 1], 'bot:edge-bot')
        # Only the remote ask was answered; the local namesake still waits
        self.assertEqual(set(self._by_id(self._get(srv))), {'runner_item:413'})

    # ------------------------------------------------------------ dismiss / locate

    def test_actions_are_guarded_like_every_other_write(self):
        srv = self._start_server()
        good = 'cli_session:' + '0' * 16
        for action in ('dismiss', 'locate'):
            path = '/api/office/blocked-asks/' + action
            body = {'request_id': uuid.uuid4().hex, 'ask_id': good if action == 'dismiss' else 'runner_worker:' + '0' * 16}
            self.assertEqual(self._call(srv, 'GET', path)[0], 405)
            self.assertEqual(self._call(srv, 'POST', path, body)[0], 403)  # no Origin / token
            self.assertEqual(self._call(srv, 'POST', path, body, csrf=True, token='wrong')[0], 403)
            self.assertEqual(self._call(srv, 'POST', path, body, csrf=True, origin='http://evil.example')[0], 403)
            self.assertEqual(self._call(srv, 'POST', path + '?x=1', body, csrf=True)[0], 404)
            for bad in (
                {'ask_id': body['ask_id']},                                        # no request_id
                dict(body, request_id='-rf'),
                dict(body, ask_id='tt_task:alpha-1'),                              # another kind
                dict(body, ask_id=body['ask_id'][:-1]),                            # not the opaque shape
                dict(body, ask_id=body['ask_id'].replace('0', 'Z')),
                dict(body, ask_id=None),
                dict(body, terminal='term_x'),                                     # nothing else is accepted
                dict(body, answer_text='yes'),
                [],
            ):
                status, payload = self._call(srv, 'POST', path, bad, csrf=True)
                self.assertEqual(status, 400, (action, bad, payload))
        # Neither kind can be "answered": the page cannot press a key in somebody's terminal
        for kind, ask_id in (('cli_session', good), ('runner_worker', 'runner_worker:' + '0' * 16)):
            status, payload = self._call(srv, 'POST', '/api/office/blocked-asks/answer', {
                'request_id': uuid.uuid4().hex, 'kind': kind, 'ask_id': ask_id, 'answer_text': 'yes'}, csrf=True)
            self.assertEqual((status, payload['code']), (400, 'invalid_kind'))
        self.assertEqual(self._calls('terminal switch'), [])

    def test_dismiss_takes_a_stale_prompt_off_the_list_without_approving_anything(self):
        srv = self._start_server()
        cwd = self._worktree('alpha', 'alpha-dev-1')
        self._beat('session_start', 's1', cwd, at=self.now - 60)
        self._beat('PermissionRequest', 's1', cwd, at=self.now - 50, wait_tool='Bash', agent_pid=os.getpid())
        self._beat('PermissionRequest', 's2', self._worktree('alpha', 'alpha-dev-2'), at=self.now - 40,
                   wait_tool='Bash', agent_pid=os.getpid())
        ask_id, other = asks_mod.cli_ask_id('claude:s1'), asks_mod.cli_ask_id('claude:s2')
        self.assertEqual(set(self._by_id(self._get(srv))), {ask_id, other})

        client = _SseClient(srv.server_port, timeout=3)
        self.addCleanup(client.close)
        client.frame()  # hello
        status, done = self._post(srv, 'dismiss', ask_id=ask_id)
        self.assertEqual((status, done), (200, {'ok': True, 'ask_id': ask_id, 'dismissed': True}))
        self.assertEqual(client.frame()[0], 'event: sense')  # every open page drops it at once
        self.assertEqual(set(self._by_id(self._get(srv))), {other})

        # Nothing was deleted and nothing was sent anywhere: the wait row now reads as the idle heartbeat it
        # turned out to be, and still says which prompt it was
        rows = self._rows('claude:s1')
        self.assertEqual([r['canonical_event'] for r in rows], ['heartbeat_active', 'heartbeat_idle'])
        self.assertEqual(hook_ping.decode_wait_meta(rows[1]['run_id']), {'pid': os.getpid(), 'tool': 'Bash'})
        self.assertEqual([c['verb'] for c in self._calls() if c['verb'] not in
                          ('bot list', 'bot item list', 'orchestration gate-list', 'worktree ps')], [])
        # A dismissed session is not suddenly "working" either; the one still waiting is not listed as working
        self.assertEqual([w['worktree'] for w in sense_mod.read_direct_sessions(self.db_path, now=self.now)], [])

        status, again = self._post(srv, 'dismiss', ask_id=ask_id)
        self.assertEqual((status, again['dismissed']), (200, False))
        status, unknown = self._post(srv, 'dismiss', ask_id='cli_session:' + 'f' * 16)
        self.assertEqual((status, unknown['dismissed']), (200, False))

        # If the session was in fact still waiting, its next prompt event lists it again
        self._beat('wait_permission', 's1', cwd, at=self.now - 5, wait_tool='Bash', agent_pid=os.getpid())
        self.assertEqual(set(self._by_id(self._get(srv))), {ask_id, other})

    def test_late_dismiss_cannot_hide_a_new_prompt_in_the_same_second(self):
        srv = self._start_server()
        cwd = self._worktree('alpha', 'alpha-dev-1')
        self._beat('question', 'reused', cwd)
        old = self._get(srv)['asks'][0]
        self._beat('tool_use', 'reused', cwd)
        self._beat('question', 'reused', cwd)
        status, result = self._post(srv, 'dismiss', ask_id=old['ask_id'], wait_token=old['wait_token'])
        self.assertEqual((status, result['dismissed']), (200, False))
        self.assertNotEqual(self._get(srv)['asks'][0]['wait_token'], old['wait_token'])

    def test_dismiss_releases_the_task_session_the_wait_had_parked(self):
        self._add_task('alpha-1', 'alpha', 'running')
        cwd = self._worktree('alpha', 'alpha-dev-1')
        self._beat('session_start', 's1', cwd, at=self.now - 60)
        self._beat('wait_permission', 's1', cwd, at=self.now - 50, agent_pid=os.getpid())
        status, done = asks_mod.dismiss_cli_wait(
            self.db_path, {'request_id': uuid.uuid4().hex, 'ask_id': asks_mod.cli_ask_id('claude:s1')})
        self.assertEqual((status, done['dismissed']), (200, True))
        db = sqlite3.connect(self.db_path)
        try:
            state, ended_at = db.execute("SELECT state, ended_at FROM harness_session WHERE session_key='claude:s1'").fetchone()
        finally:
            db.close()
        self.assertEqual(state, 'idle')
        self.assertIsNotNone(ended_at)

    def test_locate_shows_the_terminal_the_listing_named_and_nothing_else(self):
        self.state['worktrees'] = [
            worker('alpha-dev-1', [agent('pane-a', 'blocked', hasLivePty=True)]),
            worker('alpha-dev-2', [agent('pane-b', 'blocked', hasLivePty=True, address='--terminal=evil')]),
        ]
        self._write_state()
        srv = self._start_server()
        ask_a, ask_b = worker_ask_id('pane-a'), worker_ask_id('pane-b')

        status, early = self._post(srv, 'locate', ask_id=ask_a)
        self.assertEqual((status, early['code']), (409, 'ask_changed'))  # never listed: nothing to go by
        asks = self._by_id(self._get(srv))
        self.assertEqual((asks[ask_a]['terminal'], asks[ask_b]['terminal']), ('term_pane-a', ''))

        status, shown = self._post(srv, 'locate', ask_id=ask_a)
        self.assertEqual((status, shown), (200, {'ok': True, 'ask_id': ask_a, 'located': True}))
        self.assertEqual([c['argv'] for c in self._calls('terminal switch')],
                         [['terminal', 'switch', '--terminal', 'term_pane-a', '--json']])
        status, refused = self._post(srv, 'locate', ask_id=ask_b)
        self.assertEqual((status, refused['code']), (409, 'ask_changed'))  # a handle that could be read as a flag
        self.assertEqual(len(self._calls('terminal switch')), 1)

        self.state['fail'] = {'terminal switch': ['not_found', 'no such terminal']}
        self._write_state()
        status, failed = self._post(srv, 'locate', ask_id=ask_a)
        self.assertEqual((status, failed['code']), (502, 'runner_failed'))

        # The worker went back to work: the entry is gone, and so is the way to its terminal
        self.state['worktrees'] = []
        self.state.pop('fail')
        self._write_state()
        self.assertEqual(self._get(srv, refresh=True)['asks'], [])
        self.assertEqual(self._post(srv, 'locate', ask_id=ask_a)[0], 409)

    def test_locate_without_a_runner_is_503(self):
        self.state['worktrees'] = [worker('alpha-dev-1', [agent('pane-a', 'blocked', hasLivePty=True)])]
        self._write_state()
        srv = self._start_server()
        self._get(srv)
        with patch.dict(os.environ, {'TT_RUNNER_CLI': ''}):
            status, payload = self._post(srv, 'locate', ask_id=worker_ask_id('pane-a'))
        self.assertEqual((status, payload['code']), (503, 'runner_unavailable'))


if __name__ == '__main__':
    unittest.main()
