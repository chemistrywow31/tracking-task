"""Live-update core: change-only pushes, heartbeats, the 16-stream cap and a clean stop within one second.

HTTP is exercised through a minimal handler defined here and bound to 127.0.0.1 on a random port;
the production server module is neither imported nor changed.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import importlib
import io
import json
import sqlite3
import tempfile
import threading
import time
import unittest

import ui_synth

events = vars(importlib.import_module('tt.ui.events'))
NOW = 1_800_000_000


def make_handler(hub):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, value):
            body = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.startswith('/since?rev='):
                return self.reply(200, hub.since(self.path.split('=', 1)[1]))
            if not hub.admit():
                return self.reply(503, events['TOO_MANY'])

            def begin():
                self.send_response(200)
                for name, value in events['HEADERS']:
                    self.send_header(name, value)
                self.end_headers()
            self.close_connection = True
            hub.serve(self.wfile, begin)
    return Handler


class Client:
    def __init__(self, port, timeout=3):
        self.conn = http.client.HTTPConnection(events['BIND_HOST'], port, timeout=timeout)
        self.conn.request('GET', '/api/events')
        self.response = self.conn.getresponse()

    def frame(self):
        """Next SSE block as a list of lines; [] on end of stream."""
        lines = []
        while True:
            line = self.response.readline()
            if not line:
                return lines
            line = line.decode().rstrip('\n')
            if line == '':
                if lines:
                    return lines
                continue
            lines.append(line)

    def close(self):
        self.response.close()
        self.conn.close()


class Server:
    def __init__(self, test, path, **options):
        self.hub = events['Hub'](path, **options).start()
        self.http = ThreadingHTTPServer((events['BIND_HOST'], 0), make_handler(self.hub))
        self.http.daemon_threads = True
        self.thread = threading.Thread(target=self.http.serve_forever, kwargs=dict(poll_interval=.05), daemon=True)
        self.thread.start()
        self.port = self.http.server_address[1]
        test.addCleanup(self.close)

    def close(self):
        self.hub.stop()
        self.http.shutdown()
        self.http.server_close()
        self.thread.join(2)


def touch(path, value):
    db = sqlite3.connect(path)
    db.execute('UPDATE task SET rev=? WHERE id=?', (value, 'a-1'))
    db.commit()
    db.close()


class EventTests(unittest.TestCase):
    def setUp(self):
        self.baseline = set(threading.enumerate())
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = ui_synth.new_db(folder.name)
        db = sqlite3.connect(self.path)
        ui_synth.add_task(db, 'a-1', 'alpha', 'running', NOW)
        db.commit()
        db.close()

    def client(self, server, **kw):
        c = Client(server.port, **kw)
        self.addCleanup(c.close)
        return c

    def test_pushes_only_on_change(self):
        server = Server(self, self.path, tick=.05, heartbeat=60)
        c = self.client(server)
        self.assertEqual(c.response.status, 200)
        self.assertEqual(c.response.getheader('Content-Type'), 'text/event-stream; charset=utf-8')
        self.assertEqual(c.response.getheader('Cache-Control'), 'no-store')
        self.assertIsNone(c.response.getheader('Content-Length'))
        hello = c.frame()
        self.assertEqual(hello[:2], ['retry: 4000', 'event: hello'])
        rev = json.loads(hello[2][len('data: '):])['rev']
        db = events['read_only'](self.path)
        self.addCleanup(db.close)
        self.assertEqual(rev, events['data_rev'](db))
        checks = server.hub.watcher.checks
        time.sleep(.4)  # several ticks with no write: no recomputation and no push
        self.assertEqual(server.hub.watcher.checks, checks)
        touch(self.path, 7)
        started = time.monotonic()
        changed = c.frame()
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertEqual(changed[0], 'event: changed')
        fresh = json.loads(changed[1][len('data: '):])['rev']
        self.assertNotEqual(fresh, rev)
        self.assertEqual(fresh, events['data_rev'](db))
        self.assertEqual(server.hub.watcher.checks, checks + 1)

    def test_heartbeat_and_lifetime(self):
        server = Server(self, self.path, tick=.05, heartbeat=.2, lifetime=.7)
        c = self.client(server)
        c.frame()
        self.assertEqual(c.frame(), [': keepalive'])
        frames = []
        while True:
            f = c.frame()
            if not f:
                break
            frames.append(f)
        self.assertEqual(frames[-1], ['event: reconnect', 'data: {}'])
        self.assertTrue(all(f == [': keepalive'] for f in frames[:-1]))

    def test_stream_limit_and_release(self):
        server = Server(self, self.path, tick=.05, heartbeat=.1)
        streams = [self.client(server) for _ in range(16)]
        for s in streams:
            self.assertEqual(s.response.status, 200)
            s.frame()
        self.assertEqual(server.hub.limiter.active, 16)
        extra = Client(server.port)
        self.assertEqual(extra.response.status, 503)
        payload = json.loads(extra.response.read())
        extra.close()
        self.assertEqual((payload['code'], payload['retry_after']), ('too_many_streams', 5))
        self.assertNotRegex(payload['message'], r'[A-Za-z_]{3,}')
        self.assertEqual(sum(t.name == 'tt-ui-rev-watcher' for t in threading.enumerate()), 1)
        streams[0].close()
        deadline = time.monotonic() + 3
        while server.hub.limiter.active > 15 and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(server.hub.limiter.active, 15)
        again = self.client(server)
        self.assertEqual(again.response.status, 200)

    def test_stop_ends_streams_within_one_second(self):
        server = Server(self, self.path, tick=1.0, heartbeat=60)
        streams = [self.client(server, timeout=5) for _ in range(8)]
        for s in streams:
            s.frame()
        self.assertEqual(server.hub.limiter.active, 8)
        started = time.monotonic()
        server.hub.stop_event.set()  # the shared event alone must be enough (no explicit wake)
        for s in streams:
            self.assertEqual(s.frame(), [])
        elapsed = time.monotonic() - started
        self.assertLessEqual(elapsed, 1.0)
        server.close()
        deadline = time.monotonic() + 2
        while set(threading.enumerate()) - self.baseline and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(set(threading.enumerate()) - self.baseline, set())
        self.assertEqual(server.hub.limiter.active, 0)
        self.assertFalse(server.hub.watcher.alive())

    def test_binds_loopback_only(self):
        server = Server(self, self.path, tick=.05)
        self.assertEqual(events['BIND_HOST'], '127.0.0.1')
        self.assertEqual(server.http.server_address[0], '127.0.0.1')
        self.assertEqual(server.http.socket.getsockname()[0], '127.0.0.1')

    def test_since_polling(self):
        server = Server(self, self.path, tick=.05)
        rev = events['since'](self.path, '')['rev']
        self.assertEqual(events['since'](self.path, rev), dict(changed=False, rev=rev))
        conn = http.client.HTTPConnection('127.0.0.1', server.port, timeout=3)
        conn.request('GET', '/since?rev=' + rev)
        self.assertEqual(json.loads(conn.getresponse().read()), dict(changed=False, rev=rev))
        conn.close()
        touch(self.path, 9)
        self.assertTrue(events['since'](self.path, rev)['changed'])
        deadline = time.monotonic() + 2
        while not server.hub.since(rev)['changed'] and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(server.hub.since(rev)['changed'])

    def test_stream_function_on_plain_files(self):
        stop = threading.Event()
        watcher = events['Watcher'](self.path, stop, tick=.05).start()
        self.addCleanup(watcher.stop)
        out = io.BytesIO()
        threading.Timer(.15, stop.set).start()
        self.assertEqual(events['stream'](out, watcher, tick=.05, heartbeat=60), 'stop')
        self.assertTrue(out.getvalue().startswith(b'retry: 4000\nevent: hello\ndata: {"rev":"'))

        class Broken(io.RawIOBase):
            def write(self, b):
                raise BrokenPipeError()
        live = events['Watcher'](self.path, tick=.05).start()
        self.addCleanup(live.stop)
        self.assertEqual(events['stream'](Broken(), live), 'disconnect')
        limiter = events['Limiter'](2)
        self.assertEqual([limiter.acquire() for _ in range(3)], [True, True, False])
        limiter.release()
        self.assertTrue(limiter.acquire())

    def test_rev_tracks_every_shown_table(self):
        projects = vars(importlib.import_module('tt.ui.projects'))
        db = events['read_only'](self.path)
        self.addCleanup(db.close)
        w = sqlite3.connect(self.path)
        ui_synth.add_task(w, 'p-1', 'alpha', 'running', NOW, runner='active')
        w.commit()
        w.close()
        seen = {events['data_rev'](db)}
        writes = ["INSERT INTO milestone VALUES ('a-1','MERGED','main','synthetic',1)",
                  "INSERT INTO dep VALUES ('a-1','p-1','MERGED','main')",
                  """INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
                     VALUES ('c1','a-1','s','q','[]','a','r','f','open',1)""",
                  "UPDATE card SET status='answered'",
                  # Only check_at moves, as in the CLI's refresh() poll and stall hook.
                  "UPDATE task SET check_at=check_at+60",
                  "UPDATE task SET runner='idle' WHERE id='p-1'",
                  "UPDATE task SET ui_rev=ui_rev+1",
                  "INSERT INTO task_draft(task_id,body,status,updated_at) VALUES ('a-1','草稿','editing',1)",
                  "UPDATE task SET term_idle=1",
                  "UPDATE task SET paused=1, paused_at=1",
                  "INSERT INTO event VALUES ('fixture','k1','a-1',NULL,'sample',1,1,NULL)"]
        for statement in writes:
            w = sqlite3.connect(self.path)
            w.execute(statement)
            w.commit()
            w.close()
            rev = events['data_rev'](db)
            self.assertNotIn(rev, seen, statement)
            seen.add(rev)
        projects['apply_004'](self.path)
        w = sqlite3.connect(self.path)
        w.execute("INSERT INTO project(id,created_at,updated_at) VALUES ('alpha',1,1)")
        w.commit()
        w.close()
        self.assertNotIn(events['data_rev'](db), seen)

    def test_compute_asset_ver_and_versioned_events(self):
        from pathlib import Path
        compute = events['compute_asset_ver']
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            self.assertEqual(compute(root), '0')
            self.assertEqual(compute(root / 'missing'), '0')
            (root / 'notes.txt').write_text('ignored', encoding='utf-8')
            self.assertEqual(compute(root), '0')
            (root / 'index.html').write_text('<html></html>', encoding='utf-8')
            (root / 'app.js').write_text('console.log(1);\n', encoding='utf-8')
            (root / 'fonts').mkdir()
            (root / 'fonts' / 'sample.woff2').write_bytes(b'wOF2data')
            v1 = compute(root)
            self.assertRegex(v1, r'^[0-9a-f]{12}$')
            self.assertEqual(compute(root), v1)
            (root / 'app.js').write_text('console.log(2);\n', encoding='utf-8')
            v2 = compute(root)
            self.assertRegex(v2, r'^[0-9a-f]{12}$')
            self.assertNotEqual(v1, v2)

        # Two hubs with distinct injected asset_ver emit distinct asset_ver in hello, changed, and poll.
        srv1 = Server(self, self.path, tick=.05, heartbeat=60, asset_ver='aaa111222333')
        srv2 = Server(self, self.path, tick=.05, heartbeat=60, asset_ver='bbb444555666')
        c1 = self.client(srv1)
        c2 = self.client(srv2)
        h1 = json.loads(c1.frame()[2][len('data: '):])
        h2 = json.loads(c2.frame()[2][len('data: '):])
        self.assertEqual(h1['asset_ver'], 'aaa111222333')
        self.assertEqual(h2['asset_ver'], 'bbb444555666')
        self.assertNotEqual(h1['asset_ver'], h2['asset_ver'])

        p1 = srv1.hub.since(h1['rev'])
        p2 = srv2.hub.since(h2['rev'])
        self.assertEqual(p1['asset_ver'], 'aaa111222333')
        self.assertEqual(p2['asset_ver'], 'bbb444555666')

        touch(self.path, 42)
        ch1 = json.loads(c1.frame()[1][len('data: '):])
        ch2 = json.loads(c2.frame()[1][len('data: '):])
        self.assertEqual(ch1['asset_ver'], 'aaa111222333')
        self.assertEqual(ch2['asset_ver'], 'bbb444555666')


if __name__ == '__main__':
    unittest.main()
