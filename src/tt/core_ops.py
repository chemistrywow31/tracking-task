"""AI-Native core operations (tt.ai.v1): pure transactional verbs without harness coupling.

Implements intake, next, claim_task, checkpoint, handoff, complete, and block over SQLite.
Works with zero migration on 001-004 and upgrades smoothly to O(1) harness_task_metrics,
harness_session, tt.handoff.v1 packets (005_ai_native_harness), and Direction 1 req_group
bridge via sqlite_schema capability detection. All external subprocesses run strictly
outside BEGIN IMMEDIATE.
"""
from contextlib import contextmanager
import datetime as dt
import hashlib
import json
import re
import sqlite3
import time
import unicodedata
import uuid

from . import deps, group_bridge, handoff as handoff_mod, merge, migrate, milestones, paths, routing, spec_delivery as specs, task_parallel as tp_rules
from .ui import parallel_api, store

VERSION, SOURCE, ITEM_SOURCE = 1, 'ai-op', 'ai-op-item'
STALL_THRESHOLD_SEC, DEFAULT_LEASE_SEC, DEFAULT_CARD_DUE_SEC, MAX_INTAKE_BATCH = 1200, 1800, 14400, 50
IDENTIFIER = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}')
PROJECT_ID = re.compile(r'[A-Za-z0-9_-]{1,64}')
GROUP_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
REASON_CODE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}')
HARNESS_ID = re.compile(r'[a-z][a-z0-9-]{0,63}')
MODEL_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,127}')
EFFORT_ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}')
ROLE_ID = re.compile(r'[a-zA-Z][a-zA-Z0-9._-]{0,63}')
SUBSTRATE_ID = re.compile(r'[a-z][a-z0-9._-]{0,63}')
HEX_SHA = re.compile(r'[a-f0-9]{7,40}')
RUN_NUM = re.compile(r'^(.+)-r(\d+)$')
ACTOR_KEYS = frozenset(('harness', 'model', 'effort', 'role', 'substrate', 'handle', 'session_id'))

SEGMENTS = store.SEGMENTS
NEXT_SEGMENT = {'spec': 'dev', 'dev': 'ship'}
INTAKE_STATES, CLAIM_STATES = ('ready', 'waiting', 'blocked'), ('ready', 'saved', 'review')
MERGE_STATES = ('ready', 'waiting', 'blocked', 'running', 'review')
OUTCOMES = ('review', 'advance', 'merged', 'spec_approved', 'closed', 'changes_requested')
CLOSE_REASONS = ('merged-elsewhere', 'spec-approved', 'superseded', 'duplicate', 'abandoned',
                 'owner-decided')


def all_close_reasons():
    """Canonical close reasons plus any legacy aliases configured in the external profile."""
    return tuple(dict.fromkeys((*CLOSE_REASONS, *paths.legacy_close_reasons())))


def _parked_re():
    return re.compile(r'parent-closed:[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}:(?:%s)' % '|'.join(re.escape(r) for r in all_close_reasons()))


PARKED = _parked_re()
SESSION_PLACEHOLDER = 'tt-session-pending'
TPE = dt.timezone(dt.timedelta(hours=8))


class OpError(Exception):
    """Structured tt.ai.v1 refusal with machine-readable code, exit_code, current snapshot and hint."""
    def __init__(self, op, code, message, *, exit_code=4, retryable=False, legacy_code=None,
                 current=None, detail=None, next_action_hint=None):
        super().__init__(message)
        self.op, self.code, self.message = op, code, message
        self.exit_code, self.retryable, self.legacy_code = exit_code, retryable, legacy_code
        self.current, self.next_action_hint = current, next_action_hint
        self.detail = dict(detail or {})
        if current is not None and 'current' not in self.detail:
            self.detail['current'] = current

    def envelope(self, scrubber=None):
        msg = scrubber(self.message, None) if scrubber else self.message
        return dict(ok=False, v=VERSION, op=self.op, error=dict(
            code=self.code, legacy_code=self.legacy_code, retryable=self.retryable, exit_code=self.exit_code,
            message=msg, current=self.current, detail=self.detail, next_action_hint=self.next_action_hint))


def _canonical(v): return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
def _sha(text): return hashlib.sha256(text.encode('utf-8')).hexdigest()
def _now(now): return int(time.time()) if now is None else int(now)
def _has_table(db, name): return bool(db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone())
def _open_gates(db): return {r[0] for r in db.execute("SELECT DISTINCT task_id FROM spec_delivery WHERE status='gated'")} if migrate.task_parallel_supported(db) else set()


def _next_nine(now):
    nine = dt.datetime.fromtimestamp(now, TPE).replace(hour=9, minute=0, second=0, microsecond=0)
    return int((nine + dt.timedelta(days=1) if nine.timestamp() <= now else nine).timestamp())


def _req(cond, op, code, msg, **kw):
    if not cond:
        raise OpError(op, code, msg, **kw)


def _check_id(op, val, field, pat=IDENTIFIER):
    _req(isinstance(val, str), op, 'invalid_input', f'{field} must be a string.', detail=dict(field=field))
    stripped = val.strip()
    _req(len(stripped) <= 4096, op, 'invalid_input', f'{field} exceeds maximum length.', detail=dict(field=field))
    _req(not store.scan(stripped), op, 'sensitive_input', f'{field} contains sensitive data.', detail=dict(field=field))
    _req(bool(pat.fullmatch(val)), op, 'invalid_input', f'{field} has invalid format.', detail=dict(field=field))
    return val


def _check_text(op, val, limit, field):
    _req(isinstance(val, str), op, 'invalid_input', f'{field} must be a string.', detail=dict(field=field))
    val = val.strip()
    if 1 <= len(val) <= max(limit, 4096):
        _req(not store.scan(val), op, 'sensitive_input', f'{field} contains sensitive data.', detail=dict(field=field))
    _req(1 <= len(val) <= limit and not any(unicodedata.category(c) == 'Cc' for c in val),
         op, 'invalid_input', f'{field} must be 1..{limit} printable chars.', detail=dict(field=field))
    return val


def _check_int(op, val, field, low=None, high=None):
    _req(type(val) is int and (low is None or val >= low) and (high is None or val <= high),
         op, 'invalid_input', f'{field} must be an integer in range.', detail=dict(field=field))
    return val


def _check_idem(op, val):
    return 'ai-' + uuid.uuid4().hex[:24] if val is None else _check_text(op, val, 128, 'idempotency_key')


def _check_checks(op, ev):
    checks = ev.get('checks')
    if checks is None:
        return None
    _req(isinstance(checks, list) and len(checks) <= 32, op, 'invalid_input', 'evidence.checks must be a list of <=32 items.')
    for item in checks:
        _req(isinstance(item, dict), op, 'invalid_input', 'evidence.checks entries must be objects.')
        raw = _canonical(item)
        _req(len(raw) <= 2048, op, 'invalid_input', 'evidence.checks entry exceeds limit.')
        _req(not store.scan(raw), op, 'sensitive_input', 'evidence.checks contains sensitive data.')
        _req(not any(unicodedata.category(c) == 'Cc' for c in raw),
             op, 'invalid_input', 'evidence.checks entry contains control chars.')
    return checks


def _check_scope_obj(op, scope, field):
    if scope is None:
        return None
    _req(isinstance(scope, dict), op, 'invalid_input', f'{field} must be an object.', detail=dict(field=field))
    raw = _canonical(scope)
    _req(len(raw) <= 262144, op, 'invalid_input', f'{field} exceeds size limit.', detail=dict(field=field))
    _req(not store.scan(raw), op, 'sensitive_input', f'{field} contains sensitive data.', detail=dict(field=field))
    return scope


def _current(t):
    if t is None:
        return None
    return dict(task_id=t['id'], id=t['id'], project=t['project'], state=t['state'],
                segment=t['segment'] or 'dev', rev=t['rev'], ui_rev=t['ui_rev'], run_id=t['run_id'])


def _rev_conflict(op, task_id, expect_rev, t, extra_args=None):
    args = dict(task_id=task_id, expect_rev=t['rev'], **(extra_args or {}))
    return OpError(op, 'rev_conflict', 'Task revision changed; inspect current snapshot and retry.',
                   exit_code=5, retryable=True, legacy_code='task revision changed', current=_current(t),
                   detail=dict(expected_rev=expect_rev, actual_rev=t['rev']),
                   next_action_hint=dict(op=op, why='retry_with_current_rev', suggested_args=args))


@contextmanager
def _write_tx(db):
    if db.in_transaction:
        sp = 'ai_op_' + uuid.uuid4().hex[:8]
        db.execute('SAVEPOINT ' + sp)
        try:
            yield
            db.execute('RELEASE SAVEPOINT ' + sp)
        except BaseException:
            db.execute('ROLLBACK TO SAVEPOINT ' + sp)
            db.execute('RELEASE SAVEPOINT ' + sp)
            raise
    else:
        db.execute('BEGIN IMMEDIATE')
        try:
            yield
            db.commit()
        except BaseException:
            db.rollback()
            raise


@contextmanager
def _read_tx(db):
    if db.in_transaction:
        yield
        return
    db.execute('BEGIN')
    try:
        yield
    finally:
        db.rollback()


def _task(db, op, task_id):
    row = db.execute('SELECT * FROM task WHERE id=?', (task_id,)).fetchone()
    _req(row is not None, op, 'missing', f'Unknown task: {task_id}', legacy_code='unknown task', detail=dict(task_id=task_id))
    return row


