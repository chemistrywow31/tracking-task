import argparse
import contextlib
from email.utils import formatdate
import errno
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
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
import traceback
from urllib.parse import parse_qsl, unquote, urlsplit

SCRIPT = Path(__file__).resolve()
UI = SCRIPT.parent
STATIC = UI/'static'
SRC = UI.parents[1]
FIXTURES = SRC.parent/'fixtures'
# Direct script entry (bin/serve runs this file with -IB): trust only our own src tree.
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))
from tt import paths, migrate, model_config_store  # noqa: E402
from tt.harnesses import hooks as hook_ingress, spi as hook_spi, transports as hook_transports  # noqa: E402
from tt.ui import store as store_module, parallel_api, models_api  # noqa: E402
from tt.ui import blocked_asks as blocked_asks_module, dashboard as dashboard_module, dbconn, events as events_module, groups_api, office as office_module, pipelines as pipelines_module, projects as projects_module, rpg as rpg_module, sense as sense_module, trends as trends_module  # noqa: E402
store = vars(store_module)
Error = store['Error']
require = store['require']
RESOURCES = {'/': ('index.html','text/html'), '/app.css': ('app.css','text/css'),
             '/app.js': ('app.js','text/javascript'), '/md.js': ('md.js','text/javascript'),
             '/dashboard.css': ('dashboard.css','text/css'), '/dashboard.js': ('dashboard.js','text/javascript'),
             '/trends-report.css': ('trends-report.css','text/css'), '/trends-report.js': ('trends-report.js','text/javascript'),
             '/groups.css': ('groups.css','text/css'), '/groups.js': ('groups.js','text/javascript'),
             '/requirement-view.js': ('requirement-view.js','text/javascript'),
             '/model-settings.css': ('model-settings.css','text/css'), '/model-settings.js': ('model-settings.js','text/javascript'),
             '/scroll-guard.js': ('scroll-guard.js','text/javascript'),
             '/studio.css': ('studio.css','text/css'), '/studio.js': ('studio.js','text/javascript'),
             '/studio-scene.js': ('studio-scene.js','text/javascript'),
             '/router.js': ('router.js','text/javascript'), '/live.js': ('live.js','text/javascript'),
             '/i18n.js': ('i18n.js','text/javascript'),
             '/http-json.js': ('http-json.js','text/javascript'),
             '/projects.js': ('projects.js','text/javascript'),
             '/favicon.svg': ('favicon.svg','image/svg+xml'),
             '/fonts/Cubic_11.woff2': ('fonts/Cubic_11.woff2','font/woff2')}
STATIC_SUBDIRS = (
    ('/office/', ('office',), {
        '.js': 'text/javascript',
        '.css': 'text/css',
    }),
    ('/assets/office/', ('assets', 'office'), {
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.ogg': 'audio/ogg',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.json': 'application/json',
    }),
    ('/static/rpg/', ('rpg',), {
        '.js': 'text/javascript',
        '.css': 'text/css',
    }),
    ('/static/assets/rpg/', ('assets', 'rpg'), {
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.ogg': 'audio/ogg',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.json': 'application/json',
    }),
    ('/rpg/', ('rpg',), {
        '.js': 'text/javascript',
        '.css': 'text/css',
    }),
    ('/assets/rpg/', ('assets', 'rpg'), {
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
        '.ogg': 'audio/ogg',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.json': 'application/json',
    }),
)
_RPG_STATIC_PREFIXES = frozenset({'/static/rpg/', '/static/assets/rpg/', '/rpg/', '/assets/rpg/'})
_ASSET_VER_QUERY_RE = re.compile(r'v=[A-Za-z0-9_-]{1,32}')
_FORBIDDEN_ENCODED_RE = re.compile(r'%(?:00|2[ef]|5c)', re.I)
# Overview routes (Stage 2b), dispatched to _handle_v2 before the task routes.
V2 = {'/api/dashboard','/api/trends','/api/projects','/api/events','/api/events/poll'}
_live_lock = threading.Lock()
# Stage E POST routes under /api/parallel/tasks/<id>/ → store.mutate action (gate-resolve: CLI only).
PARALLEL_POST = {'inputs': 'parallel/scope', 'judge': 'parallel/judge', 'retry': 'parallel/retry',
                 'manual': 'parallel/manual', 'spec-ready': 'spec/ready', 'gate-resolve': None}
# Static files may be kept by the browser but must be revalidated on every use (If-None-Match or
# If-Modified-Since -> 304, see static_validators), so an edited file is picked up at once. Every /api/* response and the page itself (it carries the CSRF
# token) stay no-store.
STATIC_CACHE = 'no-cache'
# Longest a serialized /api/tasks body is reused when nothing was written: the body holds figures that move
# with the clock alone (idle minutes, a quota cooldown ending), so it may lag by at most this many seconds.
TASKS_CACHE_TTL = 2
CSP = "default-src 'self'; frame-src https://www.youtube-nocookie.com https://www.youtube.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
BANNED = {6379,8570,8571,8590,8599,27017,27018}
MAX_JSON_BODY = 262144
_DRAIN_DEADLINE_SEC = 0.25
_DRAIN_CHUNK_BYTES = 16384
_ORIGIN_HOST_RE = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*')
_ORIGIN_PORT_RE = re.compile(r'[1-9][0-9]{0,4}')


def _normalize_origin(value, *, allow_trailing_slash=False):
    """Validate and normalize an exact http(s)://host[:port] origin, or return None.

    Fail-closed on the raw input (no strip()): rejects any leading/trailing/internal whitespace
    or control characters, wildcards, userinfo, paths (other than an optional single trailing slash
    when parsing config), query/fragment, backslashes, and invalid IPv6 literals or ports.
    """
    if not isinstance(value, str) or not value:
        return None
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F or ch.isspace() for ch in value):
        return None
    if any(ch in value for ch in ('*', '?', '#', '\\', '@')):
        return None
    try:
        parts = urlsplit(value)
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in ('http', 'https'):
        return None
    if not value.lower().startswith(scheme + '://'):
        return None
    if parts.query or parts.fragment or parts.username is not None or parts.password is not None:
        return None
    if parts.path not in (('', '/') if allow_trailing_slash else ('',)):
        return None
    netloc = parts.netloc
    if not netloc:
        return None
    if netloc.startswith('['):
        bracket_end = netloc.find(']')
        if bracket_end <= 1:
            return None
        host_literal = netloc[1:bracket_end]
        rest = netloc[bracket_end + 1:]
        try:
            ip = ipaddress.IPv6Address(host_literal)
        except ValueError:
            return None
        host_out = f'[{ip.compressed}]'
        if not rest:
            port = None
        elif rest.startswith(':') and _ORIGIN_PORT_RE.fullmatch(rest[1:]):
            port = int(rest[1:])
        else:
            return None
    else:
        if '[' in netloc or ']' in netloc:
            return None
        if ':' in netloc:
            host_part, _, port_part = netloc.partition(':')
            if ':' in port_part or not _ORIGIN_PORT_RE.fullmatch(port_part):
                return None
            port = int(port_part)
        else:
            host_part, port = netloc, None
        host_lower = host_part.lower()
        if not _ORIGIN_HOST_RE.fullmatch(host_lower):
            return None
        host_out = host_lower
    if port is not None and not (1 <= port <= 65535):
        return None
    if (scheme == 'http' and port == 80) or (scheme == 'https' and port == 443):
        port = None
    return f'{scheme}://{host_out}' if port is None else f'{scheme}://{host_out}:{port}'


