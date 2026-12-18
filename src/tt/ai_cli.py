"""AI-Native CLI commands and JSON/NDJSON RPC entrypoint backed by core_ops."""
import argparse
import errno
import json
import os
import sqlite3
import stat
import sys
import time

from . import core_ops, handoff as handoff_mod
from .harnesses import dispatcher as harness_dispatcher

AI_COMMANDS = ('intake', 'next', 'checkpoint', 'handoff', 'complete', 'block', 'route', 'rpc')
AI_CLAIM_FLAGS = ('expect_rev', 'harness', 'model', 'effort', 'role', 'session_id',
                  'substrate', 'handle', 'run_id', 'lease_sec', 'resume_blocked', 'idempotency_key')
MAX_INPUT_BYTES = 256 * 1024

_FLAG_SPECS = {
    'claim': (('--task', {}), ('--input', {}), ('--expect-rev', {'type': int}), ('--harness', {}), ('--model', {}),
              ('--effort', {}), ('--role', {}), ('--session-id', {}), ('--substrate', {}), ('--handle', {}),
              ('--run-id', {}), ('--lease-sec', {'type': int}), ('--resume-blocked', {'action': 'store_true'}),
              ('--idempotency-key', {})),
    'intake': (('--input', {}), ('--task', {}), ('--project', {}), ('--title', {}),
               ('--segment', {'choices': core_ops.SEGMENTS}), ('--state', {'choices': core_ops.INTAKE_STATES}),
               ('--next-action', {}), ('--depends-on', {'action': 'append', 'default': []}),
               ('--priority', {'type': int}), ('--new-project', {'action': 'store_true'}),
               (('--group', '--group-id'), {'dest': 'group_id'}), ('--split-rationale', {}),
               ('--pr-order', {'type': int}), ('--group-role', {}), ('--idempotency-key', {})),
    'next': (('--input', {}), ('--harness', {}), ('--role', {'choices': ('dev', 'spec', 'review', 'ship')}),
             ('--project', {}), (('--group', '--group-id'), {'dest': 'group_id'}), ('--limit', {'type': int}),
             ('--view', {'choices': ('compact', 'standard', 'full')}), ('--explain', {'action': 'store_true'})),
    'checkpoint': (('--input', {}), ('--task', {}), ('--expect-rev', {'type': int}), ('--run-id', {}),
                   ('--summary', {}), ('--git-head', {}), ('--extend-lease-sec', {'type': int}),
                   ('--idempotency-key', {})),
    'handoff': (('handoff_pos', {'nargs': '*', 'default': []}), ('--input', {}), ('--packet', {}),
                ('--format', {'choices': handoff_mod.FORMATS}), ('--task', {}), ('--expect-rev', {'type': int}),
                ('--run-id', {}), ('--target-role', {}), ('--preferred-harness', {}),
                ('--exclude-harness', {'action': 'append', 'default': []}),
                ('--transition', {'choices': handoff_mod.TRANSITIONS}), ('--next-instruction', {}),
                ('--summary', {}), ('--constraint', {'action': 'append', 'default': []}),
                ('--blocker', {'action': 'append', 'default': []}),
                ('--decision-needed', {'action': 'append', 'default': []}),
                ('--known-risk', {'action': 'append', 'default': []}),
                ('--not-run', {'action': 'append', 'default': []}),
                ('--high-finding', {'action': 'append', 'default': []}),
                ('--advisory-finding', {'action': 'append', 'default': []}),
                ('--artifact-path', {'action': 'append', 'default': []}),
                ('--dispatch', {'choices': handoff_mod.DISPATCH_MODES}),
                (('--group', '--group-id'), {'dest': 'group_id'}), ('--limit', {'type': int}),
                ('--idempotency-key', {})),
    'complete': (('--input', {}), ('--task', {}), ('--expect-rev', {'type': int}), ('--run-id', {}),
                 ('--outcome', {'choices': core_ops.OUTCOMES}), ('--commit-sha', {}), ('--merge-sha', {}),
                 ('--branch', {}), ('--shared-receipt', {'action': 'store_true'}), ('--artifact-path', {}),
                 ('--reason', {}), ('--close-reason', {}),
                 ('--cascade-children', {'choices': ('blocked', 'ready')}), ('--idempotency-key', {})),
    'block': (('--input', {}), ('--task', {}), ('--expect-rev', {'type': int}),
              ('--kind', {'choices': ('blocked', 'waiting', 'decision')}), ('--reason-code', {}),
              ('--summary', {}), ('--wait-for', {}), ('--question', {}), ('--option', {'action': 'append', 'default': []}),
              ('--advice', {}), ('--fallback', {}), ('--due-sec', {'type': int}), ('--card-id', {}),
              ('--idempotency-key', {})),
    'route': (('route_pos', {'nargs': '*', 'default': []}), ('--input', {}), ('--task', {}), ('--packet', {}),
              ('--expect-rev', {'type': int}), ('--run-id', {}), (('--role', '--target-role'), {'dest': 'role'}),
              ('--preferred-harness', {}), ('--exclude-harness', {'action': 'append', 'default': []}),
              (('--mode', '--dispatch-mode'), {'dest': 'dispatch_mode', 'choices': ('manual', 'propose', 'auto')}),
              ('--harnesses', {'default': argparse.SUPPRESS}), ('--cwd', {}), ('--resume-session', {}),
              ('--next-instruction', {}), ('--summary', {}), ('--timeout-sec', {'type': float}),
              ('--confirm', {'action': 'store_true'}), ('--idempotency-key', {})),
    'rpc': (('--input', {'default': '-'}), ('--harnesses', {'default': argparse.SUPPRESS})),
}


