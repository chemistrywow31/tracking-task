"""Security & error-handling tests for TT_ALLOWED_ORIGINS, CSRF-vs-Origin separation, and early-4xx drain."""
import http.client
import json
import os
import runpy
import socket
import tempfile
import threading
import unittest
import uuid
from email.message import Message
from pathlib import Path
from unittest.mock import patch

from ttenv import FIXTURES, load

SERVER = load('server')


class OriginAllowlistParseTests(unittest.TestCase):
    def test_parse_allowed_origins_normalizes_valid_and_ignores_invalid_fail_closed(self):
        parse = SERVER['parse_allowed_origins']
        self.assertEqual(parse(''), frozenset())
        self.assertEqual(parse('   , , '), frozenset())
        self.assertEqual(parse(None), frozenset())

        valid_raw = (
            'https://board.example.com, '
            'https://100.64.0.10:8443, '
            'HTTPS://My-Host.Example.COM:443/, '
            'http://100.64.0.10:80/, '
            'https://[fd7a:115c:a1e0::1]:8443, '
            'https://[fd7a:115c:a1e0::1]:443/'
        )
        self.assertEqual(
            parse(valid_raw),
            frozenset({
                'https://board.example.com',
                'https://100.64.0.10:8443',
                'https://my-host.example.com',
                'http://100.64.0.10',
                'https://[fd7a:115c:a1e0::1]:8443',
                'https://[fd7a:115c:a1e0::1]',
            }),
        )

        # Invalid entries must be ignored fail-closed while preserving any valid sibling.
        invalid_entries = [
            '*',
            'https://*.example.com',
            'https://board.example.com/path',
            'https://board.example.com//',
            'https://board.example.com?a=1',
            'https://board.example.com?',
            'https://board.example.com#frag',
            'https://board.example.com#',
            'https://user:pass' + '@' + 'board.example.com',
            'https://evil.example' + '@' + 'board.example.com',
            'https://board.example.com\\' + '@' + 'evil.example',
            'https://board.example.com:',
            'https://board.example.com:0',
            'https://board.example.com:08443',
            'https://board.example.com:65536',
            'https://board.example.com:abc',
            'javascript://example.com',
            'file:///etc/passwd',
            'ws://board.example.com',
            'null',
            'https://board.example.com\r\nX-Inject: 1',
            'https://exam ple.com',
            'https://a..b.com',
            'https://.example.com',
            'https://example.com.',
            'https://-bad.example.com',
            'https:board.example.com',
            'https://[not-ipv6]:8443',
        ]
        for bad in invalid_entries:
            with self.subTest(bad=bad):
                self.assertEqual(parse(bad), frozenset())
        self.assertEqual(
            parse(','.join(invalid_entries + ['https://good.example.com/'])),
            frozenset({'https://good.example.com'}),
        )

    def test_origin_normalization_rejects_edge_control_chars_and_incoming_whitespace(self):
        parse = SERVER['parse_allowed_origins']
        normalize = SERVER['_normalize_origin']

        # Config parsing permits plain ASCII spaces around commas, never edge CR/LF/TAB/NUL/NBSP.
        self.assertEqual(
            parse('  https://a.example.com ,  https://b.example.com/  '),
            frozenset({'https://a.example.com', 'https://b.example.com'}),
        )
        for bad_cfg in (
            '\nhttps://a.example.com',
            'https://a.example.com\n',
            '\rhttps://a.example.com',
            'https://a.example.com\r',
            '\thttps://a.example.com',
            'https://a.example.com\t',
            '\x00https://a.example.com',
            '\u00a0https://a.example.com',
            'https://a.example.com\u00a0',
        ):
            with self.subTest(bad_cfg=bad_cfg):
                self.assertEqual(parse(bad_cfg), frozenset())
        self.assertEqual(
            parse('\nhttps://bad.example.com, https://good.example.com, https://bad2.example.com\r'),
            frozenset({'https://good.example.com'}),
        )

        # Incoming HTTP Origin header must have zero leading/trailing whitespace or control chars.
        for bad_incoming in (
            ' https://a.example.com',
            'https://a.example.com ',
            '\thttps://a.example.com',
            'https://a.example.com\t',
            '\nhttps://a.example.com',
            'https://a.example.com\r\n',
            'https://a.example.com\u00a0',
            'https://a.example.com/',
        ):
            with self.subTest(bad_incoming=bad_incoming):
                self.assertIsNone(normalize(bad_incoming, allow_trailing_slash=False))
        self.assertEqual(
            normalize('HTTPS://A.Example.COM:443', allow_trailing_slash=False),
            'https://a.example.com',
        )