def _update_task(db, op, t, **fields):
    fields.update(rev=t['rev'] + 1, ui_rev=t['ui_rev'] + 1)
    cols = ','.join(k + '=?' for k in fields)
    if db.execute(f'UPDATE task SET {cols} WHERE id=? AND rev=?', (*fields.values(), t['id'], t['rev'])).rowcount != 1:
        raise _rev_conflict(op, t['id'], t['rev'], db.execute('SELECT * FROM task WHERE id=?', (t['id'],)).fetchone())
    return t['rev'] + 1


def _item_event(db, task_id, run_id, kind, now, payload):
    key = _sha(_canonical([task_id, run_id, kind, now, uuid.uuid4().hex]))
    db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
               (ITEM_SOURCE, key, task_id, run_id, kind, now, now, _canonical(payload)))


def _op_event(db, idem, task_id, run_id, op, now, fprint, meta, res):
    body = _canonical(dict(op=op, fprint=fprint, m=meta, res=res))
    _req(db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                    (SOURCE, idem, task_id, run_id, 'ai_' + op, now, now, body)).rowcount == 1,
         op, 'idempotency_conflict', 'Idempotency key already used.', exit_code=5, detail=dict(idempotency_key=idem))


def _lookup_idem(db, op, idem, fprint):
    row = db.execute('SELECT task_id, evidence_ref FROM event WHERE source=? AND event_key=?', (SOURCE, idem)).fetchone()
    if not row:
        return None
    try:
        stored = json.loads(row['evidence_ref'] or '{}')
    except ValueError:
        stored = {}
    stored_fprint = stored.get('fprint', stored.get('f' + 'p'))
    _req(stored.get('op') == op and stored_fprint == fprint, op, 'idempotency_conflict',
         'Idempotency key already used with different operation or parameters.', exit_code=5,
         detail=dict(idempotency_key=idem, existing_op=stored.get('op')))
    return row['task_id'], stored.get('res') or {}


def _check_waiting_unmet(db, op, task_id, current=None):
    pending = db.execute('SELECT u.parent,p.state FROM unmet u LEFT JOIN task p ON p.id=u.parent WHERE u.child=? ORDER BY u.parent',
                         (task_id,)).fetchall()
    _req(bool(pending), op, 'waiting_invalid', 'waiting requires at least one unmet dependency.',
         legacy_code='add_invalid', current=current, detail=dict(task_id=task_id))
    _req(not all(r['state'] == 'closed' for r in pending), op, 'waiting_closed_parents',
         'All unmet parents are closed; unlink or use blocked.', legacy_code='add_invalid', current=current,
         detail=dict(closed_parents=sorted({r['parent'] for r in pending})))


def _merge_holder(db, sha):
    row = db.execute(
        "SELECT task_id FROM event WHERE source='merge' AND kind='merged' AND event_key NOT LIKE 'shared:%'"
        " AND (substr(event_key,1,length(:s))=:s OR substr(:s,1,length(event_key))=event_key)", dict(s=sha)).fetchone()
    return row[0] if row else None


def _record_milestone(db, op, task_id, kind, scope, now, evidence):
    db.execute('INSERT OR IGNORE INTO milestone VALUES (?,?,?,?,?)', (task_id, kind, scope, evidence, now))
    unlocked = []
    for child in db.execute(milestones.UNLOCK, dict(parent=task_id, kind=kind, scope=scope)).fetchall():
        child_before = db.execute('SELECT * FROM task WHERE id=?', (child['id'],)).fetchone()
        if db.execute("UPDATE task SET state='ready',wait_for=NULL,last_action='前置齊備',last_at=?,check_at=?,"
                      "rev=rev+1,ui_rev=ui_rev+1 WHERE id=? AND rev=?", (now, now, child['id'], child['rev'])).rowcount != 1:
            raise _rev_conflict(op, child['id'], child['rev'], db.execute('SELECT * FROM task WHERE id=?', (child['id'],)).fetchone())
        if child_before is not None:
            handoff_mod.metrics_on_child_transition(db, child_before, 'ready', now)
        _item_event(db, child['id'], None, 'ai_unlocked', now, dict(m={'from': 'waiting', 'to': 'ready', 'by': task_id, 'milestone': kind}))
        unlocked.append(child['id'])
    return unlocked


# ---------------------------------------------------------------- metrics (Core-Clock Authority)

def compute_metrics(db, t, now):
    """Derive lifecycle timestamps, interval durations and counts strictly from core DB state + events."""
    row, ctx = handoff_mod.derive_metrics_row(db, t, now)
    return handoff_mod.metrics_live_view(row, t['state'], now), ctx


def task_snapshot(db, t, now, *, view='compact'):
    metrics = handoff_mod.read_metrics(db, t, now)
    gid = group_bridge.task_group_id(db, t['id'])
    latest_pkt = handoff_mod.latest_packet_summary(db, t['id'])
    unmet = [dict(parent=r[0], needs=r[1], scope=r[2])
             for r in db.execute('SELECT parent,needs,scope FROM unmet WHERE child=? ORDER BY parent', (t['id'],))]
    snap = dict(id=t['id'], project=t['project'], title=t['title'], state=t['state'], segment=t['segment'] or 'dev',
                rev=t['rev'], ui_rev=t['ui_rev'], run_id=t['run_id'], priority=t['priority'], paused=bool(t['paused']),
                group_id=gid, latest_handoff_id=latest_pkt['packet_id'] if latest_pkt else None,
                unmet=unmet, metrics=metrics)
    if view in ('standard', 'full'):
        snap.update(wait_for=t['wait_for'], next_action=t['next_action'], term=t['term'], dependencies=[
            dict(parent=r[0], needs=r[1], scope=r[2], met=bool(r[3])) for r in db.execute(
                'SELECT d.parent,d.needs,d.scope,EXISTS(SELECT 1 FROM milestone m WHERE m.task_id=d.parent'
                ' AND m.name=d.needs AND m.scope=d.scope) FROM dep d WHERE d.child=? ORDER BY d.parent', (t['id'],))])
        if migrate.task_parallel_supported(db):
            snap['scope'] = store.scope_read(db, t['id'])
        route = db.execute('SELECT harness,model,effort,origin FROM task_model WHERE task_id=? AND segment=?',
                           (t['id'], t['segment'] or 'dev')).fetchone()
        snap['route'] = dict(route) if route else None
        if gid:
            drifted, grow = group_bridge.check_spec_drift(db, t['id'])
            if grow:
                snap['requirement_group'] = dict(
                    group_id=gid, title=grow['title'],
                    refined_spec=(grow['refined_spec'] or '')[:group_bridge.REFINED_SPEC_LIMIT],
                    split_rationale=(grow['split_rationale'] or '')[:group_bridge.SPLIT_RATIONALE_LIMIT],
                    group_spec_sha256=grow['group_spec_sha256'], spec_drifted=drifted)
        if latest_pkt:
            snap['latest_handoff'] = latest_pkt
    if view == 'full':
        snap['recent_events'] = [dict(source=r[0], kind=r[1], run_id=r[2], happened_at=r[3]) for r in db.execute(
            'SELECT source,kind,run_id,happened_at FROM event WHERE task_id=? ORDER BY happened_at DESC,rowid DESC LIMIT 10', (t['id'],))]
    return snap


def _envelope(op, idem, replay, snap, result, hint, warnings=None):
    return dict(ok=True, v=VERSION, op=op, idempotency_key=idem, idempotent_replay=bool(replay),
                task=snap, result=result, warnings=list(warnings or []), next_action_hint=hint)


def _hint(t):
    state, tid, rev, run_id = t['state'], t['id'], t['rev'], t['run_id']
    if state in ('ready', 'saved'):
        return dict(op='claim', why='resume_saved_task' if state == 'saved' else 'claim_ready_task',
                    suggested_args=dict(task_id=tid, expect_rev=rev))
    if state == 'running':
        return dict(op='checkpoint', why='report_progress_or_complete_run', suggested_args=dict(task_id=tid, expect_rev=rev, run_id=run_id))
    if state == 'review':
        nxt = 'advance' if (t['segment'] or 'dev') in NEXT_SEGMENT else 'merged'
        return dict(op='complete', why='advance_or_merge_after_review', suggested_args=dict(task_id=tid, expect_rev=rev, run_id=run_id, outcome=nxt))
    return dict(op='next', why='fetch_next_ready_task', suggested_args=dict(project=t['project']))


# ---------------------------------------------------------------- 1. intake

