"""§8 H series: /api/catalog, model/* POST routes, lock display and the closed register route."""
import contextlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import threading
import unittest
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
SERVER = load('server')
store = SERVER['store']
fixture = runpy.run_path(str(FIXTURES/'make_fixture_db.py'))
models = runpy.run_path(str(FIXTURES/'model_fixtures.py'))
FIXTURE = FIXTURES/'catalog.sample.json'


class Client:
    def __init__(self, port):
        self.port = port
        self.host = f'127.0.0.1:{port}'

    def request(self, method, path, body=None, headers=()):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            client.putrequest(method, path, skip_host=True)
            for name, value in [('Host', self.host), *headers]:
                client.putheader(name, value)
            raw = json.dumps(body).encode() if body is not None else None
            if raw is not None:
                client.putheader('Content-Type', 'application/json')
                client.putheader('Content-Length', str(len(raw)))
            client.endheaders(raw)
            r = client.getresponse()
            return r.status, json.loads(r.read() or b'null')
        finally:
            client.close()

    def post(self, path, body, token):
        return self.request('POST', path, body, [('Origin', 'http://'+self.host), ('X-CSRF-Token', token)])


class ServeCatalogTests(unittest.TestCase):
    """H1 through the real `ui/serve --fixtures --catalog …` process."""
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='tt-', dir='/tmp')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.catalog = self.root/'catalog.json'
        shutil.copyfile(FIXTURE, self.catalog)
        os.chmod(self.catalog, 0o600)
        self.args = [str(BIN/'serve'), '--state-root', str(self.root/'state')]
        self.process = subprocess.Popen(self.args+['--fixtures', '--catalog', str(self.catalog)], cwd='/',
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        line = self.process.stdout.readline().decode()
        self.assertRegex(line, r'^http://127\.0\.0\.1:\d+/\n$')
        self.client = Client(int(line.split(':')[-1][:-2]))
        self.addCleanup(self.stop)

    def stop(self):
        if self.process.poll() is None:
            result = subprocess.run(self.args+['--stop'], capture_output=True, timeout=8)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.process.communicate(timeout=5), (b'', b''))

    def test_h1_catalog(self):
        status, body = self.client.request('GET', '/api/catalog?project=demo')
        self.assertEqual((status, body['status'], body['catalog_version']), (200, 'ok', '2026-12-06.1'))
        harnesses = {h['id']: h for h in body['harnesses']}
        self.assertEqual([h['id'] for h in body['harnesses']], ['claude-code', 'codex', 'agy', 'gemini-cli', 'grok'])
        self.assertEqual((harnesses['codex']['selectable'], harnesses['codex']['blocked_code']), (False, 'harness_not_allowed'))
        cooldown = next(m for m in harnesses['agy']['models'] if m['id'] == 'gemini-2.5-pro')
        self.assertEqual((cooldown['selectable'], cooldown['blocked_code']), (False, 'unavailable'))
        self.assertEqual((harnesses['grok']['selectable'], harnesses['grok']['blocked_code']), (True, None))
        self.assertEqual(body['defaults']['spec']['rule'], 'global#1')
        self.assertNotIn('/Users/', json.dumps(body))
        self.assertEqual(self.client.request('GET', '/api/catalog?project=bad/x')[0], 400)
        self.assertEqual(self.client.request('GET', '/api/catalog?other=1')[0], 400)
        tasks = self.client.request('GET', '/api/tasks')[1]['tasks']
        self.assertEqual(len(tasks), 20)
        self.catalog.unlink()
        status, body = self.client.request('GET', '/api/catalog?project=demo')
        self.assertEqual((status, body['code']), (503, 'catalog_missing'))
        self.assertEqual(set(body), {'code', 'message', 'detail'})


