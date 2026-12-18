"""PR-2C loopback HTTP hook endpoint (/api/v1/hooks/<harness>/<event>) security & integration tests."""
import http.client
import io
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

from ttenv import BIN, FIXTURES, load  # noqa: E402

SERVER = load('server')
CORE = load('track')
MIGRATE = load('migrate')
import tt.core_ops as ops  # noqa: E402


def _make_db(folder):
    db_path = Path(folder) / 'tasks.sqlite3'
    db = CORE['connect'](db_path)
    db.close()
    MIGRATE['ensure_ai_native'](db_path)
    return db_path


class LoopbackHookHttpSecurityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='tt-hk-', dir='/tmp')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.db_path = _make_db(self.root)
        self.token = secrets.token_urlsafe(24)
        self.token_file = self.root / 'hook-token'
        self.token_file.write_text(self.token + '\n', encoding='utf-8')
        self.token_file.chmod(0o600)

        self.server = SERVER['bind']()
        self.server.database = self.db_path
        self.server.csrf = secrets.token_urlsafe(24)
        self.server.catalog_path = None
        self.server.hook_enabled = True
        self.server.hook_token_path = str(self.token_file)
        threading.Thread(target=self.server.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(SERVER['stop_live'], self.server)
        self.port = self.server.server_port

    def request(self, method, path, headers=(), body=None):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            client.putrequest(method, path, skip_host=True)
            for name, val in headers:
                client.putheader(name, val)
            client.endheaders(body)
            resp = client.getresponse()
            self.assertEqual(resp.getheader('X-Content-Type-Options'), 'nosniff')
            self.assertEqual(resp.getheader('Content-Security-Policy'), SERVER['CSP'])
            return resp.status, resp.read()
        finally:
            client.close()

    def auth_headers(self, body_len, *, use_x_header=False, token=None):
        tok = self.token if token is None else token
        hdrs = [
            ('Host', f'127.0.0.1:{self.port}'),
            ('Content-Type', 'application/json'),
            ('Content-Length', str(body_len)),
        ]
        if use_x_header:
            hdrs.append(('X-TT-Hook-Token', tok))
        else:
            hdrs.append(('Authorization', f'Bearer {tok}'))
        return hdrs

    def seed_running_task(self, tid='http-t1'):
        db = CORE['connect'](self.db_path)
        try:
            ops.intake(db, dict(task_id=tid, project='demo', title='HTTP hook task', new_project=True), now=1000)
            res = ops.claim_task(db, dict(task_id=tid, expect_rev=1, actor=dict(harness='claude-code')), now=1010)
            return res['task']['run_id']
        finally:
            db.close()

    def test_disabled_by_default(self):
        srv = SERVER['bind']()
        srv.database = self.db_path
        srv.csrf = secrets.token_urlsafe(16)
        srv.catalog_path = None
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        p = srv.server_port

        client = http.client.HTTPConnection('127.0.0.1', p, timeout=4)
        try:
            body = b'{}'
            client.putrequest('POST', '/api/v1/hooks/claude-code/progress', skip_host=True)
            client.putheader('Host', f'127.0.0.1:{p}')
            client.putheader('Content-Type', 'application/json')
            client.putheader('Content-Length', str(len(body)))
            client.endheaders(body)
            resp = client.getresponse()
            data = json.loads(resp.read())
            self.assertEqual((resp.status, data['code']), (404, 'hook_disabled'))
        finally:
            client.close()

    def test_strict_loopback_host_and_origin_rejections(self):
        body = b'{}'
        # Reject localhost, cross-host, wrong port, missing Host, duplicate Host.
        for bad_hosts in (
            [('Host', f'localhost:{self.port}')],
            [('Host', f'evil.example:{self.port}')],
            [('Host', f'0.0.0.0:{self.port}')],
            [('Host', '127.0.0.1:9999')],
            [],
            [('Host', f'127.0.0.1:{self.port}'), ('Host', f'127.0.0.1:{self.port}')],
        ):
            hdrs = bad_hosts + [
                ('Authorization', f'Bearer {self.token}'),
                ('Content-Type', 'application/json'),
                ('Content-Length', str(len(body))),
            ]
            status, _ = self.request('POST', '/api/v1/hooks/claude-code/progress', hdrs, body)
            self.assertEqual(status, 403, bad_hosts)

        # Reject browser Origin header on hook endpoint.
        hdrs = self.auth_headers(len(body)) + [('Origin', f'http://127.0.0.1:{self.port}')]
        status, _ = self.request('POST', '/api/v1/hooks/claude-code/progress', hdrs, body)
        self.assertEqual(status, 403)

    def test_token_auth_0600_and_symlink_and_zero_token_echo(self):
        body = b'{}'
        # Wrong / missing / duplicate token -> 401 and never echoes token.
        wrong_tok = secrets.token_urlsafe(24)
        for hdrs in (
            [('Host', f'127.0.0.1:{self.port}'), ('Content-Type', 'application/json'), ('Content-Length', '2')],
            self.auth_headers(len(body), token=wrong_tok),
            self.auth_headers(len(body), use_x_header=True, token=wrong_tok),
            self.auth_headers(len(body)) + [('Authorization', f'Bearer {self.token}')],
        ):
            err = io.StringIO()
            with mock.patch('sys.stderr', err):
                status, raw = self.request('POST', '/api/v1/hooks/claude-code/progress', hdrs, body)
            self.assertEqual(status, 401)
            self.assertNotIn(self.token.encode(), raw)
            self.assertNotIn(wrong_tok.encode(), raw)
            self.assertNotIn(self.token, err.getvalue())
            self.assertNotIn(wrong_tok, err.getvalue())

        # Non-0600 token file (e.g. 0644) -> refused (503) without echoing token.
        self.token_file.chmod(0o644)
        try:
            status, raw = self.request('POST', '/api/v1/hooks/claude-code/progress', self.auth_headers(len(body)), body)
            self.assertEqual(status, 503)
            self.assertEqual(json.loads(raw)['code'], 'hook_token_unavailable')
            self.assertNotIn(self.token.encode(), raw)
        finally:
            self.token_file.chmod(0o600)

        # Symlink token file -> refused via O_NOFOLLOW (503).
        sym_tok = self.root / 'sym-token'
        os.symlink(self.token_file, sym_tok)
        old_path = self.server.hook_token_path
        self.server.hook_token_path = str(sym_tok)
        try:
            status, raw = self.request('POST', '/api/v1/hooks/claude-code/progress', self.auth_headers(len(body)), body)
            self.assertEqual(status, 503)
            self.assertEqual(json.loads(raw)['code'], 'hook_token_unavailable')
        finally:
            self.server.hook_token_path = old_path

    def test_oversized_invalid_json_duplicate_keys_and_method_query_rejections(self):
        # Non-POST rejected (405).
        status, _ = self.request('GET', '/api/v1/hooks/claude-code/progress',
                                 [('Host', f'127.0.0.1:{self.port}'), ('Authorization', f'Bearer {self.token}')])
        self.assertEqual(status, 405)

        # Query string rejected (400).
        status, _ = self.request('POST', '/api/v1/hooks/claude-code/progress?token=abc', self.auth_headers(2), b'{}')
        self.assertEqual(status, 400)

        # Wrong Content-Type -> 415.
        hdrs_mime = [
            ('Host', f'127.0.0.1:{self.port}'), ('Authorization', f'Bearer {self.token}'),
            ('Content-Type', 'text/plain'), ('Content-Length', '2'),
        ]
        self.assertEqual(self.request('POST', '/api/v1/hooks/claude-code/progress', hdrs_mime, b'{}')[0], 415)

        # Missing Content-Length -> 411.
        hdrs_nolen = [
            ('Host', f'127.0.0.1:{self.port}'), ('Authorization', f'Bearer {self.token}'),
            ('Content-Type', 'application/json'),
        ]
        self.assertEqual(self.request('POST', '/api/v1/hooks/claude-code/progress', hdrs_nolen, b'{}')[0], 411)

        # Oversized (> 64 KiB) -> 413.
        big = b'{"summary":"' + (b'a' * 66000) + b'"}'
        self.assertEqual(self.request('POST', '/api/v1/hooks/claude-code/progress', self.auth_headers(len(big)), big)[0], 413)

        # Invalid JSON, non-object JSON, duplicate keys -> 400.
        for bad_body in (b'{not-json', b'[1,2,3]', b'{"summary":"a","summary":"b"}'):
            status, raw = self.request('POST', '/api/v1/hooks/claude-code/progress',
                                       self.auth_headers(len(bad_body)), bad_body)
            self.assertEqual(status, 400, bad_body)
            self.assertEqual(json.loads(raw)['code'], 'invalid_json')

    def test_valid_hook_roundtrip_and_zero_secret_leakage(self):
        run_id = self.seed_running_task('http-t1')
        payload = json.dumps({
            'task_id': 'http-t1', 'run_id': run_id, 'native_event_id': 'http-ev-1',
            'summary': 'Loopback hook update',
            'not_run': [{'check': 'smoke', 'reason': 'skipped'}],
            'findings': {'high': [], 'advisory': ['Minor note']},
        }).encode('utf-8')
        status, raw = self.request('POST', '/api/v1/hooks/claude-code/progress',
                                   self.auth_headers(len(payload)), payload)
        self.assertEqual(status, 200, raw)
        res = json.loads(raw)
        self.assertTrue(res['ok'])
        self.assertEqual((res['canonical_event'], res['status'], res['deduplicated']), ('progress', 'applied', False))
        self.assertEqual(res['verification']['not_run'][0]['check'], 'smoke')

        # X-TT-Hook-Token duplicate replay -> 200 deduplicated=True.
        status2, raw2 = self.request('POST', '/api/v1/hooks/claude-code/progress',
                                     self.auth_headers(len(payload), use_x_header=True), payload)
        self.assertEqual(status2, 200)
        self.assertTrue(json.loads(raw2)['deduplicated'])

        # Space-padded secret rejected with 422, zero writes, zero leak in response or stderr.
        sec = 'sk-' + 'httpsecretvalue12345'
        bad_payload = json.dumps({
            'task_id': 'http-t1', 'run_id': run_id, 'summary': (' ' * 9000) + sec,
        }).encode('utf-8')
        err = io.StringIO()
        with mock.patch('sys.stderr', err):
            status3, raw3 = self.request('POST', '/api/v1/hooks/claude-code/progress',
                                         self.auth_headers(len(bad_payload)), bad_payload)
        self.assertEqual(status3, 422)
        self.assertEqual(json.loads(raw3)['code'], 'sensitive_input')
        self.assertNotIn(sec.encode(), raw3)
        self.assertNotIn(sec, err.getvalue())
        db = sqlite3.connect(self.db_path)
        try:
            all_rows = ' '.join(
                str(r)
                for tbl in ('task', 'event', 'hook_delivery', 'notification_outbox', 'harness_session')
                for r in db.execute(f'SELECT * FROM "{tbl}"').fetchall()
            )
            self.assertNotIn(sec, all_rows)
        finally:
            db.close()

    def test_serve_cli_flag_hook_token_file_and_default_disabled(self):
        # Verify bin/serve without --hook-token-file disables /api/v1/hooks/*.
        srv_root = self.root / 'serve-state'
        srv_root.mkdir(mode=0o700)
        (srv_root / 'tasks.sqlite3').mkdir()
        proc = subprocess.Popen(
            [str(BIN / 'serve'), '--state-root', str(srv_root), '--fixtures'],
            cwd='/', stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            line = proc.stdout.readline().decode()
            port = int(line.split(':')[-1][:-2])
            client = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
            try:
                client.putrequest('POST', '/api/v1/hooks/codex/progress', skip_host=True)
                client.putheader('Host', f'127.0.0.1:{port}')
                client.putheader('Content-Type', 'application/json')
                client.putheader('Content-Length', '2')
                client.endheaders(b'{}')
                resp = client.getresponse()
                self.assertEqual(resp.status, 404)
            finally:
                client.close()
        finally:
            subprocess.run([str(BIN / 'serve'), '--state-root', str(srv_root), '--stop'],
                           capture_output=True, timeout=8)
            out, err = proc.communicate(timeout=5)
            self.assertEqual((out, err), (b'', b''))

        # Verify bin/serve --production --hook-token-file enables authenticated loopback hook ingress cleanly.
        prod_root = self.root / 'serve-prod'
        prod_root.mkdir(mode=0o700)
        prod_db = _make_db(prod_root)
        db = CORE['connect'](prod_db)
        try:
            ops.intake(db, dict(task_id='prod-hk', project='demo', title='Prod hook test', new_project=True), now=1000)
            run_id = ops.claim_task(db, dict(task_id='prod-hk', expect_rev=1, actor=dict(harness='codex')), now=1010)['task']['run_id']
        finally:
            db.close()
        proc2 = subprocess.Popen(
            [str(BIN / 'serve'), '--state-root', str(prod_root), '--production',
             '--hook-token-file', str(self.token_file)],
            cwd='/', stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        try:
            line2 = proc2.stdout.readline().decode()
            port2 = int(line2.split(':')[-1][:-2])
            body = json.dumps({'task_id': 'prod-hk', 'run_id': run_id, 'summary': 'Subprocess ok',
                               'native_event_id': 'sub-ev-1'}).encode('utf-8')
            client2 = http.client.HTTPConnection('127.0.0.1', port2, timeout=4)
            try:
                client2.putrequest('POST', '/api/v1/hooks/codex/progress', skip_host=True)
                client2.putheader('Host', f'127.0.0.1:{port2}')
                client2.putheader('Authorization', f'Bearer {self.token}')
                client2.putheader('Content-Type', 'application/json')
                client2.putheader('Content-Length', str(len(body)))
                client2.endheaders(body)
                resp2 = client2.getresponse()
                data2 = json.loads(resp2.read())
                self.assertEqual((resp2.status, data2['ok'], data2['status']), (200, True, 'applied'))
            finally:
                client2.close()
        finally:
            subprocess.run([str(BIN / 'serve'), '--state-root', str(prod_root), '--stop'],
                           capture_output=True, timeout=8)
            out2, err2 = proc2.communicate(timeout=5)
            self.assertEqual((out2, err2), (b'', b''))


if __name__ == '__main__':
    unittest.main()