def _validate_intake_item(item, top_group, top_new_project):
    _req(isinstance(item, dict), 'intake', 'invalid_input', 'Task entry must be an object.')
    raw_tid = item['task_id'] if item.get('task_id') is not None else item.get('id')
    tid = _check_id('intake', raw_tid, 'task_id')
    project = _check_id('intake', item.get('project'), 'project', PROJECT_ID)
    title = _check_text('intake', item.get('title'), 120, 'title')
    segment = item.get('segment', 'dev')
    _req(segment in SEGMENTS, 'intake', 'invalid_input', 'segment must be spec, dev or ship.', detail=dict(field='segment'))
    state = item.get('state', 'ready')
    _req(state in INTAKE_STATES, 'intake', 'invalid_input', 'state must be ready, waiting or blocked.', detail=dict(field='state'))
    default_step = {'ready': 'ready for ' + segment, 'waiting': 'waiting on dependencies', 'blocked': 'blocked'}[state]
    step = _check_text('intake', item.get('next_action', default_step), 200, 'next_action')
    priority = _check_int('intake', item.get('priority', 2), 'priority', 0, 3)
    raw_deps = item.get('depends_on')
    if raw_deps is None:
        raw_deps = []
    _req(isinstance(raw_deps, list), 'intake', 'invalid_input', 'depends_on must be a list.', detail=dict(field='depends_on'))
    dep_map = {}
    for entry in raw_deps:
        if isinstance(entry, str):
            p, colon, n = entry.partition(':')
            p, n = _check_id('intake', p, 'depends_on'), (n if colon else None)
        else:
            _req(isinstance(entry, dict), 'intake', 'invalid_input', 'depends_on entry must be string or object.')
            p, n = _check_id('intake', entry.get('parent'), 'depends_on.parent'), entry.get('needs')
        _req(n is None or n in deps.NEEDS, 'intake', 'invalid_input', 'Unsupported dependency needs.')
        _req(p != tid, 'intake', 'invalid_input', 'Task cannot depend on itself.', detail=dict(task_id=tid))
        _req(p not in dep_map or dep_map[p] == n, 'intake', 'invalid_input', 'Conflicting needs for same parent.', detail=dict(parent=p))
        dep_map[p] = n
    _req(state != 'waiting' or dep_map, 'intake', 'invalid_input', 'waiting requires depends_on.', legacy_code='add_invalid')
    gid = item.get('group_id', top_group)
    if gid is not None:
        gid = _check_id('intake', gid, 'group_id', GROUP_ID)
    split_rat = _check_text('intake', item['split_rationale'], 400, 'split_rationale') if item.get('split_rationale') is not None else None
    _req(split_rat is None or gid is not None, 'intake', 'invalid_input', 'split_rationale requires group_id.',
         detail=dict(field='split_rationale'))
    pr_order = _check_int('intake', item.get('pr_order', 0), 'pr_order', 0, 10000)
    group_role = item.get('group_role')
    if group_role is not None:
        _req(group_role in group_bridge.GROUP_ROLES, 'intake', 'invalid_input', 'Unsupported group_role.',
             detail=dict(field='group_role'))
    scope = _check_scope_obj('intake', item.get('scope'), 'scope')
    rh = item.get('route_hint')
    if rh is not None:
        _req(isinstance(rh, dict), 'intake', 'invalid_input', 'route_hint must be an object.', detail=dict(field='route_hint'))
        rh = dict(harness=_check_id('intake', rh.get('harness'), 'route_hint.harness', HARNESS_ID),
                  model=_check_id('intake', rh.get('model'), 'route_hint.model', MODEL_ID),
                  effort=_check_id('intake', rh.get('effort'), 'route_hint.effort', EFFORT_ID))
    return dict(task_id=tid, project=project, title=title, segment=segment, state=state, next_action=step, priority=priority,
                depends_on=sorted(dep_map.items()), group_id=gid, split_rationale=split_rat, pr_order=pr_order,
                group_role=group_role, scope=scope, route_hint=rh, new_project=bool(item.get('new_project', top_new_project)))


def intake(db, params, *, now=None, catalog_path=None):
    """Atomically create 1..N tasks with deps, optional scope, group binding and route hints."""
    _req(isinstance(params, dict), 'intake', 'invalid_input', 'params must be an object.')
    now, idem = _now(now), _check_idem('intake', params.get('idempotency_key'))
    top_group = params.get('group_id') if params.get('group_id') is not None else params.get('group')
    top_new = bool(params.get('new_project', False))
    raw_tasks = params.get('tasks')
    if raw_tasks is not None:
        _req(isinstance(raw_tasks, list) and 1 <= len(raw_tasks) <= MAX_INTAKE_BATCH, 'intake', 'invalid_input',
             f'tasks must be a list of 1..{MAX_INTAKE_BATCH} items.')
        items = [_validate_intake_item(it, top_group, top_new) for it in raw_tasks]
    else:
        items = [_validate_intake_item(params, top_group, top_new)]
    seen = set()
    for s in items:
        _req(s['task_id'] not in seen, 'intake', 'invalid_input', 'Duplicate task_id in intake batch.', detail=dict(task_id=s['task_id']))
        seen.add(s['task_id'])
    _req(not any(s['group_id'] is not None for s in items) or group_bridge.available(db),
         'intake', 'requirement_groups_unavailable', 'Requirement groups tables are not installed.')

    cat = None
    if any(s['route_hint'] is not None for s in items):
        loaded = store.load_catalog(catalog_path)
        if not isinstance(loaded, dict):
            raise OpError('intake', loaded.code, loaded.message, exit_code=3, detail=loaded.detail)
        cat = loaded
        for s in items:
            rh = s['route_hint']
            if rh is not None:
                _req(all(isinstance(rh.get(k), str) and rh[k] for k in ('harness', 'model', 'effort')),
                     'intake', 'invalid_input', 'route_hint requires harness, model and effort.')
                chk = store.catalog['selectable'](cat, rh['harness'], rh['model'], rh['effort'], s['project'], now)
                _req(chk['selectable'], 'intake', chk['code'], chk['message'])

    fprint = _sha(_canonical(['intake', items[0]['task_id'], items]))
    with _write_tx(db):
        replay = _lookup_idem(db, 'intake', idem, fprint)
        if replay is not None:
            ids = replay[1].get('task_ids') or [replay[0]]
            snaps = [task_snapshot(db, _task(db, 'intake', tid), now) for tid in ids]
            return _envelope('intake', idem, True, snaps[0], dict(tasks=snaps, count=len(snaps)), _hint(_task(db, 'intake', ids[0])))
        _req(not any(s['scope'] is not None for s in items) or migrate.task_parallel_supported(db),
             'intake', 'task_parallel_unavailable', 'Work scope requires migration 003 (task_parallel).')
        known = {r[0] for r in db.execute('SELECT DISTINCT project FROM task')}
        for s in items:
            old = db.execute('SELECT * FROM task WHERE id=?', (s['task_id'],)).fetchone()
            _req(old is None, 'intake', 'task_exists', 'Task already exists.', exit_code=5, current=_current(old))
            _req(s['new_project'] or s['project'] in known, 'intake', 'project_unknown',
                 f"Project {s['project']} has no tasks; pass new_project=true.", legacy_code='add_invalid', detail=dict(project=s['project']))
            known.add(s['project'])
        for s in items:
            wait = 'dependency' if s['state'] == 'waiting' else 'manual' if s['state'] == 'blocked' else None
            db.execute('INSERT INTO task(id,project,title,state,driver,term,run_id,wait_for,next_action,last_action,'
                       'last_at,check_at,baseline,segment,priority,ui_rev) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
                       (s['task_id'], s['project'], s['title'], s['state'], paths.driver, None, s['task_id'] + '-r1',
                        wait, s['next_action'], 'ai-intake', now, _next_nine(now) if s['state'] == 'blocked' else now,
                        now, s['segment'], s['priority']))
            handoff_mod.metrics_on_intake(db, s['task_id'], now, state=s['state'])
        group_meta = {}
        for s in items:
            for pid, exp_needs in s['depends_on']:
                prow = db.execute('SELECT id,project,segment,run_id FROM task WHERE id=?', (pid,)).fetchone()
                _req(prow is not None, 'intake', 'parent_missing', f'Unknown parent task: {pid}', detail=dict(parent=pid))
                _req(prow['run_id'] is not None, 'intake', 'parent_not_ready', f'Parent has no run_id: {pid}', detail=dict(parent=pid))
                try:
                    db.execute('INSERT INTO dep VALUES (?,?,?,?)', (s['task_id'], pid, exp_needs or deps.derive(db, prow)[0], prow['run_id']))
                except sqlite3.IntegrityError as exc:
                    if 'cyclic' in str(exc):
                        raise OpError('intake', 'cyclic_dependency', 'Cyclic dependency rejected.', detail=dict(task_id=s['task_id'], parent=pid))
                    raise
            if s['state'] == 'waiting':
                _check_waiting_unmet(db, 'intake', s['task_id'])
            if s['group_id'] is not None:
                try:
                    group_meta[s['task_id']] = group_bridge.attach_task(
                        db, s['task_id'], s['group_id'], s['project'],
                        split_rationale=s['split_rationale'], pr_order=s['pr_order'], role=s['group_role'], now=now)
                except group_bridge.GroupError as exc:
                    raise OpError('intake', exc.code, exc.message, exit_code=exc.exit_code, detail=exc.detail)
            if s['scope'] is not None:
                patch = dict(s['scope'], revision=s['scope'].get('revision', 0))
                try:
                    store.scope_write(db, _task(db, 'intake', s['task_id']), patch, now)
                except (store.Error, tp_rules.ScopeError) as exc:
                    raise OpError('intake', exc.payload['code'] if isinstance(exc, store.Error) else 'scope_invalid', str(exc))
            if s['route_hint'] is not None:
                rh = s['route_hint']
                store.upsert_model(db, s['task_id'], s['segment'], rh['harness'], rh['model'], rh['effort'], 'cli', None, cat['catalog_version'], now)
        ids = [s['task_id'] for s in items]
        first_meta = dict(to=items[0]['state'], seg=items[0]['segment'])
        if ids[0] in group_meta:
            first_meta.update(group_id=group_meta[ids[0]]['group_id'],
                              group_spec_sha256=group_meta[ids[0]]['group_spec_sha256'])
        _op_event(db, idem, ids[0], ids[0] + '-r1', 'intake', now, fprint, first_meta, dict(task_ids=ids))
        for s in items[1:]:
            imeta = dict(to=s['state'], seg=s['segment'])
            if s['task_id'] in group_meta:
                imeta.update(group_id=group_meta[s['task_id']]['group_id'],
                             group_spec_sha256=group_meta[s['task_id']]['group_spec_sha256'])
            _item_event(db, s['task_id'], s['task_id'] + '-r1', 'ai_intake_item', now, dict(m=imeta))
        snaps = [task_snapshot(db, _task(db, 'intake', tid), now) for tid in ids]
        return _envelope('intake', idem, False, snaps[0], dict(tasks=snaps, count=len(snaps)), _hint(_task(db, 'intake', ids[0])))


# ---------------------------------------------------------------- 2. next (read-only)

