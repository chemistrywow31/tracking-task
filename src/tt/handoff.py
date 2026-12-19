"""Portable Handoff Packet (tt.handoff.v1), harness_task_metrics O(1) store, and harness_session helpers.

Implements packet creation/query/render (json|prompt|md), offline read-only Git context collection
(strictly outside BEGIN IMMEDIATE), O_NOFOLLOW artifact reading, 4 KiB strict budget compaction,
packet_sha256 verification, explicit not_run checks, high/advisory findings separation, and
full-field secret scanning via store.scan().
"""
from tt import compat
import errno
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import unicodedata

from . import group_bridge, merge, metrics as req_metrics, migrate, paths
from .ui import store

SCHEMA = 'tt.handoff.v1'
MAX_PACKET_BYTES = 4096
MAX_ARTIFACT_BYTES = 1024 * 1024
STALL_THRESHOLD_SEC = 1200

TRANSITIONS = ('stay', 'saved', 'review', 'ready')
DISPATCH_MODES = ('false', 'propose', 'auto')
FORMATS = ('json', 'prompt', 'md')
SEVERITIES = ('high', 'advisory')

IDENTIFIER = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}')
HARNESS_ID = re.compile(r'[a-z][a-z0-9-]{0,63}')
MODEL_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]{0,127}')
EFFORT_ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}')
ROLE_ID = re.compile(r'[a-zA-Z][a-zA-Z0-9._-]{0,63}')
KIND_ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}')
HEX64 = re.compile(r'[a-f0-9]{64}')

FROM_KEYS = frozenset(('harness', 'model', 'effort', 'role', 'session_key'))
OPEN_ITEM_KEYS = frozenset(('blockers', 'decisions_needed', 'known_risks'))
EVIDENCE_KEYS = frozenset(('verified_checks', 'checks', 'not_run', 'findings', 'artifacts'))
NOT_RUN_KEYS = frozenset(('check', 'name', 'kind', 'cmd', 'reason'))
FINDING_KEYS = frozenset(('summary', 'code', 'ref', 'path'))
FINDING_LIST_KEYS = FINDING_KEYS | frozenset(('severity',))
ARTIFACT_KEYS = frozenset(('kind', 'path', 'sha256'))
NEXT_INSTR_KEYS = frozenset(('objective', 'constraints', 'completion_op'))
COMPLETION_OP_KEYS = frozenset(('op', 'args'))

AI_ACTIONS = frozenset((
    'ai-intake', 'ai-claim', 'ai-checkpoint', 'ai-handoff', 'ai-complete',
    'ai-block', 'ai-changes-requested', 'segment-advance', '前置齊備', 'parent-closed',
))
_LEGACY_TO = {
    'receipt': 'running', 'implicit-receipt': 'running', 'implicit-start': 'running',
    'DONE': 'review', 'PLAN-READY': 'review', 'READY-LOCAL': 'review',
    'SAVED': 'saved', 'BLOCKED': 'blocked', 'merged': 'closed', 'closed': 'closed',
}


