"""Stage 2b wiring: overview routes on the real UI server, migrate --projects-ui, audit-public in a worktree.

Main flows only. Every server here runs on 127.0.0.1 with a random port and a temporary database.
"""
import http.client
import json
from pathlib import Path
import shutil
import signal
import subprocess
import sqlite3
import tempfile
import threading
import time
import unittest
import uuid

from ttenv import BIN, REPO, load
import ui_synth

SERVER = load('server')
track = load('track')
events = vars(__import__('tt.ui.events', fromlist=['x']))
projects = vars(__import__('tt.ui.projects', fromlist=['x']))


def seeded(folder):
    path = ui_synth.new_db(folder)
    projects['apply_004'](path)
    db = sqlite3.connect(path)
    now = int(time.time())
    ui_synth.add_task(db, 'a-dec', 'alpha', 'decision', now, title='選定方案')
    ui_synth.add_task(db, 'b-blk', 'beta', 'blocked', now, title='等待環境')
    db.commit()
    db.close()
    return path


class Routes(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.server = SERVER['bind']()
        self.server.database, self.server.csrf = seeded(folder.name), 'csrf-test'
        self.server.catalog_path = None
        # A one-slot hub so the overflow path is reachable with two connections.
        self.server.stop_event = threading.Event()
        self.server.events_hub = events['Hub'](self.server.database, self.server.stop_event, limit=1, tick=.1).start()
        SERVER['live'](self.server)
        threading.Thread(target=self.server.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(SERVER['stop_live'], self.server)
        self.host = f'127.0.0.1:{self.server.server_port}'

    def call(self, method, path, body=None, headers=None):
        c = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=4)
        try:
            c.request(method, path, body=None if body is None else json.dumps(body), headers=headers or {'Host': self.host})
            r = c.getresponse()
            raw = r.read()
            return r.status, dict(r.getheaders()), (json.loads(raw) if raw and r.getheader('Content-Type', '').startswith('application/json') else raw)
        finally:
            c.close()

    def test_pages_and_read_routes(self):
        status, head, html = self.call('GET', '/?view=list&preset=owner')
        self.assertEqual(status, 200)
        self.assertIn(b'csrf-test', html)
        self.assertIn(b'id="dashboardView"', html)
        self.assertIn(b'id="studioView"', html)
        self.assertIn(b'id="navStudio"', html)
        self.assertEqual(head['Cache-Control'], 'no-store')
        for name in ('/dashboard.css', '/dashboard.js', '/studio.css', '/studio.js', '/studio-scene.js', '/router.js', '/live.js', '/projects.js'):
            self.assertEqual(self.call('GET', name)[0], 200, name)
        self.assertEqual(self.call('GET', '/app.js?x=1')[0], 404)
        status, _, body = self.call('GET', '/api/dashboard?days=14')
        self.assertEqual((status, body['window_days']), (200, 14))
        self.assertTrue(body['capabilities']['projects_table'])
        self.assertEqual(body['drill']['owner'], ['a-dec'])
        self.assertEqual(body['drill']['blocked'], ['b-blk'])
        self.assertEqual(self.call('GET', '/api/dashboard?days=5')[0], 400)
        self.assertEqual(self.call('GET', '/api/dashboard', headers={'Host': 'example.test'})[0], 403)
        status, _, listing = self.call('GET', '/api/projects')
        self.assertEqual((status, sorted(p['id'] for p in listing['projects'])), (200, ['alpha', 'beta']))
        status, _, poll = self.call('GET', '/api/events/poll?since=old')
        self.assertEqual((status, poll['changed']), (200, True))
        self.assertFalse(self.call('GET', '/api/events/poll?since=' + poll['rev'])[2]['changed'])

    def test_create_project_needs_origin_and_token(self):
        body = dict(request_id=str(uuid.uuid4()), id='gamma', label='新專案')
        self.assertEqual(self.call('POST', '/api/projects', body, {'Host': self.host, 'Content-Type': 'application/json'})[0], 403)
        good = {'Host': self.host, 'Origin': 'http://' + self.host, 'X-CSRF-Token': 'csrf-test', 'Content-Type': 'application/json'}
        status, _, created = self.call('POST', '/api/projects', body, good)
        self.assertEqual((status, created['id']), (201, 'gamma'))
        self.assertEqual(created['bind_command'], 'track project bind gamma --repo <專案資料夾>')
        self.assertEqual(self.call('POST', '/api/projects', body, good)[0], 200)  # same request id: replay

    def test_stream_limit_head_probe_and_release(self):
        self.assertEqual(self.call('HEAD', '/api/events')[0], 200)
        c = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=4)
        c.request('GET', '/api/events', headers={'Host': self.host})
        r = c.getresponse()
        self.assertEqual((r.status, r.getheader('Content-Type')), (200, 'text/event-stream; charset=utf-8'))
        self.assertIn(b'event: hello', r.readline() + r.readline() + r.readline())
        status, head, body = self.call('GET', '/api/events')
        self.assertEqual((status, head['Retry-After'], body['code']), (503, '5', 'too_many_streams'))
        status, head, _ = self.call('HEAD', '/api/events')
        self.assertEqual((status, head['Retry-After']), (503, '5'))
        c.close()
        r.close()
        for _ in range(40):  # the stream notices the closed socket on its next write (heartbeat or change)
            if self.call('HEAD', '/api/events')[0] == 200:
                break
            db = sqlite3.connect(self.server.database)
            db.execute("UPDATE task SET last_at=last_at+1 WHERE id='a-dec'")
            db.commit()
            db.close()
            time.sleep(.1)
        self.assertEqual(self.call('HEAD', '/api/events')[0], 200)

    def test_asset_ver_exposed_on_tasks_poll_and_sse(self):
        expected = self.server.asset_ver
        self.assertRegex(expected, r'^[0-9a-f]{12}$')
        status, _, tasks_payload = self.call('GET', '/api/tasks')
        self.assertEqual(status, 200)
        self.assertEqual(tasks_payload.get('asset_ver'), expected)
        status, _, poll_payload = self.call('GET', '/api/events/poll?since=old')
        self.assertEqual(status, 200)
        self.assertEqual(poll_payload.get('asset_ver'), expected)
        c = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=4)
        self.addCleanup(c.close)
        c.request('GET', '/api/events', headers={'Host': self.host})
        r = c.getresponse()
        self.addCleanup(r.close)
        self.assertEqual(r.status, 200)
        lines = [r.readline().decode().strip() for _ in range(3)]
        self.assertEqual(lines[:2], ['retry: 4000', 'event: hello'])
        hello_data = json.loads(lines[2][len('data: '):])
        self.assertEqual(hello_data.get('asset_ver'), expected)

        # Separate server instance injected with a different asset_ver returns its own version.
        other = SERVER['bind'](asset_ver='fedcba987654')
        other.database, other.csrf, other.catalog_path = self.server.database, 'csrf-other', None
        SERVER['live'](other)
        threading.Thread(target=other.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(other.server_close)
        self.addCleanup(other.shutdown)
        self.addCleanup(SERVER['stop_live'], other)
        c2 = http.client.HTTPConnection('127.0.0.1', other.server_port, timeout=4)
        self.addCleanup(c2.close)
        host2 = f'127.0.0.1:{other.server_port}'
        c2.request('GET', '/api/tasks', headers={'Host': host2})
        t2 = json.loads(c2.getresponse().read())
        self.assertEqual(t2['asset_ver'], 'fedcba987654')
        self.assertNotEqual(t2['asset_ver'], expected)
        c2.request('GET', '/api/events/poll?since=x', headers={'Host': host2})
        p2 = json.loads(c2.getresponse().read())
        self.assertEqual(p2['asset_ver'], 'fedcba987654')


class Shutdown(unittest.TestCase):
    """bin/serve --stop and SIGTERM end promptly with open streams and remove the control files."""

    def start(self, root):
        p = subprocess.Popen([str(BIN/'serve'), '--state-root', str(root), '--fixtures'], cwd='/',
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(lambda: p.poll() is None and p.kill())
        port = int(p.stdout.readline().decode().split(':')[-1][:-2])
        streams = []
        for _ in range(8):
            c = http.client.HTTPConnection('127.0.0.1', port, timeout=4)
            c.request('GET', '/api/events', headers={'Host': f'127.0.0.1:{port}'})
            r = c.getresponse()
            self.assertEqual(r.status, 200)
            r.readline()
            streams.append(c)
        self.addCleanup(lambda: [c.close() for c in streams])
        return p

    def check(self, how):
        with tempfile.TemporaryDirectory(prefix='tt-', dir='/tmp') as folder:
            root = Path(folder)
            p = self.start(root)
            began = time.monotonic()
            if how == 'stop':
                result = subprocess.run([str(BIN/'serve'), '--state-root', str(root), '--stop'], capture_output=True, timeout=8)
                self.assertEqual(result.returncode, 0, result.stderr)
            else:
                p.send_signal(signal.SIGTERM)
            p.wait(timeout=5)
            took = time.monotonic() - began
            print(f'{how}: {took:.2f} s', flush=True)
            self.assertLess(took, 1.5 if how == 'stop' else 1.0)  # stop includes starting the --stop process
            self.assertFalse((root/'ui-control.sock').exists())
            self.assertFalse((root/'ui-instance.json').exists())

    def test_stop_command(self):
        self.check('stop')

    def test_sigterm(self):
        self.check('term')


class MigrateProjectsUI(unittest.TestCase):
    def test_bare_and_opt_in(self):
        with tempfile.TemporaryDirectory() as folder:
            db = str(Path(folder)/'tasks.sqlite3')

            def run(*a):
                return json.loads(subprocess.run([str(BIN/'track'), '--db', db, 'migrate', *a],
                                                 capture_output=True, text=True, check=True).stdout)

            self.assertEqual(run()['applied'], ['001_ui_controls', '002_model_routing'])
            out = run('--projects-ui')
            self.assertEqual((out['name'], out['status']), ('004_projects_ui', 'applied'))
            self.assertIn('004_projects_ui', out['applied'])
            self.assertEqual(run('--projects-ui')['status'], 'already_applied')
            self.assertNotIn('004_projects_ui', run()['applied'])


class AuditWorktree(unittest.TestCase):
    def test_tree_passes_inside_a_linked_worktree(self):
        with tempfile.TemporaryDirectory() as folder:
            def git(*a, cwd=folder):
                return subprocess.run(['/usr/bin/git', '-c', 'user.name=t', '-c', 'user.email=', *a],
                                      cwd=cwd, capture_output=True, text=True, check=True)

            main = Path(folder)/'main'
            (main/'scripts').mkdir(parents=True)
            shutil.copy(REPO/'scripts'/'audit-public', main/'scripts'/'audit-public')
            shutil.copy(REPO/'.audit-allow', main/'.audit-allow')  # the script's own rule lines are allow-listed
            (main/'README.md').write_text('sample\n')
            git('init', '-q', str(main))
            git('add', '-A', cwd=main)
            git('commit', '-qm', 'init', cwd=main)
            git('worktree', 'add', '-q', str(Path(folder)/'wt'), cwd=main)
            wt = Path(folder)/'wt'
            self.assertTrue((wt/'.git').is_file())
            result = subprocess.run([str(wt/'scripts'/'audit-public'), '--tree'], cwd=wt, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('files=3 ', result.stdout)  # README, the script, the allow list: the pointer file is skipped


if __name__ == '__main__':
    unittest.main()