def register_parsers(sub):
    """Attach AI-Native subcommands and single-task claim flags without altering legacy flags."""
    for name, flags in _FLAG_SPECS.items():
        p = sub.choices[name] if name == 'claim' else sub.add_parser(name)
        for flag, kw in flags:
            opts = dict(kw)
            if name == 'complete' and flag == '--close-reason':
                opts['choices'] = core_ops.all_close_reasons()
            if isinstance(flag, tuple):
                p.add_argument(*flag, **opts)
            else:
                p.add_argument(flag, **opts)


def is_ai_claim(args):
    return args.command == 'claim' and (getattr(args, 'task', None) is not None or getattr(args, 'input', None) is not None)


def check_claim_args(parser, args):
    if is_ai_claim(args):
        if args.route or args.extended:
            parser.error('--route and --extended cannot be combined with --task or --input')
    elif any(getattr(args, f, None) not in (None, False) for f in AI_CLAIM_FLAGS):
        parser.error('--task or --input is required for single-task claim')


def _parse_json_strict(text, op):
    def no_dups(pairs):
        keys = [k for k, _ in pairs]
        if len(keys) != len(set(keys)):
            raise core_ops.OpError(op, 'invalid_json', 'JSON object contains duplicate keys.')
        return dict(pairs)
    try:
        data = json.loads(text, object_pairs_hook=no_dups)
    except ValueError:
        raise core_ops.OpError(op, 'invalid_json', 'Input is not valid UTF-8 JSON.')
    if not isinstance(data, dict):
        raise core_ops.OpError(op, 'invalid_json', 'Top-level JSON payload must be an object.')
    return data


def _read_input_text(path, op, limit=MAX_INPUT_BYTES):
    if path == '-':
        raw = sys.stdin.buffer.read(limit + 1)
    else:
        try:
            fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
            with os.fdopen(fd, 'rb') as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise core_ops.OpError(op, 'invalid_input', 'Input file must be a regular file.')
                raw = stream.read(limit + 1)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise core_ops.OpError(op, 'invalid_input', 'Symlink input file is not allowed.')
            raise core_ops.OpError(op, 'io_error', 'Unable to read input file.', exit_code=3)
    if len(raw) > limit:
        raise core_ops.OpError(op, 'input_too_large', f'Input exceeds {limit} bytes.')
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        raise core_ops.OpError(op, 'invalid_json', 'Input is not valid UTF-8.')


def _copy_fields(args, data, mapping):
    for dst, attr in mapping:
        val = getattr(args, attr, None)
        if val is not None:
            data[dst] = val


