import argparse
import contextlib
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qsl, unquote, urlsplit

SCRIPT = Path(__file__).resolve()
UI = SCRIPT.parent
SRC = UI.parents[1]
FIXTURES = SRC.parent/'fixtures'
# Direct script entry (bin/serve runs this file with -IB): trust only our own src tree.
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))
from tt import paths, migrate  # noqa: E402
from tt.ui import store as store_module, parallel_api  # noqa: E402
from tt.ui import dashboard as dashboard_module, events as events_module, projects as projects_module  # noqa: E402
store = vars(store_module)
Error = store['Error']
require = store['require']
RESOURCES = {'/': ('index.html','text/html'), '/app.css': ('app.css','text/css'),
             '/app.js': ('app.js','text/javascript'), '/md.js': ('md.js','text/javascript'),
             '/dashboard.css': ('dashboard.css','text/css'), '/dashboard.js': ('dashboard.js','text/javascript'),
             '/router.js': ('router.js','text/javascript'), '/live.js': ('live.js','text/javascript'),
             '/projects.js': ('projects.js','text/javascript')}
# Overview routes (Stage 2b), dispatched to _handle_v2 before the task routes.
V2 = {'/api/dashboard','/api/projects','/api/events','/api/events/poll'}
_live_lock = threading.Lock()
# Stage E POST routes under /api/parallel/tasks/<id>/ → store.mutate action (gate-resolve: CLI only).
PARALLEL_POST = {'inputs': 'parallel/scope', 'judge': 'parallel/judge', 'retry': 'parallel/retry',
                 'manual': 'parallel/manual', 'spec-ready': 'spec/ready', 'gate-resolve': None}