class HandoffError(Exception):
    """Structured error converted to core_ops.OpError by core_ops."""
    def __init__(self, code, message, *, exit_code=4, retryable=False, current=None,
                 detail=None, next_action_hint=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.exit_code = exit_code
        self.retryable = retryable
        self.current = current
        self.detail = dict(detail or {})
        self.next_action_hint = next_action_hint


def _canonical(v):
    return json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def _sha(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _has_table(db, name):
    try:
        return db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone() is not None
    except sqlite3.Error:
        return False


def _req(cond, code, msg, **kw):
    if not cond:
        raise HandoffError(code, msg, **kw)


def _bad_ctrl(text, *, allow_newlines=False):
    for ch in text:
        if unicodedata.category(ch) == 'Cc' and not (allow_newlines and ch in ('\n', '\t')):
            return True
    return False


def _check_id(val, field, pat=IDENTIFIER):
    _req(isinstance(val, str), 'invalid_input', f'{field} must be a string.', detail=dict(field=field))
    stripped = val.strip()
    _req(len(stripped) <= 4096, 'invalid_input', f'{field} exceeds maximum length.', detail=dict(field=field))
    _req(not store.scan(stripped), 'sensitive_input', f'{field} contains sensitive data.', detail=dict(field=field))
    _req(bool(pat.fullmatch(val)), 'invalid_input', f'{field} has invalid format.', detail=dict(field=field))
    return val


def _check_text(val, limit, field, *, allow_newlines=False):
    _req(isinstance(val, str), 'invalid_input', f'{field} must be a string.', detail=dict(field=field))
    val = val.strip()
    if 1 <= len(val) <= max(limit, 4096):
        _req(not store.scan(val), 'sensitive_input', f'{field} contains sensitive data.', detail=dict(field=field))
    _req(1 <= len(val) <= limit and not _bad_ctrl(val, allow_newlines=allow_newlines),
         'invalid_input', f'{field} must be 1..{limit} printable chars.', detail=dict(field=field))
    return val


# ---------------------------------------------------------------- harness_task_metrics (O(1) + fallback)

def _parse_event_meta(row):
    src, kind, ref = row['source'], row['kind'], row['evidence_ref'] or ''
    if src in ('ai-op', 'ai-op-item'):
        try:
            data = json.loads(ref)
        except ValueError:
            return {}
        return data.get('m') if isinstance(data, dict) and isinstance(data.get('m'), dict) else {}
    if kind in _LEGACY_TO:
        to = _LEGACY_TO[kind]
        return {'to': to, 'legacy_start': to == 'running'}
    if kind == 'progress':
        return {'progress': True}
    if kind == 'segment-advance':
        return {'from': 'review', 'to': 'ready'}
    if kind == 'set-state' and '->' in ref:
        old_s, _, new_s = ref.split(':', 1)[0].partition('->')
        return {'from': old_s.strip(), 'to': new_s.strip()}
    if kind == 'child-blocked-parent-closed':
        return {'from': 'waiting', 'to': 'blocked'}
    return {}


def _settle_running(row, at):
    if row['active_cursor_at'] is not None:
        row['active_sec'] += max(0, at - row['active_cursor_at'])
        row['active_cursor_at'] = max(row['active_cursor_at'], at)
    else:
        row['active_cursor_at'] = at
    if row['last_progress_at'] is not None:
        gap = max(0, at - row['last_progress_at'])
        if gap > STALL_THRESHOLD_SEC:
            row['stall_sec'] += gap - STALL_THRESHOLD_SEC
        row['last_progress_at'] = max(row['last_progress_at'], at)
    else:
        row['last_progress_at'] = at


def _leave_state(row, state, at):
    if state == 'running':
        _settle_running(row, at)
    elif state == 'ready':
        row['queue_wait_sec'] += max(0, at - row['last_state_at'])
    elif state in ('blocked', 'decision'):
        row['blocked_sec'] += max(0, at - row['last_state_at'])
    elif state == 'saved':
        row['stall_sec'] += max(0, at - row['last_state_at'])


def metrics_live_view(row, state, now):
    """Project a harness_task_metrics row to the tt.ai.v1 / tt.handoff.v1 metrics dict with live deltas."""
    active = int(row['active_sec'])
    qwait = int(row['queue_wait_sec'])
    blocked = int(row['blocked_sec'])
    stall = int(row['stall_sec'])
    if state == 'running':
        if row['active_cursor_at'] is not None:
            active += max(0, now - int(row['active_cursor_at']))
        if row['last_progress_at'] is not None:
            gap = max(0, now - int(row['last_progress_at']))
            if gap > STALL_THRESHOLD_SEC:
                stall += gap - STALL_THRESHOLD_SEC
    elif state == 'ready':
        qwait += max(0, now - int(row['last_state_at']))
    elif state in ('blocked', 'decision'):
        blocked += max(0, now - int(row['last_state_at']))
    elif state == 'saved':
        stall += max(0, now - int(row['last_state_at']))
    try:
        used = json.loads(row['harnesses_used_json']) if isinstance(row.get('harnesses_used_json'), str) else list(row.get('harnesses_used') or [])
    except ValueError:
        used = []
    comp = row.get('completed_at')
    return dict(
        created_at=int(row['created_at']),
        first_started_at=row.get('first_started_at'),
        closed_at=comp,
        completed_at=comp,
        queue_wait_sec=qwait,
        active_sec=active,
        blocked_sec=blocked,
        stall_sec=stall,
        rework_count=int(row['rework_count']),
        handoff_count=int(row['handoff_count']),
        harness_runs=int(row['harness_run_count']),
        harness_switches=int(row['harness_switch_count']),
        harnesses_used=used,
    )


def derive_metrics_row(db, t, now):
    """Derive a persisted-form harness_task_metrics row + rework context from task + events."""
    events = db.execute(
        'SELECT source,kind,run_id,happened_at,evidence_ref FROM event WHERE task_id=? ORDER BY happened_at ASC,rowid ASC',
        (t['id'],),
    ).fetchall()
    stamps = [e['happened_at'] for e in events if e['happened_at'] and e['happened_at'] > 0]
    if t['baseline'] and t['baseline'] > 0:
        stamps.append(t['baseline'])
    created_at = min(stamps) if stamps else (t['last_at'] or now)

    row = dict(
        task_id=t['id'], created_at=created_at, first_started_at=None, last_started_at=None,
        active_cursor_at=None, last_state_at=created_at, last_progress_at=None, completed_at=None,
        active_sec=0, queue_wait_sec=0, blocked_sec=0, stall_sec=0,
        rework_count=0, handoff_count=0, harness_run_count=0, harness_switch_count=0,
        last_harness=None, harnesses_used_json='[]', updated_at=created_at,
    )
    cur_state, harnesses_used, started_segments, last_rework_pending = None, [], set(), False

    for e in events:
        at, m = e['happened_at'] or created_at, _parse_event_meta(e)
        row['updated_at'] = max(row['updated_at'], at)
        if not m:
            if e['kind'] == 'add' and cur_state is None:
                cur_state, row['last_state_at'] = 'ready', at
            continue
        if m.get('handoff'):
            row['handoff_count'] += 1
        if m.get('progress') and cur_state == 'running':
            _settle_running(row, at)
            continue
        to_state = m.get('to')
        if not to_state:
            continue
        if cur_state is None and m.get('from'):
            cur_state, row['last_state_at'] = m['from'], created_at
        if cur_state is not None and to_state != cur_state:
            _leave_state(row, cur_state, at)
        elif cur_state == 'running' and to_state == 'running':
            _settle_running(row, at)
        if to_state == 'running':
            row['first_started_at'] = row['first_started_at'] or at
            row['last_started_at'] = at
            row['active_cursor_at'] = at
            row['last_progress_at'] = at
            if e['kind'] == 'ai_claim' or m.get('legacy_start'):
                row['harness_run_count'] += 1
                h = m.get('harness')
                if isinstance(h, str) and h:
                    if row['last_harness'] is not None and h != row['last_harness']:
                        row['harness_switch_count'] += 1
                    row['last_harness'] = h
                    if h not in harnesses_used:
                        harnesses_used.append(h)
                if m.get('seg'):
                    started_segments.add(m['seg'])
        if to_state == 'closed':
            row['completed_at'] = at
        if m.get('rework'):
            row['rework_count'] += 1
            last_rework_pending = (m.get('outcome') == 'changes_requested')
        elif to_state == 'running':
            last_rework_pending = False
        cur_state, row['last_state_at'] = to_state, at

    actual = t['state']
    if cur_state is None:
        cur_state = actual
        row['last_state_at'] = t['last_at'] or created_at
        if cur_state == 'running':
            row['first_started_at'] = t['baseline'] if t['baseline'] > 0 else created_at
            row['last_started_at'] = row['last_state_at']
            row['active_cursor_at'] = row['last_progress_at'] = row['last_state_at']
        elif cur_state == 'closed':
            row['completed_at'] = row['last_state_at']
    elif cur_state != actual:
        at = max(row['last_state_at'], t['last_at'] or row['last_state_at'])
        _leave_state(row, cur_state, at)
        cur_state, row['last_state_at'] = actual, at
        if actual == 'running':
            row['first_started_at'] = row['first_started_at'] or at
            row['last_started_at'] = at
            row['active_cursor_at'] = row['last_progress_at'] = at
        elif actual == 'closed' and row['completed_at'] is None:
            row['completed_at'] = at

    row['harnesses_used_json'] = _canonical(harnesses_used)
    return row, dict(started_segments=started_segments, last_rework_pending=last_rework_pending)


def _stored_metrics_row(db, t):
    if not _has_table(db, 'harness_task_metrics'):
        return None
    rec = db.execute('SELECT * FROM harness_task_metrics WHERE task_id=?', (t['id'],)).fetchone()
    if rec is None:
        return None
    row = dict(rec)
    if t['state'] == 'closed' and row['completed_at'] is None:
        return None
    if t['state'] == 'running' and row['active_cursor_at'] is None:
        return None
    if (t['last_at'] or 0) > row['updated_at'] and t['last_action'] not in AI_ACTIONS:
        return None
    return row


def read_metrics(db, t, now):
    """O(1) read from harness_task_metrics when installed & consistent, else derive from events."""
    row = _stored_metrics_row(db, t)
    if row is not None:
        return metrics_live_view(row, t['state'], now)
    derived, _ = derive_metrics_row(db, t, now)
    return metrics_live_view(derived, t['state'], now)


def _upsert_metrics_row(db, row):
    db.execute(
        'INSERT INTO harness_task_metrics('
        'task_id,created_at,first_started_at,last_started_at,active_cursor_at,last_state_at,'
        'last_progress_at,completed_at,active_sec,queue_wait_sec,blocked_sec,stall_sec,'
        'rework_count,handoff_count,harness_run_count,harness_switch_count,last_harness,'
        'harnesses_used_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        ' ON CONFLICT(task_id) DO UPDATE SET '
        'first_started_at=excluded.first_started_at,last_started_at=excluded.last_started_at,'
        'active_cursor_at=excluded.active_cursor_at,last_state_at=excluded.last_state_at,'
        'last_progress_at=excluded.last_progress_at,completed_at=excluded.completed_at,'
        'active_sec=excluded.active_sec,queue_wait_sec=excluded.queue_wait_sec,'
        'blocked_sec=excluded.blocked_sec,stall_sec=excluded.stall_sec,'
        'rework_count=excluded.rework_count,handoff_count=excluded.handoff_count,'
        'harness_run_count=excluded.harness_run_count,harness_switch_count=excluded.harness_switch_count,'
        'last_harness=excluded.last_harness,harnesses_used_json=excluded.harnesses_used_json,'
        'updated_at=excluded.updated_at',
        (
            row['task_id'], int(row['created_at']), row['first_started_at'], row['last_started_at'],
            row['active_cursor_at'], int(row['last_state_at']), row['last_progress_at'], row['completed_at'],
            int(row['active_sec']), int(row['queue_wait_sec']), int(row['blocked_sec']), int(row['stall_sec']),
            int(row['rework_count']), int(row['handoff_count']), int(row['harness_run_count']),
            int(row['harness_switch_count']), row['last_harness'], row['harnesses_used_json'], int(row['updated_at']),
        ),
    )


def _load_for_write(db, t, now):
    row = _stored_metrics_row(db, t)
    if row is not None:
        return row
    derived, _ = derive_metrics_row(db, t, now)
    return derived


def metrics_on_intake(db, task_id, now, *, state='ready'):
    req_metrics.on_transition(db, task_id, event_kind='ai_intake', new_state=state, now=now)
    if not _has_table(db, 'harness_task_metrics'):
        return
    _upsert_metrics_row(db, dict(
        task_id=task_id, created_at=now, first_started_at=None, last_started_at=None,
        active_cursor_at=None, last_state_at=now, last_progress_at=None, completed_at=None,
        active_sec=0, queue_wait_sec=0, blocked_sec=0, stall_sec=0,
        rework_count=0, handoff_count=0, harness_run_count=0, harness_switch_count=0,
        last_harness=None, harnesses_used_json='[]', updated_at=now,
    ))


def metrics_on_claim(db, prev_task, now, *, harness=None, is_rework=False):
    paused = req_metrics._get(prev_task, 'paused', 0)
    req_metrics.on_transition(db, prev_task['id'], event_kind='ai_claim', prev_state=prev_task['state'],
                              new_state='running', prev_paused=paused, new_paused=paused, now=now, harness=harness)
    if not _has_table(db, 'harness_task_metrics'):
        return
    row = _load_for_write(db, prev_task, now)
    _leave_state(row, prev_task['state'], now)
    row['first_started_at'] = row['first_started_at'] or now
    row['last_started_at'] = now
    row['active_cursor_at'] = now
    row['last_progress_at'] = now
    row['last_state_at'] = now
    row['harness_run_count'] = int(row['harness_run_count']) + 1
    if isinstance(harness, str) and harness:
        if row['last_harness'] is not None and harness != row['last_harness']:
            row['harness_switch_count'] = int(row['harness_switch_count']) + 1
        row['last_harness'] = harness
        try:
            used = json.loads(row['harnesses_used_json'])
        except ValueError:
            used = []
        if harness not in used:
            used.append(harness)
        row['harnesses_used_json'] = _canonical(used)
    if is_rework:
        row['rework_count'] = int(row['rework_count']) + 1
    row['updated_at'] = now
    _upsert_metrics_row(db, row)


def metrics_on_checkpoint(db, prev_task, now):
    paused = req_metrics._get(prev_task, 'paused', 0)
    req_metrics.on_transition(db, prev_task['id'], event_kind='ai_checkpoint', prev_state=prev_task['state'],
                              new_state=prev_task['state'], prev_paused=paused, new_paused=paused, now=now)
    if not _has_table(db, 'harness_task_metrics'):
        return
    row = _load_for_write(db, prev_task, now)
    _settle_running(row, now)
    row['updated_at'] = now
    _upsert_metrics_row(db, row)


def project_handoff_metrics(db, prev_task, new_state, now):
    row = _load_for_write(db, prev_task, now)
    if new_state != prev_task['state']:
        _leave_state(row, prev_task['state'], now)
        row['last_state_at'] = now
    row['handoff_count'] = int(row['handoff_count']) + 1
    row['updated_at'] = now
    return row, metrics_live_view(row, new_state, now)


def metrics_on_block(db, prev_task, kind, now):
    paused = req_metrics._get(prev_task, 'paused', 0)
    req_metrics.on_transition(db, prev_task['id'], event_kind='ai_block', prev_state=prev_task['state'],
                              new_state=kind, prev_paused=paused, new_paused=paused, now=now)
    if not _has_table(db, 'harness_task_metrics'):
        return
    row = _load_for_write(db, prev_task, now)
    if kind != prev_task['state']:
        _leave_state(row, prev_task['state'], now)
        row['last_state_at'] = now
    row['updated_at'] = now
    _upsert_metrics_row(db, row)


def metrics_on_complete(db, prev_task, new_state, now, *, is_rework=False):
    paused = req_metrics._get(prev_task, 'paused', 0)
    req_metrics.on_transition(db, prev_task['id'], event_kind='ai_complete', prev_state=prev_task['state'],
                              new_state=new_state, prev_paused=paused, new_paused=paused, now=now)
    if not _has_table(db, 'harness_task_metrics'):
        return
    row = _load_for_write(db, prev_task, now)
    if new_state != prev_task['state']:
        _leave_state(row, prev_task['state'], now)
        row['last_state_at'] = now
    if new_state == 'closed':
        row['completed_at'] = now
    if is_rework:
        row['rework_count'] = int(row['rework_count']) + 1
    row['updated_at'] = now
    _upsert_metrics_row(db, row)


def metrics_on_child_transition(db, child_task, new_state, now):
    paused = req_metrics._get(child_task, 'paused', 0)
    req_metrics.on_transition(db, child_task['id'], event_kind='ai_child_transition', prev_state=child_task['state'],
                              new_state=new_state, prev_paused=paused, new_paused=paused, now=now)
    if not _has_table(db, 'harness_task_metrics'):
        return
    row = _load_for_write(db, child_task, now)
    if new_state != child_task['state']:
        _leave_state(row, child_task['state'], now)
        row['last_state_at'] = now
    row['updated_at'] = now
    _upsert_metrics_row(db, row)


# ---------------------------------------------------------------- harness_session helpers

def session_on_claim(db, task_id, run_id, idem, now, *, harness, model, effort, role,
                     substrate, external_session_id, handle, lease_until):
    """Create a harness_session and consume any pending handoff_packet when 005 is installed."""
    session_key, consumed_pkt = None, None
    if _has_table(db, 'harness_session') and harness:
        db.execute("UPDATE harness_session SET state='closed',ended_at=?,last_seen_at=? "
                   "WHERE task_id=? AND state IN ('active','idle')", (now, now, task_id))
        session_key = 'hs_' + _sha(_canonical([idem, task_id, run_id, now]))[:12]
        db.execute(
            'INSERT OR REPLACE INTO harness_session('
            'session_key,task_id,run_id,harness,model,effort,role,substrate,'
            'external_session_id,handle,worktree_path,state,lease_until,started_at,last_seen_at,ended_at)'
            " VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'active',?,?,?,NULL)",
            (session_key, task_id, run_id, harness, model, effort, role, substrate,
             external_session_id, handle, lease_until, now, now),
        )
    if _has_table(db, 'handoff_packet'):
        prow = db.execute(
            'SELECT packet_id FROM handoff_packet WHERE task_id=? AND consumed_at IS NULL'
            ' ORDER BY created_at DESC,rowid DESC LIMIT 1',
            (task_id,),
        ).fetchone()
        if prow:
            consumed_pkt = prow[0]
            db.execute('UPDATE handoff_packet SET consumed_at=?,consumed_by_session=? WHERE packet_id=?',
                       (now, session_key, consumed_pkt))
    return session_key, consumed_pkt


def session_on_checkpoint(db, task_id, run_id, now, lease_until):
    if not _has_table(db, 'harness_session'):
        return
    db.execute("UPDATE harness_session SET last_seen_at=?,lease_until=? "
               "WHERE task_id=? AND run_id=? AND state='active'", (now, lease_until, task_id, run_id))


def session_on_handoff(db, task_id, run_id, transition, now):
    if not _has_table(db, 'harness_session'):
        return
    if transition == 'stay':
        db.execute("UPDATE harness_session SET last_seen_at=? WHERE task_id=? AND run_id=? AND state='active'",
                   (now, task_id, run_id))
    elif transition == 'saved':
        db.execute("UPDATE harness_session SET state='idle',last_seen_at=? "
                   "WHERE task_id=? AND state='active'", (now, task_id))
    else:
        db.execute("UPDATE harness_session SET state='completed',last_seen_at=?,ended_at=? "
                   "WHERE task_id=? AND state IN ('active','idle')", (now, now, task_id))


def session_on_end(db, task_id, final_state, now):
    if not _has_table(db, 'harness_session'):
        return
    db.execute("UPDATE harness_session SET state=?,last_seen_at=?,ended_at=? "
               "WHERE task_id=? AND state IN ('active','idle')", (final_state, now, now, task_id))


def latest_session(db, task_id, run_id=None):
    if not _has_table(db, 'harness_session'):
        return None
    if run_id is not None:
        row = db.execute('SELECT * FROM harness_session WHERE task_id=? AND run_id=? ORDER BY started_at DESC,rowid DESC LIMIT 1',
                         (task_id, run_id)).fetchone()
        if row:
            return dict(row)
    row = db.execute('SELECT * FROM harness_session WHERE task_id=? ORDER BY started_at DESC,rowid DESC LIMIT 1',
                     (task_id,)).fetchone()
    return dict(row) if row else None


def latest_packet_summary(db, task_id):
    if not _has_table(db, 'handoff_packet'):
        return None
    row = db.execute(
        'SELECT packet_id,to_role,target_harness,created_at,packet_sha256,consumed_at'
        ' FROM handoff_packet WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
        (task_id,),
    ).fetchone()
    return dict(row) if row else None


# ---------------------------------------------------------------- O_NOFOLLOW artifact reading & offline Git

def read_artifact_nofollow(base_dir, rel_path):
    """Read base_dir/rel_path strictly without following any symlink (dir or leaf); return (sha256, size)."""
    _req(isinstance(rel_path, str) and 1 <= len(rel_path) <= 1024 and not _bad_ctrl(rel_path),
         'artifact_outside', 'Artifact path must be a relative printable path.')
    _req(not store.scan(rel_path), 'sensitive_input', 'Artifact path contains sensitive data.')
    parts = rel_path.split('/')
    if not base_dir or rel_path.startswith('/') or '\\' in rel_path or any(p in ('', '.', '..') for p in parts):
        raise HandoffError('artifact_outside', 'Artifact path must stay within the configured repository root.')
    resolved_base = str(Path(base_dir).resolve())
    flags = os.O_RDONLY | compat.O_NOFOLLOW
    dir_flags = flags | compat.O_DIRECTORY
    fds = []
    try:
        fds.append(os.open(resolved_base, dir_flags))
        for part in parts[:-1]:
            fds.append(os.open(part, dir_flags, dir_fd=fds[-1]))
        fd = os.open(parts[-1], flags, dir_fd=fds[-1])
    except FileNotFoundError:
        raise HandoffError('artifact_missing', f'Artifact file does not exist: {rel_path}') from None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR, errno.EACCES, errno.EPERM):
            raise HandoffError('artifact_unsafe', 'Artifact path traverses a symlink or cannot be safely opened.') from None
        raise HandoffError('artifact_unsafe', 'Artifact file cannot be safely opened.') from None
    finally:
        for f in fds:
            os.close(f)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_ARTIFACT_BYTES:
            raise HandoffError('artifact_invalid', 'Artifact must be a non-empty regular file <= 1 MiB.')
        data = stream.read(MAX_ARTIFACT_BYTES + 1)
    if not 0 < len(data) <= MAX_ARTIFACT_BYTES:
        raise HandoffError('artifact_invalid', 'Artifact must be a non-empty regular file <= 1 MiB.')
    return hashlib.sha256(data).hexdigest(), len(data)


def _artifact_base_dir(project):
    scfg = paths.spec_config()
    if scfg['enabled'] and scfg['roots'].get(scfg['root']):
        return scfg['roots'][scfg['root']]
    try:
        repo = paths.repository(project)
    except ValueError:
        repo = None
    if repo is not None and repo.get('path'):
        return repo['path']
    return None


def collect_git_context(project):
    """Collect offline read-only git metadata strictly outside any SQLite write transaction."""
    try:
        repo = paths.repository(project)
    except ValueError:
        return None, ['git_repo_invalid']
    if repo is None or repo['target_kind'] == 'artifact':
        return None, []
    root = repo['path']
    if not root or not Path(root).is_dir():
        return None, ['git_repo_unavailable']
    try:
        head_r = merge._git(root, 'rev-parse', '--verify', '--quiet', 'HEAD')
        if head_r.returncode != 0:
            return None, ['git_head_unavailable']
        head_sha = head_r.stdout.strip()
        br_r = merge._git(root, 'rev-parse', '--abbrev-ref', 'HEAD')
        branch = br_r.stdout.strip() if br_r.returncode == 0 else 'HEAD'
        if store.scan(branch):
            branch = 'redacted'
        ref = merge.target_ref(project, repo) if repo.get('target_kind') in ('local', 'remote') else merge.merge_ref(project)
        base_sha = None
        mb_r = merge._git(root, 'merge-base', 'HEAD', ref)
        if mb_r.returncode == 0 and mb_r.stdout.strip():
            base_sha = mb_r.stdout.strip()
        else:
            ref_r = merge._git(root, 'rev-parse', '--verify', '--quiet', ref + '^{commit}')
            if ref_r.returncode == 0 and ref_r.stdout.strip():
                base_sha = ref_r.stdout.strip()
            else:
                p_r = merge._git(root, 'rev-parse', '--verify', '--quiet', 'HEAD~1')
                base_sha = p_r.stdout.strip() if p_r.returncode == 0 and p_r.stdout.strip() else head_sha
        st_r = merge._git(root, 'status', '--porcelain')
        status_lines = [ln for ln in (st_r.stdout.splitlines() if st_r.returncode == 0 else []) if ln.strip()]
        dirty = bool(status_lines)
        files = set()
        if base_sha and base_sha != head_sha:
            df_r = merge._git(root, 'diff', '--name-only', f'{base_sha}..HEAD')
            if df_r.returncode == 0:
                files.update(ln.strip() for ln in df_r.stdout.splitlines() if ln.strip())
        for ln in status_lines:
            entry = ln[3:].strip() if len(ln) > 3 else ''
            if ' -> ' in entry:
                entry = entry.split(' -> ', 1)[1].strip()
            if entry:
                files.add(entry.strip('"'))
        safe_files = sorted(f for f in files if len(f) <= 256 and not f.startswith('/') and not _bad_ctrl(f) and not store.scan(f))[:32]
        return dict(
            repo_alias=project,
            branch=branch[:128],
            base_sha=base_sha,
            head_sha=head_sha,
            dirty=dirty,
            changed_files=safe_files,
        ), []
    except merge.MergeError:
        return None, ['git_unavailable']


# ---------------------------------------------------------------- packet validation & 4 KiB budget

def compute_packet_sha256(packet):
    core_obj = {k: v for k, v in packet.items() if k != 'packet_sha256'}
    return _sha(_canonical(core_obj))


def verify_packet(packet):
    if not isinstance(packet, dict) or packet.get('schema') != SCHEMA:
        return False
    stored = packet.get('packet_sha256')
    if not (isinstance(stored, str) and HEX64.fullmatch(stored)):
        return False
    return hmac.compare_digest(stored, compute_packet_sha256(packet))


def _validate_checks(raw):
    if raw is None:
        return []
    _req(isinstance(raw, list) and len(raw) <= 32, 'invalid_input', 'evidence.verified_checks must be a list <= 32.')
    out = []
    for item in raw:
        _req(isinstance(item, dict), 'invalid_input', 'verified_checks entries must be objects.')
        ser = _canonical(item)
        _req(len(ser) <= 1024, 'invalid_input', 'verified_checks entry is too large.')
        _req(not store.scan(ser), 'sensitive_input', 'evidence.verified_checks contains sensitive data.')
        _req(not _bad_ctrl(ser), 'invalid_input', 'verified_checks entry has control chars.')
        out.append(dict(item))
    return out


def _validate_not_run(raw):
    """Validate explicit not_run list: honestly records skipped checks with required reasons."""
    if raw is None:
        return []
    _req(isinstance(raw, list) and len(raw) <= 32, 'invalid_input', 'evidence.not_run must be a list <= 32.')
    out = []
    for item in raw:
        _req(isinstance(item, dict), 'invalid_input', 'evidence.not_run entries must be objects.')
        unknown = sorted(set(item) - NOT_RUN_KEYS)
        _req(not unknown, 'invalid_input', 'Unknown evidence.not_run fields.', detail=dict(unknown=unknown))
        check_name = item.get('check') if item.get('check') is not None else item.get('name')
        check_name = _check_text(check_name, 128, 'evidence.not_run.check')
        reason = _check_text(item.get('reason'), 240, 'evidence.not_run.reason')
        norm = dict(check=check_name, reason=reason)
        if item.get('kind') is not None:
            norm['kind'] = _check_id(item['kind'], 'evidence.not_run.kind', KIND_ID)
        if item.get('cmd') is not None:
            norm['cmd'] = _check_text(item['cmd'], 200, 'evidence.not_run.cmd')
        out.append(norm)
    return out


def _normalize_finding_entry(entry, field, *, allow_severity=False):
    if isinstance(entry, str):
        return dict(summary=_check_text(entry, 300, field))
    _req(isinstance(entry, dict), 'invalid_input', f'{field} entries must be strings or objects.')
    allowed = FINDING_LIST_KEYS if allow_severity else FINDING_KEYS
    unknown = sorted(set(entry) - allowed)
    _req(not unknown, 'invalid_input', f'Unknown {field} fields.', detail=dict(unknown=unknown))
    norm = dict(summary=_check_text(entry.get('summary'), 300, f'{field}.summary'))
    if entry.get('code') is not None:
        norm['code'] = _check_id(entry['code'], f'{field}.code', KIND_ID)
    if entry.get('ref') is not None:
        norm['ref'] = _check_text(entry['ref'], 160, f'{field}.ref')
    if entry.get('path') is not None:
        norm['path'] = _check_text(entry['path'], 256, f'{field}.path')
    return norm


def _validate_findings(raw):
    """Validate review/blocker findings split into blocking `high` and non-blocking `advisory`."""
    if raw is None:
        return dict(high=[], advisory=[])
    if isinstance(raw, dict):
        unknown = sorted(set(raw) - set(SEVERITIES))
        _req(not unknown, 'invalid_input', 'findings keys must be high or advisory.', detail=dict(unknown=unknown))
        out = {}
        for sev in SEVERITIES:
            entries = raw.get(sev)
            if entries is None:
                entries = []
            _req(isinstance(entries, list) and len(entries) <= 32, 'invalid_input', f'findings.{sev} must be a list <= 32.')
            out[sev] = [_normalize_finding_entry(e, f'findings.{sev}', allow_severity=False) for e in entries]
        return out
    if isinstance(raw, list):
        _req(len(raw) <= 64, 'invalid_input', 'findings list must have <= 64 items.')
        out = dict(high=[], advisory=[])
        for e in raw:
            _req(isinstance(e, dict), 'invalid_input', 'findings list entries must be objects with severity.')
            sev = e.get('severity')
            _req(sev in SEVERITIES, 'invalid_input', 'finding severity must be high or advisory.',
                 detail=dict(field='findings.severity'))
            out[sev].append(_normalize_finding_entry(e, f'findings.{sev}', allow_severity=True))
        return out
    raise HandoffError('invalid_input', 'findings must be an object {high, advisory} or a list of severity items.')


def _validate_open_items(raw):
    if raw is None:
        return dict(blockers=[], decisions_needed=[], known_risks=[])
    _req(isinstance(raw, dict), 'invalid_input', 'open_items must be an object.')
    unknown = sorted(set(raw) - OPEN_ITEM_KEYS)
    _req(not unknown, 'invalid_input', 'Unknown open_items fields.', detail=dict(unknown=unknown))
    out = {}
    for k in ('blockers', 'decisions_needed', 'known_risks'):
        vals = raw.get(k)
        if vals is None:
            vals = []
        _req(isinstance(vals, list) and len(vals) <= 16, 'invalid_input', f'open_items.{k} must be a list <= 16.')
        out[k] = [_check_text(v, 240, f'open_items.{k}') for v in vals]
    return out


def _validate_next_instruction(raw):
    if isinstance(raw, str):
        return dict(objective=_check_text(raw, 600, 'next_instruction', allow_newlines=True),
                    constraints=[], completion_op=None)
    _req(isinstance(raw, dict), 'invalid_input', 'next_instruction must be a string or object.')
    unknown = sorted(set(raw) - NEXT_INSTR_KEYS)
    _req(not unknown, 'invalid_input', 'Unknown next_instruction fields.', detail=dict(unknown=unknown))
    obj = _check_text(raw.get('objective'), 600, 'next_instruction.objective', allow_newlines=True)
    cons = raw.get('constraints')
    if cons is None:
        cons = []
    _req(isinstance(cons, list) and len(cons) <= 16, 'invalid_input', 'next_instruction.constraints must be a list <= 16.')
    cons = [_check_text(c, 160, 'next_instruction.constraints') for c in cons]
    comp = raw.get('completion_op')
    if comp is not None:
        _req(isinstance(comp, dict), 'invalid_input', 'next_instruction.completion_op must be an object.')
        c_unk = sorted(set(comp) - COMPLETION_OP_KEYS)
        _req(not c_unk, 'invalid_input', 'Unknown completion_op fields.', detail=dict(unknown=c_unk))
        cop = _check_id(comp.get('op'), 'next_instruction.completion_op.op', KIND_ID)
        cargs = comp.get('args', {})
        _req(isinstance(cargs, dict), 'invalid_input', 'next_instruction.completion_op.args must be an object.')
        ser = _canonical(cargs)
        _req(len(ser) <= 512, 'invalid_input', 'completion_op.args exceeds size limit.')
        _req(not store.scan(ser), 'sensitive_input', 'completion_op.args contains sensitive data.')
        _req(not _bad_ctrl(ser), 'invalid_input', 'completion_op.args contains control chars.')
        comp = dict(op=cop, args=cargs)
    return dict(objective=obj, constraints=cons, completion_op=comp)


def _validate_artifact_specs(raw):
    if raw is None:
        return []
    _req(isinstance(raw, list) and len(raw) <= 16, 'invalid_input', 'evidence.artifacts must be a list <= 16.')
    specs = []
    for item in raw:
        if isinstance(item, str):
            specs.append(dict(kind='artifact', path=_check_text(item, 1024, 'evidence.artifacts.path'), expect_sha=None))
            continue
        _req(isinstance(item, dict), 'invalid_input', 'evidence.artifacts entries must be strings or objects.')
        unknown = sorted(set(item) - ARTIFACT_KEYS)
        _req(not unknown, 'invalid_input', 'Unknown evidence.artifacts fields.', detail=dict(unknown=unknown))
        kind = _check_id(item.get('kind', 'artifact'), 'evidence.artifacts.kind', KIND_ID)
        rel = _check_text(item.get('path'), 1024, 'evidence.artifacts.path')
        esha = item.get('sha256')
        if esha is not None:
            _req(isinstance(esha, str) and bool(HEX64.fullmatch(esha)), 'invalid_input',
                 'evidence.artifacts.sha256 must be 64 lowercase hex chars.')
        specs.append(dict(kind=kind, path=rel, expect_sha=esha))
    return specs


def _validate_from_actor(raw):
    if raw is None:
        return {}
    _req(isinstance(raw, dict), 'invalid_input', 'from must be an object.')
    unknown = sorted(set(raw) - FROM_KEYS)
    _req(not unknown, 'invalid_input', 'Unknown from fields.', detail=dict(unknown=unknown))
    out = {}
    if raw.get('harness') is not None:
        out['harness'] = _check_id(raw['harness'], 'from.harness', HARNESS_ID)
    if raw.get('model') is not None:
        out['model'] = _check_id(raw['model'], 'from.model', MODEL_ID)
    if raw.get('effort') is not None:
        out['effort'] = _check_id(raw['effort'], 'from.effort', EFFORT_ID)
    if raw.get('role') is not None:
        out['role'] = _check_id(raw['role'], 'from.role', ROLE_ID)
    if raw.get('session_key') is not None:
        out['session_key'] = _check_id(raw['session_key'], 'from.session_key', IDENTIFIER)
    return out


def _shrink_str(s, limit):
    if not isinstance(s, str) or len(s) <= limit:
        return s
    return (s[:max(0, limit - 3)].rstrip() + '...') if limit >= 3 else s[:limit]


def _packet_size(packet):
    probe = dict(packet, packet_sha256='0' * 64)
    return len(_canonical(probe).encode('utf-8'))


def _compact_and_seal(packet):
    """Enforce strict 4 KiB UTF-8 byte budget while preserving high findings, not_run and SHA digests."""
    warnings = []

    def over():
        return _packet_size(packet) > MAX_PACKET_BYTES

    def trim(fn):
        if over():
            changed = fn()
            if changed and 'packet_truncated' not in warnings:
                warnings.append('packet_truncated')

    # 1. Trim git changed_files list progressively.
    for cap in (12, 5, 0):
        def _t_files(c=cap):
            g = packet.get('git')
            if isinstance(g, dict) and len(g.get('changed_files') or []) > c:
                g['changed_files'] = g['changed_files'][:c]
                return True
            return False
        trim(_t_files)

    # 2. Trim original_quote.excerpt (ref + sha256 always stay intact).
    for cap in (200, 80, 0):
        def _t_quote(c=cap):
            rg = packet.get('requirement_group')
            q = rg.get('original_quote') if isinstance(rg, dict) else None
            if isinstance(q, dict) and len(q.get('excerpt') or '') > c:
                q['excerpt'] = _shrink_str(q['excerpt'], c)
                return True
            return False
        trim(_t_quote)

    # 3. Trim refined_spec and split_rationale (group_spec_sha256 always stays intact).
    for cap in (500, 240, 120):
        def _t_spec(c=cap):
            rg = packet.get('requirement_group')
            if isinstance(rg, dict) and len(rg.get('refined_spec') or '') > c:
                rg['refined_spec'] = _shrink_str(rg['refined_spec'], c)
                return True
            return False
        trim(_t_spec)
    for cap in (200, 100):
        def _t_rat(c=cap):
            rg = packet.get('requirement_group')
            if isinstance(rg, dict) and len(rg.get('split_rationale') or '') > c:
                rg['split_rationale'] = _shrink_str(rg['split_rationale'], c)
                return True
            return False
        trim(_t_rat)

    # 4. Trim advisory findings, known_risks, verified_checks, and met dependencies (preserve high findings & not_run!).
    for cap in (4, 1, 0):
        def _t_adv(c=cap):
            f = packet['evidence']['findings']
            if len(f['advisory']) > c:
                f['advisory'] = f['advisory'][:c]
                return True
            return False
        trim(_t_adv)
    for cap in (4, 1, 0):
        def _t_risks(c=cap):
            oi = packet['open_items']
            if len(oi['known_risks']) > c:
                oi['known_risks'] = oi['known_risks'][:c]
                return True
            return False
        trim(_t_risks)
    for cap in (4, 1, 0):
        def _t_checks(c=cap):
            vc = packet['evidence']['verified_checks']
            if len(vc) > c:
                packet['evidence']['verified_checks'] = vc[-c:] if c else []
                return True
            return False
        trim(_t_checks)
    for cap in (4, 0):
        def _t_deps(c=cap):
            deps = packet['task'].get('depends_on') or []
            if len(deps) > c:
                unmet = [d for d in deps if not d.get('met')]
                packet['task']['depends_on'] = (unmet + [d for d in deps if d.get('met')])[:c]
                return True
            return False
        trim(_t_deps)

    actual_bytes = _packet_size(packet)
    _req(actual_bytes <= MAX_PACKET_BYTES, 'packet_too_large',
         'Handoff packet exceeds 4096-byte budget; move bulky content to referenced artifacts.',
         detail=dict(max_bytes=MAX_PACKET_BYTES, actual_bytes=actual_bytes))
    packet['packet_sha256'] = compute_packet_sha256(packet)
    body = _canonical(packet)
    _req(len(body.encode('utf-8')) <= MAX_PACKET_BYTES, 'packet_too_large',
         'Handoff packet exceeds 4096-byte budget.',
         detail=dict(max_bytes=MAX_PACKET_BYTES, actual_bytes=len(body.encode('utf-8'))))
    return packet, body, warnings


def _recent_checkpoint_checks(db, task_id, run_id):
    rows = db.execute(
        "SELECT happened_at,evidence_ref FROM event WHERE task_id=? AND run_id=? AND source='ai-op'"
        " AND kind='ai_checkpoint' ORDER BY happened_at DESC,rowid DESC LIMIT 5",
        (task_id, run_id),
    ).fetchall()
    collected = []
    for r in rows:
        try:
            data = json.loads(r['evidence_ref'] or '{}')
        except ValueError:
            continue
        meta = data.get('m') if isinstance(data, dict) else None
        checks = meta.get('checks') if isinstance(meta, dict) else None
        if isinstance(checks, list):
            for c in checks:
                if isinstance(c, dict):
                    entry = dict(c)
                    entry.setdefault('at', r['happened_at'])
                    collected.append(entry)
    return collected[:8]


def _resolve_from(db, t, overrides):
    sess = latest_session(db, t['id'], t['run_id'])
    out = dict(
        harness=overrides.get('harness') or (sess['harness'] if sess else None),
        model=overrides.get('model') or (sess['model'] if sess else None),
        effort=overrides.get('effort') or (sess['effort'] if sess else None),
        role=overrides.get('role') or (sess['role'] if sess else 'author'),
        session_key=overrides.get('session_key') or (sess['session_key'] if sess else None),
    )
    if not out['harness']:
        mc = db.execute('SELECT harness,model,effort FROM model_claim WHERE task_id=? AND run_id=? ORDER BY locked_at DESC LIMIT 1',
                        (t['id'], t['run_id'])).fetchone()
        if mc:
            out['harness'] = out['harness'] or mc['harness']
            out['model'] = out['model'] or mc['model']
            out['effort'] = out['effort'] or mc['effort']
    if not out['harness']:
        ev = db.execute("SELECT evidence_ref FROM event WHERE task_id=? AND source='ai-op' AND kind='ai_claim'"
                        ' ORDER BY happened_at DESC,rowid DESC LIMIT 1', (t['id'],)).fetchone()
        if ev:
            try:
                m = json.loads(ev[0] or '{}').get('m') or {}
            except ValueError:
                m = {}
            out['harness'] = out['harness'] or m.get('harness')
            out['model'] = out['model'] or m.get('model')
            out['effort'] = out['effort'] or m.get('effort')
            out['role'] = overrides.get('role') or m.get('role') or out['role']
    return out


# ---------------------------------------------------------------- public packet ops

def parse_create_params(params):
    """Validate and normalize all create-handoff inputs (with full-field store.scan) before any I/O."""
    _req(isinstance(params, dict), 'invalid_input', 'params must be an object.')
    task_id = _check_id(params.get('task_id'), 'task_id')
    expect_rev = params.get('expect_rev')
    _req(type(expect_rev) is int and expect_rev >= 1, 'invalid_input', 'expect_rev must be an integer >= 1.',
         detail=dict(field='expect_rev'))
    run_id = _check_id(params['run_id'], 'run_id') if params.get('run_id') is not None else None
    target_role = _check_id(params.get('target_role'), 'target_role', ROLE_ID)
    pref_h = _check_id(params['preferred_harness'], 'preferred_harness', HARNESS_ID) if params.get('preferred_harness') is not None else None
    raw_excl = params.get('exclude_harnesses')
    if raw_excl is None:
        raw_excl = []
    _req(isinstance(raw_excl, list) and len(raw_excl) <= 16, 'invalid_input', 'exclude_harnesses must be a list <= 16.')
    excl = [_check_id(h, 'exclude_harnesses', HARNESS_ID) for h in raw_excl]
    transition = params.get('transition', 'stay')
    _req(transition in TRANSITIONS, 'invalid_input', 'transition must be stay, saved, review or ready.',
         detail=dict(field='transition'))
    raw_disp = params.get('dispatch', False)
    if isinstance(raw_disp, bool):
        dispatch_mode = 'propose' if raw_disp else 'false'
    else:
        _req(isinstance(raw_disp, str) and raw_disp in DISPATCH_MODES, 'invalid_input',
             'dispatch must be false, propose or auto.', detail=dict(field='dispatch'))
        dispatch_mode = raw_disp
    summary = _check_text(params['summary'], 200, 'summary') if params.get('summary') is not None else None
    parent_pkt = _check_id(params['parent_packet_id'], 'parent_packet_id') if params.get('parent_packet_id') is not None else None
    expect_gsha = params.get('expect_group_spec_sha256')
    if expect_gsha is not None:
        _req(isinstance(expect_gsha, str) and bool(HEX64.fullmatch(expect_gsha)), 'invalid_input',
             'expect_group_spec_sha256 must be 64 lowercase hex chars.')
    _req(not (params.get('from') is not None and params.get('actor') is not None),
         'invalid_input', 'Specify either from or actor, not both.')
    from_actor = _validate_from_actor(params.get('from') if params.get('from') is not None else params.get('actor'))
    open_items = _validate_open_items(params.get('open_items'))
    next_instr = _validate_next_instruction(params.get('next_instruction'))

    raw_ev = params.get('evidence')
    if raw_ev is None:
        raw_ev = {}
    _req(isinstance(raw_ev, dict), 'invalid_input', 'evidence must be an object.', detail=dict(field='evidence'))
    unknown_ev = sorted(set(raw_ev) - EVIDENCE_KEYS)
    _req(not unknown_ev, 'invalid_input', 'Unknown evidence fields.', detail=dict(field='evidence', unknown=unknown_ev))
    _req(not (raw_ev.get('verified_checks') is not None and raw_ev.get('checks') is not None),
         'invalid_input', 'Specify either evidence.verified_checks or evidence.checks, not both.')
    _req(not (raw_ev.get('not_run') is not None and params.get('not_run') is not None),
         'invalid_input', 'Specify not_run either in evidence or at top level, not both.')
    _req(not (raw_ev.get('findings') is not None and params.get('findings') is not None),
         'invalid_input', 'Specify findings either in evidence or at top level, not both.')
    checks = _validate_checks(raw_ev.get('verified_checks') if raw_ev.get('verified_checks') is not None else raw_ev.get('checks'))
    not_run = _validate_not_run(raw_ev.get('not_run') if raw_ev.get('not_run') is not None else params.get('not_run'))
    findings = _validate_findings(raw_ev.get('findings') if raw_ev.get('findings') is not None else params.get('findings'))
    artifact_specs = _validate_artifact_specs(raw_ev.get('artifacts'))

    inline_rg = params.get('requirement_group')
    if inline_rg is not None:
        try:
            group_bridge.validate_inline_group(inline_rg, expect_sha=expect_gsha)
        except group_bridge.GroupError as exc:
            raise HandoffError(exc.code, exc.message, exit_code=exc.exit_code, detail=exc.detail)

    return dict(
        task_id=task_id, expect_rev=expect_rev, run_id=run_id, target_role=target_role,
        preferred_harness=pref_h, exclude_harnesses=excl, transition=transition, dispatch=dispatch_mode,
        summary=summary, parent_packet_id=parent_pkt, expect_group_spec_sha256=expect_gsha,
        from_actor=from_actor, open_items=open_items, next_instruction=next_instr,
        verified_checks=checks, not_run=not_run, findings=findings, artifact_specs=artifact_specs,
        inline_rg=inline_rg,
    )


def prepare_external_io(db, parsed):
    """Run all offline read-only Git and O_NOFOLLOW artifact reads strictly OUTSIDE BEGIN IMMEDIATE."""
    assert not db.in_transaction, 'external I/O must run outside SQLite write transaction'
    pre = db.execute('SELECT project,state FROM task WHERE id=?', (parsed['task_id'],)).fetchone()
    if pre is None:
        return None, [], []
    git_ctx, warnings = collect_git_context(pre['project'])
    artifacts = []
    if parsed['artifact_specs']:
        base = _artifact_base_dir(pre['project'])
        _req(base is not None, 'artifact_outside', 'No configured repository or spec root for artifact verification.')
        for spec in parsed['artifact_specs']:
            digest, _size = read_artifact_nofollow(base, spec['path'])
            if spec['expect_sha'] is not None:
                _req(hmac.compare_digest(digest, spec['expect_sha']), 'artifact_hash_mismatch',
                     f"Artifact SHA-256 mismatch for {spec['path']}.",
                     detail=dict(path=spec['path'], expected=spec['expect_sha'], actual=digest))
            artifacts.append(dict(kind=spec['kind'], path=spec['path'], sha256=digest))
    return git_ctx, artifacts, warnings


def build_and_store(db, t, parsed, *, idem, now, git_ctx, artifacts, ext_warnings, update_task_fn):
    """Build, compact, seal and persist a tt.handoff.v1 packet inside caller's BEGIN IMMEDIATE tx."""
    task_id = t['id']
    prev_state = t['state']
    _req(prev_state != 'closed', 'task_closed', 'Task is already closed.')
    _req(prev_state != 'draft', 'state_invalid', 'Draft task cannot produce a handoff packet.')

    eff_run = parsed['run_id']
    if prev_state == 'running':
        _req(eff_run is not None, 'invalid_input', 'run_id is required while task is running.', detail=dict(field='run_id'))
    if eff_run is not None:
        _req(eff_run == t['run_id'], 'run_mismatch', 'run_id does not match active run.',
             detail=dict(expected_run_id=t['run_id'], actual_run_id=eff_run))
    else:
        eff_run = t['run_id']

    tr = parsed['transition']
    new_state = prev_state if tr == 'stay' else tr
    if tr == 'saved':
        _req(prev_state in ('running', 'saved'), 'state_invalid', f"Cannot transition from '{prev_state}' to 'saved'.")
    elif tr == 'review':
        _req(prev_state in ('running', 'saved', 'review'), 'state_invalid',
             f"Cannot transition from '{prev_state}' to 'review'.")
    elif tr == 'ready':
        _req(prev_state in ('running', 'saved', 'review', 'blocked', 'ready'), 'state_invalid',
             f"Cannot transition from '{prev_state}' to 'ready'.")
        unmet = db.execute('SELECT 1 FROM unmet WHERE child=?', (task_id,)).fetchone()
        _req(not unmet, 'unmet_dependency', 'Cannot transition to ready while dependencies are unmet.')

    parent_id = parsed['parent_packet_id']
    if parent_id is not None:
        prow = db.execute('SELECT task_id FROM handoff_packet WHERE packet_id=?', (parent_id,)).fetchone()
        _req(prow is not None and prow[0] == task_id, 'invalid_input', 'parent_packet_id not found on this task.',
             detail=dict(parent_packet_id=parent_id))
    else:
        prev_pkt = db.execute('SELECT packet_id FROM handoff_packet WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
                              (task_id,)).fetchone()
        parent_id = prev_pkt[0] if prev_pkt else None

    try:
        rg_obj, rg_warnings = group_bridge.handoff_requirement_group(
            db, task_id, inline=parsed['inline_rg'], run_id=eff_run, expect_sha=parsed['expect_group_spec_sha256'],
        )
    except group_bridge.GroupError as exc:
        raise HandoffError(exc.code, exc.message, exit_code=exc.exit_code, detail=exc.detail)

    from_info = _resolve_from(db, t, parsed['from_actor'])
    packet_id = 'pkt_' + _sha(_canonical([idem, task_id, eff_run, t['rev'], now]))[:12]

    # Merge explicit verified checks with recent checkpoint checks (deduped).
    merged_checks = list(parsed['verified_checks'])
    seen_c = {_canonical(c) for c in merged_checks}
    for c in _recent_checkpoint_checks(db, task_id, eff_run):
        key = _canonical(c)
        if key not in seen_c and len(merged_checks) < 16:
            merged_checks.append(c)
            seen_c.add(key)

    deps_list = [
        dict(parent=r[0], needs=r[1], scope=r[2], met=bool(r[3]))
        for r in db.execute(
            'SELECT d.parent,d.needs,d.scope,EXISTS(SELECT 1 FROM milestone m WHERE m.task_id=d.parent'
            ' AND m.name=d.needs AND m.scope=d.scope) FROM dep d WHERE d.child=? ORDER BY d.parent',
            (task_id,),
        )
    ]

    _req(not store.scan(t['title'] or ''), 'sensitive_input', 'Task title contains sensitive data.')
    # Project post-handoff metrics in memory first; persist only after packet compaction & sealing succeed.
    proj_row, pkt_metrics = project_handoff_metrics(db, t, new_state, now)
    next_rev = t['rev'] + 1

    comp_op = parsed['next_instruction']['completion_op']
    if comp_op is None:
        if new_state in ('ready', 'saved'):
            comp_op = dict(op='claim', args=dict(task_id=task_id, expect_rev=next_rev))
        else:
            comp_op = dict(op='complete', args=dict(task_id=task_id, expect_rev=next_rev, run_id=eff_run))

    packet = dict(
        schema=SCHEMA,
        packet_id=packet_id,
        parent_packet_id=parent_id,
        created_at=now,
        **{'from': from_info},
        to=dict(
            role=parsed['target_role'],
            preferred_harness=parsed['preferred_harness'],
            exclude_harnesses=parsed['exclude_harnesses'],
        ),
        requirement_group=rg_obj,
        task=dict(
            id=task_id,
            project=t['project'],
            title=t['title'],
            segment=t['segment'] or 'dev',
            state=new_state,
            rev=next_rev,
            run_id=eff_run,
            depends_on=deps_list,
        ),
        git=git_ctx,
        evidence=dict(
            verified_checks=merged_checks,
            not_run=parsed['not_run'],
            findings=parsed['findings'],
            artifacts=artifacts,
        ),
        metrics=dict(
            created_at=pkt_metrics['created_at'],
            first_started_at=pkt_metrics['first_started_at'],
            active_sec=pkt_metrics['active_sec'],
            queue_wait_sec=pkt_metrics['queue_wait_sec'],
            blocked_sec=pkt_metrics['blocked_sec'],
            stall_sec=pkt_metrics['stall_sec'],
            rework_count=pkt_metrics['rework_count'],
            handoff_count=pkt_metrics['handoff_count'],
            harness_runs=pkt_metrics['harness_runs'],
            harness_switches=pkt_metrics['harness_switches'],
            harnesses_used=pkt_metrics['harnesses_used'],
        ),
        open_items=parsed['open_items'],
        next_instruction=dict(
            objective=parsed['next_instruction']['objective'],
            constraints=parsed['next_instruction']['constraints'],
            completion_op=comp_op,
        ),
    )

    packet, body_json, comp_warnings = _compact_and_seal(packet)
    warnings = list(dict.fromkeys(list(ext_warnings) + list(rg_warnings) + comp_warnings))

    if _has_table(db, 'harness_task_metrics'):
        _upsert_metrics_row(db, proj_row)

    update_fields = dict(
        state=new_state,
        handoff_ref=packet_id,
        handoff_hash=packet['packet_sha256'],
        last_action='ai-handoff',
        last_at=now,
        check_at=now,
    )
    if parsed['summary']:
        update_fields['next_action'] = parsed['summary']
    elif tr != 'stay':
        update_fields['next_action'] = f"handoff to {parsed['target_role']} ({packet_id})"
    if tr in ('review', 'ready'):
        update_fields.update(term=None, session=None, runner='unknown', term_idle=0, wait_for=None)
    elif tr == 'saved':
        update_fields.update(runner='idle', term_idle=1)
    update_task_fn(**update_fields)
    paused = req_metrics._get(t, 'paused', 0)
    req_metrics.on_transition(db, task_id, event_kind='ai_handoff', prev_state=prev_state, new_state=new_state,
                              prev_paused=paused, new_paused=paused, now=now, harness=from_info.get('harness'))

    session_on_handoff(db, task_id, eff_run, tr, now)

    gid = rg_obj.get('group_id') if isinstance(rg_obj, dict) else None
    db.execute(
        'INSERT INTO handoff_packet('
        'packet_id,parent_packet_id,task_id,run_id,group_id,from_harness,from_role,to_role,'
        'target_harness,packet_sha256,body_json,created_at,consumed_at,consumed_by_session)'
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)',
        (
            packet_id, parent_id, task_id, eff_run, gid, from_info.get('harness'), from_info.get('role'),
            parsed['target_role'], parsed['preferred_harness'], packet['packet_sha256'], body_json, now,
        ),
    )

    if _has_table(db, 'notification_outbox'):
        outbox_id = 'ntf_' + _sha(_canonical([packet_id, 'handoff', now]))[:12]
        outbox_kind = 'handoff_dispatch_' + parsed['dispatch'] if parsed['dispatch'] != 'false' else 'handoff_created'
        prio = 'P0' if parsed['findings']['high'] else 'P1'
        outbox_payload = _canonical(dict(
            packet_id=packet_id, task_id=task_id, run_id=eff_run, group_id=gid,
            to_role=parsed['target_role'], preferred_harness=parsed['preferred_harness'],
            dispatch=parsed['dispatch'], high_findings=len(parsed['findings']['high']),
            not_run=len(parsed['not_run']), packet_sha256=packet['packet_sha256'],
        ))
        db.execute(
            'INSERT OR IGNORE INTO notification_outbox('
            'id,idempotency_key,task_id,run_id,packet_id,priority,kind,payload_json,state,'
            'attempts,next_attempt_at,last_error,created_at,sent_at)'
            " VALUES (?,?,?,?,?,?,?,?,'pending',0,?,NULL,?,NULL)",
            (outbox_id, f'handoff:{packet_id}', task_id, eff_run, packet_id, prio,
             outbox_kind, outbox_payload, now, now),
        )

    event_meta = {'handoff': True, 'packet_id': packet_id}
    if new_state != prev_state:
        event_meta['from'] = prev_state
        event_meta['to'] = new_state
    if isinstance(rg_obj, dict) and rg_obj.get('group_spec_sha256'):
        event_meta['group_spec_sha256'] = rg_obj['group_spec_sha256']
        if gid:
            event_meta['group_id'] = gid

    return packet, warnings, event_meta