def _load_payload(args, op):
    data = _parse_json_strict(_read_input_text(args.input, op), op) if getattr(args, 'input', None) else {}
    if op == 'intake':
        _copy_fields(args, data, (('task_id', 'task'), ('project', 'project'), ('title', 'title'), ('segment', 'segment'),
                                  ('state', 'state'), ('next_action', 'next_action'), ('priority', 'priority'),
                                  ('group_id', 'group_id'), ('split_rationale', 'split_rationale'),
                                  ('pr_order', 'pr_order'), ('group_role', 'group_role'),
                                  ('idempotency_key', 'idempotency_key')))
        if args.depends_on:
            data['depends_on'] = list(args.depends_on)
        if args.new_project:
            data['new_project'] = True
    elif op == 'next':
        _copy_fields(args, data, [(k, k) for k in ('harness', 'role', 'project', 'group_id', 'limit', 'view')])
        if args.explain:
            data['explain'] = True
    elif op == 'claim':
        _copy_fields(args, data, (('task_id', 'task'), ('expect_rev', 'expect_rev'), ('run_id', 'run_id'),
                                  ('lease_sec', 'lease_sec'), ('idempotency_key', 'idempotency_key')))
        if args.resume_blocked:
            data['resume_blocked'] = True
        raw_actor = data.get('actor')
        if raw_actor is None or isinstance(raw_actor, dict):
            actor = dict(raw_actor or {})
            _copy_fields(args, actor, [(k, k) for k in ('harness', 'model', 'effort', 'role', 'session_id', 'substrate', 'handle')])
            if actor:
                data['actor'] = actor
    elif op == 'checkpoint':
        _copy_fields(args, data, (('task_id', 'task'), ('expect_rev', 'expect_rev'), ('run_id', 'run_id'),
                                  ('summary', 'summary'), ('extend_lease_sec', 'extend_lease_sec'), ('idempotency_key', 'idempotency_key')))
        if args.git_head is not None and (data.get('evidence') is None or isinstance(data.get('evidence'), dict)):
            ev = dict(data.get('evidence') or {})
            ev['git_head'] = args.git_head
            data['evidence'] = ev
    elif op == 'handoff':
        pos = list(getattr(args, 'handoff_pos', []) or [])
        if pos:
            act = pos[0]
            if act not in ('create', 'show', 'list', 'render') or len(pos) > 2:
                raise core_ops.OpError('handoff', 'invalid_input',
                                       'Usage: track handoff [create|show <packet_id>|list|render <packet_id>]', exit_code=2)
            data['action'] = act
            if len(pos) == 2:
                if act in ('show', 'render'):
                    data['packet_id'] = pos[1]
                else:
                    raise core_ops.OpError('handoff', 'invalid_input', f'Unexpected positional argument for handoff {act}.', exit_code=2)
        _copy_fields(args, data, (('packet_id', 'packet'), ('format', 'format'), ('task_id', 'task'),
                                  ('expect_rev', 'expect_rev'), ('run_id', 'run_id'), ('target_role', 'target_role'),
                                  ('preferred_harness', 'preferred_harness'), ('transition', 'transition'),
                                  ('summary', 'summary'), ('dispatch', 'dispatch'), ('group_id', 'group_id'),
                                  ('limit', 'limit'), ('idempotency_key', 'idempotency_key')))
        if args.exclude_harness:
            data['exclude_harnesses'] = list(args.exclude_harness)
        if args.next_instruction is not None or args.constraint:
            raw_ni = data.get('next_instruction')
            if raw_ni is None or isinstance(raw_ni, (str, dict)):
                ni = dict(objective=raw_ni) if isinstance(raw_ni, str) else dict(raw_ni or {})
                if args.next_instruction is not None:
                    ni['objective'] = args.next_instruction
                if args.constraint:
                    ni['constraints'] = list(args.constraint)
                data['next_instruction'] = ni
        if (args.blocker or args.decision_needed or args.known_risk) and (data.get('open_items') is None or isinstance(data.get('open_items'), dict)):
            oi = dict(data.get('open_items') or {})
            if args.blocker:
                oi['blockers'] = list(args.blocker)
            if args.decision_needed:
                oi['decisions_needed'] = list(args.decision_needed)
            if args.known_risk:
                oi['known_risks'] = list(args.known_risk)
            data['open_items'] = oi
        if (args.not_run or args.high_finding or args.advisory_finding or args.artifact_path) and (data.get('evidence') is None or isinstance(data.get('evidence'), dict)):
            ev = dict(data.get('evidence') or {})
            if args.not_run:
                parsed_nr = []
                for spec in args.not_run:
                    chk, sep, reason = spec.partition(':')
                    if not sep or not chk.strip() or not reason.strip():
                        raise core_ops.OpError('handoff', 'invalid_input', '--not-run must be <check>:<reason>.')
                    parsed_nr.append(dict(check=chk.strip(), reason=reason.strip()))
                ev['not_run'] = parsed_nr
            if args.high_finding or args.advisory_finding:
                raw_f = ev.get('findings')
                if raw_f is None or isinstance(raw_f, dict):
                    fobj = dict(raw_f or {})
                    if args.high_finding:
                        fobj['high'] = list(args.high_finding)
                    if args.advisory_finding:
                        fobj['advisory'] = list(args.advisory_finding)
                    ev['findings'] = fobj
            if args.artifact_path:
                ev['artifacts'] = list(args.artifact_path)
            data['evidence'] = ev
    elif op == 'complete':
        _copy_fields(args, data, (('task_id', 'task'), ('expect_rev', 'expect_rev'), ('run_id', 'run_id'),
                                  ('outcome', 'outcome'), ('close_reason', 'close_reason'),
                                  ('cascade_children', 'cascade_children'), ('idempotency_key', 'idempotency_key')))
        if data.get('evidence') is None or isinstance(data.get('evidence'), dict):
            ev = dict(data.get('evidence') or {})
            _copy_fields(args, ev, [(k, k) for k in ('commit_sha', 'merge_sha', 'branch', 'artifact_path', 'reason')])
            if args.shared_receipt:
                ev['shared_receipt'] = True
            if ev:
                data['evidence'] = ev
    elif op == 'block':
        _copy_fields(args, data, (('task_id', 'task'), ('expect_rev', 'expect_rev'), ('kind', 'kind'),
                                  ('reason_code', 'reason_code'), ('summary', 'summary'), ('wait_for', 'wait_for'),
                                  ('idempotency_key', 'idempotency_key')))
        if data.get('decision') is None or isinstance(data.get('decision'), dict):
            dec = dict(data.get('decision') or {})
            _copy_fields(args, dec, [(k, k) for k in ('question', 'advice', 'fallback', 'due_sec', 'card_id')])
            if args.option:
                dec['options'] = list(args.option)
            if dec:
                data['decision'] = dec
    elif op == 'route':
        pos = list(getattr(args, 'route_pos', []) or [])
        if pos:
            act = pos[0]
            if act not in harness_dispatcher.ACTIONS or len(pos) > 2:
                raise core_ops.OpError('route', 'invalid_input',
                                       'Usage: track route [plan|propose|dispatch|execute|run [packet_id]]', exit_code=2)
            data['action'] = act
            if len(pos) == 2:
                data['packet_id'] = pos[1]
        _copy_fields(args, data, (('task_id', 'task'), ('packet_id', 'packet'), ('expect_rev', 'expect_rev'),
                                  ('run_id', 'run_id'), ('role', 'role'), ('preferred_harness', 'preferred_harness'),
                                  ('dispatch_mode', 'dispatch_mode'), ('cwd', 'cwd'),
                                  ('resume_session', 'resume_session'), ('next_instruction', 'next_instruction'),
                                  ('summary', 'summary'), ('timeout_sec', 'timeout_sec'),
                                  ('idempotency_key', 'idempotency_key')))
        if args.exclude_harness:
            data['exclude_harnesses'] = list(args.exclude_harness)
        if args.confirm:
            data['confirm'] = True
    return data