def parse_allowed_origins(raw):
    """Parse comma-separated TT_ALLOWED_ORIGINS into a frozenset of exact normalized origins.

    Only plain ASCII spaces around commas are trimmed; any control character (e.g. CR/LF/TAB)
    or invalid origin entry is rejected fail-closed so a malformed value never widens the allowlist.
    """
    if not raw or not isinstance(raw, str):
        return frozenset()
    out = set()
    for item in raw.split(','):
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in item):
            continue
        entry = item.strip(' ')
        norm = _normalize_origin(entry, allow_trailing_slash=True)
        if norm:
            out.add(norm)
    return frozenset(out)


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def reply(self,status,value,mime='application/json',headers=(),content_length=None,cache='no-store'):
        body = value if isinstance(value,bytes) else json.dumps(value,ensure_ascii=False).encode()
        self.send_response(status)
        for name,val in headers:
            self.send_header(name,val)
        self.send_header('Content-Security-Policy',CSP)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cache-Control',cache)
        ctype = mime + '; charset=utf-8' if (mime.startswith('text/') or mime == 'application/json') else mime
        self.send_header('Content-Type', ctype)
        clen = len(body) if content_length is None else int(content_length)
        self.send_header('Content-Length',str(clen))
        self.end_headers()
        if self.command!='HEAD':
            self.wfile.write(body)

    def not_modified(self,headers,cache='no-store'):
        """304 for a conditional request whose validator still matches: no body, so no Content-Type or
        Content-Length either. ``headers`` carries the validators; the cache rule and the security headers
        are repeated."""
        self.send_response(304)
        for name,val in headers:
            self.send_header(name,val)
        self.send_header('Content-Security-Policy',CSP)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cache-Control',cache)
        self.end_headers()

    def etag_matches(self,etag):
        """If-None-Match against our validator: ``*`` or any listed tag, compared weakly (a W/ prefix is ignored)."""
        for value in self.headers.get_all('If-None-Match',[]):
            for item in value.split(','):
                tag = item.strip()
                if tag=='*' or (tag[2:] if tag.startswith('W/') else tag)==etag:
                    return True
        return False

    def static_unchanged(self,validators):
        """Does the client already hold this static file? If-None-Match decides alone when it is sent;
        otherwise If-Modified-Since must repeat our Last-Modified exactly (it is compared as a token, not
        as a date, so a file restored with an older time is never taken for unchanged)."""
        known = dict(validators)
        if self.headers.get('If-None-Match') is not None:
            return self.etag_matches(known['ETag'])
        since = self.headers.get('If-Modified-Since')
        return since is not None and since.strip()==known.get('Last-Modified')

    def send_error(self,code,message=None,explain=None):
        self.reply(code,dict(code='http_error',message='請求格式或方法錯誤'))

    def header(self,name):
        vals = self.headers.get_all(name,[])
        return vals[0] if len(vals)==1 else ''

    def _poke_events(self):
        hub = getattr(self.server, 'events_hub', None)
        if hub is not None:
            hub.poke()

    def handle_request(self):
        port = self.server.server_port
        host = self.header('Host')
        parts = urlsplit(self.path)
        if self.path.startswith('/api/v1/hooks/') or parts.path.startswith('/api/v1/hooks/'):
            return self._handle_hook(parts, host)
        require(host in (f'127.0.0.1:{port}',f'localhost:{port}'),403,'host','主機不符')
        model_route = re.fullmatch(r'/api/tasks/([^/?#]+)/model/(config|inherit|receipt)', self.path)
        if self.path == '/api/config/models' or model_route:
            if self.command == 'GET' and not model_route:
                return self.reply(200, models_api.show(self.server))
            require(self.command == 'POST' or (self.command == 'PUT' and not model_route),
                    405, 'method_not_allowed', '不支援的方法')
            result = models_api.write(self.server, self.json_body(host),
                                      unquote(model_route[1]) if model_route else None,
                                      model_route[2] if model_route else None)
            if not result['replayed']:
                tasks_cache(self.server).invalidate()
                self._poke_events()
            return self.reply(200, result)
        require(self.command != 'PUT', 404, 'missing', '找不到操作')
        if self.path.startswith('/api/parallel/'):
            return self._handle_parallel(parts)
        if parts.path == '/api/groups' or parts.path.startswith('/api/groups/'):
            return self._handle_groups(parts, host)
        if parts.path in ('/api/sense', '/api/sense/run'):
            return self._handle_sense(parts, host)
        if parts.path == '/api/pipelines':
            return self._handle_pipelines(parts, host)
        if parts.path == '/api/office' or parts.path.startswith('/api/office/'):
            return self._handle_office(parts, host)
        if parts.path.startswith('/api/rpg/'):
            return self._handle_rpg(parts, host)
        if parts.path in ('/api/studio/dispatch', '/api/studio/register-track', '/api/studio/events', '/api/studio/task-state', '/api/studio/project-update'):
            return self._handle_studio(parts, host)
        if parts.path in V2:
            return self._handle_v2(parts,host)
        if self.command=='POST':
            data = self.json_body(host)
            m_nudge = re.fullmatch(r'/api/tasks/([^/?#]+)/nudge', parts.path)
            if m_nudge and not parts.query and '?' not in self.path and '#' not in self.path:
                self.connection.settimeout(20)
                status, payload = sense_module.nudge_task(
                    self.server.database,
                    unquote(m_nudge[1]),
                    data,
                    model_options=models_api.location(self.server),
                    hub_path=getattr(self.server, 'hub_db', None),
                )
                if status == 200:
                    self._poke_events()
                return self.reply(status, payload)
            if self.path=='/api/drafts':
                key,action = None,'create'
            else:
                m = re.fullmatch(r'/api/tasks/([^/?#]+)/(priority|move|pause|resume|draft/(?:save|ready|unready)|model/(?:set|reset|defaults|chain_set|chain_reset)|parallel/set)',self.path)
                require(m,404,'missing','找不到操作')
                key,action = unquote(m[1]),m[2]
            result = store['write'](self.server.database,key,action,data,catalog_path=self.server.catalog_path,
                                    model_options=models_api.location(self.server))
            self._poke_events()
            return self.reply(201 if action=='create' else 200,result)
        # Static files keep exact paths; only "/" may carry a query (the overview keeps its state in the URL).
        page = self.path if self.path in RESOURCES else '/' if parts.path=='/' and '#' not in self.path else None
        if page:
            filename,mime = RESOURCES[page]
            if page=='/':
                raw = (UI/'static'/filename).read_bytes()
                raw = raw.replace(b'__CSRF__',self.server.csrf.encode())
                raw = raw.replace(b'__ASSET_VER__',_server_asset_ver(self.server).encode())
                return self.reply(200,raw,mime)  # no-store: the page carries the per-start CSRF token
            with open(UI/'static'/filename,'rb') as fh:
                validators = static_validators(os.fstat(fh.fileno()))
                if self.static_unchanged(validators):
                    return self.not_modified(validators,cache=STATIC_CACHE)
                raw = fh.read()
            return self.reply(200,raw,mime,headers=validators,cache=STATIC_CACHE)
        if parts.path.startswith('/assets/local-skins/'):
            return self._serve_local_skin_asset(parts)
        if any(parts.path.startswith(prefix) for prefix, _, _ in STATIC_SUBDIRS):
            return self._serve_static_subdir(parts)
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
        if route[1] is None:
            # The whole list: serialized once per state of the data and reused (see TasksCache). Still no-store;
            # the ETag only lets a client that kept its own copy ask "has this changed?" and get an empty 304.
            etag,body = tasks_cache(self.server).get(self.server)
            if self.etag_matches(etag):
                return self.not_modified((('ETag',etag),))
            return self.reply(200,body,headers=(('ETag',etag),))
        with contextlib.closing(store['connection'](self.server.database,True)) as db:
            db.execute('BEGIN')
            result = store['read'](db,unquote(route[1]),'draft' if route[2] else 'tasks',
                                   catalog_path=self.server.catalog_path,
                                   full_requirement=not route[2], full_model=not route[2],
                                   model_options=models_api.location(self.server))
        self.reply(200,result)

    def _handle_hook(self, parts, host):
        """Optional loopback POST /api/v1/hooks/<harness>/<event> (disabled by default).

        Enforces strict 127.0.0.1:<port> Host, no Origin header, O_NOFOLLOW 0600 bearer token file,
        bounded <= 64 KiB strict JSON (no duplicate keys), and zero secret echo in errors/logs.
        """
        port = self.server.server_port
        require(host == f'127.0.0.1:{port}', 403, 'host', 'Host must be 127.0.0.1:<port>.')
        require('Origin' not in self.headers, 403, 'origin', 'Cross-origin requests are not allowed on hook endpoint.')
        enabled = bool(getattr(self.server, 'hook_enabled', False))
        token_path = getattr(self.server, 'hook_token_path', None)
        if not enabled or not token_path:
            return self.reply(404, dict(ok=False, code='hook_disabled', message='Hook HTTP endpoint is disabled.'))
        if self.command != 'POST':
            return self.reply(405, dict(ok=False, code='method_not_allowed', message='Only POST is allowed.'))
        try:
            expected_token = hook_transports.load_hook_token(token_path)
        except hook_spi.SpiError:
            return self.reply(503, dict(ok=False, code='hook_token_unavailable',
                                        message='Hook token configuration is unavailable or unsafe.'))

        auth_vals = self.headers.get_all('Authorization', [])
        hook_vals = self.headers.get_all('X-TT-Hook-Token', [])
        if len(auth_vals) > 1 or len(hook_vals) > 1:
            return self.reply(401, dict(ok=False, code='unauthorized', message='Invalid or missing hook token.'))
        if not hook_transports.verify_hook_token(
            expected_token,
            auth_header=auth_vals[0] if auth_vals else '',
            hook_header=hook_vals[0] if hook_vals else '',
        ):
            return self.reply(401, dict(ok=False, code='unauthorized', message='Invalid or missing hook token.'))

        if parts.query or '?' in self.path or '#' in self.path:
            return self.reply(400, dict(ok=False, code='invalid_input', message='Query strings and fragments are not allowed.'))
        m = re.fullmatch(r'/api/v1/hooks/([^/?#]+)/([^/?#]+)', parts.path)
        if not m:
            return self.reply(404, dict(ok=False, code='missing', message='Unknown hook path.'))
        raw_harness, raw_event = unquote(m[1]), unquote(m[2])
        if '/' in raw_harness or '/' in raw_event or '..' in raw_harness or '..' in raw_event:
            return self.reply(400, dict(ok=False, code='invalid_input', message='Invalid hook route segment.'))
        try:
            harness_id = hook_spi.check_identifier(raw_harness, 'harness', hook_spi.HARNESS_ID)
            event_name = hook_spi.check_text(raw_event, 128, 'raw_event')
        except hook_spi.SpiError as exc:
            return self.reply(exc.http_status, dict(ok=False, code=exc.code, message=exc.safe_message()))

        if self.header('Content-Type').lower().replace(' ', '') not in ('application/json', 'application/json;charset=utf-8'):
            return self.reply(415, dict(ok=False, code='mime', message='Content-Type must be application/json.'))
        if 'Transfer-Encoding' in self.headers:
            return self.reply(400, dict(ok=False, code='invalid_input', message='Transfer-Encoding is not allowed.'))
        if 'Content-Length' not in self.headers:
            return self.reply(411, dict(ok=False, code='length', message='Content-Length is required.'))
        length = self.header('Content-Length')
        if not re.fullmatch('[0-9]{1,18}', length):
            return self.reply(400, dict(ok=False, code='invalid_input', message='Invalid Content-Length.'))
        max_bytes = int(getattr(self.server, 'hook_max_bytes', hook_transports.MAX_HOOK_BYTES))
        size = int(length)
        if size > max_bytes:
            return self.reply(413, dict(ok=False, code='too_large', message='Hook payload exceeds size limit.'))
        raw = self.rfile.read(size)
        if len(raw) != size:
            return self.reply(400, dict(ok=False, code='invalid_input', message='Incomplete request body.'))
        try:
            data = hook_transports.parse_strict_json_bytes(raw, max_bytes=max_bytes)
            with contextlib.closing(store['connection'](self.server.database, False)) as db:
                result = hook_ingress.ingest_hook(
                    db, harness_id, event_name, data,
                    registry=getattr(self.server, 'hook_registry', None),
                )
            self._poke_events()
            return self.reply(200, result)
        except hook_spi.SpiError as exc:
            return self.reply(exc.http_status, dict(ok=False, code=exc.code, message=exc.safe_message()))

    def _drain_small_body(self, *, clock=time.monotonic, max_seconds=_DRAIN_DEADLINE_SEC):
        """Best-effort bounded drain of a small POST/PUT body before an early 4xx reply.

        HTTP/1.0 closes the socket right after replying; closing while unread body bytes sit in the
        receive buffer triggers TCP RST, which reverse proxies can turn into an empty 502.
        A single monotonic deadline bounds total elapsed time across chunked read1() syscalls.
        """
        if 'Transfer-Encoding' in self.headers or 'Content-Length' not in self.headers:
            return
        length = self.header('Content-Length')
        if not re.fullmatch('[0-9]{1,18}', length):
            return
        remaining = int(length)
        if not (0 < remaining <= MAX_JSON_BODY):
            return
        prev = self.connection.gettimeout()
        deadline = clock() + max_seconds
        read_once = getattr(self.rfile, 'read1', None) or self.rfile.read
        try:
            while remaining > 0:
                left = deadline - clock()
                if left <= 0:
                    break
                self.connection.settimeout(left)
                chunk = read_once(min(remaining, _DRAIN_CHUNK_BYTES))
                if not chunk:
                    break
                remaining -= len(chunk)
        except (OSError, socket.timeout):
            pass
        finally:
            with contextlib.suppress(OSError):
                self.connection.settimeout(prev)

    def json_body(self, host):
        """Shared POST checks (Origin, per-start CSRF token, JSON type, explicit bounded length)."""
        origin = self.header('Origin')
        allowed_origins = getattr(self.server, 'allowed_origins', frozenset())
        origin_ok = bool(origin) and (
            origin == 'http://' + host
            or (bool(allowed_origins) and _normalize_origin(origin, allow_trailing_slash=False) in allowed_origins)
        )
        if not origin_ok:
            self._drain_small_body()
            require(False, 403, 'origin', '來源網域未授權，請確認網址或重新載入頁面')
        if not secrets.compare_digest(self.header('X-CSRF-Token').encode(), self.server.csrf.encode()):
            self._drain_small_body()
            require(False, 403, 'csrf', '頁面憑證已過期，請重新整理頁面後再送出')
        if self.header('Content-Type').lower().replace(' ', '') not in (
            'application/json', 'application/json;charset=utf-8',
        ):
            self._drain_small_body()
            require(False, 415, 'mime', '請使用 JSON')
        require('Transfer-Encoding' not in self.headers)
        require('Content-Length' in self.headers, 411, 'length', '缺少長度')
        length = self.header('Content-Length')
        require(re.fullmatch('[0-9]{1,18}', length))
        require(int(length) <= MAX_JSON_BODY, 413, 'too_large', '請求過大')
        raw = self.rfile.read(int(length))
        require(len(raw) == int(length))
        data = json.loads(raw.decode('utf-8'))
        require(isinstance(data, dict))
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
        result = store['write'](self.server.database,key,action,data,catalog_path=self.server.catalog_path,after=after,
                                model_options=models_api.location(self.server))
        self._poke_events()
        return self.reply(200,result)

    def _handle_sense(self, parts, host):
        """GET /api/sense (read-only hub snapshot) and POST /api/sense/run (CSRF-protected manual sense)."""
        require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
        hub_db = getattr(self.server, 'hub_db', None)
        if parts.path == '/api/sense':
            require(self.command == 'GET', 404, 'missing', '找不到操作')
            return self.reply(200, sense_module.read_hub_sense(
                hub_db, tt_db_path=self.server.database, model_options=models_api.location(self.server)))
        require(self.command == 'POST', 404, 'missing', '找不到操作')
        self.json_body(host)
        self.connection.settimeout(20)
        status, payload = sense_module.run_sense(
            self.server.database, hub_path=hub_db, model_options=models_api.location(self.server))
        if status == 200:
            self._poke_events()
        return self.reply(status, payload)

    def _handle_pipelines(self, parts, host):
        """GET /api/pipelines (presets + custom + bindings) and POST /api/pipelines (CSRF-protected CRUD)."""
        require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
        p_path = pipelines_module.default_pipelines_path(
            getattr(self.server, 'pipelines_path', None),
            state_root=getattr(self.server, 'state_root', None),
            fixtures=bool(getattr(self.server, 'fixtures_mode', False)),
        )
        if self.command == 'GET':
            return self.reply(200, pipelines_module.load_pipelines(p_path))
        require(self.command == 'POST', 404, 'missing', '找不到操作')
        data = self.json_body(host)
        result = pipelines_module.mutate_pipelines(p_path, data)
        if not result.get('replayed'):
            self._poke_events()
        return self.reply(200, result)

    def _serve_static_subdir(self, parts):
        """Serve whitelisted static assets under /office/*, /assets/office/*, /static/rpg/*, and /static/assets/rpg/* with strict path hardening."""
        require(self.command in ('GET', 'HEAD'), 405, 'method_not_allowed', '不支援的方法')
        require(not parts.fragment and '#' not in self.path, 400, 'invalid', '靜態資源不允許片段')
        matched = None
        for prefix, subdir_parts, mime_map in STATIC_SUBDIRS:
            if parts.path.startswith(prefix):
                matched = (prefix, subdir_parts, mime_map)
                break
        require(matched is not None, 404, 'missing', '找不到頁面')
        prefix, subdir_parts, mime_map = matched
        if prefix in _RPG_STATIC_PREFIXES:
            if '?' in self.path or parts.query:
                require(
                    self.path.count('?') == 1 and bool(_ASSET_VER_QUERY_RE.fullmatch(parts.query)),
                    400, 'invalid', '靜態資源僅允許版本查詢參數',
                )
        else:
            require(
                not parts.query and '?' not in self.path,
                400, 'invalid', '靜態資源不允許查詢參數或片段',
            )
        rel_raw = parts.path[len(prefix):]
        require(bool(rel_raw), 404, 'missing', '找不到頁面')
        require(
            '\\' not in rel_raw and '\x00' not in rel_raw and not _FORBIDDEN_ENCODED_RE.search(rel_raw),
            400, 'invalid', '不合法的資源路徑',
        )
        rel = unquote(rel_raw)
        require(
            bool(rel) and '\\' not in rel and '\x00' not in rel and '..' not in rel
            and not rel.startswith('/') and not rel.endswith('/') and '//' not in rel,
            400, 'invalid', '不合法的資源路徑',
        )
        segments = rel.split('/')
        for seg in segments:
            require(
                bool(seg) and seg not in ('.', '..') and '/' not in seg and '\\' not in seg
                and not any(ord(ch) < 32 or ord(ch) == 127 for ch in seg),
                400, 'invalid', '不合法的資源路徑',
            )
            require(not seg.startswith('.'), 403, 'forbidden', '禁止存取隱藏檔案')

        suffix = Path(segments[-1]).suffix.lower()
        mime = mime_map.get(suffix)
        require(mime is not None, 403, 'forbidden', '不支援的資源格式')

        cur = Path(getattr(self.server, 'static_dir', None) or STATIC)
        for part in subdir_parts:
            cur = cur / part
            require(not cur.is_symlink(), 403, 'forbidden', '禁止存取連結路徑')
            if not cur.exists() or not cur.is_dir():
                raise Error(404, 'missing', '找不到頁面')
        base_resolved = cur.resolve(strict=True)

        for seg in segments:
            cur = cur / seg
            require(not cur.is_symlink(), 403, 'forbidden', '禁止存取連結路徑')

        try:
            st = os.lstat(cur)
        except OSError as exc:
            if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.ENAMETOOLONG):
                raise Error(404, 'missing', '找不到頁面')
            raise
        require(not stat.S_ISLNK(st.st_mode), 403, 'forbidden', '禁止存取連結路徑')
        if not stat.S_ISREG(st.st_mode):
            raise Error(404, 'missing', '找不到頁面')

        resolved = cur.resolve(strict=True)
        require(resolved.is_relative_to(base_resolved), 403, 'forbidden', '禁止存取路徑')

        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
        try:
            fd = os.open(str(cur), flags)
        except OSError as exc:
            if exc.errno in (errno.ELOOP, errno.EACCES, errno.EPERM):
                raise Error(403, 'forbidden', '禁止存取連結路徑')
            if exc.errno in (errno.ENOENT, errno.ENOTDIR):
                raise Error(404, 'missing', '找不到頁面')
            raise
        try:
            fst = os.fstat(fd)
            if not stat.S_ISREG(fst.st_mode):
                raise Error(404, 'missing', '找不到頁面')
            # The validators come from the descriptor that passed every check above, and a match answers
            # before a single byte of the file is read.
            asset_headers = (('X-Asset-Version', _server_asset_ver(self.server)),) + static_validators(fst)
            if self.static_unchanged(asset_headers):
                return self.not_modified(asset_headers, cache=STATIC_CACHE)
            if self.command == 'HEAD':
                return self.reply(200, b'', mime, headers=asset_headers, content_length=fst.st_size, cache=STATIC_CACHE)
            with os.fdopen(fd, 'rb') as fh:
                fd = -1
                data = fh.read()
        finally:
            if fd >= 0:
                os.close(fd)
        return self.reply(200, data, mime, headers=asset_headers, cache=STATIC_CACHE)

    def _serve_office_pack_asset(self, parts):
        """GET|HEAD /api/office/pack-asset/<pack_id>/<rel_path> with strict traversal & symlink guards."""
        require(self.command in ('GET', 'HEAD'), 405, 'method_not_allowed', '不支援的方法')
        require(not parts.fragment and '#' not in self.path, 400, 'invalid', '靜態資源不允許片段')
        if '?' in self.path or parts.query:
            require(
                self.path.count('?') == 1 and bool(_ASSET_VER_QUERY_RE.fullmatch(parts.query)),
                400, 'invalid', '資源僅允許版本查詢參數',
            )
        prefix = '/api/office/pack-asset/'
        tail_raw = parts.path[len(prefix):]
        require(bool(tail_raw), 404, 'missing', '找不到資源')
        require(
            '\\' not in tail_raw and '\x00' not in tail_raw and not _FORBIDDEN_ENCODED_RE.search(tail_raw),
            400, 'invalid', '不合法的資源路徑',
        )
        require('/' in tail_raw, 400, 'invalid', '不合法的資源路徑')
        pack_raw, rel_raw = tail_raw.split('/', 1)
        pack_id = unquote(pack_raw)
        rel_path = unquote(rel_raw)
        data, mime = office_module.resolve_pack_asset(
            pack_id,
            rel_path,
            packs_dir=getattr(self.server, 'office_packs_dir', None),
        )
        if self.command == 'HEAD':
            return self.reply(200, b'', mime, content_length=len(data))
        return self.reply(200, data, mime)

    def _serve_local_skin_asset(self, parts):
        """GET|HEAD /assets/local-skins/<relpath> with strict realpath, symlink & .png allowlist guards."""
        require(self.command in ('GET', 'HEAD'), 405, 'method_not_allowed', '不支援的方法')
        require(not parts.fragment and '#' not in self.path, 400, 'invalid', '靜態資源不允許片段')
        if '?' in self.path or parts.query:
            require(
                self.path.count('?') == 1 and bool(_ASSET_VER_QUERY_RE.fullmatch(parts.query)),
                400, 'invalid', '資源僅允許版本查詢參數',
            )
        prefix = '/assets/local-skins/'
        tail_raw = parts.path[len(prefix):]
        require(bool(tail_raw), 404, 'missing', '找不到皮膚資源')
        require(
            '\\' not in tail_raw and '\x00' not in tail_raw and not _FORBIDDEN_ENCODED_RE.search(tail_raw),
            400, 'invalid', '不合法的皮膚資源路徑',
        )
        rel_path = unquote(tail_raw)
        data, mime = office_module.resolve_local_skin_asset(
            rel_path,
            skins_dir=getattr(self.server, 'office_skins_dir', None),
        )
        if self.command == 'HEAD':
            return self.reply(200, b'', mime, content_length=len(data), cache=STATIC_CACHE)
        return self.reply(200, data, mime, cache=STATIC_CACHE)

    def _handle_office(self, parts, host):
        """Office World API: prefs, handoffs, packs, pack-asset, local-skins, decisions, bot-talk, and blocked asks
        (the list of everything that waits on the owner, read by every view)."""
        packs_dir = getattr(self.server, 'office_packs_dir', None)
        skins_dir = getattr(self.server, 'office_skins_dir', None)
        if parts.path == '/api/office/blocked-asks':
            # On-demand and cached: never part of the first paint (/api/tasks, /api/dashboard)
            require(self.command == 'GET', 405, 'method_not_allowed', '不支援的方法')
            require('#' not in self.path, 400, 'invalid', '查詢參數格式錯誤')
            require(not ('?' in self.path and not parts.query), 400, 'invalid', '查詢參數格式錯誤')
            params = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=bool(parts.query))
            require(params in ([], [('refresh', '1')]), 400, 'invalid', '查詢參數格式錯誤')
            return self.reply(200, blocked_asks_module.list_blocked_asks(
                self.server.database,
                refresh=bool(params),
                owner_aliases=_owner_aliases(),
                runner=getattr(self.server, 'blocked_asks_runner', None),
                detail_roots=getattr(self.server, 'detail_roots', None),
            ))

        if parts.path == '/api/office/blocked-asks/answer':
            require(self.command == 'POST', 405, 'method_not_allowed', '不支援的方法')
            require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
            data = self.json_body(host)
            self.connection.settimeout(20)
            status, payload = blocked_asks_module.answer_blocked_ask(
                self.server.database,
                data,
                hub_path=getattr(self.server, 'hub_db', None),
                relay_config_path=getattr(self.server, 'office_relay_path', None),
                model_options=models_api.location(self.server),
                runner=getattr(self.server, 'blocked_asks_runner', None),
            )
            if status == 200 and payload.get('kind') == 'tt_task' and not payload.get('replayed'):
                self._poke_events()
            return self.reply(status, payload)

        if parts.path in ('/api/office/blocked-asks/dismiss', '/api/office/blocked-asks/locate'):
            # Neither approves anything: one relabels a stale coding-tool prompt, the other shows a terminal
            require(self.command == 'POST', 405, 'method_not_allowed', '不支援的方法')
            require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
            data = self.json_body(host)
            if parts.path.endswith('/dismiss'):
                status, payload = blocked_asks_module.dismiss_cli_wait(self.server.database, data)
                if payload.get('dismissed'):
                    self._poke_events()
            else:
                self.connection.settimeout(20)
                status, payload = blocked_asks_module.locate_worker_wait(
                    data, runner=getattr(self.server, 'blocked_asks_runner', None))
            return self.reply(status, payload)

        if parts.path == '/api/office/prefs':
            require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
            prefs_path = office_module.default_prefs_path(getattr(self.server, 'office_prefs_path', None))
            if self.command == 'GET':
                return self.reply(200, office_module.load_prefs(prefs_path, packs_dir=packs_dir, skins_dir=skins_dir))
            require(self.command == 'POST', 404, 'missing', '找不到操作')
            data = self.json_body(host)
            result = office_module.update_prefs(prefs_path, data, packs_dir=packs_dir, skins_dir=skins_dir)
            if not result.get('replayed'):
                self._poke_events()
            return self.reply(200, result)

        if parts.path == '/api/office/local-skins':
            require(self.command == 'GET', 405, 'method_not_allowed', '不支援的方法')
            require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
            return self.reply(200, office_module.list_local_skins(skins_dir=skins_dir))

        if parts.path == '/api/office/packs':
            require(self.command == 'GET', 405, 'method_not_allowed', '不支援的方法')
            require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
            return self.reply(200, office_module.list_office_packs(packs_dir=packs_dir))

        if parts.path.startswith('/api/office/pack-asset/'):
            return self._serve_office_pack_asset(parts)

        if parts.path == '/api/office/decisions':
            require(self.command == 'GET', 405, 'method_not_allowed', '不支援的方法')
            require('#' not in self.path, 400, 'invalid', '查詢參數格式錯誤')
            require(not ('?' in self.path and not parts.query), 400, 'invalid', '查詢參數格式錯誤')
            params = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=bool(parts.query))
            q_val = ''
            cat_val = ''
            scope_val = ''
            status_val = 'active'
            limit_val = office_module.DEFAULT_DECISION_LIMIT
            seen_keys = set()
            for k, v in params:
                require(k in ('q', 'category', 'scope', 'status', 'limit') and k not in seen_keys, 400, 'invalid', '查詢參數格式錯誤')
                seen_keys.add(k)
                if k == 'q':
                    require(len(v) <= 120, 400, 'invalid', '搜尋關鍵字過長')
                    q_val = v
                elif k == 'category':
                    require(len(v) <= 48, 400, 'invalid', 'category 格式錯誤')
                    cat_val = v
                elif k == 'scope':
                    require(len(v) <= 64, 400, 'invalid', 'scope 格式錯誤')
                    scope_val = v
                elif k == 'status':
                    require(v in office_module.VALID_DECISION_STATUSES, 400, 'invalid', 'status 參數錯誤')
                    status_val = v
                else:
                    require(bool(re.fullmatch(r'[0-9]{1,4}', v)), 400, 'invalid', 'limit 格式錯誤')
                    limit_val = int(v)
                    require(1 <= limit_val <= office_module.MAX_DECISION_LIMIT, 400, 'invalid', 'limit 超出範圍')
            return self.reply(
                200,
                office_module.list_decisions(
                    hub_path=getattr(self.server, 'hub_db', None),
                    q=q_val,
                    category=cat_val,
                    scope=scope_val,
                    status=status_val,
                    limit=limit_val,
                ),
            )

        if parts.path == '/api/office/bot-talk':
            require(self.command == 'POST', 405, 'method_not_allowed', '不支援的方法')
            require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
            data = self.json_body(host)
            status, payload = office_module.dispatch_bot_talk(
                self.server.database,
                data,
                hub_path=getattr(self.server, 'hub_db', None),
                relay_config_path=getattr(self.server, 'office_relay_path', None),
                model_options=models_api.location(self.server),
            )
            if status == 201:
                self._poke_events()
            return self.reply(status, payload)

        if parts.path == '/api/office/handoffs':
            require(self.command == 'GET', 404, 'missing', '找不到操作')
            require('#' not in self.path, 400, 'invalid', '查詢參數格式錯誤')
            require(not ('?' in self.path and not parts.query), 400, 'invalid', '查詢參數格式錯誤')
            params = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=bool(parts.query))
            since = 0
            limit = office_module.DEFAULT_HANDOFF_LIMIT
            seen_keys = set()
            for k, v in params:
                require(k in ('since', 'limit') and k not in seen_keys, 400, 'invalid', '查詢參數格式錯誤')
                seen_keys.add(k)
                require(bool(re.fullmatch(r'[0-9]{1,12}', v)), 400, 'invalid', '查詢參數格式錯誤')
                num = int(v)
                if k == 'since':
                    since = num
                else:
                    require(1 <= num <= office_module.MAX_HANDOFF_LIMIT, 400, 'invalid', 'limit 須介於 1 至 100 之間')
                    limit = num
            return self.reply(200, office_module.list_handoffs(self.server.database, since=since, limit=limit))

        require(False, 404, 'missing', '找不到頁面')

    def _load_rpg_tasks(self, db):
        """Load enriched tasks for RPG state/sync routes, falling back cleanly on minimal DBs.

        Lock contention is not a minimal DB: it is raised (503 + Retry-After, see do_GET). Falling back to the
        raw rows there would classify a task without its complexity / stage, and Ship XP is posted once per
        task under ``ship:<task_id>``: a tier computed from the wrong rows would stay wrong for good.
        """
        try:
            snap = store['read'](db, None, 'tasks', catalog_path=self.server.catalog_path,
                                 model_options=models_api.location(self.server))
            task_list = list(snap.get('tasks', [])) if isinstance(snap, dict) else []
            if task_list:
                cols = {r[1] for r in db.execute('PRAGMA table_info(task)').fetchall()}
                if 'handoff_ref' in cols:
                    hrefs = {r[0]: r[1] for r in db.execute('SELECT id, handoff_ref FROM task').fetchall()}
                    for t in task_list:
                        if 'handoff_ref' not in t and t.get('id') in hrefs:
                            t['handoff_ref'] = hrefs[t['id']]
            return task_list
        except sqlite3.OperationalError as exc:
            if dbconn.busy(exc):
                raise
            return None
        except (KeyError, TypeError):
            return None

    def _rpg_read(self, query):
        """Run a read-only RPG query on a fresh connection, waiting a busy database out before the 503.

        Reads are idempotent, so they take the same backoff ladder as the RPG writes; a database that stays
        busy past it still raises, and do_GET / do_POST answer 503 + Retry-After.
        """
        last_exc = None
        for delay in rpg_module.BUSY_BACKOFF_SEC:
            if delay:
                time.sleep(delay)
            try:
                with contextlib.closing(store['connection'](self.server.database, True)) as db:
                    return query(db)
            except sqlite3.OperationalError as exc:
                if not dbconn.busy(exc):
                    raise
                last_exc = exc
        raise last_exc

    def _handle_rpg(self, parts, host):
        """GET|POST /api/rpg/* routes dispatched to rpg.py handlers with CSRF/Host protection."""
        require('#' not in self.path, 400, 'invalid', '查詢參數格式錯誤')
        skills_cfg = getattr(self.server, 'rpg_skills_path', None)
        if self.command == 'GET':
            def read_route(db):
                tasks_list = None
                if parts.path.rstrip('/') == '/api/rpg/state':
                    db.execute('BEGIN')
                    tasks_list = self._load_rpg_tasks(db)
                return rpg_module.handle_rpg_get(
                    parts.path, parts.query, db, tasks=tasks_list, config_dir=skills_cfg,
                )

            status, payload = self._rpg_read(read_route)
            return self.reply(status, payload)

        require(self.command == 'POST', 405, 'method_not_allowed', '不支援的方法')
        require(not parts.query and '?' not in self.path, 404, 'missing', '找不到頁面')
        data = self.json_body(host)
        tasks_list = None
        if parts.path.rstrip('/') == '/api/rpg/sync-history':
            def load_tasks(ro_db):
                ro_db.execute('BEGIN')
                return self._load_rpg_tasks(ro_db)

            tasks_list = self._rpg_read(load_tasks)
        with contextlib.closing(store['connection'](self.server.database, False)) as db:
            status, payload = rpg_module.handle_rpg_post(
                parts.path, data, db, tasks=tasks_list, config_dir=skills_cfg,
            )
        if 200 <= status < 300:
            self._poke_events()
        return self.reply(status, payload)

    def _handle_studio(self, parts, host):
        """Studio routes: GET /api/studio/events, POST /api/studio/dispatch|register-track|task-state|project-update."""
        require(not parts.query and '?' not in self.path and '#' not in self.path, 404, 'missing', '找不到頁面')
        if parts.path == '/api/studio/events':
            require(self.command == 'GET', 404, 'missing', '找不到操作')
            return self.reply(200, sense_module.list_studio_events(self.server.database, limit=15))
        require(self.command == 'POST', 404, 'missing', '找不到操作')
        data = self.json_body(host)
        if parts.path == '/api/studio/register-track':
            status, payload = sense_module.register_studio_track(self.server.database, data)
            if status == 201:
                self._poke_events()
            return self.reply(status, payload)
        if parts.path == '/api/studio/task-state':
            status, payload = sense_module.update_studio_task_state(self.server.database, data)
            if status == 200 and not payload.get('replayed'):
                self._poke_events()
                if payload.get('state') in ('ready', 'closed'):
                    payload['relay'] = sense_module.trigger_instant_relay(
                        self.server.database,
                        getattr(self.server, 'hub_db', None),
                        payload['task_id'], model_options=models_api.location(self.server),
                    )
            return self.reply(status, payload)
        if parts.path == '/api/studio/project-update':
            status, payload = sense_module.update_studio_project(self.server.database, data)
            if status == 200 and not payload.get('replayed'):
                self._poke_events()
            return self.reply(status, payload)
        status, payload = sense_module.dispatch_studio_task(self.server.database, data)
        if status == 201:
            self._poke_events()
            wake = bool(payload.pop('_wake', True))
            if wake:
                payload['relay'] = sense_module.trigger_instant_relay(
                    self.server.database,
                    getattr(self.server, 'hub_db', None),
                    payload['id'], model_options=models_api.location(self.server),
                )
            else:
                payload['relay'] = dict(relay_status='skipped', reason='wake_disabled')
        return self.reply(status, payload)

    def _handle_groups(self, parts, host):
        """/api/groups/*: O(1) group tree, single group detail, and CSRF-protected writes (spec §5.3)."""
        require('#' not in self.path, 404, 'missing', '找不到頁面')
        m = re.fullmatch(r'/api/groups(?:/([^/?#]+)(?:/(update|attach|detach|reorder))?)?', parts.path)
        require(m, 404, 'missing', '找不到操作' if self.command == 'POST' else '找不到頁面')
        gid, action = (unquote(m[1]) if m[1] else None), m[2]
        aliases = _owner_aliases()
        if self.command == 'POST':
            require(not parts.query and '?' not in self.path, 404, 'missing', '找不到操作')
            require((gid is None and action is None) or (gid is not None and action is not None), 404, 'missing', '找不到操作')
            data = self.json_body(host)
            if gid is None:
                result = groups_api.create_group(self.server.database, data, owner_aliases=aliases)
                self._poke_events()
                return self.reply(200 if result.get('replayed') else 201, result)
            if action == 'update':
                result = groups_api.update_group(self.server.database, gid, data, owner_aliases=aliases)
            elif action == 'attach':
                result = groups_api.attach_task(self.server.database, gid, data, owner_aliases=aliases)
            elif action == 'detach':
                result = groups_api.detach_task(self.server.database, gid, data)
            else:
                result = groups_api.reorder_tasks(self.server.database, gid, data, owner_aliases=aliases)
            self._poke_events()
            return self.reply(200, result)
        require(self.command == 'GET' and action is None, 404, 'missing', '找不到頁面')
        if gid is not None:
            require(not parts.query and '?' not in self.path, 404, 'missing', '找不到頁面')
            with contextlib.closing(store['connection'](self.server.database, True)) as db:
                db.execute('BEGIN')
                result = groups_api.get_group(db, gid, owner_aliases=aliases, model_options=models_api.location(self.server))
            return self.reply(200, result)
        params = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=bool(parts.query))
        with contextlib.closing(store['connection'](self.server.database, True)) as db:
            db.execute('BEGIN')
            result = groups_api.list_tree(db, params, owner_aliases=aliases, model_options=models_api.location(self.server))
        return self.reply(200, result)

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
            self._poke_events()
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
        if parts.path=='/api/trends':
            try:
                q = trends_module.parse_query(params)
                with contextlib.closing(store['connection'](self.server.database, True)) as db:
                    db.execute('BEGIN')
                    payload = trends_module.aggregate(db, days=q['days'], project=q['project'])
                return self.reply(200, payload)
            except trends_module.Invalid as exc:
                return self.reply(400, dict(code='invalid', message=str(exc)))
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
        """Supports /api/events slot probe and safe static subdir assets (/office/*, /static/rpg/*, /static/assets/rpg/*)."""
        try:
            port = self.server.server_port
            require(self.header('Host') in (f'127.0.0.1:{port}',f'localhost:{port}'),403,'host','主機不符')
            parts = urlsplit(self.path)
            if parts.path.startswith('/assets/local-skins/'):
                return self._serve_local_skin_asset(parts)
            if any(parts.path.startswith(prefix) for prefix, _, _ in STATIC_SUBDIRS):
                return self._serve_static_subdir(parts)
            if parts.path.startswith('/api/office/pack-asset/'):
                return self._serve_office_pack_asset(parts)
            require(self.path=='/api/events',404,'missing','找不到頁面')
            hub = live(self.server)[0]
            full = hub.limiter.active>=hub.limiter.limit
            self.reply(503 if full else 200,b'','text/plain',headers=(('Retry-After','5'),) if full else ())
        except Error as exc:
            self.reply(exc.status,b'','text/plain')
        except (UnicodeError, ValueError):
            self.reply(400,b'','text/plain')
        except (BrokenPipeError,ConnectionResetError):
            pass

    def do_GET(self):
        try:
            self.handle_request()
        except Error as exc:
            headers = (('Retry-After', '1'),) if exc.status == 503 and exc.payload.get('code') == 'busy' else ()
            self.reply(exc.status,exc.payload,headers=headers)
        except (UnicodeError, ValueError, RecursionError, socket.timeout):
            self.reply(400,dict(code='invalid',message='請求格式錯誤'))
        except (BrokenPipeError,ConnectionResetError):
            pass
        except sqlite3.OperationalError as exc:
            # The DB journal is delete-mode and reads wait only .25 s: a writer committing or holding
            # PENDING/EXCLUSIVE is transient contention, not a server fault (same code as projects.create_project).
            if not db_busy(exc):
                return self._internal_error()
            safe_path = hook_spi.scrub_log_text(self.path, limit=200)
            print(f'tt ui: 503 busy {self.command} {safe_path!r}: {exc}',file=sys.stderr,flush=True)  # ui.err: one line per lock collision
            self.reply(503,dict(code='busy',message='資料庫忙碌，請重試'),headers=(('Retry-After','1'),))
        except Exception:
            self._internal_error()

    def _internal_error(self):
        tb = traceback.format_exc()
        safe_tb = '\n'.join(hook_spi.scrub_log_text(line, limit=500) for line in tb.splitlines())
        sys.stderr.write(safe_tb + '\n')
        sys.stderr.flush()
        try:
            self.reply(500,dict(code='internal',message='操作失敗，請重新整理'))
        except (BrokenPipeError,ConnectionResetError):
            pass

    internal = _internal_error

    do_POST = do_GET
    do_PUT = do_GET