CSP = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
BANNED = {6379,8570,8571,8590,8599,27017,27018}


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def reply(self,status,value,mime='application/json',headers=()):
        body = value if isinstance(value,bytes) else json.dumps(value,ensure_ascii=False).encode()
        self.send_response(status)
        for name,val in headers:
            self.send_header(name,val)
        self.send_header('Content-Security-Policy',CSP)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Type',mime+'; charset=utf-8')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        if self.command!='HEAD':
            self.wfile.write(body)

    def send_error(self,code,message=None,explain=None):
        self.reply(code,dict(code='http_error',message='請求格式或方法錯誤'))

    def header(self,name):
        vals = self.headers.get_all(name,[])
        return vals[0] if len(vals)==1 else ''

    def handle_request(self):
        port = self.server.server_port
        host = self.header('Host')
        require(host in (f'127.0.0.1:{port}',f'localhost:{port}'),403,'host','主機不符')
        parts = urlsplit(self.path)
        if self.path.startswith('/api/parallel/'):
            return self._handle_parallel(parts)
        if parts.path in V2:
            return self._handle_v2(parts,host)
        if self.command=='POST':
            data = self.json_body(host)
            if self.path=='/api/drafts':
                key,action = None,'create'
            else:
                m = re.fullmatch(r'/api/tasks/([^/?#]+)/(priority|move|pause|resume|draft/(?:save|ready|unready)|model/(?:set|reset|defaults|chain_set|chain_reset)|parallel/set)',self.path)
                require(m,404,'missing','找不到操作')
                key,action = unquote(m[1]),m[2]
            result = store['write'](self.server.database,key,action,data,catalog_path=self.server.catalog_path)
            return self.reply(201 if action=='create' else 200,result)
        # Static files keep exact paths; only "/" may carry a query (the overview keeps its state in the URL).
        page = self.path if self.path in RESOURCES else '/' if parts.path=='/' and '#' not in self.path else None
        if page:
            filename,mime = RESOURCES[page]
            raw = (UI/'static'/filename).read_bytes()
            if page=='/':
                raw = raw.replace(b'__CSRF__',self.server.csrf.encode())
            return self.reply(200,raw,mime)
        if parts.path=='/api/quota':
            # Stage C: cached rows only; no adapters and no child processes in the request path.
            require(not parts.query and '?' not in self.path)
            with contextlib.closing(store['connection'](self.server.database,True)) as db:
                db.execute('BEGIN')
                result = store['quota_rows'](db,int(time.time()),catalog_path=self.server.catalog_path)
            return self.reply(200,result)
        if parts.path=='/api/catalog':
            params = parse_qsl(parts.query,keep_blank_values=True,strict_parsing=bool(parts.query))
            require(len(params)<=1 and all(k=='project' for k,_ in params))
            project = params[0][1] if params else None
            require(project is None or re.fullmatch(r'[A-Za-z0-9_-]{1,64}',project))
            cat = store['load_catalog'](self.server.catalog_path)
            if not isinstance(cat,dict):
                return self.reply(503,cat.payload())
            return self.reply(200,store['catalog']['payload'](cat,project,int(time.time())))
        route = re.fullmatch(r'/api/tasks(?:/([^/?#]+)(/draft)?)?',self.path)
        require(route,404,'missing','找不到頁面')
        with contextlib.closing(store['connection'](self.server.database,True)) as db:
            db.execute('BEGIN')
            result = store['read'](db,unquote(route[1]) if route[1] else None,'draft' if route[2] else 'tasks',
                                   catalog_path=self.server.catalog_path)
        self.reply(200,result)

    def json_body(self, host):
        """Shared POST checks (Origin, per-start CSRF token, JSON type, explicit bounded length)."""
        require(self.header('Origin')=='http://'+host and secrets.compare_digest(
            self.header('X-CSRF-Token').encode(),self.server.csrf.encode()),403,'origin','請重新載入頁面')
        require(self.header('Content-Type').lower().replace(' ','') in
                ('application/json','application/json;charset=utf-8'),415,'mime','請使用 JSON')
        require('Transfer-Encoding' not in self.headers)
        require('Content-Length' in self.headers,411,'length','缺少長度')
        length = self.header('Content-Length')
        require(re.fullmatch('[0-9]{1,18}',length))
        require(int(length)<=262144,413,'too_large','請求過大')
        raw = self.rfile.read(int(length))
        require(len(raw)==int(length))
        data = json.loads(raw.decode('utf-8'))
        require(isinstance(data,dict))
        return data

    def _handle_parallel(self, parts):
        """/api/parallel/* (spec §6, Stage E). GET capabilities works on any database; every other route needs
        migration 003 and answers 409 task_parallel_unavailable without it. GET never writes; POST goes through
        store.write (request_id replay, expected_ui_rev, one ui_* event). No route starts a process."""
        api = parallel_api
        post = self.command=='POST'
        data = self.json_body(self.header('Host')) if post else None
        require(not parts.query and '?' not in self.path and '#' not in self.path,404,'missing','找不到頁面')
        sub = parts.path[len('/api/parallel/'):].split('/')
        now = int(time.time())
        if sub==['capabilities'] and not post:
            with contextlib.closing(store['connection'](self.server.database,True)) as db:
                return self.reply(200,dict(task_parallel=bool(api.supported(db))))  # §7: fixed shape
        with contextlib.closing(store['connection'](self.server.database,True)) as db:
            store['scope_supported'](db)
        if not post:
            with contextlib.closing(store['connection'](self.server.database,True)) as db:
                db.execute('BEGIN')
                if sub==['groups']:
                    cat = store['load_catalog'](self.server.catalog_path)
                    return self.reply(200,api.live_groups(db,now,cat if isinstance(cat,dict) else None))
                if len(sub)==2 and sub[0]=='requests' and sub[1]:
                    try:
                        return self.reply(200,api.judges.request_row(db,unquote(sub[1])))
                    except api.judges.JudgeError as exc:
                        raise api._judge_error(exc)
                if len(sub)==3 and sub[0]=='tasks' and sub[1] and sub[2] in ('scope','gate'):
                    key = unquote(sub[1])
                    task = db.execute('SELECT ui_rev FROM task WHERE id=?',(key,)).fetchone()
                    require(task,404,'missing','找不到任務')
                    view = store['scope_read'](db,key) if sub[2]=='scope' else api.gate_public(db,key)
                    return self.reply(200,dict(view,ui_rev=task[0]))
            require(False,404,'missing','找不到頁面')
        require(len(sub)==3 and sub[0]=='tasks' and sub[1] and sub[2] in PARALLEL_POST,404,'missing','找不到操作')
        key,route = unquote(sub[1]),sub[2]
        if route=='gate-resolve':
            # Plan §6-5 / PR-5 followup: no owner signature channel yet, so the gate is never released over HTTP.
            require(False,409,'owner_cli_only',api.GATE_ONLY_CLI)
        action = PARALLEL_POST[route]
        def after(db, now, result):
            out = dict(id=key,ui_rev=result['ui_rev'])
            if route=='inputs':
                # Same as track parallel edit: refresh in this transaction so a ready/<rev> wake the edit made
                # stale goes obsolete at once (readonly claims never refresh). PR-2 F-6.
                from tt import cli as track_cli
                track_cli.refresh(db,now)
                out['scope'] = store['scope_read'](db,key)
            elif route=='spec-ready':
                out['gate'] = api.gate_public(db,key)['gate']
                out.update(zip(('rev','state','segment'),
                               db.execute('SELECT rev,state,segment FROM task WHERE id=?',(key,)).fetchone()))
            else:
                out.update(api.echoed(db,data.get('request_id')))
            return out
        result = store['write'](self.server.database,key,action,data,catalog_path=self.server.catalog_path,after=after)
        return self.reply(200,result)

    def _handle_v2(self, parts, host):
        """Overview routes: GET /api/dashboard, GET|POST /api/projects, GET /api/events (SSE), GET /api/events/poll.

        Same Host check as every route; POST goes through json_body (Origin, CSRF, JSON). Reads use read-only
        connections; the only write is project creation. No route starts a process or reaches the network."""
        hub,board = live(self.server)
        params = parse_qsl(parts.query,keep_blank_values=True,strict_parsing=bool(parts.query))
        require('#' not in self.path,404,'missing','找不到頁面')
        if parts.path=='/api/projects' and self.command=='POST':
            require(not parts.query,404,'missing','找不到操作')
            data = self.json_body(host)
            result = projects_module.create_project(self.server.database,data)
            return self.reply(200 if result.get('replayed') else 201,result)
        require(self.command=='GET',404,'missing','找不到操作')
        if parts.path=='/api/dashboard':
            try:
                query = {}
                for k,v in params:
                    query.setdefault(k,[]).append(v)
                return self.reply(200,board.get(query))
            except dashboard_module.Invalid as exc:
                return self.reply(400,dict(code='invalid',message=str(exc)))
        if parts.path=='/api/projects':
            require(not parts.query,404,'missing','找不到頁面')
            db = events_module.read_only(self.server.database)
            try:
                return self.reply(200,projects_module.list_projects(db))
            finally:
                db.close()
        if parts.path=='/api/events/poll':
            require(len(params)==1 and params[0][0]=='since' and len(params[0][1])<=512,400,'invalid','請求格式錯誤')
            return self.reply(200,hub.since(params[0][1]))
        require(not parts.query,404,'missing','找不到頁面')
        if not hub.admit():
            return self.reply(503,events_module.TOO_MANY,headers=(('Retry-After','5'),))
        self.close_connection = True
        self.connection.settimeout(None)  # a stream outlives the 5-second request timeout

        def begin():
            self.send_response(200)
            for name,val in events_module.HEADERS:
                self.send_header(name,val)
            self.end_headers()
        hub.serve(self.wfile,begin)

    def do_HEAD(self):
        """Only /api/events: 200 when a stream slot is free, 503 when full; takes no slot, sends no body."""
        try:
            port = self.server.server_port
            require(self.header('Host') in (f'127.0.0.1:{port}',f'localhost:{port}'),403,'host','主機不符')
            require(self.path=='/api/events',404,'missing','找不到頁面')
            hub = live(self.server)[0]
            full = hub.limiter.active>=hub.limiter.limit
            self.reply(503 if full else 200,b'','text/plain',headers=(('Retry-After','5'),) if full else ())
        except Error as exc:
            self.reply(exc.status,b'','text/plain')
        except (BrokenPipeError,ConnectionResetError):
            pass

    def do_GET(self):
        try:
            self.handle_request()
        except Error as exc:
            self.reply(exc.status,exc.payload)
        except (UnicodeError, ValueError, RecursionError, socket.timeout):
            self.reply(400,dict(code='invalid',message='請求格式錯誤'))
        except (BrokenPipeError,ConnectionResetError):
            pass
        except Exception:
            self.reply(500,dict(code='internal',message='操作失敗，請重新整理'))

    do_POST = do_GET