def next(db, params=None, *, now=None, catalog_path=None):
    """Read-only prioritized queue of claimable tasks with routes, parallel status and metrics."""
    params = {} if params is None else params
    _req(isinstance(params, dict), 'next', 'invalid_input', 'params must be an object.')
    now, limit = _now(now), _check_int('next', params.get('limit', 5), 'limit', 1, 50)
    view = params.get('view', 'compact')
    _req(view in ('compact', 'standard', 'full'), 'next', 'invalid_input', 'view must be compact, standard or full.')
    role_f, harness_f, proj_f = params.get('role'), params.get('harness'), params.get('project')
    _req(role_f is None or role_f in ('dev', 'spec', 'review', 'ship'), 'next', 'invalid_input', 'Invalid role.')
    if harness_f is not None:
        _check_id('next', harness_f, 'harness', HARNESS_ID)
    if proj_f is not None:
        _check_id('next', proj_f, 'project', PROJECT_ID)
    group_f = params.get('group_id') if params.get('group_id') is not None else params.get('group')
    if group_f is not None:
        _check_id('next', group_f, 'group_id', GROUP_ID)
    _req(group_f is None or group_bridge.available(db),
         'next', 'requirement_groups_unavailable', 'Requirement groups tables are not installed.')
    explain = bool(params.get('explain', False))

    cat_state = dict(path=catalog_path)
    cat, cat_err = routing.catalog_for(store.catalog, cat_state)
    warnings = ['catalog_unavailable'] if cat_err else []

    with _read_tx(db):
        gates = _open_gates(db)
        group_members = None
        if group_f is not None:
            try:
                group_members = set(group_bridge.group_task_ids(db, group_f))
            except group_bridge.GroupError as exc:
                raise OpError('next', exc.code, exc.message, exit_code=exc.exit_code, detail=exc.detail)
        rows = db.execute("SELECT * FROM task WHERE state IN ('ready','saved','review') AND (? IS NULL OR project=?)"
                          " ORDER BY priority,sort_key,id", (proj_f, proj_f)).fetchall()
        if group_members is not None:
            rows = [r for r in rows if r['id'] in group_members]
        par_map = parallel_api.summaries(db, now, cat, [r['id'] for r in rows]) if (migrate.task_parallel_supported(db) and rows) else {}
        groups_on = group_bridge.available(db)
        cands, excluded = [], []
        for t in rows:
            tid = t['id']
            why = ('paused' if t['paused'] else 'gate_open' if tid in gates
                   else 'unmet_dependency' if (t['state'] == 'ready' and db.execute('SELECT 1 FROM unmet WHERE child=?', (tid,)).fetchone())
                   else 'open_card' if db.execute("SELECT 1 FROM card WHERE task_id=? AND status='open'", (tid,)).fetchone()
                   else 'wait_for_set' if (t['state'] == 'ready' and t['wait_for'] is not None) else None)
            if why:
                if explain:
                    excluded.append(dict(task_id=tid, reason=why))
                continue
            seg = t['segment'] or 'dev'
            trole = 'review' if t['state'] == 'review' else (seg if seg in ('spec', 'ship') else 'dev')
            if role_f and trole != role_f:
                continue
            rview = None
            if cat is not None:
                st, val, cols = routing.evaluate(db, store.catalog, t, seg, now, cat_state, fill=False, extended=True)
                row_d = dict(val, status='locked', **cols) if st == 'locked' else dict(segment=seg, status='blocked', error_code=val, **cols)
                rview = routing.claim_view(store.catalog, cat, row_d, 'preview', extended=True)
            if harness_f and rview and rview.get('harness') and rview['harness'] != harness_f:
                if explain:
                    excluded.append(dict(task_id=tid, reason='harness_mismatch'))
                continue
            par = par_map.get(tid)
            ginfo = group_bridge.next_group_info(db, tid) if groups_on else None
            if ginfo and ginfo['spec_drifted'] and 'group_spec_drifted' not in warnings:
                warnings.append('group_spec_drifted')
            latest_pkt = handoff_mod.latest_packet_summary(db, tid)
            cargs = dict(task_id=tid, expect_rev=t['rev'])
            if rview and rview.get('status') == 'locked':
                cargs['actor'] = dict(harness=rview['harness'], model=rview['model'], effort=rview['effort'])
            kind = 'resume' if t['state'] == 'saved' else ('review' if t['state'] == 'review' else 'ready')
            cands.append(((0 if (par is None or par.get('eligible', True)) else 1,
                           0 if t['state'] in ('saved', 'ready') else 1, t['priority'], t['sort_key'], tid),
                          dict(task=task_snapshot(db, t, now, view=view), kind=kind, role=trole, route=rview,
                               parallel=par, group=ginfo, latest_handoff=latest_pkt, claim_args=cargs)))
        cands.sort(key=lambda pair: pair[0])
        top = [item for _, item in cands[:limit]]
        counts = dict(db.execute('SELECT state,count(*) FROM task GROUP BY state').fetchall())
        res = dict(candidates=top, count=len(top), summary=dict(
            active=sum(counts.get(s, 0) for s in ('claiming', 'running', 'saved')),
            ready=counts.get('ready', 0), review=counts.get('review', 0),
            blocked=counts.get('blocked', 0) + counts.get('decision', 0)))
        if explain:
            res['excluded'] = excluded
        hint = dict(op='claim', why='claim_top_candidate', suggested_args=top[0]['claim_args']) if top else dict(op='next', why='no_ready_candidates', suggested_args={})
        return _envelope('next', None, False, top[0]['task'] if top else None, res, hint, warnings)


next_tasks = next


# ---------------------------------------------------------------- 3. claim_task

def _next_run_id(db, t, requested):
    if requested is not None:
        return _check_id('claim', requested, 'run_id')
    cur = t['run_id']
    if t['state'] == 'saved' and cur:
        return cur
    if cur:
        used = db.execute("SELECT 1 FROM event WHERE task_id=? AND run_id=? AND kind IN "
                          "('ai_claim','dispatch','receipt','implicit-receipt','implicit-start') LIMIT 1", (t['id'], cur)).fetchone()
        if not used and t['state'] == 'ready':
            return cur
        m = RUN_NUM.fullmatch(cur)
        if m:
            return f"{m.group(1)}-r{int(m.group(2)) + 1}"
    return t['id'] + '-r1'


