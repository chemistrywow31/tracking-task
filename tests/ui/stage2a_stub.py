"""Test-only server for the overview front end: real Stage 1 modules, synthetic database, 127.0.0.1 only.

It serves the five overview files, a preview shell and the JSON/SSE endpoints the overview uses, without
importing or changing the production server module. ``--serve-preview`` starts it on a random port with a
synthetic database in a temporary folder; run it inside the scripts/test sandbox (temporary HOME).
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
from urllib.parse import parse_qsl, urlsplit

import ui_synth
from ttenv import SRC

dashboard = vars(importlib.import_module('tt.ui.dashboard'))
projects = vars(importlib.import_module('tt.ui.projects'))
events = vars(importlib.import_module('tt.ui.events'))
store = vars(importlib.import_module('tt.ui.store'))

HERE = Path(__file__).resolve().parent
STATIC = SRC / 'tt' / 'ui' / 'static'
FILES = {
    '/': (HERE / 'stage2a_preview.html', 'text/html; charset=utf-8'),
    '/stage2a_preview.js': (HERE / 'stage2a_preview.js', 'text/javascript; charset=utf-8'),
    '/dashboard.css': (STATIC / 'dashboard.css', 'text/css; charset=utf-8'),
    '/fonts/Cubic_11.woff2': (STATIC / 'fonts' / 'Cubic_11.woff2', 'font/woff2'),
}
for name in ('router.js', 'live.js', 'dashboard.js', 'projects.js'):
    FILES['/' + name] = (STATIC / name, 'text/javascript; charset=utf-8')
QUOTA = dict(ttl_seconds=1800, entries=[
    dict(harness='claude', pool='default', effective_state='ok', remaining_fraction=.78, stale=False, origin='probe'),
    dict(harness='codex', pool='default', effective_state='low', remaining_fraction=.18, stale=False, origin='probe'),
    dict(harness='gemini', pool='default', effective_state='ok', remaining_fraction=.91, stale=False, origin='probe'),
])
CATALOG = dict(harnesses=[dict(id='claude', short='Claude'), dict(id='codex', short='Codex'),
                          dict(id='gemini', short='Gemini')])


def seed(directory, now=None):
    """A small synthetic database (with the project table) that exercises every overview block."""
    now = int(time.time()) if now is None else now
    path = ui_synth.new_db(directory)
    projects['apply_004'](path)
    db = sqlite3.connect(path)
    add = lambda key, project, state, **kw: ui_synth.add_task(db, key, project, state, now, **kw)  # noqa: E731
    add('a-dec', 'alpha', 'decision', title='選定付款流程方案', priority=1, last_at=now - 5400)
    add('a-card', 'alpha', 'review', title='首頁改版確認', last_at=now - 7200)
    ui_synth.add_card(db, 'c-late', 'a-card', 'open', now - 2700)
    add('a-run', 'alpha', 'running', title='匯出報表', runner='active', check_at=now + 3600)
    add('b-blk', 'beta', 'blocked', title='等待測試環境', last_at=now - 3 * 3600, check_at=now - 10)
    add('b-par', 'beta', 'running', title='資料表調整', last_at=now - 60)
    add('b-wait', 'beta', 'waiting', title='上線前檢查')
    db.execute("INSERT INTO dep VALUES ('b-wait','b-par','MERGED','main')")
    add('g-idle', 'gamma', 'running', title='整理文件', runner='idle', last_at=now - 12240)
    for i in range(3):
        add(f'g-rev{i}', 'gamma', 'review', title=f'程式審查 {i + 1}', priority=2, last_at=now - 1000 - i)
    for i, age in enumerate((2, 3, 3, 5)):
        key = f'd-c{i}'
        add(key, 'delta', 'closed', title=f'已完成項目 {i + 1}', last_at=now - age * 86400)
        db.execute("INSERT INTO milestone VALUES (?,'MERGED','main','synthetic',?)", (key, now - age * 86400))
    db.execute("INSERT INTO project(id,label,description,created_at,updated_at) VALUES ('zeta','新專案','',?,?)",
               (now - 30, now - 30))
    db.commit()
    db.close()
    return path


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):
        pass

    def head(self, status, mime, length):
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Security-Policy', events['CSP'])
        self.end_headers()

    def reply(self, status, body, mime='application/json; charset=utf-8'):
        raw = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.head(status, mime, len(raw))
        if self.command != 'HEAD':
            self.wfile.write(raw)

    def do_HEAD(self):
        if urlsplit(self.path).path == '/api/events':
            return self.reply(503 if self.server.full else 200, b'', 'text/plain')
        return self.reply(404, b'', 'text/plain')

    def do_GET(self):
        parts = urlsplit(self.path)
        query = dict(parse_qsl(parts.query))
        path = self.server.path
        try:
            if parts.path == '/favicon.ico':
                return self.reply(204, b'', 'image/x-icon')
            if parts.path in FILES:
                file, mime = FILES[parts.path]
                return self.reply(200, file.read_bytes(), mime)
            if parts.path == '/api/dashboard':
                return self.reply(200, self.server.board.get(query, now=self.server.now()))
            if parts.path == '/api/projects':
                db = events['read_only'](path)
                try:
                    return self.reply(200, projects['list_projects'](db, repos={}))
                finally:
                    db.close()
            if parts.path == '/api/quota':
                return self.reply(200, QUOTA)
            if parts.path == '/api/catalog':
                return self.reply(200, CATALOG)
            if parts.path == '/api/events/poll':
                return self.reply(200, self.server.hub.since(query.get('since', '')))
            if parts.path == '/api/events':
                if self.server.full or not self.server.hub.admit():
                    return self.reply(503, events['TOO_MANY'])
                self.close_connection = True

                def begin():
                    self.send_response(200)
                    for k, v in events['HEADERS']:
                        self.send_header(k, v)
                    self.end_headers()
                return self.server.hub.serve(self.wfile, begin)
            return self.reply(404, dict(code='missing', message='找不到頁面'))
        except dashboard['Invalid'] as exc:
            return self.reply(400, dict(code='invalid', message=str(exc)))

    def do_POST(self):
        if urlsplit(self.path).path != '/api/projects':
            return self.reply(404, dict(code='missing', message='找不到操作'))
        try:
            data = json.loads(self.rfile.read(int(self.headers.get('Content-Length', '0'))).decode())
            return self.reply(201, projects['create_project'](self.server.path, data, repos={}))
        except store['Error'] as exc:
            return self.reply(exc.status, exc.payload)


class Stub:
    """Start/stop wrapper: ``Stub(db_path).start()`` then ``.url``; ``.full = True`` simulates a full server."""

    def __init__(self, path, now=None, tick=.2):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.server.path = Path(path)
        self.server.full = False
        self.server.now = now or (lambda: int(time.time()))
        self.server.board = dashboard['Dashboard'](path, repos={}, ttl=1)
        self.server.hub = events['Hub'](path, tick=tick, heartbeat=5, lifetime=60)
        self.url = f'http://127.0.0.1:{self.server.server_port}'

    @property
    def full(self):
        return self.server.full

    @full.setter
    def full(self, value):
        self.server.full = value

    def start(self):
        self.server.hub.start()
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        self.server.hub.stop()
        self.server.shutdown()
        self.server.server_close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serve-preview', action='store_true', required=True)
    parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        stub = Stub(seed(folder)).start()
        print(stub.url, flush=True)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            stub.stop()


if __name__ == '__main__':
    main()
