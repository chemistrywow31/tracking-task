"""§8 W series: /api/quota, parallel/set, model/chain_*, Stage C read keys, no child processes, fixture demo."""
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
SERVER = load('server')
store = SERVER['store']
fixture = runpy.run_path(str(FIXTURES/'make_fixture_db.py'))
models = runpy.run_path(str(FIXTURES/'model_fixtures.py'))
ROUTING_FIXTURE = FIXTURES/'model-catalog-routing.json'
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

    def get(self, path):
        return self.request('GET', path)

    def post(self, path, body, token):
        return self.request('POST', path, body, [('Origin', 'http://'+self.host), ('X-CSRF-Token', token)])


class RoutingServerBase(unittest.TestCase):
    stage_c_demo = False

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        home = mock.patch.dict(os.environ, HOME=str(self.root/'home'), GG_TRACKING_QUOTA_SEARCH_DIRS='')
        home.start()
        self.addCleanup(home.stop)
        self.catalog = self.root/'catalog.json'
        shutil.copyfile(ROUTING_FIXTURE, self.catalog)
        os.chmod(self.catalog, 0o600)
        self.path = fixture['make_fixture_db'](self.root)
        self.now = int(time.time())
        models['add_model_fixtures'](self.path, self.now,
                                     **(dict(catalog_path=str(self.catalog)) if self.stage_c_demo else {}))
        server = SERVER['bind']()
        server.database, server.csrf, server.catalog_path = self.path, 'csrf-'+uuid.uuid4().hex, str(self.catalog)
        worker = threading.Thread(target=server.serve_forever, kwargs=dict(poll_interval=.05), daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.server = server
        self.token = server.csrf
        self.client = Client(server.server_port)

    def detail(self, key):
        status, body = self.client.get('/api/tasks/'+key)
        self.assertEqual(status, 200, body)
        return body

    def task(self, key):
        return next(t for t in self.client.get('/api/tasks')[1]['tasks'] if t['id'] == key)

    def body(self, key, **fields):
        return dict(request_id=str(uuid.uuid4()), expected_ui_rev=self.detail(key)['ui_rev'], **fields)


class RoutingServerTests(RoutingServerBase):
    def test_w1_quota(self):
        status, body = self.client.get('/api/quota')
        self.assertEqual((status, body['entries'], body['ttl_seconds']), (200, [], 900))
        self.assertLessEqual(abs(body['now'] - int(time.time())), 5)
        track = load('track')
        db = store['connection'](self.path)
        try:
            db.execute('BEGIN IMMEDIATE')
            now = int(time.time())
            entry = dict(harness='codex', pool='default', state='ok', remaining_fraction=0.8, resets_at=None, window='7d',
                         windows=[dict(window='7d', remaining_fraction=0.8, resets_at=None)], source='codex-rollout',
                         detail_code=None, observed_at=now-2000, checked_at=now-2000)
            track['quota_upsert'](db, entry, 'adapter', now-2000, expires_at=now-1000)
            db.commit()
        finally:
            db.close()
        status, body = self.client.get('/api/quota')
        self.assertEqual(status, 200)
        [row] = body['entries']
        self.assertEqual(set(row), set(store['catalog']['QUOTA_FIELDS']))
        self.assertEqual((row['harness'], row['state'], row['stale'], row['effective_state']), ('codex', 'ok', True, 'unknown'))
        for path in ('/api/quota?x=1', '/api/quota?', '/api/quota?project=demo'):
            status, body = self.client.get(path)
            self.assertEqual((status, body['code']), (400, 'invalid'), path)

    def test_w2_parallel_set(self):
        body = self.body('LAB-05', segment=None, mode='serial')
        status, _ = self.client.request('POST', '/api/tasks/LAB-05/parallel/set', body, [('Origin', 'http://'+self.client.host)])
        self.assertEqual(status, 403)
        status, result = self.client.post('/api/tasks/LAB-05/parallel/set', body, self.token)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['parallel_settings'], dict(task='serial', spec=None, dev=None, ship=None))
        self.assertEqual({seg: (p['value'], p['source']) for seg, p in result['parallel'].items()},
                         dict(spec=('serial', 'task'), dev=('serial', 'task'), ship=('serial', 'task')))
        seg = self.body('LAB-05', segment='spec', mode='parallel')
        status, result = self.client.post('/api/tasks/LAB-05/parallel/set', seg, self.token)
        self.assertEqual((status, result['parallel_settings']['spec'], result['parallel']['spec']['source']),
                         (200, 'parallel', 'segment'))
        bogus = self.body('LAB-05', segment=None, mode='bogus')
        status, result = self.client.post('/api/tasks/LAB-05/parallel/set', bogus, self.token)
        self.assertEqual((status, result['code']), (422, 'parallel_invalid'))

    def test_w3_chain(self):
        links = [dict(harness='agy', model=None, effort=None)]
        status, result = self.client.post('/api/tasks/LAB-05/model/chain_set', self.body('LAB-05', segment='dev', links=links),
                                          self.token)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['fallback']['dev']['chain_source'], 'task')
        self.assertEqual([link['harness'] for link in result['fallback']['dev']['links']], ['agy'])
        self.assertEqual(result['fallback']['spec']['chain_source'], 'global')
        bad = self.body('LAB-05', segment='dev', links=[dict(harness='nope', model=None, effort=None)])
        status, result = self.client.post('/api/tasks/LAB-05/model/chain_set', bad, self.token)
        self.assertEqual((status, result['code'], result['detail']['index']), (422, 'chain_invalid', 0))
        status, result = self.client.post('/api/tasks/LAB-05/model/chain_reset', self.body('LAB-05', segment='dev'), self.token)
        self.assertEqual((status, result['fallback']['dev']['chain_source']), (200, 'global'))
        self.assertEqual(len(result['fallback']['dev']['links']), 4)

    def test_w4_no_child_processes(self):
        calls = []

        def refuse(*args, **kwargs):
            calls.append(args)
            raise AssertionError('subprocess in request path')
        with mock.patch.object(subprocess, 'run', refuse), mock.patch.object(subprocess, 'Popen', refuse):
            for path in ('/api/quota', '/api/tasks', '/api/tasks/LAB-03', '/api/catalog'):
                status, body = self.client.get(path)
                self.assertEqual(status, 200, (path, body))
            status, body = self.client.post('/api/quota/check', dict(request_id=str(uuid.uuid4())), self.token)
            self.assertEqual((status, body['code']), (404, 'missing'))
        self.assertEqual(calls, [])
        for name in ('server.py', 'store.py'):
            self.assertNotIn('quota.py', (UI/name).read_text(), name)

    def test_w6_deprecated_catalog(self):
        data = json.loads(ROUTING_FIXTURE.read_text())
        claude = next(h for h in data['harnesses'] if h['id'] == 'claude-code')
        sonnet = next(m for m in claude['models'] if m['id'] == 'sonnet')
        sonnet.update(deprecated=True, replaced_by='opus')
        self.catalog.write_text(json.dumps(data, ensure_ascii=False))
        status, body = self.client.get('/api/catalog?project=demo')
        self.assertEqual(status, 200, body)
        claude = next(h for h in body['harnesses'] if h['id'] == 'claude-code')
        sonnet = next(m for m in claude['models'] if m['id'] == 'sonnet')
        self.assertEqual((sonnet['selectable'], sonnet['deprecated'], sonnet['replaced_by']), (True, True, 'opus'))
        self.assertIn('routing', body)
        self.assertIn('warnings', body)
        self.assertEqual(len(body['routing']['fallback']['global']['dev']), 4)

    def test_stage_c_keys_and_unreadable_catalog(self):
        listed = self.task('LAB-05')
        self.assertEqual(set(listed['parallel']), {'spec', 'dev', 'ship'})
        self.assertEqual(listed['route_fallback'], dict(spec=None, dev=None, ship=None))
        for route in listed['routes'].values():
            self.assertEqual(set(route), set(store['ROUTE_KEYS']))
        detail = self.detail('LAB-05')
        self.assertEqual(set(detail['fallback']), {'spec', 'dev', 'ship'})
        self.assertEqual(set(detail['fallback']['dev']), {'chain_source', 'links', 'last', 'last_eval'})
        self.assertEqual(set(detail['fallback']['dev']['links'][0]),
                         {'harness', 'model', 'effort', 'label', 'resolved', 'selectable', 'blocked_code', 'quota'})
        self.assertEqual(detail['parallel_settings'], dict(task=None, spec=None, dev=None, ship=None))
        # No Stage C demo unless the server's catalog is the routing fixture.
        self.assertIsNone(self.task('LAB-03')['route_fallback']['dev'])
        self.catalog.unlink()
        for path in ('/api/tasks', '/api/tasks/LAB-03', '/api/quota'):
            self.assertEqual(self.client.get(path)[0], 200, path)
        detail = self.detail('LAB-03')
        self.assertEqual((detail['catalog_status'], detail['fallback']['dev']['chain_source']), ('catalog_missing', 'none'))