db_busy = dbconn.busy  # SQLITE_BUSY / SQLITE_LOCKED / SQLITE_IOERR_LOCK: transient lock contention -> 503, never 500


def static_validators(st, now=None):
    """Validator headers for a static file, from its stat alone.

    ETag: strong, from the size and the nanosecond mtime, so any rewrite changes it. Last-Modified: the same
    mtime to the second. Both are needed: this server answers in HTTP/1.0, and a browser revalidates an
    HTTP/1.0 response with If-Modified-Since only (it ignores the ETag), while other clients send If-None-Match.
    A whole second cannot tell two writes inside it apart, so Last-Modified is left out until the second of
    the last write is over; until then the file is fetched in full.
    """
    etag = ('ETag', '"%x-%x"' % (st.st_size, st.st_mtime_ns))
    second = st.st_mtime_ns // 1_000_000_000
    if second >= int(time.time() if now is None else now):
        return (etag,)
    return (etag, ('Last-Modified', formatdate(second, usegmt=True)))


def _file_sig(path):
    """(inode, size, mtime_ns) by stat alone, None when the file is missing. Never open()/close() the database
    file here: closing any descriptor of it would drop the locks SQLite holds on it in this process."""
    try:
        st = os.stat(path)
    except (OSError, ValueError):
        return None
    return (st.st_ino, st.st_size, st.st_mtime_ns)


