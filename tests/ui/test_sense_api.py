"""Tests for real-time sensing enrichment (/api/tasks), Hub DB reader (/api/sense),
manual sense trigger (POST /api/sense/run), manual nudge (POST /api/tasks/<id>/nudge),
and SSE notification on cw_factory.sqlite3 sense_state changes.

Runs strictly inside a temporary sandbox with isolated temporary DBs and stub binaries.
"""
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

from ttenv import FIXTURES, load
import ui_synth

SERVER = load('server')
events = vars(__import__('tt.ui.events', fromlist=['x']))
sense = vars(__import__('tt.ui.sense', fromlist=['x']))
migrate = load('migrate')


def _make_stub_script(folder, name, body):
    path = Path(folder) / name
    path.write_text('#!/usr/bin/env python3\n' + body, encoding='utf-8')
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def _seed_hub_db(path, now, *, stale=False, active_workers=None, stalled=1, starved=1,
                 pending_mail=2, active_decisions=6, mac_mini_online=False, wal_mode=False):
    db = sqlite3.connect(path)
    if wal_mode:
        db.execute('PRAGMA journal_mode=WAL')
    db.executescript("""
        CREATE TABLE IF NOT EXISTS sense_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mailbox (
            id TEXT PRIMARY KEY,
            from_agent TEXT,
            to_agent TEXT,
            subject TEXT,
            body TEXT,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS decisions (
            id TEXT PRIMARY KEY,
            scope TEXT,
            topic TEXT,
            decision TEXT,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
    """)
    last_run = now - (300 if stale else 12)
    workers = active_workers if active_workers is not None else [
        {'task_id': 'beta-ctx-pr-a', 'worker': 'beta-rev-pr353', 'project': 'beta'}
    ]
    rows = [
        ('last_run_at', str(last_run), last_run),
        ('active_workers_json', json.dumps(workers), last_run),
        ('stalled_count', str(stalled), last_run),
        ('starved_count', str(starved), last_run),
        ('mac_mini_online', '1' if mac_mini_online else '0', last_run),
        ('summary_json', json.dumps({'stalled_count': stalled, 'starved_count': starved}), last_run),
    ]
    db.executemany('INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)', rows)
    db.execute('DELETE FROM mailbox')
    for i in range(pending_mail):
        db.execute(
            "INSERT INTO mailbox(id, from_agent, to_agent, subject, body, status, created_at) "
            "VALUES (?,?,?,?,?,'pending',?)",
            (f'm-pend-{i}', 'ui:tt', 'bot:TT-Lead', 'subj', 'body', now - 10),
        )
    db.execute(
        "INSERT INTO mailbox(id, from_agent, to_agent, subject, body, status, created_at) "
        "VALUES ('m-ack','ui:tt','bot:TT-Lead','done','body','acked',?)",
        (now - 50,),
    )
    db.execute('DELETE FROM decisions')
    for i in range(active_decisions):
        db.execute(
            "INSERT INTO decisions(id, scope, topic, decision, status, created_at, updated_at) "
            "VALUES (?,'global','topic','dec','active',?,?)",
            (f'd-act-{i}', now - 100, now - 100),
        )
    db.execute(
        "INSERT INTO decisions(id, scope, topic, decision, status, created_at, updated_at) "
        "VALUES ('d-old','global','old','old','superseded',?,?)",
        (now - 200, now - 200),
    )
    db.commit()
    db.close()


class SenseApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-sense-test-')
        self.addCleanup(self.folder.cleanup)
        self.now = int(time.time())
        self.db_path = ui_synth.new_db(self.folder.name)
        migrate['ensure_ai_native'](self.db_path)
        self.hub_path = Path(self.folder.name) / 'hub.sqlite3'
        self.factory_cfg = Path(self.folder.name) / 'factory.toml'
        self.factory_cfg.write_text(
            '[defaults]\n'
            'owner_bot = "bot:Lead"\n\n'
            '[projects.alpha]\n'
            'owner_bot = "bot:Alpha-Lead"\n\n'
            '[projects.beta]\n'
            'owner_bot = "bot:Beta-Lead"\n\n'
            '[projects.gamma]\n'
            'owner_bot = "bot:Gamma-Lead"\n\n'
            '[projects.sec_audit]\n'
            'owner_bot = "bot:Sec-Audit-Lead"\n'
            'confidential = true\n\n'
            '[projects.delta]\n'
            'owner_bot = "bot:Delta-Lead"\n\n'
            '[projects.tt]\n'
            'owner_bot = "bot:TT-Lead"\n\n'
            '[projects.ops]\n'
            'owner_bot = "bot:Architect"\n',
            encoding='utf-8',
        )
        cfg_patch = patch.dict(os.environ, {'TT_FACTORY_CONFIG': str(self.factory_cfg)})
        cfg_patch.start()
        self.addCleanup(cfg_patch.stop)

        db = sqlite3.connect(self.db_path)

        def add(tid, proj, st, **kw):
            ui_synth.add_task(db, tid, proj, st, self.now, **kw)
        add(
            'beta-ctx-pr-a', 'beta', 'running',
            title='實作核心感知管線 PR-A', priority=1, runner='active',
            last_at=self.now - 120,
            handoff_ref=f'live_state=live|live_worker=beta-rev-pr353|live_seen={self.now - 15}|stall_reason=none|pr_ci=pass',
        )
        add(
            'beta-ctx-pr-b', 'beta', 'waiting',
            title='接續排隊任務 PR-B', priority=1, runner='idle',
            last_at=self.now - 600,
            handoff_ref='live_state=queued|after=beta-ctx-pr-a,beta-closed-parent',
        )
        add(
            'beta-dep-only', 'beta', 'ready',
            title='透過 dep 表依賴 PR-A', priority=2, runner='unknown',
            last_at=self.now - 900,
        )
        add(
            'beta-closed-parent', 'beta', 'closed',
            title='已結案前置任務', priority=2, runner='idle',
            last_at=self.now - 7200,
            handoff_ref='live_state=stalled|stall_reason=no_active_worker|pr_ci=merged',
        )
        add(
            'alpha-stalled-1', 'alpha', 'running',
            title='無活躍 Worker 卡住任務', priority=0, runner='idle',
            last_at=self.now - 2700,
            handoff_ref='live_state=stalled|stall_reason=no_active_worker|pr_ci=unknown',
        )
        add(
            'tt-ci-fail', 'tt', 'review',
            title='CI 紅燈待修復', priority=0, runner='idle',
            last_at=self.now - 1800,
            handoff_ref='live_state=stalled|stall_reason=ci_failed|pr_ci=fail',
        )
        add(
            'ops-wait-human', 'ops', 'waiting',
            title='等待人工核准', priority=1, runner='unknown',
            last_at=self.now - 3600,
        )
        add(
            'gamma-paused', 'gamma', 'running',
            title='已暫停任務', priority=2, paused=1, paused_at=self.now - 300,
            last_at=self.now - 1200,
        )
        add(
            'delta-hs-live', 'delta', 'running',
            title='由 harness_session 推導 LIVE', priority=1, runner='unknown',
            last_at=self.now - 180,
        )
        add(
            'unknown-proj-1', 'customproj', 'ready',
            title='自訂專案待開工', priority=3, runner='unknown',
            last_at=self.now - 10800,
            handoff_ref='live_state=starved|stall_reason=starved_project_idle',
        )
        db.execute("INSERT INTO dep VALUES ('beta-ctx-pr-b','beta-ctx-pr-a','DONE','run-a')")
        db.execute("INSERT INTO dep VALUES ('beta-dep-only','beta-ctx-pr-a','MERGED','main')")
        db.execute("INSERT INTO dep VALUES ('beta-dep-only','beta-closed-parent','DONE','run-old')")
        db.execute(
            """INSERT INTO harness_session(session_key,task_id,run_id,harness,state,handle,worktree_path,started_at,last_seen_at)
               VALUES ('orca:delta-1','delta-hs-live','r1','codex','active','delta-wt-01','/tmp/delta-wt-01',?,?)""",
            (self.now - 600, self.now - 25),
        )
        db.commit()
        db.close()

    def _start_server(self, hub_path=None):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(hub_path) if hub_path is not None else str(self.hub_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = events['Hub'](srv.database, srv.stop_event, tick=0.05, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False, host_override=None):
        host = host_override or f'127.0.0.1:{srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({
                'Origin': 'http://' + host,
                'X-CSRF-Token': srv.csrf,
                'Content-Type': 'application/json',
            })
        elif body is not None:
            headers['Content-Type'] = 'application/json'
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=10)
        try:
            conn.request(method, path, None if body is None else json.dumps(body), headers)
            resp = conn.getresponse()
            raw = resp.read()
            ctype = resp.getheader('Content-Type', '')
            parsed = json.loads(raw) if raw and ctype.startswith('application/json') else raw
            return resp.status, dict(resp.getheaders()), parsed
        finally:
            conn.close()

    def test_tasks_live_sensing_fields_and_unmet_deps(self):
        srv = self._start_server()
        status, _, payload = self._call(srv, 'GET', '/api/tasks')
        self.assertEqual(status, 200)
        by_id = {t['id']: t for t in payload['tasks']}

        # Explicit handoff_ref live task
        a = by_id['beta-ctx-pr-a']
        self.assertEqual(a['live_state'], 'live')
        self.assertEqual(a['live_worker'], 'beta-rev-pr353')
        self.assertEqual(a['live_seen_at'], self.now - 15)
        self.assertEqual(a['stall_reason'], 'none')
        self.assertEqual(a['pr_ci'], 'pass')
        self.assertGreaterEqual(a['idle_mins'], 1)
        self.assertEqual(a['unmet_deps'], [])

        # Queued task: union of dep table + after=, deduplicated, closed parent excluded!
        b = by_id['beta-ctx-pr-b']
        self.assertEqual(b['live_state'], 'queued')
        self.assertEqual(b['unmet_deps'], ['beta-ctx-pr-a'])

        # Dep-only task without handoff_ref: fallback live_state='queued', closed parent excluded
        dep_only = by_id['beta-dep-only']
        self.assertEqual(dep_only['live_state'], 'queued')
        self.assertEqual(dep_only['unmet_deps'], ['beta-ctx-pr-a'])

        # Closed task always reports idle/none/no unmet_deps even if stale handoff_ref exists
        closed = by_id['beta-closed-parent']
        self.assertEqual(closed['live_state'], 'idle')
        self.assertIsNone(closed['live_worker'])
        self.assertEqual(closed['stall_reason'], 'none')
        self.assertEqual(closed['pr_ci'], 'merged')
        self.assertEqual(closed['unmet_deps'], [])

        # Stalled & CI fail tasks
        self.assertEqual(by_id['alpha-stalled-1']['live_state'], 'stalled')
        self.assertEqual(by_id['alpha-stalled-1']['stall_reason'], 'no_active_worker')
        self.assertGreaterEqual(by_id['alpha-stalled-1']['idle_mins'], 44)
        self.assertEqual(by_id['tt-ci-fail']['live_state'], 'stalled')
        self.assertEqual(by_id['tt-ci-fail']['stall_reason'], 'ci_failed')
        self.assertEqual(by_id['tt-ci-fail']['pr_ci'], 'fail')

        # Fallback waiting / paused
        self.assertEqual(by_id['ops-wait-human']['live_state'], 'waiting')
        self.assertEqual(by_id['gamma-paused']['live_state'], 'waiting')

        # Fallback harness_session active worker
        hs = by_id['delta-hs-live']
        self.assertEqual(hs['live_state'], 'live')
        self.assertEqual(hs['live_worker'], 'delta-wt-01')
        self.assertEqual(hs['live_seen_at'], self.now - 25)

        # Single-task read matches list read on every sensing key
        for tid in ('beta-ctx-pr-a', 'beta-ctx-pr-b', 'beta-dep-only', 'delta-hs-live', 'tt-ci-fail'):
            st_one, _, single = self._call(srv, 'GET', '/api/tasks/' + tid)
            self.assertEqual(st_one, 200)
            for k in ('live_state', 'live_worker', 'live_seen_at', 'stall_reason', 'pr_ci', 'unmet_deps'):
                self.assertEqual(single[k], by_id[tid][k], f'{tid}.{k}')

    def test_a_waiting_task_held_back_by_a_dependency_is_queued_whatever_the_sensor_filed(self):
        """The sensor writes live_state=waiting on every waiting task, also on one that --after still holds back.
        Its unmet parents are known here, so it reports 'queued' (what the views mark as waiting for a parent),
        exactly as it does before the sensor's first pass."""
        enrich = sense['enrich_task']
        now = self.now

        def row(state='waiting', handoff_ref=None, paused=0):
            return {'id': 'child', 'state': state, 'paused': paused, 'runner': 'idle', 'last_at': now - 600,
                    'term': None, 'handoff_ref': handoff_ref}

        sensed = 'complexity=C1|stage=dev|live_state=waiting|stall_reason=none'
        before = enrich(row(), now, dep_unmet=('parent',))
        after = enrich(row(handoff_ref=sensed), now, dep_unmet=('parent',))
        self.assertEqual((before['live_state'], before['unmet_deps']), ('queued', ['parent']))
        self.assertEqual((after['live_state'], after['unmet_deps']), ('queued', ['parent']),
                         'the sensor passing over the task does not take the mark away')
        # after= in handoff_ref with an open parent counts the same as the dependency table
        via_ref = enrich(row(handoff_ref=sensed + '|after=parent'), now, task_states={'parent': 'running'})
        self.assertEqual((via_ref['live_state'], via_ref['unmet_deps']), ('queued', ['parent']))
        for state in ('ready', 'draft'):
            self.assertEqual(enrich(row(state, sensed), now, dep_unmet=('parent',))['live_state'], 'queued', state)

        # Nothing holds it back any more: it is plainly waiting
        self.assertEqual(enrich(row(handoff_ref=sensed), now)['live_state'], 'waiting')
        done = enrich(row(handoff_ref=sensed + '|after=parent'), now, task_states={'parent': 'closed'})
        self.assertEqual((done['live_state'], done['unmet_deps']), ('waiting', []))
        # Waiting on a person, not on a parent: a pause and a decision stay 'waiting'
        self.assertEqual(enrich(row(handoff_ref=sensed, paused=1), now, dep_unmet=('parent',))['live_state'], 'waiting')
        self.assertEqual(enrich(row('decision', sensed), now, dep_unmet=('parent',))['live_state'], 'waiting')
        # Every other verdict of the sensor stands
        for verdict in ('stalled', 'starved', 'idle', 'live'):
            got = enrich(row('ready', f'live_state={verdict}|live_seen={now - 5}'), now, dep_unmet=('parent',))
            self.assertEqual(got['live_state'], verdict, verdict)

    def test_live_claims_expire_without_a_recent_sighting(self):
        """A live claim is only as good as its last sighting: once the sensor (or the agent's own heartbeat)
        has been silent for LIVE_CLAIM_TTL_SEC the task stops reporting live, its worker and its live stage."""
        enrich = sense['enrich_task']
        ttl = sense['LIVE_CLAIM_TTL_SEC']
        self.assertEqual(ttl, sense['STALE_SENSOR_SEC'], 'same limit as the stale-sensor flag of /api/sense')
        now = self.now

        def row(handoff_ref=None, runner='unknown'):
            return {'id': 't-1', 'state': 'running', 'paused': 0, 'runner': runner, 'last_at': now - 4000,
                    'term': None, 'handoff_ref': handoff_ref}

        def claim(seen):
            return f'live_state=live|live_worker=wt-1|live_stage=review|live_seen={seen}|stall_reason=none'

        fresh = enrich(row(claim(now - 15)), now)
        self.assertEqual((fresh['live_state'], fresh['live_worker'], fresh['live_stage']), ('live', 'wt-1', 'review'))
        edge = enrich(row(claim(now - ttl)), now)
        self.assertEqual(edge['live_state'], 'live', 'exactly at the limit still counts')

        expired = enrich(row(claim(now - ttl - 1)), now)
        self.assertEqual(expired['live_state'], 'idle')
        self.assertIsNone(expired['live_worker'])
        self.assertEqual(expired['live_stage'], '')
        self.assertEqual(expired['live_seen_at'], now - ttl - 1, 'the last sighting itself is still reported')

        # No sighting time at all: nothing to judge the claim by, so it stands
        undated = enrich(row('live_state=live|live_worker=wt-1'), now)
        self.assertEqual((undated['live_state'], undated['live_worker']), ('live', 'wt-1'))

        # Derived from an agent session: a session left 'active' by an agent that went away expires the same way
        session = {'state': 'active', 'handle': 'wt-hs', 'worktree_path': None, 'harness': 'claude',
                   'last_seen_at': now - 25}
        self.assertEqual(enrich(row(), now, session=session)['live_state'], 'live')
        gone = enrich(row(), now, session=dict(session, last_seen_at=now - ttl - 60))
        self.assertEqual(gone['live_state'], 'idle')
        self.assertIsNone(gone['live_worker'])

        # The sensor went quiet but the agent's own session still reports: the newer of the two sightings counts,
        # so a task somebody is on is not turned idle just because the sensor's note about it is old
        old_claim = claim(now - ttl - 600)
        kept = enrich(row(old_claim), now, session=dict(session, last_seen_at=now - 5))
        self.assertEqual((kept['live_state'], kept['live_worker']), ('live', 'wt-1'))
        self.assertEqual(kept['live_seen_at'], now - 5, 'the sighting reported is the newer one')
        # ...a session that is no longer active vouches for nothing, however recent its last word
        ended = enrich(row(old_claim), now, session=dict(session, state='idle', last_seen_at=now - 5))
        self.assertEqual(ended['live_state'], 'idle')
        self.assertEqual(ended['live_seen_at'], now - ttl - 600)
        # ...nor does an active session that has itself been silent past the limit
        both_old = enrich(row(old_claim), now, session=dict(session, last_seen_at=now - ttl - 1))
        self.assertEqual(both_old['live_state'], 'idle')
        # ...and a newer sensor note is not replaced by an older session heartbeat
        newer_note = enrich(row(claim(now - 3)), now, session=dict(session, last_seen_at=now - 90))
        self.assertEqual(newer_note['live_seen_at'], now - 3)

        # Only the live claim expires; a stall verdict is not a liveness claim
        stalled = enrich(row(f'live_state=stalled|stall_reason=no_active_worker|live_seen={now - 9000}'), now)
        self.assertEqual((stalled['live_state'], stalled['stall_reason']), ('stalled', 'no_active_worker'))

    def test_sense_endpoint_missing_and_populated_hub_db_and_sse(self):
        # 1. Missing hub DB -> graceful zeros, stale_sensor=True, file NOT created
        self.assertFalse(self.hub_path.exists())
        srv = self._start_server(self.hub_path)
        status, _, missing = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(status, 200)
        self.assertEqual(missing, dict(
            ok=True,
            last_sense_at=None,
            sensor_age_s=None,
            stale_sensor=True,
            active_workers_count=0,
            active_workers=[],
            active_bots_count=0,
            active_bots=[],
            stalled_count=0,
            starved_count=0,
            mail_pending_count=0,
            mem_count=0,
            mac_mini_online=False,
            mac_mini_reported=False,
            dispatcher_status=dict(
                active=False,
                bot_working=False,
                bot_name='',
                active_dispatch_tasks=[],
                recent_dispatches=[],
            ),
            dispatcher_name='',
            dispatcher_label='總指揮',
        ))
        self.assertFalse(self.hub_path.exists())
        self.assertEqual(self._call(srv, 'GET', '/api/sense', host_override='evil.test')[0], 403)

        # 2. Populate mock cw_factory.sqlite3 -> fresh sensing payload + SSE poll rev changes
        rev_before = self._call(srv, 'GET', '/api/events/poll?since=init')[2]['rev']
        _seed_hub_db(self.hub_path, self.now, stale=False, stalled=2, starved=1,
                     pending_mail=3, active_decisions=7, mac_mini_online=True)
        status, _, fresh = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(status, 200)
        self.assertTrue(fresh['ok'])
        self.assertFalse(fresh['stale_sensor'])
        self.assertEqual(fresh['active_workers_count'], 1)
        self.assertEqual(fresh['stalled_count'], 2)
        self.assertEqual(fresh['starved_count'], 1)
        self.assertEqual(fresh['mail_pending_count'], 3)
        self.assertEqual(fresh['mem_count'], 7)
        self.assertTrue(fresh['mac_mini_online'])
        self.assertTrue(fresh['mac_mini_reported'])
        self.assertIsInstance(fresh['sensor_age_s'], int)

        # A sensor that never looks at the remote host: "not online" is then "not reported", not an outage
        with sqlite3.connect(self.hub_path) as hub:
            hub.execute("DELETE FROM sense_state WHERE key IN ('mac_mini_online', 'remote_hub_online')")
        unreported = sense['read_hub_sense'](self.hub_path, now=self.now)
        self.assertFalse(unreported['stale_sensor'])
        self.assertFalse(unreported['mac_mini_online'])
        self.assertFalse(unreported['mac_mini_reported'])
        _seed_hub_db(self.hub_path, self.now, stale=False, stalled=2, starved=1,
                     pending_mail=3, active_decisions=7, mac_mini_online=False)
        reported_off = sense['read_hub_sense'](self.hub_path, now=self.now)
        self.assertFalse(reported_off['mac_mini_online'])
        self.assertTrue(reported_off['mac_mini_reported'], 'the sensor looked and the host was away')
        _seed_hub_db(self.hub_path, self.now, stale=False, stalled=2, starved=1,
                     pending_mail=3, active_decisions=7, mac_mini_online=True)

        # Watcher picks up hub_db changes within a few ticks
        changed = False
        for _ in range(40):
            poll = self._call(srv, 'GET', '/api/events/poll?since=' + rev_before)[2]
            if poll['changed']:
                changed = True
                break
            time.sleep(0.05)
        self.assertTrue(changed, 'SSE watcher did not detect cw_factory.sqlite3 sense_state update')

        # 3. Stale sensor (> 180s old) -> stale_sensor=True
        _seed_hub_db(self.hub_path, self.now, stale=True)
        status, _, stale_body = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(status, 200)
        self.assertTrue(stale_body['stale_sensor'])
        self.assertGreater(stale_body['sensor_age_s'], 180)

    def test_sense_run_post_with_stub_binary_and_failures(self):
        srv = self._start_server(self.hub_path)
        # Missing CSRF -> 403
        self.assertEqual(self._call(srv, 'POST', '/api/sense/run', {}, csrf=False)[0], 403)

        # Unavailable binary -> 503
        with patch.dict(os.environ, {'TT_SENSE_BIN': str(Path(self.folder.name) / 'no-such-bin'), 'PATH': ''}):
            status, _, err = self._call(srv, 'POST', '/api/sense/run', {}, csrf=True)
            self.assertEqual(status, 503)
            self.assertFalse(err['ok'])

        # Valid stub binary writes to cw_factory.sqlite3 and prints JSON
        args_file = Path(self.folder.name) / 'sense-args.json'
        stub = _make_stub_script(
            self.folder.name,
            'stub-tt-sense',
            f"""
import json, sqlite3, sys, time
Path_args = {str(args_file)!r}
argv = sys.argv[1:]
with open(Path_args, 'w') as f:
    json.dump(argv, f)
hub = argv[argv.index('--hub-db') + 1]
now = int(time.time())
db = sqlite3.connect(hub)
db.executescript('''
    CREATE TABLE IF NOT EXISTS sense_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mailbox (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
''')
db.executemany('INSERT OR REPLACE INTO sense_state VALUES (?,?,?)', [
    ('last_run_at', str(now), now),
    ('active_workers_json', json.dumps([{{'worker': 'stub-w1'}}]), now),
    ('stalled_count', '1', now),
    ('starved_count', '0', now),
    ('mac_mini_online', '0', now),
])
db.commit()
db.close()
print(json.dumps({{'scanned': 10, 'live': 1, 'stalled': 1}}))
""",
        )
        with patch.dict(os.environ, {'TT_SENSE_BIN': str(stub)}):
            status, _, res = self._call(srv, 'POST', '/api/sense/run', {}, csrf=True)
        self.assertEqual(status, 200)
        self.assertTrue(res['ok'])
        self.assertEqual(res['raw'], {'scanned': 10, 'live': 1, 'stalled': 1})
        self.assertEqual(res['sense']['active_workers_count'], 1)
        self.assertEqual(res['sense']['stalled_count'], 1)
        self.assertFalse(res['sense']['stale_sensor'])
        recorded = json.loads(args_file.read_text())
        self.assertIn('--no-nudge', recorded)
        self.assertIn('--json', recorded)
        self.assertEqual(recorded[recorded.index('--db') + 1], str(self.db_path))
        self.assertEqual(recorded[recorded.index('--hub-db') + 1], str(self.hub_path))

        # Failing stub binary -> 503 with secret scrubbing
        fake_tok = 'sk-' + 'z' * 16
        bad_stub = _make_stub_script(
            self.folder.name,
            'bad-tt-sense',
            f"import sys; sys.stderr.write('boom {fake_tok}\\n'); sys.exit(2)\n",
        )
        with patch.dict(os.environ, {'TT_SENSE_BIN': str(bad_stub)}):
            status, _, fail_res = self._call(srv, 'POST', '/api/sense/run', {}, csrf=True)
        self.assertEqual(status, 503)
        self.assertNotIn(fake_tok, json.dumps(fail_res))

    def test_nudge_post_owner_map_validation_and_event_logging(self):
        # Config-driven owner bot map check (from external factory.toml)
        self.assertEqual(sense['owner_bot_for']('alpha'), 'bot:Alpha-Lead')
        self.assertEqual(sense['owner_bot_for']('beta'), 'bot:Beta-Lead')
        self.assertEqual(sense['owner_bot_for']('gamma'), 'bot:Gamma-Lead')
        self.assertEqual(sense['owner_bot_for']('sec_audit'), 'bot:Sec-Audit-Lead')
        self.assertEqual(sense['owner_bot_for']('delta'), 'bot:Delta-Lead')
        self.assertEqual(sense['owner_bot_for']('tt'), 'bot:TT-Lead')
        self.assertEqual(sense['owner_bot_for']('ops'), 'bot:Architect')
        self.assertEqual(sense['owner_bot_for']('other'), 'bot:Lead')

        srv = self._start_server(self.hub_path)
        # Missing CSRF -> 403
        self.assertEqual(self._call(srv, 'POST', '/api/tasks/alpha-stalled-1/nudge', {}, csrf=False)[0], 403)
        # Unknown task -> 404
        self.assertEqual(self._call(srv, 'POST', '/api/tasks/does-not-exist/nudge', {}, csrf=True)[0], 404)
        # Closed task -> 409
        self.assertEqual(self._call(srv, 'POST', '/api/tasks/beta-closed-parent/nudge', {}, csrf=True)[0], 409)

        # Stub cw-mail binary
        mail_args_file = Path(self.folder.name) / 'mail-args.json'
        mail_stub = _make_stub_script(
            self.folder.name,
            'stub-cw-mail',
            f"""
import json, sys
with open({str(mail_args_file)!r}, 'w') as f:
    json.dump(sys.argv[1:], f)
print(json.dumps({{'id': 'mail-001', 'status': 'pending', 'woke': True}}))
""",
        )
        before_rev = self._call(srv, 'GET', '/api/tasks/alpha-stalled-1')[2]['ui_rev']
        with patch.dict(os.environ, {'CW_MAIL_BIN': str(mail_stub)}):
            status, _, res = self._call(srv, 'POST', '/api/tasks/alpha-stalled-1/nudge', {}, csrf=True)
        self.assertEqual(status, 200)
        self.assertEqual(res['ok'], True)
        self.assertEqual(res['task_id'], 'alpha-stalled-1')
        self.assertEqual(res['target_bot'], 'bot:Alpha-Lead')
        self.assertEqual(res['mail'], {'id': 'mail-001', 'status': 'pending', 'woke': True})

        recorded = json.loads(mail_args_file.read_text())
        self.assertEqual(recorded[0], 'send')
        self.assertEqual(recorded[recorded.index('--from') + 1], 'ui:tt')
        self.assertEqual(recorded[recorded.index('--to') + 1], 'bot:Alpha-Lead')
        self.assertEqual(recorded[recorded.index('--task-id') + 1], 'alpha-stalled-1')
        self.assertEqual(recorded[recorded.index('--scope') + 1], 'project:alpha')
        self.assertIn('--wake', recorded)
        self.assertIn('--json', recorded)

        # Verify nudge event logged and ui_rev incremented
        after_task = self._call(srv, 'GET', '/api/tasks/alpha-stalled-1')[2]
        self.assertEqual(after_task['ui_rev'], before_rev + 1)
        self.assertTrue(any(ev['kind'] == 'nudge' and ev['source'] == 'ui' for ev in after_task['events']))

        # Placeholder default owner bot (bot:Lead) for unknown project MUST be blocked with 422 before calling cw-mail
        mail_args_file.unlink()
        with patch.dict(os.environ, {'CW_MAIL_BIN': str(mail_stub)}):
            status2, _, res2 = self._call(srv, 'POST', '/api/tasks/unknown-proj-1/nudge', {}, csrf=True)
        self.assertEqual(status2, 422)
        self.assertEqual(res2['code'], 'invalid_recipient')
        self.assertEqual(res2['target_bot'], 'bot:Lead')
        self.assertFalse(mail_args_file.exists(), 'cw-mail must not be invoked for placeholder recipient bot:Lead')

        # Regression (HIGH #2): confidential project draft task MUST pass --scope project:sec_audit
        draft_id = 'draft-' + '-'.join(('11111111', '2222', '4333', '8444', '555555555555'))
        wdb = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            wdb, draft_id, 'sec_audit', 'running', self.now,
            title='機密專案檢核草稿', priority=0, runner='idle',
            last_at=self.now - 1800,
            handoff_ref='live_state=stalled|stall_reason=no_active_worker',
        )
        wdb.commit()
        wdb.close()
        with patch.dict(os.environ, {'CW_MAIL_BIN': str(mail_stub)}):
            st_ca, _, res_ca = self._call(srv, 'POST', f'/api/tasks/{draft_id}/nudge', {}, csrf=True)
        self.assertEqual(st_ca, 200)
        self.assertEqual(res_ca['target_bot'], 'bot:Sec-Audit-Lead')
        recorded_ca = json.loads(mail_args_file.read_text())
        self.assertEqual(recorded_ca[recorded_ca.index('--to') + 1], 'bot:Sec-Audit-Lead')
        self.assertEqual(recorded_ca[recorded_ca.index('--task-id') + 1], draft_id)
        self.assertEqual(recorded_ca[recorded_ca.index('--scope') + 1], 'project:sec_audit')

    def test_wal_hub_db_without_shm_reads_real_data(self):
        """Regression (HIGH #1): WAL-mode hub SQLite with -shm absent must return real data."""
        wal_hub = Path(self.folder.name) / 'hub_wal.sqlite3'
        workers = [{'task_id': 'beta-ctx-pr-a', 'worktree': 'beta-rev-pr353', 'project': 'beta'}]
        _seed_hub_db(
            wal_hub, self.now, stale=False, active_workers=workers,
            stalled=2, starved=1, pending_mail=4, active_decisions=9,
            mac_mini_online=True, wal_mode=True,
        )
        # Ensure WAL mode is persisted in header and -shm is absent (clean-close state).
        shm_path = Path(str(wal_hub) + '-shm')
        if shm_path.exists():
            shm_path.unlink()
        self.assertFalse(shm_path.exists())

        # Verify _open_hub_ro enforces PRAGMA query_only = ON (blocks writes on WAL DB).
        ro_conn = sense['_open_hub_ro'](wal_hub)
        self.assertIsNotNone(ro_conn)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                ro_conn.execute('DELETE FROM decisions')
        finally:
            ro_conn.close()

        # Verify direct hub_content_rev and read_hub_sense without -shm.
        rev = sense['hub_content_rev'](wal_hub)
        self.assertTrue(rev, 'hub_content_rev returned empty string on WAL DB without -shm')
        self.assertIn('ss:', rev)
        self.assertIn('mb:', rev)
        self.assertIn('dc:', rev)

        # Verify GET /api/sense over HTTP returns real populated values (not zero fallback).
        srv = self._start_server(wal_hub)
        if shm_path.exists():
            shm_path.unlink()
        status, _, body = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(status, 200)
        self.assertTrue(body['ok'])
        self.assertFalse(body['stale_sensor'])
        self.assertEqual(body['active_workers_count'], 1)
        self.assertEqual(body['active_workers'][0]['worktree'], 'beta-rev-pr353')
        self.assertEqual(body['stalled_count'], 2)
        self.assertEqual(body['starved_count'], 1)
        self.assertEqual(body['mail_pending_count'], 4)
        self.assertEqual(body['mem_count'], 9)
        self.assertTrue(body['mac_mini_online'])

        # Verify POST /api/sense/run against WAL-mode hub DB (stub closes cleanly removing -shm).
        wal_stub = _make_stub_script(
            self.folder.name,
            'stub-wal-sense',
            """
import json, sqlite3, sys, time
from pathlib import Path
argv = sys.argv[1:]
hub = argv[argv.index('--hub-db') + 1]
now = int(time.time())
db = sqlite3.connect(hub)
db.execute('PRAGMA journal_mode=WAL')
db.executemany('INSERT OR REPLACE INTO sense_state VALUES (?,?,?)', [
    ('last_run_at', str(now), now),
    ('active_workers_json', json.dumps([{'worktree': 'wt-live-1'}, {'worktree': 'wt-live-2'}]), now),
    ('stalled_count', '3', now),
    ('starved_count', '0', now),
    ('mac_mini_online', '1', now),
])
db.commit()
db.close()
shm = Path(hub + '-shm')
if shm.exists():
    shm.unlink()
print(json.dumps({'ok': True, 'active': 2}))
""",
        )
        with patch.dict(os.environ, {'TT_SENSE_BIN': str(wal_stub)}):
            st_run, _, run_body = self._call(srv, 'POST', '/api/sense/run', {}, csrf=True)
        self.assertEqual(st_run, 200)
        self.assertTrue(run_body['ok'])
        self.assertFalse(run_body['sense']['stale_sensor'])
        self.assertEqual(run_body['sense']['active_workers_count'], 2)
        self.assertEqual(run_body['sense']['stalled_count'], 3)
        self.assertEqual(run_body['sense']['mem_count'], 9)
        self.assertEqual(run_body['sense']['mail_pending_count'], 4)

        # Verify read-only directory/file fallback (mode=ro&immutable=1 when no -wal exists).
        ro_dir = Path(self.folder.name) / 'ro_hub'
        ro_dir.mkdir()
        ro_db = ro_dir / 'cw_factory.sqlite3'
        _seed_hub_db(ro_db, self.now, stale=False, active_decisions=5, pending_mail=2, wal_mode=False)
        ro_db.chmod(0o444)
        ro_dir.chmod(0o555)
        self.addCleanup(lambda: (ro_dir.chmod(0o700), ro_db.chmod(0o600)))
        ro_res = sense['read_hub_sense'](ro_db, now=self.now)
        self.assertFalse(ro_res['stale_sensor'])
        self.assertEqual(ro_res['mem_count'], 5)
        self.assertEqual(ro_res['mail_pending_count'], 2)

    def test_studio_dispatch_csrf_idempotency_validation_and_relay(self):
        srv = self._start_server(self.hub_path)
        req_id = str(uuid.uuid4())
        payload = dict(request_id=req_id, project='ops', title='建立階段緩衝貨架檢查', priority=1, stage='dev')

        # Host & CSRF enforcement
        self.assertEqual(self._call(srv, 'POST', '/api/studio/dispatch', payload, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/studio/dispatch', payload, csrf=True, host_override='evil.test')[0], 403)

        # Validation rejections: bad project, empty/secret title, bad priority, bad stage, bad request_id
        bad_tok = 'sk-' + 'q' * 16
        for bad, want in [
            (dict(request_id='not-a-uuid', project='ops', title='ok'), 400),
            (dict(request_id=str(uuid.uuid4()), project='bad proj!', title='ok'), 422),
            (dict(request_id=str(uuid.uuid4()), project='ops', title='   '), 422),
            (dict(request_id=str(uuid.uuid4()), project='ops', title='x' * 121), 422),
            (dict(request_id=str(uuid.uuid4()), project='ops', title=f'leak {bad_tok}'), 422),
            (dict(request_id=str(uuid.uuid4()), project='ops', title='ok', priority=4), 422),
            (dict(request_id=str(uuid.uuid4()), project='ops', title='ok', priority=True), 422),
            (dict(request_id=str(uuid.uuid4()), project='ops', title='ok', stage='review'), 422),
        ]:
            st, _, _ = self._call(srv, 'POST', '/api/studio/dispatch', bad, csrf=True)
            self.assertEqual(st, want, f'expected {want} for {bad!r}')

        # Valid 201 creation (without hub DB -> relay gracefully skipped, NEVER fails 201!)
        st, _, created = self._call(srv, 'POST', '/api/studio/dispatch', payload, csrf=True)
        self.assertEqual(st, 201)
        self.assertTrue(created['ok'])
        self.assertEqual(created['project'], 'ops')
        self.assertEqual(created['state'], 'ready')
        self.assertEqual(created['stage'], 'dev')
        self.assertEqual(created['priority'], 1)
        self.assertEqual(created['next_action'], '待專案機器人接手開發')
        self.assertEqual(created['relay']['relay_status'], 'skipped')

        # Verify DB row & task_add event
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        row = db.execute('SELECT * FROM task WHERE id=?', (created['id'],)).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row['state'], 'ready')
        self.assertEqual(row['segment'], 'dev')
        self.assertEqual(row['handoff_ref'], 'complexity=C1|harness=orca')
        ev = db.execute("SELECT * FROM event WHERE event_key=? AND kind='task_add'", (req_id,)).fetchone()
        self.assertIsNotNone(ev)
        self.assertEqual(ev['task_id'], created['id'])
        db.close()

        # Idempotent replay with same request_id -> 200, exact same task id, no duplicate row
        st2, _, replayed = self._call(srv, 'POST', '/api/studio/dispatch', payload, csrf=True)
        self.assertEqual(st2, 200)
        self.assertTrue(replayed['replayed'])
        self.assertEqual(replayed['id'], created['id'])

        # Reusing request_id with altered payload -> 409 request_reused
        st3, _, err3 = self._call(srv, 'POST', '/api/studio/dispatch', {**payload, 'title': '不同標題'}, csrf=True)
        self.assertEqual(st3, 409)
        self.assertEqual(err3['code'], 'request_reused')

        # Spec stage default next_action + live stub instant relay when hub DB & cw-mail exist
        _seed_hub_db(self.hub_path, self.now)
        relay_file = Path(self.folder.name) / 'relay-args.json'
        relay_stub = _make_stub_script(
            self.folder.name,
            'stub-relay-mail',
            f"""
import json, sys
with open({str(relay_file)!r}, 'w') as f:
    json.dump(sys.argv[1:], f)
print(json.dumps({{'ok': True, 'woke': True}}))
""",
        )
        spec_req = dict(request_id=str(uuid.uuid4()), project='ops', title='拆刀規劃新需求', stage='spec', wake=True)
        with patch.dict(os.environ, {'CW_MAIL_BIN': str(relay_stub)}):
            st_spec, _, created_spec = self._call(srv, 'POST', '/api/studio/dispatch', spec_req, csrf=True)
        self.assertEqual(st_spec, 201)
        self.assertEqual(created_spec['next_action'], '待指揮官拆解規劃')
        self.assertEqual(created_spec['relay']['relay_status'], 'dispatched')
        self.assertEqual(created_spec['relay']['target_bot'], 'bot:Coordinator')

        deadline = time.monotonic() + 3.0
        while not relay_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(relay_file.exists(), 'non-blocking instant relay thread did not invoke cw-mail stub')
        rec = json.loads(relay_file.read_text())
        self.assertEqual(rec[rec.index('--to') + 1], 'bot:Coordinator')
        self.assertEqual(rec[rec.index('--scope') + 1], 'project:ops')
        self.assertIn('--wake', rec)

        # Anti-waste guardrail: busy project (beta has running task beta-ctx-pr-a) skips auto-wake on dev dispatch
        busy_req = dict(request_id=str(uuid.uuid4()), project='beta', title='專案忙碌排隊單', stage='dev', wake=True)
        with patch.dict(os.environ, {'CW_MAIL_BIN': str(relay_stub)}):
            st_busy, _, created_busy = self._call(srv, 'POST', '/api/studio/dispatch', busy_req, csrf=True)
        self.assertEqual(st_busy, 201)
        self.assertEqual(created_busy['relay']['relay_status'], 'skipped')
        self.assertEqual(created_busy['relay']['reason'], 'project_busy')

    def test_studio_events_scrubs_secrets_and_paths(self):
        srv = self._start_server(self.hub_path)
        self.assertEqual(self._call(srv, 'GET', '/api/studio/events', host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'GET', '/api/studio/events?limit=5')[0], 404)

        fake_sk = 'sk-' + 'a' * 18
        fake_bearer = 'Bearer ' + 'AbCdEf1234567890'
        fake_path = '/' + 'Users/' + 'alice/private/file.txt'
        db = sqlite3.connect(self.db_path)
        for i in range(20):
            ev_ref = f'secret {fake_sk} {fake_bearer} path={fake_path}' if i == 19 else f'step-{i}'
            db.execute(
                "INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref) "
                "VALUES ('ui', ?, 'beta-ctx-pr-a', NULL, 'dispatch', ?, ?, ?)",
                (f'ev-k-{i}', self.now + i, self.now + i, ev_ref),
            )
        db.commit()
        db.close()

        st, _, body = self._call(srv, 'GET', '/api/studio/events')
        self.assertEqual(st, 200)
        self.assertTrue(body['ok'])
        self.assertEqual(len(body['events']), 15)
        dumped = json.dumps(body, ensure_ascii=False)
        self.assertNotIn(fake_sk, dumped)
        self.assertNotIn('AbCdEf1234567890', dumped)
        self.assertNotIn('/' + 'Users/alice', dumped)
        self.assertEqual(body['events'][0]['project'], 'beta')
        self.assertEqual(body['events'][0]['task_id'], 'beta-ctx-pr-a')
        self.assertIn('[redacted]', body['events'][0]['summary'])

    def test_watcher_tick_and_poke_wakes_sse_under_150ms(self):
        self.assertEqual(events['TICK'], 0.25)

        # Start server with slow 5.0s tick so ONLY poke() can wake the SSE stream quickly!
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.hub_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = events['Hub'](srv.database, srv.stop_event, tick=5.0, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)

        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=3)
        self.addCleanup(conn.close)
        conn.request('GET', '/api/events', headers={'Host': f'127.0.0.1:{srv.server_port}'})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        # Drain initial hello frame
        hello_lines = []
        while True:
            line = resp.readline()
            if line == b'\n':
                break
            hello_lines.append(line.decode().strip())
        self.assertIn('event: hello', hello_lines)

        # Issue a real POST /api/studio/dispatch which writes DB + calls hub.poke()
        started = time.monotonic()
        st, _, _ = self._call(
            srv, 'POST', '/api/studio/dispatch',
            dict(request_id=str(uuid.uuid4()), project='ops', title='極速喚醒測試', stage='dev', wake=False),
            csrf=True,
        )
        self.assertEqual(st, 201)

        changed_lines = []
        while True:
            line = resp.readline()
            if not line or line == b'\n':
                break
            changed_lines.append(line.decode().strip())
        elapsed = time.monotonic() - started
        self.assertIn('event: changed', changed_lines)
        self.assertLess(elapsed, 0.15, f'SSE poke wakeup took {elapsed:.3f}s (expected < 0.15s)')

    def test_sense_exposes_active_bots_and_summary_fallback(self):
        srv = self._start_server(self.hub_path)

        # 1) Legacy DB without active_bots_json or summary.active_bots -> [] and 0
        _seed_hub_db(self.hub_path, self.now, stale=False)
        st0, _, leg = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st0, 200)
        self.assertEqual(leg['active_bots'], [])
        self.assertEqual(leg['active_bots_count'], 0)

        # 2) active_bots_json populated -> normalized {name, project, agent, role, age_text} with scrubbing
        fake_secret = 'sk-' + 'a' * 16
        bots_payload = [
            {'name': 'coord-alpha', 'project': 'alpha', 'agent': 'claude', 'role': 'coordinator', 'age_text': '2m'},
            {'bot': 'coord-beta', 'project': 'beta', 'harness': 'codex', 'age': f'5m {fake_secret}'},
            'coord-plain',
            {'project': 'empty-name-ignored'},
        ]
        db = sqlite3.connect(self.hub_path)
        db.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            ('active_bots_json', json.dumps(bots_payload), self.now),
        )
        db.commit()
        db.close()

        st1, _, res1 = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st1, 200)
        self.assertEqual(res1['active_bots_count'], 3)
        self.assertEqual(res1['active_bots'][0], {
            'name': 'coord-alpha',
            'project': 'alpha',
            'agent': 'claude',
            'role': 'coordinator',
            'age_text': '2m',
        })
        self.assertEqual(res1['active_bots'][1]['name'], 'coord-beta')
        self.assertEqual(res1['active_bots'][1]['agent'], 'codex')
        self.assertNotIn(fake_secret, res1['active_bots'][1]['age_text'])
        self.assertEqual(res1['active_bots'][2], {
            'name': 'coord-plain',
            'project': '',
            'agent': '',
            'role': '',
            'age_text': '',
        })

        # 3) Fallback to summary_json.active_bots when active_bots_json is absent or malformed
        db = sqlite3.connect(self.hub_path)
        db.execute("DELETE FROM sense_state WHERE key = 'active_bots_json'")
        db.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            (
                'summary_json',
                json.dumps({
                    'stalled_count': 0,
                    'starved_count': 0,
                    'active_bots': [
                        {'name': 'coord-fallback', 'project': 'gamma', 'agent': 'codex', 'role': 'lead', 'age_text': '1m'},
                    ],
                }),
                self.now,
            ),
        )
        db.commit()
        db.close()

        st2, _, res2 = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st2, 200)
        self.assertEqual(res2['active_bots_count'], 1)
        self.assertEqual(res2['active_bots'][0], {
            'name': 'coord-fallback',
            'project': 'gamma',
            'agent': 'codex',
            'role': 'lead',
            'age_text': '1m',
        })

    def test_sense_recent_dispatch_names_its_task_only_when_the_sensor_does(self):
        """`task_id` lets the Office match a mail signal to the same hand-over in the task event feed."""
        _seed_hub_db(self.hub_path, self.now, stale=False)
        secret_tok = 'sk-' + 'x' * 16
        base = {'from_agent': 'bot:dispatcher-main', 'to_agent': 'bot:project-alpha', 'project': 'alpha', 'status': 'pending'}
        payload = {
            'active': True,
            'recent_dispatches': [
                dict(base, id='mail-201', created_at=self.now - 9, task_id='  alpha-7  '),
                dict(base, id='mail-202', created_at=self.now - 8),
                dict(base, id='mail-203', created_at=self.now - 7, task_id=''),
                dict(base, id='mail-204', created_at=self.now - 6, task_id=None),
                dict(base, id='mail-205', created_at=self.now - 5, task_id=f'alpha-{secret_tok}'),
                dict(base, id='mail-206', created_at=self.now - 4, task_id='t' * 400),
            ],
        }
        db = sqlite3.connect(self.hub_path)
        db.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            ('dispatcher_status_json', json.dumps(payload), self.now),
        )
        db.commit()
        db.close()

        srv = self._start_server(self.hub_path)
        st, _, snap = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st, 200)
        rows = {r['id']: r for r in snap['dispatcher_status']['recent_dispatches']}
        self.assertEqual(sorted(rows), ['mail-201', 'mail-202', 'mail-203', 'mail-204', 'mail-205', 'mail-206'])
        self.assertEqual(rows['mail-201']['task_id'], 'alpha-7')
        self._assert_unnamed_dispatches_keep_their_shape(rows, secret_tok)

        # The sensor does not have to name the task: a relayed mail's own mailbox row does. What the sensor
        # said wins, a mail sent for no task stays unnamed, and the looked-up value is scrubbed like the rest.
        db = sqlite3.connect(self.hub_path)
        db.execute('ALTER TABLE mailbox ADD COLUMN task_id TEXT')
        for mail_id, task_id in (
            ('mail-201', 'other-1'), ('mail-202', 'alpha-9'), ('mail-203', ''), ('mail-204', f'alpha-{secret_tok}'),
        ):
            db.execute(
                'INSERT INTO mailbox(id, from_agent, to_agent, subject, body, status, created_at, task_id) '
                "VALUES (?,'sys:tt-sync','bot:project-alpha','subj','body','pending',?,?)",
                (mail_id, self.now - 9, task_id),
            )
        db.commit()
        db.close()
        st2, _, snap2 = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st2, 200)
        named = {r['id']: r for r in snap2['dispatcher_status']['recent_dispatches']}
        self.assertEqual(named['mail-201']['task_id'], 'alpha-7')
        self.assertEqual(named['mail-202']['task_id'], 'alpha-9')
        self.assertNotIn('task_id', named['mail-203'])
        self.assertNotIn(secret_tok, named['mail-204']['task_id'])
        self.assertIn('[redacted]', named['mail-204']['task_id'])

    def _assert_unnamed_dispatches_keep_their_shape(self, rows, secret_tok):
        # No task named -> the entry keeps exactly the fields it always had
        legacy_keys = {'id', 'from_agent', 'to_agent', 'project', 'status', 'created_at'}
        for rid in ('mail-202', 'mail-203', 'mail-204'):
            self.assertEqual(set(rows[rid]), legacy_keys, rid)
        # Same scrubbing and length cap as every other sensor-supplied string
        self.assertNotIn(secret_tok, rows['mail-205']['task_id'])
        self.assertLessEqual(len(rows['mail-206']['task_id']), 128)

    def test_sense_dispatcher_status_scrubbing_fallback_and_dispatch_aliases(self):
        # 1) Stage alias normalization + segment backward compatibility (zero DB schema change)
        self.assertEqual(sense['normalize_stage_slug']('dispatch'), 'dispatch')
        self.assertEqual(sense['normalize_stage_slug']('triage'), 'dispatch')
        self.assertEqual(sense['normalize_stage_slug']('assign'), 'dispatch')
        self.assertEqual(sense['stage_to_segment']('dispatch'), 'spec')
        self.assertEqual(sense['stage_to_segment']('triage'), 'spec')
        self.assertEqual(sense['stage_to_segment']('assign'), 'spec')

        srv = self._start_server(self.hub_path)

        # 2) Missing hub DB -> clean fallback dispatcher_status + dynamic dispatcher_label from TT_PROFILE
        prof_path = Path(self.folder.name) / 'sense-profile.json'
        prof_path.write_text(json.dumps({'driver': 'Nova'}), encoding='utf-8')
        prof_path.chmod(0o600)
        with patch.dict(os.environ, {'TT_PROFILE': str(prof_path)}):
            st0, _, snap0 = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st0, 200)
        self.assertEqual(snap0['dispatcher_name'], 'Nova')
        self.assertEqual(snap0['dispatcher_label'], 'Nova 總指揮')
        self.assertEqual(snap0['dispatcher_status'], dict(
            active=False,
            bot_working=False,
            bot_name='',
            active_dispatch_tasks=[],
            recent_dispatches=[],
        ))

        # 3) Populated sense_state.dispatcher_status_json -> parsed, whitelisted (drops body/subject), secrets scrubbed
        _seed_hub_db(self.hub_path, self.now, stale=False)
        secret_tok = 'sk-' + 'x' * 16
        disp_payload = {
            'active': True,
            'bot_working': True,
            'bot_name': 'bot:dispatcher-main',
            'active_dispatch_tasks': [
                {
                    'id': 'alpha-disp-1',
                    'project': 'alpha',
                    'title': f'分派任務 {secret_tok}',
                    'state': 'running',
                    'body': 'RAW SECRET BODY MUST BE DROPPED',
                },
            ],
            'recent_dispatches': [
                {
                    'id': 'mail-101',
                    'from_agent': 'bot:dispatcher-main',
                    'to_agent': 'bot:project-alpha',
                    'project': 'alpha',
                    'status': 'pending',
                    'created_at': self.now - 15,
                    'subject': 'SHOULD NOT LEAK',
                    'body': 'SHOULD NOT LEAK',
                },
            ],
        }
        db = sqlite3.connect(self.hub_path)
        db.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            ('dispatcher_status_json', json.dumps(disp_payload), self.now),
        )
        db.commit()
        db.close()

        st1, _, snap1 = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st1, 200)
        ds = snap1['dispatcher_status']
        self.assertTrue(ds['active'])
        self.assertTrue(ds['bot_working'])
        self.assertEqual(ds['bot_name'], 'bot:dispatcher-main')
        self.assertEqual(len(ds['active_dispatch_tasks']), 1)
        self.assertEqual(set(ds['active_dispatch_tasks'][0].keys()), {'id', 'project', 'title', 'state'})
        self.assertNotIn(secret_tok, ds['active_dispatch_tasks'][0]['title'])
        self.assertIn('[redacted]', ds['active_dispatch_tasks'][0]['title'])
        self.assertEqual(len(ds['recent_dispatches']), 1)
        self.assertEqual(
            ds['recent_dispatches'][0],
            dict(
                id='mail-101',
                from_agent='bot:dispatcher-main',
                to_agent='bot:project-alpha',
                project='alpha',
                status='pending',
                created_at=self.now - 15,
            ),
        )

        # 4) Malformed JSON in dispatcher_status_json -> graceful empty fallback
        db = sqlite3.connect(self.hub_path)
        db.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            ('dispatcher_status_json', '{not-valid-json', self.now),
        )
        db.commit()
        db.close()
        st2, _, snap2 = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st2, 200)
        self.assertEqual(snap2['dispatcher_status'], dict(
            active=False,
            bot_working=False,
            bot_name='',
            active_dispatch_tasks=[],
            recent_dispatches=[],
        ))

        # 5) Quick dispatch & task-state support for dispatch + aliases (triage / assign)
        req_disp = str(uuid.uuid4())
        st_d, _, created = self._call(
            srv, 'POST', '/api/studio/dispatch',
            dict(request_id=req_disp, project='alpha', title='受理跨專案新需求', stage='triage', wake=False),
            csrf=True,
        )
        self.assertEqual(st_d, 201)
        self.assertEqual(created['stage'], 'dispatch')
        self.assertEqual(created['next_action'], '待總指揮受理分派')

        # Replay preserves normalized stage='dispatch'
        st_rep, _, rep = self._call(
            srv, 'POST', '/api/studio/dispatch',
            dict(request_id=req_disp, project='alpha', title='受理跨專案新需求', stage='triage', wake=False),
            csrf=True,
        )
        self.assertEqual(st_rep, 200)
        self.assertTrue(rep['replayed'])
        self.assertEqual(rep['stage'], 'dispatch')

        # DB row uses legacy segment='spec' (zero schema change) and handoff_ref stage=dispatch
        tdb = sqlite3.connect(self.db_path)
        tdb.row_factory = sqlite3.Row
        row = tdb.execute('SELECT segment, handoff_ref FROM task WHERE id=?', (created['id'],)).fetchone()
        tdb.close()
        self.assertEqual(row['segment'], 'spec')
        self.assertIn('stage=dispatch', row['handoff_ref'] or '')

        # Transition dispatch -> spec records dir=advance; spec -> assign normalizes to dispatch with dir=rework
        req_adv = str(uuid.uuid4())
        st_adv, _, res_adv = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id=created['id'], state='running', stage='spec', request_id=req_adv),
            csrf=True,
        )
        self.assertEqual(st_adv, 200)
        self.assertEqual(res_adv['stage'], 'spec')
        req_rw = str(uuid.uuid4())
        st_rw, _, res_rw = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id=created['id'], state='ready', stage='assign', request_id=req_rw),
            csrf=True,
        )
        self.assertEqual(st_rw, 200)
        self.assertEqual(res_rw['stage'], 'dispatch')
        self.assertEqual(res_rw['segment'], 'spec')

    def test_ui_recipient_guard_blocks_bot_lead_and_bare_names_and_routes_spec_to_dispatcher(self):
        import subprocess

        from tt.ui import office as office_mod
        from tt.ui import sense as sense_mod
        _seed_hub_db(self.hub_path, self.now)
        srv = self._start_server(self.hub_path)

        called_argv = []
        sent_event = threading.Event()

        def fake_mail_run(argv, **kwargs):
            res = subprocess.CompletedProcess(argv, 0, json.dumps({'ok': True}), '')
            called_argv.append(list(argv))
            sent_event.set()
            return res

        # 1) Unconfigured factory.toml (no defaults.owner_bot): never invents bot:Lead
        minimal_cfg = Path(self.folder.name) / 'minimal-factory.toml'
        minimal_cfg.write_text(
            '[defaults]\n'
            'dispatcher_bot = "bot:Router"\n'
            'escalation_bot = "bot:Coordinator"\n',
            encoding='utf-8',
        )
        with (
            patch.dict(os.environ, {'TT_FACTORY_CONFIG': str(minimal_cfg), 'CW_MAIL_BIN': '/bin/echo'}),
            patch.object(sense_mod.subprocess, 'run', side_effect=fake_mail_run),
        ):
            self.assertEqual(sense['owner_bot_for']('unmapped-proj'), '')
            self.assertEqual(sense['_default_spec_bot'](), 'bot:Router')

            # Manual nudge on unmapped project returns 422 without invoking cw-mail
            st_nudge, _, res_nudge = self._call(srv, 'POST', '/api/tasks/unknown-proj-1/nudge', {}, csrf=True)
            self.assertEqual(st_nudge, 422)
            self.assertEqual(res_nudge['code'], 'invalid_recipient')
            self.assertEqual(called_argv, [])

            # Quick dispatch for unmapped dev project skips async relay cleanly (never sends to bot:Lead)
            st_dev, _, res_dev = self._call(
                srv, 'POST', '/api/studio/dispatch',
                {'request_id': str(uuid.uuid4()), 'project': 'orphan-proj', 'title': '未設定專案測試', 'stage': 'dev', 'wake': True},
                csrf=True,
            )
            self.assertEqual(st_dev, 201)
            self.assertEqual(res_dev['relay']['relay_status'], 'skipped')
            self.assertEqual(res_dev['relay']['reason'], 'invalid_recipient')
            self.assertEqual(called_argv, [])

            # Office relay config with explicit placeholder, whitespace, or bare name is blocked before spawning cw-mail
            for bad_rec in ('bot:Lead', 'bot:TBD', 'Ops', ' bot:Router', 'remote:hub-host:Bot:Ops'):
                relay_cfg = Path(self.folder.name) / 'office-relay-bad.json'
                relay_cfg.write_text(
                    json.dumps({'default': {'mode': 'cw_mail_orca', 'recipient': bad_rec}}),
                    encoding='utf-8',
                )
                out = office_mod._run_agent_relay(
                    self.db_path,
                    'alpha-stalled-1',
                    'alpha',
                    'dev',
                    '請接手處理',
                    hub_path=self.hub_path,
                    relay_config_path=relay_cfg,
                )
                self.assertEqual(out['status'], 'skipped', bad_rec)
                self.assertEqual(out['reason'], 'invalid_recipient', bad_rec)
            self.assertEqual(called_argv, [])

            # Quick dispatch for stage=dispatch routes to configured dispatcher_bot (bot:Router), never bot:Lead
            st_disp, _, res_disp = self._call(
                srv, 'POST', '/api/studio/dispatch',
                {'request_id': str(uuid.uuid4()), 'project': 'orphan-proj', 'title': '總指揮受理派工', 'stage': 'dispatch', 'wake': True},
                csrf=True,
            )
            self.assertEqual(st_disp, 201)
            self.assertEqual(res_disp['relay']['relay_status'], 'dispatched')
            self.assertEqual(res_disp['relay']['target_bot'], 'bot:Router')
            self.assertTrue(sent_event.wait(2.0), 'instant relay thread did not invoke mail subprocess')
            self.assertEqual(len(called_argv), 1)
            argv = called_argv[0]
            self.assertEqual(argv[argv.index('--to') + 1], 'bot:Router')

    def test_issue10_resolve_binary_launchd_minimal_path_and_repo_fallback(self):
        from tt.ui import sense as sense_mod

        fake_home = Path(self.folder.name) / 'launchd-home'
        local_bin = fake_home / '.local' / 'bin'
        shared_hooks = fake_home / '.orca' / 'shared-hooks'
        local_bin.mkdir(parents=True)
        shared_hooks.mkdir(parents=True)

        minimal_env = {'HOME': str(fake_home), 'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'TT_SENSE_BIN': ''}

        # 1) When neither shared-hooks nor ~/.local/bin has tt-sense, fall back to same-repo bin/tt
        with patch.dict(os.environ, minimal_env, clear=False), patch.object(Path, 'home', return_value=fake_home):
            resolved_repo = sense_mod.resolve_binary('TT_SENSE_BIN', 'tt-sense')
            self.assertEqual(resolved_repo, sense_mod._REPO_TT_BIN)
            # Non-tt helper binaries do NOT falsely fall back to bin/tt
            self.assertIsNone(sense_mod.resolve_binary('CW_MAIL_BIN', 'cw-mail'))

            # End-to-end run_sense using the repo bin/tt fallback under minimal launchd PATH
            status, payload = sense_mod.run_sense(str(self.db_path), hub_path=str(self.hub_path))
            self.assertEqual(status, 200, payload)
            self.assertTrue(payload['ok'])
            self.assertIn('sense', payload)

        # 2) Directory or non-executable file at ~/.local/bin/tt-sense is safely skipped -> falls back to repo bin/tt
        dir_cand = local_bin / 'tt-sense'
        dir_cand.mkdir()
        with patch.dict(os.environ, minimal_env, clear=False), patch.object(Path, 'home', return_value=fake_home):
            self.assertEqual(sense_mod.resolve_binary('TT_SENSE_BIN', 'tt-sense'), sense_mod._REPO_TT_BIN)
        dir_cand.rmdir()

        non_exec = local_bin / 'tt-sense'
        non_exec.write_text('#!/bin/sh\necho hi\n', encoding='utf-8')
        non_exec.chmod(0o644)
        with patch.dict(os.environ, minimal_env, clear=False), patch.object(Path, 'home', return_value=fake_home):
            self.assertEqual(sense_mod.resolve_binary('TT_SENSE_BIN', 'tt-sense'), sense_mod._REPO_TT_BIN)

        # 3) Executable ~/.local/bin/tt-sense is found under minimal launchd PATH (precedes repo fallback)
        non_exec.chmod(0o755)
        with patch.dict(os.environ, minimal_env, clear=False), patch.object(Path, 'home', return_value=fake_home):
            self.assertEqual(sense_mod.resolve_binary('TT_SENSE_BIN', 'tt-sense'), non_exec)

        # 4) Existing precedence preserved: ~/.orca/shared-hooks > ~/.local/bin
        hook_bin = _make_stub_script(shared_hooks, 'tt-sense', 'print("{}")\n')
        with patch.dict(os.environ, minimal_env, clear=False), patch.object(Path, 'home', return_value=fake_home):
            self.assertEqual(sense_mod.resolve_binary('TT_SENSE_BIN', 'tt-sense'), hook_bin)

        # 5) Explicit env var invalid path fails closed (never silently falls back)
        bad_env = {**minimal_env, 'TT_SENSE_BIN': str(fake_home / 'does-not-exist')}
        with patch.dict(os.environ, bad_env, clear=False), patch.object(Path, 'home', return_value=fake_home):
            self.assertIsNone(sense_mod.resolve_binary('TT_SENSE_BIN', 'tt-sense'))

    def test_collab_bots_sense_fields_pass_through_scrubbed_and_pipelines_configured_projects(self):
        from tt.ui import pipelines as pipelines_mod

        fake_user_path = '/' + 'Users/' + 'alice/secret'
        fake_token = 'sk' + '-secret1234567890'
        workers = [
            {
                'worktree': 'Board·storyboard-director#c714',
                'project': 'video-studio',
                'agent': 'codex',
                'stage': 'storyboard',
                'task_id': 'vid-1',
                'role': 'collab_bot',
                'label': f'Board {fake_user_path}',
            },
        ]
        bots = [
            {
                'name': 'storyboard-director',
                'project': 'video-studio',
                'agent': 'codex',
                'role': 'collab_bot',
                'stage': 'storyboard',
                'label': f'Board token={fake_token}',
                'age_text': '1m ago',
            },
        ]
        _seed_hub_db(self.hub_path, self.now, stale=False, active_workers=workers)
        db = sqlite3.connect(self.hub_path)
        db.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            ('active_bots_json', json.dumps(bots, ensure_ascii=False), self.now - 10),
        )
        db.commit()
        db.close()

        snap = sense['read_hub_sense'](self.hub_path, now=self.now)
        self.assertFalse(snap['stale_sensor'])
        self.assertEqual(snap['active_workers'][0]['role'], 'collab_bot')
        self.assertNotIn(fake_user_path, snap['active_workers'][0]['label'])
        self.assertEqual(snap['active_bots'][0]['role'], 'collab_bot')
        self.assertEqual(snap['active_bots'][0]['stage'], 'storyboard')
        self.assertNotIn(fake_token, snap['active_bots'][0]['label'])

        # Stale sensor with direct heartbeat still clears stale hub bots/workers cleanly
        stale_snap = sense['read_hub_sense'](self.hub_path, now=self.now + 400)
        self.assertTrue(stale_snap['stale_sensor'])

        # /api/pipelines configured_projects includes projects declared in factory.toml (load_config fix)
        cfg_with_video = Path(self.folder.name) / 'factory-video.toml'
        cfg_with_video.write_text(
            '[projects.video-studio]\n'
            'owner_bot = "bot:studio-lead"\n\n'
            '[projects.video-studio.collab_bots]\n'
            '"bot:researcher" = "brief"\n',
            encoding='utf-8',
        )
        pipe_path = Path(self.folder.name) / 'pipelines.json'
        with patch.dict(os.environ, {'TT_FACTORY_CONFIG': str(cfg_with_video)}):
            payload = pipelines_mod.load_pipelines(pipe_path)
        self.assertIn('video-studio', payload['configured_projects'])

    def test_h5_m2_sense_harness_session_not_duplicated_and_raw_fields_stripped(self):
        from tt import config as cfg_mod
        from tt.ops import sense_cli

        # H5: Run tt sense with default runner_name ("" -> "runner") and migrated harness_session;
        # read_hub_sense(tt_db_path=...) must return exactly 1 collab_bot worker (never a duplicate runner:* entry).
        cfg_path = Path(self.folder.name) / 'h5-factory.toml'
        cfg_path.write_text(
            '[defaults]\nowner_bot = "bot:ProjectLead"\n\n'
            '[projects.video-studio]\nowner_bot = "bot:studio-lead"\n\n'
            '[projects.video-studio.collab_bots]\n'
            '"bot:storyboard-director" = { stage = "storyboard", label = "Board" }\n',
            encoding='utf-8',
        )
        h5_db = ui_synth.new_db(self.folder.name, name='h5_tasks.sqlite3')
        migrate['ensure_ai_native'](h5_db)
        h5_hub = Path(self.folder.name) / 'h5_hub.sqlite3'
        db = sqlite3.connect(h5_db)
        ui_synth.add_task(db, 'vid-h5', 'video-studio', 'running', self.now, title='Film H5', handoff_ref='stage=storyboard')
        db.commit()
        db.close()

        ps_file = Path(self.folder.name) / 'h5-ps.txt'
        ps_file.write_text(
            'storyboard-director · Bots (folder) · host=local · active 0m ago · home of bot storyboard-director\n'
            '  agent codex working, 1m ago (--terminal orca_session_id:sess-h5)\n'
            '    last asked: Storyboard for vid-h5\n\n'
            'scope: local\n',
            encoding='utf-8',
        )
        args = sense_cli.build_parser().parse_args([
            '--db', str(h5_db), '--hub-db', str(h5_hub), '--config', str(cfg_path),
            '--ps-file', str(ps_file), '--now', str(self.now),
            '--no-nudge', '--no-sync', '--no-gh', '--lock-file', 'none',
        ])
        with patch.dict(os.environ, {'TT_FACTORY_CONFIG': str(cfg_path), 'TT_MAIL_SKIP_WAKE': '1'}):
            sense_cli.run_sense(args, config=cfg_mod.load_config(cfg_path))
            snap = sense['read_hub_sense'](h5_hub, now=self.now, tt_db_path=h5_db)
        self.assertEqual(snap['active_workers_count'], 1)
        self.assertEqual(len(snap['active_workers']), 1)
        self.assertEqual(snap['active_workers'][0]['role'], 'collab_bot')
        self.assertEqual(snap['active_workers'][0]['worktree'], 'Board·storyboard-director')

        # M2: Legacy Hub rows containing raw last_asked / terminal_id are stripped by read_hub_sense.
        legacy_hub = Path(self.folder.name) / 'm2_hub.sqlite3'
        _seed_hub_db(
            legacy_hub,
            self.now,
            stale=False,
            active_workers=[{
                'worktree': 'Board·storyboard-director',
                'project': 'video-studio',
                'agent': 'codex',
                'stage': 'storyboard',
                'role': 'collab_bot',
                'last_asked': 'private prompt text',
                'terminal_id': 'orca_session_id:secret-term',
            }],
        )
        ldb = sqlite3.connect(legacy_hub)
        ldb.execute(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?,?,?)',
            (
                'active_bots_json',
                json.dumps([{
                    'name': 'storyboard-director',
                    'project': 'video-studio',
                    'agent': 'codex',
                    'role': 'collab_bot',
                    'last_asked': 'private prompt text',
                    'terminal_id': 'orca_session_id:secret-term',
                    'age_text': '1m ago',
                }]),
                self.now - 5,
            ),
        )
        ldb.commit()
        ldb.close()
        m2_snap = sense['read_hub_sense'](legacy_hub, now=self.now)
        self.assertNotIn('last_asked', m2_snap['active_workers'][0])
        self.assertNotIn('terminal_id', m2_snap['active_workers'][0])
        self.assertNotIn('last_asked', m2_snap['active_bots'][0])
        self.assertNotIn('terminal_id', m2_snap['active_bots'][0])

    def test_m3_explicit_hook_substrate_kept_even_with_runner_prefix(self):
        m3_db = ui_synth.new_db(self.folder.name, name='m3_tasks.sqlite3')
        migrate['ensure_ai_native'](m3_db)
        m3_hub = Path(self.folder.name) / 'm3_missing_hub.sqlite3'
        db = sqlite3.connect(m3_db)
        ui_synth.add_task(db, 'm3-t1', 'alpha', 'running', self.now, title='M3 hook task')
        ui_synth.add_task(db, 'm3-t2', 'alpha', 'running', self.now, title='M3 legacy sense task')
        ui_synth.add_task(db, 'm3-t3', 'alpha', 'running', self.now, title='M3 sense task')
        db.executemany(
            """INSERT INTO harness_session (
                 session_key, task_id, harness, role, substrate, handle, state, started_at, last_seen_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)""",
            [
                ('runner:test', 'm3-t1', 'codex', 'dev', 'hook', 'hook-wt-1', self.now - 10, self.now - 10),
                ('runner:legacy', 'm3-t2', 'codex', 'dev', None, 'legacy-wt-2', self.now - 10, self.now - 10),
                ('custom:sense-row', 'm3-t3', 'codex', 'dev', 'sense', 'sense-wt-3', self.now - 10, self.now - 10),
            ],
        )
        db.commit()
        db.close()

        snap = sense['read_hub_sense'](m3_hub, now=self.now, tt_db_path=m3_db)
        self.assertEqual(snap['active_workers_count'], 1)
        self.assertEqual(snap['active_workers'][0]['session_key'], 'runner:test')
        self.assertEqual(snap['active_workers'][0]['task_id'], 'm3-t1')


if __name__ == '__main__':
    unittest.main()