class DrainSmallBodyDeadlineTests(unittest.TestCase):
    def _make_handler(self, headers_dict, rfile, initial_timeout=5.0):
        handler = SERVER['Handler'].__new__(SERVER['Handler'])
        msg = Message()
        for k, v in headers_dict.items():
            msg[k] = v
        handler.headers = msg
        handler.rfile = rfile

        class FakeConn:
            def __init__(self, timeout):
                self.timeout = timeout
                self.history = []

            def gettimeout(self):
                return self.timeout

            def settimeout(self, value):
                self.timeout = value
                self.history.append(value)

        handler.connection = FakeConn(initial_timeout)
        return handler

    def test_drain_stops_at_total_monotonic_deadline_and_restores_timeout(self):
        now = [100.0]

        class TrickleReader:
            def __init__(self):
                self.calls = 0

            def read1(self, n):
                self.calls += 1
                now[0] += 0.10
                return b'x'

        reader = TrickleReader()
        handler = self._make_handler({'Content-Length': '5000'}, reader, initial_timeout=5.0)
        handler._drain_small_body(clock=lambda: now[0], max_seconds=0.25)

        # 0.00 -> read1 (0.10), 0.10 -> read1 (0.20), 0.20 -> read1 (0.30 >= 0.25) => stops at 3 reads.
        self.assertEqual(reader.calls, 3)
        self.assertEqual(handler.connection.timeout, 5.0)
        self.assertLessEqual(handler.connection.history[0], 0.25)
        self.assertEqual(handler.connection.history[-1], 5.0)

    def test_drain_stops_on_eof_or_socket_timeout_and_restores_timeout(self):
        class EofReader:
            def __init__(self):
                self.chunks = [b'abc', b'']
                self.calls = 0

            def read1(self, n):
                self.calls += 1
                return self.chunks.pop(0)

        reader = EofReader()
        handler = self._make_handler({'Content-Length': '100'}, reader, initial_timeout=None)
        handler._drain_small_body(clock=lambda: 10.0, max_seconds=0.25)
        self.assertEqual(reader.calls, 2)
        self.assertIsNone(handler.connection.timeout)

        class TimeoutReader:
            def read1(self, n):
                raise socket.timeout('timed out')

        handler2 = self._make_handler({'Content-Length': '100'}, TimeoutReader(), initial_timeout=3.5)
        handler2._drain_small_body(clock=lambda: 10.0, max_seconds=0.25)
        self.assertEqual(handler2.connection.timeout, 3.5)

    def test_drain_skips_chunked_zero_or_over_limit_bodies(self):
        class FailIfCalledReader:
            def read1(self, n):
                raise AssertionError('read1 should not be called')

        for headers in (
            {'Content-Length': '10', 'Transfer-Encoding': 'chunked'},
            {'Content-Length': '0'},
            {'Content-Length': str(SERVER['MAX_JSON_BODY'] + 1)},
            {},
        ):
            with self.subTest(headers=headers):
                handler = self._make_handler(headers, FailIfCalledReader(), initial_timeout=5.0)
                handler._drain_small_body(clock=lambda: 1.0, max_seconds=0.25)
                self.assertEqual(handler.connection.history, [])


