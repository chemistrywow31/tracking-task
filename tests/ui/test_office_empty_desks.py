"""Tests for reversible Office empty-desk preferences (display.hidden_empty_projects)
and defensive model_options handling in sense.run_sense.
"""

import http.client
import json
import os
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import ui_synth
from ttenv import FIXTURES, load

from tt.ui import events as events_mod
from tt.ui import office as office_mod
from tt.ui import projects as projects_mod
from tt.ui import sense as sense_mod

SERVER = load('server')
EVENTS = vars(events_mod)
PROJECTS = vars(projects_mod)
MIGRATE = load('migrate')


class OfficeEmptyDeskPrefsTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-office-empty-desks-')
        self.addCleanup(self.folder.cleanup)
        self.db_path = ui_synth.new_db(self.folder.name, name='tasks.sqlite3', migrated=True)
        PROJECTS['apply_004'](self.db_path)
        MIGRATE['ensure_req_groups'](self.db_path)
        self.hub_path = Path(self.folder.name) / 'hub.sqlite3'
        self.pipe_path = Path(self.folder.name) / 'pipelines.json'
        self.prefs_path = Path(self.folder.name) / 'office.json'
        self.packs_dir = Path(self.folder.name) / 'office-packs'
        self.relay_path = Path(self.folder.name) / 'relay.json'
        self.static_dir = Path(self.folder.name) / 'static'
        self.static_dir.mkdir()
        self.now = int(time.time())

        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'alpha-1', 'alpha', 'closed', self.now - 100,
            title='已完成任務', priority=2, segment='ship',
        )
        db.commit()
        db.close()

    def _start_server(self):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.hub_path)
        srv.pipelines_path = str(self.pipe_path)
        srv.office_prefs_path = str(self.prefs_path)
        srv.office_packs_dir = str(self.packs_dir)
        srv.office_relay_path = str(self.relay_path)
        srv.static_dir = self.static_dir
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](
            srv.database, srv.stop_event, tick=0.05,
            hub_db=srv.hub_db, pipelines_path=srv.pipelines_path,
            office_prefs_path=srv.office_prefs_path,
        ).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False):
        host = f'127.0.0.1:{srv.server_port}'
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
            return resp.status, parsed
        finally:
            conn.close()

    def test_default_normalize_dedup_and_coexistence_with_active_only(self):
        srv = self._start_server()
        st, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st, 200)
        self.assertEqual(snap['display']['hidden_empty_projects'], [])
        self.assertFalse(snap['display']['active_projects_only'])
        self.assertFalse(self.prefs_path.exists())

        # Save mixed-case duplicates -> lowercased & deduped in first-seen order, atomic 0600
        req_id = str(uuid.uuid4())
        payload = {
            'display': {'hidden_empty_projects': [' Alpha ', 'BETA', 'alpha', 'gamma_1', 'beta']},
            'request_id': req_id,
        }
        st_u, updated = self._call(srv, 'POST', '/api/office/prefs', payload, csrf=True)
        self.assertEqual(st_u, 200)
        self.assertEqual(updated['display']['hidden_empty_projects'], ['alpha', 'beta', 'gamma_1'])
        self.assertFalse(updated['display']['active_projects_only'])
        self.assertTrue(updated['display']['show_path_preview'])
        self.assertEqual(stat.S_IMODE(self.prefs_path.stat().st_mode), 0o600)

        # Updating active_projects_only preserves hidden_empty_projects independently
        st_a, active_up = self._call(
            srv, 'POST', '/api/office/prefs',
            {'display': {'active_projects_only': True}},
            csrf=True,
        )
        self.assertEqual(st_a, 200)
        self.assertTrue(active_up['display']['active_projects_only'])
        self.assertEqual(active_up['display']['hidden_empty_projects'], ['alpha', 'beta', 'gamma_1'])

        # Restoring one and then clearing all works cleanly without touching SQLite
        st_r, restored = self._call(
            srv, 'POST', '/api/office/prefs',
            {'display': {'hidden_empty_projects': ['gamma_1']}},
            csrf=True,
        )
        self.assertEqual(st_r, 200)
        self.assertEqual(restored['display']['hidden_empty_projects'], ['gamma_1'])
        self.assertTrue(restored['display']['active_projects_only'])

        st_c, cleared = self._call(
            srv, 'POST', '/api/office/prefs',
            {'display': {'hidden_empty_projects': []}},
            csrf=True,
        )
        self.assertEqual(st_c, 200)
        self.assertEqual(cleared['display']['hidden_empty_projects'], [])

        # Replay with same request_id
        st_rep, replayed = self._call(srv, 'POST', '/api/office/prefs', payload, csrf=True)
        self.assertEqual(st_rep, 200)
        self.assertTrue(replayed.get('replayed'))

        # Verify SQLite project table & task history remain untouched
        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute('SELECT COUNT(*) FROM project').fetchone()[0], 0)
        self.assertEqual(db.execute("SELECT state FROM task WHERE id='alpha-1'").fetchone()[0], 'closed')
        db.close()

    def test_strict_validation_cap_and_sensitive_rejection(self):
        srv = self._start_server()
        bad_payloads = [
            {'display': {'hidden_empty_projects': 'alpha'}},
            {'display': {'hidden_empty_projects': None}},
            {'display': {'hidden_empty_projects': [123]}},
            {'display': {'hidden_empty_projects': ['']}},
            {'display': {'hidden_empty_projects': ['../secret']}},
            {'display': {'hidden_empty_projects': ['a/b']}},
            {'display': {'hidden_empty_projects': ['bad space']}},
            {'display': {'hidden_empty_projects': ['bad\x00ctrl']}},
            {'display': {'hidden_empty_projects': ['a' * 65]}},
            {'display': {'hidden_empty_projects': [f'proj_{i}' for i in range(office_mod.MAX_HIDDEN_EMPTY_PROJECTS + 1)]}},
        ]
        for payload in bad_payloads:
            st, body = self._call(srv, 'POST', '/api/office/prefs', payload, csrf=True)
            self.assertEqual(st, 400, f'expected 400 for {payload!r}, got {st}: {body}')

        # Exactly MAX_HIDDEN_EMPTY_PROJECTS succeeds
        st_max, res_max = self._call(
            srv, 'POST', '/api/office/prefs',
            {'display': {'hidden_empty_projects': [f'proj_{i}' for i in range(office_mod.MAX_HIDDEN_EMPTY_PROJECTS)]}},
            csrf=True,
        )
        self.assertEqual(st_max, 200)
        self.assertEqual(len(res_max['display']['hidden_empty_projects']), office_mod.MAX_HIDDEN_EMPTY_PROJECTS)

        # Secret-like string rejected with 422 sensitive
        fake_secret = 'sk-' + '1234567890abcdef123456'
        st_sec, res_sec = self._call(
            srv, 'POST', '/api/office/prefs',
            {'display': {'hidden_empty_projects': [fake_secret]}},
            csrf=True,
        )
        self.assertEqual(st_sec, 422)
        self.assertEqual(res_sec['code'], 'sensitive')

    def test_corrupt_disk_hidden_empty_projects_normalizes_gracefully(self):
        self.prefs_path.write_text(json.dumps({
            'display': {
                'active_projects_only': True,
                'hidden_empty_projects': ['Alpha', '../bad', 99, 'ALPHA', 'beta-2', 'bad/path'],
            },
        }), encoding='utf-8')
        loaded = office_mod.load_prefs(self.prefs_path)
        self.assertTrue(loaded['display']['active_projects_only'])
        self.assertEqual(loaded['display']['hidden_empty_projects'], ['alpha', 'beta-2'])

        # Non-list on disk falls back to []
        self.prefs_path.write_text(json.dumps({
            'display': {'hidden_empty_projects': 'not-a-list'},
        }), encoding='utf-8')
        loaded2 = office_mod.load_prefs(self.prefs_path)
        self.assertEqual(loaded2['display']['hidden_empty_projects'], [])

    def test_run_sense_handles_partial_model_options_defensively(self):
        captured = []

        def fake_run(argv, **kwargs):
            captured.append(kwargs['env'])
            return subprocess.CompletedProcess(argv, 0, '{"ok": true}\n', '')

        with (
            patch.object(sense_mod, 'resolve_binary', return_value=Path('/bin/true')),
            patch.object(sense_mod.subprocess, 'run', side_effect=fake_run),
            patch.object(sense_mod, 'read_hub_sense', return_value={'ok': True}),
            patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop('TT_CONFIG_DIR', None)
            os.environ.pop('TT_PIPELINES_PATH', None)
            st1, _ = sense_mod.run_sense(
                self.db_path, hub_path=self.hub_path,
                model_options={'config_dir': Path(self.folder.name) / 'cfg'},
            )
            self.assertEqual(st1, 200)
            self.assertEqual(captured[-1]['TT_CONFIG_DIR'], str(Path(self.folder.name) / 'cfg'))
            self.assertNotIn('TT_PIPELINES_PATH', captured[-1])

            st2, _ = sense_mod.run_sense(
                self.db_path, hub_path=self.hub_path,
                model_options={'pipelines_path': Path(self.folder.name) / 'p.json'},
            )
            self.assertEqual(st2, 200)
            self.assertEqual(captured[-1]['TT_PIPELINES_PATH'], str(Path(self.folder.name) / 'p.json'))
            self.assertNotIn('TT_CONFIG_DIR', captured[-1])

            st3, _ = sense_mod.run_sense(
                self.db_path, hub_path=self.hub_path,
                model_options={},
            )
            self.assertEqual(st3, 200)


if __name__ == '__main__':
    unittest.main()
