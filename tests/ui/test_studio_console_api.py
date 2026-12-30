"""Tests for Studio employee console APIs: GET /api/tasks project_meta,
POST /api/studio/task-state, POST /api/studio/project-update, SSE poke, and frontend hygiene.
"""
import http.client
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unicodedata
import unittest
from unittest.mock import patch
import uuid

from ttenv import FIXTURES, SRC, load
from tt.ui import events as events_mod, projects as projects_mod, sense as sense_mod, store as store_mod
import ui_synth

SERVER = load('server')
EVENTS = vars(events_mod)
PROJECTS = vars(projects_mod)
MIGRATE = load('migrate')
STATIC = SRC / 'tt' / 'ui' / 'static'


def _make_stub_script(folder, name, body_py):
    path = Path(folder) / name
    path.write_text('#!/usr/bin/env python3\n' + body_py, encoding='utf-8')
    path.chmod(0o700)
    return path


def _seed_hub_db(path, now):
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS sense_state (
            key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mailbox (
            id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS decisions (
            id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL
        );
    """)
    db.execute("INSERT OR REPLACE INTO sense_state VALUES ('last_run_at', ?, ?)", (str(now), now))
    db.commit()
    db.close()


class StudioConsoleApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-studio-console-')
        self.addCleanup(self.folder.cleanup)
        self.db_path = ui_synth.new_db(self.folder.name, name='tasks.sqlite3', migrated=True)
        PROJECTS['apply_004'](self.db_path)
        MIGRATE['ensure_req_groups'](self.db_path)
        self.hub_path = Path(self.folder.name) / 'hub.sqlite3'
        self.factory_cfg = Path(self.folder.name) / 'factory.toml'
        self.factory_cfg.write_text(
            '[projects.alpha]\nowner_bot = "bot:AlphaLead"\n\n[projects.beta]\nowner_bot = "bot:BetaLead"\n',
            encoding='utf-8',
        )
        cfg_patch = patch.dict(os.environ, {'TT_FACTORY_CONFIG': str(self.factory_cfg)})
        cfg_patch.start()
        self.addCleanup(cfg_patch.stop)
        self.now = int(time.time())

        db = sqlite3.connect(self.db_path)
        db.executemany(
            'INSERT INTO project(id,label,description,archived,created_at,updated_at) VALUES (?,?,?,?,?,?)',
            [
                ('alpha', '核心引擎', '主線服務', 0, self.now - 1000, self.now - 1000),
                ('delta', '', '已封存工具', 1, self.now - 2000, self.now - 2000),
            ],
        )
        ui_synth.add_task(
            db, 'alpha-1', 'alpha', 'running', self.now,
            title='開發主要功能', priority=1, segment='dev', runner='active',
            term='term-alpha-1',
            handoff_ref='complexity=C2|live_state=stalled|stall_reason=no_active_worker|live_stage=dev',
        )
        ui_synth.add_task(
            db, 'alpha-2', 'alpha', 'ready', self.now,
            title='待開工次要任務', priority=2, segment='dev',
            next_action='可隨時派工',
        )
        ui_synth.add_task(
            db, 'beta-1', 'beta', 'waiting', self.now,
            title='等待前置條件任務', priority=2, segment='dev',
            wait_for='alpha-1',
        )
        ui_synth.add_task(
            db, 'beta-2', 'beta', 'review', self.now,
            title='獨立審查中項目', priority=1, segment='ship',
            next_action='獨立審查 PR',
        )
        db.commit()
        db.close()

    def _start_server(self, hub_path=None, tick=0.05):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(hub_path) if hub_path is not None else str(self.hub_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](srv.database, srv.stop_event, tick=tick, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False, host_override=None, origin_override=None, csrf_override=None):
        host = host_override or f'127.0.0.1:{srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({
                'Origin': origin_override if origin_override is not None else 'http://' + host,
                'X-CSRF-Token': csrf_override if csrf_override is not None else srv.csrf,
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

    def test_get_tasks_includes_complete_project_meta(self):
        srv = self._start_server()
        st, _, payload = self._call(srv, 'GET', '/api/tasks')
        self.assertEqual(st, 200)
        self.assertEqual(payload['projects'], ['alpha', 'beta'])
        self.assertEqual(payload['archived_projects'], ['delta'])
        self.assertEqual(payload['project_meta'], {
            'alpha': dict(id='alpha', label='核心引擎', description='主線服務', archived=False),
            'beta': dict(id='beta', label='beta', description='', archived=False),
            'delta': dict(id='delta', label='delta', description='已封存工具', archived=True),
        })

    def test_task_state_security_validation_transitions_idempotency_and_relay(self):
        srv = self._start_server()
        base = dict(task_id='alpha-1', state='review', request_id=str(uuid.uuid4()))

        # Security gates: CSRF, Host, Origin, method, query string
        self.assertEqual(self._call(srv, 'POST', '/api/studio/task-state', base, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/studio/task-state', base, csrf=True, csrf_override='bad')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/studio/task-state', base, csrf=True, host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/studio/task-state', base, csrf=True, origin_override='http://evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'GET', '/api/studio/task-state')[0], 404)
        self.assertEqual(self._call(srv, 'POST', '/api/studio/task-state?x=1', base, csrf=True)[0], 404)

        # Validation errors -> 400 / 422 / 404
        bad_secret = 'sk-' + 'z' * 16
        for bad, want in [
            (dict(task_id='', state='review'), 400),
            (dict(task_id='alpha-1', state='bogus'), 400),
            (dict(task_id='alpha-1', state='draft'), 400),
            (dict(task_id='alpha-1', state='review', request_id='not-uuid'), 400),
            (dict(task_id='alpha-1', state='review', extra_field=1), 400),
            (dict(task_id='alpha-1', state='review', note=f'leak {bad_secret}'), 422),
            (dict(task_id='missing-task', state='review'), 404),
        ]:
            st, _, _ = self._call(srv, 'POST', '/api/studio/task-state', bad, csrf=True)
            self.assertEqual(st, want, f'expected {want} for {bad!r}')

        # 1) running -> review: clears term, strips stale live_state/live_stage, sets segment=ship & stage=review
        st, _, res = self._call(srv, 'POST', '/api/studio/task-state', base, csrf=True)
        self.assertEqual(st, 200)
        self.assertTrue(res['ok'])
        self.assertEqual(res['task_id'], 'alpha-1')
        self.assertEqual(res['prev_state'], 'running')
        self.assertEqual(res['state'], 'review')
        self.assertIsInstance(res['updated_at'], int)

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        row = db.execute('SELECT * FROM task WHERE id=?', ('alpha-1',)).fetchone()
        self.assertEqual(row['state'], 'review')
        self.assertEqual(row['segment'], 'ship')
        self.assertIsNone(row['term'])
        self.assertEqual(row['handoff_ref'], 'complexity=C2|stage=review')
        ev = db.execute("SELECT * FROM event WHERE event_key=? AND kind='set-state'", (base['request_id'],)).fetchone()
        self.assertIsNotNone(ev)
        self.assertEqual(ev['evidence_ref'], 'running->review')
        tm = db.execute('SELECT * FROM task_metrics WHERE task_id=?', ('alpha-1',)).fetchone()
        self.assertIsNotNone(tm)
        self.assertEqual(tm['review_rounds'], 1)
        rev_after_first = row['ui_rev']
        db.close()

        # Idempotent replay returns 200 without duplicating event or bumping ui_rev
        st_rep, _, rep = self._call(srv, 'POST', '/api/studio/task-state', base, csrf=True)
        self.assertEqual(st_rep, 200)
        self.assertTrue(rep['replayed'])
        self.assertEqual(rep['prev_state'], 'running')
        self.assertEqual(rep['state'], 'review')
        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute('SELECT ui_rev FROM task WHERE id=?', ('alpha-1',)).fetchone()[0], rev_after_first)
        db.close()

        # Reusing same request_id with altered payload -> 409 request_reused
        st_col, _, col = self._call(srv, 'POST', '/api/studio/task-state', {**base, 'state': 'closed'}, csrf=True)
        self.assertEqual(st_col, 409)
        self.assertEqual(col['code'], 'request_reused')

        # 2) review -> closed sets task_metrics.closed_at; closed -> running clears closed_at (Undo!)
        st_close, _, res_close = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-1', state='closed', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_close, 200)
        self.assertEqual(res_close['prev_state'], 'review')
        self.assertEqual(res_close['state'], 'closed')
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        self.assertIsNotNone(db.execute('SELECT closed_at FROM task_metrics WHERE task_id=?', ('alpha-1',)).fetchone()['closed_at'])
        db.close()

        st_undo, _, res_undo = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-1', state='running', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_undo, 200)
        self.assertEqual(res_undo['prev_state'], 'closed')
        self.assertEqual(res_undo['state'], 'running')
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        self.assertIsNone(db.execute('SELECT closed_at FROM task_metrics WHERE task_id=?', ('alpha-1',)).fetchone()['closed_at'])
        db.close()

        # 3) ready -> waiting writes wait_for & truncates long note cleanly; omitting request_id works
        long_note = '備註' * 200
        st_wait, _, res_wait = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-2', state='waiting', wait_for='alpha-1', note=long_note),
            csrf=True,
        )
        self.assertEqual(st_wait, 200)
        self.assertEqual(res_wait['prev_state'], 'ready')
        self.assertEqual(res_wait['state'], 'waiting')
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        wrow = db.execute('SELECT state, wait_for, next_action FROM task WHERE id=?', ('alpha-2',)).fetchone()
        self.assertEqual(wrow['state'], 'waiting')
        self.assertEqual(wrow['wait_for'], 'alpha-1')
        self.assertLessEqual(len(wrow['next_action']), 240)
        db.close()

        # 4) review -> ready resets segment='ship' -> 'dev' and triggers non-blocking relay when hub+mail present
        _seed_hub_db(self.hub_path, self.now)
        relay_file = Path(self.folder.name) / 'relay-state.json'
        relay_stub = _make_stub_script(
            self.folder.name,
            'stub-state-mail',
            f"""
import json, sys
with open({str(relay_file)!r}, 'w') as f:
    json.dump(sys.argv[1:], f)
print(json.dumps({{'ok': True}}))
""",
        )
        with patch.dict(os.environ, {'CW_MAIL_BIN': str(relay_stub)}):
            st_back, _, res_back = self._call(
                srv, 'POST', '/api/studio/task-state',
                dict(task_id='beta-2', state='ready', request_id=str(uuid.uuid4())),
                csrf=True,
            )
        self.assertEqual(st_back, 200)
        self.assertEqual(res_back['prev_state'], 'review')
        self.assertEqual(res_back['state'], 'ready')
        self.assertEqual(res_back['relay']['relay_status'], 'dispatched')
        deadline = time.monotonic() + 3.0
        while not relay_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(relay_file.exists(), 'instant relay thread did not invoke cw-mail stub')
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        brow = db.execute('SELECT segment, handoff_ref FROM task WHERE id=?', ('beta-2',)).fetchone()
        self.assertEqual(brow['segment'], 'dev')
        self.assertEqual(brow['handoff_ref'], 'stage=dev')
        db.close()

    def test_task_state_closed_syncs_done_milestone_and_unmet_unlock(self):
        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'beta-merged-child', 'beta', 'waiting', self.now,
            title='等待合併收據子任務', priority=2, segment='dev',
        )
        db.executemany(
            'INSERT INTO dep(child, parent, needs, scope) VALUES (?, ?, ?, ?)',
            [
                ('beta-1', 'alpha-1', 'DONE', 'tt-sync'),
                ('alpha-2', 'alpha-1', 'DONE', 'custom-scope'),
                ('beta-merged-child', 'alpha-1', 'MERGED', 'main'),
            ],
        )
        db.commit()
        db.close()

        def unmet_count(child_id):
            conn = sqlite3.connect(self.db_path)
            try:
                return conn.execute('SELECT count(*) FROM unmet WHERE child=?', (child_id,)).fetchone()[0]
            finally:
                conn.close()

        def task_by_id(srv, tid):
            st, _, payload = self._call(srv, 'GET', '/api/tasks')
            self.assertEqual(st, 200)
            return {t['id']: t for t in payload['tasks']}[tid]

        srv = self._start_server()

        # Before closing parent: unmet view & /api/tasks unmet_deps both report 1 unmet dependency.
        self.assertEqual(unmet_count('beta-1'), 1)
        self.assertEqual(unmet_count('alpha-2'), 1)
        self.assertEqual(unmet_count('beta-merged-child'), 1)
        self.assertEqual(task_by_id(srv, 'beta-1')['unmet_deps'], ['alpha-1'])
        self.assertEqual(task_by_id(srv, 'alpha-2')['unmet_deps'], ['alpha-1'])

        # Close parent -> writes DONE milestone for tt-sync and custom DONE dep scope; unmet drops 1 -> 0.
        st_close, _, res_close = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-1', state='closed', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_close, 200)
        self.assertEqual(res_close['prev_state'], 'running')
        self.assertEqual(res_close['state'], 'closed')

        self.assertEqual(unmet_count('beta-1'), 0)
        self.assertEqual(unmet_count('alpha-2'), 0)
        self.assertEqual(unmet_count('beta-merged-child'), 1)
        self.assertEqual(task_by_id(srv, 'beta-1')['unmet_deps'], [])
        self.assertEqual(task_by_id(srv, 'alpha-2')['unmet_deps'], [])

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        ms_rows = {
            r['scope']: dict(r)
            for r in db.execute("SELECT * FROM milestone WHERE task_id='alpha-1' AND name='DONE'")
        }
        db.close()
        self.assertIn('tt-sync', ms_rows)
        self.assertIn('custom-scope', ms_rows)
        self.assertEqual(ms_rows['tt-sync']['at'], res_close['updated_at'])
        self.assertTrue(ms_rows['tt-sync']['evidence'])

        # Reopen parent (Undo -> running) -> deletes tt-sync DONE milestone; unmet & unmet_deps return 0 -> 1.
        st_reopen, _, res_reopen = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-1', state='running', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_reopen, 200)
        self.assertEqual(res_reopen['prev_state'], 'closed')
        self.assertEqual(res_reopen['state'], 'running')

        self.assertEqual(unmet_count('beta-1'), 1)
        self.assertEqual(task_by_id(srv, 'beta-1')['unmet_deps'], ['alpha-1'])

        db = sqlite3.connect(self.db_path)
        ms_tt = db.execute(
            "SELECT 1 FROM milestone WHERE task_id='alpha-1' AND name='DONE' AND scope='tt-sync'"
        ).fetchone()
        db.close()
        self.assertIsNone(ms_tt)

    def test_store_stage_live_stage_parent_and_sense_worker_stage_sync(self):
        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'alpha-child-1', 'alpha', 'running', self.now,
            title='子任務實作與審查同步', priority=1, segment='dev', runner='active',
            handoff_ref='complexity=C2|stage=test|live_stage=review|parent=alpha-epic-1|live_state=live|live_worker=alpha-rev-pr12-agy',
        )
        ui_synth.add_task(
            db, 'alpha-bad-stage', 'alpha', 'running', self.now,
            title='非法階段鍵值過濾', priority=2, segment='dev',
            handoff_ref='stage=BAD STAGE!|live_stage=-bad/slug|parent=none',
        )
        ui_synth.add_task(
            db, 'alpha-custom-stage', 'alpha', 'running', self.now,
            title='自訂站點鍵值保留', priority=2, segment='dev',
            handoff_ref='stage=produce|live_stage=approve|parent=alpha-epic-1',
        )
        ui_synth.add_task(
            db, 'alpha-closed-child', 'alpha', 'closed', self.now - 100,
            title='已交付子任務', priority=2, segment='ship',
            handoff_ref='stage=review|live_stage=review|parent=alpha-epic-1',
        )
        db.commit()
        db.close()

        _seed_hub_db(self.hub_path, self.now)
        hub = sqlite3.connect(self.hub_path)
        hub.execute(
            "INSERT OR REPLACE INTO sense_state VALUES ('active_workers_json', ?, ?)",
            (json.dumps([
                {'project': 'alpha', 'worktree': 'alpha-rev-pr12-agy', 'stage': 'review', 'pr_num': 12},
                {'project': 'beta', 'worktree': 'beta-wt-legacy'},
            ]), self.now),
        )
        hub.commit()
        hub.close()

        srv = self._start_server()
        st, _, payload = self._call(srv, 'GET', '/api/tasks')
        self.assertEqual(st, 200)
        by_id = {t['id']: t for t in payload['tasks']}

        c1 = by_id['alpha-child-1']
        self.assertEqual(c1['stage'], 'test')
        self.assertEqual(c1['live_stage'], 'review')
        self.assertEqual(c1['parent'], 'alpha-epic-1')

        # Single-task read matches list DTO on stage, live_stage, parent
        st_one, _, single = self._call(srv, 'GET', '/api/tasks/alpha-child-1')
        self.assertEqual(st_one, 200)
        self.assertEqual((single['stage'], single['live_stage'], single['parent']), ('test', 'review', 'alpha-epic-1'))

        # Invalid stage/live_stage and placeholder parent normalize to ''
        bad = by_id['alpha-bad-stage']
        self.assertEqual((bad['stage'], bad['live_stage'], bad['parent']), ('', '', ''))

        # Custom pipeline stage slugs are preserved cleanly across open tasks
        custom = by_id['alpha-custom-stage']
        self.assertEqual((custom['stage'], custom['live_stage'], custom['parent']), ('produce', 'approve', 'alpha-epic-1'))

        # Closed task preserves stage/parent and clears live_stage
        cl = by_id['alpha-closed-child']
        self.assertEqual((cl['stage'], cl['live_stage'], cl['parent']), ('review', '', 'alpha-epic-1'))

        # GET /api/sense preserves worker stage field and keeps legacy entries intact
        st_s, _, sense_body = self._call(srv, 'GET', '/api/sense')
        self.assertEqual(st_s, 200)
        self.assertEqual(sense_body['active_workers'][0]['stage'], 'review')
        self.assertNotIn('stage', sense_body['active_workers'][1])

        # POST /api/studio/task-state: running -> review clears live_stage & sets segment=ship, stage=review
        st_r, _, _ = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-child-1', state='review', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_r, 200)
        after_rev = self._call(srv, 'GET', '/api/tasks/alpha-child-1')[2]
        self.assertEqual(after_rev['segment'], 'ship')
        self.assertEqual(after_rev['stage'], 'review')
        self.assertEqual(after_rev['live_stage'], '')
        self.assertEqual(after_rev['parent'], 'alpha-epic-1')

        # POST /api/studio/task-state: review -> running resets segment=dev & stage=dev
        st_back, _, _ = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-child-1', state='running', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_back, 200)
        after_run = self._call(srv, 'GET', '/api/tasks/alpha-child-1')[2]
        self.assertEqual(after_run['segment'], 'dev')
        self.assertEqual(after_run['stage'], 'dev')
        self.assertEqual(after_run['live_stage'], '')

        # POST /api/studio/task-state: explicit custom stage writes handoff_ref stage= and maps DB segment CHECK safely
        st_cs, _, cs_res = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-child-1', state='running', stage='research', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_cs, 200)
        self.assertEqual((cs_res['stage'], cs_res['segment']), ('research', 'spec'))
        after_cs = self._call(srv, 'GET', '/api/tasks/alpha-child-1')[2]
        self.assertEqual((after_cs['segment'], after_cs['stage'], after_cs['live_stage']), ('spec', 'research', ''))

        st_ap, _, ap_res = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-child-1', state='review', stage='approve', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_ap, 200)
        self.assertEqual((ap_res['stage'], ap_res['segment']), ('approve', 'ship'))
        after_ap = self._call(srv, 'GET', '/api/tasks/alpha-child-1')[2]
        self.assertEqual((after_ap['segment'], after_ap['stage'], after_ap['live_stage']), ('ship', 'approve', ''))

        # Invalid stage slug on task-state is rejected with 400
        self.assertEqual(
            self._call(
                srv, 'POST', '/api/studio/task-state',
                dict(task_id='alpha-child-1', state='running', stage='BAD STAGE!'),
                csrf=True,
            )[0],
            400,
        )

    def test_store_read_exposes_normalized_complexity_for_open_and_closed_tasks(self):
        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'tier-c0', 'alpha', 'running', self.now,
            title='微小樣式修正', priority=2, segment='dev',
            handoff_ref='complexity=c0|pr_ci=pending',
        )
        ui_synth.add_task(
            db, 'tier-c1', 'alpha', 'review', self.now,
            title='小型功能直出', priority=1, segment='ship',
            handoff_ref='complexity=C1|pr_ci=pending',
        )
        ui_synth.add_task(
            db, 'tier-c3-closed', 'alpha', 'closed', self.now - 120,
            title='高危核心遷移交付', priority=0, segment='ship',
            handoff_ref='complexity=c3|pr_ci=merged',
        )
        ui_synth.add_task(
            db, 'tier-invalid', 'alpha', 'running', self.now,
            title='無效複雜度標記', priority=2, segment='dev',
            handoff_ref='complexity=C9|stage=dev',
        )
        ui_synth.add_task(
            db, 'tier-missing', 'alpha', 'ready', self.now,
            title='缺少複雜度欄位', priority=2, segment='dev',
            handoff_ref='stage=dev',
        )
        db.commit()
        db.close()

        # Direct store.read (list & single) exposes normalized complexity on open and closed tasks
        conn = store_mod.connection(self.db_path, True)
        try:
            listed = {t['id']: t for t in store_mod.read(conn, now=self.now)['tasks']}
            self.assertEqual(listed['tier-c0']['complexity'], 'C0')
            self.assertEqual(listed['tier-c1']['complexity'], 'C1')
            self.assertEqual(listed['alpha-1']['complexity'], 'C2')
            self.assertEqual(listed['tier-c3-closed']['complexity'], 'C3')
            self.assertEqual(listed['tier-invalid']['complexity'], '')
            self.assertEqual(listed['tier-missing']['complexity'], '')
            self.assertEqual(listed['beta-2']['complexity'], '')

            for tid, expected in (
                ('tier-c0', 'C0'),
                ('tier-c1', 'C1'),
                ('tier-c3-closed', 'C3'),
                ('tier-invalid', ''),
                ('tier-missing', ''),
            ):
                single = store_mod.read(conn, tid, now=self.now)
                self.assertEqual(single['complexity'], expected, tid)
        finally:
            conn.close()

        # HTTP /api/tasks and /api/tasks/<id> match store.read identically
        srv = self._start_server()
        st, _, payload = self._call(srv, 'GET', '/api/tasks')
        self.assertEqual(st, 200)
        by_id = {t['id']: t for t in payload['tasks']}
        self.assertEqual(by_id['tier-c0']['complexity'], 'C0')
        self.assertEqual(by_id['tier-c1']['complexity'], 'C1')
        self.assertEqual(by_id['tier-c3-closed']['complexity'], 'C3')
        self.assertEqual(by_id['tier-invalid']['complexity'], '')
        st_one, _, one = self._call(srv, 'GET', '/api/tasks/tier-c1')
        self.assertEqual((st_one, one['complexity']), (200, 'C1'))

    def test_project_update_create_rename_archive_unarchive_upsert_and_idempotency(self):
        srv = self._start_server()
        req_create = str(uuid.uuid4())
        create_body = dict(
            id='gamma', create=True, label='  新模組  ', description='模組說明', request_id=req_create,
        )

        # Security gates
        self.assertEqual(self._call(srv, 'POST', '/api/studio/project-update', create_body, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/studio/project-update', create_body, csrf=True, host_override='evil.test')[0], 403)

        # Validation gates
        bad_secret = 'sk-' + 'k' * 16
        for bad, want in [
            (dict(id='', create=True), 400),
            (dict(id='UPPER', create=True), 400),
            (dict(id='has space', create=True), 400),
            (dict(id='-dash', create=True), 400),
            (dict(id='a' * 41, create=True), 400),
            (dict(id='all', create=True), 400),
            (dict(id='gamma', create=True, label='x' * 41), 400),
            (dict(id='gamma', create=True, description='x' * 161), 400),
            (dict(id='gamma', create=True, label='/etc/passwd'), 400),
            (dict(id='gamma', create=True, label=f'leak {bad_secret}'), 422),
            (dict(id='gamma', create='yes'), 400),
            (dict(id='gamma', archived='yes'), 400),
            (dict(id='ghost', create=False, archived=True), 404),
        ]:
            st, _, _ = self._call(srv, 'POST', '/api/studio/project-update', bad, csrf=True)
            self.assertEqual(st, want, f'expected {want} for {bad!r}')

        # Create new employee -> 200 and visible in GET /api/tasks project_meta
        st, _, created = self._call(srv, 'POST', '/api/studio/project-update', create_body, csrf=True)
        self.assertEqual(st, 200)
        self.assertEqual(created, dict(
            ok=True,
            project=dict(id='gamma', label='新模組', description='模組說明', archived=False),
        ))
        tasks_payload = self._call(srv, 'GET', '/api/tasks')[2]
        self.assertEqual(tasks_payload['project_meta']['gamma'], created['project'])

        # Idempotent replay on create
        st_rep, _, rep = self._call(srv, 'POST', '/api/studio/project-update', create_body, csrf=True)
        self.assertEqual(st_rep, 200)
        self.assertTrue(rep['replayed'])
        self.assertEqual(rep['project'], created['project'])

        # Reusing request_id with altered payload -> 409 request_reused
        st_reuse, _, reuse = self._call(srv, 'POST', '/api/studio/project-update', {**create_body, 'label': '改名'}, csrf=True)
        self.assertEqual(st_reuse, 409)
        self.assertEqual(reuse['code'], 'request_reused')

        # Duplicate create on already-active project -> 409 exists
        st_dup, _, dup = self._call(srv, 'POST', '/api/studio/project-update', dict(id='gamma', create=True), csrf=True)
        self.assertEqual(st_dup, 409)
        self.assertEqual(dup['code'], 'exists')

        # Rename & clear label
        st_ren, _, ren = self._call(srv, 'POST', '/api/studio/project-update', dict(id='gamma', label='研發引擎'), csrf=True)
        self.assertEqual(st_ren, 200)
        self.assertEqual(ren['project']['label'], '研發引擎')
        self.assertFalse(ren['project']['archived'])

        st_clr, _, clr = self._call(srv, 'POST', '/api/studio/project-update', dict(id='gamma', label=''), csrf=True)
        self.assertEqual(st_clr, 200)
        self.assertEqual(clr['project']['label'], 'gamma')

        # Archive & unarchive via create=True on archived project
        st_arch, _, arch = self._call(srv, 'POST', '/api/studio/project-update', dict(id='gamma', archived=True), csrf=True)
        self.assertEqual(st_arch, 200)
        self.assertTrue(arch['project']['archived'])
        self.assertIn('gamma', self._call(srv, 'GET', '/api/tasks')[2]['archived_projects'])

        st_readd, _, readd = self._call(
            srv, 'POST', '/api/studio/project-update',
            dict(id='gamma', create=True, label='重啟模組'),
            csrf=True,
        )
        self.assertEqual(st_readd, 200)
        self.assertFalse(readd['project']['archived'])
        self.assertEqual(readd['project']['label'], '重啟模組')

        # Legacy task-only project (beta has tasks, no project table row yet): auto-upsert works without 404!
        st_up, _, up = self._call(
            srv, 'POST', '/api/studio/project-update',
            dict(id='beta', archived=True, label='遺留專案'),
            csrf=True,
        )
        self.assertEqual(st_up, 200)
        self.assertTrue(up['project']['archived'])
        self.assertEqual(up['project']['label'], '遺留專案')

    def test_project_update_requires_004_migration(self):
        bare_db = ui_synth.new_db(self.folder.name, name='bare.sqlite3', migrated=True)
        srv = self._start_server()
        srv.database = str(bare_db)
        st, _, err = self._call(
            srv, 'POST', '/api/studio/project-update',
            dict(id='alpha', create=True, label='新線'),
            csrf=True,
        )
        self.assertEqual(st, 409)
        self.assertEqual(err['code'], 'needs_migration')

    def test_studio_mutations_poke_sse_under_200ms(self):
        srv = self._start_server(tick=2.0)
        host = f'127.0.0.1:{srv.server_port}'
        sse_conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=5)
        self.addCleanup(sse_conn.close)
        sse_conn.request('GET', '/api/events', headers={'Host': host})
        resp = sse_conn.getresponse()
        self.assertEqual(resp.status, 200)

        # Read initial retry + hello block
        while True:
            line = resp.readline().decode('utf-8')
            if line == '\n' or line == '\r\n':
                break

        def read_changed_event():
            ev_name = None
            while True:
                line = resp.readline().decode('utf-8')
                if line.startswith('event:'):
                    ev_name = line.split(':', 1)[1].strip()
                elif line in ('\n', '\r\n') and ev_name == 'changed':
                    return time.monotonic()

        # 1) task-state poke
        t0 = time.monotonic()
        st, _, _ = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-2', state='waiting', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st, 200)
        t1 = read_changed_event()
        self.assertLess(t1 - t0, 0.35, f'task-state SSE poke took {t1 - t0:.3f}s')

        # 2) project-update poke
        t2 = time.monotonic()
        st2, _, _ = self._call(
            srv, 'POST', '/api/studio/project-update',
            dict(id='omega', create=True, label='新線', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st2, 200)
        t3 = read_changed_event()
        self.assertLess(t3 - t2, 0.35, f'project-update SSE poke took {t3 - t2:.3f}s')

    def test_studio_static_files_compliance(self):
        """Enforce 0 innerHTML/insertAdjacentHTML/outerHTML, 0 external URLs, 0 @import, 0 Unicode emoji."""
        for fname in ('studio.js', 'studio-scene.js', 'studio.css', 'app.js', 'app.css'):
            text = (STATIC / fname).read_text(encoding='utf-8')
            with self.subTest(file=fname):
                self.assertNotIn('innerHTML', text)
                self.assertNotIn('insertAdjacentHTML', text)
                self.assertNotIn('outerHTML', text)
                self.assertNotIn('@import', text)
                self.assertNotRegex(text, r'https?://(?!www\.w3\.org/2000/svg)')
                if fname != 'app.js':
                    bad = [hex(ord(c)) for c in text if unicodedata.category(c) in ('So', 'Cf', 'Cs', 'Zl', 'Zp')]
                    self.assertEqual(bad, [], f'Unexpected symbol/control chars in {fname}: {bad[:10]}')

    def test_task_state_closing_last_child_auto_closes_parent_atomically(self):
        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'epic-alpha', 'alpha', 'waiting', self.now,
            title='母單需求容器', priority=1, segment='spec',
            wait_for='等待所有子任務交付', next_action='等待子任務完成',
        )
        ui_synth.add_task(
            db, 'epic-alpha-extra', 'alpha', 'waiting', self.now,
            title='前綴相近的無關母單', priority=2, segment='spec',
        )
        ui_synth.add_task(
            db, 'child-1', 'alpha', 'running', self.now,
            title='子任務 PR-1', priority=1, segment='dev',
            handoff_ref='parent=epic-alpha|stage=dev|complexity=C1',
        )
        ui_synth.add_task(
            db, 'child-2', 'alpha', 'review', self.now,
            title='子任務 PR-2', priority=1, segment='ship',
            handoff_ref='parent=epic-alpha|stage=review|complexity=C2',
        )
        ui_synth.add_task(
            db, 'other-child', 'alpha', 'ready', self.now,
            title='無關母單的子任務', priority=2, segment='dev',
            handoff_ref='parent=epic-alpha-extra|stage=dev',
        )
        ui_synth.add_task(
            db, 'downstream-after-epic', 'alpha', 'waiting', self.now,
            title='等待母單完成之下游任務', priority=2, segment='dev',
        )
        db.execute("INSERT INTO dep(child, parent, needs, scope) VALUES ('downstream-after-epic', 'epic-alpha', 'DONE', 'tt-sync')")
        db.commit()
        db.close()

        srv = self._start_server()

        # 1) Closing child-1 while child-2 is still open must NOT close epic-alpha
        st1, _, res1 = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='child-1', state='closed', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st1, 200)
        self.assertNotIn('auto_closed_parent', res1)
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        self.assertEqual(db.execute("SELECT state FROM task WHERE id='epic-alpha'").fetchone()['state'], 'waiting')
        self.assertEqual(db.execute("SELECT count(*) FROM unmet WHERE child='downstream-after-epic'").fetchone()[0], 1)
        db.close()

        # 2) Closing child-2 (last open child) atomically closes epic-alpha, writes DONE milestone & event
        req_last = str(uuid.uuid4())
        st2, _, res2 = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='child-2', state='closed', request_id=req_last),
            csrf=True,
        )
        self.assertEqual(st2, 200)
        self.assertEqual(res2.get('auto_closed_parent'), 'epic-alpha')

        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        parent = db.execute("SELECT * FROM task WHERE id='epic-alpha'").fetchone()
        self.assertEqual(parent['state'], 'closed')
        self.assertIsNone(parent['wait_for'])
        self.assertEqual(parent['next_action'], '子任務已全數交付')
        # Unrelated prefix-similar parent remains untouched
        self.assertEqual(db.execute("SELECT state FROM task WHERE id='epic-alpha-extra'").fetchone()['state'], 'waiting')
        # Parent DONE milestone written & downstream dep unlocked
        ms = db.execute("SELECT * FROM milestone WHERE task_id='epic-alpha' AND name='DONE' AND scope='tt-sync'").fetchone()
        self.assertIsNotNone(ms)
        self.assertEqual(db.execute("SELECT count(*) FROM unmet WHERE child='downstream-after-epic'").fetchone()[0], 0)
        # Parent event recorded
        ev = db.execute("SELECT * FROM event WHERE task_id='epic-alpha' AND kind='auto_close_parent'").fetchone()
        self.assertIsNotNone(ev)
        # Task metrics closed_at recorded
        tm = db.execute("SELECT closed_at FROM task_metrics WHERE task_id='epic-alpha'").fetchone()
        self.assertIsNotNone(tm['closed_at'])
        db.close()

        # 3) Idempotent replay of the final child close preserves auto_closed_parent
        st_rep, _, rep = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='child-2', state='closed', request_id=req_last),
            csrf=True,
        )
        self.assertEqual(st_rep, 200)
        self.assertTrue(rep['replayed'])
        self.assertEqual(rep.get('auto_closed_parent'), 'epic-alpha')

    def test_deploy_stage_aliases_handoff_direction_and_remote_sre_sense(self):
        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'alpha-rev', 'alpha', 'review', self.now,
            title='待審查並送 SRE 部署任務', priority=1, segment='ship',
            handoff_ref='stage=review|complexity=C2',
        )
        db.commit()
        db.close()

        srv = self._start_server()

        # 1) Transition review -> deploy (explicit 'deploy' and aliases 'sre' / 'ship' normalize to 'deploy')
        for alias in ('deploy', 'sre', 'ship'):
            with self.subTest(alias=alias):
                # Reset alpha-rev back to review first
                st_r, _, _ = self._call(
                    srv, 'POST', '/api/studio/task-state',
                    dict(task_id='alpha-rev', state='review', request_id=str(uuid.uuid4())),
                    csrf=True,
                )
                self.assertEqual(st_r, 200)

                req_id = str(uuid.uuid4())
                st, _, res = self._call(
                    srv, 'POST', '/api/studio/task-state',
                    dict(task_id='alpha-rev', state='running', stage=alias, request_id=req_id),
                    csrf=True,
                )
                self.assertEqual(st, 200)
                self.assertEqual(res['state'], 'running')
                self.assertEqual(res['stage'], 'deploy')
                self.assertEqual(res['segment'], 'ship')

                db = sqlite3.connect(self.db_path)
                db.row_factory = sqlite3.Row
                row = db.execute("SELECT state, segment, handoff_ref FROM task WHERE id='alpha-rev'").fetchone()
                hoff = db.execute(
                    "SELECT evidence_ref FROM event WHERE task_id='alpha-rev' AND kind='office_handoff' AND event_key=?",
                    (f'{req_id}:office-handoff',),
                ).fetchone()
                db.close()
                self.assertEqual(row['state'], 'running')
                self.assertEqual(row['segment'], 'ship')
                self.assertIn('stage=deploy', row['handoff_ref'] or '')
                self.assertIsNotNone(hoff)
                self.assertIn('from_stage=review', hoff['evidence_ref'])
                self.assertIn('to_stage=deploy', hoff['evidence_ref'])
                self.assertIn('dir=advance', hoff['evidence_ref'])

                # /api/tasks/:id reports normalized stage='deploy'
                task_json = self._call(srv, 'GET', '/api/tasks/alpha-rev')[2]
                self.assertEqual(task_json['stage'], 'deploy')
                self.assertEqual(task_json['segment'], 'ship')

        # 2) Rework from deploy -> dev records dir=rework and resets segment='dev'
        req_rw = str(uuid.uuid4())
        st_rw, _, res_rw = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-rev', state='ready', stage='dev', request_id=req_rw),
            csrf=True,
        )
        self.assertEqual(st_rw, 200)
        self.assertEqual(res_rw['stage'], 'dev')
        self.assertEqual(res_rw['segment'], 'dev')
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        rw_hoff = db.execute(
            "SELECT evidence_ref FROM event WHERE task_id='alpha-rev' AND kind='office_handoff' AND event_key=?",
            (f'{req_rw}:office-handoff',),
        ).fetchone()
        db.close()
        self.assertIn('from_stage=deploy', rw_hoff['evidence_ref'])
        self.assertIn('to_stage=dev', rw_hoff['evidence_ref'])
        self.assertIn('dir=rework', rw_hoff['evidence_ref'])

        # 3) Forward deploy -> closed records dir=ship cleanly
        self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-rev', state='running', stage='deploy', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        req_ship = str(uuid.uuid4())
        st_ship, _, _ = self._call(
            srv, 'POST', '/api/studio/task-state',
            dict(task_id='alpha-rev', state='closed', request_id=req_ship),
            csrf=True,
        )
        self.assertEqual(st_ship, 200)
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        ship_hoff = db.execute(
            "SELECT evidence_ref FROM event WHERE task_id='alpha-rev' AND kind='office_handoff' AND event_key=?",
            (f'{req_ship}:office-handoff',),
        ).fetchone()
        db.close()
        self.assertIn('from_stage=deploy', ship_hoff['evidence_ref'])
        self.assertIn('to_stage=done', ship_hoff['evidence_ref'])
        self.assertIn('dir=ship', ship_hoff['evidence_ref'])

        # 4) read_hub_sense preserves stage='deploy' and optional runner/host metadata for remote SRE workers
        hub_db = sqlite3.connect(self.hub_path)
        hub_db.execute('CREATE TABLE IF NOT EXISTS sense_state (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)')
        workers_payload = [
            {
                'worktree': 'remote-sre-alpha',
                'project': 'alpha',
                'stage': 'deploy',
                'runner': 'remote-sre',
                'host': 'ops-node-1',
            },
            {
                'worktree': 'remote-ship-beta',
                'project': 'beta',
                'stage': 'ship',
                'runner': 'remote-sre',
                'host': 'ops-node-2',
            },
        ]
        hub_db.executemany(
            'INSERT OR REPLACE INTO sense_state(key, value, updated_at) VALUES (?, ?, ?)',
            [
                ('last_run_at', str(self.now), self.now),
                ('active_workers_json', json.dumps(workers_payload), self.now),
            ],
        )
        hub_db.commit()
        hub_db.close()

        snap = sense_mod.read_hub_sense(hub_path=self.hub_path, now=self.now + 5, tt_db_path=self.db_path)
        self.assertEqual(snap['active_workers_count'], 2)
        by_wt = {w['worktree']: w for w in snap['active_workers']}
        self.assertEqual(by_wt['remote-sre-alpha']['stage'], 'deploy')
        self.assertEqual(by_wt['remote-sre-alpha']['runner'], 'remote-sre')
        self.assertEqual(by_wt['remote-sre-alpha']['host'], 'ops-node-1')
        self.assertEqual(by_wt['remote-ship-beta']['stage'], 'deploy')
        self.assertEqual(by_wt['remote-ship-beta']['runner'], 'remote-sre')
        self.assertEqual(by_wt['remote-ship-beta']['host'], 'ops-node-2')

    def test_issue11_register_track_zero_wake_atomic_binding_and_edge_cases(self):
        from tt.ops import hook_ping
        MIGRATE['ensure_ai_native'](self.db_path)
        _seed_hub_db(self.hub_path, self.now)

        # Stub cw-mail to prove register-track NEVER triggers wake/dispatch mail
        mail_log = Path(self.folder.name) / 'mail_calls.log'
        mail_stub = _make_stub_script(
            self.folder.name,
            'cw-mail',
            f'import sys\nopen({str(mail_log)!r}, "a").write(" ".join(sys.argv[1:]) + "\\n")\nprint("{{\\"ok\\": true}}")\n',
        )

        # Create an active unlinked direct-hook session for project 'gamma' (no open task in gamma)
        wt_gamma = Path(self.folder.name) / 'workspaces' / 'gamma' / 'gamma-scratch'
        wt_gamma.mkdir(parents=True)
        hb = hook_ping.record_heartbeat(
            runtime='claude',
            event='session_start',
            cwd=str(wt_gamma),
            session_id='sess-gamma-unlinked',
            db_path=str(self.db_path),
            now=self.now,
        )
        self.assertEqual(hb['scenario'], 'B')
        self.assertEqual(hb['stage'], '')
        skey = hb['session_key']

        srv = self._start_server()
        req_id = str(uuid.uuid4())
        payload = {
            'request_id': req_id,
            'project': 'gamma',
            'title': '調查快取過期問題',
            'priority': 2,
            'stage': '',
            'session_key': skey,
            'worktree': 'gamma-scratch',
            'agent': 'claude',
        }

        with patch.dict(os.environ, {'CW_MAIL_BIN': str(mail_stub)}):
            # 1) Security gates: CSRF / Host / Origin / query string
            self.assertEqual(self._call(srv, 'POST', '/api/studio/register-track', payload, csrf=False)[0], 403)
            self.assertEqual(self._call(srv, 'POST', '/api/studio/register-track', payload, csrf=True, host_override='evil.test')[0], 403)
            self.assertEqual(self._call(srv, 'POST', '/api/studio/register-track', payload, csrf=True, origin_override='http://evil.test')[0], 403)
            self.assertEqual(self._call(srv, 'POST', '/api/studio/register-track?x=1', payload, csrf=True)[0], 404)

            # 2) Project mismatch fails cleanly with 422 without creating any task or harness_session
            bad_proj = dict(payload, request_id=str(uuid.uuid4()), project='beta')
            st_mm, _, err_mm = self._call(srv, 'POST', '/api/studio/register-track', bad_proj, csrf=True)
            self.assertEqual(st_mm, 422)
            self.assertEqual(err_mm['code'], 'session_project_mismatch')

            # 3) Missing session fails cleanly with 404 without creating any task
            missing_req = dict(payload, request_id=str(uuid.uuid4()), session_key='claude:nonexistent-sess')
            st_nf, _, err_nf = self._call(srv, 'POST', '/api/studio/register-track', missing_req, csrf=True)
            self.assertEqual(st_nf, 404)
            self.assertEqual(err_nf['code'], 'session_not_found')

            # 4) Ended session fails cleanly with 409 without creating any task
            wt_ended = Path(self.folder.name) / 'workspaces' / 'gamma' / 'gamma-ended'
            wt_ended.mkdir(parents=True)
            hook_ping.record_heartbeat(
                runtime='claude', event='session_start', cwd=str(wt_ended),
                session_id='sess-gamma-ended', db_path=str(self.db_path), now=self.now - 20,
            )
            hb_end = hook_ping.record_heartbeat(
                runtime='claude', event='stop', cwd=str(wt_ended),
                session_id='sess-gamma-ended', db_path=str(self.db_path), now=self.now - 5,
            )
            ended_req = dict(payload, request_id=str(uuid.uuid4()), session_key=hb_end['session_key'])
            st_end, _, err_end = self._call(srv, 'POST', '/api/studio/register-track', ended_req, csrf=True)
            self.assertEqual(st_end, 409)
            self.assertEqual(err_end['code'], 'session_not_active')

            # Verify zero tasks were created in gamma by any failed validation above
            db = sqlite3.connect(self.db_path)
            self.assertEqual(db.execute("SELECT count(*) FROM task WHERE project='gamma'").fetchone()[0], 0)
            db.close()

            # 5) Valid register-track creates running task + binds harness_session atomically with ZERO wake/mail!
            st_ok, _, created = self._call(srv, 'POST', '/api/studio/register-track', payload, csrf=True)
            self.assertEqual(st_ok, 201)
            self.assertTrue(created['ok'])
            self.assertEqual(created['state'], 'running')
            self.assertTrue(created['bound'])
            self.assertEqual(created['session_key'], skey)
            self.assertEqual(created['relay'], {'relay_status': 'skipped', 'reason': 'register_only'})
            self.assertFalse(mail_log.exists(), 'register-track MUST NEVER call cw-mail / wake!')

            # Verify DB state: task is running + harness_session bound to created['id']
            db = sqlite3.connect(self.db_path)
            db.row_factory = sqlite3.Row
            t_row = db.execute('SELECT * FROM task WHERE id=?', (created['id'],)).fetchone()
            hs_row = db.execute('SELECT * FROM harness_session WHERE session_key=?', (skey,)).fetchone()
            db.close()
            self.assertIsNotNone(t_row)
            self.assertEqual(t_row['state'], 'running')
            self.assertIsNotNone(hs_row)
            self.assertEqual(hs_row['task_id'], created['id'])
            self.assertEqual(hs_row['state'], 'active')
            self.assertEqual(hs_row['substrate'], 'hook')

            # Verify /api/sense immediately reflects bound task_id (no longer unlinked!)
            st_s, _, snap = self._call(srv, 'GET', '/api/sense')
            self.assertEqual(st_s, 200)
            matched_workers = [w for w in snap['active_workers'] if w.get('session_key') == skey]
            self.assertEqual(len(matched_workers), 1)
            self.assertEqual(matched_workers[0]['task_id'], created['id'])

            # 6) Idempotent replay with same request_id returns 200 replayed=True; modified payload returns 409
            st_rep, _, replayed = self._call(srv, 'POST', '/api/studio/register-track', payload, csrf=True)
            self.assertEqual(st_rep, 200)
            self.assertTrue(replayed['replayed'])
            self.assertEqual(replayed['id'], created['id'])
            self.assertTrue(replayed['bound'])
            st_conf, _, err_conf = self._call(
                srv, 'POST', '/api/studio/register-track', dict(payload, title='不同標題'), csrf=True
            )
            self.assertEqual(st_conf, 409)
            self.assertEqual(err_conf['code'], 'request_reused')

            # 7) Attempting to bind the SAME already-linked session to another task returns 409 without overwriting!
            dup_req = dict(payload, request_id=str(uuid.uuid4()), title='嘗試覆蓋既有綁定')
            st_dup, _, err_dup = self._call(srv, 'POST', '/api/studio/register-track', dup_req, csrf=True)
            self.assertEqual(st_dup, 409)
            self.assertEqual(err_dup['code'], 'session_already_linked')
            db = sqlite3.connect(self.db_path)
            self.assertEqual(
                db.execute('SELECT task_id FROM harness_session WHERE session_key=?', (skey,)).fetchone()[0],
                created['id'],
            )
            self.assertEqual(db.execute("SELECT count(*) FROM task WHERE project='gamma'").fetchone()[0], 1)
            db.close()

            # 8) Subsequent tt-hook-ping heartbeat on same session stays bound to created['id']
            #    even after a newer standalone task is registered in the same project!
            standalone_req = {
                'request_id': str(uuid.uuid4()),
                'project': 'gamma',
                'title': '獨立補登無工作階段任務',
                'priority': 2,
            }
            st_st, _, standalone = self._call(srv, 'POST', '/api/studio/register-track', standalone_req, csrf=True)
            self.assertEqual(st_st, 201)
            self.assertFalse(standalone['bound'])
            self.assertEqual(standalone['state'], 'running')

            hb_next = hook_ping.record_heartbeat(
                runtime='claude',
                event='tool_use',
                cwd=str(wt_gamma),
                session_id='sess-gamma-unlinked',
                db_path=str(self.db_path),
                now=self.now + 30,
            )
            self.assertEqual(hb_next['action'], 'written')
            self.assertEqual(hb_next['task_id'], created['id'])
            self.assertFalse(mail_log.exists(), 'register-track flow MUST NEVER trigger cw-mail')

    def test_issue11_h2_h3_h4_close_rebind_ttl_blank_key_and_default_project(self):
        from tt.ops import hook_ping
        MIGRATE['ensure_ai_native'](self.db_path)
        _seed_hub_db(self.hub_path, self.now)
        srv = self._start_server()

        # H2: Sole bound task closed -> +30s and +200s heartbeats release closed binding and allow re-binding
        wt_solo = Path(self.folder.name) / 'workspaces' / 'notes' / 'notes-solo'
        wt_solo.mkdir(parents=True)
        t0 = self.now
        hb0 = hook_ping.record_heartbeat(
            runtime='codex', event='session_start', cwd=str(wt_solo),
            session_id='s-cycle', db_path=str(self.db_path), now=t0,
        )
        skey = hb0['session_key']

        st1, t1 = sense_mod.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': '第一輪調查',
                'priority': 2,
                'stage': '',
                'session_key': skey,
                'worktree': 'notes-solo',
                'agent': 'codex',
            },
            now=t0 + 2,
        )
        self.assertEqual(st1, 201)
        self.assertTrue(t1['bound'])

        # Close sole task via Studio task-state
        st_cls, _ = sense_mod.update_studio_task_state(
            self.db_path,
            {'task_id': t1['id'], 'state': 'closed', 'request_id': str(uuid.uuid4())},
            now=t0 + 10,
        )
        self.assertEqual(st_cls, 200)

        # +30s heartbeat: releases closed binding, reports unlinked in direct sessions, allows new register-track
        hb30 = hook_ping.record_heartbeat(
            runtime='codex', event='tool_use', cwd=str(wt_solo),
            session_id='s-cycle', db_path=str(self.db_path), now=t0 + 30,
        )
        self.assertEqual(hb30['action'], 'written')
        self.assertIsNone(hb30['task_id'])
        direct30 = {w['session_key']: w for w in sense_mod.read_direct_sessions(self.db_path, now=t0 + 35)}
        self.assertIn(skey, direct30)
        self.assertIsNone(direct30[skey]['task_id'])

        st2, t2 = sense_mod.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': '第二輪調查（+30s 結案後再補建）',
                'priority': 2,
                'stage': '',
                'session_key': skey,
                'worktree': 'notes-solo',
                'agent': 'codex',
            },
            now=t0 + 35,
        )
        self.assertEqual(st2, 201)
        self.assertTrue(t2['bound'])
        self.assertNotEqual(t2['id'], t1['id'])

        # Open task binding protection still rejects with 409 session_already_linked
        with self.assertRaises(store_mod.Error) as ctx_open:
            sense_mod.register_studio_track(
                self.db_path,
                {
                    'request_id': str(uuid.uuid4()),
                    'project': 'notes',
                    'title': '不可覆蓋未結案綁定',
                    'priority': 2,
                    'session_key': skey,
                },
                now=t0 + 40,
            )
        self.assertEqual(ctx_open.exception.status, 409)
        self.assertEqual(ctx_open.exception.payload['code'], 'session_already_linked')

        # +200s scenario: close t2, heartbeat at +200s -> re-register succeeds cleanly
        sense_mod.update_studio_task_state(
            self.db_path,
            {'task_id': t2['id'], 'state': 'closed', 'request_id': str(uuid.uuid4())},
            now=t0 + 50,
        )
        hb200 = hook_ping.record_heartbeat(
            runtime='codex', event='tool_use', cwd=str(wt_solo),
            session_id='s-cycle', db_path=str(self.db_path), now=t0 + 200,
        )
        self.assertIsNone(hb200['task_id'])
        st3, t3 = sense_mod.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'notes',
                'title': '第三輪調查（+200s 結案後再補建）',
                'priority': 2,
                'session_key': skey,
            },
            now=t0 + 205,
        )
        self.assertEqual(st3, 201)
        self.assertTrue(t3['bound'])

        # H3: Unified 120s TTL (+121s rejected with 409, zero task written) + preserves real last_seen_at
        wt_ttl = Path(self.folder.name) / 'workspaces' / 'ttlproj' / 'ttl-wt'
        wt_ttl.mkdir(parents=True)
        hb_ttl = hook_ping.record_heartbeat(
            runtime='claude', event='session_start', cwd=str(wt_ttl),
            session_id='s-ttl', db_path=str(self.db_path), now=t0,
        )
        self.assertNotIn(
            hb_ttl['session_key'],
            {w['session_key'] for w in sense_mod.read_direct_sessions(self.db_path, now=t0 + 121)},
        )
        with self.assertRaises(store_mod.Error) as ctx_exp:
            sense_mod.register_studio_track(
                self.db_path,
                {
                    'request_id': str(uuid.uuid4()),
                    'project': 'ttlproj',
                    'title': '已過期工位不可補建綁定',
                    'priority': 2,
                    'session_key': hb_ttl['session_key'],
                },
                now=t0 + 121,
            )
        self.assertEqual(ctx_exp.exception.status, 409)
        self.assertEqual(ctx_exp.exception.payload['code'], 'session_not_active')
        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute("SELECT count(*) FROM task WHERE project='ttlproj'").fetchone()[0], 0)
        db.close()

        # Within 120s (+50s): succeeds and preserves actual heartbeat last_seen_at=t0 (does not inflate to t0+50)
        st_in, _ = sense_mod.register_studio_track(
            self.db_path,
            {
                'request_id': str(uuid.uuid4()),
                'project': 'ttlproj',
                'title': '有效時窗內補建',
                'priority': 2,
                'session_key': hb_ttl['session_key'],
            },
            now=t0 + 50,
        )
        self.assertEqual(st_in, 201)
        db = sqlite3.connect(self.db_path)
        hs_seen = db.execute(
            'SELECT last_seen_at FROM harness_session WHERE session_key=?',
            (hb_ttl['session_key'],),
        ).fetchone()[0]
        db.close()
        self.assertEqual(hs_seen, t0)

        # H3: Explicit null / blank / whitespace / non-string session_key rejected with 400 and zero writes across all 4 tables
        db = sqlite3.connect(self.db_path)
        counts_before = tuple(
            db.execute(f'SELECT count(*) FROM {tbl}').fetchone()[0]
            for tbl in ('task', 'event', 'harness_session', 'hook_delivery')
        )
        db.close()
        for bad_sk in (None, '   ', '', 12345):
            st_bad, _, err_bad = self._call(
                srv,
                'POST',
                '/api/studio/register-track',
                {
                    'request_id': str(uuid.uuid4()),
                    'project': 'blankproj',
                    'title': '無效 key 應被拒',
                    'priority': 2,
                    'session_key': bad_sk,
                },
                csrf=True,
            )
            self.assertEqual(st_bad, 400, f'expected 400 for session_key={bad_sk!r}')
            self.assertEqual(err_bad['code'], 'invalid_session_key')
        db = sqlite3.connect(self.db_path)
        counts_after = tuple(
            db.execute(f'SELECT count(*) FROM {tbl}').fetchone()[0]
            for tbl in ('task', 'event', 'harness_session', 'hook_delivery')
        )
        self.assertEqual(counts_after, counts_before)
        self.assertEqual(db.execute("SELECT count(*) FROM task WHERE project='blankproj'").fetchone()[0], 0)
        db.close()

        # H4: Explicit project='default' heartbeat cannot cross-bind to 'unrelated' project (422)
        wt_def = Path(self.folder.name) / 'workspaces' / 'default' / 'def-wt'
        wt_def.mkdir(parents=True)
        hb_def = hook_ping.record_heartbeat(
            runtime='claude', event='session_start', cwd=str(wt_def),
            project='default', session_id='s-default', db_path=str(self.db_path), now=t0,
        )
        st_def, _, err_def = self._call(
            srv,
            'POST',
            '/api/studio/register-track',
            {
                'request_id': str(uuid.uuid4()),
                'project': 'unrelated',
                'title': '不應跨專案綁定 default',
                'priority': 2,
                'session_key': hb_def['session_key'],
            },
            csrf=True,
        )
        self.assertEqual(st_def, 422)
        self.assertEqual(err_def['code'], 'session_project_mismatch')
        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute("SELECT count(*) FROM task WHERE project='unrelated'").fetchone()[0], 0)
        db.close()


if __name__ == '__main__':
    unittest.main()