class TasksCache:
    """The serialized GET /api/tasks body, built once per state of its inputs and shared by every request.

    Building it (reading every task, three routes each, then ~1 MB of JSON) is the slow part, and eight
    requests arriving together used to do it eight times under one GIL. Now one request builds and the others
    wait for its bytes. The key is everything the body is made from:

      - the database: its file signature (a commit rewrites the file, or its -wal), the content revision and
        the liveness revision (live_seen_at comes from heartbeats);
      - the catalog, model settings and pipeline file signatures and the asset version;
      - a TASKS_CACHE_TTL-second time bucket, because a few figures move with the clock alone.

    The ETag hashes the body and model and pipeline signatures, including changes that affect
    detail views alone. Errors are never stored.
    """

    def __init__(self, ttl=TASKS_CACHE_TTL, clock=time.time):
        self.ttl, self.clock = ttl, clock
        self.lock = threading.Lock()   # guards entry and the counters
        self.fill = threading.Lock()   # one builder at a time
        self.entry = None              # (key, etag, body)
        self.hits = self.misses = 0

    def _inputs(self, http):
        """File signatures, taken before the snapshot they are stored with: a write landing in between can only
        make the stored body newer than its key (one extra rebuild), never older."""
        database = str(http.database)
        options = models_api.location(http)
        return (_file_sig(database), _file_sig(database + '-wal'),
                _file_sig(store['catalog']['locate'](http.catalog_path)), _server_asset_ver(http),
                model_config_store.get_model_config_signature(options['config_dir']),
                pipelines_module.pipelines_stat_sig(options['pipelines_path']))

    def invalidate(self):
        with self.lock:
            self.entry = None

    def _lookup(self, key):
        with self.lock:
            if self.entry is not None and self.entry[0] == key:
                self.hits += 1
                return self.entry[1], self.entry[2]
        return None

    def get(self, http):
        """(etag, body) for the current state. Raises what the read raises (a busy database stays a 503)."""
        now = int(self.clock())
        inputs = self._inputs(http)
        with contextlib.closing(store['connection'](http.database, True)) as db:
            db.execute('BEGIN')
            tables = events_module.table_names(db)
            key = (inputs, events_module.data_rev(db, tables), events_module.sense_rev(db, tables), now // self.ttl)
        found = self._lookup(key)
        if found:
            return found
        with self.fill:
            found = self._lookup(key)  # built by the request we waited behind
            if found:
                return found
            inputs = self._inputs(http)
            with contextlib.closing(store['connection'](http.database, True)) as db:
                db.execute('BEGIN')  # one snapshot for the revisions and the list
                tables = events_module.table_names(db)
                key = (inputs, events_module.data_rev(db, tables), events_module.sense_rev(db, tables), now // self.ttl)
                result = store['read'](db, None, 'tasks', catalog_path=http.catalog_path, now=now,
                                       model_options=models_api.location(http))
            if isinstance(result, dict):
                result = dict(result, asset_ver=_server_asset_ver(http))
            body = json.dumps(result, ensure_ascii=False).encode()
            etag = '"' + hashlib.sha256(body + repr(inputs[-2:]).encode()).hexdigest()[:32] + '"'
            with self.lock:
                self.misses += 1
                self.entry = (key, etag, body)
            return etag, body


def tasks_cache(http):
    with _live_lock:
        cache = getattr(http, 'tasks_cache', None)
        if cache is None:
            cache = http.tasks_cache = TasksCache()
        return cache


def _owner_aliases():
    aliases = paths.profile.get('owner_aliases') if isinstance(paths.profile,dict) else None
    ok = isinstance(aliases,list) and aliases and all(isinstance(a,str) for a in aliases)
    return tuple(aliases) if ok else dashboard_module.OWNER_ALIASES


def _server_asset_ver(http):
    ver = getattr(http,'asset_ver',None)
    if ver is None:
        ver = events_module.compute_asset_ver(STATIC)
        http.asset_ver = ver
    return ver


def live(http):
    """(events hub, dashboard) for this server, created on first use so bind()-only callers get them too."""
    with _live_lock:
        ver = _server_asset_ver(http)
        if getattr(http,'events_hub',None) is None:
            http.stop_event = getattr(http,'stop_event',None) or threading.Event()
            hub_db = sense_module.hub_db_path(getattr(http, 'hub_db', None))
            p_path = pipelines_module.default_pipelines_path(
                getattr(http, 'pipelines_path', None),
                state_root=getattr(http, 'state_root', None),
                fixtures=bool(getattr(http, 'fixtures_mode', False)),
            )
            o_path = office_module.default_prefs_path(getattr(http, 'office_prefs_path', None))
            http.events_hub = events_module.Hub(
                http.database, http.stop_event, hub_db=hub_db,
                asset_ver=ver, pipelines_path=p_path, office_prefs_path=o_path,
                config_dir=models_api.location(http)['config_dir'],
            ).start()
        elif getattr(http.events_hub,'asset_ver',None) is None:
            http.events_hub.asset_ver = ver
        if getattr(http,'dashboard',None) is None:
            http.dashboard = dashboard_module.Dashboard(http.database,_owner_aliases())
        return http.events_hub,http.dashboard


def stop_live(http):
    """Wake every open stream so it ends within one tick; safe when no stream was ever opened."""
    http.stop_event = getattr(http,'stop_event',None) or threading.Event()
    http.stop_event.set()
    hub = getattr(http,'events_hub',None)
    if hub is not None:
        hub.stop()


class _Server(ThreadingHTTPServer):
    """Loopback HTTP server with an expanded listen backlog for concurrent browser bursts."""
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True


def bind(port=0, asset_ver=None, allowed_origins=None):
    ver = asset_ver if asset_ver is not None else events_module.compute_asset_ver(STATIC)
    if allowed_origins is None:
        origins = parse_allowed_origins(os.environ.get('TT_ALLOWED_ORIGINS', ''))
    elif isinstance(allowed_origins, str):
        origins = parse_allowed_origins(allowed_origins)
    else:
        origins = frozenset(
            norm for item in allowed_origins
            for norm in (_normalize_origin(item, allow_trailing_slash=True),) if norm
        )
    if port:
        # Fixed port (managed launcher): validate, never fall back to a random or wider address.
        if not 1024 <= port <= 65535 or port in BANNED:
            raise ValueError('port not allowed')
        http = _Server(('127.0.0.1',port),Handler)
        http.asset_ver = ver
        http.allowed_origins = origins
        return http
    while True:
        http = _Server(('127.0.0.1',0),Handler)
        if http.server_port not in BANNED:
            http.asset_ver = ver
            http.allowed_origins = origins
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
    root = Path(args.state_root or paths.state).absolute()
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
            http.fixtures_mode = bool(args.fixtures)
            effective_state_root = root if args.state_root else os.environ.get('TT_STATE_ROOT')
            if args.fixtures:
                http.state_root = root
                http.config_dir = root / 'config'
                http.pipelines_path = os.environ.get('TT_PIPELINES_PATH') or root / 'config' / 'pipelines.json'
                if not os.environ.get('TT_OFFICE_SKINS_DIR', '').strip():
                    http.office_skins_dir = root / 'office-skins'
            else:
                if effective_state_root:
                    http.state_root = Path(effective_state_root).expanduser()
                http.config_dir = model_config_store.resolve_config_dir(state_root=effective_state_root)
                http.pipelines_path = pipelines_module.default_pipelines_path(state_root=effective_state_root)
            http.catalog_path = args.catalog
            http.hook_token_path = getattr(args, 'hook_token_file', None)
            http.hook_enabled = bool(http.hook_token_path)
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
    parser.add_argument('--state-root')
    parser.add_argument('--port',type=int,default=0,help='fixed loopback port for a managed launcher (default: random)')
    parser.add_argument('--catalog',help='model catalog path (fixture mode defaults to fixtures/catalog.sample.json)')
    parser.add_argument('--hook-token-file',help='optional 0600 bearer token file to enable POST /api/v1/hooks/<h>/<e>')
    try:
        run(parser.parse_args())
    except (Error,OSError,ValueError,KeyError,sqlite3.Error):
        sys.exit('啟停失敗，請檢查實例、權限與啟動模式')