class FixtureDemoTests(RoutingServerBase):
    stage_c_demo = True

    def test_w5_fixture_demo(self):
        tasks = self.client.get('/api/tasks')[1]['tasks']
        for t in tasks:
            self.assertEqual(set(t['parallel']), {'spec', 'dev', 'ship'})
            for route in t['routes'].values():
                self.assertEqual(set(route), set(store['ROUTE_KEYS']))
        lab3 = next(t for t in tasks if t['id'] == 'LAB-03')
        fb = lab3['route_fallback']['dev']
        self.assertEqual((fb['used'], fb['requested_label'], fb['effective_label'], fb['reason'], fb['index']),
                         (True, 'Claude·opus·medium', 'agy·claude-opus-5-5·medium', 'quota_exhausted', 2))
        self.assertTrue(lab3['routes']['dev']['locked'])
        self.assertEqual(lab3['routes']['dev']['snapshot']['label'], 'agy·claude-opus-5-5·medium')
        ev = self.detail('LAB-03')['fallback']['dev']['last_eval']
        self.assertTrue(ev['handoff_first'])
        self.assertEqual([(c['class'], c['code']) for c in ev['candidates']],
                         [('exhausted', 'quota_exhausted'), ('catalog', 'harness_not_allowed'), ('usable', None),
                          ('not_tried', None)])
        self.assertEqual(self.detail('LAB-06')['fallback']['dev']['chain_source'], 'task')
        lab1 = self.detail('LAB-01')
        self.assertEqual((lab1['parallel_settings']['task'], lab1['parallel']['dev']['value']), ('serial', 'serial'))
        entries = self.client.get('/api/quota')[1]['entries']
        self.assertEqual(sorted((e['harness'], e['pool'], e['state'], e['detail_code']) for e in entries),
                         [('agy', 'claude-gpt', 'ok', 'reset_unverified'), ('agy', 'gemini', 'ok', None),
                          ('claude-code', 'default', 'unknown', 'no_source'), ('codex', 'default', 'ok', None),
                          ('grok', 'default', 'unknown', 'leader_not_running')])
        self.assertFalse(any(e['stale'] for e in entries))

    def test_demo_needs_routing_fixture_bytes(self):
        self.assertTrue(models['is_routing_catalog'](str(self.catalog)))
        plain = self.root/'plain.json'
        shutil.copyfile(FIXTURE, plain)
        self.assertFalse(models['is_routing_catalog'](str(plain)))
        self.assertFalse(models['is_routing_catalog'](None))


if __name__ == '__main__':
    unittest.main()
