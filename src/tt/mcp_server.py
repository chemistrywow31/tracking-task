"""Zero-dependency JSON-RPC 2.0 stdio MCP server (`track mcp`) wrapping core_ops and handoff."""
import json
import re
import sqlite3
import sys
import time
from urllib.parse import parse_qsl, urlsplit

from . import core_ops, group_bridge, handoff as handoff_mod, migrate
from .ui import store

SERVER_INFO = {'name': 'tracking-task', 'version': '1.0.0'}
PROTOCOL_VERSIONS = ('2025-06-18', '2025-03-26', '2024-11-05')
DEFAULT_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0]

MAX_MESSAGE_BYTES = 256 * 1024
MAX_HEADER_LINES = 16
MAX_HEADER_LINE_BYTES = 4096
MAX_DRAIN_BYTES = 4 * 1024 * 1024
LIST_LIMIT = 20

HEADER_START_RE = re.compile(rb'^(?:content-length|content-type)\s*:', re.I)
DIGITS_RE = re.compile(r'[0-9]{1,9}')

ERR_PARSE = -32700
ERR_INVALID_REQUEST = -32600
ERR_METHOD_NOT_FOUND = -32601
ERR_INVALID_PARAMS = -32602
ERR_INTERNAL = -32603
ERR_RESOURCE_NOT_FOUND = -32002

RESOURCE_NOT_FOUND_CODES = frozenset((
    'missing', 'packet_missing', 'group_missing',
    'requirement_groups_unavailable', 'ai_native_unavailable',
))
INVALID_PARAM_CODES = frozenset(('invalid_input', 'sensitive_input'))
PUBLIC_CLOSE_REASONS = (
    'merged-elsewhere', 'spec-approved', 'superseded', 'duplicate', 'abandoned', 'owner-decided',
)


def _str(enum=None):
    return {'type': 'string', 'enum': list(enum)} if enum else {'type': 'string'}


def _int(low=None, high=None):
    out = {'type': 'integer'}
    if low is not None:
        out['minimum'] = low
    if high is not None:
        out['maximum'] = high
    return out


def _obj(props=None):
    return {'type': 'object', 'properties': props} if props else {'type': 'object'}


def _tool(name, desc, props, required=None):
    schema = {'type': 'object', 'properties': props}
    if required:
        schema['required'] = list(required)
    return {'name': name, 'description': desc, 'inputSchema': schema}


TOOLS = (
    _tool('tt_intake', 'Create 1..N tasks with optional deps, group, scope and route hint.', {
        'tasks': {'type': 'array', 'items': _obj()},
        'task_id': _str(), 'project': _str(), 'title': _str(),
        'segment': _str(core_ops.SEGMENTS), 'state': _str(core_ops.INTAKE_STATES),
        'depends_on': {'type': 'array'}, 'priority': _int(0, 3), 'next_action': _str(),
        'group_id': _str(), 'split_rationale': _str(), 'pr_order': _int(0, 10000),
        'group_role': _str(group_bridge.GROUP_ROLES), 'scope': _obj(), 'route_hint': _obj(),
        'new_project': {'type': 'boolean'}, 'idempotency_key': _str(),
    }),
    _tool('tt_next', 'Read-only prioritized queue of claimable tasks with routes and metrics.', {
        'harness': _str(), 'role': _str(('dev', 'spec', 'review', 'ship')),
        'project': _str(), 'group_id': _str(), 'limit': _int(1, 50),
        'view': _str(('compact', 'standard', 'full')), 'explain': {'type': 'boolean'},
    }),
    _tool('tt_claim', 'Atomically claim and start or resume a task into running state.', {
        'task_id': _str(), 'expect_rev': _int(1),
        'actor': _obj({k: _str() for k in ('harness', 'model', 'effort', 'role', 'session_id', 'substrate', 'handle')}),
        'run_id': _str(), 'lease_sec': _int(60, 86400),
        'resume_blocked': {'type': 'boolean'}, 'idempotency_key': _str(),
    }, ('task_id', 'expect_rev')),
    _tool('tt_checkpoint', 'Record progress, verified evidence, lease extension or scope patch.', {
        'task_id': _str(), 'expect_rev': _int(1), 'run_id': _str(), 'summary': _str(),
        'evidence': _obj(), 'scope_patch': _obj(), 'extend_lease_sec': _int(60, 86400),
        'idempotency_key': _str(),
    }, ('task_id', 'expect_rev', 'run_id', 'summary')),
    _tool('tt_handoff', 'Create, show, list or render a tt.handoff.v1 portable handoff packet.', {
        'action': _str(('create', 'show', 'list', 'render')),
        'packet_id': _str(), 'format': _str(handoff_mod.FORMATS),
        'task_id': _str(), 'expect_rev': _int(1), 'run_id': _str(),
        'target_role': _str(), 'preferred_harness': _str(),
        'exclude_harnesses': {'type': 'array', 'items': _str()},
        'transition': _str(handoff_mod.TRANSITIONS),
        'next_instruction': {'anyOf': [_str(), _obj()]},
        'open_items': _obj(), 'evidence': _obj(), 'summary': _str(),
        'dispatch': _str(handoff_mod.DISPATCH_MODES),
        'group_id': _str(), 'limit': _int(1, 100), 'idempotency_key': _str(),
    }),
    _tool('tt_complete', 'Complete a phase or close a task with offline-verified evidence.', {
        'task_id': _str(), 'expect_rev': _int(1), 'run_id': _str(),
        'outcome': _str(core_ops.OUTCOMES), 'evidence': _obj(),
        'close_reason': _str(PUBLIC_CLOSE_REASONS),
        'cascade_children': _str(('blocked', 'ready')), 'idempotency_key': _str(),
    }, ('task_id', 'expect_rev', 'outcome')),
    _tool('tt_block', 'Mark a task blocked, waiting on unmet deps, or open a decision card.', {
        'task_id': _str(), 'expect_rev': _int(1),
        'kind': _str(('blocked', 'waiting', 'decision')),
        'reason_code': _str(), 'summary': _str(), 'wait_for': _str(),
        'decision': _obj(), 'idempotency_key': _str(),
    }, ('task_id', 'expect_rev', 'kind', 'reason_code', 'summary')),
)