class ModelServerTests(unittest.TestCase):
    """H2–H4 against an in-process server on 127.0.0.1 over a fixture database."""
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = fixture['make_fixture_db'](self.root)
        self.now = int(__import__('time').time())
        models['add_model_fixtures'](self.path, self.now)
        self.catalog = self.root/'catalog.json'
        shutil.copyfile(FIXTURE, self.catalog)
        os.chmod(self.catalog, 0o600)
        server = SERVER['bind']()
        server.database, server.csrf, server.catalog_path = self.path, 'csrf-'+uuid.uuid4().hex, str(self.catalog)
        worker = threading.Thread(target=server.serve_forever, kwargs=dict(poll_interval=.05), daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.token = server.csrf
        self.client = Client(server.server_port)

    def task(self, key):
        return next(t for t in self.client.request('GET', '/api/tasks')[1]['tasks'] if t['id'] == key)

    def test_h2_model_set(self):
        detail = self.client.request('GET', '/api/tasks/LAB-05')[1]
        body = dict(request_id=str(uuid.uuid4()), expected_ui_rev=detail['ui_rev'], segment='dev',
                    harness='claude-code', model='sonnet', effort='medium')
        status, _ = self.client.request('POST', '/api/tasks/LAB-05/model/set', body,
                                        [('Origin', 'http://'+self.client.host)])
        self.assertEqual(status, 403)
        status, result = self.client.post('/api/tasks/LAB-05/model/set', body, self.token)
        self.assertEqual(status, 200)
        self.assertEqual(result['routes']['dev']['label'], 'Claude·sonnet·medium')
        self.assertEqual(set(result['routes']['dev']) - {'history'}, set(store['ROUTE_KEYS']))
        stale = dict(body, request_id=str(uuid.uuid4()), model='opus')
        status, result = self.client.post('/api/tasks/LAB-05/model/set', stale, self.token)
        self.assertEqual((status, result['code']), (409, 'revision'))
        cooldown = dict(body, request_id=str(uuid.uuid4()), expected_ui_rev=detail['ui_rev']+1, harness='agy', model='gemini-2.5-pro', effort='high')
        status, result = self.client.post('/api/tasks/LAB-05/model/set', cooldown, self.token)
        self.assertEqual((status, result['code'], result['until']), (422, 'unavailable', '2099-01-01T00:00:00+08:00'))
        reset = dict(request_id=str(uuid.uuid4()), expected_ui_rev=detail['ui_rev']+1, force=False)
        status, result = self.client.post('/api/tasks/LAB-05/model/defaults', reset, self.token)
        self.assertEqual((status, result['routes']['spec']['origin']), (200, 'default'))

    def test_h3_lock_follows_wake(self):
        routes = self.task('LAB-03')['routes']
        self.assertTrue(routes['dev']['locked'])
        self.assertEqual(routes['dev']['snapshot']['model'], 'opus')
        self.assertEqual(routes['dev']['model'], 'sonnet')
        db = store['connection'](self.path)
        with contextlib.closing(db):
            db.execute("UPDATE wake SET delivery='obsolete' WHERE task_id='LAB-03' AND reason='ready'")
        routes = self.task('LAB-03')['routes']
        self.assertFalse(routes['dev']['locked'])
        self.assertIsNotNone(routes['dev']['snapshot'])
        ship = self.task('LAB-07')['routes']['ship']
        self.assertEqual((ship['selectable'], ship['blocked_code']), (False, 'unavailable'))

    def test_h4_register_not_exposed(self):
        before = self.client.request('GET', '/api/tasks/LAB-04')[1]
        body = dict(request_id=str(uuid.uuid4()), expected_ui_rev=before['ui_rev'], version=1)
        status, result = self.client.post('/api/tasks/LAB-04/draft/register', body, self.token)
        self.assertEqual((status, result['code']), (404, 'missing'))
        after = self.client.request('GET', '/api/tasks/LAB-04')[1]
        self.assertEqual((after['state'], after['ui_rev']), (before['state'], before['ui_rev']))


if __name__ == '__main__':
    unittest.main()