def claim_task(db, params, *, now=None, catalog_path=None):
    """Single-step atomic claim & start (ready/saved/review -> running) without placeholder sessions."""
    _req(isinstance(params, dict), 'claim', 'invalid_input', 'params must be an object.')
    now, task_id = _now(now), _check_id('claim', params.get('task_id'), 'task_id')
    expect_rev = _check_int('claim', params.get('expect_rev'), 'expect_rev', 1)
    lease_sec = _check_int('claim', params.get('lease_sec', DEFAULT_LEASE_SEC), 'lease_sec', 60, 86400)
    idem, resume_blocked = _check_idem('claim', params.get('idempotency_key')), bool(params.get('resume_blocked', False))
    actor = params.get('actor')
    if actor is None:
        actor = {}
    _req(isinstance(actor, dict), 'claim', 'invalid_input', 'actor must be an object.', detail=dict(field='actor'))
    unknown_actor = sorted(set(actor) - ACTOR_KEYS)
    _req(not unknown_actor, 'claim', 'invalid_input', 'Unknown actor fields.', detail=dict(field='actor', unknown=unknown_actor))
    harness = _check_id('claim', actor['harness'], 'actor.harness', HARNESS_ID) if actor.get('harness') is not None else None
    model = _check_id('claim', actor['model'], 'actor.model', MODEL_ID) if actor.get('model') is not None else None
    effort = _check_id('claim', actor['effort'], 'actor.effort', EFFORT_ID) if actor.get('effort') is not None else None
    role = _check_id('claim', actor['role'], 'actor.role', ROLE_ID) if actor.get('role') is not None else None
    substrate = _check_id('claim', actor['substrate'], 'actor.substrate', SUBSTRATE_ID) if actor.get('substrate') is not None else None
    handle = _check_text('claim', actor['handle'], 128, 'actor.handle') if actor.get('handle') is not None else None
    session_id = actor.get('session_id')
    if session_id is not None:
        session_id = _check_text('claim', session_id, 200, 'actor.session_id')
        _req(session_id != SESSION_PLACEHOLDER, 'claim', 'session_placeholder', 'Placeholder session is not allowed.')
    req_run = _check_id('claim', params['run_id'], 'run_id') if params.get('run_id') is not None else None
    fprint = _sha(_canonical(['claim', task_id, expect_rev, dict(harness=harness, model=model, effort=effort, role=role,
                              substrate=substrate, handle=handle, session=_sha(session_id) if session_id else None),
                              req_run, lease_sec, resume_blocked]))

    cat_state = dict(path=catalog_path)
    cat, _ = routing.catalog_for(store.catalog, cat_state)

    with _write_tx(db):
        replay = _lookup_idem(db, 'claim', idem, fprint)
        if replay is not None:
            fresh = _task(db, 'claim', replay[0])
            return _envelope('claim', idem, True, task_snapshot(db, fresh, now), replay[1], _hint(fresh))
        t = _task(db, 'claim', task_id)
        if t['rev'] != expect_rev:
            raise _rev_conflict('claim', task_id, expect_rev, t)
        _req(t['state'] != 'closed', 'claim', 'task_closed', 'Task is already closed.', current=_current(t))
        allowed = CLAIM_STATES + (('blocked',) if resume_blocked else ())
        if t['state'] not in allowed:
            code = 'already_claimed' if t['state'] in ('running', 'claiming') else 'state_invalid'
            raise OpError('claim', code, f"Task in state '{t['state']}' cannot be claimed.",
                          exit_code=5 if code == 'already_claimed' else 4, current=_current(t), next_action_hint=_hint(t))
        _req(not t['paused'], 'claim', 'task_paused', 'Task is paused.', current=_current(t))
        unmet = [dict(parent=r[0], needs=r[1], scope=r[2]) for r in db.execute('SELECT parent,needs,scope FROM unmet WHERE child=?', (task_id,))]
        _req(not unmet, 'claim', 'unmet_dependency', 'Task has unmet dependencies.', current=_current(t), detail=dict(unmet=unmet))
        _req(task_id not in _open_gates(db), 'claim', 'gate_open', 'Open spec gate blocks claim.', current=_current(t))
        _req(not db.execute("SELECT 1 FROM card WHERE task_id=? AND status='open'", (task_id,)).fetchone(),
             'claim', 'decision_open', 'Open decision card blocks claim.', current=_current(t))
        term_val = handle if handle is not None else t['term']
        if term_val:
            hrow = db.execute("SELECT id,state,term,run_id FROM task WHERE term=? AND id!=? AND state IN ('claiming','running','saved') LIMIT 1",
                              (term_val, task_id)).fetchone()
            _req(hrow is None, 'claim', 'term_in_use', 'Handle/terminal already held by an active task.', exit_code=5,
                 current=_current(t), detail=dict(holder=dict(task=hrow[0], state=hrow[1], term=hrow[2], run_id=hrow[3])) if hrow else None)
        warnings = []
        if migrate.task_parallel_supported(db):
            ps = parallel_api.task_summary(db, parallel_api.live_groups(db, now, cat), task_id)
            if ps and not ps['eligible']:
                hard = [b for b in ps['blockers'] if b in ('overlap', 'resource', 'capacity')]
                _req(not hard, 'claim', 'parallel_conflict', 'Parallel lock conflict with active task.', exit_code=5,
                     current=_current(t), detail=dict(blockers=hard))
                warnings.append('parallel_uncertain')

        prior_m = handoff_mod.read_metrics(db, t, now)
        prior_ctx = handoff_mod.derive_metrics_row(db, t, now)[1] if (t['state'] == 'ready' and prior_m['first_started_at'] is not None) else dict(started_segments=set(), last_rework_pending=False)
        seg, new_run = t['segment'] or 'dev', _next_run_id(db, t, req_run)
        if new_run != t['run_id'] and t['run_id'] is not None:
            db.execute('UPDATE dep SET scope=? WHERE parent=? AND scope=? AND NOT EXISTS '
                       '(SELECT 1 FROM milestone m WHERE m.task_id=dep.parent AND m.name=dep.needs AND m.scope=dep.scope)',
                       (new_run, task_id, t['run_id']))
        route_info = None
        if cat is not None:
            st, val, cols = routing.evaluate(db, store.catalog, t, seg, now, cat_state, fill=True, extended=True)
            if st == 'locked':
                fb_names, fb_vals = ','.join(routing.FALLBACK_COLUMNS), tuple(cols[c] for c in routing.FALLBACK_COLUMNS)
                db.execute(f"INSERT OR IGNORE INTO model_claim(task_id,reason,condition_key,segment,status,harness,model,effort,"
                           f"resolved_model,cli_model,launch_args,origin,catalog_version,catalog_sha256,first_batch_id,claimed_at,"
                           f"locked_at,run_id,{fb_names}) VALUES (?,?,?,?,'locked',?,?,?,?,?,?,?,?,?,?,?,?,?,"
                           f"{','.join('?' * len(routing.FALLBACK_COLUMNS))})",
                           (task_id, 'ready', str(t['rev']), seg, val['harness'], val['model'], val['effort'], val['resolved_model'],
                            val['cli_model'], val['launch_args'], val['origin'], val['catalog_version'], val['catalog_sha256'],
                            'ai-' + idem[:24], now, now, new_run, *fb_vals))
                routing.bind_run(db, task_id, t['rev'], new_run)
                route_info = dict(harness=harness or val['harness'], model=model or val['model'], effort=effort or val['effort'])
        if route_info is None and (harness or model or effort):
            route_info = dict(harness=harness, model=model, effort=effort)
        eff_harness, prev_state = harness or (route_info['harness'] if route_info else None), t['state']
        eff_model = model or (route_info['model'] if route_info else None)
        eff_effort = effort or (route_info['effort'] if route_info else None)
        is_rework = (prev_state == 'review'
                     or (prev_state in ('blocked', 'decision') and prior_m['first_started_at'] is not None)
                     or (prev_state == 'ready' and seg in prior_ctx['started_segments'] and not prior_ctx['last_rework_pending']))
        sess_hash = _sha(session_id) if session_id else (t['session'] if prev_state == 'saved' else None)
        handoff_mod.metrics_on_claim(db, t, now, harness=eff_harness, is_rework=is_rework)
        session_key, consumed_pkt = handoff_mod.session_on_claim(
            db, task_id, new_run, idem, now, harness=eff_harness, model=eff_model, effort=eff_effort,
            role=role, substrate=substrate, external_session_id=session_id, handle=term_val, lease_until=now + lease_sec)
        drifted, grow = group_bridge.check_spec_drift(db, task_id) if group_bridge.available(db) else (False, None)
        if drifted:
            warnings.append('group_spec_drifted')
        _update_task(db, 'claim', t, state='running', run_id=new_run, term=term_val, session=sess_hash,
                     baseline=now if prev_state != 'saved' else (t['baseline'] or now), resumed_at=now, signal_at=now,
                     wait_for=None, last_action='ai-claim', last_at=now, check_at=now + lease_sec, next_action='active run',
                     runner='unknown', term_idle=0)
        if seg == 'spec':
            specs.bind(db, t, new_run, now)
        res = dict(run_id=new_run, lease_until=now + lease_sec, route=route_info,
                   actor=dict(harness=eff_harness, model=model, effort=effort, role=role, substrate=substrate))
        if session_key is not None:
            res['session_key'] = session_key
        if consumed_pkt is not None:
            res['handoff_packet_id'] = consumed_pkt
        claim_meta = {'from': prev_state, 'to': 'running', 'seg': seg, 'harness': eff_harness, 'model': model,
                      'effort': effort, 'role': role, 'rework': is_rework}
        if grow is not None:
            res['group'] = dict(group_id=grow['group_id'], group_spec_sha256=grow['group_spec_sha256'])
            claim_meta.update(group_id=grow['group_id'], group_spec_sha256=grow['group_spec_sha256'])
        _op_event(db, idem, task_id, new_run, 'claim', now, fprint, claim_meta, res)
        fresh = _task(db, 'claim', task_id)
        return _envelope('claim', idem, False, task_snapshot(db, fresh, now), res, _hint(fresh), warnings)


# ---------------------------------------------------------------- 4. checkpoint

def _verify_git_commit(op, project, sha):
    try:
        repo = paths.repository(project)
    except ValueError:
        raise OpError(op, 'invalid_repository', 'Configured repository entry is invalid.')
    if repo is None or repo['target_kind'] == 'artifact':
        return False
    try:
        res = merge._git(repo['path'], 'rev-parse', '--verify', '--quiet', sha + '^{commit}')
    except merge.MergeError as exc:
        raise OpError(op, 'git_unavailable', str(exc), exit_code=3)
    _req(res.returncode == 0, op, 'git_head_not_found', 'Commit not found in configured local repository.', detail=dict(git_head=sha))
    return True