TOOL_TO_OP = {t['name']: t['name'][3:] for t in TOOLS}

RESOURCE_TEMPLATES = (
    {'uriTemplate': 'tt://task/{id}', 'name': 'Task snapshot', 'mimeType': 'application/json',
     'description': 'Read-only task snapshot (optional ?view=compact|standard|full).'},
    {'uriTemplate': 'tt://handoff/{id}', 'name': 'Handoff packet', 'mimeType': 'application/json',
     'description': 'Read-only verified tt.handoff.v1 packet by packet_id or task_id (latest).'},
    {'uriTemplate': 'tt://group/{id}', 'name': 'Requirement group', 'mimeType': 'application/json',
     'description': 'Read-only requirement group spec and task progress.'},
)


def _json_dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def _parse_json_strict(raw):
    def no_dups(pairs):
        keys = [k for k, _ in pairs]
        if len(keys) != len(set(keys)):
            raise ValueError('duplicate JSON keys')
        return dict(pairs)

    def bad_const(_val):
        raise ValueError('disallowed JSON constant')

    return json.loads(raw.decode('utf-8'), object_pairs_hook=no_dups, parse_constant=bad_const)


def _scrub_text(text, scrub_fn):
    if not isinstance(text, str):
        return text
    out = scrub_fn(text, None) if scrub_fn else text
    return '[redacted]' if store.scan(out) else out


def _scrub_obj(obj, scrub_fn):
    if isinstance(obj, str):
        return _scrub_text(obj, scrub_fn)
    if isinstance(obj, dict):
        return {k: _scrub_obj(v, scrub_fn) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_scrub_obj(v, scrub_fn) for v in obj]
    return obj


def _rpc_result(req_id, result):
    return {'jsonrpc': '2.0', 'id': req_id, 'result': result}


def _rpc_error(req_id, code, message, data=None, *, scrub_fn=None):
    err = {'code': int(code), 'message': _scrub_text(str(message), scrub_fn)}
    if data is not None:
        err['data'] = _scrub_obj(data, scrub_fn)
    return {'jsonrpc': '2.0', 'id': req_id, 'error': err}


def _read_exact(stream, size):
    chunks, remaining = [], size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b''.join(chunks)


def _drain_line(stream):
    drained = 0
    while drained < MAX_DRAIN_BYTES:
        chunk = stream.readline(min(65536, MAX_DRAIN_BYTES - drained))
        if not chunk or chunk.endswith(b'\n'):
            return True
        drained += len(chunk)
    return False