class OriginAllowlistHttpTests(unittest.TestCase):
    def _start_server(self, env_origins=None):
        folder = tempfile.TemporaryDirectory(prefix='tt-origin-', dir='/tmp')
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        db_path = Path(runpy.run_path(str(FIXTURES / 'make_fixture_db.py'))['make_fixture_db'](str(root)))
        env_patch = {} if env_origins is None else {'TT_ALLOWED_ORIGINS': env_origins}
        with patch.dict(os.environ, env_patch, clear=False):
            if env_origins is None:
                os.environ.pop('TT_ALLOWED_ORIGINS', None)
            srv = SERVER['bind'](0)
        srv.database = db_path
        srv.state_root = root
        srv.config_dir = root / 'config'
        srv.pipelines_path = root / 'config' / 'pipelines.json'
        srv.catalog_path = None
        srv.csrf = 'test-csrf-token-123'
        t = threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        t.start()
        self.addCleanup(lambda: (SERVER['stop_live'](srv), srv.shutdown(), srv.server_close(), t.join(timeout=3)))
        return srv

    def _request(self, srv, method, path, headers=None, body=None):
        host = f'127.0.0.1:{srv.server_port}'
        hdrs = {'Host': host}
        if headers:
            hdrs.update(headers)
        raw_body = None
        if body is not None:
            raw_body = body if isinstance(body, bytes) else json.dumps(body).encode('utf-8')
            hdrs.setdefault('Content-Type', 'application/json')
            hdrs.setdefault('Content-Length', str(len(raw_body)))
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=4)
        try:
            conn.putrequest(method, path, skip_host=True)
            for k, v in hdrs.items():
                conn.putheader(k, v)
            conn.endheaders(raw_body)
            resp = conn.getresponse()
            raw = resp.read()
            parsed = json.loads(raw.decode('utf-8')) if raw and resp.getheader('Content-Type', '').startswith('application/json') else raw
            return resp.status, parsed
        finally:
            conn.close()

    def test_default_empty_allowlist_and_distinct_origin_vs_csrf_errors(self):
        srv = self._start_server(env_origins=None)
        host = f'127.0.0.1:{srv.server_port}'
        payload = {'project': 'demo', 'title': 'Draft A', 'request_id': str(uuid.uuid4())}

        # 1. Cross-origin POST rejected with code='origin' (even with valid CSRF + forged X-Forwarded-*)
        st, body = self._request(
            srv,
            'POST',
            '/api/drafts',
            headers={
                'Origin': 'https://board.example.com',
                'X-CSRF-Token': srv.csrf,
                'X-Forwarded-Host': 'board.example.com',
                'X-Forwarded-Proto': 'https',
            },
            body=payload,
        )
        self.assertEqual(st, 403)
        self.assertEqual(body['code'], 'origin')
        self.assertIn('來源網域未授權', body['message'])

        # 2. Valid loopback Origin with stale/missing CSRF rejected with code='csrf'
        for bad_csrf in ({}, {'X-CSRF-Token': 'stale-token-before-restart'}):
            st, body = self._request(
                srv,
                'POST',
                '/api/drafts',
                headers={'Origin': f'http://{host}', **bad_csrf},
                body=payload,
            )
            self.assertEqual(st, 403)
            self.assertEqual(body['code'], 'csrf')
            self.assertIn('頁面憑證已過期', body['message'])

        # 3. Valid loopback Origin + valid CSRF succeeds
        st, body = self._request(
            srv,
            'POST',
            '/api/drafts',
            headers={'Origin': f'http://{host}', 'X-CSRF-Token': srv.csrf},
            body=payload,
        )
        self.assertEqual(st, 201)
        self.assertTrue(body.get('id'))

    def test_opt_in_allowed_origins_exact_match_and_bypass_rejection(self):
        srv = self._start_server(env_origins='https://board.example.com/, https://100.64.0.10:8443, *, https://bad.example.com/sub')

        # Allowed exact origins succeed when X-CSRF-Token is valid
        for good_origin in (
            'https://board.example.com',
            'https://board.example.com:443',
            'HTTPS://BOARD.EXAMPLE.COM',
            'https://100.64.0.10:8443',
        ):
            st, body = self._request(
                srv,
                'POST',
                '/api/drafts',
                headers={'Origin': good_origin, 'X-CSRF-Token': srv.csrf},
                body={'project': 'demo', 'title': f'Via {good_origin}', 'request_id': str(uuid.uuid4())},
            )
            self.assertEqual(st, 201, good_origin)
            self.assertTrue(body.get('id'))

        # Allowed origin STILL requires valid X-CSRF-Token
        st, body = self._request(
            srv,
            'POST',
            '/api/drafts',
            headers={'Origin': 'https://board.example.com', 'X-CSRF-Token': 'wrong'},
            body={'project': 'demo', 'title': 'No CSRF', 'request_id': str(uuid.uuid4())},
        )
        self.assertEqual(st, 403)
        self.assertEqual(body['code'], 'csrf')

        # Prefix, suffix, scheme, port, trailing-slash, and ignored-wildcard origins MUST stay rejected
        for bad_origin in (
            'https://board.example.com.evil.com',
            'https://evil-board.example.com',
            'http://board.example.com',
            'https://board.example.com:8443',
            'https://board.example.com/',
            'https://100.64.0.10',
            'https://100.64.0.10:8444',
            'https://anything.example.com',
            'https://bad.example.com',
            'null',
        ):
            with self.subTest(bad_origin=bad_origin):
                st, body = self._request(
                    srv,
                    'POST',
                    '/api/drafts',
                    headers={'Origin': bad_origin, 'X-CSRF-Token': srv.csrf},
                    body={'project': 'demo', 'title': 'Bypass', 'request_id': str(uuid.uuid4())},
                )
                self.assertEqual(st, 403)
                self.assertEqual(body['code'], 'origin')

        # Non-loopback Host header STILL rejected even when Origin is allowlisted
        st, body = self._request(
            srv,
            'POST',
            '/api/drafts',
            headers={
                'Host': 'board.example.com',
                'Origin': 'https://board.example.com',
                'X-CSRF-Token': srv.csrf,
            },
            body={'project': 'demo', 'title': 'Bad Host', 'request_id': str(uuid.uuid4())},
        )
        self.assertEqual(st, 403)
        self.assertEqual(body['code'], 'host')

    def test_early_4xx_drains_small_body_for_clean_json_response(self):
        srv = self._start_server(env_origins=None)
        host = f'127.0.0.1:{srv.server_port}'
        # 32 KiB valid JSON body (within MAX_JSON_BODY): server must drain it before closing so
        # the client never sees TCP RST instead of the clean 403/415 JSON response.
        big_body = json.dumps({'pad': 'x' * 32768}).encode('utf-8')

        cases = [
            ('origin', 'https://untrusted.example.com', srv.csrf, 'application/json', 403),
            ('csrf', f'http://{host}', 'expired-csrf', 'application/json', 403),
            ('mime', f'http://{host}', srv.csrf, 'text/plain', 415),
        ]
        for expected_code, origin, token, ctype, expected_status in cases:
            with self.subTest(case=expected_code):
                req = (
                    f'POST /api/drafts HTTP/1.1\r\n'
                    f'Host: {host}\r\n'
                    f'Origin: {origin}\r\n'
                    f'X-CSRF-Token: {token}\r\n'
                    f'Content-Type: {ctype}\r\n'
                    f'Content-Length: {len(big_body)}\r\n'
                    f'Connection: close\r\n\r\n'
                ).encode('ascii') + big_body
                with socket.create_connection(('127.0.0.1', srv.server_port), timeout=4) as sock:
                    sock.sendall(req)
                    chunks = []
                    while True:
                        chunk = sock.recv(4096)
                        if not chunk:
                            break
                        chunks.append(chunk)
                raw = b''.join(chunks)
                head, _, body = raw.partition(b'\r\n\r\n')
                self.assertIn(f' {expected_status} '.encode('ascii'), head.splitlines()[0])
                parsed = json.loads(body.decode('utf-8'))
                self.assertEqual(parsed['code'], expected_code)
                self.assertTrue(parsed['message'])

    def test_http_json_helper_served_as_static_resource(self):
        srv = self._start_server(env_origins=None)
        st, raw = self._request(srv, 'GET', '/http-json.js')
        self.assertEqual(st, 200)
        self.assertIn(b'readJsonResponse', raw)