def checkpoint(db, params, *, now=None, catalog_path=None):
    """Record progress, verified evidence, lease extension and optional work-scope patch."""
    _req(isinstance(params, dict), 'checkpoint', 'invalid_input', 'params must be an object.')
    now, task_id = _now(now), _check_id('checkpoint', params.get('task_id'), 'task_id')
    expect_rev = _check_int('checkpoint', params.get('expect_rev'), 'expect_rev', 1)
    run_id = _check_id('checkpoint', params.get('run_id'), 'run_id')
    summary = _check_text('checkpoint', params.get('summary'), 200, 'summary')
    lease_sec = _check_int('checkpoint', params.get('extend_lease_sec', DEFAULT_LEASE_SEC), 'extend_lease_sec', 60, 86400)
    idem = _check_idem('checkpoint', params.get('idempotency_key'))
    ev = params.get('evidence')
    if ev is None:
        ev = {}
    _req(isinstance(ev, dict), 'checkpoint', 'invalid_input', 'evidence must be an object.', detail=dict(field='evidence'))
    git_head = ev.get('git_head')
    _req(git_head is None or (isinstance(git_head, str) and HEX_SHA.fullmatch(git_head)),
         'checkpoint', 'invalid_input', 'evidence.git_head must be 7-40 lowercase hex chars.')
    changed = ev.get('changed_files')
    if changed is not None:
        _req(isinstance(changed, list) and len(changed) <= 256, 'checkpoint', 'invalid_input', 'changed_files must be a list <=256.')
        changed = [_check_text('checkpoint', p, 512, 'evidence.changed_files') for p in changed]
    checks = _check_checks('checkpoint', ev)
    scope_patch = _check_scope_obj('checkpoint', params.get('scope_patch'), 'scope_patch')

    fprint = _sha(_canonical(['checkpoint', task_id, expect_rev, run_id, summary,
                              dict(git_head=git_head, changed_files=changed, checks=checks), scope_patch, lease_sec]))
    git_verified, warnings = False, []
    if git_head is not None:
        assert not db.in_transaction, 'git verification must run outside write transaction'
        if _lookup_idem(db, 'checkpoint', idem, fprint) is None:
            pre = db.execute('SELECT project FROM task WHERE id=?', (task_id,)).fetchone()
            if pre is not None:
                git_verified = _verify_git_commit('checkpoint', pre['project'], git_head)
                if not git_verified:
                    warnings.append('git_head_unverified_no_repo')

    with _write_tx(db):
        replay = _lookup_idem(db, 'checkpoint', idem, fprint)
        if replay is not None:
            fresh = _task(db, 'checkpoint', replay[0])
            return _envelope('checkpoint', idem, True, task_snapshot(db, fresh, now), replay[1], _hint(fresh))
        t = _task(db, 'checkpoint', task_id)
        if t['rev'] != expect_rev:
            raise _rev_conflict('checkpoint', task_id, expect_rev, t, dict(run_id=t['run_id']))
        _req(t['state'] == 'running', 'checkpoint', 'run_not_active', 'Task is not in running state.',
             current=_current(t), next_action_hint=_hint(t))
        _req(t['run_id'] == run_id, 'checkpoint', 'run_mismatch', 'run_id does not match active run.',
             current=_current(t), detail=dict(expected_run_id=t['run_id'], actual_run_id=run_id),
             next_action_hint=dict(op='checkpoint', why='retry_with_active_run_id',
                                   suggested_args=dict(task_id=task_id, expect_rev=t['rev'], run_id=t['run_id'])))
        scope_updated = False
        if scope_patch is not None:
            _req(migrate.task_parallel_supported(db), 'checkpoint', 'task_parallel_unavailable', 'scope_patch requires migration 003.')
            patch = dict(scope_patch)
            if 'revision' not in patch:
                srow = db.execute('SELECT revision FROM task_work_scope WHERE task_id=?', (task_id,)).fetchone()
                patch['revision'] = srow[0] if srow else 0
            try:
                scope_updated = store.scope_write(db, t, patch, now) is not None
            except (store.Error, tp_rules.ScopeError) as exc:
                raise OpError('checkpoint', exc.payload['code'] if isinstance(exc, store.Error) else 'scope_invalid', str(exc))
        handoff_mod.metrics_on_checkpoint(db, t, now)
        handoff_mod.session_on_checkpoint(db, task_id, run_id, now, now + lease_sec)
        if group_bridge.available(db):
            drifted, _ = group_bridge.check_spec_drift(db, task_id, run_id=run_id)
            if drifted and 'group_spec_drifted' not in warnings:
                warnings.append('group_spec_drifted')
        _update_task(db, 'checkpoint', t, last_action='ai-checkpoint', last_at=now, check_at=now + lease_sec, signal_at=now, next_action=summary)
        res = dict(run_id=run_id, lease_until=now + lease_sec, git_head=git_head, git_head_verified=git_verified, scope_updated=scope_updated)
        cp_meta = {'from': 'running', 'to': 'running', 'progress': True}
        if checks:
            cp_meta['checks'] = checks[:8]
        _op_event(db, idem, task_id, run_id, 'checkpoint', now, fprint, cp_meta, res)
        fresh = _task(db, 'checkpoint', task_id)
        hint = dict(op='complete', why='continue_checkpoint_or_complete', suggested_args=dict(task_id=task_id, expect_rev=fresh['rev'], run_id=run_id))
        return _envelope('checkpoint', idem, False, task_snapshot(db, fresh, now), res, hint, warnings)


# ---------------------------------------------------------------- 5. complete

def _verify_artifact(project, rel_path):
    scfg = paths.spec_config()
    if scfg['enabled']:
        cfg, root = scfg, scfg['root']
    else:
        try:
            repo = paths.repository(project)
        except ValueError:
            repo = None
        _req(repo is not None, 'complete', 'artifact_outside', 'No configured spec root or repository for artifact verification.')
        cfg, root = dict(roots=dict(repo=repo['path'])), 'repo'
    try:
        return specs.artifact(cfg, root, rel_path)[0]
    except specs.SpecError as exc:
        raise OpError('complete', exc.payload['code'], exc.payload['message'])


def _cascade_children(db, task_id, close_reason, mode, now):
    rows = db.execute("SELECT DISTINCT c.id,c.rev,c.run_id,c.state,c.wait_for FROM unmet u JOIN task c ON c.id=u.child"
                      " WHERE u.parent=? AND c.state!='closed' ORDER BY c.id", (task_id,)).fetchall()
    wait, cascaded = f'parent-closed:{task_id}:{close_reason}', []
    for c in {r['id']: r for r in rows}.values():
        key = _sha(_canonical([c['id'], c['rev'], 'parent-closed', task_id]))
        if c['state'] in ('claiming', 'running', 'saved'):
            db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                       ('dep', key, c['id'], c['run_id'], 'parent-closed-while-active', now, now, wait))
        elif c['state'] == 'blocked' and (c['wait_for'] or '').startswith('parent-closed:'):
            other = c['wait_for'] if _parked_re().fullmatch(c['wait_for']) else 'parent-closed:?'
            db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                       ('dep', key, c['id'], c['run_id'], 'parent-closed-while-parked', now, now, f'{wait} parked-by {other}'))
        elif c['state'] == 'waiting' and mode == 'ready':
            child_before = db.execute('SELECT * FROM task WHERE id=?', (c['id'],)).fetchone()
            st = deps.unlink_parent(db, c['id'], task_id, wait, now)
            db.execute('UPDATE task SET ui_rev=ui_rev+1 WHERE id=?', (c['id'],))
            if st == 'ready':
                if child_before is not None:
                    handoff_mod.metrics_on_child_transition(db, child_before, 'ready', now)
                _item_event(db, c['id'], c['run_id'], 'ai_unlocked', now, dict(m={'from': 'waiting', 'to': 'ready', 'by': task_id}))
            cascaded.append(dict(task_id=c['id'], state=st))
        elif c['state'] == 'waiting':
            child_before = db.execute('SELECT * FROM task WHERE id=?', (c['id'],)).fetchone()
            db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                       ('dep', key, c['id'], c['run_id'], 'child-blocked-parent-closed', now, now, wait))
            db.execute("UPDATE task SET state='blocked',wait_for=?,last_at=?,last_action='parent-closed',check_at=?,"
                       "next_action='待核對：前置已關閉（unlink 或 close）',rev=rev+1,ui_rev=ui_rev+1 WHERE id=? AND rev=?",
                       (wait, now, now, c['id'], c['rev']))
            if child_before is not None:
                handoff_mod.metrics_on_child_transition(db, child_before, 'blocked', now)
            cascaded.append(dict(task_id=c['id'], state='blocked'))
    return cascaded