def read_frame(stream):
    """Read one JSON-RPC message (NDJSON or Content-Length framed). Returns (framing, body, err_kind, fatal) or None."""
    while True:
        line = stream.readline(MAX_MESSAGE_BYTES + 1)
        if not line:
            return None
        if len(line) > MAX_MESSAGE_BYTES and not line.endswith(b'\n'):
            return 'ndjson', None, 'message_too_large', (not _drain_line(stream))
        stripped = line.strip()
        if not stripped:
            continue
        if HEADER_START_RE.match(stripped):
            content_length, hdr_line = None, line
            for _ in range(MAX_HEADER_LINES):
                if len(hdr_line) > MAX_HEADER_LINE_BYTES:
                    return 'content-length', None, 'invalid_header', True
                try:
                    name, sep, value = hdr_line.decode('ascii').partition(':')
                except UnicodeDecodeError:
                    return 'content-length', None, 'invalid_header', True
                if not sep:
                    return 'content-length', None, 'invalid_header', True
                if name.strip().lower() == 'content-length':
                    val_s = value.strip()
                    if content_length is not None or not DIGITS_RE.fullmatch(val_s):
                        return 'content-length', None, 'invalid_header', True
                    content_length = int(val_s)
                hdr_line = stream.readline(MAX_HEADER_LINE_BYTES + 1)
                if not hdr_line:
                    return None
                if hdr_line in (b'\r\n', b'\n'):
                    break
            else:
                return 'content-length', None, 'invalid_header', True
            if content_length is None or content_length <= 0:
                return 'content-length', None, 'invalid_header', True
            if content_length > MAX_MESSAGE_BYTES:
                return 'content-length', None, 'message_too_large', True
            body = _read_exact(stream, content_length)
            return None if body is None else ('content-length', body, None, False)
        if len(line) > MAX_MESSAGE_BYTES:
            return 'ndjson', None, 'message_too_large', False
        return 'ndjson', stripped, None, False


def write_frame(stream, payload, framing='ndjson'):
    """Write one JSON-RPC message in the matching transport framing."""
    raw = _json_dumps(payload).encode('utf-8')
    if framing == 'content-length':
        stream.write(('Content-Length: %d\r\n\r\n' % len(raw)).encode('ascii') + raw)
    else:
        stream.write(raw + b'\n')
    stream.flush()


