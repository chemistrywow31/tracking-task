"""PR-4b: static ETag / Last-Modified / 304, the serialized /api/tasks cache, the tasks / sense split of the live stream,
and writes that survive concurrent reads.

Everything runs against a temporary database, a temporary static directory and a random loopback port.
"""
from concurrent.futures import ThreadPoolExecutor
import contextlib
from email.utils import formatdate
import http.client
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock
import uuid

from ttenv import FIXTURES, load
import ui_synth
from tt.ops import hook_ping
from tt.ui import dbconn, events, projects as projects_mod

SERVER = load('server')
STORE = load('store')
MIGRATE = load('migrate')

STRONG_ETAG = r'^"[0-9a-f]+-[0-9a-f]+"$'
BODY_ETAG = r'^"[0-9a-f]{32}"$'
CLOCK = 1_900_000_000
OLD_DATE = 'Thu, 01 Jan 2026 00:00:00 GMT'


class SseClient:
    def __init__(self, port, timeout=3):
        self.conn = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
        self.conn.request('GET', '/api/events', headers={'Host': f'127.0.0.1:{port}'})
        self.response = self.conn.getresponse()

    def frame(self):
        """Next SSE block as [event, data dict]; keepalive comments are skipped."""
        lines = []
        while True:
            line = self.response.readline()
            if not line:
                return None
            text = line.decode('utf-8').rstrip('\n')
            if text == '':
                if lines and not lines[0].startswith(':'):
                    fields = dict(row.split(': ', 1) for row in lines if ': ' in row)
                    return [fields.get('event'), json.loads(fields.get('data', 'null'))]
                lines = []
                continue
            lines.append(text)

    def close(self):
        self.response.close()
        self.conn.close()


class CacheAndSseApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-pr4b-')
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.now = int(time.time())
        self.db_path = ui_synth.new_db(self.root, name='tasks.sqlite3', migrated=True)
        projects_mod.apply_004(self.db_path)
        MIGRATE['ensure_req_groups'](self.db_path)
        MIGRATE['ensure_ai_native'](self.db_path)
        self.catalog = self.root / 'catalog.json'
        shutil.copyfile(FIXTURES / 'catalog.sample.json', self.catalog)
        os.chmod(self.catalog, 0o600)
        self.static_dir = self.root / 'static'
        (self.static_dir / 'office').mkdir(parents=True)
        (self.static_dir / 'assets' / 'office').mkdir(parents=True)
        (self.static_dir / 'rpg').mkdir()
        (self.static_dir / 'assets' / 'rpg').mkdir(parents=True)

        db = sqlite3.connect(self.db_path)
        for i, state in enumerate(('running', 'ready', 'waiting', 'review', 'closed', 'draft')):
            ui_synth.add_task(db, f'alpha-{i}', 'alpha' if i % 2 else 'beta', state, self.now,
                              title=f'快取測試任務 {i}', priority=i % 4, sort_key=float(i),
                              segment=('dev', 'spec', 'ship')[i % 3], runner='active' if state == 'running' else 'idle')
        db.execute(
            """INSERT INTO harness_session(session_key,task_id,harness,state,handle,worktree_path,started_at,last_seen_at)
               VALUES ('claude:s-1','alpha-0','claude','active','dev-1','/srv/work/alpha-dev-1',?,?)""",
            (self.now - 600, self.now - 30))
        db.commit()
        db.close()

    # ------------------------------------------------------------------ helpers

    def _start(self, clock=None):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.root / 'hub-absent.sqlite3')
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(self.catalog)
        srv.static_dir = self.static_dir
        srv.office_prefs_path = str(self.root / 'office-prefs.json')
        srv.office_packs_dir = str(self.root / 'packs')
        srv.pipelines_path = str(self.root / 'pipelines.json')
        if clock is not None:
            srv.tasks_cache = SERVER['TasksCache'](clock=clock)
        srv.stop_event = threading.Event()
        srv.events_hub = events.Hub(srv.database, srv.stop_event, tick=0.05, hub_db=srv.hub_db).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _req(self, srv, method, path, headers=None, body=None, host=None, csrf=True):
        host = host or f'127.0.0.1:{srv.server_port}'
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=10)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            conn.putheader('Host', host)
            for name, value in (headers or {}).items():
                for one in (value if isinstance(value, (list, tuple)) else [value]):
                    conn.putheader(name, one)
            raw = None
            if body is not None:
                raw = json.dumps(body).encode()
                if csrf:
                    conn.putheader('Origin', 'http://' + host)
                    conn.putheader('X-CSRF-Token', srv.csrf)
                conn.putheader('Content-Type', 'application/json')
                conn.putheader('Content-Length', str(len(raw)))
            conn.endheaders(raw)
            r = conn.getresponse()
            data = r.read()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, data
        finally:
            conn.close()

    def _uncached_tasks(self, srv, now):
        """What GET /api/tasks answered before the cache existed: read, add asset_ver, serialize."""
        with contextlib.closing(STORE['connection'](srv.database, True)) as db:
            db.execute('BEGIN')
            result = STORE['read'](db, None, 'tasks', catalog_path=srv.catalog_path, now=now)
        return json.dumps(dict(result, asset_ver=srv.asset_ver), ensure_ascii=False).encode()

    def _sql(self, *statements):
        db = sqlite3.connect(self.db_path)
        try:
            for st in statements:
                db.execute(*st) if isinstance(st, tuple) else db.execute(st)
            db.commit()
        finally:
            db.close()

    def _assert_secure(self, hdrs, where=''):
        self.assertEqual(hdrs.get('content-security-policy'), SERVER['CSP'], where)
        self.assertEqual(hdrs.get('x-content-type-options'), 'nosniff', where)

    def _dispatch(self, srv, title, retries=4):
        """POST /api/studio/dispatch; a 503 busy is the documented retryable answer, anything else is returned."""
        body = dict(request_id=str(uuid.uuid4()), project='alpha', title=title, priority=2, stage='dev', wake=False)
        seen = []
        for _ in range(retries):
            st, hdrs, raw = self._req(srv, 'POST', '/api/studio/dispatch', body=body)
            seen.append(st)
            if st != 503:
                break
            time.sleep(0.05)
        return seen, hdrs, raw

    # ------------------------------------------------------------------ B1: static ETag / 304

    def test_static_subdir_etag_no_cache_and_conditional_304(self):
        files = {
            '/office/office-core.js': (self.static_dir / 'office' / 'office-core.js', b'export const A = 1;\n', 'text/javascript; charset=utf-8'),
            '/assets/office/desk.png': (self.static_dir / 'assets' / 'office' / 'desk.png', b'\x89PNG\r\n\x1a\n' + b'p' * 4096, 'image/png'),
            '/static/rpg/rpg-view.js': (self.static_dir / 'rpg' / 'rpg-view.js', b'export const R = 2;\n', 'text/javascript; charset=utf-8'),
            '/rpg/rpg.css': (self.static_dir / 'rpg' / 'rpg.css', b'.rpg{display:block}\n', 'text/css; charset=utf-8'),
            '/static/assets/rpg/map.png': (self.static_dir / 'assets' / 'rpg' / 'map.png', b'\x89PNG' + b'm' * 2048, 'image/png'),
            '/assets/rpg/atlas.json': (self.static_dir / 'assets' / 'rpg' / 'atlas.json', b'{"frames":3}', 'application/json; charset=utf-8'),
        }
        for path, data, _ in files.values():
            path.write_bytes(data)
        srv = self._start()

        for url, (path, data, ctype) in files.items():
            with self.subTest(url=url):
                st, hdrs, body = self._req(srv, 'GET', url)
                self.assertEqual((st, body), (200, data))
                etag = hdrs.get('etag')
                self.assertRegex(etag, STRONG_ETAG)
                self.assertEqual(hdrs.get('cache-control'), 'no-cache')
                self.assertEqual(hdrs.get('content-type'), ctype)
                self.assertEqual(hdrs.get('content-length'), str(len(data)))
                self.assertEqual(hdrs.get('x-asset-version'), srv.asset_ver)
                self._assert_secure(hdrs, url)

                # HEAD: same validator, no body
                st, hh, body = self._req(srv, 'HEAD', url)
                self.assertEqual((st, body), (200, b''))
                self.assertEqual((hh.get('etag'), hh.get('cache-control'), hh.get('content-length')),
                                 (etag, 'no-cache', str(len(data))))

                # The validator is stable while the file is untouched
                self.assertEqual(self._req(srv, 'GET', url)[1].get('etag'), etag)

                # Every matching form of If-None-Match answers 304 with an empty body
                for inm in (etag, 'W/' + etag, f'"other", {etag}', f'"a-b",W/{etag} , "c"', '*', ['"x"', etag]):
                    for method in ('GET', 'HEAD'):
                        with self.subTest(inm=inm, method=method):
                            st, nh, body = self._req(srv, method, url, headers={'If-None-Match': inm})
                            self.assertEqual(st, 304)
                            self.assertEqual(body, b'')
                            self.assertEqual(nh.get('etag'), etag)
                            self.assertEqual(nh.get('cache-control'), 'no-cache')
                            self.assertEqual(nh.get('x-asset-version'), srv.asset_ver)
                            self._assert_secure(nh, url)
                            self.assertNotIn('content-length', nh)
                            self.assertNotIn('content-type', nh)

                # Anything else is a full 200
                bare = etag.strip('"')
                off_by_one = '"' + bare[:-1] + ('1' if bare[-1] == '0' else '0') + '"'
                for inm in ('"deadbeef-1"', bare, 'W/' + bare, off_by_one, '', '"', ',,', f'"{bare}x"'):
                    with self.subTest(miss=inm):
                        st, mh, body = self._req(srv, 'GET', url, headers={'If-None-Match': inm})
                        self.assertEqual((st, body), (200, data))
                        self.assertEqual((mh.get('etag'), mh.get('cache-control')), (etag, 'no-cache'))

        # A 304 is decided from the file's metadata alone: the content is never read
        url = '/assets/office/desk.png'
        etag = self._req(srv, 'GET', url)[1]['etag']
        with mock.patch.object(SERVER['os'], 'fdopen', side_effect=AssertionError('304 must not read the file')):
            self.assertEqual(self._req(srv, 'GET', url, headers={'If-None-Match': etag})[0], 304)

        # A changed file: the old validator no longer matches, the new body and a new validator come back
        path, old, _ = files['/office/office-core.js']
        old_etag = self._req(srv, 'GET', '/office/office-core.js')[1]['etag']
        path.write_bytes(b'export const A = 2; // edited\n')
        st, hdrs, body = self._req(srv, 'GET', '/office/office-core.js', headers={'If-None-Match': old_etag})
        self.assertEqual((st, body), (200, b'export const A = 2; // edited\n'))
        self.assertNotEqual(hdrs['etag'], old_etag)
        self.assertEqual(self._req(srv, 'GET', '/office/office-core.js', headers={'If-None-Match': hdrs['etag']})[0], 304)

        # Same size, different content and time: still a different validator
        before = self._req(srv, 'GET', url)[1]['etag']
        png = files[url][0]
        info = png.stat()
        png.write_bytes(b'\x89PNG\r\n\x1a\n' + b'q' * 4096)
        os.utime(png, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000))
        st, hdrs, body = self._req(srv, 'GET', url, headers={'If-None-Match': before})
        self.assertEqual((st, body[-4:]), (200, b'qqqq'))
        self.assertNotEqual(hdrs['etag'], before)

        # A deleted file is a clean 404 even when the client still holds its validator
        png.unlink()
        st, hdrs, body = self._req(srv, 'GET', url, headers={'If-None-Match': before})
        self.assertEqual(st, 404)
        self.assertNotIn('etag', hdrs)

    def test_static_last_modified_lets_an_http10_browser_revalidate(self):
        """A browser ignores the ETag of an HTTP/1.0 response and revalidates with If-Modified-Since alone, so
        static files carry Last-Modified too. It is compared as an exact token and only once it is safe."""
        js = self.static_dir / 'office' / 'office-core.js'
        png = self.static_dir / 'assets' / 'office' / 'desk.png'
        js.write_bytes(b'export const A = 1;\n')
        png.write_bytes(b'\x89PNG\r\n\x1a\n' + b'p' * 1024)
        t0 = 1_700_000_000
        os.utime(js, ns=(t0 * 10**9, t0 * 10**9 + 750_000_000))    # 0.75 s into the second: rounded down
        os.utime(png, ns=(t0 * 10**9, (t0 + 60) * 10**9))
        srv = self._start()

        for url, path, lm in (('/office/office-core.js', js, formatdate(t0, usegmt=True)),
                              ('/assets/office/desk.png', png, formatdate(t0 + 60, usegmt=True))):
            with self.subTest(url=url):
                data = path.read_bytes()
                st, hdrs, body = self._req(srv, 'GET', url)
                self.assertEqual((st, body, hdrs.get('last-modified'), hdrs.get('cache-control')), (200, data, lm, 'no-cache'))
                etag = hdrs['etag']
                self.assertEqual(self._req(srv, 'HEAD', url)[1].get('last-modified'), lm)

                # The browser's revalidation: the date it was given, sent back unchanged
                for method in ('GET', 'HEAD'):
                    for since in (lm, '  ' + lm + ' '):
                        st, nh, body = self._req(srv, method, url, headers={'If-Modified-Since': since})
                        self.assertEqual((st, body), (304, b''))
                        self.assertEqual((nh.get('etag'), nh.get('last-modified'), nh.get('cache-control')), (etag, lm, 'no-cache'))
                        self.assertEqual(nh.get('x-asset-version'), srv.asset_ver)
                        self._assert_secure(nh, url)
                        self.assertNotIn('content-length', nh)
                        self.assertNotIn('content-type', nh)

                # Any other date is a full response, a later one included: the date is a token, not a threshold
                later = formatdate(time.time() + 86400, usegmt=True)
                for since in (OLD_DATE, later, formatdate(t0 + 1, usegmt=True), lm.replace('GMT', '+0000'), 'yesterday', ''):
                    with self.subTest(since=since):
                        st, mh, body = self._req(srv, 'GET', url, headers={'If-Modified-Since': since})
                        self.assertEqual((st, body, mh.get('last-modified')), (200, data, lm))

                # If-None-Match decides alone whenever it is sent
                st, _, body = self._req(srv, 'GET', url, headers={'If-None-Match': '"other-1"', 'If-Modified-Since': lm})
                self.assertEqual((st, body), (200, data))
                st, _, body = self._req(srv, 'GET', url, headers={'If-None-Match': etag, 'If-Modified-Since': OLD_DATE})
                self.assertEqual((st, body), (304, b''))

        # A 304 by date is also decided from the metadata alone
        lm = formatdate(t0 + 60, usegmt=True)
        with mock.patch.object(SERVER['os'], 'fdopen', side_effect=AssertionError('304 must not read the file')):
            self.assertEqual(self._req(srv, 'GET', '/assets/office/desk.png', headers={'If-Modified-Since': lm})[0], 304)

        # An edit moves the date: the browser's old one no longer matches and it gets the new file
        old_lm = formatdate(t0, usegmt=True)
        js.write_bytes(b'export const A = 2;\n')
        os.utime(js, ns=(t0 * 10**9, (t0 + 5) * 10**9))
        st, hdrs, body = self._req(srv, 'GET', '/office/office-core.js', headers={'If-Modified-Since': old_lm})
        self.assertEqual((st, body, hdrs.get('last-modified')), (200, b'export const A = 2;\n', formatdate(t0 + 5, usegmt=True)))

        # A file restored with an OLDER time than the browser's copy is still a change
        os.utime(js, ns=(t0 * 10**9, (t0 - 3600) * 10**9))
        st, hdrs, body = self._req(srv, 'GET', '/office/office-core.js', headers={'If-Modified-Since': formatdate(t0 + 5, usegmt=True)})
        self.assertEqual((st, body), (200, b'export const A = 2;\n'))

        # Written during the current second (or stamped in the future): a second edit inside that second would
        # be invisible to a date, so no Last-Modified is offered and a date never validates it. The ETag still does.
        fresh_second = int(time.time()) + 30
        os.utime(js, ns=(t0 * 10**9, fresh_second * 10**9))
        st, hdrs, body = self._req(srv, 'GET', '/office/office-core.js')
        self.assertEqual((st, body), (200, b'export const A = 2;\n'))
        self.assertNotIn('last-modified', hdrs)
        st, nh, body = self._req(srv, 'GET', '/office/office-core.js',
                                 headers={'If-Modified-Since': formatdate(fresh_second, usegmt=True)})
        self.assertEqual((st, body), (200, b'export const A = 2;\n'))
        self.assertNotIn('last-modified', nh)
        st, nh, _ = self._req(srv, 'GET', '/office/office-core.js', headers={'If-None-Match': hdrs['etag']})
        self.assertEqual(st, 304)
        self.assertNotIn('last-modified', nh)

        # The rule itself, on the boundary: the second of the last write must be over
        info = js.stat()
        second = info.st_mtime_ns // 10**9
        validators = SERVER['static_validators']
        self.assertEqual([name for name, _ in validators(info, now=second)], ['ETag'])
        self.assertEqual([name for name, _ in validators(info, now=second + 0.999)], ['ETag'])
        self.assertEqual(dict(validators(info, now=second + 1)).get('Last-Modified'), formatdate(second, usegmt=True))
        self.assertEqual([name for name, _ in validators(info, now=second - 5)], ['ETag'])

    def test_static_security_checks_run_before_any_conditional_answer(self):
        office = self.static_dir / 'office'
        assets = self.static_dir / 'assets' / 'office'
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'secret.js').write_bytes(b'TOP_SECRET_LEAK_MARKER')
        (outside / 'secret.png').write_bytes(b'OUTSIDE_PNG_MARKER')
        (self.static_dir / 'app.js').write_bytes(b'ROOT_APP_JS')
        (office / 'valid.js').write_bytes(b'export const OK = 1;\n')
        (office / '.hidden.js').write_bytes(b'HIDDEN_FILE')
        (office / 'evil.py').write_bytes(b'print(1)\n')
        (office / 'pic.png').write_bytes(b'\x89PNG')
        (assets / 'evil.js').write_bytes(b'alert(1)\n')
        (assets / 'page.html').write_bytes(b'<html></html>')
        os.symlink(outside / 'secret.js', office / 'sym-file.js')
        os.symlink(outside, office / 'sym-dir')
        os.symlink(outside / 'secret.png', assets / 'sym-pic.png')
        os.symlink(outside / 'missing.png', assets / 'dangling.png')
        (self.static_dir / 'rpg' / 'ok.js').write_bytes(b'export const R = 1;\n')
        srv = self._start()

        blocked = [
            '/office/valid.js?v=1', '/office/valid.js?v=' + srv.asset_ver, '/office/valid.js#frag',
            '/assets/office/atlas.json?x=1', '/office/../app.js', '/office/sub/../../app.js',
            '/office/%2e%2e/app.js', '/office/%2e%2e%2fapp.js', '/office/..%2fapp.js', '/office/sub\\valid.js',
            '/office/sub%5cvalid.js', '/office/valid.js%00.css', '/office//valid.js', '/office/valid.js/',
            '/office/.hidden.js', '/office/evil.py', '/office/pic.png', '/assets/office/evil.js',
            '/assets/office/page.html', '/office/sym-file.js', '/office/sym-dir/secret.js',
            '/assets/office/sym-pic.png', '/assets/office/dangling.png', '/office/missing.js',
            '/static/rpg/ok.js?x=1', '/static/rpg/ok.js?v=1&x=2', '/static/rpg/ok.js?v=a?b', '/static/rpg/../app.js',
        ]
        for path in blocked:
            for method in ('GET', 'HEAD'):
                for cond in ({'If-None-Match': '*'}, {'If-None-Match': '"0-0"'}, {'If-Modified-Since': OLD_DATE}, None):
                    with self.subTest(path=path, method=method, cond=cond):
                        st, hdrs, raw = self._req(srv, method, path, headers=cond)
                        self.assertIn(st, (400, 403, 404), f'{method} {path} -> {st}')
                        self.assertNotIn('etag', hdrs)
                        self.assertNotIn('last-modified', hdrs)
                        self.assertEqual(hdrs.get('cache-control'), 'no-store')
                        self._assert_secure(hdrs, path)
                        for marker in (b'TOP_SECRET_LEAK_MARKER', b'OUTSIDE_PNG_MARKER', b'ROOT_APP_JS', str(self.root).encode()):
                            self.assertNotIn(marker, raw)

        # The version query the RPG routes already allowed still works and is validated the same way
        st, hdrs, body = self._req(srv, 'GET', '/static/rpg/ok.js?v=' + srv.asset_ver)
        self.assertEqual((st, body), (200, b'export const R = 1;\n'))
        self.assertEqual(self._req(srv, 'GET', '/static/rpg/ok.js?v=' + srv.asset_ver,
                                   headers={'If-None-Match': hdrs['etag']})[0], 304)

        # Host check comes first; a wrong Host never learns whether a validator matches
        etag = self._req(srv, 'GET', '/office/valid.js')[1]['etag']
        for method in ('GET', 'HEAD'):
            st, hdrs, raw = self._req(srv, method, '/office/valid.js', headers={'If-None-Match': etag}, host='evil.test')
            self.assertEqual(st, 403)
            self.assertNotIn('etag', hdrs)
        # POST never serves or validates a static file
        st, hdrs, _ = self._req(srv, 'POST', '/office/valid.js', headers={'If-None-Match': '*'}, body={})
        self.assertEqual(st, 404)
        self.assertEqual(hdrs.get('cache-control'), 'no-store')
        st, _, _ = self._req(srv, 'POST', '/office/valid.js', headers={'If-None-Match': '*'}, body={}, csrf=False)
        self.assertEqual(st, 403)

        # A symlinked base directory is refused with or without a validator
        sym_static = self.root / 'sym-static'
        sym_static.mkdir()
        os.symlink(outside, sym_static / 'office')
        srv.static_dir = sym_static
        for inm in ('*', None):
            st, hdrs, raw = self._req(srv, 'GET', '/office/secret.js', headers={'If-None-Match': inm} if inm else None)
            self.assertEqual(st, 403)
            self.assertNotIn(b'TOP_SECRET_LEAK_MARKER', raw)
            self.assertNotIn('etag', hdrs)

    def test_root_resources_validate_and_the_page_itself_stays_no_store(self):
        srv = self._start()
        for url, (filename, mime) in SERVER['RESOURCES'].items():
            if url == '/':
                continue
            with self.subTest(url=url):
                data = (SERVER['STATIC'] / filename).read_bytes()
                st, hdrs, body = self._req(srv, 'GET', url)
                self.assertEqual((st, body), (200, data))
                self.assertRegex(hdrs.get('etag'), STRONG_ETAG)
                self.assertEqual(hdrs.get('cache-control'), 'no-cache')
                self.assertTrue(hdrs.get('content-type', '').startswith(mime))
                self._assert_secure(hdrs, url)
                for inm in (hdrs['etag'], 'W/' + hdrs['etag'], '*'):
                    st, nh, body = self._req(srv, 'GET', url, headers={'If-None-Match': inm})
                    self.assertEqual((st, body), (304, b''))
                    self.assertEqual((nh.get('etag'), nh.get('cache-control')), (hdrs['etag'], 'no-cache'))
                    self._assert_secure(nh, url)
                self.assertEqual(self._req(srv, 'GET', url, headers={'If-None-Match': '"nope"'})[0], 200)
                want = dict(SERVER['static_validators']((SERVER['STATIC'] / filename).stat()))
                self.assertEqual((hdrs['etag'], hdrs.get('last-modified')), (want['ETag'], want.get('Last-Modified')))
                if 'Last-Modified' in want:
                    st, nh, body = self._req(srv, 'GET', url, headers={'If-Modified-Since': want['Last-Modified']})
                    self.assertEqual((st, body), (304, b''))
                    self.assertEqual((nh.get('etag'), nh.get('last-modified'), nh.get('cache-control')),
                                     (want['ETag'], want['Last-Modified'], 'no-cache'))
                    self.assertEqual(self._req(srv, 'GET', url, headers={'If-Modified-Since': OLD_DATE})[0], 200)
                # Exact paths only, as before: a query string is not a static file
                st, qh, _ = self._req(srv, 'GET', url + '?v=' + srv.asset_ver, headers={'If-None-Match': '*'})
                self.assertEqual(st, 404)
                self.assertEqual(qh.get('cache-control'), 'no-store')
                self.assertNotIn('etag', qh)

        # The page embeds the per-start CSRF token: never cacheable, never a 304
        for path in ('/', '/?view=list', '/?view=office'):
            for cond in (None, {'If-None-Match': '*'}, {'If-None-Match': '"0-0"'}, {'If-Modified-Since': OLD_DATE},
                         {'If-Modified-Since': formatdate(time.time() + 86400, usegmt=True)}):
                st, hdrs, body = self._req(srv, 'GET', path, headers=cond)
                self.assertEqual(st, 200)
                self.assertIn(srv.csrf.encode(), body)
                self.assertEqual(hdrs.get('cache-control'), 'no-store')
                self.assertNotIn('etag', hdrs)
                self.assertNotIn('last-modified', hdrs)
                self._assert_secure(hdrs, path)

    # ------------------------------------------------------------------ /api/* stays no-store

    def test_every_api_response_stays_no_store(self):
        srv = self._start()
        gets = [
            '/api/tasks', '/api/tasks/alpha-0', '/api/tasks/alpha-5/draft', '/api/tasks/missing', '/api/groups',
            '/api/groups?status=active', '/api/dashboard', '/api/dashboard?days=7', '/api/dashboard?days=x',
            '/api/projects', '/api/sense', '/api/quota', '/api/catalog', '/api/pipelines', '/api/office/prefs',
            '/api/office/packs', '/api/office/handoffs', '/api/office/decisions', '/api/office/blocked-asks',
            '/api/office/pack-asset/none/a.png', '/api/studio/events', '/api/rpg/state', '/api/rpg/nope',
            '/api/events/poll?since=x', '/api/parallel/capabilities', '/api/parallel/groups', '/api/nope',
            '/api/v1/hooks/claude/stop',
        ]
        statuses = {}
        for path in gets:
            for inm in (None, '*'):
                with self.subTest(path=path, inm=inm):
                    st, hdrs, _ = self._req(srv, 'GET', path, headers={'If-None-Match': inm} if inm else None)
                    statuses[path] = st
                    self.assertNotEqual(st, 500, path)
                    self.assertEqual(hdrs.get('cache-control'), 'no-store', path)
                    self._assert_secure(hdrs, path)
                    self.assertNotIn('last-modified', hdrs, path)
                    if path != '/api/tasks':
                        # Only the task list has a validator; nothing else under /api/ answers 304
                        self.assertNotEqual(st, 304, path)
                        self.assertNotIn('etag', hdrs, path)
            # A date never validates an API response, the task list included
            for since in (OLD_DATE, formatdate(time.time() + 86400, usegmt=True)):
                st, hdrs, _ = self._req(srv, 'GET', path, headers={'If-Modified-Since': since})
                self.assertNotEqual(st, 304, path)
                self.assertEqual(hdrs.get('cache-control'), 'no-store', path)
        for path in ('/api/tasks/alpha-0', '/api/groups', '/api/dashboard', '/api/projects', '/api/sense',
                     '/api/pipelines', '/api/office/prefs', '/api/studio/events', '/api/rpg/state'):
            self.assertEqual(statuses[path], 200, path)

        # The task list: 200 and 304 are both no-store
        st, hdrs, _ = self._req(srv, 'GET', '/api/tasks')
        self.assertEqual((st, hdrs.get('cache-control')), (200, 'no-store'))
        st, nh, body = self._req(srv, 'GET', '/api/tasks', headers={'If-None-Match': hdrs['etag']})
        self.assertEqual((st, body, nh.get('cache-control')), (304, b'', 'no-store'))
        self._assert_secure(nh)

        # Writes and their refusals
        for body, csrf, want in (
            (dict(request_id=str(uuid.uuid4()), project='alpha', title='快取標頭派單', priority=2, stage='dev', wake=False), True, 201),
            (dict(project='alpha'), True, 400),
            (dict(project='alpha', title='x'), False, 403),
        ):
            st, hdrs, _ = self._req(srv, 'POST', '/api/studio/dispatch', body=body, csrf=csrf)
            self.assertEqual((st, hdrs.get('cache-control')), (want, 'no-store'))
            self._assert_secure(hdrs)

        # The stream and its slot probe
        sse = SseClient(srv.server_port)
        self.addCleanup(sse.close)
        self.assertEqual(sse.response.getheader('Cache-Control'), 'no-store')
        self.assertEqual(sse.response.getheader('X-Content-Type-Options'), 'nosniff')
        st, hdrs, _ = self._req(srv, 'HEAD', '/api/events')
        self.assertEqual((st, hdrs.get('cache-control')), (200, 'no-store'))

    # ------------------------------------------------------------------ B2: /api/tasks ETag + bytes cache

    def test_tasks_etag_cache_serves_identical_bytes_and_follows_every_write(self):
        clock = [CLOCK]
        srv = self._start(clock=lambda: clock[0])
        cache = srv.tasks_cache

        st, hdrs, first = self._req(srv, 'GET', '/api/tasks')
        self.assertEqual(st, 200)
        etag = hdrs.get('etag')
        self.assertRegex(etag, BODY_ETAG)
        self.assertEqual(hdrs.get('cache-control'), 'no-store')
        self.assertEqual(hdrs.get('content-type'), 'application/json; charset=utf-8')
        self.assertEqual(hdrs.get('content-length'), str(len(first)))
        self.assertEqual(first, self._uncached_tasks(srv, CLOCK), 'built body is byte-identical to the uncached one')
        self.assertEqual((cache.hits, cache.misses), (0, 1))
        self.assertEqual(json.loads(first)['asset_ver'], srv.asset_ver)
        self.assertEqual(len(json.loads(first)['tasks']), 6)

        # Nothing written: the same bytes and the same validator, served from memory
        for n in range(1, 4):
            st, hdrs, again = self._req(srv, 'GET', '/api/tasks')
            self.assertEqual((st, hdrs.get('etag')), (200, etag))
            self.assertEqual(again, first)
            self.assertEqual((cache.hits, cache.misses), (n, 1))

        # A client holding the validator gets an empty 304; it is not a cache instruction (still no-store)
        for inm in (etag, 'W/' + etag, f'"zzz", {etag}', '*'):
            st, nh, body = self._req(srv, 'GET', '/api/tasks', headers={'If-None-Match': inm})
            self.assertEqual((st, body), (304, b''))
            self.assertEqual((nh.get('etag'), nh.get('cache-control')), (etag, 'no-store'))
            self._assert_secure(nh)
            self.assertNotIn('content-length', nh)
        st, hdrs, body = self._req(srv, 'GET', '/api/tasks', headers={'If-None-Match': '"' + '0' * 32 + '"'})
        self.assertEqual((st, body), (200, first))

        # The detail and draft routes are not cached and carry no validator
        st, hdrs, _ = self._req(srv, 'GET', '/api/tasks/alpha-0', headers={'If-None-Match': '*'})
        self.assertEqual(st, 200)
        self.assertNotIn('etag', hdrs)
        self.assertEqual(self._req(srv, 'GET', '/api/tasks?x=1')[0], 404)

        def expect_fresh(why, old_etag, changed=True):
            misses = cache.misses
            st, hdrs, body = self._req(srv, 'GET', '/api/tasks', headers={'If-None-Match': old_etag})
            self.assertEqual(body if st == 200 else None, self._uncached_tasks(srv, clock[0]) if st == 200 else None, why)
            if changed:
                self.assertEqual(st, 200, why)
                self.assertNotEqual(hdrs['etag'], old_etag, why)
            self.assertEqual(cache.misses, misses + 1, why + ': rebuilt exactly once')
            again = self._req(srv, 'GET', '/api/tasks')
            self.assertEqual(again[2], self._uncached_tasks(srv, clock[0]), why)
            self.assertEqual(cache.misses, misses + 1, why + ': then served from memory')
            return again[1]['etag']

        # 1. A write through the API
        seen, _, raw = self._dispatch(srv, '寫入後 ETag 必須改變')
        self.assertEqual(seen[-1], 201)
        new_id = json.loads(raw)['id']
        etag2 = expect_fresh('API write', etag)
        self.assertIn(new_id, {t['id'] for t in json.loads(self._req(srv, 'GET', '/api/tasks')[2])['tasks']})

        # 2. A write from outside the server (the CLI, another process)
        self._sql("UPDATE task SET title='外部改名', rev=rev+1 WHERE id='alpha-1'")
        etag3 = expect_fresh('external write', etag2)

        # 3. A write the content revision cannot see (same length, no rev bump): the file signature catches it
        self._sql("UPDATE task SET title='外部又改' WHERE id='alpha-1'")
        etag4 = expect_fresh('write invisible to data_rev', etag3)
        self.assertIn('外部又改', self._req(srv, 'GET', '/api/tasks')[2].decode())

        # 4. A heartbeat: live_seen_at is part of the body, so the cached copy is not reused
        self._sql(("UPDATE harness_session SET last_seen_at=? WHERE session_key='claude:s-1'", (self.now + 5,)))
        etag5 = expect_fresh('heartbeat', etag4)
        row = next(t for t in json.loads(self._req(srv, 'GET', '/api/tasks')[2])['tasks'] if t['id'] == 'alpha-0')
        self.assertEqual(row['live_seen_at'], self.now + 5)

        # 5. The model catalog file
        info = self.catalog.stat()
        os.utime(self.catalog, ns=(info.st_atime_ns, info.st_mtime_ns + 5_000_000_000))
        expect_fresh('catalog touched', etag5, changed=False)
        etag6 = self._req(srv, 'GET', '/api/tasks')[1]['etag']
        self.assertEqual(etag6, etag5, 'same bytes after a rebuild keep the same validator')

        # 6. Time alone: within the window the copy is reused, past it the body is rebuilt for the new clock
        hits, misses = cache.hits, cache.misses
        clock[0] = (CLOCK // cache.ttl) * cache.ttl + cache.ttl - 1 if CLOCK % cache.ttl == 0 else clock[0]
        self._req(srv, 'GET', '/api/tasks')
        self.assertEqual((cache.hits, cache.misses), (hits + 1, misses))
        clock[0] += 3600
        st, hdrs, body = self._req(srv, 'GET', '/api/tasks')
        self.assertEqual(cache.misses, misses + 1)
        self.assertEqual(body, self._uncached_tasks(srv, clock[0]))
        self.assertNotEqual(hdrs['etag'], etag6, 'idle minutes moved with the clock, so the bytes and the validator did')
        self.assertEqual(self._req(srv, 'GET', '/api/tasks', headers={'If-None-Match': etag6})[0], 200)

        # 7. A failed read is answered as before and never stored
        misses = cache.misses
        clock[0] += 3600
        with mock.patch.dict(SERVER['store'], read=mock.Mock(side_effect=sqlite3.OperationalError('database is locked'))), \
                mock.patch('sys.stderr'):
            st, hdrs, body = self._req(srv, 'GET', '/api/tasks', headers={'If-None-Match': '*'})
        self.assertEqual((st, json.loads(body)['code'], hdrs.get('retry-after')), (503, 'busy', '1'))
        self.assertNotIn('etag', hdrs)
        self.assertEqual(hdrs.get('cache-control'), 'no-store')
        st, _, body = self._req(srv, 'GET', '/api/tasks')
        self.assertEqual((st, body), (200, self._uncached_tasks(srv, clock[0])))
        self.assertEqual(cache.misses, misses + 1)

    def test_tasks_cache_builds_once_for_a_burst_of_concurrent_requests(self):
        db = sqlite3.connect(self.db_path)
        for i in range(300):
            ui_synth.add_task(db, f'bulk-{i:03}', ('alpha', 'beta', 'gamma')[i % 3], 'closed' if i % 5 else 'ready',
                              self.now, title=f'大量任務 {i:03}', priority=i % 4, sort_key=float(100 + i))
        db.commit()
        db.close()
        srv = self._start(clock=lambda: CLOCK)
        cache = srv.tasks_cache
        builds = []
        real_read = SERVER['store']['read']

        def counted(*args, **kwargs):
            if len(args) > 1 and args[1] is None and (args[2] if len(args) > 2 else kwargs.get('view', 'tasks')) == 'tasks':
                builds.append(threading.get_ident())
                time.sleep(0.05)  # hold the build open so the whole burst piles up behind it
            return real_read(*args, **kwargs)

        with mock.patch.dict(SERVER['store'], read=counted):
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(lambda _: self._req(srv, 'GET', '/api/tasks'), range(8)))
        self.assertEqual([r[0] for r in results], [200] * 8)
        self.assertEqual(len({r[2] for r in results}), 1, 'every request of the burst got the same bytes')
        self.assertEqual(len({r[1]['etag'] for r in results}), 1)
        self.assertEqual(len(builds), 1, 'the list was read and serialized once for the whole burst')
        self.assertEqual((cache.misses, cache.hits), (1, 7))
        self.assertEqual(results[0][2], self._uncached_tasks(srv, CLOCK))
        self.assertEqual(len(json.loads(results[0][2])['tasks']), 306)

        # A second burst after a write: one rebuild, and nobody is handed the old bytes
        self._sql("UPDATE task SET title='爆量後改名', rev=rev+1 WHERE id='bulk-000'")
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: self._req(srv, 'GET', '/api/tasks'), range(8)))
        self.assertEqual({r[2] for r in results}, {self._uncached_tasks(srv, CLOCK)})
        self.assertEqual(cache.misses, 2)

    # ------------------------------------------------------------------ B3: tasks_rev / sense_rev and the stream

    def test_content_revision_ignores_heartbeats_and_liveness_revision_tracks_them(self):
        db = events.read_only(self.db_path)
        self.addCleanup(db.close)
        revs = lambda: (events.data_rev(db), events.sense_rev(db))  # noqa: E731
        tasks0, sense0 = revs()
        self.assertTrue(tasks0 and sense0)

        heartbeats = [
            ("UPDATE harness_session SET last_seen_at=last_seen_at+15 WHERE session_key='claude:s-1'",),
            ("""INSERT INTO hook_delivery(harness,dedupe_key,raw_event,canonical_event,task_id,external_session_id,
                                           status,detail_code,occurred_at,seen_at)
                VALUES ('claude','claude:s-9:1','PostToolUse','heartbeat_active',NULL,'claude:s-9','applied','alpha:dev',?,?)""",
             (self.now, self.now)),
            ("UPDATE hook_delivery SET seen_at=seen_at+15",),
            ("""INSERT INTO hook_delivery(harness,dedupe_key,raw_event,canonical_event,task_id,external_session_id,
                                           status,detail_code,occurred_at,seen_at)
                VALUES ('claude','claude:s-9:2','PostToolUse','heartbeat_active',NULL,'claude:s-9','applied','alpha:dev',?,?)""",
             (self.now, self.now)),
        ]
        seen_sense = {sense0}
        for st in heartbeats:
            self._sql(st)
            tasks, sense = revs()
            self.assertEqual(tasks, tasks0, f'a heartbeat must not move the content revision: {st[0][:60]}')
            self.assertNotIn(sense, seen_sense, f'every heartbeat moves the liveness revision: {st[0][:60]}')
            seen_sense.add(sense)

        # Real changes move the content revision; none of them is mistaken for a heartbeat
        content = [
            "UPDATE task SET title='改名', rev=rev+1 WHERE id='alpha-1'",
            "UPDATE task SET ui_rev=ui_rev+1 WHERE id='alpha-2'",
            "INSERT INTO event VALUES ('fixture','k1','alpha-1',NULL,'sample',1,1,NULL)",
            "UPDATE task SET paused=1, paused_at=1 WHERE id='alpha-1'",
            # A session stops, a new one starts, and an active one moves to another task: the task views show all three
            "UPDATE harness_session SET state='idle', ended_at=last_seen_at WHERE session_key='claude:s-1'",
            "UPDATE harness_session SET state='active', ended_at=NULL WHERE session_key='claude:s-1'",
            """INSERT INTO harness_session(session_key,task_id,harness,state,started_at,last_seen_at)
               VALUES ('codex:s-2','alpha-3','codex','active',1,1)""",
            "UPDATE harness_session SET task_id='alpha-1' WHERE session_key='codex:s-2'",
        ]
        previous = tasks0
        for st in content:
            self._sql(st)
            tasks = events.data_rev(db)
            self.assertNotEqual(tasks, previous, st[:70])
            previous = tasks

        # A database without the heartbeat tables: content revision works, liveness revision is empty
        plain = ui_synth.new_db(self.root, name='plain.sqlite3', migrated=True)  # 001/002 only: no harness tables
        pdb = events.read_only(plain)
        self.addCleanup(pdb.close)
        self.assertEqual(events.sense_rev(pdb), '')
        self.assertTrue(events.data_rev(pdb))

    def test_sense_endpoint_gives_each_live_worker_its_last_seen_time(self):
        """A heartbeat no longer makes the page refetch its tasks, so /api/sense carries what the task cards
        show from it: which task each live worker is on and when it was last seen."""
        srv = self._start()

        def workers():
            st, hdrs, body = self._req(srv, 'GET', '/api/sense')
            self.assertEqual((st, hdrs.get('cache-control')), (200, 'no-store'))
            return {w['task_id']: w for w in json.loads(body)['active_workers'] if w.get('source') == 'hook'}

        def task_seen():
            tasks = json.loads(self._req(srv, 'GET', '/api/tasks')[2])['tasks']
            return next(t for t in tasks if t['id'] == 'alpha-0')['live_seen_at']

        first = workers()['alpha-0']
        self.assertEqual(first['seen_at'], self.now - 30)
        self.assertEqual(task_seen(), self.now - 30)

        # One heartbeat: the same worker, a later time, and it is the time the task list would report
        def content_rev():
            with contextlib.closing(sqlite3.connect(self.db_path)) as db:
                return events.data_rev(db)

        rev = content_rev()
        self._sql(("UPDATE harness_session SET last_seen_at=? WHERE session_key='claude:s-1'", (self.now - 4,)))
        self.assertEqual(content_rev(), rev)
        beat = workers()['alpha-0']
        self.assertEqual(beat['seen_at'], self.now - 4)
        self.assertEqual({k: v for k, v in beat.items() if k not in ('seen_at', 'age_text')},
                         {k: v for k, v in first.items() if k not in ('seen_at', 'age_text')})
        self.assertEqual(task_seen(), self.now - 4)

        # A worker known only from its heartbeat deliveries carries the time of the latest one
        self._sql((
            """INSERT INTO hook_delivery(harness,dedupe_key,raw_event,canonical_event,task_id,external_session_id,
                                         status,detail_code,occurred_at,seen_at)
               VALUES ('claude','claude:s-9:1','PostToolUse','heartbeat_active','alpha-1','claude:s-9','applied','alpha:dev',?,?)""",
            (self.now - 9, self.now - 9)))
        self.assertEqual(workers()['alpha-1']['seen_at'], self.now - 9)

    def test_stream_sends_sense_for_heartbeats_and_changed_for_task_writes(self):
        srv = self._start()
        sse = SseClient(srv.server_port)
        self.addCleanup(sse.close)
        kind, hello = sse.frame()
        self.assertEqual(kind, 'hello')
        rev0 = hello['rev']
        self.assertEqual(hello.get('asset_ver'), srv.asset_ver)

        def poll(since):
            return json.loads(self._req(srv, 'GET', '/api/events/poll?since=' + since)[2])

        # 1. harness_session.last_seen_at alone -> one light `sense`, content revision untouched
        self._sql("UPDATE harness_session SET last_seen_at=last_seen_at+15 WHERE session_key='claude:s-1'")
        kind, data = sse.frame()
        self.assertEqual(kind, 'sense')
        self.assertEqual(data['rev'], rev0)
        self.assertTrue(data['sense_rev'])
        self.assertEqual(data.get('asset_ver'), srv.asset_ver)
        self.assertIn('ts', data)
        self.assertEqual(srv.events_hub.watcher.current(), rev0)
        self.assertFalse(poll(rev0)['changed'], 'the polling fallback does not report a heartbeat as a change either')
        sense1 = data['sense_rev']

        # 2. hook_delivery.seen_at alone -> `sense` again, with a new liveness revision
        self._sql(("""INSERT INTO hook_delivery(harness,dedupe_key,raw_event,canonical_event,task_id,external_session_id,
                                                 status,detail_code,occurred_at,seen_at)
                      VALUES ('claude','claude:s-9:1','PostToolUse','heartbeat_active',NULL,'claude:s-9','applied','alpha:dev',?,?)""",
                    (self.now, self.now)))
        kind, data = sse.frame()
        self.assertEqual((kind, data['rev']), ('sense', rev0))
        self.assertNotEqual(data['sense_rev'], sense1)
        self._sql("UPDATE hook_delivery SET seen_at=seen_at+15")
        kind, data = sse.frame()
        self.assertEqual((kind, data['rev']), ('sense', rev0))

        # 3. The real heartbeat writer (an agent with no open task reporting in) is a `sense` too, within one tick
        wt = self.root / 'workspaces' / 'solo-proj' / 'solo-dev-1'
        wt.mkdir(parents=True)
        t0 = time.monotonic()
        out = hook_ping.record_heartbeat(runtime='claude', event='session_start', cwd=str(wt),
                                         session_id='sess-pr4b-1', db_path=str(self.db_path))
        self.assertEqual(out.get('action'), 'written', out)
        kind, data = sse.frame()
        self.assertEqual((kind, data['rev']), ('sense', rev0))
        self.assertLess((time.monotonic() - t0) * 1000, 250)

        # 4. A task write -> `changed` with a new content revision (the existing contract)
        self._sql("UPDATE task SET title='串流改名', rev=rev+1 WHERE id='alpha-1'")
        kind, data = sse.frame()
        self.assertEqual(kind, 'changed')
        rev1 = data['rev']
        self.assertNotEqual(rev1, rev0)
        self.assertNotIn('sense_rev', data)
        self.assertTrue(poll(rev0)['changed'])
        self.assertEqual(poll(rev1), dict(changed=False, rev=rev1, asset_ver=srv.asset_ver))

        # 5. A task write and a heartbeat in the same commit -> exactly one `changed`, no trailing `sense`
        self._sql("UPDATE task SET title='同時變更', rev=rev+1 WHERE id='alpha-2'",
                  "UPDATE harness_session SET last_seen_at=last_seen_at+15 WHERE session_key='claude:s-1'")
        kind, data = sse.frame()
        self.assertEqual(kind, 'changed')
        rev2 = data['rev']
        self.assertNotEqual(rev2, rev1)
        # ...so the very next frame belongs to the next write
        self._sql("UPDATE task SET title='接著再改', rev=rev+1 WHERE id='alpha-3'")
        kind, data = sse.frame()
        self.assertEqual(kind, 'changed')
        self.assertNotEqual(data['rev'], rev2)

        # 6. A session going idle changes what the task views show: that is content, not a heartbeat
        self._sql("UPDATE harness_session SET state='idle', last_seen_at=last_seen_at+15, ended_at=last_seen_at WHERE session_key='claude:s-1'")
        kind, data = sse.frame()
        self.assertEqual(kind, 'changed')

        # 7. A write through the API pokes the stream: `changed`, and /api/sense stays tiny next to /api/tasks
        seen, _, _ = self._dispatch(srv, '串流派單')
        self.assertEqual(seen[-1], 201)
        kind, data = sse.frame()
        self.assertEqual(kind, 'changed')
        sense_len = len(self._req(srv, 'GET', '/api/sense')[2])
        tasks_len = len(self._req(srv, 'GET', '/api/tasks')[2])
        self.assertLess(sense_len, 2048)
        self.assertGreater(tasks_len, sense_len * 3)

    # ------------------------------------------------------------------ B4: writes beside concurrent reads

    def test_reader_handles_cannot_write_and_do_not_block_writers_in_this_process(self):
        for label, opener in (('store.connection(readonly)', lambda: STORE['connection'](self.db_path, True)),
                              ('events.read_only', lambda: events.read_only(self.db_path)),
                              ('dbconn.reader', lambda: dbconn.reader(self.db_path))):
            with self.subTest(reader=label):
                ro = opener()
                self.addCleanup(ro.close)
                for sql in ("INSERT INTO event VALUES ('x','k','alpha-1',NULL,'sample',1,1,NULL)",
                            "UPDATE task SET title='nope'", 'DELETE FROM task', 'CREATE TABLE leak(a)', 'BEGIN IMMEDIATE'):
                    with self.assertRaises(sqlite3.OperationalError, msg=sql) as raised:
                        ro.execute(sql)
                    self.assertIn('readonly', str(raised.exception))
                # The root cause of the old 500: a reader holding its snapshot while a writer in the same
                # process starts. The writer must get its lock (a `mode=ro` reader made this fail at once).
                if not ro.in_transaction:
                    ro.execute('BEGIN')
                self.assertEqual(ro.execute('SELECT count(*) FROM task').fetchone()[0], 6)
                rw = STORE['connection'](self.db_path)
                try:
                    rw.execute('BEGIN IMMEDIATE')
                    rw.execute("UPDATE task SET next_action='讀寫並行' WHERE id='alpha-1'")
                    ro.rollback()   # the reader finishes; only then can the commit take its exclusive lock
                    rw.execute('COMMIT')
                finally:
                    rw.close()
                ro.close()
        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute("SELECT next_action FROM task WHERE id='alpha-1'").fetchone()[0], '讀寫並行')
        self.assertEqual(db.execute('SELECT count(*) FROM task').fetchone()[0], 6)
        db.close()

        # A read-only file still opens (nothing in this process can write it, so mode=ro is safe there)
        frozen = ui_synth.new_db(self.root, name='frozen.sqlite3', migrated=False)
        os.chmod(frozen, 0o400)
        self.addCleanup(os.chmod, frozen, 0o600)
        ro = dbconn.reader(frozen)
        self.addCleanup(ro.close)
        self.assertEqual(ro.execute('SELECT count(*) FROM task').fetchone()[0], 0)
        with self.assertRaises(sqlite3.OperationalError):
            ro.execute("INSERT INTO event VALUES ('x','k','a',NULL,'sample',1,1,NULL)")
        with self.assertRaises(sqlite3.OperationalError):
            dbconn.reader(self.root / 'missing.sqlite3')
        self.assertFalse((self.root / 'missing.sqlite3').exists(), 'a reader never creates a database')

        # Lock contention is retryable (503 busy); anything else is not
        def err(message, code=None):
            exc = sqlite3.OperationalError(message)
            if code is not None:
                exc.sqlite_errorcode = code
            return exc
        for exc, want in ((err('database is locked', 5), True), (err('database table is locked', 6), True),
                          (err('database is locked', 261), True), (err('disk I/O error', dbconn.SQLITE_IOERR_LOCK), True),
                          (err('database is locked'), True), (err('disk I/O error', 10), False),
                          (err('disk I/O error', 266), False), (err('disk I/O error'), False),
                          (err('no such column: x', 1), False)):
            self.assertEqual(dbconn.busy(exc), want, (str(exc), getattr(exc, 'sqlite_errorcode', None)))
        self.assertIs(SERVER['db_busy'], dbconn.busy)

    def test_writes_never_fail_while_reads_run_concurrently(self):
        srv = self._start()
        reads = ('/api/tasks', '/api/groups', '/api/dashboard?days=7', '/api/rpg/state', '/api/studio/events',
                 '/api/office/handoffs', '/api/projects', '/api/tasks/alpha-0', '/api/quota')
        stop = threading.Event()
        read_status = {}
        lock = threading.Lock()

        def reader(offset):
            n = 0
            while not stop.is_set():
                path = reads[(offset + n) % len(reads)]
                n += 1
                try:
                    st = self._req(srv, 'GET', path)[0]
                except OSError as exc:  # pragma: no cover - reported below
                    st = type(exc).__name__
                with lock:
                    read_status[(path, st)] = read_status.get((path, st), 0) + 1

        threads = [threading.Thread(target=reader, args=(i,), daemon=True) for i in range(8)]
        err = mock.patch('sys.stderr')
        stderr = err.start()
        self.addCleanup(err.stop)
        for t in threads:
            t.start()
        try:
            dispatched, toggled = [], []
            for i in range(30):
                seen, _, raw = self._dispatch(srv, f'並發派單 {i:02}')
                dispatched.append(seen)
                self.assertNotIn(500, seen, raw)
            # The other write path (store.write) under the same load
            for i in range(10):
                task = json.loads(self._req(srv, 'GET', '/api/tasks/alpha-1')[2])
                for _ in range(4):
                    st, _, raw = self._req(srv, 'POST', '/api/tasks/alpha-1/' + ('resume' if task['paused'] else 'pause'),
                                           body=dict(request_id=str(uuid.uuid4()), expected_ui_rev=task['ui_rev']))
                    if st != 503:
                        break
                toggled.append(st)
        finally:
            stop.set()
            for t in threads:
                t.join(5)
        self.assertEqual([s[-1] for s in dispatched], [201] * 30, dispatched)
        self.assertEqual(toggled, [200] * 10)
        self.assertGreater(sum(read_status.values()), 30, 'the reads really ran beside the writes')
        bad = {k: v for k, v in read_status.items() if k[1] not in (200, 503)}
        self.assertEqual(bad, {}, 'a read is answered 200, or 503 busy while a commit holds the lock; never 500')
        logged = ''.join(str(c.args[0]) for c in stderr.write.call_args_list if c.args)
        self.assertNotIn('disk I/O error', logged)
        self.assertNotIn('Traceback', logged)
        db = sqlite3.connect(self.db_path)
        self.assertEqual(db.execute("SELECT count(*) FROM task WHERE title LIKE '並發派單 %'").fetchone()[0], 30)
        db.close()


if __name__ == '__main__':
    unittest.main()
