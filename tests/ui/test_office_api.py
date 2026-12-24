"""Tests for Office World Wave 1A backend APIs and safe static subdirectory serving.

Covers:
- Safe GET/HEAD static serving under /office/* and /assets/office/* (MIME, CSP, traversal/symlink hardening)
- ASSET_SUFFIXES & compute_asset_ver fingerprinting for new image/audio/json assets
- Externalized ~/.config/tt/office.json preferences (defaults, corrupt fallback, strict validation,
  Wave 1B avatar enums, 0600 atomic writes, store.scan 422 sensitive rejection, request_id idempotency, SSE poke)
- Event-driven GET /api/office/handoffs (structured office_handoff rows without double-emitting Studio rows,
  CLI/merge event inference, since/limit cursoring, query validation, and secret/path scrubbing)
"""
from concurrent.futures import ThreadPoolExecutor
import contextlib
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.parse
import uuid

from ttenv import FIXTURES, load
from tt.ui import events as events_mod, office as office_mod, projects as projects_mod
import ui_synth

SERVER = load('server')
EVENTS = vars(events_mod)
PROJECTS = vars(projects_mod)
MIGRATE = load('migrate')


class OfficeApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-office-test-')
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
            db, 'alpha-1', 'alpha', 'running', self.now,
            title='建置辦公室核心模組', priority=1, segment='dev', runner='active',
            handoff_ref='complexity=C2|stage=dev|parent=alpha-epic',
        )
        ui_synth.add_task(
            db, 'alpha-epic', 'alpha', 'waiting', self.now - 10,
            title='辦公室世界母單', priority=1, segment='spec',
            wait_for='等待子任務完成',
        )
        ui_synth.add_task(
            db, 'beta-1', 'beta', 'review', self.now,
            title='檢查資料流整合', priority=2, segment='ship',
            handoff_ref='complexity=C1|stage=review',
        )
        db.commit()
        db.close()

    def _start_server(self, tick=0.05, static_dir=None):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.hub_path)
        srv.pipelines_path = str(self.pipe_path)
        srv.office_prefs_path = str(self.prefs_path)
        srv.office_packs_dir = str(self.packs_dir)
        srv.office_relay_path = str(self.relay_path)
        srv.static_dir = Path(static_dir) if static_dir is not None else self.static_dir
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](
            srv.database, srv.stop_event, tick=tick,
            hub_db=srv.hub_db, pipelines_path=srv.pipelines_path,
            office_prefs_path=srv.office_prefs_path,
        ).start()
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

    def _raw_request(self, srv, method, path, host_override=None):
        host = host_override or f'127.0.0.1:{srv.server_port}'
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=10)
        try:
            conn.putrequest(method, path, skip_host=True)
            conn.putheader('Host', host)
            conn.endheaders()
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, raw
        finally:
            conn.close()

    def test_static_subdir_serving_get_head_headers_and_asset_ver(self):
        office_dir = self.static_dir / 'office'
        assets_dir = self.static_dir / 'assets' / 'office'
        (office_dir / 'nested').mkdir(parents=True)
        (assets_dir / 'sub').mkdir(parents=True)

        samples = [
            ('/office/office-layout.js', office_dir / 'office-layout.js', b'export const TILE = 32;\n', 'text/javascript; charset=utf-8'),
            ('/office/nested/theme.css', office_dir / 'nested' / 'theme.css', b'.office { display: block; }\n', 'text/css; charset=utf-8'),
            ('/assets/office/sprite.png', assets_dir / 'sprite.png', b'\x89PNG\r\n\x1a\npayload', 'image/png'),
            ('/assets/office/tile.webp', assets_dir / 'tile.webp', b'RIFF\x00\x00\x00\x00WEBP', 'image/webp'),
            ('/assets/office/icon.svg', assets_dir / 'icon.svg', b'<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml'),
            ('/assets/office/bgm.ogg', assets_dir / 'bgm.ogg', b'OggS\x00\x02sample', 'audio/ogg'),
            ('/assets/office/click.mp3', assets_dir / 'click.mp3', b'ID3\x03\x00sample', 'audio/mpeg'),
            ('/assets/office/chime.wav', assets_dir / 'chime.wav', b'RIFF\x24\x00\x00\x00WAVE', 'audio/wav'),
            ('/assets/office/atlas.json', assets_dir / 'atlas.json', b'{"frames":1}', 'application/json; charset=utf-8'),
            ('/assets/office/sub/nested.png', assets_dir / 'sub' / 'nested.png', b'\x89PNGnested', 'image/png'),
        ]
        for _, fpath, data, _ in samples:
            fpath.write_bytes(data)

        srv = self._start_server()

        for url, _, data, expected_ctype in samples:
            with self.subTest(url=url):
                st_get, hdrs_get, body_get = self._raw_request(srv, 'GET', url)
                self.assertEqual(st_get, 200)
                self.assertEqual(body_get, data)
                self.assertEqual(hdrs_get.get('content-type'), expected_ctype)
                self.assertEqual(hdrs_get.get('content-security-policy'), SERVER['CSP'])
                self.assertEqual(hdrs_get.get('x-content-type-options'), 'nosniff')
                self.assertEqual(hdrs_get.get('cache-control'), 'no-cache')  # static: kept, revalidated by ETag (PR-4b)
                self.assertEqual(hdrs_get.get('content-length'), str(len(data)))

                st_head, hdrs_head, body_head = self._raw_request(srv, 'HEAD', url)
                self.assertEqual(st_head, 200)
                self.assertEqual(body_head, b'')
                self.assertEqual(hdrs_head.get('content-type'), expected_ctype)
                self.assertEqual(hdrs_head.get('content-security-policy'), SERVER['CSP'])
                self.assertEqual(hdrs_head.get('x-content-type-options'), 'nosniff')
                self.assertEqual(hdrs_head.get('cache-control'), 'no-cache')
                self.assertEqual(hdrs_head.get('etag'), hdrs_get.get('etag'))
                self.assertEqual(hdrs_head.get('content-length'), str(len(data)))

        # Missing assets -> clean 404 without leaking filesystem path
        for missing_url in ('/office/missing.js', '/assets/office/missing.png', '/office/', '/assets/office/'):
            st_m, _, raw_m = self._raw_request(srv, 'GET', missing_url)
            self.assertEqual(st_m, 404, missing_url)
            self.assertNotIn(str(self.static_dir).encode(), raw_m)
            st_mh, _, raw_mh = self._raw_request(srv, 'HEAD', missing_url)
            self.assertEqual(st_mh, 404, missing_url)
            self.assertEqual(raw_mh, b'')

        # Host mismatch rejected on GET and HEAD; POST never serves static
        self.assertEqual(self._raw_request(srv, 'GET', '/office/office-layout.js', host_override='evil.test')[0], 403)
        self.assertEqual(self._raw_request(srv, 'HEAD', '/office/office-layout.js', host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/office/office-layout.js', {}, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/office/office-layout.js', {}, csrf=True)[0], 404)

        # Missing base directory returns clean 404
        empty_static = Path(self.folder.name) / 'empty-static'
        empty_static.mkdir()
        srv.static_dir = empty_static
        self.assertEqual(self._raw_request(srv, 'GET', '/office/office-layout.js')[0], 404)
        self.assertEqual(self._raw_request(srv, 'HEAD', '/assets/office/sprite.png')[0], 404)

        # ASSET_SUFFIXES & compute_asset_ver fingerprint new office assets automatically
        for ext in ('.png', '.webp', '.ogg', '.mp3', '.wav'):
            self.assertIn(ext, events_mod.ASSET_SUFFIXES)
        v1 = events_mod.compute_asset_ver(self.static_dir)
        self.assertRegex(v1, r'^[0-9a-f]{12}$')
        (assets_dir / 'bgm.ogg').write_bytes(b'OggS\x00\x02updated')
        v2 = events_mod.compute_asset_ver(self.static_dir)
        self.assertNotEqual(v1, v2)
        (assets_dir / 'sprite.png').write_bytes(b'\x89PNG\r\n\x1a\nupdated')
        v3 = events_mod.compute_asset_ver(self.static_dir)
        self.assertNotEqual(v2, v3)

    def test_static_subdir_security_hardening_traversal_symlinks_and_extensions(self):
        office_dir = self.static_dir / 'office'
        assets_dir = self.static_dir / 'assets' / 'office'
        office_dir.mkdir(parents=True)
        assets_dir.mkdir(parents=True)

        outside_dir = Path(self.folder.name) / 'outside'
        outside_dir.mkdir()
        outside_secret = outside_dir / 'secret.js'
        outside_secret.write_bytes(b'TOP_SECRET_LEAK_MARKER')
        outside_png = outside_dir / 'secret.png'
        outside_png.write_bytes(b'OUTSIDE_PNG_MARKER')

        # Legitimate sibling file outside /office/
        (self.static_dir / 'app.js').write_bytes(b'ROOT_APP_JS')
        (office_dir / 'valid.js').write_bytes(b'export const OK = 1;\n')
        (office_dir / '.hidden.js').write_bytes(b'HIDDEN_FILE')
        (office_dir / '.secret').mkdir()
        (office_dir / '.secret' / 'a.js').write_bytes(b'HIDDEN_DIR_FILE')
        (office_dir / 'evil.py').write_bytes(b'print(1)\n')
        (office_dir / 'pic.png').write_bytes(b'\x89PNG')
        (assets_dir / 'evil.js').write_bytes(b'alert(1)\n')
        (assets_dir / 'page.html').write_bytes(b'<html></html>')
        (assets_dir / '.meta.json').write_bytes(b'{}')

        # Symlink file, symlink directory, and dangling symlink
        os.symlink(outside_secret, office_dir / 'sym-file.js')
        os.symlink(outside_dir, office_dir / 'sym-dir')
        os.symlink(outside_png, assets_dir / 'sym-pic.png')
        os.symlink(outside_dir / 'does-not-exist.png', assets_dir / 'dangling.png')

        srv = self._start_server()

        blocked_paths = [
            '/office/valid.js?v=1',
            '/office/valid.js#frag',
            '/assets/office/atlas.json?x=1',
            '/office/../app.js',
            '/office/sub/../../app.js',
            '/office/%2e%2e/app.js',
            '/office/%2e%2e%2fapp.js',
            '/office/..%2fapp.js',
            '/office/sub\\valid.js',
            '/office/sub%5cvalid.js',
            '/office/valid.js%00.css',
            '/office//valid.js',
            '/office/valid.js/',
            '/office/.hidden.js',
            '/office/.secret/a.js',
            '/assets/office/.meta.json',
            '/office/evil.py',
            '/office/pic.png',
            '/assets/office/evil.js',
            '/assets/office/page.html',
            '/office/sym-file.js',
            '/office/sym-dir/secret.js',
            '/assets/office/sym-pic.png',
            '/assets/office/dangling.png',
        ]
        for bad_path in blocked_paths:
            for method in ('GET', 'HEAD'):
                with self.subTest(method=method, path=bad_path):
                    st, hdrs, raw = self._raw_request(srv, method, bad_path)
                    self.assertIn(st, (400, 403, 404), f'{method} {bad_path} unexpectedly returned {st}')
                    self.assertEqual(hdrs.get('content-security-policy'), SERVER['CSP'])
                    self.assertEqual(hdrs.get('x-content-type-options'), 'nosniff')
                    self.assertNotIn(b'TOP_SECRET_LEAK_MARKER', raw)
                    self.assertNotIn(b'OUTSIDE_PNG_MARKER', raw)
                    self.assertNotIn(b'ROOT_APP_JS', raw)
                    self.assertNotIn(str(self.folder.name).encode(), raw)

        # Symlinked base subdir itself must also be rejected with 403
        sym_static = Path(self.folder.name) / 'sym-static'
        sym_static.mkdir()
        os.symlink(outside_dir, sym_static / 'office')
        srv.static_dir = sym_static
        st_base, _, raw_base = self._raw_request(srv, 'GET', '/office/secret.js')
        self.assertEqual(st_base, 403)
        self.assertNotIn(b'TOP_SECRET_LEAK_MARKER', raw_base)

    def test_office_prefs_defaults_corrupt_fallback_validation_idempotency_and_permissions(self):
        # Env var resolution check
        custom_env_path = Path(self.folder.name) / 'env-office.json'
        with patch.dict(os.environ, {'TT_OFFICE_PREFS_PATH': str(custom_env_path)}):
            self.assertEqual(office_mod.default_prefs_path(), custom_env_path)

        srv = self._start_server()

        # Missing file -> exact normalized defaults
        st, _, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st, 200)
        self.assertEqual(snap['ok'], True)
        self.assertEqual(snap['version'], 1)
        self.assertEqual(snap['camera'], dict(follow_boss=True, default_zoom=1.15, minimap_open=True))
        self.assertEqual(snap['display'], dict(active_projects_only=False, show_path_preview=True, hidden_empty_projects=[]))
        self.assertEqual(snap['audio'], dict(sfx_enabled=False, bgm_enabled=False, sfx_volume=0.6, bgm_volume=0.35))
        self.assertEqual(snap['boss_avatar']['skin'], '#f4c7a1')
        self.assertEqual(snap['boss_avatar']['hair_style'], 'part')
        self.assertEqual(snap['boss_avatar']['hair_color'], '#1e1b18')
        self.assertEqual(snap['boss_avatar']['top_style'], 'blazer')
        self.assertEqual(snap['boss_avatar']['top_color'], '#5b21b6')
        self.assertEqual(snap['boss_avatar']['pants_style'], 'slacks')
        self.assertEqual(snap['boss_avatar']['pants_color'], '#1e1b4b')
        self.assertEqual(snap['boss_avatar']['shoe_style'], 'dress')
        self.assertEqual(snap['boss_avatar']['shoe_color'], '#451a03')
        self.assertEqual(snap['boss_avatar']['accessory'], 'tie')

        # Corrupt JSON & partial invalid disk data -> graceful default fallback
        self.prefs_path.write_text('{corrupt-json', encoding='utf-8')
        st_c, _, snap_c = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_c, 200)
        self.assertEqual(snap_c, snap)

        self.prefs_path.write_text(json.dumps({
            'camera': {'default_zoom': 99.0, 'follow_boss': False},
            'boss_avatar': {'hair_style': 'invalid_style', 'skin': '#AABBCC'},
        }), encoding='utf-8')
        st_p, _, snap_p = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_p, 200)
        self.assertFalse(snap_p['camera']['follow_boss'])
        self.assertEqual(snap_p['camera']['default_zoom'], 1.15)
        self.assertEqual(snap_p['boss_avatar']['hair_style'], 'part')
        self.assertEqual(snap_p['boss_avatar']['skin'], '#aabbcc')
        self.prefs_path.unlink()

        # Security gates: CSRF, Host, Origin, query string
        req_id = str(uuid.uuid4())
        body = dict(
            camera=dict(follow_boss=False, default_zoom=1.5),
            boss_avatar=dict(
                hair_style='side_swept',
                top_style='lab_coat',
                top_color='#10B981',
                pants_style='chinos',
                shoe_style='sneakers',
                accessory='round_glasses',
            ),
            request_id=req_id,
        )
        self.assertEqual(self._call(srv, 'POST', '/api/office/prefs', body, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/office/prefs', body, csrf=True, csrf_override='bad')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/office/prefs', body, csrf=True, host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/office/prefs', body, csrf=True, origin_override='http://evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'GET', '/api/office/prefs?x=1')[0], 404)
        self.assertEqual(self._call(srv, 'POST', '/api/office/prefs?x=1', body, csrf=True)[0], 404)

        # Partial update persists atomically with 0600 and preserves untouched fields
        st_u, _, updated = self._call(srv, 'POST', '/api/office/prefs', body, csrf=True)
        self.assertEqual(st_u, 200)
        self.assertEqual(updated['camera'], dict(follow_boss=False, default_zoom=1.5, minimap_open=True))
        self.assertEqual(updated['display'], dict(active_projects_only=False, show_path_preview=True, hidden_empty_projects=[]))
        self.assertEqual(updated['boss_avatar']['hair_style'], 'side_swept')
        self.assertEqual(updated['boss_avatar']['top_style'], 'lab_coat')
        self.assertEqual(updated['boss_avatar']['top_color'], '#10b981')
        self.assertEqual(updated['boss_avatar']['pants_style'], 'chinos')
        self.assertEqual(updated['boss_avatar']['shoe_style'], 'sneakers')
        self.assertEqual(updated['boss_avatar']['accessory'], 'round_glasses')
        self.assertEqual(updated['boss_avatar']['skin'], '#f4c7a1')
        self.assertTrue(self.prefs_path.is_file())
        self.assertEqual(stat.S_IMODE(self.prefs_path.stat().st_mode), 0o600)

        # Idempotent replay with same request_id
        st_rep, _, rep = self._call(srv, 'POST', '/api/office/prefs', body, csrf=True)
        self.assertEqual(st_rep, 200)
        self.assertTrue(rep.get('replayed'))
        self.assertEqual(rep['camera']['default_zoom'], 1.5)

        # Reusing same request_id with altered payload -> 409 request_reused
        altered = dict(body, camera=dict(follow_boss=True, default_zoom=1.0))
        st_col, _, col = self._call(srv, 'POST', '/api/office/prefs', altered, csrf=True)
        self.assertEqual(st_col, 409)
        self.assertEqual(col['code'], 'request_reused')

        # Boundary values & all Wave 1B style enums pass
        for hs in sorted(office_mod.HAIR_STYLES):
            st_e, _, _ = self._call(srv, 'POST', '/api/office/prefs', dict(boss_avatar=dict(hair_style=hs)), csrf=True)
            self.assertEqual(st_e, 200, hs)
        for ts in sorted(office_mod.TOP_STYLES):
            st_e, _, _ = self._call(srv, 'POST', '/api/office/prefs', dict(boss_avatar=dict(top_style=ts)), csrf=True)
            self.assertEqual(st_e, 200, ts)
        for acc in sorted(office_mod.ACCESSORIES):
            st_e, _, _ = self._call(srv, 'POST', '/api/office/prefs', dict(boss_avatar=dict(accessory=acc)), csrf=True)
            self.assertEqual(st_e, 200, acc)
        st_b, _, bound = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(
                camera=dict(default_zoom=0.45),
                audio=dict(sfx_enabled=True, bgm_enabled=True, sfx_volume=0.0, bgm_volume=1.0),
                display=dict(active_projects_only=True, show_path_preview=False),
            ),
            csrf=True,
        )
        self.assertEqual(st_b, 200)
        self.assertEqual(bound['camera']['default_zoom'], 0.45)
        self.assertEqual(bound['audio'], dict(sfx_enabled=True, bgm_enabled=True, sfx_volume=0.0, bgm_volume=1.0))
        self.assertEqual(bound['display'], dict(active_projects_only=True, show_path_preview=False, hidden_empty_projects=[]))

        # Validation failures -> 400
        bad_cases = [
            dict(unknown_top=1),
            dict(camera=None),
            dict(camera=dict(unknown_cam=True)),
            dict(camera=dict(follow_boss='yes')),
            dict(camera=dict(follow_boss=1)),
            dict(camera=dict(default_zoom=0.44)),
            dict(camera=dict(default_zoom=2.01)),
            dict(camera=dict(default_zoom=True)),
            dict(display=dict(active_projects_only='false')),
            dict(audio=dict(sfx_volume=-0.01)),
            dict(audio=dict(bgm_volume=1.01)),
            dict(audio=dict(sfx_volume=False)),
            dict(boss_avatar=dict(skin='#fff')),
            dict(boss_avatar=dict(skin='f4c7a1')),
            dict(boss_avatar=dict(hair_color='#zzzzzz')),
            dict(boss_avatar=dict(hair_style='mohawk')),
            dict(boss_avatar=dict(top_style='armor')),
            dict(boss_avatar=dict(pants_style='kilt')),
            dict(boss_avatar=dict(shoe_style='boots')),
            dict(boss_avatar=dict(accessory='sword')),
            dict(request_id='not-a-uuid', camera=dict(follow_boss=True)),
        ]
        for bad in bad_cases:
            st_bad, _, _ = self._call(srv, 'POST', '/api/office/prefs', bad, csrf=True)
            self.assertEqual(st_bad, 400, f'expected 400 for {bad!r}')

        # Sensitive data rejection -> 422 sensitive
        fake_sk = 'sk-' + 'q' * 18
        st_sec, _, sec_err = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(boss_avatar=dict(hair_style=fake_sk)),
            csrf=True,
        )
        self.assertEqual(st_sec, 422)
        self.assertEqual(sec_err['code'], 'sensitive')

    def test_office_prefs_sse_watcher_external_edit_and_post_poke(self):
        srv = self._start_server(tick=0.05)
        host = f'127.0.0.1:{srv.server_port}'
        sse_conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=5)
        self.addCleanup(sse_conn.close)
        sse_conn.request('GET', '/api/events', headers={'Host': host})
        resp = sse_conn.getresponse()
        self.assertEqual(resp.status, 200)

        while True:
            line = resp.readline().decode('utf-8')
            if line in ('\n', '\r\n'):
                break

        def read_changed():
            ev_name = None
            data_line = None
            while True:
                line = resp.readline().decode('utf-8')
                if line.startswith('event:'):
                    ev_name = line.split(':', 1)[1].strip()
                elif line.startswith('data:'):
                    data_line = line.split(':', 1)[1].strip()
                elif line in ('\n', '\r\n') and ev_name == 'changed':
                    return time.monotonic(), json.loads(data_line)

        # 1) Direct external edit to office.json triggers SSE within < 0.5s
        t0 = time.monotonic()
        office_mod.update_prefs(self.prefs_path, dict(camera=dict(default_zoom=1.35)))
        t1, payload1 = read_changed()
        self.assertLess(t1 - t0, 0.5, f'external office.json SSE took {t1 - t0:.3f}s')
        self.assertIn('|office:', payload1['rev'])

        # 2) HTTP POST /api/office/prefs pokes SSE immediately
        t2 = time.monotonic()
        st, _, _ = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(audio=dict(bgm_enabled=True, bgm_volume=0.4), request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st, 200)
        t3, payload2 = read_changed()
        self.assertLess(t3 - t2, 0.35, f'POST /api/office/prefs SSE poke took {t3 - t2:.3f}s')
        self.assertNotEqual(payload2['rev'], payload1['rev'])

    def test_office_handoffs_structured_studio_events_no_double_emit_and_studio_compat(self):
        srv = self._start_server()

        # 1) Studio quick dispatch (spec + dev)
        req_disp = str(uuid.uuid4())
        st_d, _, created = self._call(
            srv, 'POST', '/api/studio/dispatch',
            dict(request_id=req_disp, project='gamma', title='設計新模組', priority=1, stage='spec', wake=False),
            csrf=True,
        )
        self.assertEqual(st_d, 201)

        # 2) Studio task-state transitions: running -> review (advance), review -> ready (rework),
        #    custom stage draft -> produce (advance), review -> closed (ship + auto-close parent)
        req_rev = str(uuid.uuid4())
        self.assertEqual(
            self._call(
                srv, 'POST', '/api/studio/task-state',
                dict(task_id='alpha-1', state='review', request_id=req_rev),
                csrf=True,
            )[0],
            200,
        )
        # Existing set-state evidence_ref must stay untouched for backward compatibility!
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        raw_ev = db.execute("SELECT evidence_ref FROM event WHERE event_key=? AND kind='set-state'", (req_rev,)).fetchone()
        self.assertEqual(raw_ev['evidence_ref'], 'running->review')
        db.close()

        self.assertEqual(
            self._call(
                srv, 'POST', '/api/studio/task-state',
                dict(task_id='beta-1', state='ready', note='補齊單元測試', request_id=str(uuid.uuid4())),
                csrf=True,
            )[0],
            200,
        )
        self.assertEqual(
            self._call(
                srv, 'POST', '/api/studio/task-state',
                dict(task_id='beta-1', state='running', stage='produce', request_id=str(uuid.uuid4())),
                csrf=True,
            )[0],
            200,
        )
        # Close alpha-1 -> ships alpha-1 AND auto-closes its parent alpha-epic
        self.assertEqual(
            self._call(
                srv, 'POST', '/api/studio/task-state',
                dict(task_id='alpha-1', state='closed', request_id=str(uuid.uuid4())),
                csrf=True,
            )[0],
            200,
        )

        # Studio ticker GET /api/studio/events must exclude companion office_handoff rows
        st_se, _, se_body = self._call(srv, 'GET', '/api/studio/events')
        self.assertEqual(st_se, 200)
        self.assertTrue(all(ev['kind'] != 'office_handoff' for ev in se_body['events']))

        # GET /api/office/handoffs returns 1 structured handoff per transition (zero double-emission!)
        st_h, _, feed = self._call(srv, 'GET', '/api/office/handoffs')
        self.assertEqual(st_h, 200)
        self.assertTrue(feed['ok'])
        self.assertGreater(feed['latest_id'], 0)
        handoffs = feed['handoffs']
        self.assertEqual(len(handoffs), 6)

        required_keys = {
            'id', 'task_id', 'project', 'title', 'priority',
            'from_stage', 'to_stage', 'from_state', 'to_state',
            'direction', 'parent_id', 'happened_at', 'summary',
        }
        for item in handoffs:
            self.assertEqual(set(item.keys()), required_keys)

        # Chronological ascending order by rowid
        ids = [h['id'] for h in handoffs]
        self.assertEqual(ids, sorted(ids))

        # 1) dispatch gamma spec
        self.assertEqual(handoffs[0]['task_id'], created['id'])
        self.assertEqual((handoffs[0]['from_stage'], handoffs[0]['to_stage'], handoffs[0]['direction']), ('boss', 'spec', 'dispatch'))
        self.assertEqual((handoffs[0]['from_state'], handoffs[0]['to_state']), ('', 'ready'))
        self.assertEqual(handoffs[0]['priority'], 1)

        # 2) alpha-1 running->review (advance) with parent_id
        self.assertEqual(handoffs[1]['task_id'], 'alpha-1')
        self.assertEqual((handoffs[1]['from_stage'], handoffs[1]['to_stage'], handoffs[1]['direction']), ('dev', 'review', 'advance'))
        self.assertEqual((handoffs[1]['from_state'], handoffs[1]['to_state']), ('running', 'review'))
        self.assertEqual(handoffs[1]['parent_id'], 'alpha-epic')

        # 3) beta-1 review->ready (rework)
        self.assertEqual(handoffs[2]['task_id'], 'beta-1')
        self.assertEqual((handoffs[2]['from_stage'], handoffs[2]['to_stage'], handoffs[2]['direction']), ('review', 'dev', 'rework'))
        self.assertIn('補齊單元測試', handoffs[2]['summary'])

        # 4) beta-1 dev->produce custom stage (advance)
        self.assertEqual(handoffs[3]['task_id'], 'beta-1')
        self.assertEqual((handoffs[3]['from_stage'], handoffs[3]['to_stage'], handoffs[3]['direction']), ('dev', 'produce', 'advance'))

        # 5) alpha-1 review->closed (ship)
        self.assertEqual(handoffs[4]['task_id'], 'alpha-1')
        self.assertEqual((handoffs[4]['from_stage'], handoffs[4]['to_stage'], handoffs[4]['direction']), ('review', 'done', 'ship'))
        self.assertEqual(handoffs[4]['to_state'], 'closed')

        # 6) alpha-epic auto-closed parent (ship)
        self.assertEqual(handoffs[5]['task_id'], 'alpha-epic')
        self.assertEqual((handoffs[5]['from_stage'], handoffs[5]['to_stage'], handoffs[5]['direction']), ('spec', 'done', 'ship'))
        self.assertEqual(handoffs[5]['to_state'], 'closed')

    def test_office_handoffs_cli_inference_cursor_limit_validation_and_scrubbing(self):
        fake_sk = 'sk-' + 'k' * 18
        fake_bearer = 'Bearer ' + 'AbCdEf1234567890'
        fake_path = '/' + 'Users/' + 'alice/private/secret.txt'

        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'cli-1', 'gamma', 'ready', self.now,
            title=f'CLI 任務 {fake_sk} {fake_path}', priority=0, segment='dev',
            handoff_ref='complexity=C1|parent=epic-main',
        )
        events_seed = [
            ('tt-sync', 'k-1', 'cli-1', 'task_created', self.now + 1, f'created path={fake_path}'),
            ('tt-sync', 'k-2', 'cli-1', 'progress', self.now + 2, 'ready->running | tt sync -> running'),
            ('tt-sync', 'k-3', 'cli-1', 'state_change', self.now + 3, f'running->review {fake_bearer}'),
            ('tt-sync', 'k-4', 'cli-1', 'state_change', self.now + 4, 'review->ready rework requested'),
            ('merge', 'k-5', 'cli-1', 'MERGED', self.now + 5, 'merged abc1234'),
            ('ui', 'k-6', None, 'ui_project_create', self.now + 6, 'gamma'),
            ('ui', 'k-7', 'cli-1', 'nudge', self.now + 7, 'nudge reminder'),
        ]
        for src, ekey, tid, kind, ts, ref in events_seed:
            db.execute(
                'INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref) '
                'VALUES (?, ?, ?, NULL, ?, ?, ?, ?)',
                (src, ekey, tid, kind, ts, ts, ref),
            )
        db.commit()
        db.close()

        srv = self._start_server()

        # Security & query param validation
        self.assertEqual(self._call(srv, 'GET', '/api/office/handoffs', host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/office/handoffs', {}, csrf=True)[0], 404)
        for bad_q in (
            '/api/office/handoffs?',
            '/api/office/handoffs?since=-1',
            '/api/office/handoffs?since=abc',
            '/api/office/handoffs?limit=0',
            '/api/office/handoffs?limit=101',
            '/api/office/handoffs?unknown=1',
            '/api/office/handoffs?since=1&since=2',
            '/api/office/handoffs#frag',
        ):
            self.assertEqual(self._call(srv, 'GET', bad_q)[0], 400, f'expected 400 for {bad_q}')

        # Full feed: 5 CLI/merge handoffs (non-task ui_project_create and noise nudge excluded)
        st, _, full = self._call(srv, 'GET', '/api/office/handoffs')
        self.assertEqual(st, 200)
        self.assertTrue(full['ok'])
        self.assertEqual(full['latest_id'], 7)  # max rowid across all event rows
        hs = full['handoffs']
        self.assertEqual(len(hs), 5)

        self.assertEqual([(h['direction'], h['from_stage'], h['to_stage'], h['to_state']) for h in hs], [
            ('dispatch', 'boss', 'dev', 'ready'),
            ('advance', 'dev', 'dev', 'running'),
            ('advance', 'dev', 'review', 'review'),
            ('rework', 'review', 'dev', 'ready'),
            ('ship', 'review', 'done', 'closed'),
        ])
        self.assertEqual(hs[0]['priority'], 0)
        self.assertEqual(hs[0]['parent_id'], 'epic-main')

        # Secret & user path scrubbing guarantees
        dumped = json.dumps(full, ensure_ascii=False)
        self.assertNotIn(fake_sk, dumped)
        self.assertNotIn('AbCdEf1234567890', dumped)
        self.assertNotIn('/' + 'Users/alice', dumped)
        self.assertIn('[redacted]', hs[0]['title'])
        self.assertIn('[redacted]', hs[2]['summary'])

        # Limit when since=0 returns the newest N handoffs in ascending order
        st_lim, _, tail = self._call(srv, 'GET', '/api/office/handoffs?limit=2')
        self.assertEqual(st_lim, 200)
        self.assertEqual([h['id'] for h in tail['handoffs']], [hs[3]['id'], hs[4]['id']])

        # Incremental cursor since=<id> with limit
        st_inc, _, inc = self._call(srv, 'GET', f"/api/office/handoffs?since={hs[1]['id']}&limit=2")
        self.assertEqual(st_inc, 200)
        self.assertEqual([h['id'] for h in inc['handoffs']], [hs[2]['id'], hs[3]['id']])
        self.assertEqual(inc['latest_id'], 7)

        # Cursor at latest_id -> empty list
        st_end, _, end = self._call(srv, 'GET', f"/api/office/handoffs?since={full['latest_id']}")
        self.assertEqual(st_end, 200)
        self.assertEqual(end['handoffs'], [])
        self.assertEqual(end['latest_id'], 7)

    def test_office_handoffs_report_the_server_clock_next_to_each_rows_happened_at(self):
        """A client tells a live row from an old one by `now - happened_at`, both on the server's clock."""
        db = sqlite3.connect(self.db_path)
        for key, ts in (('old-1', self.now - 3600), ('new-1', self.now - 2)):
            db.execute(
                'INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref) '
                "VALUES ('tt-sync', ?, 'alpha-1', NULL, 'state_change', ?, ?, 'running->review')",
                (key, ts, ts),
            )
        db.commit()
        db.close()

        srv = self._start_server()
        before = int(time.time())
        st, _, feed = self._call(srv, 'GET', '/api/office/handoffs')
        after = int(time.time())
        self.assertEqual(st, 200)
        self.assertIs(type(feed['now']), int)
        self.assertTrue(before <= feed['now'] <= after)
        ages = [feed['now'] - h['happened_at'] for h in feed['handoffs']]
        self.assertEqual(len(ages), 2)
        self.assertTrue(3600 <= ages[0] <= 3605, ages)
        self.assertTrue(2 <= ages[1] <= 7, ages)

        # The cursor form carries it too, and the fields that were already there are unchanged
        st_inc, _, inc = self._call(srv, 'GET', f"/api/office/handoffs?since={feed['latest_id']}")
        self.assertEqual(st_inc, 200)
        self.assertEqual(set(inc), {'ok', 'latest_id', 'now', 'handoffs'})
        self.assertEqual(inc['handoffs'], [])
        self.assertEqual(office_mod.list_handoffs(self.db_path, now=1234)['now'], 1234)

    def test_company_sign_prefs_validation_backcompat_and_hd_assets_serving(self):
        srv = self._start_server()

        # 1) Missing office.json returns default company_sign
        st, _, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st, 200)
        self.assertEqual(snap['company_sign'], {
            'name': 'DEV STUDIO HQ',
            'subtitle': 'SOFTWARE FACTORY',
            'color': '#38bdf8',
            'style': 'neon',
        })

        # 2) Backwards-compatible loading when existing office.json lacks company_sign
        self.prefs_path.write_text(json.dumps({
            'version': 1,
            'camera': {'follow_boss': False, 'default_zoom': 1.25, 'minimap_open': True},
            'display': {'active_projects_only': True, 'show_path_preview': False},
            'audio': {'sfx_enabled': False, 'bgm_enabled': False, 'sfx_volume': 0.5, 'bgm_volume': 0.3},
            'boss_avatar': {'skin': '#f4c7a1', 'hair_style': 'bun'},
        }), encoding='utf-8')
        st_bc, _, snap_bc = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_bc, 200)
        self.assertEqual(snap_bc['company_sign'], office_mod.DEFAULT_COMPANY_SIGN)
        self.assertFalse(snap_bc['camera']['follow_boss'])
        self.assertEqual(snap_bc['boss_avatar']['hair_style'], 'bun')

        # Partial invalid company_sign on disk falls back per-field safely
        self.prefs_path.write_text(json.dumps({
            'company_sign': {
                'name': '  CYBER LAB  ',
                'subtitle': 'bad\nline',
                'color': '#FFAA22',
                'style': 'invalid_style',
            },
        }), encoding='utf-8')
        st_disk, _, snap_disk = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_disk, 200)
        self.assertEqual(snap_disk['company_sign'], {
            'name': 'CYBER LAB',
            'subtitle': 'SOFTWARE FACTORY',
            'color': '#ffaa22',
            'style': 'neon',
        })

        # 3) Partial updates persist cleanly, trim spaces, normalize hex, and accept CJK & empty subtitle
        st_u1, _, u1 = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(company_sign=dict(name='  星際工坊 HQ  ', color='#A855F7', style='holo')),
            csrf=True,
        )
        self.assertEqual(st_u1, 200)
        self.assertEqual(u1['company_sign'], {
            'name': '星際工坊 HQ',
            'subtitle': 'SOFTWARE FACTORY',
            'color': '#a855f7',
            'style': 'holo',
        })

        st_u2, _, u2 = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(company_sign=dict(subtitle='', style='metallic')),
            csrf=True,
        )
        self.assertEqual(st_u2, 200)
        self.assertEqual(u2['company_sign'], {
            'name': '星際工坊 HQ',
            'subtitle': '',
            'color': '#a855f7',
            'style': 'metallic',
        })

        # Boundary lengths (name=28, subtitle=36) and space-separated slash pass
        st_u3, _, u3 = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(company_sign=dict(name='R&D / ' + 'A' * 22, subtitle='S' * 36, style='neon')),
            csrf=True,
        )
        self.assertEqual(st_u3, 200)
        self.assertEqual(len(u3['company_sign']['name']), 28)
        self.assertEqual(len(u3['company_sign']['subtitle']), 36)

        # 4) Validation failures -> 400
        bad_signs = [
            dict(company_sign=None),
            dict(company_sign=dict(unknown='x')),
            dict(company_sign=dict(name='')),
            dict(company_sign=dict(name='   ')),
            dict(company_sign=dict(name='N' * 29)),
            dict(company_sign=dict(name=123)),
            dict(company_sign=dict(name='DEV\nHQ')),
            dict(company_sign=dict(name='DEV\tHQ')),
            dict(company_sign=dict(name='DEV\x00HQ')),
            dict(company_sign=dict(name='DEV\u200bHQ')),
            dict(company_sign=dict(name='DEV\u2028HQ')),
            dict(company_sign=dict(name='DEV\u2029HQ')),
            dict(company_sign=dict(name='/etc/passwd')),
            dict(company_sign=dict(name='../secret')),
            dict(company_sign=dict(name='C:\\temp')),
            dict(company_sign=dict(subtitle='S' * 37)),
            dict(company_sign=dict(subtitle='LINE1\r\nLINE2')),
            dict(company_sign=dict(subtitle='BAD\u200eSUB')),
            dict(company_sign=dict(subtitle='/var/log')),
            dict(company_sign=dict(color='#fff')),
            dict(company_sign=dict(color='38bdf8')),
            dict(company_sign=dict(color='#gggggg')),
            dict(company_sign=dict(style='retro')),
            dict(company_sign=dict(style='')),
        ]
        for bad in bad_signs:
            st_bad, _, _ = self._call(srv, 'POST', '/api/office/prefs', bad, csrf=True)
            self.assertEqual(st_bad, 400, f'expected 400 for {bad!r}')

        # 5) Sensitive payloads rejected with 422 sensitive
        fake_sk = 'sk-' + 's' * 18
        fake_mail = 'ceo' + '@' + 'example.org'
        for sens in (
            dict(company_sign=dict(name=fake_sk)),
            dict(company_sign=dict(subtitle=fake_mail)),
        ):
            st_s, _, err_s = self._call(srv, 'POST', '/api/office/prefs', sens, csrf=True)
            self.assertEqual(st_s, 422, f'expected 422 for {sens!r}')
            self.assertEqual(err_s['code'], 'sensitive')

        # 6) Real bundled desk / tabletop / nameplate / inbox / wall-screen prop PNGs serve 200 OK with image/png & CSP 'self'
        srv_real = self._start_server(static_dir=SERVER['STATIC'])
        expected_props = [
            'pod_desk_south_day', 'pod_desk_south_night', 'pod_desk_south_fg_day', 'pod_desk_south_fg_night',
            'pod_desk_north_day', 'pod_desk_north_night', 'pod_desk_north_fg_day', 'pod_desk_north_fg_night',
            'prop_mug', 'prop_succulent', 'prop_lamp_day', 'prop_lamp_night', 'prop_notebook',
            'plaque_compact_day', 'plaque_compact_night', 'plaque_wide_day', 'plaque_wide_night',
            'boss_inbox_empty_day', 'boss_inbox_empty_night', 'boss_inbox_docs_day', 'boss_inbox_docs_night',
            'boss_inbox_alert_day', 'boss_inbox_alert_night',
            'war_command_screen', 'holo_conference_table',
        ]
        self.assertEqual(len(expected_props), 25)
        for name in expected_props:
            url = f'/assets/office/props/{name}.png'
            st_a, hdrs_a, raw_a = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_a, 200, url)
            self.assertEqual(hdrs_a.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs_a.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw_a.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')

        # 7) Real bundled open-plan diorama PNGs (22 files: 1 master + 10 v2 occlusion masks x night/day)
        diorama_masks = [
            'v2_top_glass', 'v2_sre_glass', 'v2_boss_desk', 'v2_war_table', 'v2_review_table',
            'v2_tv_monolith', 'v2_sofa_backrest', 'v2_nap_blanket', 'v2_coffee_bar', 'v2_sre_console',
        ]
        diorama_urls = []
        for suffix in ('night', 'day'):
            diorama_urls.append(f'/assets/office/diorama/hq_openplan_{suffix}.png')
            for mask in diorama_masks:
                diorama_urls.append(f'/assets/office/diorama/masks/{mask}_{suffix}.png')
        self.assertEqual(len(diorama_urls), 22)
        for url in diorama_urls:
            st_d, hdrs_d, raw_d = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_d, 200, url)
            self.assertEqual(hdrs_d.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs_d.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw_d.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')

        # 7b) Retired art no loader references (pre-open-plan bands / bays / variants / masks, tiles, old desk pods
        #     and furniture props, bone-rig parts) is gone from the bundle: a plain 404, never a 500
        retired_urls = [
            '/assets/office/tiles/brick_wall.png',
            '/assets/office/props/boss_desk.png',
            '/assets/office/props/dev_desk.png',
            '/assets/office/props/pod_walnut_north.png',
            '/assets/office/props/pod_dual_south_fg.png',
            '/assets/office/props/pod_window_left.png',
            '/assets/office/props/monitor_ultrawide.png',
            '/assets/office/diorama/hq_hub_night.png',
            '/assets/office/diorama/hq_row_repeat_day.png',
            '/assets/office/diorama/hq_bottom_cap_1row_night.png',
            '/assets/office/diorama/bays/left_active_night.png',
            '/assets/office/diorama/variants/corner_exec_south_night.png',
            '/assets/office/diorama/masks/sre_console_night.png',
            '/assets/office/diorama/masks/2f_boss_desk_day.png',
            '/assets/office/rig/base/head_front.png',
            '/assets/office/rig/hair/bob_front.png',
            '/assets/office/rig/special/cloud/arm.png',
        ]
        for url in retired_urls:
            st_r, _, _ = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_r, 404, url)

        # 8) Real bundled v7 cute chibi sprite PNGs (50 files: 25 poses incl. work_down x base + _z zone maps)
        sprite_poses = [
            'down_idle', 'down_walk_a', 'up_idle', 'up_walk_a',
            'right_idle', 'right_walk_a', 'right_walk_b', 'work_right', 'work_up', 'work_down',
            'coffee_left', 'tv_sofa', 'nap_sleep', 'smoke_stand', 'boss_front',
            'courier_right', 'courier_down', 'courier_up', 'courier_dropoff',
            'var_wavy', 'var_ponytail', 'var_curly_hp', 'var_bun_gl',
            'var_hoodie_beanie', 'var_labcoat',
        ]
        sprite_urls = []
        for pose in sprite_poses:
            sprite_urls.append(f'/assets/office/sprites/{pose}.png')
            sprite_urls.append(f'/assets/office/sprites/{pose}_z.png')
        self.assertEqual(len(sprite_urls), 50)
        for url in sprite_urls:
            st_sp, hdrs_sp, raw_sp = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_sp, 200, url)
            self.assertEqual(hdrs_sp.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs_sp.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw_sp.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')

    def test_lounge_tv_youtube_parsing_validation_persistence_and_csp(self):
        srv = self._start_server()

        # 1) CSP header narrowly allows only YouTube embed frames while keeping all strict directives intact
        st_idx, hdrs_idx, _ = self._raw_request(srv, 'GET', '/')
        self.assertEqual(st_idx, 200)
        csp = hdrs_idx.get('content-security-policy', '')
        self.assertEqual(
            csp,
            "default-src 'self'; frame-src https://www.youtube-nocookie.com https://www.youtube.com; "
            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        )

        # 2) Missing office.json returns disabled default lounge_tv
        st, hdrs, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get('Content-Security-Policy'), SERVER['CSP'])
        self.assertEqual(snap['lounge_tv'], {
            'url': '',
            'video_id': '',
            'playlist_id': '',
            'enabled': False,
            'muted': True,
        })
        self.assertEqual(office_mod.DEFAULT_PREFS['lounge_tv'], office_mod.DEFAULT_LOUNGE_TV)

        # 3) Backward-compatible loading when older office.json lacks lounge_tv
        self.prefs_path.write_text(json.dumps({
            'version': 1,
            'camera': {'follow_boss': False, 'default_zoom': 1.2, 'minimap_open': True},
            'company_sign': {'name': 'LEGACY HQ', 'subtitle': 'OPS', 'color': '#38bdf8', 'style': 'neon'},
        }), encoding='utf-8')
        st_bc, _, snap_bc = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_bc, 200)
        self.assertEqual(snap_bc['lounge_tv'], office_mod.DEFAULT_LOUNGE_TV)
        self.assertEqual(snap_bc['company_sign']['name'], 'LEGACY HQ')

        # Malicious/corrupt lounge_tv on disk falls back safely to disabled empty target
        self.prefs_path.write_text(json.dumps({
            'lounge_tv': {
                'url': 'javascript:alert(1)',
                'video_id': 'bad',
                'enabled': True,
                'muted': False,
            },
        }), encoding='utf-8')
        st_cor, _, snap_cor = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_cor, 200)
        self.assertEqual(snap_cor['lounge_tv'], {
            'url': '',
            'video_id': '',
            'playlist_id': '',
            'enabled': False,
            'muted': False,
        })

        # 4) All valid YouTube URL formats + bare 11-char ID + 34-char playlist ID parse & persist cleanly
        vid = 'jfKfPfyJRdk'
        pl = 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI'
        valid_cases = [
            (f'https://www.youtube.com/watch?v={vid}', vid, ''),
            (f'https://youtube.com/watch?v={vid}&t=42s', vid, ''),
            (f'https://m.youtube.com/watch?v={vid}', vid, ''),
            (f'https://music.youtube.com/watch?v={vid}', vid, ''),
            (f'https://youtu.be/{vid}', vid, ''),
            (f'https://www.youtube.com/live/{vid}?feature=share', vid, ''),
            (f'https://www.youtube.com/shorts/{vid}', vid, ''),
            (f'https://www.youtube-nocookie.com/embed/{vid}', vid, ''),
            (vid, vid, ''),
            (f'https://www.youtube.com/watch?v={vid}&list={pl}', vid, pl),
            (f'https://youtu.be/{vid}?list={pl}', vid, pl),
        ]
        for raw_url, exp_vid, exp_pl in valid_cases:
            with self.subTest(raw_url=raw_url):
                self.assertEqual(office_mod.parse_youtube_target(raw_url), (exp_vid, exp_pl))
                st_ok, _, res_ok = self._call(
                    srv, 'POST', '/api/office/prefs',
                    dict(lounge_tv=dict(url=raw_url, enabled=True, muted=True)),
                    csrf=True,
                )
                self.assertEqual(st_ok, 200, f'expected 200 for {raw_url!r}, got {res_ok!r}')
                self.assertEqual(res_ok['lounge_tv']['video_id'], exp_vid)
                self.assertEqual(res_ok['lounge_tv']['playlist_id'], exp_pl)
                self.assertTrue(res_ok['lounge_tv']['enabled'])
                self.assertTrue(res_ok['lounge_tv']['muted'])

        # Persistence to office.json with 0600 mode & partial toggle preservation
        disk_obj = json.loads(self.prefs_path.read_text(encoding='utf-8'))
        self.assertEqual(disk_obj['lounge_tv']['video_id'], vid)
        self.assertEqual(disk_obj['lounge_tv']['playlist_id'], pl)
        self.assertEqual(stat.S_IMODE(self.prefs_path.stat().st_mode), 0o600)

        st_mute, _, res_mute = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(lounge_tv=dict(muted=False)),
            csrf=True,
        )
        self.assertEqual(st_mute, 200)
        self.assertEqual(res_mute['lounge_tv']['video_id'], vid)
        self.assertEqual(res_mute['lounge_tv']['playlist_id'], pl)
        self.assertTrue(res_mute['lounge_tv']['enabled'])
        self.assertFalse(res_mute['lounge_tv']['muted'])

        # Clearing url disables playback cleanly
        st_clr, _, res_clr = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(lounge_tv=dict(url='')),
            csrf=True,
        )
        self.assertEqual(st_clr, 200)
        self.assertEqual(res_clr['lounge_tv']['url'], '')
        self.assertEqual(res_clr['lounge_tv']['video_id'], '')
        self.assertEqual(res_clr['lounge_tv']['playlist_id'], '')
        self.assertFalse(res_clr['lounge_tv']['enabled'])

        # 5) Strict rejection of non-YouTube hosts, XSS schemes, non-HTTPS, malformed IDs -> 400 invalid_lounge_tv
        bad_urls = [
            'https://evil.example/v=123',
            'https://evil.example/watch?v=jfKfPfyJRdk',
            'https://youtube.com.evil.example/watch?v=jfKfPfyJRdk',
            'javascript:alert(1)',
            'data:text/html,<script>alert(1)</script>',
            f'http://www.youtube.com/watch?v={vid}',
            f'https://www.youtube.com:8443/watch?v={vid}',
            'https://www.youtube.com/watch?v=short',
            'https://www.youtube.com/watch?v=toolongvideoid1234',
            'https://www.youtube.com/watch?v=bad!chars!!',
            'https://www.youtube.com/channel/UC123456789012',
            f'https://youtu.be/{vid}/extra',
            f'https://www.youtube.com/watch?v={vid}&list=short',
            f'https://www.youtube.com/watch?v={vid}&list=bad$playlist123',
            'not-a-valid-id',
            f'https://www.youtube.com/watch?v={vid}\n',
        ]
        for bad_url in bad_urls:
            with self.subTest(bad_url=bad_url):
                st_b, _, body_b = self._call(
                    srv, 'POST', '/api/office/prefs',
                    dict(lounge_tv=dict(url=bad_url, enabled=True)),
                    csrf=True,
                )
                self.assertEqual(st_b, 400, f'expected 400 for {bad_url!r}, got {st_b} {body_b!r}')
                self.assertEqual(body_b['code'], 'invalid_lounge_tv')

        # Parser rejects userinfo URLs directly too
        with self.assertRaises(office_mod.store_module.Error) as ctx_ui:
            office_mod.parse_youtube_target('https://user:pass' + '@' + f'www.youtube.com/watch?v={vid}')
        self.assertEqual(ctx_ui.exception.status, 400)
        self.assertEqual(ctx_ui.exception.payload['code'], 'invalid_lounge_tv')

        # Schema rejections -> 400 invalid_lounge_tv
        bad_payloads = [
            dict(lounge_tv=None),
            dict(lounge_tv=dict(unknown=True)),
            dict(lounge_tv=dict(enabled='yes')),
            dict(lounge_tv=dict(muted=1)),
            dict(lounge_tv=dict(video_id='bad')),
            dict(lounge_tv=dict(playlist_id='bad!')),
            dict(lounge_tv=dict(url=f'https://youtu.be/{vid}', video_id='aaaaaaaaaaa')),
        ]
        for bad_p in bad_payloads:
            st_bp, _, body_bp = self._call(srv, 'POST', '/api/office/prefs', bad_p, csrf=True)
            self.assertEqual(st_bp, 400, f'expected 400 for {bad_p!r}')
            self.assertEqual(body_bp['code'], 'invalid_lounge_tv')

    def test_special_characters_prefs_merge_validation_and_asset_serving(self):
        self.assertEqual(
            office_mod.VALID_CHARACTER_IDS,
            (
                'cloud', 'tifa', 'mj', 'heisenberg', 'saul', 'kurisu', 'kyouma',
                'gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji',
                'bikini_fish',
            ),
        )
        srv = self._start_server()

        # 1) Defaults include empty boss_avatar.character_id and empty agent_characters dict
        st, _, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st, 200)
        self.assertEqual(snap['boss_avatar']['character_id'], '')
        self.assertEqual(snap['agent_characters'], {})

        # 2) boss_avatar.character_id accepts all 16 valid IDs and clears with "" / None
        for cid in office_mod.VALID_CHARACTER_IDS:
            st_c, _, res_c = self._call(
                srv, 'POST', '/api/office/prefs',
                dict(boss_avatar=dict(character_id=cid)),
                csrf=True,
            )
            self.assertEqual(st_c, 200, cid)
            self.assertEqual(res_c['boss_avatar']['character_id'], cid)

        st_clr, _, res_clr = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(boss_avatar=dict(character_id='')),
            csrf=True,
        )
        self.assertEqual(st_clr, 200)
        self.assertEqual(res_clr['boss_avatar']['character_id'], '')

        st_none, _, res_none = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(boss_avatar=dict(character_id=None)),
            csrf=True,
        )
        self.assertEqual(st_none, 200)
        self.assertEqual(res_none['boss_avatar']['character_id'], '')

        # Invalid boss_avatar.character_id rejected cleanly with 400
        for bad_cid in ('sephiroth', 'CLOUD', 123, True, ['cloud']):
            st_b, _, _ = self._call(
                srv, 'POST', '/api/office/prefs',
                dict(boss_avatar=dict(character_id=bad_cid)),
                csrf=True,
            )
            self.assertEqual(st_b, 400, f'expected 400 for boss character_id={bad_cid!r}')

        # 3) agent_characters partial patch merge, update, and removal via "" / None
        st_a1, _, res_a1 = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(agent_characters={'agent:dept:spec': 'heisenberg', 'agent:project:dev:alpha': 'tifa'}),
            csrf=True,
        )
        self.assertEqual(st_a1, 200)
        self.assertEqual(res_a1['agent_characters'], {
            'agent:dept:spec': 'heisenberg',
            'agent:project:dev:alpha': 'tifa',
        })

        # Partial patch adds another employee without wiping existing overrides
        st_a2, _, res_a2 = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(agent_characters={'agent:dept:review': 'saul', 'agent:project:dev:alpha#2': 'mj'}),
            csrf=True,
        )
        self.assertEqual(st_a2, 200)
        self.assertEqual(res_a2['agent_characters'], {
            'agent:dept:spec': 'heisenberg',
            'agent:project:dev:alpha': 'tifa',
            'agent:dept:review': 'saul',
            'agent:project:dev:alpha#2': 'mj',
        })

        # Updating one and deleting another with "" / None preserves untouched entries
        st_a3, _, res_a3 = self._call(
            srv, 'POST', '/api/office/prefs',
            dict(agent_characters={
                'agent:dept:spec': 'cloud',
                'agent:project:dev:alpha': '',
                'agent:dept:review': None,
            }),
            csrf=True,
        )
        self.assertEqual(st_a3, 200)
        self.assertEqual(res_a3['agent_characters'], {
            'agent:dept:spec': 'cloud',
            'agent:project:dev:alpha#2': 'mj',
        })

        # Persists cleanly to disk with 0600 permissions
        disk_obj = json.loads(self.prefs_path.read_text(encoding='utf-8'))
        self.assertEqual(disk_obj['agent_characters'], {
            'agent:dept:spec': 'cloud',
            'agent:project:dev:alpha#2': 'mj',
        })
        self.assertEqual(stat.S_IMODE(self.prefs_path.stat().st_mode), 0o600)

        # Invalid agent_characters payloads rejected with 400
        bad_agent_cases = [
            dict(agent_characters=None),
            dict(agent_characters=['cloud']),
            dict(agent_characters={'': 'cloud'}),
            dict(agent_characters={'a' * 81: 'cloud'}),
            dict(agent_characters={'bad space id': 'cloud'}),
            dict(agent_characters={'../escape': 'cloud'}),
            dict(agent_characters={'/leading/slash': 'cloud'}),
            dict(agent_characters={'agent:dept:spec': 'unknown_char'}),
            dict(agent_characters={'agent:dept:spec': 42}),
        ]
        for bad in bad_agent_cases:
            st_ba, _, _ = self._call(srv, 'POST', '/api/office/prefs', bad, csrf=True)
            self.assertEqual(st_ba, 400, f'expected 400 for {bad!r}')

        # Exceeding 64 agent_characters entries rejected cleanly with 400
        too_many = {f'agent:proj:{i}': 'cloud' for i in range(65)}
        st_cap, _, _ = self._call(srv, 'POST', '/api/office/prefs', dict(agent_characters=too_many), csrf=True)
        self.assertEqual(st_cap, 400)

        # Disk load sanitization drops invalid character_id & invalid agent_characters entries safely
        self.prefs_path.write_text(json.dumps({
            'boss_avatar': {'character_id': 'bogus_hero'},
            'agent_characters': {
                'agent:dept:spec': 'saul',
                'agent:dept:test': 'bogus_npc',
                'bad id with spaces': 'cloud',
                'agent:dept:review': '',
            },
        }), encoding='utf-8')
        st_san, _, snap_san = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_san, 200)
        self.assertEqual(snap_san['boss_avatar']['character_id'], '')
        self.assertEqual(snap_san['agent_characters'], {'agent:dept:spec': 'saul'})

        # 4) Real bundled v8 assets (special 4-dir sprites, 70 Chair-Actors, Cyberpunk OLED monitor props, masks, variants) serve 200 OK
        srv_real = self._start_server(static_dir=SERVER['STATIC'])
        special_poses = (
            'down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b',
            'right_idle', 'right_walk_a', 'right_walk_b', 'work_right', 'work_up', 'work_down', 'coffee_left',
        )
        special_urls = [
            f'/assets/office/sprites/special/{cid}_{pose}.png'
            for cid in office_mod.VALID_CHARACTER_IDS
            for pose in special_poses
        ]
        special_urls.extend([
            '/assets/office/sprites/work_down.png',
            '/assets/office/sprites/work_down_z.png',
            '/assets/office/sprites/down_walk_b.png',
            '/assets/office/sprites/down_walk_b_z.png',
            '/assets/office/sprites/up_walk_b.png',
            '/assets/office/sprites/up_walk_b_z.png',
            # v8 Unified 5-Emotion Chair-Actors (base recolorable + 5 special chars)
            '/assets/office/sprites/chair_actions/saul_happy_down.png',
            '/assets/office/sprites/chair_actions/base_rush_up_z.png',
            '/assets/office/sprites/chair_actions/base_rush_up.png',
            '/assets/office/sprites/chair_actions/cloud_rock_down.png',
            '/assets/office/sprites/chair_actions/tifa_frustrated_down.png',
            '/assets/office/sprites/chair_actions/mj_happy_up.png',
            '/assets/office/sprites/chair_actions/heisenberg_think_up.png',
            # Independent Empty Chair Props
            '/assets/office/rig/furniture/chair_base.png',
            '/assets/office/rig/furniture/chair_back.png',
            '/assets/office/rig/furniture/chair_empty_back.png',
            '/assets/office/rig/furniture/chair_empty_front.png',
            '/assets/office/rig/furniture/chair_empty_left.png',
            '/assets/office/rig/furniture/exec_backrest.png',
            # v2 Wave A Single-Level 2240x1472 Open-Plan Cyber-Penthouse Masters
            '/assets/office/diorama/hq_openplan_night.png',
            '/assets/office/diorama/hq_openplan_day.png',
            # v2 Wave A wall screen & conference table props
            '/assets/office/props/war_command_screen.png',
            '/assets/office/props/holo_conference_table.png',
            # v2 Wave A Addendum Left-Facing Seated Chair-Actors (base + 5 special chars)
            '/assets/office/sprites/chair_actions/base_work_left.png',
            '/assets/office/sprites/chair_actions/cloud_work_left.png',
            '/assets/office/sprites/chair_actions/tifa_work_left.png',
            '/assets/office/sprites/chair_actions/mj_work_left.png',
            '/assets/office/sprites/chair_actions/heisenberg_work_left.png',
            '/assets/office/sprites/chair_actions/saul_work_left.png',
        ])
        for v2_mask in (
            'v2_top_glass', 'v2_sre_glass', 'v2_boss_desk', 'v2_war_table',
            'v2_review_table', 'v2_tv_monolith', 'v2_sofa_backrest',
            'v2_nap_blanket', 'v2_coffee_bar', 'v2_sre_console',
        ):
            for theme_suffix in ('night', 'day'):
                special_urls.append(f'/assets/office/diorama/masks/{v2_mask}_{theme_suffix}.png')
        self.assertEqual(len(special_urls), 270)
        for url in special_urls:
            st_sp, hdrs_sp, raw_sp = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_sp, 200, url)
            self.assertEqual(hdrs_sp.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs_sp.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw_sp.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')

    def test_steins_gate_characters_and_divergence_table_assets(self):
        # Both characters are selectable for the Boss and assignable to staff
        srv = self._start_server()
        for cid in ('kurisu', 'kyouma'):
            self.assertIn(cid, office_mod.VALID_CHARACTER_IDS)
            st, _, res = self._call(
                srv, 'POST', '/api/office/prefs', {'boss_avatar': {'character_id': cid}}, csrf=True,
            )
            self.assertEqual(st, 200, cid)
            self.assertEqual(res['boss_avatar']['character_id'], cid)
        st_a, _, res_a = self._call(
            srv, 'POST', '/api/office/prefs',
            {'agent_characters': {'agent:dept:spec': 'kyouma', 'agent:project:dev:alpha': 'kurisu'}},
            csrf=True,
        )
        self.assertEqual(st_a, 200)
        self.assertEqual(res_a['agent_characters'], {
            'agent:dept:spec': 'kyouma',
            'agent:project:dev:alpha': 'kurisu',
        })
        disk_obj = json.loads(self.prefs_path.read_text(encoding='utf-8'))
        self.assertEqual(disk_obj['boss_avatar']['character_id'], 'kyouma')
        self.assertEqual(disk_obj['agent_characters']['agent:project:dev:alpha'], 'kurisu')

        # All 48 character sheets (13 stand / walk / work / coffee + 11 chair actions each) and the two side-table
        # props are served as PNG with the page CSP, at the delivered size
        special_poses = (
            'down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b',
            'right_idle', 'right_walk_a', 'right_walk_b', 'work_right', 'work_up', 'work_down', 'coffee_left',
        )
        chair_poses = tuple(
            f'{emotion}_{facing}'
            for emotion in ('rock', 'rush', 'think', 'frustrated', 'happy')
            for facing in ('down', 'up')
        ) + ('work_left',)
        sized = {}
        for cid in ('kurisu', 'kyouma'):
            for pose in special_poses:
                walk = pose.split('_')[0] in ('down', 'up', 'right')
                sized[f'/assets/office/sprites/special/{cid}_{pose}.png'] = (128, 136) if walk else None
            for pose in chair_poses:
                size = (128, 136) if pose == 'work_left' else None
                sized[f'/assets/office/sprites/chair_actions/{cid}_{pose}.png'] = size
        self.assertEqual(len(sized), 48)
        sized['/assets/office/props/divergence_table_day.png'] = (96, 84)
        sized['/assets/office/props/divergence_table_night.png'] = (96, 84)

        srv_real = self._start_server(static_dir=SERVER['STATIC'])
        for url, size in sized.items():
            st_png, hdrs, raw = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_png, 200, url)
            self.assertEqual(hdrs.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')
            if size:
                self.assertEqual(struct.unpack('>II', raw[16:24]), size, url)

    def test_hunter_titan_jujutsu_cast_prefs_and_assets(self):
        cast = ('gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji')
        self.assertEqual(office_mod.VALID_CHARACTER_IDS[7:16], cast)

        # Each of the nine is selectable for the Boss
        srv = self._start_server()
        for cid in cast:
            st, _, res = self._call(
                srv, 'POST', '/api/office/prefs', {'boss_avatar': {'character_id': cid}}, csrf=True,
            )
            self.assertEqual(st, 200, cid)
            self.assertEqual(res['boss_avatar']['character_id'], cid)

        # All nine cast onto nine staff seats in one save; the file on disk and a later read agree
        seats = {f'agent:project:dev:seat{i}': cid for i, cid in enumerate(cast)}
        st_a, _, res_a = self._call(srv, 'POST', '/api/office/prefs', {'agent_characters': seats}, csrf=True)
        self.assertEqual(st_a, 200)
        self.assertEqual(res_a['agent_characters'], seats)
        disk_obj = json.loads(self.prefs_path.read_text(encoding='utf-8'))
        self.assertEqual(disk_obj['agent_characters'], seats)
        self.assertEqual(disk_obj['boss_avatar']['character_id'], 'yuji')
        st_g, _, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_g, 200)
        self.assertEqual(snap['agent_characters'], seats)
        self.assertEqual(snap['boss_avatar']['character_id'], 'yuji')

        # A near-miss id is refused and leaves the saved cast alone
        st_bad, _, body_bad = self._call(
            srv, 'POST', '/api/office/prefs', {'agent_characters': {'agent:project:dev:seat0': 'Gon'}}, csrf=True,
        )
        self.assertEqual(st_bad, 400)
        self.assertEqual(body_bad['code'], 'invalid')
        self.assertEqual(json.loads(self.prefs_path.read_text(encoding='utf-8'))['agent_characters'], seats)

        # All 216 sheets (13 stand / walk / work / coffee + 11 chair actions each) are served as PNG with the page
        # CSP, byte for byte as bundled; walk frames and the side-on work sheet at the unified 128 x 136
        special_poses = (
            'down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b',
            'right_idle', 'right_walk_a', 'right_walk_b', 'work_right', 'work_up', 'work_down', 'coffee_left',
        )
        chair_poses = tuple(
            f'{emotion}_{facing}'
            for emotion in ('rock', 'rush', 'think', 'frustrated', 'happy')
            for facing in ('down', 'up')
        ) + ('work_left',)
        sized = {}
        for cid in cast:
            for pose in special_poses:
                walk = pose.split('_')[0] in ('down', 'up', 'right')
                sized[f'/assets/office/sprites/special/{cid}_{pose}.png'] = (128, 136) if walk else None
            for pose in chair_poses:
                size = (128, 136) if pose == 'work_left' else None
                sized[f'/assets/office/sprites/chair_actions/{cid}_{pose}.png'] = size
        self.assertEqual(len(sized), 216)

        srv_real = self._start_server(static_dir=SERVER['STATIC'])
        for url, size in sized.items():
            st_png, hdrs, raw = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_png, 200, url)
            self.assertEqual(hdrs.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')
            self.assertEqual(raw, (Path(SERVER['STATIC'])/url.lstrip('/')).read_bytes(), url)
            if size:
                self.assertEqual(struct.unpack('>II', raw[16:24]), size, url)

    def test_bikini_fish_prefs_and_assets(self):
        cid = 'bikini_fish'
        self.assertEqual(office_mod.VALID_CHARACTER_IDS[-1], cid)

        # Selectable for both Boss and staff seats, persisted to disk and survives reload
        srv = self._start_server()
        st_b, _, res_b = self._call(
            srv, 'POST', '/api/office/prefs', {'boss_avatar': {'character_id': cid}}, csrf=True,
        )
        self.assertEqual(st_b, 200)
        self.assertEqual(res_b['boss_avatar']['character_id'], cid)

        seats = {
            'agent:project:dev:north_seat': cid,
            'agent:project:dev:south_seat': cid,
            'agent:dept:spec': cid,
        }
        st_a, _, res_a = self._call(srv, 'POST', '/api/office/prefs', {'agent_characters': seats}, csrf=True)
        self.assertEqual(st_a, 200)
        self.assertEqual(res_a['agent_characters'], seats)

        disk_obj = json.loads(self.prefs_path.read_text(encoding='utf-8'))
        self.assertEqual(disk_obj['boss_avatar']['character_id'], cid)
        self.assertEqual(disk_obj['agent_characters'], seats)

        st_g, _, snap = self._call(srv, 'GET', '/api/office/prefs')
        self.assertEqual(st_g, 200)
        self.assertEqual(snap['boss_avatar']['character_id'], cid)
        self.assertEqual(snap['agent_characters'], seats)

        # Near-miss IDs rejected cleanly without clobbering saved prefs
        for bad in ('Bikini_Fish', 'bikini-fish', 'bikinifish'):
            st_bad, _, body_bad = self._call(
                srv, 'POST', '/api/office/prefs', {'boss_avatar': {'character_id': bad}}, csrf=True,
            )
            self.assertEqual(st_bad, 400, bad)
            self.assertEqual(body_bad['code'], 'invalid')
        self.assertEqual(json.loads(self.prefs_path.read_text(encoding='utf-8'))['boss_avatar']['character_id'], cid)

        # All 24 sheets served 200 image/png with page CSP, exact bytes & expected heights
        special_poses = (
            'down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b',
            'right_idle', 'right_walk_a', 'right_walk_b', 'work_right', 'work_up', 'work_down', 'coffee_left',
        )
        chair_poses = tuple(
            f'{emotion}_{facing}'
            for emotion in ('rock', 'rush', 'think', 'frustrated', 'happy')
            for facing in ('down', 'up')
        ) + ('work_left',)
        sized = {}
        for pose in special_poses:
            walk = pose.split('_')[0] in ('down', 'up', 'right')
            sized[f'/assets/office/sprites/special/{cid}_{pose}.png'] = (128, 136) if walk else ('h', 116)
        for pose in chair_poses:
            if pose == 'work_left':
                sized[f'/assets/office/sprites/chair_actions/{cid}_{pose}.png'] = (128, 136)
            elif pose.startswith('happy_'):
                sized[f'/assets/office/sprites/chair_actions/{cid}_{pose}.png'] = ('h', 128)
            else:
                sized[f'/assets/office/sprites/chair_actions/{cid}_{pose}.png'] = ('h', 126)
        self.assertEqual(len(sized), 24)

        srv_real = self._start_server(static_dir=SERVER['STATIC'])
        for url, spec in sized.items():
            st_png, hdrs, raw = self._raw_request(srv_real, 'GET', url)
            self.assertEqual(st_png, 200, url)
            self.assertEqual(hdrs.get('content-type'), 'image/png', url)
            self.assertEqual(hdrs.get('content-security-policy'), SERVER['CSP'], url)
            self.assertTrue(raw.startswith(b'\x89PNG\r\n\x1a\n'), f'{url} invalid PNG header')
            self.assertEqual(raw, (Path(SERVER['STATIC']) / url.lstrip('/')).read_bytes(), url)
            w, h = struct.unpack('>II', raw[16:24])
            if spec[0] == 'h':
                self.assertEqual(h, spec[1], f'{url} height {h} != {spec[1]}')
            else:
                self.assertEqual((w, h), spec, url)

    def test_wave_b_office_packs_discovery_validation_and_prefs(self):
        srv = self._start_server()

        # Default (no external packs dir yet) -> 3 built-in packs cleanly
        st, _, data = self._call(srv, 'GET', '/api/office/packs')
        self.assertEqual(st, 200)
        self.assertTrue(data['ok'])
        ids = [p['id'] for p in data['packs']]
        self.assertEqual(ids, ['software-hq', 'creative-studio', 'ops-command'])
        self.assertEqual(data['errors'], [])

        # Create 1 valid external pack, 1 invalid JSON pack, 1 invalid schema pack, and 1 escaping symlink pack
        self.packs_dir.mkdir(parents=True, exist_ok=True)
        valid_dir = self.packs_dir / 'indie-lab'
        valid_dir.mkdir()
        (valid_dir / 'bg_night.png').write_bytes(b'\x89PNG\r\n\x1a\nFAKEPNG')
        (valid_dir / 'pack.json').write_text(json.dumps({
            'version': 1,
            'id': 'indie-lab',
            'name': '獨立實驗室',
            'description': '自訂工作坊',
            'theme_accent': '#a78bfa',
            'counter_labels': ['研發', '排程', '除錯'],
            'background_night': 'bg_night.png',
            'rooms': {
                'dev': {
                    'label': '引擎工位',
                    'cards': [
                        {'type': 'kpi_strip', 'title': '進度指標'},
                        {'type': 'task_list', 'title': '進行清單'},
                    ],
                },
            },
        }), encoding='utf-8')

        bad_json_dir = self.packs_dir / 'broken-json'
        bad_json_dir.mkdir()
        (bad_json_dir / 'pack.json').write_text('{not-json', encoding='utf-8')

        bad_widget_dir = self.packs_dir / 'bad-widget'
        bad_widget_dir.mkdir()
        (bad_widget_dir / 'pack.json').write_text(json.dumps({
            'version': 1,
            'id': 'bad-widget',
            'name': '不合法卡片',
            'rooms': {'dev': {'label': 'X', 'cards': [{'type': 'evil_script_tag'}]}},
        }), encoding='utf-8')

        outside_pack = Path(self.folder.name) / 'outside-pack'
        outside_pack.mkdir()
        (outside_pack / 'pack.json').write_text(json.dumps({
            'version': 1, 'id': 'sym-pack', 'name': 'Symlink Escape',
        }), encoding='utf-8')
        os.symlink(outside_pack, self.packs_dir / 'sym-pack')

        st2, _, data2 = self._call(srv, 'GET', '/api/office/packs')
        self.assertEqual(st2, 200)
        ids2 = [p['id'] for p in data2['packs']]
        self.assertIn('indie-lab', ids2)
        self.assertNotIn('broken-json', ids2)
        self.assertNotIn('bad-widget', ids2)
        self.assertNotIn('sym-pack', ids2)
        self.assertGreaterEqual(len(data2['errors']), 2)
        indie = [p for p in data2['packs'] if p['id'] == 'indie-lab'][0]
        self.assertFalse(indie['builtin'])
        self.assertEqual(indie['background_night'], 'bg_night.png')
        self.assertEqual(indie['background_night_url'], '/api/office/pack-asset/indie-lab/bg_night.png')

        # Prefs persistence & validation for office_type + floor_packs
        st_p, _, prefs = self._call(
            srv, 'POST', '/api/office/prefs',
            {'office_type': 'creative-studio', 'floor_packs': {'0': 'creative-studio', '1': 'indie-lab'}},
            csrf=True,
        )
        self.assertEqual(st_p, 200)
        self.assertEqual(prefs['office_type'], 'creative-studio')
        self.assertEqual(prefs['floor_packs'], {'0': 'creative-studio', '1': 'indie-lab'})

        # Invalid office_type / floor_packs rejected with 400
        for bad_prefs in (
            {'office_type': 'nonexistent-pack'},
            {'office_type': '../etc'},
            {'floor_packs': {'bad_floor': 'software-hq'}},
            {'floor_packs': {'0': 'nonexistent-pack'}},
            {'floor_packs': {str(i): 'software-hq' for i in range(17)}},
        ):
            st_bad, _, _ = self._call(srv, 'POST', '/api/office/prefs', bad_prefs, csrf=True)
            self.assertEqual(st_bad, 400, bad_prefs)

    def test_wave_b_pack_asset_serving_and_traversal_hardening(self):
        self.packs_dir.mkdir(parents=True, exist_ok=True)
        pack_dir = self.packs_dir / 'custom-pack'
        sub_dir = pack_dir / 'bg'
        sub_dir.mkdir(parents=True)
        png_bytes = b'\x89PNG\r\n\x1a\nPACK_ASSET_DATA'
        (sub_dir / 'floor.png').write_bytes(png_bytes)
        (pack_dir / 'note.txt').write_bytes(b'NOT_ALLOWED')
        (pack_dir / 'icon.svg').write_bytes(b'<svg></svg>')

        outside = Path(self.folder.name) / 'outside-assets'
        outside.mkdir()
        (outside / 'secret.png').write_bytes(b'\x89PNGSECRET_LEAK')
        os.symlink(outside / 'secret.png', pack_dir / 'sym.png')
        os.symlink(outside, pack_dir / 'symdir')

        srv = self._start_server()

        # Valid PNG asset returns 200 on GET and HEAD with strict headers
        st_g, hdrs_g, raw_g = self._raw_request(srv, 'GET', '/api/office/pack-asset/custom-pack/bg/floor.png')
        self.assertEqual(st_g, 200)
        self.assertEqual(raw_g, png_bytes)
        self.assertEqual(hdrs_g.get('content-type'), 'image/png')
        self.assertEqual(hdrs_g.get('content-security-policy'), SERVER['CSP'])
        self.assertEqual(hdrs_g.get('x-content-type-options'), 'nosniff')

        st_h, hdrs_h, raw_h = self._raw_request(srv, 'HEAD', '/api/office/pack-asset/custom-pack/bg/floor.png')
        self.assertEqual(st_h, 200)
        self.assertEqual(raw_h, b'')
        self.assertEqual(hdrs_h.get('content-length'), str(len(png_bytes)))

        # Traversal, symlinks, non-image extensions, and invalid pack IDs are strictly blocked
        for bad_url in (
            '/api/office/pack-asset/../outside-assets/secret.png',
            '/api/office/pack-asset/custom-pack/../outside-assets/secret.png',
            '/api/office/pack-asset/custom-pack/%2e%2e/outside-assets/secret.png',
            '/api/office/pack-asset/custom-pack/bg\\floor.png',
            '/api/office/pack-asset/custom-pack/sym.png',
            '/api/office/pack-asset/custom-pack/symdir/secret.png',
            '/api/office/pack-asset/custom-pack/note.txt',
            '/api/office/pack-asset/custom-pack/icon.svg',
            '/api/office/pack-asset/custom-pack/.hidden.png',
            '/api/office/pack-asset/BAD_PACK/bg/floor.png',
        ):
            st_b, _, raw_b = self._raw_request(srv, 'GET', bad_url)
            self.assertIn(st_b, (400, 403, 404), f'{bad_url} returned {st_b}')
            self.assertNotIn(b'SECRET_LEAK', raw_b)
            self.assertNotIn(b'NOT_ALLOWED', raw_b)

    def test_wave_b_decisions_adapter_search_scrubbing_and_absent_db(self):
        srv = self._start_server()

        # 1. Absent hub DB -> HTTP 200 graceful available=False
        st0, _, d0 = self._call(srv, 'GET', '/api/office/decisions')
        self.assertEqual(st0, 200)
        self.assertTrue(d0['ok'])
        self.assertFalse(d0['available'])
        self.assertEqual(d0['decisions'], [])

        # 2. Seed sandbox decisions SQLite DB with active + deprecated rows and fake sensitive text
        fake_home = '/Users/' + 'alice/private/secret.txt'
        fake_tok = 'sk-' + ('a1b2c3d4e5f6' * 3)
        hdb = sqlite3.connect(self.hub_path)
        hdb.execute('''
            CREATE TABLE decisions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                policy_code TEXT,
                category TEXT,
                scope TEXT,
                topic TEXT,
                decision TEXT,
                when_trigger TEXT,
                principle TEXT,
                default_action TEXT,
                authority TEXT,
                exceptions TEXT,
                status TEXT,
                hit_count INTEGER,
                last_hit_at TEXT,
                created_at TEXT,
                updated_at TEXT,
                tags_json TEXT
            )
        ''')
        hdb.execute(
            '''INSERT INTO decisions
               (policy_code, category, scope, topic, decision, when_trigger, principle, default_action,
                authority, exceptions, status, hit_count, last_hit_at, created_at, updated_at, tags_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
            (
                'D01', 'architecture', 'global', '模組解耦原則',
                f'請勿暴露 {fake_home} 或 {fake_tok}',
                '新增外部整合時', '保持零鎖定可插拔介面', '透過標準 adapter 注入',
                'owner', '無', 'active', 7, '2026-12-01T10:00:00Z',
                '2026-11-01T00:00:00Z', '2026-12-01T10:00:00Z', '["adapter","portable"]',
            ),
        )
        hdb.execute(
            '''INSERT INTO decisions
               (policy_code, category, scope, topic, decision, when_trigger, principle, default_action,
                authority, exceptions, status, hit_count, last_hit_at, created_at, updated_at, tags_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
            (
                'D02', 'ops', 'alpha', '零停機測試',
                '所有變更先在沙盒驗證', '發版前', '不可污染正式埠', '先跑雙版本測試',
                'owner', '緊急修補', 'active', 3, '2026-12-02T10:00:00Z',
                '2026-11-02T00:00:00Z', '2026-12-02T10:00:00Z', '["sandbox","ops"]',
            ),
        )
        hdb.execute(
            '''INSERT INTO decisions
               (policy_code, category, scope, topic, decision, when_trigger, principle, default_action,
                authority, exceptions, status, hit_count, last_hit_at, created_at, updated_at, tags_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',
            (
                'D99', 'legacy', 'global', '舊版已棄用政策',
                '舊流程', '舊條件', '舊原則', '舊動作',
                'owner', '', 'deprecated', 1, '2026-01-01T00:00:00Z',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '[]',
            ),
        )
        hdb.commit()
        hdb.close()

        # Default status='active' excludes deprecated row & scrubs secrets/home paths!
        st1, _, d1 = self._call(srv, 'GET', '/api/office/decisions')
        self.assertEqual(st1, 200)
        self.assertTrue(d1['available'])
        self.assertEqual(d1['total'], 2)
        self.assertEqual(len(d1['decisions']), 2)
        self.assertIn('architecture', d1['categories'])
        self.assertIn('ops', d1['categories'])
        d01 = [x for x in d1['decisions'] if x['policy_code'] == 'D01'][0]
        self.assertNotIn('alice', d01['decision'])
        self.assertNotIn(fake_tok, d01['decision'])
        self.assertEqual(d01['tags'], ['adapter', 'portable'])

        # Search q + category filter + status=all
        q_enc = urllib.parse.quote('沙盒')
        st_q, _, dq = self._call(srv, 'GET', f'/api/office/decisions?q={q_enc}&category=ops')
        self.assertEqual(st_q, 200)
        self.assertEqual(len(dq['decisions']), 1)
        self.assertEqual(dq['decisions'][0]['policy_code'], 'D02')

        st_all, _, dall = self._call(srv, 'GET', '/api/office/decisions?status=all')
        self.assertEqual(st_all, 200)
        self.assertEqual(len(dall['decisions']), 3)

    def test_wave_b_bot_talk_dispatch_idempotency_and_5mode_relay(self):
        srv = self._start_server()

        # 1. CSRF / Host / Origin guards
        req_id = str(uuid.uuid4())
        payload = {
            'message': '請優先修復首頁載入閃爍問題',
            'project': 'alpha',
            'target_role': 'dev',
            'agent_name': 'Alpha Dev',
            'priority': 1,
            'request_id': req_id,
        }
        self.assertEqual(self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=True, host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=True, origin_override='http://evil.test')[0], 403)

        # 2. Input validation & secret rejection -> 400
        fake_secret = 'sk-' + ('9f8e7d6c5b4a' * 3)
        for bad_body in (
            {'message': ''},
            {'message': 'hello\x00world'},
            {'message': f'use key {fake_secret}'},
            {'message': 'ok', 'project': '../bad'},
            {'message': 'ok', 'target_role': 'invalid_role'},
            {'message': 'ok', 'priority': 9},
        ):
            st_bad, _, _ = self._call(srv, 'POST', '/api/office/bot-talk', bad_body, csrf=True)
            self.assertEqual(st_bad, 400, bad_body)

        # 3. Mode 'none' (default without relay.json in sandbox): creates real ready task + office_handoff + idempotency
        st_ok, _, res = self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=True)
        self.assertEqual(st_ok, 201)
        self.assertTrue(res['ok'])
        self.assertEqual(res['bot_reply'], '收到，馬上處理！')
        self.assertEqual(res['project'], 'alpha')
        self.assertEqual(res['target_role'], 'dev')
        self.assertEqual(res['relay']['mode'], 'none')
        task_id = res['task_id']
        self.assertTrue(task_id)

        # Verify task & office_handoff exist in SQLite
        db = sqlite3.connect(self.db_path)
        t_row = db.execute('SELECT project, state, title FROM task WHERE id = ?', (task_id,)).fetchone()
        h_row = db.execute(
            "SELECT kind, task_id FROM event WHERE kind = 'office_handoff' AND task_id = ?",
            (task_id,),
        ).fetchone()
        db.close()
        self.assertEqual(t_row, ('alpha', 'ready', '請優先修復首頁載入閃爍問題'))
        self.assertIsNotNone(h_row)

        # Idempotent replay -> HTTP 200 same task_id; altered payload -> HTTP 409
        st_rep, _, rep = self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=True)
        self.assertEqual(st_rep, 200)
        self.assertEqual(rep['task_id'], task_id)
        self.assertTrue(rep.get('replayed'))

        altered = dict(payload, message='不同內容')
        st_409, _, _ = self._call(srv, 'POST', '/api/office/bot-talk', altered, csrf=True)
        self.assertEqual(st_409, 409)

        # 4. Mode 'cli' (safe argv list, shell=False, writes marker file in sandbox)
        cli_out = Path(self.folder.name) / 'cli_relay_out.json'
        cli_script = Path(self.folder.name) / 'cli_echo.py'
        cli_script.write_text(
            'import json, sys\n'
            f'open({str(cli_out)!r}, "w", encoding="utf-8").write(json.dumps(sys.argv[1:]))\n',
            encoding='utf-8',
        )
        self.relay_path.write_text(json.dumps({
            'default': {
                'mode': 'cli',
                'command': [sys.executable, str(cli_script), '{task_id}', '{project}', '{role}', '{message}'],
            },
        }), encoding='utf-8')
        st_cli, _, r_cli = self._call(
            srv, 'POST', '/api/office/bot-talk',
            {'message': '測試 CLI 派發', 'project': 'alpha', 'target_role': 'spec', 'request_id': str(uuid.uuid4())},
            csrf=True,
        )
        self.assertEqual(st_cli, 201)
        self.assertEqual(r_cli['relay']['mode'], 'cli')
        self.assertEqual(r_cli['relay']['status'], 'queued')  # not "dispatched": the result is not known yet
        cli_events = self._wait_relay_events(1)
        self.assertEqual(cli_events[0]['task_id'], r_cli['task_id'])
        self.assertTrue(cli_events[0]['evidence_ref'].startswith('relay=delivered mode=cli target='), cli_events)
        self.assertTrue(cli_out.is_file(), 'CLI background relay did not execute')
        cli_args = json.loads(cli_out.read_text(encoding='utf-8'))
        self.assertEqual(cli_args, [r_cli['task_id'], 'alpha', 'spec', '測試 CLI 派發'])
        # The recorded result is part of the task detail the drawer reads
        st_detail, _, detail = self._call(srv, 'GET', '/api/tasks/' + r_cli['task_id'])
        self.assertEqual(st_detail, 200)
        self.assertIn(
            ('office_relay', 'ui', cli_events[0]['evidence_ref']),
            [(ev['kind'], ev['source'], ev['summary']) for ev in detail['events']],
        )

        # A message that would be read as an option: the task is still created, the command is never started
        cli_out.unlink()
        st_flag, _, r_flag = self._call(
            srv, 'POST', '/api/office/bot-talk',
            {'message': '--exec=evil', 'project': 'alpha', 'target_role': 'spec', 'request_id': str(uuid.uuid4())},
            csrf=True,
        )
        self.assertEqual(st_flag, 201)
        self.assertTrue(r_flag['task_id'])
        self.assertEqual(
            (r_flag['relay']['mode'], r_flag['relay']['status'], r_flag['relay']['reason']),
            ('cli', 'skipped', 'flag_like_argument'),
        )
        time.sleep(0.3)
        self.assertFalse(cli_out.exists(), 'a refused relay must not run the command')
        self.assertEqual(len(self._relay_events()), 1, 'a refused relay records no outcome')

        # 5. Mode 'webhook' (local ephemeral HTTPServer + bearer token from env var ONLY!)
        received = []
        done_evt = threading.Event()

        class _HookHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0') or '0')
                raw = self.rfile.read(length)
                received.append({
                    'path': self.path,
                    'auth': self.headers.get('Authorization', ''),
                    'body': json.loads(raw.decode('utf-8')),
                })
                done_evt.set()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        hook_srv = HTTPServer(('127.0.0.1', 0), _HookHandler)
        threading.Thread(target=hook_srv.serve_forever, daemon=True).start()
        self.addCleanup(hook_srv.server_close)
        self.addCleanup(hook_srv.shutdown)

        hook_port = hook_srv.server_address[1]
        self.relay_path.write_text(json.dumps({
            'routes': {
                'beta': {
                    'mode': 'webhook',
                    'url': f'http://127.0.0.1:{hook_port}/hook',
                    'auth_env': 'TT_TEST_HOOK_SECRET',
                },
                'role:sre': {
                    'mode': 'api',
                    'base_url': f'http://127.0.0.1:{hook_port}/v1',
                    'model': 'local-test-model',
                    'api_key_env': 'TT_TEST_API_SECRET',
                },
            },
            'default': {'mode': 'cw_mail_orca'},
        }), encoding='utf-8')

        hook_token_val = 'tok-' + uuid.uuid4().hex
        with patch.dict(os.environ, {'TT_TEST_HOOK_SECRET': hook_token_val}):
            st_wh, _, r_wh = self._call(
                srv, 'POST', '/api/office/bot-talk',
                {'message': '觸發 Webhook 通知', 'project': 'beta', 'target_role': 'dev', 'request_id': str(uuid.uuid4())},
                csrf=True,
            )
            self.assertEqual(st_wh, 201)
            self.assertEqual(r_wh['relay']['mode'], 'webhook')
            self.assertEqual(r_wh['relay']['status'], 'queued')
            self.assertEqual(r_wh['relay']['target'], f'http://127.0.0.1:{hook_port}')
            self.assertTrue(done_evt.wait(timeout=5.0), 'Webhook background relay did not arrive')
        self.assertEqual(received[0]['path'], '/hook')
        self.assertEqual(received[0]['auth'], f'Bearer {hook_token_val}')
        self.assertEqual(received[0]['body']['task_id'], r_wh['task_id'])
        self.assertEqual(received[0]['body']['source'], 'tt-office')

        # 6. Mode 'api' (OpenAI-compatible loopback endpoint with env var key)
        done_evt.clear()
        api_token_val = 'key-' + uuid.uuid4().hex
        with patch.dict(os.environ, {'TT_TEST_API_SECRET': api_token_val}):
            st_api, _, r_api = self._call(
                srv, 'POST', '/api/office/bot-talk',
                {'message': '檢查部署狀態', 'project': 'alpha', 'target_role': 'sre', 'request_id': str(uuid.uuid4())},
                csrf=True,
            )
            self.assertEqual(st_api, 201)
            self.assertEqual(r_api['relay']['mode'], 'api')
            self.assertEqual(r_api['relay']['status'], 'queued')
            self.assertTrue(done_evt.wait(timeout=5.0), 'API background relay did not arrive')
        self.assertEqual(received[1]['path'], '/v1/chat/completions')
        self.assertEqual(received[1]['auth'], f'Bearer {api_token_val}')
        http_events = {ev['task_id']: ev['evidence_ref'] for ev in self._wait_relay_events(3)}
        self.assertEqual(
            http_events[r_wh['task_id']],
            f'relay=delivered mode=webhook target=http://127.0.0.1:{hook_port} detail=http=200',
        )
        self.assertEqual(
            http_events[r_api['task_id']], 'relay=delivered mode=api target=openai:local-test-model detail=http=200',
        )
        self._assert_absent_from_events(hook_token_val, api_token_val)

        # 7. Mode 'cw_mail_orca' safely skips in TT_TEST_SANDBOX=1 without spawning external mail
        st_cm, _, r_cm = self._call(
            srv, 'POST', '/api/office/bot-talk',
            {'message': '沙盒模式略過喚醒', 'project': 'alpha', 'target_role': 'dev', 'request_id': str(uuid.uuid4())},
            csrf=True,
        )
        self.assertEqual(st_cm, 201)
        self.assertEqual(r_cm['relay']['mode'], 'cw_mail_orca')
        self.assertEqual(r_cm['relay']['status'], 'skipped')


    # ------------------------------------------------------------------
    # PR-5c: CLI relay option-injection guard + queued relays that record their real result
    # ------------------------------------------------------------------

    def _relay(self, route, message, task_id='alpha-1', project='alpha', role='dev'):
        self.relay_path.write_text(json.dumps({'default': route}), encoding='utf-8')
        return office_mod._run_agent_relay(
            self.db_path, task_id=task_id, project=project, target_role=role, message=message,
            hub_path=self.hub_path, relay_config_path=self.relay_path,
        )

    def _relay_events(self):
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in db.execute(
                "SELECT task_id, source, event_key, kind, evidence_ref FROM event WHERE kind='office_relay' ORDER BY rowid")]
        finally:
            db.close()

    def _wait_relay_events(self, count, timeout=10.0):
        deadline = time.time() + timeout
        rows = self._relay_events()
        while len(rows) < count and time.time() < deadline:
            time.sleep(0.03)
            rows = self._relay_events()
        self.assertEqual(len(rows), count, rows)
        return rows

    def _assert_absent_from_events(self, *needles):
        db = sqlite3.connect(self.db_path)
        try:
            dump = json.dumps(db.execute('SELECT * FROM event').fetchall(), ensure_ascii=False)
        finally:
            db.close()
        for needle in needles:
            self.assertNotIn(needle, dump)

    def _watch_thread_errors(self):
        escaped = []
        previous = threading.excepthook
        threading.excepthook = lambda args: escaped.append(args)
        self.addCleanup(setattr, threading, 'excepthook', previous)
        return escaped

    def test_pr5c_cli_relay_refuses_option_like_arguments_before_starting_anything(self):
        calls = []

        def fake_run(argv, **kwargs):
            calls.append((list(argv), kwargs))
            return subprocess.CompletedProcess(argv, 0)

        with patch.object(office_mod.subprocess, 'run', fake_run):
            # A placeholder can never name the executable
            for command in (['{message}', 'x'], ['/opt/bin/{project}', 'send', '--', '{message}'], ['{role}']):
                self.assertEqual(
                    self._relay({'mode': 'cli', 'command': command}, 'hello'),
                    {'mode': 'cli', 'status': 'skipped', 'target': '', 'reason': 'invalid_command'}, command,
                )

            # Ahead of "--" a substituted argument that starts with "-" would be read as an option: refused
            refused = (
                (['echo', '{message}'], dict(message='-n')),
                (['echo', '{message}'], dict(message='--exec=evil')),
                (['echo', '{message}'], dict(message='-')),
                (['echo', '{message}'], dict(message=' \t--padded')),
                (['echo', 'send', '{message}'], dict(message='--exec=evil')),
                (['echo', '-p', '{message}'], dict(message='--help')),            # the value slot of another flag
                (['echo', '{project}', 'ok'], dict(message='hi', project='-rf')),  # every placeholder, not only message
                (['echo', '{project}', '{message}'], dict(message='-x', project='--')),  # a substituted "--" opens nothing
                (['echo', '{message}', '--'], dict(message='-x')),                # "--" has to come first
                (['echo', '-m{message}'], dict(message='hi')),                    # not the --flag=value shape
                (['echo', '--{message}=1'], dict(message='exec')),                # placeholder in the flag name
                (['echo', '--bad name={message}'], dict(message='hi')),           # not a plain flag name before "="
                (['echo', '-={message}'], dict(message='hi')),                    # no flag name at all
            )
            for command, kwargs in refused:
                self.assertEqual(
                    self._relay({'mode': 'cli', 'command': command}, **kwargs),
                    {'mode': 'cli', 'status': 'skipped', 'target': 'echo', 'reason': 'flag_like_argument'},
                    (command, kwargs),
                )
            time.sleep(0.2)
            self.assertEqual(calls, [], 'a refused relay must not start any process')
            self.assertEqual(self._relay_events(), [])

            # Safe shapes: the same text goes out, in exactly the argv the template describes
            allowed = (
                (['echo', '--', '{message}'], dict(message='--hello'), ['echo', '--', '--hello']),
                (['tool', '--msg={message}'], dict(message='--hello'), ['tool', '--msg=--hello']),
                (['tool', '-m={message}', '--', '{project}'], dict(message='-n', project='-rf'), ['tool', '-m=-n', '--', '-rf']),
                (['tool', 'say', '[{task_id}/{project}] {message}'], dict(message='--hello'),
                 ['tool', 'say', '[alpha-1/alpha] --hello']),
                (['echo', '{message}'], dict(message='plain text -n --exec=evil'), ['echo', 'plain text -n --exec=evil']),
                (['echo', '{role}', '{task_id}', '--', '-v', '{message}'], dict(message='-n'),
                 ['echo', 'dev', 'alpha-1', '--', '-v', '-n']),
            )
            for n, (command, kwargs, expected) in enumerate(allowed, start=1):
                out = self._relay({'mode': 'cli', 'command': command}, **kwargs)
                self.assertEqual(out, {'mode': 'cli', 'status': 'queued', 'target': command[0]}, command)
                rows = self._wait_relay_events(n)  # inside the patch: the thread must meet the fake, not a binary
                self.assertEqual(calls[-1][0], expected)
                self.assertEqual(rows[-1]['evidence_ref'], f'relay=delivered mode=cli target={command[0]}')
            for _argv, kwargs in calls:
                self.assertIs(kwargs.get('shell'), False)
                self.assertEqual((kwargs.get('stdout'), kwargs.get('stderr')), (subprocess.DEVNULL, subprocess.DEVNULL))

    def test_pr5c_cli_relay_records_delivered_or_failed_and_never_the_command_output(self):
        escaped = self._watch_thread_errors()
        folder = Path(self.folder.name)
        leaked = 'sk-' + uuid.uuid4().hex + uuid.uuid4().hex
        argv_out = folder / 'relay-argv.json'
        ok_script = folder / 'relay_ok.py'
        ok_script.write_text(
            'import json, sys\n'
            f'open({str(argv_out)!r}, "w", encoding="utf-8").write(json.dumps(sys.argv[1:]))\n',
            encoding='utf-8',
        )
        fail_script = folder / 'relay_fail.py'
        fail_script.write_text(
            'import sys\n'
            f'print("Authorization: Bearer {leaked}")\n'
            f'print("fatal: token={leaked}", file=sys.stderr)\n'
            'sys.exit(3)\n',
            encoding='utf-8',
        )
        slow_script = folder / 'relay_slow.py'
        slow_script.write_text('import time\ntime.sleep(30)\n', encoding='utf-8')
        runner = Path(sys.executable).name

        with contextlib.closing(sqlite3.connect(self.db_path)) as db:
            rev_before = EVENTS['data_rev'](db)

        out = self._relay({'mode': 'cli', 'command': [sys.executable, str(ok_script), '--', '{message}']}, '--hello')
        self.assertEqual(out, {'mode': 'cli', 'status': 'queued', 'target': runner})
        rows = self._wait_relay_events(1)
        self.assertEqual(
            (rows[0]['task_id'], rows[0]['source'], rows[0]['evidence_ref']),
            ('alpha-1', 'ui', f'relay=delivered mode=cli target={runner}'),
        )
        self.assertTrue(rows[0]['event_key'].startswith('office_relay:'))
        self.assertEqual(json.loads(argv_out.read_text(encoding='utf-8')), ['--', '--hello'])
        with contextlib.closing(sqlite3.connect(self.db_path)) as db:
            self.assertNotEqual(EVENTS['data_rev'](db), rev_before, 'the recorded result must reach the live-update stream')

        out = self._relay({'mode': 'cli', 'command': [sys.executable, str(fail_script), '{message}']}, 'please fail')
        self.assertEqual(out['status'], 'queued')
        rows = self._wait_relay_events(2)
        self.assertEqual(rows[1]['evidence_ref'], f'relay=failed mode=cli target={runner} detail=exit=3')

        out = self._relay({'mode': 'cli', 'command': [str(folder / 'no-such-relay-bin'), '{message}']}, 'anyone there')
        self.assertEqual(out, {'mode': 'cli', 'status': 'queued', 'target': 'no-such-relay-bin'})
        rows = self._wait_relay_events(3)
        self.assertEqual(
            rows[2]['evidence_ref'], 'relay=failed mode=cli target=no-such-relay-bin detail=FileNotFoundError',
        )

        out = self._relay(
            {'mode': 'cli', 'command': [sys.executable, str(slow_script), '{message}'], 'timeout': 1}, 'too slow',
        )
        self.assertEqual(out['status'], 'queued')
        rows = self._wait_relay_events(4)
        self.assertEqual(rows[3]['evidence_ref'], f'relay=failed mode=cli target={runner} detail=timeout')

        self._assert_absent_from_events(leaked, 'Authorization', 'fatal')
        self.assertEqual(escaped, [], 'a relay thread must not die on an uncaught exception')
        # The task row itself is untouched: no ui_rev bump that could collide with an edit in the drawer
        with contextlib.closing(sqlite3.connect(self.db_path)) as db:
            self.assertEqual(db.execute("SELECT ui_rev FROM task WHERE id='alpha-1'").fetchone()[0], 0)

    def test_pr5c_webhook_and_api_relays_answer_queued_then_record_the_http_result(self):
        escaped = self._watch_thread_errors()
        body_secret = 'sk-' + uuid.uuid4().hex + uuid.uuid4().hex
        path_secret = 'hook-' + uuid.uuid4().hex
        seen = []

        class _Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0') or '0')
                self.rfile.read(length)
                seen.append((self.path, self.headers.get('Authorization', '')))
                status = 500 if self.path.startswith('/fail') else 200
                payload = json.dumps({'error': f'upstream said token={body_secret}'}).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        hook_srv = HTTPServer(('127.0.0.1', 0), _Handler)
        threading.Thread(target=hook_srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(hook_srv.server_close)
        self.addCleanup(hook_srv.shutdown)
        base = f'http://127.0.0.1:{hook_srv.server_address[1]}'
        hook_token = 'tok-' + uuid.uuid4().hex
        api_token = 'key-' + uuid.uuid4().hex

        closed = HTTPServer(('127.0.0.1', 0), _Handler)
        dead_base = f'http://127.0.0.1:{closed.server_address[1]}'
        closed.server_close()  # nothing listens there any more

        with patch.dict(os.environ, {'TT_TEST_HOOK_SECRET': hook_token, 'TT_TEST_API_SECRET': api_token}):
            cases = (
                ({'mode': 'webhook', 'url': f'{base}/ok/{path_secret}', 'auth_env': 'TT_TEST_HOOK_SECRET'},
                 dict(mode='webhook', target=base), f'relay=delivered mode=webhook target={base} detail=http=200'),
                ({'mode': 'webhook', 'url': f'{base}/fail/{path_secret}', 'auth_env': 'TT_TEST_HOOK_SECRET'},
                 dict(mode='webhook', target=base), f'relay=failed mode=webhook target={base} detail=http=500'),
                ({'mode': 'api', 'base_url': f'{base}/ok/v1', 'model': 'local-test-model', 'api_key_env': 'TT_TEST_API_SECRET'},
                 dict(mode='api', target='openai:local-test-model'),
                 'relay=delivered mode=api target=openai:local-test-model detail=http=200'),
                ({'mode': 'api', 'base_url': f'{base}/fail/v1', 'model': 'local-test-model', 'api_key_env': 'TT_TEST_API_SECRET'},
                 dict(mode='api', target='openai:local-test-model'),
                 'relay=failed mode=api target=openai:local-test-model detail=http=500'),
                ({'mode': 'webhook', 'url': f'{dead_base}/hook', 'timeout': 2},
                 dict(mode='webhook', target=dead_base), f'relay=failed mode=webhook target={dead_base} detail=URLError'),
            )
            for n, (route, head, evidence) in enumerate(cases, start=1):
                out = self._relay(route, '請回報部署狀態', task_id='beta-1', project='beta')
                self.assertEqual(out, dict(head, status='queued'), route)
                rows = self._wait_relay_events(n)
                self.assertEqual((rows[-1]['task_id'], rows[-1]['evidence_ref']), ('beta-1', evidence))

        self.assertEqual([p for p, _ in seen], [
            f'/ok/{path_secret}', f'/fail/{path_secret}', '/ok/v1/chat/completions', '/fail/v1/chat/completions',
        ])
        self.assertEqual([a for _, a in seen], [f'Bearer {hook_token}'] * 2 + [f'Bearer {api_token}'] * 2)
        # Neither the keys, the response body, nor the secret-bearing webhook path are kept
        self._assert_absent_from_events(hook_token, api_token, body_secret, path_secret, 'upstream said', 'Bearer')
        self.assertEqual(escaped, [], 'a relay thread must not die on an uncaught exception')

    def test_pr5c_cw_mail_recipient_relay_is_queued_and_its_exit_status_recorded(self):
        escaped = self._watch_thread_errors()
        folder = Path(self.folder.name)
        self.hub_path.write_bytes(b'')
        mail_log = folder / 'mail-argv.json'
        stubs = {}
        for name, code in (('ok', 0), ('refused', 2)):
            stub = folder / f'stub-mail-{name}'
            stub.write_text(
                f'#!{sys.executable}\n'
                'import json, sys\n'
                f'open({str(mail_log)!r}, "w", encoding="utf-8").write(json.dumps(sys.argv[1:]))\n'
                'print("mail said: token=should-never-be-stored")\n'
                f'sys.exit({code})\n',
                encoding='utf-8',
            )
            stub.chmod(stub.stat().st_mode | stat.S_IXUSR)
            stubs[name] = stub
        route = {'mode': 'cw_mail_orca', 'recipient': 'bot:alpha-owner'}

        with patch.dict(os.environ, {'CW_MAIL_BIN': str(stubs['ok'])}):
            out = self._relay(route, '--urgent 請接手')
            self.assertEqual(out, {'mode': 'cw_mail_orca', 'status': 'queued', 'target': 'bot:alpha-owner'})
            rows = self._wait_relay_events(1)
        self.assertEqual(rows[0]['evidence_ref'], 'relay=delivered mode=cw_mail_orca target=bot:alpha-owner')
        mail_argv = json.loads(mail_log.read_text(encoding='utf-8'))
        self.assertEqual(mail_argv[:5], ['send', '--from', 'ui:tt', '--to', 'bot:alpha-owner'])
        # The owner's text only ever follows a fixed prefix inside --subject / --body values
        self.assertTrue(mail_argv[mail_argv.index('--subject') + 1].startswith('[tt '))
        self.assertTrue(mail_argv[mail_argv.index('--body') + 1].startswith('任務：alpha-1'))

        with patch.dict(os.environ, {'CW_MAIL_BIN': str(stubs['refused'])}):
            out = self._relay(route, '第二次交辦')
            self.assertEqual(out['status'], 'queued')
            rows = self._wait_relay_events(2)
        self.assertEqual(rows[1]['evidence_ref'], 'relay=failed mode=cw_mail_orca target=bot:alpha-owner detail=exit=2')
        self._assert_absent_from_events('should-never-be-stored', 'mail said')
        self.assertEqual(escaped, [])

    def test_pr5c_relay_results_are_recorded_while_requests_read_and_write_the_same_database(self):
        escaped = self._watch_thread_errors()
        srv = self._start_server()
        self.relay_path.write_text(json.dumps({
            'default': {'mode': 'cli', 'command': [sys.executable, '-c', 'pass', '--', '{message}']},
        }), encoding='utf-8')
        reads = ('/api/tasks', '/api/office/handoffs', '/api/tasks/alpha-1', '/api/studio/events')
        stop = threading.Event()
        lock = threading.Lock()
        read_status = {}

        def reader(offset):
            n = 0
            while not stop.is_set():
                path = reads[(offset + n) % len(reads)]
                n += 1
                try:
                    st = self._call(srv, 'GET', path)[0]
                except OSError as exc:  # pragma: no cover - reported below
                    st = type(exc).__name__
                with lock:
                    read_status[(path, st)] = read_status.get((path, st), 0) + 1

        def talk(i):
            body = {'message': f'--並發交辦 {i:02}', 'project': 'alpha', 'target_role': 'dev',
                    'request_id': str(uuid.uuid4())}
            seen = []
            for _ in range(6):  # 503 busy is the documented retryable answer; the request id makes the retry safe
                st, _, res = self._call(srv, 'POST', '/api/office/bot-talk', body, csrf=True)
                seen.append(st)
                if st != 503:
                    break
                time.sleep(0.05)
            return seen, res

        readers = [threading.Thread(target=reader, args=(i,), daemon=True) for i in range(6)]
        for t in readers:
            t.start()
        try:
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(talk, range(20)))
            rows = self._wait_relay_events(20, timeout=30.0)  # the readers keep going while the results land
        finally:
            stop.set()
            for t in readers:
                t.join(5)

        self.assertEqual([seen[-1] for seen, _ in results], [201] * 20, [seen for seen, _ in results])
        self.assertEqual([st for seen, _ in results for st in seen if st not in (201, 503)], [])
        self.assertEqual({res['relay']['status'] for _, res in results}, {'queued'})
        # One result per briefing, each on its own task, none lost to lock contention
        runner = Path(sys.executable).name
        self.assertEqual(sorted(r['task_id'] for r in rows), sorted(res['task_id'] for _, res in results))
        self.assertEqual({r['evidence_ref'] for r in rows}, {f'relay=delivered mode=cli target={runner}'})
        self.assertGreater(sum(read_status.values()), 20, 'the reads really ran beside the writes')
        bad = {k: v for k, v in read_status.items() if k[1] not in (200, 503)}
        self.assertEqual(bad, {}, 'a read is answered 200, or 503 busy while a commit holds the lock; never 500')
        self.assertEqual(escaped, [], 'a relay thread must not die on an uncaught exception')

    def test_pr5c_record_relay_outcome_retries_a_busy_database_scrubs_and_never_raises(self):
        record = office_mod._record_relay_outcome
        token = 'sk-' + uuid.uuid4().hex + uuid.uuid4().hex

        # 1. A writer holds the database for a moment: the row is written once the lock is gone
        holder = sqlite3.connect(self.db_path, isolation_level=None, check_same_thread=False)
        self.addCleanup(holder.close)
        holder.execute('BEGIN IMMEDIATE')
        release = threading.Timer(0.5, holder.execute, args=('COMMIT',))
        release.start()
        self.addCleanup(release.cancel)
        self.assertIs(record(self.db_path, 'alpha-1', mode='cli', target='tool', ok=True), True)
        release.join()
        self.assertEqual([r['evidence_ref'] for r in self._relay_events()], ['relay=delivered mode=cli target=tool'])

        # 2. The lock never clears: it gives up quietly after its retries (no exception, no row)
        holder.execute('BEGIN IMMEDIATE')
        with patch.object(office_mod, '_RELAY_OUTCOME_BACKOFF', (0, 0.01, 0.01)):
            self.assertIs(record(self.db_path, 'alpha-1', mode='cli', target='tool', ok=False, detail='exit=1'), False)
        holder.execute('ROLLBACK')
        self.assertEqual(len(self._relay_events()), 1)

        # 3. A task that is gone, a database that is gone, junk arguments: False, never an exception
        self.assertIs(record(self.db_path, 'no-such-task', mode='cli', target='tool', ok=True), False)
        self.assertIs(record(Path(self.folder.name) / 'missing.sqlite3', 'alpha-1', mode='cli', target='tool', ok=True), False)
        self.assertIs(record(None, None, mode=None, target=None, ok=False, detail=object()), False)
        self.assertEqual(len(self._relay_events()), 1)

        # 4. Whatever a caller passes, only a short fixed summary is stored
        self.assertIs(record(
            self.db_path, 'beta-1', mode='webhook', target=f'hook-host token={token}', ok=False,
            detail=f'HTTP 500\nAuthorization: Bearer {token}\nfatal: api_key={token}',
        ), True)
        self.assertIs(record(self.db_path, 'beta-1', mode='cli', target='t' * 300, ok=False, detail='exit=-9'), True)
        rows = self._relay_events()
        self.assertEqual(
            rows[1]['evidence_ref'], 'relay=failed mode=webhook target=hook-host [redacted] detail=error',
        )
        self.assertEqual(rows[2]['evidence_ref'], f"relay=failed mode=cli target={'t' * 80} detail=exit=-9")
        self._assert_absent_from_events(token, 'Authorization', 'fatal')
        self.assertEqual(len({r['event_key'] for r in rows}), 3)

        # 5. The row is not a courier hand-off: the office feed does not replay it
        handoffs = office_mod.list_handoffs(self.db_path)['handoffs']
        self.assertEqual([h for h in handoffs if 'relay=' in json.dumps(h, ensure_ascii=False)], [])

    def test_prd2_war_room_dual_cards_and_dispatcher_bot_talk(self):
        # 1. Card spec validator accepts stage='dispatch', 'spec', 'dev' and rejects unknown stages
        card_ok, err_ok = office_mod._validate_card_spec({'type': 'quick_dispatch', 'title': '受理派工', 'stage': 'dispatch'})
        self.assertIsNone(err_ok)
        self.assertEqual(card_ok['stage'], 'dispatch')
        card_bad, err_bad = office_mod._validate_card_spec({'type': 'quick_dispatch', 'title': '壞階段', 'stage': 'unknown'})
        self.assertIsNone(card_bad)
        self.assertEqual(err_bad, 'invalid card stage')

        # 2. software-hq war room exposes dual-role metadata + both dispatch and spec quick_dispatch cards
        srv = self._start_server()
        st_p, _, packs_res = self._call(srv, 'GET', '/api/office/packs')
        self.assertEqual(st_p, 200)
        hq = next(p for p in packs_res['packs'] if p['id'] == 'software-hq')
        war = hq['rooms']['war']
        self.assertIn('總指揮', war['subtitle'])
        self.assertIn('指揮官', war['subtitle'])
        qd_stages = [c.get('stage') for c in war['cards'] if c.get('type') == 'quick_dispatch']
        self.assertIn('dispatch', qd_stages)
        self.assertIn('spec', qd_stages)
        self.assertTrue(any(c.get('type') == 'task_list' for c in war['cards']))

        # 3. POST /api/office/bot-talk with target_role='dispatcher' creates a stage='dispatch' task & replays idempotently
        req_id = str(uuid.uuid4())
        payload = {
            'request_id': req_id,
            'message': '受理並分流新的排程優化需求',
            'project': 'alpha',
            'target_role': 'dispatcher',
            'stage': 'dispatch',
            'agent_id': 'agent:dept:dispatch',
            'agent_name': '總指揮',
            'priority': 1,
        }
        st_1, _, res_1 = self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=True)
        self.assertEqual(st_1, 201, res_1)
        self.assertEqual(res_1['ok'], True)
        self.assertEqual(res_1['target_role'], 'dispatcher')
        self.assertEqual(res_1['stage'], 'dispatch')
        self.assertTrue(res_1['task_id'])

        # Idempotent replay returns 200 with same task_id & stage='dispatch'
        st_2, _, res_2 = self._call(srv, 'POST', '/api/office/bot-talk', payload, csrf=True)
        self.assertEqual(st_2, 200, res_2)
        self.assertEqual(res_2['replayed'], True)
        self.assertEqual(res_2['task_id'], res_1['task_id'])
        self.assertEqual(res_2['stage'], 'dispatch')

        # Target role 'dispatcher' without explicit stage still defaults to stage='dispatch'
        st_3, _, res_3 = self._call(
            srv,
            'POST',
            '/api/office/bot-talk',
            {
                'request_id': str(uuid.uuid4()),
                'message': '預設由總指揮受理分流',
                'project': 'beta',
                'target_role': 'dispatcher',
                'priority': 2,
            },
            csrf=True,
        )
        self.assertEqual(st_3, 201, res_3)
        self.assertEqual(res_3['stage'], 'dispatch')


if __name__ == '__main__':
    unittest.main()