def _error_envelope(op, exc, scrub_fn, log_exc_fn):
    if isinstance(exc, core_ops.OpError):
        return exc.envelope(scrub_fn), exc.exit_code
    if isinstance(exc, (OSError, sqlite3.Error)):
        code = 'io_error' if isinstance(exc, OSError) else 'db_error'
        return core_ops.OpError(op, code, type(exc).__name__ + ' (check input and database availability)', exit_code=3).envelope(scrub_fn), 3
    if isinstance(exc, ValueError) and str(exc) == '請先執行 track migrate':
        return core_ops.OpError(op, 'migrate_required', str(exc), exit_code=3).envelope(scrub_fn), 3
    log_exc_fn(exc)
    return core_ops.OpError(op, 'internal_error', f'{type(exc).__name__}: {exc}', exit_code=1).envelope(scrub_fn), 1


def _run_rpc(args, *, connect_fn, scrub_fn, log_exc_fn):
    def emit(obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
        sys.stdout.flush()

    def handle_obj(db, obj):
        op = obj.get('op')
        if 'params' in obj:
            req_id = obj.get('id')
            params = obj['params']
        else:
            req_id = obj.get('req_id') if 'req_id' in obj else (obj.get('id') if ('task_id' in obj or op != 'intake') else None)
            params = {k: v for k, v in obj.items() if k not in ('op', 'req_id') and not (k == 'id' and req_id is not None)}
        safe_op = op if isinstance(op, str) and (op in core_ops.OPS or op == 'route') else 'rpc'
        try:
            if not isinstance(params, dict):
                raise core_ops.OpError(safe_op, 'invalid_input', 'params must be an object.')
            if op == 'route':
                resp = harness_dispatcher.route_task(
                    db, params, now=int(time.time()), catalog_path=args.catalog,
                    harnesses_path=getattr(args, 'harnesses', None),
                )
            else:
                resp = core_ops.dispatch_op(db, op, params, now=int(time.time()), catalog_path=args.catalog)
        except Exception as exc:
            resp, _ = _error_envelope(safe_op, exc, scrub_fn, log_exc_fn)
        if req_id is not None:
            resp['id'] = req_id
        emit(resp)

    def handle_line(db, line):
        if len(line.encode('utf-8')) > MAX_INPUT_BYTES:
            emit(core_ops.OpError('rpc', 'input_too_large', 'RPC line exceeds size limit.').envelope(scrub_fn))
            return
        try:
            obj = _parse_json_strict(line, 'rpc')
        except core_ops.OpError as exc:
            emit(exc.envelope(scrub_fn))
            return
        handle_obj(db, obj)

    db = connect_fn(args.db)
    stream = None
    try:
        if args.input == '-':
            stream = sys.stdin
        else:
            try:
                fd = os.open(args.input, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
                stream = os.fdopen(fd, 'r', encoding='utf-8')
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise core_ops.OpError('rpc', 'invalid_input', 'RPC input must be a regular file.')
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    raise core_ops.OpError('rpc', 'invalid_input', 'Symlink input file is not allowed.')
                raise core_ops.OpError('rpc', 'io_error', 'Unable to open RPC input file.', exit_code=3)
        first = next((line for line in stream if line.strip()), None)
        if first is None:
            return
        try:
            obj = _parse_json_strict(first, 'rpc')
        except core_ops.OpError:
            whole = first + stream.read(MAX_INPUT_BYTES)
            try:
                obj = _parse_json_strict(whole, 'rpc')
            except core_ops.OpError:
                for line in whole.splitlines():
                    if line.strip():
                        handle_line(db, line)
                return
            handle_obj(db, obj)
            return
        handle_obj(db, obj)
        for line in stream:
            if line.strip():
                handle_line(db, line)
    finally:
        if stream is not None and stream is not sys.stdin:
            stream.close()
        db.close()


def run_command(args, *, connect_fn, reader_fn, scrub_fn, log_exc_fn):
    op = args.command
    try:
        if op == 'rpc':
            _run_rpc(args, connect_fn=connect_fn, scrub_fn=scrub_fn, log_exc_fn=log_exc_fn)
            return
        payload = _load_payload(args, op)
        readonly = (
            op == 'next'
            or (op == 'handoff' and payload.get('action', 'create') in ('show', 'list', 'render'))
            or (op == 'route' and payload.get('action') == 'plan')
        )
        db = reader_fn(args.db) if readonly else connect_fn(args.db)
        try:
            if op == 'route':
                env = harness_dispatcher.route_task(
                    db, payload, now=int(time.time()), catalog_path=args.catalog,
                    harnesses_path=getattr(args, 'harnesses', None),
                )
            else:
                env = core_ops.dispatch_op(db, op, payload, now=int(time.time()), catalog_path=args.catalog)
        finally:
            db.close()
        if op == 'handoff' and payload.get('action') == 'render':
            fmt = env['result'].get('format', 'json')
            if fmt in ('prompt', 'md'):
                txt = env['result']['content']
                sys.stdout.write(txt if txt.endswith('\n') else txt + '\n')
                return
            sys.stdout.write(json.dumps(env['result']['packet'], ensure_ascii=False) + '\n')
            return
        sys.stdout.write(json.dumps(env, ensure_ascii=False) + '\n')
    except Exception as exc:
        env, code = _error_envelope(op, exc, scrub_fn, log_exc_fn)
        sys.stderr.write(json.dumps(env, ensure_ascii=False) + '\n')
        sys.exit(code)