def complete(db, params, *, now=None, catalog_path=None):
    """Complete a phase or close a task with typed offline-verified evidence and child unlocking."""
    _req(isinstance(params, dict), 'complete', 'invalid_input', 'params must be an object.')
    now, task_id = _now(now), _check_id('complete', params.get('task_id'), 'task_id')
    expect_rev = _check_int('complete', params.get('expect_rev'), 'expect_rev', 1)
    run_id = _check_id('complete', params['run_id'], 'run_id') if params.get('run_id') is not None else None
    outcome = params.get('outcome')
    _req(outcome in OUTCOMES, 'complete', 'invalid_input', 'Unsupported outcome.', detail=dict(field='outcome'))
    ev = params.get('evidence')
    if ev is None:
        ev = {}
    _req(isinstance(ev, dict), 'complete', 'invalid_input', 'evidence must be an object.', detail=dict(field='evidence'))
    close_reason, cascade = params.get('close_reason'), params.get('cascade_children')
    _req(close_reason is None or close_reason in all_close_reasons(), 'complete', 'invalid_input', 'Unsupported close_reason.')
    _req(cascade is None or cascade in ('blocked', 'ready'), 'complete', 'invalid_input', 'cascade_children must be blocked or ready.')
    idem = _check_idem('complete', params.get('idempotency_key'))

    commit_sha = ev.get('commit_sha')
    merge_sha = ev['merge_sha'] if ev.get('merge_sha') is not None else (commit_sha if outcome == 'merged' else None)
    branch = ev.get('branch', 'main')
    _req(isinstance(branch, str), 'complete', 'invalid_input', 'evidence.branch must be a string.')
    branch = _check_text('complete', branch, 128, 'evidence.branch')
    shared = bool(ev.get('shared_receipt', False))
    artifact_path = _check_text('complete', ev['artifact_path'], 1024, 'evidence.artifact_path') if ev.get('artifact_path') is not None else None
    reason = _check_text('complete', ev['reason'], 200, 'evidence.reason') if ev.get('reason') is not None else None
    _req(commit_sha is None or (isinstance(commit_sha, str) and HEX_SHA.fullmatch(commit_sha)), 'complete', 'invalid_input', 'Invalid commit_sha.')
    if outcome == 'merged':
        _req(isinstance(merge_sha, str) and HEX_SHA.fullmatch(merge_sha), 'complete', 'invalid_input', 'merged requires 7-40 hex merge_sha.')
        _req(branch == 'main', 'complete', 'invalid_input', 'merged branch must be main.')
        _req(not shared or reason, 'complete', 'invalid_input', 'shared_receipt requires evidence.reason.')
    _check_checks('complete', ev)

    fprint = _sha(_canonical(['complete', task_id, expect_rev, run_id, outcome,
                              dict(commit_sha=commit_sha, merge_sha=merge_sha, branch=branch, shared_receipt=shared,
                                   artifact_path=artifact_path, reason=reason), close_reason, cascade]))
    artifact_sha, warnings = None, []
    if _lookup_idem(db, 'complete', idem, fprint) is None:
        pre = db.execute('SELECT project,state FROM task WHERE id=?', (task_id,)).fetchone()
        if pre is not None and pre['state'] != 'closed':
            if outcome == 'merged':
                assert not db.in_transaction, 'verify_merge must run outside write transaction'
                try:
                    merge.verify_merge(pre['project'], merge_sha)
                except merge.MergeError as exc:
                    raise OpError('complete', exc.code or 'merge_refused', str(exc))
            elif outcome == 'review' and commit_sha is not None:
                assert not db.in_transaction, 'git verification must run outside write transaction'
                if not _verify_git_commit('complete', pre['project'], commit_sha):
                    warnings.append('commit_sha_unverified_no_repo')
            if artifact_path is not None:
                artifact_sha = _verify_artifact(pre['project'], artifact_path)

    with _write_tx(db):
        replay = _lookup_idem(db, 'complete', idem, fprint)
        if replay is not None:
            fresh = _task(db, 'complete', replay[0])
            return _envelope('complete', idem, True, task_snapshot(db, fresh, now), replay[1], _hint(fresh))
        t = _task(db, 'complete', task_id)
        if t['rev'] != expect_rev:
            raise _rev_conflict('complete', task_id, expect_rev, t, dict(run_id=t['run_id'], outcome=outcome))
        _req(t['state'] != 'closed', 'complete', 'task_closed', 'Task is already closed.', current=_current(t))
        eff_run = t['run_id'] if run_id is None else run_id
        _req(outcome not in ('review', 'merged') or eff_run == t['run_id'], 'complete', 'run_mismatch',
             'run_id does not match active run.', current=_current(t))

        prev, seg = t['state'], t['segment'] or 'dev'
        unlocked, cascaded, ms_written, new_state, new_seg, is_rework = [], [], [], prev, seg, False
        clear = dict(term=None, session=None, runner='unknown', term_idle=0)

        if outcome == 'review':
            _req(prev in ('running', 'saved'), 'complete', 'state_invalid', 'review requires running or saved.', current=_current(t))
            mk = 'PLAN-READY' if seg == 'spec' else ('READY-LOCAL' if commit_sha else 'DONE')
            mev = commit_sha or (f'sha256:{artifact_sha[:12]}' if artifact_sha else (reason or 'ai-complete'))
            unlocked, ms_written, new_state = _record_milestone(db, 'complete', task_id, mk, eff_run, now, mev), [mk], 'review'
            _update_task(db, 'complete', t, state='review', wait_for=None, last_action='ai-complete', last_at=now, check_at=now,
                         next_action='awaiting review', **clear)
        elif outcome == 'changes_requested':
            _req(prev in ('review', 'running'), 'complete', 'state_invalid', 'changes_requested requires review or running.', current=_current(t))
            new_state, is_rework = 'ready', True
            _update_task(db, 'complete', t, state='ready', wait_for=None, last_action='ai-changes-requested', last_at=now,
                         check_at=now, next_action=reason or 'changes requested', **clear)
        elif outcome == 'advance':
            to_seg = NEXT_SEGMENT.get(seg)
            _req(prev == 'review' and to_seg is not None, 'complete', 'advance_invalid', 'advance requires review in spec or dev.', current=_current(t))
            _req(task_id not in _open_gates(db) and not (seg == 'spec' and specs.pending(db, task_id, t['run_id'])),
                 'complete', 'gate_open', 'Spec gate or delivery pending.', current=_current(t))
            if seg == 'spec':
                unlocked = _record_milestone(db, 'complete', task_id, 'PLAN-READY', t['run_id'], now,
                                             f'sha256:{artifact_sha[:12]}' if artifact_sha else 'ai-advance')
                ms_written = ['PLAN-READY']
            new_state, new_seg = 'ready', to_seg
            _update_task(db, 'complete', t, state='ready', segment=to_seg, wait_for=None, last_action='segment-advance',
                         last_at=now, check_at=now, next_action='ready for ' + to_seg, handoff_ref=None, handoff_hash=None, **clear)
        elif outcome == 'merged':
            _req(prev in MERGE_STATES, 'complete', 'state_invalid', f"Cannot record merge in state '{prev}'.", current=_current(t))
            if shared:
                ev_key, ev_ref = f'shared:{merge_sha}:{task_id}', f"shared-receipt (first holder: {_merge_holder(db, merge_sha) or 'none'}): {reason}"
            else:
                _req(not _merge_holder(db, merge_sha), 'complete', 'receipt_reused', 'Merge SHA already used by another task.')
                ev_key, ev_ref = merge_sha, ('merge-receipt: ' + reason) if reason else 'merge-receipt'
            _req(db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                            ('merge', ev_key, task_id, eff_run, 'merged', now, now, ev_ref)).rowcount == 1,
                 'complete', 'receipt_reused', 'Merge receipt already used.')
            unlocked, ms_written, new_state = _record_milestone(db, 'complete', task_id, 'MERGED', eff_run, now, merge_sha), ['MERGED'], 'closed'
            _update_task(db, 'complete', t, state='closed', wait_for=None, last_action='ai-complete', last_at=now, check_at=now,
                         next_action='closed (merged)', **clear)
        else:  # spec_approved | closed
            try:
                repo = paths.repository(t['project'])
            except ValueError:
                repo = dict(target_kind='invalid')
            git = repo is not None and repo['target_kind'] != 'artifact'
            eff_r = 'spec-approved' if outcome == 'spec_approved' else (close_reason or ('merged-elsewhere' if not git else None))
            _req(eff_r is not None, 'complete', 'close_reason_required', 'Configured git repo requires close_reason or outcome=merged.')
            _req(not (git and eff_r == 'merged-elsewhere'), 'complete', 'use_merged_required', 'Project has git repo; use outcome=merged.')
            _req(eff_r != 'spec-approved' or deps.derive(db, t)[0] == 'SPEC-READY', 'complete', 'invalid_input', 'spec-approved needs a spec parent.')
            owner_reasons = ('owner-decided', *paths.legacy_close_reasons())
            merged_flag = eff_r == 'merged-elsewhere' or (eff_r in owner_reasons and not git)
            if eff_r == 'spec-approved' and cascade is None:
                m_kids = [r[0] for r in db.execute("SELECT DISTINCT c.id FROM unmet u JOIN task c ON c.id=u.child WHERE u.parent=? "
                                                   "AND c.state!='closed' AND u.needs='MERGED' ORDER BY c.id", (task_id,))]
                _req(not m_kids, 'complete', 'child_dep_needs_mismatch', 'Children wait on MERGED; pass cascade_children.', detail=dict(children=m_kids))
            mev = f'sha256:{artifact_sha[:12]}' if artifact_sha else (reason or eff_r)
            for mk in (('MERGED',) if merged_flag else ('SPEC-READY', 'PLAN-READY') if eff_r == 'spec-approved' else ()):
                unlocked.extend(_record_milestone(db, 'complete', task_id, mk, t['run_id'], now, mev))
                ms_written.append(mk)
            if not merged_flag and not (eff_r == 'spec-approved' and cascade is None):
                cascaded = _cascade_children(db, task_id, eff_r, cascade or 'blocked', now)
            new_state = 'closed'
            _update_task(db, 'complete', t, state='closed', wait_for=None, last_action='ai-complete', last_at=now, check_at=now,
                         next_action=f'closed ({eff_r})', **clear)

        milestones.retire_open_cards(db, task_id, prev_state=prev, new_state=new_state, now=now)
        handoff_mod.metrics_on_complete(db, t, new_state, now, is_rework=is_rework)
        handoff_mod.session_on_end(db, task_id, 'closed' if new_state == 'closed' else 'completed', now)
        res = dict(outcome=outcome, milestones=ms_written, unlocked=sorted(set(unlocked)), cascaded=cascaded, artifact_sha256=artifact_sha)
        gp = group_bridge.group_progress(db, task_id, handoff_mod.read_metrics, now)
        if gp is not None:
            res['group_progress'] = gp
        _op_event(db, idem, task_id, eff_run, 'complete', now, fprint,
                  {'from': prev, 'to': new_state, 'seg': new_seg, 'outcome': outcome, 'rework': is_rework}, res)
        fresh = _task(db, 'complete', task_id)
        if res['unlocked']:
            cid = res['unlocked'][0]
            hint = dict(op='claim', why='claim_unlocked_child', suggested_args=dict(task_id=cid, expect_rev=_task(db, 'complete', cid)['rev']))
        else:
            hint = _hint(fresh)
        return _envelope('complete', idem, False, task_snapshot(db, fresh, now), res, hint, warnings)


# ---------------------------------------------------------------- 6. block