def get_packet(db, packet_id):
    """Fetch and SHA-256 verify a persisted tt.handoff.v1 packet."""
    _req(migrate.ai_native_supported(db), 'ai_native_unavailable',
         'Handoff packets require migration 005 (track migrate --ai-native).')
    pid = _check_id(packet_id, 'packet_id')
    row = db.execute('SELECT packet_sha256,body_json,consumed_at,consumed_by_session FROM handoff_packet WHERE packet_id=?',
                     (pid,)).fetchone()
    _req(row is not None, 'packet_missing', f'Unknown handoff packet: {pid}', detail=dict(packet_id=pid))
    try:
        packet = json.loads(row['body_json'])
    except ValueError:
        raise HandoffError('packet_corrupt', 'Stored handoff packet is not valid JSON.', exit_code=3,
                           detail=dict(packet_id=pid))
    if not verify_packet(packet) or not hmac.compare_digest(packet['packet_sha256'], row['packet_sha256']):
        raise HandoffError('packet_corrupt', 'Handoff packet SHA-256 verification failed.', exit_code=3,
                           detail=dict(packet_id=pid))
    return packet, dict(consumed_at=row['consumed_at'], consumed_by_session=row['consumed_by_session'])


def list_packets(db, *, task_id=None, group_id=None, limit=20):
    _req(migrate.ai_native_supported(db), 'ai_native_unavailable',
         'Handoff packets require migration 005 (track migrate --ai-native).')
    _req(type(limit) is int and 1 <= limit <= 100, 'invalid_input', 'limit must be 1..100.')
    clauses, args = [], []
    if task_id is not None:
        clauses.append('task_id=?')
        args.append(_check_id(task_id, 'task_id'))
    if group_id is not None:
        clauses.append('group_id=?')
        args.append(_check_id(group_id, 'group_id', group_bridge.GROUP_ID))
    where = (' WHERE ' + ' AND '.join(clauses)) if clauses else ''
    args.append(limit)
    rows = db.execute(
        'SELECT packet_id,parent_packet_id,task_id,run_id,group_id,from_harness,from_role,'
        'to_role,target_harness,packet_sha256,created_at,consumed_at,consumed_by_session'
        f' FROM handoff_packet{where} ORDER BY created_at DESC,rowid DESC LIMIT ?',
        args,
    ).fetchall()
    return [dict(r) for r in rows]