def live(http):
    """(events hub, dashboard) for this server, created on first use so bind()-only callers get them too."""
    with _live_lock:
        if getattr(http,'events_hub',None) is None:
            http.stop_event = getattr(http,'stop_event',None) or threading.Event()
            http.events_hub = events_module.Hub(http.database,http.stop_event).start()
        if getattr(http,'dashboard',None) is None:
            aliases = paths.profile.get('owner_aliases') if isinstance(paths.profile,dict) else None
            ok = isinstance(aliases,list) and aliases and all(isinstance(a,str) for a in aliases)
            http.dashboard = dashboard_module.Dashboard(http.database,tuple(aliases) if ok else dashboard_module.OWNER_ALIASES)
        return http.events_hub,http.dashboard


def stop_live(http):
    """Wake every open stream so it ends within one tick; safe when no stream was ever opened."""
    http.stop_event = getattr(http,'stop_event',None) or threading.Event()
    http.stop_event.set()
    hub = getattr(http,'events_hub',None)
    if hub is not None:
        hub.stop()


def bind(port=0):
    if port:
        # Fixed port (managed launcher): validate, never fall back to a random or wider address.
        if not 1024 <= port <= 65535 or port in BANNED:
            raise ValueError('port not allowed')
        return ThreadingHTTPServer(('127.0.0.1',port),Handler)
    while True:
        http = ThreadingHTTPServer(('127.0.0.1',0),Handler)
        if http.server_port not in BANNED:
            return http
        http.server_close()