def block(db, params, *, now=None, catalog_path=None):
    """Structured blocked / waiting / decision transition, releasing any active slot/handle."""
    _req(isinstance(params, dict), 'block', 'invalid_input', 'params must be an object.')
    now, task_id = _now(now), _check_id('block', params.get('task_id'), 'task_id')
    expect_rev = _check_int('block', params.get('expect_rev'), 'expect_rev', 1)
    kind = params.get('kind')
    _req(kind in ('blocked', 'waiting', 'decision'), 'block', 'invalid_input', 'kind must be blocked, waiting or decision.')
    reason_code = _check_id('block', params.get('reason_code'), 'reason_code', REASON_CODE)
    summary = _check_text('block', params.get('summary'), 200, 'summary')
    wait_for = _check_text('block', params['wait_for'], 200, 'wait_for') if params.get('wait_for') is not None else None
    _req(not (wait_for and wait_for.startswith('parent-closed:')), 'block', 'invalid_input', 'wait_for prefix parent-closed: is reserved.')
    idem, card_spec = _check_idem('block', params.get('idempotency_key')), None
    if kind == 'decision':
        dec = params.get('decision')
        _req(isinstance(dec, dict), 'block', 'invalid_input', 'decision object required when kind=decision.')
        q = _check_text('block', dec.get('question'), 200, 'decision.question')
        opts = dec.get('options')
        _req(isinstance(opts, list) and 2 <= len(opts) <= 8, 'block', 'invalid_input', 'decision.options must have 2..8 items.')
        norm_opts = [_check_text('block', o, 64, 'decision.options') for o in opts]
        _req(len(set(norm_opts)) == len(norm_opts), 'block', 'invalid_input', 'decision.options must be distinct.')
        advice = dec.get('advice', norm_opts[0])
        fallback = dec.get('fallback', advice)
        _req(advice in norm_opts and fallback in norm_opts, 'block', 'invalid_input', 'advice/fallback must be in options.')
        due_sec = _check_int('block', dec.get('due_sec', DEFAULT_CARD_DUE_SEC), 'decision.due_sec', 60, 604800)
        cid = _check_id('block', dec['card_id'], 'decision.card_id') if dec.get('card_id') is not None else ('card-' + _sha(_canonical([idem, task_id]))[:12])
        card_spec = dict(card_id=cid, scope=_check_id('block', dec.get('scope', reason_code), 'decision.scope', REASON_CODE),
                         question=q, options=norm_opts, advice=advice, fallback=fallback, due_sec=due_sec)

    fprint = _sha(_canonical(['block', task_id, expect_rev, kind, reason_code, summary, wait_for, card_spec]))
    with _write_tx(db):
        replay = _lookup_idem(db, 'block', idem, fprint)
        if replay is not None:
            fresh = _task(db, 'block', replay[0])
            hint = dict(op='card-reply', why='await_owner_decision', suggested_args=dict(card=replay[1]['card_id'])) if replay[1].get('card_id') else _hint(fresh)
            return _envelope('block', idem, True, task_snapshot(db, fresh, now), replay[1], hint)
        t = _task(db, 'block', task_id)
        if t['rev'] != expect_rev:
            raise _rev_conflict('block', task_id, expect_rev, t)
        _req(t['state'] != 'closed', 'block', 'task_closed', 'Task is already closed.', current=_current(t))
        _req(t['state'] != 'draft' and not (kind == 'decision' and t['state'] == 'decision'),
             'block', 'state_invalid', f"Cannot transition from '{t['state']}' to '{kind}'.", current=_current(t))
        if kind == 'waiting':
            _check_waiting_unmet(db, 'block', task_id, _current(t))
        card_id = None
        if card_spec is not None:
            card_id = card_spec['card_id']
            try:
                db.execute("INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)"
                           " VALUES (?,?,?,?,?,?,?,?,'open',?)",
                           (card_id, task_id, card_spec['scope'], card_spec['question'],
                            json.dumps(card_spec['options'], ensure_ascii=False), card_spec['advice'],
                            summary, card_spec['fallback'], now + card_spec['due_sec']))
            except sqlite3.IntegrityError:
                raise OpError('block', 'card_exists', f'Card id already exists: {card_id}', exit_code=5)
        prev = t['state']
        eff_wait = wait_for or ('owner' if kind == 'decision' else 'dependency' if kind == 'waiting' else reason_code)
        check_at = (now + card_spec['due_sec']) if card_spec else (_next_nine(now) if kind == 'blocked' else now)
        handoff_mod.metrics_on_block(db, t, kind, now)
        handoff_mod.session_on_end(db, task_id, 'blocked', now)
        _update_task(db, 'block', t, state=kind, term=None, session=None, runner='unknown', term_idle=0,
                     wait_for=eff_wait, last_action='ai-block', last_at=now, check_at=check_at, next_action=summary)
        milestones.retire_open_cards(db, task_id, prev_state=prev, new_state=kind, now=now)
        res = dict(kind=kind, reason_code=reason_code, wait_for=eff_wait, card_id=card_id)
        gp = group_bridge.group_progress(db, task_id, handoff_mod.read_metrics, now)
        if gp is not None:
            res['group_progress'] = gp
        _op_event(db, idem, task_id, t['run_id'], 'block', now, fprint, {'from': prev, 'to': kind, 'reason_code': reason_code}, res)
        fresh = _task(db, 'block', task_id)
        hint = (dict(op='card-reply', why='await_owner_decision', suggested_args=dict(card=card_id)) if card_id
                else dict(op='next', why='resolve_blocker_or_pick_next', suggested_args=dict(project=fresh['project'])))
        return _envelope('block', idem, False, task_snapshot(db, fresh, now), res, hint)


# ---------------------------------------------------------------- 7. handoff (tt.handoff.v1)

def _wrap_handoff_err(exc):
    return OpError('handoff', exc.code, exc.message, exit_code=exc.exit_code, retryable=exc.retryable,
                   current=exc.current, detail=exc.detail, next_action_hint=exc.next_action_hint)


def handoff(db, params, *, now=None, catalog_path=None):
    """Create, inspect, list, or render tt.handoff.v1 Portable Handoff Packets (requires 005_ai_native_harness)."""
    _req(isinstance(params, dict), 'handoff', 'invalid_input', 'params must be an object.')
    now = _now(now)
    action = params.get('action', 'create')
    _req(action in ('create', 'show', 'list', 'render'), 'handoff', 'invalid_input',
         'action must be create, show, list or render.', detail=dict(field='action'))
    _req(migrate.ai_native_supported(db), 'handoff', 'ai_native_unavailable',
         'Handoff packets require migration 005 (track migrate --ai-native).')

    try:
        if action == 'show':
            with _read_tx(db):
                pkt, meta = handoff_mod.get_packet(db, params.get('packet_id'))
                trow = db.execute('SELECT * FROM task WHERE id=?', (pkt['task']['id'],)).fetchone()
                snap = task_snapshot(db, trow, now) if trow else None
                res = dict(packet_id=pkt['packet_id'], packet_sha256=pkt['packet_sha256'], packet=pkt, **meta)
                return _envelope('handoff', None, False, snap, res, _hint(trow) if trow else None)
        if action == 'list':
            with _read_tx(db):
                items = handoff_mod.list_packets(db, task_id=params.get('task_id'),
                                                 group_id=params.get('group_id') or params.get('group'),
                                                 limit=params.get('limit', 20))
                return _envelope('handoff', None, False, None, dict(packets=items, count=len(items)),
                                 dict(op='handoff', why='inspect_or_render_packet',
                                      suggested_args=dict(action='show', packet_id=items[0]['packet_id'])) if items else None)
        if action == 'render':
            fmt = params.get('format', 'json')
            with _read_tx(db):
                pkt, meta = handoff_mod.get_packet(db, params.get('packet_id'))
                content = handoff_mod.render_packet(pkt, fmt)
                trow = db.execute('SELECT * FROM task WHERE id=?', (pkt['task']['id'],)).fetchone()
                snap = task_snapshot(db, trow, now) if trow else None
                res = dict(packet_id=pkt['packet_id'], format=fmt, packet_sha256=pkt['packet_sha256'],
                           content=content, packet=pkt, **meta)
                return _envelope('handoff', None, False, snap, res, _hint(trow) if trow else None)

        # action == 'create'
        idem = _check_idem('handoff', params.get('idempotency_key'))
        parsed = handoff_mod.parse_create_params(params)
        fprint = _sha(_canonical(['handoff', parsed]))
        git_ctx, artifacts, ext_warnings = None, [], []
        if _lookup_idem(db, 'handoff', idem, fprint) is None:
            git_ctx, artifacts, ext_warnings = handoff_mod.prepare_external_io(db, parsed)

        with _write_tx(db):
            replay = _lookup_idem(db, 'handoff', idem, fprint)
            if replay is not None:
                fresh = _task(db, 'handoff', replay[0])
                pkt, _ = handoff_mod.get_packet(db, replay[1]['packet_id'])
                return _envelope('handoff', idem, True, task_snapshot(db, fresh, now),
                                 dict(replay[1], packet=pkt), _hint(fresh))
            t = _task(db, 'handoff', parsed['task_id'])
            if t['rev'] != parsed['expect_rev']:
                raise _rev_conflict('handoff', parsed['task_id'], parsed['expect_rev'], t, dict(run_id=t['run_id']))
            packet, warnings, ev_meta = handoff_mod.build_and_store(
                db, t, parsed, idem=idem, now=now, git_ctx=git_ctx, artifacts=artifacts,
                ext_warnings=ext_warnings, update_task_fn=lambda **kw: _update_task(db, 'handoff', t, **kw))
            pkt_bytes = len(_canonical(packet).encode('utf-8'))
            compact_res = dict(packet_id=packet['packet_id'], packet_sha256=packet['packet_sha256'],
                               parent_packet_id=packet['parent_packet_id'], bytes=pkt_bytes, dispatch=parsed['dispatch'])
            _op_event(db, idem, t['id'], packet['task']['run_id'], 'handoff', now, fprint, ev_meta, compact_res)
            fresh = _task(db, 'handoff', parsed['task_id'])
            res = dict(compact_res, packet=packet)
            hint = dict(op='handoff', why='render_or_deliver_handoff',
                        suggested_args=dict(action='render', packet_id=packet['packet_id'], format='prompt'))
            return _envelope('handoff', idem, False, task_snapshot(db, fresh, now), res, hint, warnings)
    except handoff_mod.HandoffError as exc:
        raise _wrap_handoff_err(exc)


OPS = dict(intake=intake, next=next, claim=claim_task, checkpoint=checkpoint, handoff=handoff, complete=complete, block=block)


def dispatch_op(db, op, params=None, *, now=None, catalog_path=None):
    """Single dispatch entry shared by ai_cli, track rpc, and future MCP server."""
    if not (isinstance(op, str) and op in OPS):
        raise OpError('rpc', 'unknown_op', 'Unsupported AI-Native operation.', detail=dict(supported=sorted(OPS)))
    return OPS[op](db, {} if params is None else params, now=now, catalog_path=catalog_path)