class MCPServer:
    """Thin JSON-RPC 2.0 MCP adapter backed exclusively by core_ops, handoff and group_bridge."""

    def __init__(self, *, db_path, connect_fn, catalog_path=None, watch_path=None,
                 harnesses_path=None, scrub_fn=None, log_exc_fn=None, now_fn=None):
        self.db_path, self.connect_fn = db_path, connect_fn
        self.catalog_path, self.watch_path, self.harnesses_path = catalog_path, watch_path, harnesses_path
        self.scrub_fn, self.log_exc_fn = scrub_fn, log_exc_fn
        self.now_fn = now_fn or (lambda: int(time.time()))
        self._db, self.initialized = None, False

    def _get_db(self):
        if self._db is None:
            self._db = self.connect_fn(self.db_path)
        return self._db

    def close(self):
        if self._db is not None:
            try:
                self._db.close()
            finally:
                self._db = None

    def _error_envelope(self, op, exc):
        if self._db is not None and self._db.in_transaction:
            try:
                self._db.rollback()
            except sqlite3.Error:
                pass
        if isinstance(exc, core_ops.OpError):
            return _scrub_obj(exc.envelope(self.scrub_fn), self.scrub_fn)
        if isinstance(exc, (OSError, sqlite3.Error)):
            code = 'io_error' if isinstance(exc, OSError) else 'db_error'
            err = core_ops.OpError(op, code, type(exc).__name__ + ' (check input and database availability)', exit_code=3)
            return _scrub_obj(err.envelope(self.scrub_fn), self.scrub_fn)
        if isinstance(exc, ValueError) and str(exc) == '請先執行 track migrate':
            err = core_ops.OpError(op, 'migrate_required', 'Database migration required (track migrate).', exit_code=3)
            return _scrub_obj(err.envelope(self.scrub_fn), self.scrub_fn)
        if self.log_exc_fn:
            self.log_exc_fn(exc)
        err = core_ops.OpError(op, 'internal_error', type(exc).__name__ + ' (internal server error)', exit_code=1)
        return _scrub_obj(err.envelope(self.scrub_fn), self.scrub_fn)

    def _handle_initialize(self, params):
        req_ver = params.get('protocolVersion')
        proto = req_ver if (isinstance(req_ver, str) and req_ver in PROTOCOL_VERSIONS) else DEFAULT_PROTOCOL_VERSION
        self.initialized = True
        return {
            'protocolVersion': proto,
            'capabilities': {'tools': {'listChanged': False}, 'resources': {'subscribe': False, 'listChanged': False}},
            'serverInfo': dict(SERVER_INFO),
        }

    def _handle_tool_call(self, params):
        name = params.get('name')
        if not isinstance(name, str) or name not in TOOL_TO_OP:
            return None, (ERR_INVALID_PARAMS, 'Unknown tool.', {'supported': sorted(TOOL_TO_OP)})
        arguments = {} if params.get('arguments') is None else params.get('arguments')
        if not isinstance(arguments, dict):
            return None, (ERR_INVALID_PARAMS, 'Tool arguments must be an object.', None)
        op = TOOL_TO_OP[name]
        try:
            env = core_ops.dispatch_op(self._get_db(), op, arguments, now=int(self.now_fn()),
                                       catalog_path=self.catalog_path)
            return {'content': [{'type': 'text', 'text': _json_dumps(env)}], 'isError': False}, None
        except Exception as exc:
            env = self._error_envelope(op, exc)
            return {'content': [{'type': 'text', 'text': _json_dumps(env)}], 'isError': True}, None

    def _handle_resources_list(self):
        db, items = self._get_db(), []
        with core_ops._read_tx(db):
            for r in db.execute(
                "SELECT id,project,state,segment FROM task ORDER BY CASE WHEN state='closed' THEN 1 ELSE 0 END,"
                ' priority,sort_key,id LIMIT ?', (LIST_LIMIT,),
            ):
                items.append({'uri': 'tt://task/' + r['id'], 'name': 'task:' + r['id'], 'mimeType': 'application/json',
                              'description': '[%s] %s/%s' % (r['project'], r['state'], r['segment'] or 'dev')})
            if migrate.ai_native_supported(db):
                for p in handoff_mod.list_packets(db, limit=LIST_LIMIT):
                    items.append({'uri': 'tt://handoff/' + p['packet_id'], 'name': 'handoff:' + p['packet_id'],
                                  'mimeType': 'application/json',
                                  'description': 'task=%s to=%s' % (p['task_id'], p['to_role'])})
            if group_bridge.available(db):
                for g in db.execute('SELECT id,project,status FROM req_group ORDER BY priority,sort_key,id LIMIT ?',
                                    (LIST_LIMIT,)):
                    items.append({'uri': 'tt://group/' + g['id'], 'name': 'group:' + g['id'],
                                  'mimeType': 'application/json', 'description': '[%s] %s' % (g['project'], g['status'])})
        return {'resources': items}

    def _read_task_resource(self, db, ident, query_pairs, now):
        task_id, view = core_ops._check_id('resource', ident, 'task_id'), 'standard'
        for k, v in query_pairs:
            if k != 'view' or v not in ('compact', 'standard', 'full'):
                raise core_ops.OpError('resource', 'invalid_input', 'Only ?view=compact|standard|full is supported.')
            view = v
        with core_ops._read_tx(db):
            return core_ops.task_snapshot(db, core_ops._task(db, 'resource', task_id), now, view=view)

    def _read_handoff_resource(self, db, ident, query_pairs, now):
        if query_pairs:
            raise core_ops.OpError('resource', 'invalid_input', 'Query parameters are not supported for handoff resources.')
        ref = core_ops._check_id('resource', ident, 'handoff_id')
        try:
            return core_ops.dispatch_op(db, 'handoff', {'action': 'show', 'packet_id': ref},
                                        now=now, catalog_path=self.catalog_path)['result']['packet']
        except core_ops.OpError as exc:
            if exc.code != 'packet_missing':
                raise
        packets = core_ops.dispatch_op(db, 'handoff', {'action': 'list', 'task_id': ref, 'limit': 1},
                                       now=now, catalog_path=self.catalog_path)['result']['packets']
        if not packets:
            raise core_ops.OpError('resource', 'packet_missing', 'No handoff packet found for ' + ref + '.',
                                   detail={'id': ref})
        return core_ops.dispatch_op(db, 'handoff', {'action': 'show', 'packet_id': packets[0]['packet_id']},
                                    now=now, catalog_path=self.catalog_path)['result']['packet']

    def _read_group_resource(self, db, ident, query_pairs, now):
        if query_pairs:
            raise core_ops.OpError('resource', 'invalid_input', 'Query parameters are not supported for group resources.')
        gid = core_ops._check_id('resource', ident, 'group_id', group_bridge.GROUP_ID)
        if not group_bridge.available(db):
            raise core_ops.OpError('resource', 'requirement_groups_unavailable',
                                   'Requirement groups tables are not installed.', exit_code=4)
        with core_ops._read_tx(db):
            grow = db.execute(
                'SELECT id,project,title,refined_spec,original_quote,split_criteria,'
                'status,priority,rev,created_at,updated_at FROM req_group WHERE id=?', (gid,),
            ).fetchone()
            if grow is None:
                raise core_ops.OpError('resource', 'group_missing', 'Unknown requirement group: ' + gid,
                                       detail={'group_id': gid})
            raw_spec, raw_quote = grow['refined_spec'] or '', grow['original_quote'] or ''
            raw_title, raw_split = grow['title'] or '', grow['split_criteria'] or ''
            if any(store.scan(s) for s in (raw_spec, raw_quote, raw_title, raw_split)):
                raise core_ops.OpError('resource', 'sensitive_input', 'Requirement group contains sensitive data.')
            tids = group_bridge.group_task_ids(db, gid)
            tasks = [core_ops.task_snapshot(db, core_ops._task(db, 'resource', tid), now, view='compact') for tid in tids]
            progress = (group_bridge.group_progress(db, tids[0], handoff_mod.read_metrics, now) if tids else {
                'group_id': gid, 'closed': 0, 'open': 0, 'blocked': 0, 'total_active_sec': 0, 'total_rework_count': 0,
            })
            return {
                'group_id': gid, 'project': grow['project'], 'title': raw_title, 'status': grow['status'],
                'priority': grow['priority'], 'rev': grow['rev'],
                'refined_spec': group_bridge._clip(raw_spec, group_bridge.REFINED_SPEC_LIMIT),
                'original_quote': {
                    'ref': 'group:%s#quote' % gid,
                    'excerpt': group_bridge._clip(raw_quote, group_bridge.QUOTE_EXCERPT_LIMIT),
                    'sha256': group_bridge.spec_sha256(raw_quote),
                },
                'split_criteria': raw_split, 'group_spec_sha256': group_bridge.spec_sha256(raw_spec),
                'progress': progress, 'tasks': tasks,
            }

    def _handle_resource_read(self, params):
        uri = params.get('uri')
        if not isinstance(uri, str) or not uri or len(uri) > 512:
            return None, (ERR_INVALID_PARAMS, 'uri must be a non-empty string.', None)
        if store.scan(uri):
            env = core_ops.OpError('resource', 'sensitive_input', 'uri contains sensitive data.').envelope(self.scrub_fn)
            return None, (ERR_INVALID_PARAMS, env['error']['message'], env)
        parsed = urlsplit(uri)
        kind, path = parsed.netloc, parsed.path
        if (parsed.scheme != 'tt' or kind not in ('task', 'handoff', 'group')
                or not path.startswith('/') or '/' in path[1:] or not path[1:] or parsed.fragment):
            env = core_ops.OpError('resource', 'invalid_input', 'Unsupported resource URI.').envelope(self.scrub_fn)
            return None, (ERR_INVALID_PARAMS, env['error']['message'], env)
        ident = path[1:]
        query_pairs = parse_qsl(parsed.query, keep_blank_values=True) if parsed.query else []
        try:
            db, now = self._get_db(), int(self.now_fn())
            handlers = {'task': self._read_task_resource, 'handoff': self._read_handoff_resource,
                        'group': self._read_group_resource}
            body = handlers[kind](db, ident, query_pairs, now)
            return {'contents': [{'uri': uri, 'mimeType': 'application/json', 'text': _json_dumps(body)}]}, None
        except Exception as exc:
            env = self._error_envelope('resource', exc)
            code = env['error']['code']
            rpc_code = (ERR_RESOURCE_NOT_FOUND if code in RESOURCE_NOT_FOUND_CODES
                        else ERR_INVALID_PARAMS if code in INVALID_PARAM_CODES else ERR_INTERNAL)
            return None, (rpc_code, env['error']['message'], env)

    def dispatch(self, msg):
        """Handle one parsed JSON-RPC 2.0 object. Returns a response dict, or None for notifications."""
        if not isinstance(msg, dict):
            return _rpc_error(None, ERR_INVALID_REQUEST, 'JSON-RPC request must be an object.', scrub_fn=self.scrub_fn)
        has_id, req_id = 'id' in msg, msg.get('id')
        if has_id and not (req_id is None or type(req_id) in (str, int)):
            return _rpc_error(None, ERR_INVALID_REQUEST, 'Invalid JSON-RPC id.', scrub_fn=self.scrub_fn)
        if msg.get('jsonrpc') != '2.0':
            return _rpc_error(req_id if has_id else None, ERR_INVALID_REQUEST,
                              'jsonrpc must be "2.0".', scrub_fn=self.scrub_fn)
        method = msg.get('method')
        if not isinstance(method, str) or not method:
            return _rpc_error(req_id if has_id else None, ERR_INVALID_REQUEST,
                              'method must be a non-empty string.', scrub_fn=self.scrub_fn)
        params = {} if msg.get('params') is None else msg.get('params')
        if not isinstance(params, dict):
            return None if not has_id else _rpc_error(req_id, ERR_INVALID_PARAMS,
                                                      'params must be an object.', scrub_fn=self.scrub_fn)
        if not has_id:
            if method == 'notifications/initialized':
                self.initialized = True
            return None
        if method == 'initialize':
            return _rpc_result(req_id, self._handle_initialize(params))
        if method == 'ping':
            return _rpc_result(req_id, {})
        if method == 'tools/list':
            return _rpc_result(req_id, {'tools': list(TOOLS)})
        if method == 'tools/call':
            res, err = self._handle_tool_call(params)
            return (_rpc_error(req_id, err[0], err[1], err[2], scrub_fn=self.scrub_fn)
                    if err is not None else _rpc_result(req_id, res))
        if method == 'resources/templates/list':
            return _rpc_result(req_id, {'resourceTemplates': list(RESOURCE_TEMPLATES)})
        if method == 'resources/list':
            try:
                return _rpc_result(req_id, self._handle_resources_list())
            except Exception as exc:
                env = self._error_envelope('resource', exc)
                return _rpc_error(req_id, ERR_INTERNAL, env['error']['message'], env, scrub_fn=self.scrub_fn)
        if method == 'resources/read':
            res, err = self._handle_resource_read(params)
            return (_rpc_error(req_id, err[0], err[1], err[2], scrub_fn=self.scrub_fn)
                    if err is not None else _rpc_result(req_id, res))
        return _rpc_error(req_id, ERR_METHOD_NOT_FOUND, 'Method not found.', scrub_fn=self.scrub_fn)

    def serve(self, in_stream=None, out_stream=None, err_stream=None):
        """Run the stdio JSON-RPC loop; redirect sys.stdout to stderr so stdout never carries non-protocol output."""
        reader = in_stream if in_stream is not None else sys.stdin.buffer
        writer = out_stream if out_stream is not None else sys.stdout.buffer
        diag = err_stream if err_stream is not None else sys.stderr
        orig_stdout = sys.stdout
        sys.stdout = diag
        try:
            while True:
                frame = read_frame(reader)
                if frame is None:
                    break
                framing, raw, err_kind, fatal = frame
                if err_kind is not None:
                    msg = 'Message exceeds maximum size limit.' if err_kind == 'message_too_large' else 'Invalid framing header.'
                    write_frame(writer, _rpc_error(None, ERR_INVALID_REQUEST, msg, scrub_fn=self.scrub_fn), framing)
                    if fatal:
                        break
                    continue
                try:
                    parsed = _parse_json_strict(raw)
                except ValueError:
                    write_frame(writer, _rpc_error(None, ERR_PARSE, 'Parse error: invalid UTF-8 JSON.',
                                                   scrub_fn=self.scrub_fn), framing)
                    continue
                resp = self.dispatch(parsed)
                if resp is not None:
                    write_frame(writer, resp, framing)
        except BrokenPipeError:
            pass
        finally:
            sys.stdout = orig_stdout
            self.close()


def run_command(args, *, connect_fn, scrub_fn, log_exc_fn):
    """CLI entry invoked by `track mcp`."""
    MCPServer(
        db_path=args.db, connect_fn=connect_fn, catalog_path=args.catalog, watch_path=args.watch,
        harnesses_path=getattr(args, 'harnesses', None), scrub_fn=scrub_fn, log_exc_fn=log_exc_fn,
    ).serve()