def ps(pid,field):
    result = subprocess.run(['/bin/ps','-ww','-p',str(pid),'-o',field+'='],capture_output=True,text=True)
    return result.stdout.strip()


def checked(path, mode):
    info = path.lstat()
    if info.st_uid!=os.getuid() or info.st_mode & 0o077 or not mode(info.st_mode):
        raise ValueError('實例權限不符')


def stop(root,record,control):
    checked(record,stat.S_ISREG)
    checked(control,stat.S_ISSOCK)
    info = json.loads(record.read_text())
    pid = info['pid']
    require(type(pid) is int and pid>0 and info['script']==str(SCRIPT) and info['mode'] in ('production','fixtures'))
    cmd = ps(pid,'command')
    require(f' -IB {SCRIPT} ' in cmd+' ' and ('--'+info['mode']) in cmd.split() and
            info['started'] and ps(pid,'lstart')==info['started'])
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(5)
        sock.connect(str(control))
        sock.sendall(json.dumps(info).encode()+b'\n')
        require(sock.recv(16)==b'stopped')


def run(args):
    os.umask(0o077)
    root = Path(args.state_root).absolute()
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    checked(root,stat.S_ISDIR)
    record,control = root/'ui-instance.json',root/'ui-control.sock'
    lock = os.open(root/'ui.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    try:
        checked(root/'ui.lock',stat.S_ISREG)
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            if args.stop:
                return stop(root,record,control)
            raise ValueError('服務已啟動')
        record.unlink(missing_ok=True)
        control.unlink(missing_ok=True)
        if args.stop:
            return
        mode = 'fixtures' if args.fixtures else 'production'
        with tempfile.TemporaryDirectory(prefix='tracker-ui-') as folder, bind(0 if args.fixtures else args.port) as http, socket.socket(socket.AF_UNIX) as listener:
            http.catalog_path = args.catalog
            if args.fixtures:
                fixture = runpy.run_path(str(FIXTURES/'make_fixture_db.py'))
                http.database = fixture['make_fixture_db'](folder)
                http.catalog_path = args.catalog or str(FIXTURES/'catalog.sample.json')
                demo = runpy.run_path(str(FIXTURES/'model_fixtures.py'))['add_model_fixtures']
                demo(http.database,int(time.time()),catalog_path=http.catalog_path)
            else:
                http.database = root/'tasks.sqlite3'
                migrate.ensure_migrated(http.database)
            http.csrf = secrets.token_urlsafe(32)
            info = dict(script=str(SCRIPT),mode=mode,pid=os.getpid(),started=ps(os.getpid(),'lstart'),port=http.server_port)
            listener.bind(str(control))
            os.chmod(control,0o600)
            listener.listen()
            finished,requested = threading.Event(),threading.Event()
            def controller():
                while True:
                    with listener.accept()[0] as peer:
                        peer.settimeout(2)
                        try:
                            if json.loads(peer.makefile('rb').readline(4096))==info:
                                requested.set()
                                stop_live(http)
                                http.shutdown()
                                finished.wait(5)
                                peer.sendall(b'stopped')
                                return
                        except (OSError,ValueError):
                            continue
            worker = threading.Thread(target=controller,daemon=True)
            worker.start()
            def terminate(*_):
                # The handler runs on the serve_forever thread: shut down from another thread, never inline.
                stop_live(http)
                threading.Thread(target=http.shutdown,daemon=True).start()
            for sig in (signal.SIGTERM,signal.SIGINT):
                signal.signal(sig,terminate)
            try:
                with tempfile.NamedTemporaryFile(mode='w',dir=root,delete=False) as tmp:
                    json.dump(info,tmp)
                os.replace(tmp.name,record)
                print(f'http://127.0.0.1:{http.server_port}/',flush=True)
                http.serve_forever(poll_interval=.05)
            finally:
                stop_live(http)
                control.unlink(missing_ok=True)
                record.unlink(missing_ok=True)
                finished.set()
                if requested.is_set():  # let the controller answer --stop; after a signal it is still in accept()
                    worker.join(timeout=1)
    finally:
        os.close(lock)


if __name__=='__main__':
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--stop',action='store_true')
    group.add_argument('--production',action='store_true',help=argparse.SUPPRESS)
    group.add_argument('--fixtures',action='store_true')
    parser.add_argument('--state-root',default=paths.state)
    parser.add_argument('--port',type=int,default=0,help='fixed loopback port for a managed launcher (default: random)')
    parser.add_argument('--catalog',help='model catalog path (fixture mode defaults to fixtures/catalog.sample.json)')
    try:
        run(parser.parse_args())
    except (Error,OSError,ValueError,KeyError,sqlite3.Error):
        sys.exit('啟停失敗，請檢查實例、權限與啟動模式')
