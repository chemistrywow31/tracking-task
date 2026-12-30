"""Tests for 0-token <30ms direct heartbeat engine (`tt.ops.hook_ping`),
0.25s SSE push on `hook_delivery` writes, and standalone `/api/sense` fusion.

Runs strictly inside isolated temporary directories with synthetic DBs.
"""

import http.client
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from ttenv import FIXTURES, REPO, SRC, load
import ui_synth

from tt.ops import hook_ping
from tt.ui import events, sense

SERVER = load('server')
migrate = load('migrate')


def _seed_minimal_hub_db(path, now, *, active_workers=None, stale=False):
    db = sqlite3.connect(path)
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS sense_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        """
    )
    last_run = now - (300 if stale else 10)
    workers = active_workers if active_workers is not None else []
    db.executemany(
        'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?, ?, ?)',
        [
            ('last_run_at', str(last_run), last_run),
            ('active_workers_json', json.dumps(workers), last_run),
            ('stalled_count', '0', last_run),
            ('starved_count', '0', last_run),
        ],
    )
    db.commit()
    db.close()


class _SseClient:
    def __init__(self, port, timeout=3):
        self.conn = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
        self.conn.request('GET', '/api/events', headers={'Host': f'127.0.0.1:{port}'})
        self.response = self.conn.getresponse()

    def frame(self):
        lines = []
        while True:
            line = self.response.readline()
            if not line:
                return lines
            text = line.decode('utf-8').rstrip('\n')
            if text == '':
                if lines:
                    return lines
                continue
            lines.append(text)

    def close(self):
        self.response.close()
        self.conn.close()


class HookPingTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-hook-ping-test-')
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.now = int(time.time())
        self.db_path = ui_synth.new_db(self.folder.name)
        migrate['ensure_ai_native'](self.db_path)
        self.hub_path = self.root / 'hub_absent.sqlite3'

    def _add_task(self, tid, project, state, *, last_at=None):
        db = sqlite3.connect(self.db_path)
        try:
            ui_synth.add_task(
                db,
                tid,
                project,
                state,
                self.now if last_at is None else last_at,
                title=f'Task {tid}',
            )
            db.commit()
        finally:
            db.close()

    def _start_server(self, hub_path=None):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(hub_path if hub_path is not None else self.hub_path)
        srv.csrf = 'csrf-test-token-value'
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = events.Hub(srv.database, srv.stop_event, tick=0.05, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _http_get(self, srv, path):
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=5)
        try:
            conn.request('GET', path, headers={'Host': f'127.0.0.1:{srv.server_port}'})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, json.loads(raw)
        finally:
            conn.close()

    def test_scenario_a_open_task_writes_harness_session_and_stop_idles(self):
        self._add_task('alpha-older', 'alpha', 'running', last_at=self.now - 300)
        self._add_task('alpha-newest', 'alpha', 'review', last_at=self.now - 10)
        wt_dir = self.root / 'workspaces' / 'alpha' / 'alpha-rev-pr7'
        wt_dir.mkdir(parents=True)

        res = hook_ping.record_heartbeat(
            runtime='claude',
            event='session_start',
            cwd=str(wt_dir),
            session_id='sess-alpha-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(res['action'], 'written')
        self.assertEqual(res['scenario'], 'A')
        self.assertEqual(res['task_id'], 'alpha-newest')
        self.assertEqual(res['project'], 'alpha')
        self.assertEqual(res['stage'], 'review')
        self.assertEqual(res['session_key'], 'claude:sess-alpha-1')

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        hs = db.execute("SELECT * FROM harness_session WHERE session_key = 'claude:sess-alpha-1'").fetchone()
        self.assertIsNotNone(hs)
        self.assertEqual(hs['task_id'], 'alpha-newest')
        self.assertEqual(hs['harness'], 'claude')
        self.assertEqual(hs['role'], 'review')
        self.assertEqual(hs['handle'], 'alpha-rev-pr7')
        self.assertEqual(hs['state'], 'active')
        self.assertIsNone(hs['ended_at'])

        hd = db.execute("SELECT * FROM hook_delivery WHERE external_session_id = 'claude:sess-alpha-1'").fetchall()
        self.assertEqual(len(hd), 1)
        self.assertEqual(hd[0]['canonical_event'], 'heartbeat_active')
        self.assertEqual(hd[0]['status'], 'applied')
        self.assertEqual(hd[0]['detail_code'], 'alpha:review')
        self.assertEqual(hd[0]['task_id'], 'alpha-newest')
        db.close()

        # Standalone read_hub_sense (no hub DB) surfaces this active worker and stale_sensor=False
        snap = sense.read_hub_sense(hub_path=self.hub_path, now=self.now + 5, tt_db_path=self.db_path)
        self.assertFalse(self.hub_path.exists())
        self.assertFalse(snap['stale_sensor'])
        self.assertEqual(snap['last_sense_at'], self.now)
        self.assertEqual(snap['sensor_age_s'], 5)
        self.assertEqual(snap['active_workers_count'], 1)
        w = snap['active_workers'][0]
        self.assertEqual(w['worktree'], 'alpha-rev-pr7')
        self.assertEqual(w['project'], 'alpha')
        self.assertEqual(w['agent'], 'claude')
        self.assertEqual(w['stage'], 'review')
        self.assertEqual(w['task_id'], 'alpha-newest')
        self.assertEqual(w['source'], 'hook')
        self.assertEqual(w['age_text'], '5s')
        self.assertEqual(w['seen_at'], self.now)

        # Stop event marks harness_session idle + ended_at and removes worker immediately (even same second!)
        res_stop = hook_ping.record_heartbeat(
            runtime='claude',
            event='stop',
            cwd=str(wt_dir),
            session_id='sess-alpha-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(res_stop['action'], 'written')
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        hs_after = db.execute("SELECT state, ended_at FROM harness_session WHERE session_key = 'claude:sess-alpha-1'").fetchone()
        self.assertEqual(hs_after['state'], 'idle')
        self.assertEqual(hs_after['ended_at'], self.now)
        db.close()

        snap_after = sense.read_hub_sense(hub_path=self.hub_path, now=self.now + 1, tt_db_path=self.db_path)
        self.assertEqual(snap_after['active_workers_count'], 0)
        self.assertEqual(snap_after['active_workers'], [])

    def test_scenario_a_to_b_stop_still_idles_existing_harness_session_after_task_closed(self):
        self._add_task('beta-1', 'beta', 'running')
        wt_dir = self.root / 'workspaces' / 'beta' / 'beta-dev-1'
        wt_dir.mkdir(parents=True)

        hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_dir),
            session_id='sess-beta-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        # Close the task before stop arrives -> Scenario B path must still idle harness_session!
        db = sqlite3.connect(self.db_path)
        db.execute("UPDATE task SET state = 'closed' WHERE id = 'beta-1'")
        db.commit()
        db.close()

        res_stop = hook_ping.record_heartbeat(
            runtime='codex',
            event='stop',
            cwd=str(wt_dir),
            session_id='sess-beta-1',
            db_path=str(self.db_path),
            now=self.now + 10,
        )
        self.assertEqual(res_stop['scenario'], 'B')

        db = sqlite3.connect(self.db_path)
        hs = db.execute("SELECT state, ended_at FROM harness_session WHERE session_key = 'codex:sess-beta-1'").fetchone()
        db.close()
        self.assertEqual(hs, ('idle', self.now + 10))
        self.assertEqual(sense.read_direct_sessions(self.db_path, now=self.now + 12), [])

    def test_scenario_b_no_open_task_writes_hook_delivery_and_stop_removes(self):
        wt_dir = self.root / 'workspaces' / 'solo-app' / 'solo-test-e2e'
        wt_dir.mkdir(parents=True)

        res = hook_ping.record_heartbeat(
            runtime='grok',
            event='session_start',
            cwd=str(wt_dir),
            session_id='sess-solo-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(res['action'], 'written')
        self.assertEqual(res['scenario'], 'B')
        self.assertIsNone(res['task_id'])
        self.assertEqual(res['project'], 'solo-app')
        self.assertEqual(res['stage'], 'test')

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        self.assertEqual(db.execute('SELECT count(*) FROM harness_session').fetchone()[0], 0)
        rows = db.execute('SELECT * FROM hook_delivery').fetchall()
        self.assertEqual(len(rows), 1)
        self.assertIsNone(rows[0]['task_id'])
        self.assertEqual(rows[0]['harness'], 'grok')
        self.assertEqual(rows[0]['raw_event'], 'solo-test-e2e')
        self.assertEqual(rows[0]['canonical_event'], 'heartbeat_active')
        self.assertEqual(rows[0]['external_session_id'], 'grok:sess-solo-1')
        self.assertEqual(rows[0]['status'], 'applied')
        self.assertEqual(rows[0]['detail_code'], 'solo-app:test')
        db.close()

        # Without a Hub DB, read_hub_sense returns the Scenario B live worker
        snap = sense.read_hub_sense(hub_path=self.hub_path, now=self.now + 65, tt_db_path=self.db_path)
        self.assertFalse(snap['stale_sensor'])
        self.assertEqual(snap['active_workers_count'], 1)
        self.assertEqual(snap['active_workers'][0], {
            'worktree': 'solo-test-e2e',
            'project': 'solo-app',
            'agent': 'grok',
            'stage': 'test',
            'task_id': None,
            'session_key': 'grok:sess-solo-1',
            'source': 'hook',
            'age_text': '1m',
            'seen_at': self.now,
        })

        # TTL expiration (> 120s) drops worker cleanly
        expired = sense.read_direct_sessions(self.db_path, now=self.now + 121, ttl_sec=120)
        self.assertEqual(expired, [])

        # Same-second stop removes worker immediately
        hook_ping.record_heartbeat(
            runtime='grok',
            event='stop',
            cwd=str(wt_dir),
            session_id='sess-solo-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        snap_stopped = sense.read_hub_sense(hub_path=self.hub_path, now=self.now + 1, tt_db_path=self.db_path)
        self.assertEqual(snap_stopped['active_workers_count'], 0)
        self.assertEqual(snap_stopped['active_workers'], [])

    def _beat(self, wt_dir, session_id, event, at, runtime='claude'):
        return hook_ping.record_heartbeat(
            runtime=runtime, event=event, cwd=str(wt_dir), session_id=session_id,
            db_path=str(self.db_path), now=at,
        )

    def test_last_heartbeat_is_reported_after_the_worker_list_window(self):
        """Hook-only install: once the last agent stops, /api/sense keeps saying when it last heard from one.
        Reporting "never sensed" instead made the page fall back to the ledger and animate every running task
        exactly when everybody had stopped."""
        def read(at):
            return sense.read_hub_sense(hub_path=self.hub_path, now=at, tt_db_path=self.db_path)

        t0 = self.now

        # Nothing has ever reported: no sensing at all
        never = read(t0)
        self.assertIsNone(never['last_sense_at'])
        self.assertIsNone(never['sensor_age_s'])
        self.assertTrue(never['stale_sensor'])

        # Scenario A (a session row): an agent on an open task, then silent without a stop
        self._add_task('alpha-1', 'alpha', 'running')
        wt_a = self.root / 'workspaces' / 'alpha' / 'alpha-dev-1'
        wt_a.mkdir(parents=True)
        self.assertEqual(self._beat(wt_a, 's-a', 'session_start', t0)['scenario'], 'A')
        live = read(t0 + 30)
        self.assertEqual((live['last_sense_at'], live['stale_sensor'], live['active_workers_count']), (t0, False, 1))
        silent = read(t0 + 150)  # past the 120s worker-list window, inside the 180s stale limit
        self.assertEqual((silent['last_sense_at'], silent['sensor_age_s'], silent['stale_sensor']), (t0, 150, False))
        self.assertEqual(silent['active_workers'], [])
        gone = read(t0 + 181)
        self.assertEqual((gone['last_sense_at'], gone['sensor_age_s'], gone['stale_sensor']), (t0, 181, True))
        self.assertEqual(gone['active_workers'], [])
        much_later = read(t0 + 6 * 3600)
        self.assertEqual(much_later['last_sense_at'], t0, 'it went quiet; it did not become "never sensed"')
        self.assertTrue(much_later['stale_sensor'])

        # A stop is a heartbeat too: the agent said it stopped at that moment
        self._beat(wt_a, 's-a', 'stop', t0 + 400)
        stopped = read(t0 + 410)
        self.assertEqual((stopped['last_sense_at'], stopped['stale_sensor']), (t0 + 400, False))
        self.assertEqual(stopped['active_workers'], [])
        self.assertTrue(read(t0 + 400 + 181)['stale_sensor'])

        # Scenario B (no open task, heartbeat rows only) keeps the same record
        wt_b = self.root / 'workspaces' / 'solo-app' / 'solo-test-e2e'
        wt_b.mkdir(parents=True)
        self.assertEqual(self._beat(wt_b, 's-b', 'session_start', t0 + 1000, runtime='grok')['scenario'], 'B')
        self._beat(wt_b, 's-b', 'stop', t0 + 1010, runtime='grok')
        after_b = read(t0 + 1010 + 500)
        self.assertEqual((after_b['last_sense_at'], after_b['sensor_age_s'], after_b['stale_sensor']),
                         (t0 + 1010, 500, True))

        # Rows that are not agent heartbeats do not count: the sensor's own orca sessions, a lease session a plain
        # claim wrote, and a heartbeat stamped in the future
        db = sqlite3.connect(self.db_path)
        db.execute(
            """INSERT INTO harness_session(session_key, task_id, harness, handle, state, started_at, last_seen_at)
               VALUES ('orca:alpha-1', 'alpha-1', 'codex', 'alpha-orca-wt', 'idle', ?, ?)""",
            (t0 + 5000, t0 + 5000),
        )
        db.execute(
            """INSERT INTO harness_session(session_key, task_id, run_id, harness, handle, state, started_at, last_seen_at)
               VALUES ('hs_lease000001', 'alpha-1', 'run-1', 'claude', 'term-1', 'completed', ?, ?)""",
            (t0 + 5000, t0 + 5000),
        )
        db.execute(
            """INSERT INTO harness_session(session_key, task_id, harness, substrate, handle, state, started_at, last_seen_at)
               VALUES ('claude:from-the-future', 'alpha-1', 'claude', 'hook', 'term-2', 'idle', ?, ?)""",
            (t0 + 5000, t0 + 10 ** 7),
        )
        db.commit()
        db.close()
        self.assertEqual(read(t0 + 5100)['last_sense_at'], t0 + 1010)

    def test_an_install_without_sensing_stays_on_the_ledger_whatever_lease_sessions_it_has(self):
        """A plain claim writes a lease session even where nothing senses anything. Such a row, however old, must
        not make the install read as "a sensor that went quiet": the page would stop following the ledger."""
        self._add_task('alpha-1', 'alpha', 'running')
        t0 = self.now
        db = sqlite3.connect(self.db_path)
        db.execute(
            """INSERT INTO harness_session(session_key, task_id, run_id, harness, substrate, handle, state,
                                           lease_until, started_at, last_seen_at)
               VALUES ('hs_lease000002', 'alpha-1', 'run-1', 'claude', 'cli', 'term-1', 'active', ?, ?, ?)""",
            (t0 + 900, t0, t0),
        )
        db.commit()
        db.close()

        def read(at):
            return sense.read_hub_sense(hub_path=self.hub_path, now=at, tt_db_path=self.db_path)

        # Inside the worker-list window the active session is listed, as it always was
        listed = read(t0 + 30)
        self.assertEqual((listed['active_workers_count'], listed['last_sense_at'], listed['stale_sensor']), (1, t0, False))
        # Past it there is no heartbeat to speak of: no sensing, not "quiet"
        for later in (t0 + 121, t0 + 600, t0 + 30 * 86400):
            snap = read(later)
            self.assertIsNone(snap['last_sense_at'], later - t0)
            self.assertIsNone(snap['sensor_age_s'])
            self.assertTrue(snap['stale_sensor'])
            self.assertEqual(snap['active_workers'], [])

    def test_a_heartbeat_does_not_revive_what_a_stopped_sensor_left_behind(self):
        """The sensor stopped ten minutes ago and an agent heartbeat is recent: the snapshot is fresh because of
        the heartbeat, so the workers, bots and dispatcher status the stopped sensor wrote must not ride along."""
        t0 = self.now
        hub = self.root / 'hub_sensor.sqlite3'
        bots = [{'name': 'lead-bot', 'role': 'project_bot', 'project': 'alpha', 'agent': 'claude'}]
        dispatcher = {'active': True, 'bot_working': True, 'bot_name': 'chief', 'active_dispatch_tasks': [],
                      'recent_dispatches': []}

        def seed(last_run):
            _seed_minimal_hub_db(hub, t0, active_workers=[
                {'worktree': 'alpha-shared-wt', 'project': 'alpha', 'agent': 'claude'},
                {'worktree': 'sensor-only-wt', 'project': 'beta', 'agent': 'codex'},
            ])
            db = sqlite3.connect(hub)
            db.executemany(
                'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?, ?, ?)',
                [('last_run_at', str(last_run), last_run),
                 ('active_bots_json', json.dumps(bots), last_run),
                 ('dispatcher_status_json', json.dumps(dispatcher), last_run),
                 ('mac_mini_online', '1', last_run)],
            )
            db.execute('UPDATE sense_state SET updated_at = ?', (last_run,))
            db.commit()
            db.close()

        def read(at):
            return sense.read_hub_sense(hub_path=hub, now=at, tt_db_path=self.db_path)

        def names(snap):
            return sorted(w['worktree'] for w in snap['active_workers'])

        # Control: the sensor is fresh -> everything it wrote is served
        seed(t0 - 10)
        fresh = read(t0)
        self.assertFalse(fresh['stale_sensor'])
        self.assertEqual(names(fresh), ['alpha-shared-wt', 'sensor-only-wt'])
        self.assertEqual([b['name'] for b in fresh['active_bots']], ['lead-bot'])
        self.assertTrue(fresh['dispatcher_status']['active'])
        self.assertTrue(fresh['mac_mini_online'])

        # Control: the sensor stopped and no agent reports -> flagged stale, as before
        seed(t0 - 600)
        dead = read(t0)
        self.assertTrue(dead['stale_sensor'])
        self.assertEqual(dead['last_sense_at'], t0 - 600)

        # The sensor stopped; two agents report. One of them is in a worktree the stopped sensor also listed.
        wt_shared = self.root / 'workspaces' / 'alpha' / 'alpha-shared-wt'
        wt_unique = self.root / 'workspaces' / 'delta' / 'delta-dev-solo'
        wt_shared.mkdir(parents=True)
        wt_unique.mkdir(parents=True)
        self._beat(wt_shared, 's-shared', 'session_start', t0 - 5)
        self._beat(wt_unique, 's-unique', 'session_start', t0 - 5, runtime='codex')
        mixed = read(t0)
        self.assertFalse(mixed['stale_sensor'], 'the heartbeat is fresh')
        self.assertEqual(mixed['last_sense_at'], t0 - 5)
        self.assertEqual(names(mixed), ['alpha-shared-wt', 'delta-dev-solo'], 'only the agents that report')
        self.assertEqual({w.get('source') for w in mixed['active_workers']}, {'hook'},
                         'the reporting agent in the shared worktree is its own entry, not the stopped sensor\'s')
        self.assertEqual(mixed['active_workers_count'], 2)
        self.assertEqual(mixed['active_bots'], [])
        self.assertEqual(mixed['active_bots_count'], 0)
        self.assertEqual(mixed['dispatcher_status'], {
            'active': False, 'bot_working': False, 'bot_name': '', 'active_dispatch_tasks': [],
            'recent_dispatches': []})
        self.assertFalse(mixed['mac_mini_online'])
        self.assertFalse(mixed['mac_mini_reported'])

        # A heartbeat that only says "stopped" masks the stopped sensor just the same
        self._beat(wt_shared, 's-shared', 'stop', t0 + 200)
        self._beat(wt_unique, 's-unique', 'stop', t0 + 200, runtime='codex')
        after_stop = read(t0 + 210)
        self.assertFalse(after_stop['stale_sensor'])
        self.assertEqual(after_stop['active_workers'], [])
        self.assertEqual(after_stop['active_bots'], [])
        self.assertFalse(after_stop['dispatcher_status']['active'])

        # The sensor comes back: its word is used again, next to the agents'
        seed(t0 + 300)
        back = read(t0 + 305)
        self.assertEqual(names(back), ['alpha-shared-wt', 'sensor-only-wt'])
        self.assertEqual([b['name'] for b in back['active_bots']], ['lead-bot'])

    def test_tool_use_15s_throttle_and_non_throttled_lifecycle_events(self):
        wt_dir = self.root / 'workspaces' / 'gamma' / 'gamma-dev-1'
        wt_dir.mkdir(parents=True)

        # 5 rapid tool_use calls within 15s -> only 1 DB write!
        actions = []
        for offset in (0, 1, 3, 7, 14):
            res = hook_ping.record_heartbeat(
                runtime='claude',
                event='tool_use',
                cwd=str(wt_dir),
                session_id='sess-throttle',
                db_path=str(self.db_path),
                now=self.now + offset,
            )
            actions.append(res['action'])
        self.assertEqual(actions, ['written', 'throttled', 'throttled', 'throttled', 'throttled'])

        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute('SELECT count(*) FROM hook_delivery').fetchone()[0], 1)
        db.close()

        # At t+15s (>= 15s), tool_use writes a second row
        res_after = hook_ping.record_heartbeat(
            runtime='claude',
            event='tool_use',
            cwd=str(wt_dir),
            session_id='sess-throttle',
            db_path=str(self.db_path),
            now=self.now + 15,
        )
        self.assertEqual(res_after['action'], 'written')

        # stop at t+16s is never throttled
        res_stop = hook_ping.record_heartbeat(
            runtime='claude',
            event='stop',
            cwd=str(wt_dir),
            session_id='sess-throttle',
            db_path=str(self.db_path),
            now=self.now + 16,
        )
        self.assertEqual(res_stop['action'], 'written')

        # Next turn tool_use after stop (even 2s later) reactivates immediately!
        res_reactivate = hook_ping.record_heartbeat(
            runtime='claude',
            event='tool_use',
            cwd=str(wt_dir),
            session_id='sess-throttle',
            db_path=str(self.db_path),
            now=self.now + 18,
        )
        self.assertEqual(res_reactivate['action'], 'written')
        self.assertEqual(len(sense.read_direct_sessions(self.db_path, now=self.now + 19)), 1)

        # post_commit is never throttled and sets idle
        res_commit = hook_ping.record_heartbeat(
            runtime='git',
            event='post_commit',
            cwd=str(wt_dir),
            session_id='sess-throttle',
            db_path=str(self.db_path),
            now=self.now + 19,
        )
        self.assertEqual(res_commit['action'], 'written')

        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute('SELECT count(*) FROM hook_delivery').fetchone()[0], 5)
        db.close()

    def test_missing_db_locked_db_and_gemini_stdout_contract(self):
        missing_db = self.root / 'does-not-exist' / 'tasks.sqlite3'

        # 1. Missing DB -> exit 0, never creates file; Gemini still emits {} / {"decision":""}
        out_start = io.StringIO()
        rc = hook_ping.main(
            ['--runtime', 'gemini', '--event', 'session_start', '--db', str(missing_db)],
            stdin=io.StringIO('{"conversationId":"conv-1","cwd":"/tmp/demo"}'),
            stdout=out_start,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(out_start.getvalue(), '{}\n')
        self.assertFalse(missing_db.exists())

        out_stop = io.StringIO()
        rc = hook_ping.main(
            ['--runtime', 'gemini', '--event', 'stop', '--db', str(missing_db)],
            stdin=io.StringIO('{"conversationId":"conv-1","hookEventName":"Stop"}'),
            stdout=out_stop,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(out_stop.getvalue(), '{"decision":""}\n')

        # Gemini --quiet suppresses stdout
        out_quiet = io.StringIO()
        rc = hook_ping.main(
            ['--runtime', 'gemini', '--event', 'stop', '--quiet', '--db', str(missing_db)],
            stdin=io.StringIO('{}'),
            stdout=out_quiet,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(out_quiet.getvalue(), '')

        # Non-gemini runtimes are completely silent on stdout
        for rt in ('claude', 'codex', 'grok', 'git', 'custom'):
            out_rt = io.StringIO()
            rc = hook_ping.main(
                ['--runtime', rt, '--event', 'session_start', '--db', str(self.db_path), '--cwd', str(self.root)],
                stdin=io.StringIO(''),
                stdout=out_rt,
            )
            self.assertEqual(rc, 0)
            self.assertEqual(out_rt.getvalue(), '', f'runtime={rt} polluted stdout')

        # 2. Locked DB -> swallows within ~50ms timeout and exits 0 (and Gemini still outputs {})
        locker = sqlite3.connect(self.db_path, isolation_level=None)
        self.addCleanup(locker.close)
        locker.execute('BEGIN EXCLUSIVE')
        try:
            out_locked = io.StringIO()
            t0 = time.monotonic()
            rc = hook_ping.main(
                ['--runtime', 'gemini', '--event', 'session_start', '--db', str(self.db_path), '--cwd', str(self.root)],
                stdin=io.StringIO('{"conversationId":"conv-locked"}'),
                stdout=out_locked,
            )
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            self.assertEqual(rc, 0)
            self.assertEqual(out_locked.getvalue(), '{}\n')
            self.assertLess(elapsed_ms, 500.0)
        finally:
            locker.execute('ROLLBACK')

        # 3. Malformed / oversized stdin & unknown flags still exit 0
        out_bad = io.StringIO()
        rc = hook_ping.main(
            ['--runtime', 'claude', '--unknown-flag', 'x', '--db', str(self.db_path)],
            stdin=io.StringIO('{bad json'),
            stdout=out_bad,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(out_bad.getvalue(), '')

        rc_big = hook_ping.main(
            ['--runtime', 'claude', '--event', 'tool_use', '--db', str(self.db_path)],
            stdin=io.StringIO('x' * (hook_ping.MAX_STDIN_BYTES + 1024)),
            stdout=io.StringIO(),
        )
        self.assertEqual(rc_big, 0)

    def test_stdin_extraction_local_config_stage_and_24h_prune(self):
        # Set up isolated HOME/.config/tt/local.json with repo prefix mapping and db_path
        fake_home = self.root / 'sandbox-home'
        cfg_dir = fake_home / '.config' / 'tt'
        cfg_dir.mkdir(parents=True)
        mapped_repo = self.root / 'src-checkout' / 'custom-billing-svc'
        (mapped_repo / '.git').mkdir(parents=True)
        (mapped_repo / '.git' / 'HEAD').write_text('ref: refs/heads/feat/grill-spec-v2\n', encoding='utf-8')
        sub_dir = mapped_repo / 'pkg' / 'api'
        sub_dir.mkdir(parents=True)

        (cfg_dir / 'local.json').write_text(
            json.dumps({'db_path': str(self.db_path), 'repos': {'billing': str(mapped_repo)}}),
            encoding='utf-8',
        )

        # Seed an old (>24h) heartbeat and an old non-heartbeat delivery row
        db = sqlite3.connect(self.db_path)
        db.execute(
            """INSERT INTO hook_delivery(
                 harness, dedupe_key, raw_event, canonical_event, task_id,
                 external_session_id, status, detail_code, occurred_at, seen_at
               ) VALUES ('claude', 'old-hb', 'wt-old', 'heartbeat_active', NULL, 'claude:old', 'applied', 'x:dev', ?, ?)""",
            (self.now - 90000, self.now - 90000),
        )
        db.execute(
            """INSERT INTO hook_delivery(
                 harness, dedupe_key, raw_event, canonical_event, task_id,
                 external_session_id, status, detail_code, occurred_at, seen_at
               ) VALUES ('claude', 'old-audit', 'SessionEnd', 'session_end', NULL, 'claude:audit', 'applied', 'ok', ?, ?)""",
            (self.now - 90000, self.now - 90000),
        )
        db.commit()
        db.close()

        # Gemini camelCase stdin payload (no --db, no --cwd, no --event -> resolved via local.json & stdin!)
        stdin_payload = json.dumps({
            'conversationId': 'conv-billing-99',
            'workspacePaths': [str(sub_dir)],
            'hookEventName': 'SessionStart',
            'toolCall': {'name': 'run_command'},
        })
        out = io.StringIO()
        with patch.dict(os.environ, {'HOME': str(fake_home)}, clear=False):
            os.environ.pop('TT_DB_PATH', None)
            os.environ.pop('TT_PROJECT', None)
            os.environ.pop('TT_PROFILE', None)
            rc = hook_ping.main(['--runtime', 'gemini'], stdin=io.StringIO(stdin_payload), stdout=out)
        self.assertEqual(rc, 0)
        self.assertEqual(out.getvalue(), '{}\n')

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        keys = {r['dedupe_key'] for r in db.execute('SELECT dedupe_key FROM hook_delivery').fetchall()}
        self.assertNotIn('old-hb', keys)      # >24h heartbeat pruned
        self.assertIn('old-audit', keys)      # non-heartbeat delivery preserved
        latest = db.execute(
            "SELECT * FROM hook_delivery WHERE external_session_id = 'gemini:conv-billing-99'"
        ).fetchone()
        db.close()
        self.assertIsNotNone(latest)
        self.assertEqual(latest['detail_code'], 'billing:spec')
        self.assertEqual(latest['raw_event'], 'custom-billing-svc')

        # Stage derivation checks including false-positive guards & explicit 2nd-token role priority
        self.assertEqual(hook_ping.derive_stage('proj-rev-pr10'), 'review')
        self.assertEqual(hook_ping.derive_stage('proj-review'), 'review')
        self.assertEqual(hook_ping.derive_stage('code-reviewer-1'), 'review')
        self.assertEqual(hook_ping.derive_stage('proj-qa-smoke'), 'test')
        self.assertEqual(hook_ping.derive_stage('proj-e2e-run'), 'test')
        self.assertEqual(hook_ping.derive_stage('proj-plan-v1'), 'spec')
        self.assertEqual(hook_ping.derive_stage('contest-dev-1'), 'dev')
        self.assertEqual(hook_ping.derive_stage('inspect-app'), 'dev')
        self.assertEqual(
            hook_ping.derive_stage('alpha-dev-item452-test-reminder-agy', 'feat/booking-reminder-test-send'),
            'dev',
        )
        self.assertEqual(hook_ping.derive_stage('alpha-dev-spec-editor', 'feat/spec-editor'), 'dev')
        self.assertEqual(hook_ping.derive_stage('alpha-rev-pr366', 'feat/booking-test'), 'review')
        self.assertEqual(hook_ping.derive_stage('alpha-test-e2e', 'feat/dev-fix'), 'test')
        self.assertEqual(hook_ping.derive_stage('alpha-spec-v2', 'feat/dev-test'), 'spec')
        self.assertEqual(hook_ping.derive_stage('tt-v24-c3-verifier'), 'review')
        self.assertEqual(hook_ping.derive_stage('alpha-pr1-smoke-check'), 'test')
        self.assertEqual(hook_ping.derive_stage('Alpha-DEV-Item452-Test-Reminder'), 'dev')
        self.assertEqual(
            hook_ping.derive_stage('alpha-dev-item452-test-reminder-agy', 'feat/x', explicit_stage='review'),
            'review',
        )

    def test_hub_sense_dedup_and_api_sense_endpoint_without_hub_db(self):
        # Seed Orca harness_session (must be excluded by read_direct_sessions)
        self._add_task('alpha-1', 'alpha', 'running')
        db = sqlite3.connect(self.db_path)
        db.execute(
            """INSERT INTO harness_session(
                 session_key, task_id, harness, role, handle, worktree_path, state, started_at, last_seen_at
               ) VALUES ('orca:alpha-1', 'alpha-1', 'codex', 'dev', 'alpha-orca-wt', '/tmp/workspaces/alpha/alpha-orca-wt', 'active', ?, ?)""",
            (self.now - 30, self.now - 5),
        )
        db.commit()
        db.close()
        self.assertEqual(sense.read_direct_sessions(self.db_path, now=self.now), [])

        # Add two direct hook sessions: one overlaps with hub worker, one is unique
        wt_shared = self.root / 'workspaces' / 'alpha' / 'alpha-shared-wt'
        wt_unique = self.root / 'workspaces' / 'delta' / 'delta-dev-solo'
        wt_shared.mkdir(parents=True)
        wt_unique.mkdir(parents=True)

        hook_ping.record_heartbeat(
            runtime='claude',
            event='session_start',
            cwd=str(wt_shared),
            session_id='s-shared',
            db_path=str(self.db_path),
            now=self.now,
        )
        hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_unique),
            session_id='s-unique',
            db_path=str(self.db_path),
            now=self.now,
        )

        # 1. With hub DB containing alpha-shared-wt -> deduplicated to 2 total workers (not 3!)
        populated_hub = self.root / 'hub_populated.sqlite3'
        _seed_minimal_hub_db(
            populated_hub,
            self.now,
            active_workers=[{'worktree': 'alpha-shared-wt', 'project': 'alpha', 'agent': 'claude'}],
            stale=False,
        )
        merged = sense.read_hub_sense(hub_path=populated_hub, now=self.now + 2, tt_db_path=self.db_path)
        self.assertEqual(merged['active_workers_count'], 2)
        names = [w['worktree'] for w in merged['active_workers']]
        self.assertEqual(names.count('alpha-shared-wt'), 1)
        self.assertIn('delta-dev-solo', names)

        # 2. HTTP GET /api/sense with NO hub DB returns both direct hook workers & stale_sensor=False
        srv = self._start_server(hub_path=self.hub_path)
        status, body = self._http_get(srv, '/api/sense')
        self.assertEqual(status, 200)
        self.assertTrue(body['ok'])
        self.assertFalse(body['stale_sensor'])
        self.assertEqual(body['active_workers_count'], 2)
        sources = {w['worktree']: w['source'] for w in body['active_workers']}
        self.assertEqual(sources, {'alpha-shared-wt': 'hook', 'delta-dev-solo': 'hook'})

    def test_sse_watcher_pushes_within_250ms_on_hook_delivery_write(self):
        self.assertEqual(events.TICK, 0.25)
        srv = self._start_server(hub_path=self.hub_path)
        client = _SseClient(srv.server_port, timeout=3)
        self.addCleanup(client.close)
        hello = client.frame()
        self.assertEqual(hello[:2], ['retry: 4000', 'event: hello'])
        rev0 = json.loads(hello[2][len('data: '):])['rev']

        wt_dir = self.root / 'workspaces' / 'sse-proj' / 'sse-dev-1'
        wt_dir.mkdir(parents=True)

        # Scenario B write into hook_delivery (no task involved) is pushed within <250ms as the light `sense`
        # event: the page refetches /api/sense only. Before PR-4b it was a full `changed`.
        t0 = time.monotonic()
        hook_ping.record_heartbeat(
            runtime='claude',
            event='session_start',
            cwd=str(wt_dir),
            session_id='sess-sse-1',
            db_path=str(self.db_path),
        )
        changed1 = client.frame()
        dt1_ms = (time.monotonic() - t0) * 1000.0
        self.assertEqual(changed1[0], 'event: sense')
        data1 = json.loads(changed1[1][len('data: '):])
        self.assertEqual(data1['rev'], rev0, 'the content revision does not move on a heartbeat')
        rev1 = data1['sense_rev']
        self.assertTrue(rev1)
        self.assertLess(dt1_ms, 250.0, f'SSE push took {dt1_ms:.1f}ms (>= 250ms)')

        # Stop write is pushed the same way within <250ms
        t1 = time.monotonic()
        hook_ping.record_heartbeat(
            runtime='claude',
            event='stop',
            cwd=str(wt_dir),
            session_id='sess-sse-1',
            db_path=str(self.db_path),
        )
        changed2 = client.frame()
        dt2_ms = (time.monotonic() - t1) * 1000.0
        self.assertEqual(changed2[0], 'event: sense')
        data2 = json.loads(changed2[1][len('data: '):])
        self.assertEqual(data2['rev'], rev0)
        rev2 = data2['sense_rev']
        self.assertNotEqual(rev2, rev1)
        self.assertLess(dt2_ms, 250.0, f'SSE stop push took {dt2_ms:.1f}ms (>= 250ms)')

    def test_latency_and_shell_wrapper_end_to_end(self):
        wt_dir = self.root / 'workspaces' / 'perf-proj' / 'perf-dev-1'
        wt_dir.mkdir(parents=True)

        # 1. Direct in-process call latency (< 30ms)
        samples_ms = []
        for idx in range(5):
            t0 = time.perf_counter()
            res = hook_ping.record_heartbeat(
                runtime='claude',
                event='session_start' if idx == 0 else 'tool_use',
                cwd=str(wt_dir),
                session_id='sess-perf',
                db_path=str(self.db_path),
                now=self.now + idx,
            )
            samples_ms.append((time.perf_counter() - t0) * 1000.0)
            self.assertTrue(res['ok'])
        self.assertLess(max(samples_ms), 30.0, f'In-process hook_ping too slow: {samples_ms}')

        # 2. Subprocess wrapper hooks/tt-hook-ping.sh end-to-end (Gemini & Claude)
        wrapper = REPO / 'hooks' / 'tt-hook-ping.sh'
        self.assertTrue(wrapper.is_file())
        env = dict(os.environ)
        env['TT_SRC'] = str(SRC)
        env['TT_PYTHON'] = sys.executable
        env['TT_DB_PATH'] = str(self.db_path)

        proc = subprocess.run(
            [str(wrapper), '--runtime', 'gemini', '--event', 'session_start', '--cwd', str(wt_dir)],
            input='{"conversationId":"conv-wrap-1"}',
            text=True,
            capture_output=True,
            env=env,
            timeout=5,
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, '{}\n')

        workers = sense.read_direct_sessions(self.db_path)
        self.assertTrue(any(w['agent'] == 'gemini' and w['project'] == 'perf-proj' for w in workers))

        # 3. Subprocess wrapper swallows invalid python binary and still exits 0 + Gemini JSON
        bad_env = dict(env)
        bad_env['TT_PYTHON'] = '/nonexistent/python-missing-bin'
        proc_bad = subprocess.run(
            [str(wrapper), '--runtime', 'gemini', '--event', 'stop'],
            input='{}',
            text=True,
            capture_output=True,
            env=bad_env,
            timeout=5,
            check=False,
        )
        self.assertEqual(proc_bad.returncode, 0)
        self.assertEqual(proc_bad.stdout, '{"decision":""}\n')

    def test_bot_home_and_agent_hooks_cwd_noop(self):
        bot_dir = self.root / '.orca' / 'bots' / 'sample-bot'
        hooks_dir = self.root / '.orca' / 'agent-hooks' / 'my-bot'
        mixed_dir = self.root / '.ORCA' / 'Bots' / 'my-bot' / 'sub'
        for d in (bot_dir, hooks_dir, mixed_dir):
            d.mkdir(parents=True, exist_ok=True)

        for idx, ignored_dir in enumerate((bot_dir, hooks_dir, mixed_dir)):
            res = hook_ping.record_heartbeat(
                runtime='claude',
                event='session_start',
                cwd=str(ignored_dir),
                session_id=f'sess-bot-{idx}',
                db_path=str(self.db_path),
                now=self.now,
            )
            self.assertTrue(res['ok'])
            self.assertEqual(res['action'], 'noop')

        # Gemini runtime still obeys {} / {"decision":""} stdout contract & exit 0
        out_start = io.StringIO()
        rc_start = hook_ping.main(
            ['--runtime', 'gemini', '--event', 'session_start', '--cwd', str(bot_dir), '--db', str(self.db_path)],
            stdin=io.StringIO('{"conversationId":"conv-bot-1"}'),
            stdout=out_start,
        )
        self.assertEqual(rc_start, 0)
        self.assertEqual(out_start.getvalue(), '{}\n')

        out_stop = io.StringIO()
        rc_stop = hook_ping.main(
            ['--runtime', 'gemini', '--event', 'stop', '--db', str(self.db_path)],
            stdin=io.StringIO(json.dumps({
                'conversationId': 'conv-bot-1',
                'cwd': str(bot_dir),
                'hookEventName': 'Stop',
            })),
            stdout=out_stop,
        )
        self.assertEqual(rc_stop, 0)
        self.assertEqual(out_stop.getvalue(), '{"decision":""}\n')

        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute('SELECT count(*) FROM hook_delivery').fetchone()[0], 0)
        self.assertEqual(db.execute('SELECT count(*) FROM harness_session').fetchone()[0], 0)
        db.close()
        self.assertEqual(sense.read_direct_sessions(self.db_path, now=self.now), [])

    def test_local_json_repositories_normalizes_workspace_repo_basename(self):
        fake_home = self.root / 'sandbox-home-repos'
        cfg_dir = fake_home / '.config' / 'tt'
        cfg_dir.mkdir(parents=True)
        wt_dir = self.root / 'workspaces' / 'alpha-repo' / 'alpha-rev-pr99'
        wt_dir.mkdir(parents=True)
        checkout_sub = self.root / 'src' / 'alpha-repo' / 'pkg'
        checkout_sub.mkdir(parents=True)

        # 1. End-to-end via isolated HOME/.config/tt/local.json structured repositories entry (.git path)
        (cfg_dir / 'local.json').write_text(
            json.dumps({
                'db_path': str(self.db_path),
                'repositories': {
                    'alpha': {
                        'path': str(self.root / 'src' / 'alpha-repo' / '.git'),
                        'target_kind': 'local',
                    },
                },
            }),
            encoding='utf-8',
        )
        with patch.dict(os.environ, {'HOME': str(fake_home)}, clear=False):
            os.environ.pop('TT_DB_PATH', None)
            os.environ.pop('TT_PROJECT', None)
            os.environ.pop('TT_PROFILE', None)
            res = hook_ping.record_heartbeat(
                runtime='claude',
                event='session_start',
                cwd=str(wt_dir),
                session_id='sess-alpha-repo-1',
                now=self.now,
            )
        self.assertEqual(res['action'], 'written')
        self.assertEqual(res['project'], 'alpha')
        self.assertEqual(res['worktree'], 'alpha-rev-pr99')
        self.assertEqual(res['stage'], 'review')

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        row = db.execute(
            "SELECT * FROM hook_delivery WHERE external_session_id = 'claude:sess-alpha-repo-1'"
        ).fetchone()
        db.close()
        self.assertIsNotNone(row)
        self.assertEqual(row['detail_code'], 'alpha:review')
        self.assertEqual(row['raw_event'], 'alpha-rev-pr99')

        # 2. All repositories dict variants: {proj: path}, {proj: path/.git}, {repo_basename: proj}
        for cfg in (
            {'repositories': {'alpha': str(self.root / 'src' / 'alpha-repo')}},
            {'repositories': {'alpha': str(self.root / 'src' / 'alpha-repo' / '.git')}},
            {'repositories': {'alpha': {'path': str(self.root / 'src' / 'alpha-repo')}}},
            {'repositories': {'alpha-repo': 'alpha'}},
        ):
            ctx = hook_ping.derive_context(cwd=str(wt_dir), local_cfg=cfg)
            self.assertEqual(ctx['project'], 'alpha', f'failed for cfg={cfg!r}')
            self.assertEqual(ctx['worktree'], 'alpha-rev-pr99')
            self.assertEqual(ctx['stage'], 'review')

        # Direct checkout subdir also matches when repositories entry points at .git dir
        ctx_checkout = hook_ping.derive_context(
            cwd=str(checkout_sub),
            local_cfg={'repositories': {'alpha': str(self.root / 'src' / 'alpha-repo' / '.git')}},
        )
        self.assertEqual(ctx_checkout['project'], 'alpha')

    def test_hub_sense_dedups_same_worktree_across_project_aliases(self):
        wt_alias = self.root / 'workspaces' / 'alpha-repo' / 'alpha-rev-pr99'
        wt_other = self.root / 'workspaces' / 'beta' / 'beta-dev-pr12'
        wt_alias.mkdir(parents=True)
        wt_other.mkdir(parents=True)

        hook_ping.record_heartbeat(
            runtime='claude',
            event='session_start',
            cwd=str(wt_alias),
            session_id='sess-alias-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_other),
            session_id='sess-beta-1',
            db_path=str(self.db_path),
            now=self.now,
        )

        # Direct hook recorded project='alpha-repo', while hub sensing recorded project='alpha'
        # (and mixed case worktree name) -> must deduplicate to 1 entry for alpha-rev-pr99!
        alias_hub = self.root / 'hub_alias.sqlite3'
        _seed_minimal_hub_db(
            alias_hub,
            self.now,
            active_workers=[{'worktree': 'Alpha-Rev-PR99', 'project': 'alpha', 'agent': 'claude'}],
            stale=False,
        )
        merged = sense.read_hub_sense(hub_path=alias_hub, now=self.now + 2, tt_db_path=self.db_path)
        self.assertEqual(merged['active_workers_count'], 2)
        lowered = [w['worktree'].lower() for w in merged['active_workers']]
        self.assertEqual(lowered.count('alpha-rev-pr99'), 1)
        self.assertIn('beta-dev-pr12', lowered)
        self.assertEqual(merged['active_workers'][0]['project'], 'alpha')

    def test_derive_stage_sre_deploy_and_remote_worker_metadata_preservation(self):
        # 1) Explicit 2nd-token sre / deploy prefix -> deploy
        for wt in (
            'alpha-sre-rollout',
            'alpha-deploy-v2',
            'beta_sre_ops',
            'beta_deploy_prod',
        ):
            self.assertEqual(hook_ping.derive_stage(wt), 'deploy', f'expected deploy for {wt}')

        # 2) Token & substring fallback after review/test/spec precedence
        self.assertEqual(hook_ping.derive_stage('remote-sre'), 'deploy')
        self.assertEqual(hook_ping.derive_stage('edge-deployer-01'), 'deploy')
        self.assertEqual(hook_ping.derive_stage('svc-rollout-west'), 'deploy')
        self.assertEqual(hook_ping.derive_stage('alpha-work', 'feat/prod-deploy-sync'), 'deploy')
        # Review/test/spec precedence still wins over trailing deploy keywords
        self.assertEqual(hook_ping.derive_stage('alpha-rev-deploy'), 'review')
        self.assertEqual(hook_ping.derive_stage('alpha-qa-deploy'), 'test')
        self.assertEqual(hook_ping.derive_stage('alpha-spec-deploy'), 'spec')

        # 3) Direct hook heartbeat for SRE worktree stores stage='deploy' and merges cleanly
        wt_sre = self.root / 'workspaces' / 'alpha' / 'alpha-sre-rollout'
        wt_sre.mkdir(parents=True)
        res = hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_sre),
            session_id='sess-sre-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(res['action'], 'written')
        self.assertEqual(res['stage'], 'deploy')

        # 4) Hub sensing preserves stage='deploy' (and normalizes 'sre'/'ship' -> 'deploy') + runner/host metadata
        sre_hub = self.root / 'hub_sre.sqlite3'
        _seed_minimal_hub_db(
            sre_hub,
            self.now,
            active_workers=[
                {
                    'worktree': 'remote-sre-alpha',
                    'project': 'alpha',
                    'agent': 'grok',
                    'stage': 'sre',
                    'runner': 'remote-sre',
                    'host': 'ops-node-1',
                },
            ],
            stale=False,
        )
        merged = sense.read_hub_sense(hub_path=sre_hub, now=self.now + 2, tt_db_path=self.db_path)
        self.assertEqual(merged['active_workers_count'], 2)
        by_wt = {w['worktree']: w for w in merged['active_workers']}
        self.assertEqual(by_wt['remote-sre-alpha']['stage'], 'deploy')
        self.assertEqual(by_wt['remote-sre-alpha']['runner'], 'remote-sre')
        self.assertEqual(by_wt['remote-sre-alpha']['host'], 'ops-node-1')
        self.assertEqual(by_wt['alpha-sre-rollout']['stage'], 'deploy')

    def test_issue11_unlinked_stage_default_and_bound_session_continuity(self):
        # 1) Bidirectional derive_stage: unlinked generic -> '', unlinked keyword -> keyword, tracked generic -> 'dev'
        self.assertEqual(hook_ping.derive_stage('inspect-app', has_task=False), '')
        self.assertEqual(hook_ping.derive_stage('my-notes', 'main', has_task=False), '')
        self.assertEqual(hook_ping.derive_stage('beta-rev-pr42', has_task=False), 'review')
        self.assertEqual(hook_ping.derive_stage('alpha-qa-smoke', has_task=False), 'test')
        self.assertEqual(hook_ping.derive_stage('alpha-dev-pr1', has_task=False), 'dev')
        self.assertEqual(hook_ping.derive_stage('my-notes', explicit_stage='spec', has_task=False), 'spec')
        self.assertEqual(hook_ping.derive_stage('inspect-app', has_task=True), 'dev')

        # 2) Scenario B (unlinked, no stage keyword) writes empty stage and exposes session_key
        wt_unlinked = self.root / 'workspaces' / 'notes' / 'notes-scratch'
        wt_unlinked.mkdir(parents=True)
        res_b = hook_ping.record_heartbeat(
            runtime='claude',
            event='session_start',
            cwd=str(wt_unlinked),
            session_id='sess-notes-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(res_b['action'], 'written')
        self.assertEqual(res_b['scenario'], 'B')
        self.assertEqual(res_b['stage'], '')
        self.assertIsNone(res_b['task_id'])

        direct = sense.read_direct_sessions(self.db_path, now=self.now + 2)
        by_sk = {w['session_key']: w for w in direct}
        self.assertIn('claude:sess-notes-1', by_sk)
        self.assertEqual(by_sk['claude:sess-notes-1']['stage'], '')
        self.assertIsNone(by_sk['claude:sess-notes-1']['task_id'])

        # 3) Tracked task without keyword keeps 'dev' default
        self._add_task('gamma-1', 'gamma', 'running', last_at=self.now - 10)
        wt_tracked = self.root / 'workspaces' / 'gamma' / 'gamma-scratch'
        wt_tracked.mkdir(parents=True)
        res_a = hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_tracked),
            session_id='sess-gamma-1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(res_a['scenario'], 'A')
        self.assertEqual(res_a['task_id'], 'gamma-1')
        self.assertEqual(res_a['stage'], 'dev')

        # 4) Explicitly bound harness_session (substrate='hook') stays pinned across subsequent heartbeats
        #    even when a newer open task exists in the same project, and releases once closed.
        self._add_task('gamma-2', 'gamma', 'running', last_at=self.now + 5)
        db = sqlite3.connect(self.db_path)
        db.execute(
            "UPDATE harness_session SET substrate='hook', task_id='gamma-1' WHERE session_key='codex:sess-gamma-1'"
        )
        db.commit()
        db.close()

        res_keep = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_tracked),
            session_id='sess-gamma-1',
            db_path=str(self.db_path),
            now=self.now + 30,
        )
        self.assertEqual(res_keep['action'], 'written')
        self.assertEqual(res_keep['task_id'], 'gamma-1')

        # Once gamma-1 closes, the next heartbeat is no longer pinned to the closed task
        db = sqlite3.connect(self.db_path)
        db.execute("UPDATE task SET state='closed' WHERE id='gamma-1'")
        db.commit()
        db.close()
        res_after_close = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_tracked),
            session_id='sess-gamma-1',
            db_path=str(self.db_path),
            now=self.now + 60,
        )
        self.assertEqual(res_after_close['action'], 'written')
        self.assertEqual(res_after_close['task_id'], 'gamma-2')

    def test_issue11_h1_h4_hub_merge_preserves_session_key_and_conflict_isolation(self):
        # H1: Overlapping Hub summary + direct hook preserves Hub metadata AND keeps session_key / task_id
        wt_gamma = self.root / 'workspaces' / 'gamma' / 'gamma-scratch'
        wt_gamma.mkdir(parents=True)
        hb = hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_gamma),
            session_id='s1',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(hb['session_key'], 'codex:s1')

        hub_overlap = self.root / 'hub_h1.sqlite3'
        _seed_minimal_hub_db(
            hub_overlap,
            self.now,
            active_workers=[
                {
                    'worktree': 'gamma-scratch',
                    'project': 'gamma',
                    'agent': 'codex',
                    'stage': '',
                    'task_id': '',
                    'host': 'local',
                    'owner_bot': 'bot:Gamma',
                },
                {
                    'worktree': 'shared-wt',
                    'project': 'alpha',
                    'agent': 'codex',
                    'stage': '',
                    'task_id': '',
                },
            ],
            stale=False,
        )
        # Cross-project direct worker sharing bare worktree name 'shared-wt' in project 'beta'
        wt_beta = self.root / 'workspaces' / 'beta' / 'shared-wt'
        wt_beta.mkdir(parents=True)
        hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_beta),
            session_id='beta-s1',
            db_path=str(self.db_path),
            now=self.now,
        )

        # Before register: merged gamma worker has session_key='codex:s1', Hub metadata preserved;
        # alpha's shared-wt must NOT inherit beta's session_key!
        snap_before = sense.read_hub_sense(hub_path=hub_overlap, now=self.now + 2, tt_db_path=self.db_path)
        by_key = {(w['project'], w['worktree']): w for w in snap_before['active_workers']}
        gamma_w = by_key[('gamma', 'gamma-scratch')]
        self.assertEqual(gamma_w['session_key'], 'codex:s1')
        self.assertEqual(gamma_w['host'], 'local')
        self.assertEqual(gamma_w['owner_bot'], 'bot:Gamma')
        self.assertFalse(gamma_w.get('task_id'))
        self.assertNotIn('session_key', by_key[('alpha', 'shared-wt')])

        # After binding codex:s1 to a task: merged gamma worker carries BOTH session_key and task_id!
        import uuid
        st, created = sense.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'gamma',
                'title': '合併感測綁定測試',
                'priority': 2,
                'stage': '',
                'session_key': 'codex:s1',
                'worktree': 'gamma-scratch',
                'agent': 'codex',
            },
            now=self.now + 5,
        )
        self.assertEqual(st, 201)
        self.assertTrue(created['bound'])
        snap_after = sense.read_hub_sense(hub_path=hub_overlap, now=self.now + 6, tt_db_path=self.db_path)
        gamma_after = [w for w in snap_after['active_workers'] if w['project'] == 'gamma' and w['worktree'] == 'gamma-scratch']
        self.assertEqual(len(gamma_after), 1)
        self.assertEqual(gamma_after[0]['session_key'], 'codex:s1')
        self.assertEqual(gamma_after[0]['task_id'], created['id'])
        self.assertEqual(gamma_after[0]['host'], 'local')

        # H4: Explicit conflicting --project on the same session_key must NOT attribute to gamma's task
        #     or overwrite gamma's binding!
        hb_conflict = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_gamma),
            project='other',
            session_id='s1',
            db_path=str(self.db_path),
            now=self.now + 30,
        )
        self.assertEqual(hb_conflict['project'], 'other')
        self.assertIsNone(hb_conflict['task_id'])
        self.assertFalse(hb_conflict['wrote_hs'])
        # Original binding in gamma remains intact
        direct_after = {w['session_key']: w for w in sense.read_direct_sessions(self.db_path, now=self.now + 35)}
        self.assertEqual(direct_after['codex:s1']['project'], 'gamma')
        self.assertEqual(direct_after['codex:s1']['task_id'], created['id'])

    def test_issue11_round2_stale_hub_snapshot_reconciles_close_rebind_and_session_swap(self):
        import uuid

        wt_solo = self.root / 'workspaces' / 'notes' / 'notes-solo'
        wt_solo.mkdir(parents=True)
        t0 = self.now
        hb0 = hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_solo),
            session_id='s1',
            db_path=str(self.db_path),
            now=t0,
        )
        self.assertEqual(hb0['session_key'], 'codex:s1')

        st1, t1 = sense.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': '舊單一號',
                'priority': 2,
                'stage': '',
                'session_key': 'codex:s1',
                'worktree': 'notes-solo',
                'agent': 'codex',
            },
            now=t0 + 2,
        )
        self.assertEqual(st1, 201)
        self.assertTrue(t1['bound'])

        # Hub snapshot captured while t1 is open with old session_key + task_id + stage='dev'
        hub_stale = self.root / 'hub_round2_stale.sqlite3'
        _seed_minimal_hub_db(
            hub_stale,
            t0 + 21,
            active_workers=[
                {
                    'worktree': 'notes-solo',
                    'project': 'notes',
                    'agent': 'codex',
                    'host': 'local',
                    'session_key': 'codex:s1',
                    'task_id': t1['id'],
                    'stage': 'dev',
                },
            ],
            stale=False,
        )

        # Close t1 at +24s: even before the next heartbeat, standalone Hub summary clears closed task_id
        st_cls, _ = sense.update_studio_task_state(
            self.db_path,
            {'task_id': t1['id'], 'state': 'closed', 'request_id': str(uuid.uuid4())},
            now=t0 + 24,
        )
        self.assertEqual(st_cls, 200)
        snap_before_hb = sense.read_hub_sense(hub_path=hub_stale, now=t0 + 25, tt_db_path=self.db_path)
        w_before_hb = [w for w in snap_before_hb['active_workers'] if w['project'] == 'notes' and w['worktree'] == 'notes-solo']
        self.assertEqual(len(w_before_hb), 1)
        self.assertEqual(w_before_hb[0]['task_id'], '')
        self.assertEqual(w_before_hb[0]['stage'], '')

        # +30s heartbeat releases old closed binding; merged read_hub_sense reconciles stale Hub snapshot
        hb30 = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_solo),
            session_id='s1',
            db_path=str(self.db_path),
            now=t0 + 30,
        )
        self.assertIsNone(hb30['task_id'])
        snap31 = sense.read_hub_sense(hub_path=hub_stale, now=t0 + 31, tt_db_path=self.db_path)
        w31 = [w for w in snap31['active_workers'] if w['project'] == 'notes' and w['worktree'] == 'notes-solo']
        self.assertEqual(len(w31), 1)
        self.assertEqual(w31[0]['session_key'], 'codex:s1')
        self.assertEqual(w31[0]['task_id'], '')
        self.assertEqual(w31[0]['stage'], '')
        self.assertEqual(w31[0]['host'], 'local')

        # +32s re-bind new task t2 -> merged read_hub_sense immediately reflects t2 (not stale t1!)
        st2, t2 = sense.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': '新單二號',
                'priority': 2,
                'stage': '',
                'session_key': 'codex:s1',
                'worktree': 'notes-solo',
                'agent': 'codex',
            },
            now=t0 + 32,
        )
        self.assertEqual(st2, 201)
        snap33 = sense.read_hub_sense(hub_path=hub_stale, now=t0 + 33, tt_db_path=self.db_path)
        w33 = [w for w in snap33['active_workers'] if w['project'] == 'notes' and w['worktree'] == 'notes-solo']
        self.assertEqual(len(w33), 1)
        self.assertEqual(w33[0]['session_key'], 'codex:s1')
        self.assertEqual(w33[0]['task_id'], t2['id'])
        self.assertEqual(w33[0]['host'], 'local')

        # Session swap: s1 stops at +40s, s2 starts in same worktree at +44s while Hub still holds s1/t1
        hook_ping.record_heartbeat(
            runtime='codex',
            event='stop',
            cwd=str(wt_solo),
            session_id='s1',
            db_path=str(self.db_path),
            now=t0 + 40,
        )
        # Also close t2 so s2 starts genuinely unlinked
        sense.update_studio_task_state(
            self.db_path,
            {'task_id': t2['id'], 'state': 'closed', 'request_id': str(uuid.uuid4())},
            now=t0 + 41,
        )
        hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_solo),
            session_id='s2',
            db_path=str(self.db_path),
            now=t0 + 44,
        )
        snap46 = sense.read_hub_sense(hub_path=hub_stale, now=t0 + 46, tt_db_path=self.db_path)
        w46 = [w for w in snap46['active_workers'] if w['project'] == 'notes' and w['worktree'] == 'notes-solo']
        self.assertEqual(len(w46), 1)
        self.assertEqual(w46[0]['session_key'], 'codex:s2')
        self.assertEqual(w46[0]['task_id'], '')
        self.assertEqual(w46[0]['stage'], '')
        self.assertEqual(w46[0]['host'], 'local')
        # Registering with the merged key (codex:s2) succeeds 201 bound=True
        st3, t3 = sense.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': 's2 補建追蹤單',
                'priority': 2,
                'session_key': w46[0]['session_key'],
                'worktree': 'notes-solo',
                'agent': 'codex',
            },
            now=t0 + 47,
        )
        self.assertEqual(st3, 201)
        self.assertTrue(t3['bound'])

    def test_issue11_round2_explicit_task_id_respects_closed_and_cross_project_protection(self):
        import uuid

        wt_notes = self.root / 'workspaces' / 'notes' / 'notes-exp'
        wt_notes.mkdir(parents=True)
        t0 = self.now
        self._add_task('notes-1', 'notes', 'running', last_at=t0 - 10)
        self._add_task('notes-2', 'notes', 'running', last_at=t0 - 5)
        self._add_task('other-1', 'other', 'running', last_at=t0 - 5)

        hb0 = hook_ping.record_heartbeat(
            runtime='codex',
            event='session_start',
            cwd=str(wt_notes),
            session_id='s-exp',
            task_id='notes-1',
            db_path=str(self.db_path),
            now=t0,
        )
        self.assertEqual(hb0['task_id'], 'notes-1')
        self.assertTrue(hb0['wrote_hs'])

        # 1) Conflicting explicit project='other' WITH original task_id='notes-1': rejected, notes-1 last_seen_at untouched
        hb_c1 = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_notes),
            session_id='s-exp',
            project='other',
            task_id='notes-1',
            db_path=str(self.db_path),
            now=t0 + 30,
        )
        self.assertIsNone(hb_c1['task_id'])
        self.assertFalse(hb_c1['wrote_hs'])
        self.assertFalse(hb_c1['wrote_hd'])

        # 2) Conflicting explicit project='other' WITH open task_id='other-1': rejected, notes-1 binding untouched
        hb_c2 = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_notes),
            session_id='s-exp',
            project='other',
            task_id='other-1',
            db_path=str(self.db_path),
            now=t0 + 35,
        )
        self.assertIsNone(hb_c2['task_id'])
        self.assertFalse(hb_c2['wrote_hs'])
        self.assertFalse(hb_c2['wrote_hd'])

        # 3) Conflicting explicit task_id='other-1' even without --project: rejected, notes-1 binding untouched
        hb_c3 = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_notes),
            session_id='s-exp',
            task_id='other-1',
            db_path=str(self.db_path),
            now=t0 + 40,
        )
        self.assertIsNone(hb_c3['task_id'])
        self.assertFalse(hb_c3['wrote_hs'])
        self.assertFalse(hb_c3['wrote_hd'])

        db = sqlite3.connect(self.db_path)
        hs_row = db.execute(
            "SELECT task_id, last_seen_at, state FROM harness_session WHERE session_key='codex:s-exp'"
        ).fetchone()
        db.close()
        self.assertEqual(hs_row, ('notes-1', t0, 'active'))

        # 4) Legitimate same-project explicit reassignment to open 'notes-2' still succeeds
        hb_ok = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_notes),
            session_id='s-exp',
            task_id='notes-2',
            db_path=str(self.db_path),
            now=t0 + 45,
        )
        self.assertEqual(hb_ok['task_id'], 'notes-2')
        self.assertTrue(hb_ok['wrote_hs'])

        # 5) Close sole remaining bound task 'notes-2' (and 'notes-1'), then heartbeat still passing old --task-id notes-2:
        #    must NOT re-attribute closed task or write active harness_session, must release binding so re-register gets 201!
        db = sqlite3.connect(self.db_path)
        db.execute("UPDATE task SET state='closed' WHERE id IN ('notes-1', 'notes-2')")
        db.commit()
        db.close()

        hb_closed = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_notes),
            session_id='s-exp',
            task_id='notes-2',
            db_path=str(self.db_path),
            now=t0 + 80,
        )
        self.assertEqual(hb_closed['scenario'], 'B')
        self.assertIsNone(hb_closed['task_id'])
        self.assertFalse(hb_closed['wrote_hs'])
        self.assertTrue(hb_closed['wrote_hd'])

        st_new, created_new = sense.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': '結案後即使殘留舊 TT_TASK_ID 也能補建',
                'priority': 2,
                'session_key': 'codex:s-exp',
                'worktree': 'notes-exp',
                'agent': 'codex',
            },
            now=t0 + 81,
        )
        self.assertEqual(st_new, 201)
        self.assertTrue(created_new['bound'])

        # 6) Round 3 H1: Subsequent heartbeats still carrying the stale closed same-project
        #    TT_PROJECT=notes + TT_TASK_ID=notes-2 past the 120s TTL must continue attributing
        #    to the newly bound open task B across harness_session, hook_delivery, direct & Hub sense!
        hub_r3 = self.root / 'hub_round3_stale.sqlite3'
        _seed_minimal_hub_db(
            hub_r3,
            t0 + 82,
            active_workers=[
                {
                    'worktree': 'notes-exp',
                    'project': 'notes',
                    'agent': 'codex',
                    'host': 'local',
                    'session_key': 'codex:s-exp',
                    'task_id': '',
                    'stage': '',
                },
            ],
            stale=False,
        )
        with patch.dict(os.environ, {'TT_PROJECT': 'notes', 'TT_TASK_ID': 'notes-2'}):
            for offset in (110, 150, 210):
                hb_cont = hook_ping.record_heartbeat(
                    runtime='codex',
                    event='tool_use',
                    cwd=str(wt_notes),
                    session_id='s-exp',
                    db_path=str(self.db_path),
                    now=t0 + offset,
                )
                self.assertEqual(hb_cont['action'], 'written')
                self.assertEqual(hb_cont['task_id'], created_new['id'])
                self.assertTrue(hb_cont['wrote_hs'])
                self.assertTrue(hb_cont['wrote_hd'])

        db = sqlite3.connect(self.db_path)
        hs_after = db.execute(
            "SELECT task_id, last_seen_at, state FROM harness_session WHERE session_key='codex:s-exp'"
        ).fetchone()
        hd_after = db.execute(
            """SELECT task_id, seen_at, canonical_event
               FROM hook_delivery
               WHERE external_session_id='codex:s-exp'
               ORDER BY seen_at DESC, rowid DESC LIMIT 1"""
        ).fetchone()
        db.close()
        self.assertEqual(hs_after, (created_new['id'], t0 + 210, 'active'))
        self.assertEqual(hd_after, (created_new['id'], t0 + 210, 'heartbeat_active'))

        # Past +120s from B's initial last_seen_at (t0+80 -> t0+211): both direct and merged Hub sense show B!
        direct_r3 = {w['session_key']: w for w in sense.read_direct_sessions(self.db_path, now=t0 + 211)}
        self.assertIn('codex:s-exp', direct_r3)
        self.assertEqual(direct_r3['codex:s-exp']['task_id'], created_new['id'])
        self.assertEqual(direct_r3['codex:s-exp']['seen_at'], t0 + 210)

        merged_r3 = sense.read_hub_sense(hub_path=hub_r3, now=t0 + 212, tt_db_path=self.db_path)
        w_r3 = [w for w in merged_r3['active_workers'] if w['project'] == 'notes' and w['worktree'] == 'notes-exp']
        self.assertEqual(len(w_r3), 1)
        self.assertEqual(w_r3[0]['session_key'], 'codex:s-exp')
        self.assertEqual(w_r3[0]['task_id'], created_new['id'])
        self.assertEqual(w_r3[0]['host'], 'local')

        # Cross-project stale closed ID must STILL be rejected without touching B!
        self._add_task('other-closed', 'other', 'closed', last_at=t0)
        hb_cross_closed = hook_ping.record_heartbeat(
            runtime='codex',
            event='tool_use',
            cwd=str(wt_notes),
            session_id='s-exp',
            task_id='other-closed',
            db_path=str(self.db_path),
            now=t0 + 240,
        )
        self.assertIsNone(hb_cross_closed['task_id'])
        self.assertFalse(hb_cross_closed['wrote_hs'])
        self.assertFalse(hb_cross_closed['wrote_hd'])
        db = sqlite3.connect(self.db_path)
        hs_untouched = db.execute(
            "SELECT task_id, last_seen_at FROM harness_session WHERE session_key='codex:s-exp'"
        ).fetchone()
        db.close()
        self.assertEqual(hs_untouched, (created_new['id'], t0 + 210))


if __name__ == '__main__':
    unittest.main()