def _fmt_finding(item):
    parts = [item['summary']]
    if item.get('code'):
        parts.insert(0, f"[{item['code']}]")
    if item.get('ref') or item.get('path'):
        parts.append(f"({item.get('ref') or item.get('path')})")
    return ' '.join(parts)


def render_packet(packet, fmt='json'):
    """Render a verified tt.handoff.v1 packet into json, concise prompt, or structured markdown."""
    _req(fmt in FORMATS, 'invalid_input', 'format must be json, prompt or md.', detail=dict(field='format'))
    _req(verify_packet(packet), 'packet_corrupt', 'Handoff packet SHA-256 verification failed.', exit_code=3)
    if fmt == 'json':
        return _canonical(packet)

    t = packet['task']
    frm = packet['from']
    to = packet['to']
    rg = packet.get('requirement_group')
    git = packet.get('git')
    ev = packet['evidence']
    m = packet['metrics']
    oi = packet['open_items']
    ni = packet['next_instruction']
    high = ev['findings']['high']
    advisory = ev['findings']['advisory']
    not_run = ev['not_run']

    if fmt == 'prompt':
        lines = [
            f"HANDOFF {packet['packet_id']} ({SCHEMA})",
            f"Task: {t['id']} [{t['project']}] state={t['state']} seg={t['segment']} rev={t['rev']} run={t['run_id']}",
            f"Title: {t['title']}",
            f"Route: from {frm.get('harness') or 'unknown'}({frm.get('role')}) -> to role={to['role']}"
            + (f" prefer={to['preferred_harness']}" if to.get('preferred_harness') else '')
            + (f" exclude={','.join(to['exclude_harnesses'])}" if to.get('exclude_harnesses') else ''),
        ]
        if rg:
            lines.append(f"Group: {rg.get('group_id')} spec_sha={rg.get('group_spec_sha256')}")
            if rg.get('refined_spec'):
                lines.append(f"Spec: {rg['refined_spec']}")
            if rg.get('split_rationale'):
                lines.append(f"Split: {rg['split_rationale']}")
            q = rg.get('original_quote')
            if isinstance(q, dict) and q.get('excerpt'):
                lines.append(f"Quote({q.get('ref')}): {q['excerpt']}")
        if git:
            lines.append(f"Git({git['repo_alias']}): branch={git['branch']} base={git['base_sha'][:12]} "
                         f"head={git['head_sha'][:12]} dirty={git['dirty']} files={len(git['changed_files'])}")
            if git['changed_files']:
                lines.append('Changed: ' + ', '.join(git['changed_files']))
        if ev['verified_checks']:
            lines.append('Verified checks:')
            for c in ev['verified_checks']:
                lines.append(f"  - {c.get('kind', 'check')} {c.get('cmd', '')} exit={c.get('exit_code')} {c.get('summary', '')}".strip())
        if not_run:
            lines.append('Not run (unverified):')
            for nr in not_run:
                lines.append(f"  - {nr['check']}: {nr['reason']}")
        if high:
            lines.append('High findings (blocking):')
            for h in high:
                lines.append('  - ' + _fmt_finding(h))
        if advisory:
            lines.append('Advisory findings (non-blocking):')
            for a in advisory:
                lines.append('  - ' + _fmt_finding(a))
        if ev['artifacts']:
            lines.append('Artifacts:')
            for art in ev['artifacts']:
                lines.append(f"  - [{art['kind']}] {art['path']} sha256={art['sha256'][:12]}")
        for label, key in (('Blockers', 'blockers'), ('Decisions needed', 'decisions_needed'), ('Known risks', 'known_risks')):
            if oi[key]:
                lines.append(f"{label}: " + '; '.join(oi[key]))
        lines.append(f"Objective: {ni['objective']}")
        if ni['constraints']:
            lines.append('Constraints: ' + '; '.join(ni['constraints']))
        lines.append('Completion op: ' + _canonical(ni['completion_op']))
        lines.append(f"packet_sha256={packet['packet_sha256']}")
        return '\n'.join(lines) + '\n'

    # Markdown format
    lines = [
        f"# Handoff Packet `{packet['packet_id']}`",
        '',
        '## Task & Routing',
        f"- **Schema**: `{SCHEMA}` | **SHA-256**: `{packet['packet_sha256']}`",
        f"- **Task**: `{t['id']}` (`{t['project']}`) — {t['title']}",
        f"- **State**: `{t['state']}` | **Segment**: `{t['segment']}` | **Rev**: `{t['rev']}` | **Run**: `{t['run_id']}`",
        f"- **From**: `{frm.get('harness') or 'unknown'}` ({frm.get('role')}, session `{frm.get('session_key') or 'none'}`)",
        f"- **To**: role `{to['role']}`"
        + (f", preferred `{to['preferred_harness']}`" if to.get('preferred_harness') else '')
        + (f", exclude `{', '.join(to['exclude_harnesses'])}`" if to.get('exclude_harnesses') else ''),
        '',
    ]
    if rg:
        lines.extend([
            '## Requirement Group',
            f"- **Group ID**: `{rg.get('group_id')}`",
            f"- **Spec SHA-256**: `{rg.get('group_spec_sha256')}`",
        ])
        if rg.get('refined_spec'):
            lines.append(f"- **Refined Spec**: {rg['refined_spec']}")
        if rg.get('split_rationale'):
            lines.append(f"- **Split Rationale**: {rg['split_rationale']}")
        q = rg.get('original_quote')
        if isinstance(q, dict) and (q.get('excerpt') or q.get('ref')):
            lines.append(f"- **Original Quote** (`{q.get('ref')}`, sha256 `{q.get('sha256', '')[:12]}`): > {q.get('excerpt', '')}")
        lines.append('')
    if git:
        lines.extend([
            '## Git Context',
            f"- **Repo**: `{git['repo_alias']}` | **Branch**: `{git['branch']}` | **Dirty**: `{git['dirty']}`",
            f"- **Base**: `{git['base_sha']}` | **Head**: `{git['head_sha']}`",
            f"- **Changed Files**: {', '.join(f'`{f}`' for f in git['changed_files']) if git['changed_files'] else 'none'}",
            '',
        ])
    lines.append('## Verification & Findings')
    lines.append('### Verified Checks')
    if ev['verified_checks']:
        for c in ev['verified_checks']:
            lines.append(f"- `{c.get('kind', 'check')}` `{c.get('cmd', '')}` (exit `{c.get('exit_code')}`): {c.get('summary', '')}")
    else:
        lines.append('- None recorded')
    lines.append('### Not Run')
    if not_run:
        for nr in not_run:
            lines.append(f"- `{nr['check']}`: {nr['reason']}")
    else:
        lines.append('- None')
    lines.append('### Blocking Findings (High)')
    if high:
        for h in high:
            lines.append('- ' + _fmt_finding(h))
    else:
        lines.append('- None')
    lines.append('### Advisory Findings')
    if advisory:
        for a in advisory:
            lines.append('- ' + _fmt_finding(a))
    else:
        lines.append('- None')
    if ev['artifacts']:
        lines.append('### Artifacts')
        for art in ev['artifacts']:
            lines.append(f"- `{art['kind']}` `{art['path']}` (`{art['sha256']}`)")
    lines.extend([
        '',
        '## Metrics',
        f"- active={m['active_sec']}s, queue_wait={m['queue_wait_sec']}s, blocked={m['blocked_sec']}s, "
        f"stall={m['stall_sec']}s, rework={m['rework_count']}, handoffs={m['handoff_count']}, "
        f"runs={m['harness_runs']}, switches={m['harness_switches']}, harnesses={', '.join(m['harnesses_used']) or 'none'}",
        '',
        '## Open Items',
        f"- **Blockers**: {', '.join(oi['blockers']) or 'none'}",
        f"- **Decisions Needed**: {', '.join(oi['decisions_needed']) or 'none'}",
        f"- **Known Risks**: {', '.join(oi['known_risks']) or 'none'}",
        '',
        '## Next Instruction',
        f"- **Objective**: {ni['objective']}",
        f"- **Constraints**: {', '.join(ni['constraints']) or 'none'}",
        '```json',
        _canonical(ni['completion_op']),
        '```',
        '',
    ])
    return '\n'.join(lines)
