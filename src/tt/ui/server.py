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
from tt.ui import store as store_module  # noqa: E402
store = vars(store_module)
Error = store['Error']
require = store['require']
RESOURCES = {'/': ('index.html','text/html'), '/app.css': ('app.css','text/css'),
             '/app.js': ('app.js','text/javascript'), '/md.js': ('md.js','text/javascript')}
CSP = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
BANNED = {6379,8570,8571,8590,8599,27017,27018}


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def reply(self,status,value,mime='application/json'):
        body = value if isinstance(value,bytes) else json.dumps(value,ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Security-Policy',CSP)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Type',mime+'; charset=utf-8')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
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
        if self.command=='POST':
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
            if self.path=='/api/drafts':
                key,action = None,'create'
            else:
                m = re.fullmatch(r'/api/tasks/([^/?#]+)/(priority|move|pause|resume|draft/(?:save|ready|unready)|model/(?:set|reset|defaults|chain_set|chain_reset)|parallel/set)',self.path)
                require(m,404,'missing','找不到操作')
                key,action = unquote(m[1]),m[2]
            result = store['write'](self.server.database,key,action,data,catalog_path=self.server.catalog_path)
            return self.reply(201 if action=='create' else 200,result)
        if self.path in RESOURCES:
            filename,mime = RESOURCES[self.path]
            raw = (UI/'static'/filename).read_bytes()
            if self.path=='/':
                raw = raw.replace(b'__CSRF__',self.server.csrf.encode())
            return self.reply(200,raw,mime)
        parts = urlsplit(self.path)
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
            finished = threading.Event()
            def controller():
                while True:
                    with listener.accept()[0] as peer:
                        peer.settimeout(2)
                        try:
                            if json.loads(peer.makefile('rb').readline(4096))==info:
                                http.shutdown()
                                finished.wait(5)
                                peer.sendall(b'stopped')
                                return
                        except (OSError,ValueError):
                            continue
            worker = threading.Thread(target=controller,daemon=True)
            worker.start()
            try:
                with tempfile.NamedTemporaryFile(mode='w',dir=root,delete=False) as tmp:
                    json.dump(info,tmp)
                os.replace(tmp.name,record)
                print(f'http://127.0.0.1:{http.server_port}/',flush=True)
                http.serve_forever(poll_interval=.05)
            finally:
                control.unlink(missing_ok=True)
                record.unlink(missing_ok=True)
                finished.set()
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
