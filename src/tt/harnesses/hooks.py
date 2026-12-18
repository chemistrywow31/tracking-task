"""Unified event ingress for multi-harness hooks (tt hook <harness> <event>).

Supports the 6 canonical tt.hook.v1 events:
  - session_started  (bind external_session_id, promote claiming -> running)
  - progress         (heartbeat / progress update, settle active_sec & stall_sec)
  - completed        (offline-verified evidence only; blocking high findings / guardrail deny
                      prevent silent review promotion; explicit not_run always preserved)
  - blocked          (transition to blocked, release session, enqueue P0 outbox)
  - decision_needed  (open structured card, transition to decision, enqueue P0 outbox)
  - quota_limited    (transactional quota_snapshot write-back + cooldown + outbox)

Enforces idempotent deduplication via hook_delivery(harness, dedupe_key), run_id fencing,
O_NOFOLLOW artifact verification strictly outside BEGIN IMMEDIATE, and strip-before-full-scan
secret rejection with zero leakage to DB or logs.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import sqlite3
import time
from typing import Any, Dict, Mapping, Optional, Tuple

from .. import handoff as handoff_mod, merge, migrate, paths
from . import notifiers, registry as registry_mod, spi

MAX_HOOK_BYTES = 64 * 1024
DEFAULT_LEASE_SEC = 1800
DEFAULT_CARD_DUE_SEC = 14400
DEFAULT_QUOTA_COOLDOWN_SEC = 900
SESSION_PLACEHOLDER = 'tt-session-pending'
QUOTA_STATES = ('exhausted', 'low', 'ok', 'unknown')
QUOTA_COLUMNS = (
    'harness', 'pool', 'origin', 'state', 'remaining_fraction', 'resets_at',
    'window_label', 'windows', 'source', 'detail_code', 'observed_at',
    'checked_at', 'expires_at', 'note',
)


class HookError(spi.SpiError):
    """Structured error from hook ingestion."""


def _now(now: Optional[int]) -> int:
    return int(time.time()) if now is None else int(now)


@contextmanager
def _write_tx(db: sqlite3.Connection):
    if db.in_transaction:
        yield
        return
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        if db.in_transaction:
            db.rollback()
        raise


def _check_override_id(val: Optional[str], field: str, pattern) -> Optional[str]:
    if val is None:
        return None
    return spi.check_identifier(val, field, pattern)


def _check_session_id(val: Optional[str]) -> Optional[str]:
    if val is None:
        return None
    cleaned = spi.check_text(val, 256, 'external_session_id')
    if cleaned == SESSION_PLACEHOLDER:
        raise HookError('session_placeholder', 'Placeholder session is not allowed.', http_status=422)
    return cleaned


def _compute_dedupe_key(event: spi.CanonicalHookEvent, payload: Mapping[str, Any], occurred_at: int,
                        *, effective_run_id: Optional[str] = None) -> str:
    ev = event.canonical_event
    if event.native_event_id:
        nid = event.native_event_id
        if spi.IDENTIFIER.fullmatch(nid) and len(nid) <= 80:
            return f'ev:{ev}:{nid}'
        return f'ev:{ev}:' + spi.sha256_hex(nid)[:40]
    payload_digest = spi.sha256_hex(spi.canonical_json(dict(payload)))
    bucket = int(occurred_at) // 60
    return spi.sha256_hex(spi.canonical_json([
        event.harness,
        event.external_session_id,
        ev,
        event.task_id,
        effective_run_id if effective_run_id is not None else event.run_id,
        bucket,
        payload_digest,
    ]))[:40]


def _outbox_idem_key(harness_id: str, dedupe_key: str) -> str:
    raw = f'hook:{harness_id}:{dedupe_key}'
    if len(raw) <= 128:
        return raw
    return f'hook:{harness_id[:32]}:{spi.sha256_hex(raw)[:40]}'


def _lookup_session_binding(db: sqlite3.Connection, harness_id: str, ext_session_id: Optional[str],
                            task_id: Optional[str] = None) -> Optional[sqlite3.Row]:
    if ext_session_id is None:
        return None
    if task_id is not None:
        row = db.execute(
            'SELECT session_key,task_id,run_id,state,external_session_id FROM harness_session'
            ' WHERE harness=? AND external_session_id=? AND task_id=?'
            ' ORDER BY started_at DESC, rowid DESC LIMIT 1',
            (harness_id, ext_session_id, task_id),
        ).fetchone()
        if row is not None:
            return row
    return db.execute(
        'SELECT session_key,task_id,run_id,state,external_session_id FROM harness_session'
        ' WHERE harness=? AND external_session_id=?'
        ' ORDER BY started_at DESC, rowid DESC LIMIT 1',
        (harness_id, ext_session_id),
    ).fetchone()


def _verify_completed_evidence_offline(db: sqlite3.Connection, task_id: Optional[str],
                                       evidence: Optional[Mapping[str, Any]]) -> Tuple[bool, bool, Optional[str], Optional[str]]:
    """Verify commit_sha and artifact_path strictly OUTSIDE BEGIN IMMEDIATE."""
    assert not db.in_transaction, 'external evidence verification must run outside write transaction'
    if not evidence or not isinstance(evidence, Mapping):
        return False, False, None, None

    commit_sha = evidence.get('commit_sha')
    artifact_path = evidence.get('artifact_path')
    if commit_sha is not None:
        if not (isinstance(commit_sha, str) and spi.HEX_SHA.fullmatch(commit_sha)):
            raise HookError('invalid_input', 'evidence.commit_sha must be 7..40 lowercase hex chars.')
    if artifact_path is not None:
        artifact_path = spi.check_text(artifact_path, 1024, 'evidence.artifact_path')

    project = None
    if task_id is not None:
        row = db.execute('SELECT project FROM task WHERE id=?', (task_id,)).fetchone()
        project = row['project'] if row else None

    commit_verified = False
    if commit_sha is not None and project is not None:
        try:
            repo = paths.repository(project)
        except ValueError:
            repo = None
        if repo is not None and repo.get('target_kind') != 'artifact' and repo.get('path'):
            try:
                res = merge._git(repo['path'], 'rev-parse', '--verify', '--quiet', commit_sha + '^{commit}')
                commit_verified = res.returncode == 0
            except merge.MergeError:
                commit_verified = False

    artifact_verified = False
    artifact_sha = None
    if artifact_path is not None and project is not None:
        base_dir = handoff_mod._artifact_base_dir(project)
        if base_dir is not None:
            try:
                artifact_sha, _ = handoff_mod.read_artifact_nofollow(base_dir, artifact_path)
                artifact_verified = True
            except handoff_mod.HandoffError as exc:
                if exc.code in ('artifact_outside', 'artifact_unsafe', 'sensitive_input'):
                    raise HookError(exc.code, exc.message, exit_code=exc.exit_code, http_status=422) from None
                artifact_verified = False
    return commit_verified, artifact_verified, commit_sha, artifact_sha


def _validate_decision_spec(event: spi.CanonicalHookEvent, dedupe_key: str, task_id: str, now: int) -> dict:
    dec = event.decision if isinstance(event.decision, dict) else {}
    q_raw = dec.get('question') or event.summary or 'Decision required by harness'
    question = spi.check_text(q_raw, 200, 'decision.question')
    opts_raw = dec.get('options')
    if opts_raw is None:
        norm_opts = ['continue', 'abort']
    else:
        if not isinstance(opts_raw, list) or not (2 <= len(opts_raw) <= 8):
            raise HookError('invalid_input', 'decision.options must have 2..8 items.', detail=dict(field='decision.options'))
        norm_opts = [spi.check_text(o, 64, 'decision.options') for o in opts_raw]
        if len(set(norm_opts)) != len(norm_opts):
            raise HookError('invalid_input', 'decision.options must be distinct.', detail=dict(field='decision.options'))
    advice = dec.get('advice', norm_opts[0])
    fallback = dec.get('fallback', advice)
    if advice not in norm_opts or fallback not in norm_opts:
        raise HookError('invalid_input', 'decision.advice and decision.fallback must be in options.')
    due_sec = dec.get('due_sec', DEFAULT_CARD_DUE_SEC)
    if type(due_sec) is not int or not (60 <= due_sec <= 604800):
        raise HookError('invalid_input', 'decision.due_sec must be 60..604800.')
    scope = spi.check_identifier(dec.get('scope', event.blocker_code or 'hook_decision'), 'decision.scope', spi.REASON_CODE)
    card_id = (
        spi.check_identifier(dec['card_id'], 'decision.card_id', spi.IDENTIFIER)
        if dec.get('card_id') is not None
        else 'card-' + spi.sha256_hex(spi.canonical_json([event.harness, dedupe_key, task_id]))[:12]
    )
    reason = spi.check_text(event.summary or question, 200, 'decision.reason')
    return dict(
        card_id=card_id,
        scope=scope,
        question=question,
        options=norm_opts,
        advice=advice,
        fallback=fallback,
        reason=reason,
        due_at=now + due_sec,
    )


def _validate_quota_signal(event: spi.CanonicalHookEvent, now: int, occurred_at: int) -> dict:
    sig = event.quota_signal if isinstance(event.quota_signal, dict) else {}
    state = sig.get('state', 'exhausted')
    if state not in QUOTA_STATES:
        raise HookError('invalid_input', 'quota_signal.state must be exhausted, low, ok or unknown.')
    pool = spi.check_identifier(sig.get('pool', 'default'), 'quota_signal.pool', spi.HARNESS_ID)
    rem = sig.get('remaining_fraction')
    if rem is not None:
        if isinstance(rem, bool) or not isinstance(rem, (int, float)) or not (0.0 <= float(rem) <= 1.0):
            raise HookError('invalid_input', 'quota_signal.remaining_fraction must be 0.0..1.0.')
        rem = round(float(rem), 6)
    resets_at = sig.get('resets_at')
    if resets_at is not None and (type(resets_at) is not int or resets_at < 0):
        raise HookError('invalid_input', 'quota_signal.resets_at must be a non-negative integer.')
    cooldown = sig.get('cooldown_sec', DEFAULT_QUOTA_COOLDOWN_SEC)
    if type(cooldown) is not int or not (60 <= cooldown <= 7 * 86400):
        raise HookError('invalid_input', 'quota_signal.cooldown_sec must be 60..604800.')
    detail_code = spi.check_identifier(sig.get('detail_code', 'rate_limited'), 'quota_signal.detail_code', spi.REASON_CODE)
    expires_at = max(now + cooldown, resets_at or 0, now + 60)
    note = None
    if event.summary:
        clean_note = spi.assert_secret_free(event.summary, 'quota_signal.note')
        note = spi.check_text(clean_note[:200], 200, 'quota_signal.note')
    return dict(
        harness=event.harness,
        pool=pool,
        state=state,
        remaining_fraction=rem,
        resets_at=resets_at,
        window_label=None,
        windows='[]',
        source=f'hook:{event.harness}',
        detail_code=detail_code,
        observed_at=occurred_at,
        checked_at=now,
        expires_at=expires_at,
        note=note,
    )


def _upsert_quota_tx(db: sqlite3.Connection, entry: dict, now: int) -> bool:
    old = db.execute(
        "SELECT state FROM quota_snapshot WHERE harness=? AND pool=? AND origin='adapter'",
        (entry['harness'], entry['pool']),
    ).fetchone()
    vals = dict(entry, origin='adapter')
    db.execute(
        'INSERT INTO quota_snapshot (' + ','.join(QUOTA_COLUMNS) + ') VALUES (' + ','.join('?' * len(QUOTA_COLUMNS)) + ')'
        ' ON CONFLICT(harness, pool, origin) DO UPDATE SET '
        + ','.join(f'{c}=excluded.{c}' for c in QUOTA_COLUMNS[3:]),
        tuple(vals[c] for c in QUOTA_COLUMNS),
    )
    if old is not None and old[0] == entry['state']:
        return False
    ev_key = f"{entry['harness']}:{entry['pool']}:adapter:{entry['checked_at']}"
    ev_text = f"{entry['harness']}/{entry['pool']} {old[0] if old else '∅'} → {entry['state']} src={entry['source']} detail={entry['detail_code']}"
    db.execute(
        'INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)'
        ' VALUES (?,?,?,?,?,?,?,?)',
        ('tt-quota', ev_key, None, None, 'quota_state', now, now, ev_text),
    )
    return True


def _upsert_session_active(db: sqlite3.Connection, task_id: str, run_id: Optional[str], harness: str,
                           ext_session_id: Optional[str], now: int, lease_sec: int = DEFAULT_LEASE_SEC) -> str:
    if run_id is not None:
        row = db.execute(
            "SELECT session_key,external_session_id FROM harness_session"
            " WHERE task_id=? AND harness=? AND (run_id=? OR run_id IS NULL) AND state IN ('active','idle')"
            ' ORDER BY started_at DESC, rowid DESC LIMIT 1',
            (task_id, harness, run_id),
        ).fetchone()
    else:
        row = db.execute(
            "SELECT session_key,external_session_id FROM harness_session"
            " WHERE task_id=? AND harness=? AND run_id IS NULL AND state IN ('active','idle')"
            ' ORDER BY started_at DESC, rowid DESC LIMIT 1',
            (task_id, harness),
        ).fetchone()
    if row is not None:
        db.execute(
            "UPDATE harness_session SET state='active',run_id=COALESCE(run_id,?),"
            'external_session_id=COALESCE(external_session_id,?),last_seen_at=?,lease_until=? WHERE session_key=?',
            (run_id, ext_session_id, now, now + lease_sec, row['session_key']),
        )
        return row['session_key']
    skey = 'hs_' + spi.sha256_hex(spi.canonical_json([task_id, run_id, harness, ext_session_id, now]))[:12]
    db.execute(
        'INSERT OR REPLACE INTO harness_session('
        'session_key,task_id,run_id,harness,model,effort,role,substrate,external_session_id,handle,'
        "worktree_path,state,lease_until,started_at,last_seen_at,ended_at) VALUES (?,?,?,?,NULL,NULL,NULL,NULL,?,NULL,NULL,'active',?,?,?,NULL)",
        (skey, task_id, run_id, harness, ext_session_id, now + lease_sec, now, now),
    )
    return skey


def _stale_reason(db: sqlite3.Connection, task: sqlite3.Row, harness_id: str,
                  eff_event_run: Optional[str], ext_session_id: Optional[str],
                  matched_session: Optional[sqlite3.Row]) -> Optional[str]:
    """Return stale detail_code if the hook targets an old run or ended/foreign session, else None."""
    active_run = task['run_id']
    if matched_session is not None:
        if matched_session['task_id'] != task['id']:
            return 'stale_session'
        if matched_session['state'] not in ('active', 'idle'):
            if eff_event_run is not None and eff_event_run != active_run:
                return 'stale_run_id'
            return 'stale_session'
    if eff_event_run is not None:
        if active_run is None or eff_event_run != active_run:
            return 'stale_run_id'
    if ext_session_id is not None and active_run is not None:
        active_sess = db.execute(
            "SELECT external_session_id FROM harness_session"
            " WHERE task_id=? AND harness=? AND run_id=? AND state IN ('active','idle')"
            ' ORDER BY started_at DESC, rowid DESC LIMIT 1',
            (task['id'], harness_id, active_run),
        ).fetchone()
        if active_sess is not None and active_sess['external_session_id'] is not None and active_sess['external_session_id'] != ext_session_id:
            return 'session_mismatch'
    return None


def _record_hook_event(db: sqlite3.Connection, harness: str, dedupe_key: str, task_id: Optional[str],
                       run_id: Optional[str], kind: str, occurred_at: int, now: int, detail: dict) -> None:
    body = spi.canonical_json(detail)
    if spi.has_sensitive_data(body):
        raise HookError('sensitive_input', 'Hook event detail contains sensitive data.', http_status=422)
    db.execute(
        'INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref)'
        ' VALUES (?,?,?,?,?,?,?,?)',
        ('tt-hook', f'{harness}:{dedupe_key}', task_id, run_id, kind, occurred_at, now, body[:2000]),
    )


def _insert_delivery(db: sqlite3.Connection, harness: str, dedupe_key: str, raw_event: str,
                     canonical_event: Optional[str], task_id: Optional[str], run_id: Optional[str],
                     ext_session_id: Optional[str], status: str, detail_code: Optional[str],
                     occurred_at: int, now: int) -> None:
    db.execute(
        'INSERT OR IGNORE INTO hook_delivery('
        'harness,dedupe_key,raw_event,canonical_event,task_id,run_id,external_session_id,'
        'status,detail_code,occurred_at,seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        (harness, dedupe_key, raw_event, canonical_event, task_id, run_id, ext_session_id,
         status, detail_code, occurred_at, now),
    )


def ingest_hook(
    db: sqlite3.Connection,
    harness: str,
    raw_event: str,
    payload: Optional[Mapping[str, Any]] = None,
    *,
    task_id: Optional[str] = None,
    run_id: Optional[str] = None,
    session_id: Optional[str] = None,
    now: Optional[int] = None,
    registry: Optional[registry_mod.HarnessRegistry] = None,
    config_path: Optional[Any] = None,
) -> dict:
    """Ingest a single native hook event into tt with dedupe, run_id fencing, metrics, quota, and outbox."""
    ts = _now(now)
    if not migrate.ai_native_supported(db):
        raise HookError(
            'ai_native_unavailable',
            'Hook ingress requires migration 005 (track migrate --ai-native).',
            exit_code=4,
            http_status=409,
        )

    # 1. Validate & full-scan every string field BEFORE any truncation or DB write.
    harness_id = spi.check_identifier(harness, 'harness', spi.HARNESS_ID)
    raw_ev = spi.check_text(raw_event, 128, 'raw_event')
    if payload is None:
        body: Dict[str, Any] = {}
    elif isinstance(payload, Mapping):
        body = dict(payload)
    else:
        raise HookError('invalid_input', 'Hook payload must be a JSON object.')
    if len(spi.canonical_json(body).encode('utf-8')) > MAX_HOOK_BYTES:
        raise HookError('input_too_large', f'Hook payload exceeds {MAX_HOOK_BYTES} bytes.', http_status=413)
    spi.scan_object_recursive(body, 'payload')

    ov_task = _check_override_id(task_id, 'task_id', spi.IDENTIFIER)
    ov_run = _check_override_id(run_id, 'run_id', spi.RUN_ID_RE)
    ov_sess = _check_session_id(session_id)

    reg = registry if registry is not None else registry_mod.HarnessRegistry.from_environment(path=config_path)
    adapter = reg.get_adapter(harness_id)
    meta = dict(task_id=ov_task, run_id=ov_run, session_id=ov_sess)
    event = adapter.normalize_hook(raw_ev, body, meta)

    if event is None:
        occ = ts
        dedupe_key = spi.sha256_hex(spi.canonical_json([harness_id, raw_ev, ov_sess, ov_task, ov_run, occ // 60, body]))[:40]
        with _write_tx(db):
            existing = db.execute(
                'SELECT status,canonical_event,task_id,run_id,detail_code FROM hook_delivery WHERE harness=? AND dedupe_key=?',
                (harness_id, dedupe_key),
            ).fetchone()
            if existing is not None:
                return dict(ok=True, v=1, harness=harness_id, raw_event=raw_ev, canonical_event=existing['canonical_event'],
                            dedupe_key=dedupe_key, deduplicated=True, ignored_stale_run=existing['status'] == 'ignored_stale_run',
                            status=existing['status'], detail_code=existing['detail_code'],
                            task_id=existing['task_id'], run_id=existing['run_id'])
            _insert_delivery(db, harness_id, dedupe_key, raw_ev, None, None, ov_run, ov_sess,
                             'noop', 'ignored_raw_event', occ, ts)
        return dict(ok=True, v=1, harness=harness_id, raw_event=raw_ev, canonical_event=None,
                    dedupe_key=dedupe_key, deduplicated=False, ignored_stale_run=False,
                    status='noop', detail_code='ignored_raw_event', task_id=None, run_id=ov_run)

    # Validate external_session_id on normalized event too (placeholder guard).
    if event.external_session_id is not None:
        _check_session_id(event.external_session_id)

    occurred_at = event.occurred_at if event.occurred_at is not None else ts
    verification_dict = event.verification.to_dict()
    guardrail_dict = event.guardrail.to_dict() if event.guardrail else None

    # Pre-resolve task_id + session binding (read-only) so offline evidence verification runs outside BEGIN IMMEDIATE.
    pre_session = _lookup_session_binding(db, harness_id, event.external_session_id, event.task_id)
    resolved_tid = event.task_id if event.task_id is not None else (pre_session['task_id'] if pre_session is not None else None)
    pre_run = event.run_id if event.run_id is not None else (pre_session['run_id'] if pre_session is not None else None)
    dedupe_key = _compute_dedupe_key(event, body, occurred_at, effective_run_id=pre_run)

    commit_verified = artifact_verified = False
    commit_sha = artifact_sha = None
    if event.canonical_event == 'completed':
        pre_task = db.execute('SELECT * FROM task WHERE id=?', (resolved_tid,)).fetchone() if resolved_tid is not None else None
        is_pre_stale = (
            pre_task is not None
            and _stale_reason(db, pre_task, harness_id, pre_run, event.external_session_id, pre_session) is not None
        )
        if not is_pre_stale:
            commit_verified, artifact_verified, commit_sha, artifact_sha = _verify_completed_evidence_offline(
                db, resolved_tid, event.evidence
            )

    quota_entry = _validate_quota_signal(event, ts, occurred_at) if event.canonical_event == 'quota_limited' else None

    # 2. Single transactional state update (zero subprocesses inside BEGIN IMMEDIATE).
    with _write_tx(db):
        # Resolve task and session binding inside transaction (preserving session run_id and state).
        matched_session = _lookup_session_binding(db, harness_id, event.external_session_id, event.task_id)
        tid = event.task_id if event.task_id is not None else (matched_session['task_id'] if matched_session is not None else None)
        eff_event_run = event.run_id if event.run_id is not None else (matched_session['run_id'] if matched_session is not None else None)
        dedupe_key = _compute_dedupe_key(event, body, occurred_at, effective_run_id=eff_event_run)

        existing = db.execute(
            'SELECT status,canonical_event,task_id,run_id,detail_code FROM hook_delivery WHERE harness=? AND dedupe_key=?',
            (harness_id, dedupe_key),
        ).fetchone()
        if existing is not None:
            return dict(
                ok=True, v=1, harness=harness_id, raw_event=raw_ev,
                canonical_event=existing['canonical_event'], dedupe_key=dedupe_key,
                deduplicated=True, ignored_stale_run=existing['status'] == 'ignored_stale_run',
                status=existing['status'], detail_code=existing['detail_code'],
                task_id=existing['task_id'], run_id=existing['run_id'],
                verification=verification_dict, guardrail=guardrail_dict,
            )

        task = None
        if tid is not None:
            task = db.execute('SELECT * FROM task WHERE id=?', (tid,)).fetchone()
            if task is None:
                raise HookError('missing', f'Unknown task: {tid}', http_status=404, detail=dict(task_id=tid))

        # Unbound non-quota event -> safe noop audit record (no FK violation).
        if task is None and event.canonical_event != 'quota_limited':
            _insert_delivery(db, harness_id, dedupe_key, raw_ev, event.canonical_event, None, eff_event_run,
                             event.external_session_id, 'noop', 'unbound_task', occurred_at, ts)
            return dict(
                ok=True, v=1, harness=harness_id, raw_event=raw_ev, canonical_event=event.canonical_event,
                dedupe_key=dedupe_key, deduplicated=False, ignored_stale_run=False,
                status='noop', detail_code='unbound_task', task_id=None, run_id=eff_event_run,
                verification=verification_dict, guardrail=guardrail_dict,
            )

        # run_id & ended/foreign session fencing: stale run/session never overwrites active run or session.
        if task is not None:
            stale_code = _stale_reason(db, task, harness_id, eff_event_run, event.external_session_id, matched_session)
            if stale_code is not None:
                _insert_delivery(db, harness_id, dedupe_key, raw_ev, event.canonical_event, task['id'], eff_event_run,
                                 event.external_session_id, 'ignored_stale_run', stale_code, occurred_at, ts)
                return dict(
                    ok=True, v=1, harness=harness_id, raw_event=raw_ev, canonical_event=event.canonical_event,
                    dedupe_key=dedupe_key, deduplicated=False, ignored_stale_run=True,
                    status='ignored_stale_run', detail_code=stale_code,
                    task_id=task['id'], run_id=eff_event_run, active_run_id=task['run_id'],
                    verification=verification_dict, guardrail=guardrail_dict,
                )

        # Never mutate an already closed task (except harness-level quota_limited).
        if task is not None and task['state'] == 'closed' and event.canonical_event != 'quota_limited':
            _insert_delivery(db, harness_id, dedupe_key, raw_ev, event.canonical_event, task['id'],
                             eff_event_run or task['run_id'], event.external_session_id,
                             'noop', 'task_closed', occurred_at, ts)
            return dict(
                ok=True, v=1, harness=harness_id, raw_event=raw_ev, canonical_event=event.canonical_event,
                dedupe_key=dedupe_key, deduplicated=False, ignored_stale_run=False,
                status='noop', detail_code='task_closed', task_id=task['id'], run_id=task['run_id'],
                verification=verification_dict, guardrail=guardrail_dict,
            )

        active_run = eff_event_run or (task['run_id'] if task is not None else None)
        detail_code = event.canonical_event
        outbox_id = None
        session_key = None
        card_id = None
        quota_changed = False

        if event.canonical_event == 'session_started':
            session_key = _upsert_session_active(db, task['id'], active_run, harness_id, event.external_session_id, ts)
            sess_hash = spi.sha256_hex(event.external_session_id) if event.external_session_id else task['session']
            if task['state'] == 'claiming':
                handoff_mod.metrics_on_claim(db, task, ts, harness=harness_id, is_rework=False)
                db.execute(
                    "UPDATE task SET state='running',rev=rev+1,ui_rev=ui_rev+1,session=?,last_action='hook-session-started',"
                    "last_at=?,signal_at=?,resumed_at=?,check_at=?,next_action='active run' WHERE id=? AND rev=?",
                    (sess_hash, ts, ts, ts, ts + DEFAULT_LEASE_SEC, task['id'], task['rev']),
                )
                detail_code = 'promoted_running'
            else:
                if task['state'] == 'running':
                    handoff_mod.metrics_on_checkpoint(db, task, ts)
                else:
                    db.execute('UPDATE harness_task_metrics SET updated_at=MAX(updated_at, ?) WHERE task_id=?',
                               (ts, task['id']))
                db.execute(
                    "UPDATE task SET rev=rev+1,ui_rev=ui_rev+1,session=?,last_action='hook-session-started',"
                    'last_at=?,signal_at=? WHERE id=? AND rev=?',
                    (sess_hash, ts, ts, task['id'], task['rev']),
                )
                detail_code = 'session_bound'
            _record_hook_event(db, harness_id, dedupe_key, task['id'], active_run, 'hook_session_started', occurred_at, ts,
                               dict(harness=harness_id, session_key=session_key, detail_code=detail_code))

        elif event.canonical_event == 'progress':
            session_key = _upsert_session_active(db, task['id'], active_run, harness_id, event.external_session_id, ts)
            if task['state'] == 'running':
                handoff_mod.metrics_on_checkpoint(db, task, ts)
                next_step = (event.summary[:200] if event.summary else task['next_action'])
                db.execute(
                    "UPDATE task SET rev=rev+1,ui_rev=ui_rev+1,last_action='hook-progress',last_at=?,signal_at=?,"
                    'check_at=?,next_action=? WHERE id=? AND rev=?',
                    (ts, ts, ts + DEFAULT_LEASE_SEC, next_step, task['id'], task['rev']),
                )
            elif task['state'] in ('claiming', 'saved'):
                db.execute('UPDATE harness_task_metrics SET updated_at=MAX(updated_at, ?) WHERE task_id=?',
                           (ts, task['id']))
                db.execute(
                    "UPDATE task SET rev=rev+1,ui_rev=ui_rev+1,last_action='hook-progress',last_at=?,signal_at=?,"
                    'check_at=? WHERE id=? AND rev=?',
                    (ts, ts, ts + DEFAULT_LEASE_SEC, task['id'], task['rev']),
                )
            _record_hook_event(db, harness_id, dedupe_key, task['id'], active_run, 'hook_progress', occurred_at, ts,
                               dict(harness=harness_id, summary=(event.summary or '')[:500], verification=verification_dict))

        elif event.canonical_event == 'completed':
            has_blocking = event.verification.has_blocking_findings or (
                event.guardrail is not None and event.guardrail.decision == 'deny'
            )
            has_verified = bool(commit_verified or artifact_verified or event.verification.verified_checks)
            if task['state'] in ('running', 'saved') and has_verified and not has_blocking:
                handoff_mod.metrics_on_complete(db, task, 'review', ts, is_rework=False)
                handoff_mod.session_on_end(db, task['id'], 'completed', ts)
                db.execute(
                    "UPDATE task SET state='review',rev=rev+1,ui_rev=ui_rev+1,term=NULL,session=NULL,runner='unknown',"
                    "term_idle=0,wait_for=NULL,last_action='hook-completed',last_at=?,check_at=?,next_action='awaiting review'"
                    ' WHERE id=? AND rev=?',
                    (ts, ts, task['id'], task['rev']),
                )
                detail_code = 'promoted_review'
                outbox_id, _ = notifiers.enqueue_notification(
                    db,
                    idempotency_key=_outbox_idem_key(harness_id, dedupe_key),
                    kind='hook_completed_review',
                    priority='P1',
                    task_id=task['id'],
                    run_id=active_run,
                    now=ts,
                    payload=dict(
                        harness=harness_id, task_id=task['id'], run_id=active_run,
                        commit_sha=commit_sha, commit_verified=commit_verified,
                        artifact_digest=(f'sha256:{artifact_sha[:40]}' if artifact_sha else None),
                        verification=verification_dict,
                        guardrail=guardrail_dict,
                    ),
                )
            else:
                if task['state'] == 'running':
                    handoff_mod.metrics_on_checkpoint(db, task, ts)
                _upsert_session_active(db, task['id'], active_run, harness_id, event.external_session_id, ts)
                if event.verification.has_blocking_findings:
                    detail_code = 'blocking_findings'
                elif event.guardrail is not None and event.guardrail.decision == 'deny':
                    detail_code = 'guardrail_denied'
                else:
                    detail_code = 'needs_verification'
                outbox_id, _ = notifiers.enqueue_notification(
                    db,
                    idempotency_key=_outbox_idem_key(harness_id, dedupe_key),
                    kind='needs_verification',
                    priority='P0' if has_blocking else 'P1',
                    task_id=task['id'],
                    run_id=active_run,
                    now=ts,
                    payload=dict(
                        harness=harness_id, task_id=task['id'], run_id=active_run,
                        reason=detail_code, commit_sha=commit_sha, commit_verified=commit_verified,
                        artifact_digest=(f'sha256:{artifact_sha[:40]}' if artifact_sha else None),
                        verification=verification_dict,
                        guardrail=guardrail_dict,
                    ),
                )
            _record_hook_event(db, harness_id, dedupe_key, task['id'], active_run, 'hook_completed', occurred_at, ts,
                               dict(harness=harness_id, detail_code=detail_code, commit_verified=commit_verified,
                                    artifact_verified=artifact_verified, verification=verification_dict))

        elif event.canonical_event == 'blocked':
            bcode = event.blocker_code or 'hook_blocked'
            detail_code = bcode
            summary_short = (event.summary or bcode)[:200]
            handoff_mod.metrics_on_block(db, task, 'blocked', ts)
            handoff_mod.session_on_end(db, task['id'], 'blocked', ts)
            db.execute(
                "UPDATE task SET state='blocked',rev=rev+1,ui_rev=ui_rev+1,term=NULL,session=NULL,runner='unknown',"
                "term_idle=0,wait_for=?,last_action='hook-blocked',last_at=?,check_at=?,next_action=? WHERE id=? AND rev=?",
                (bcode, ts, ts, summary_short, task['id'], task['rev']),
            )
            outbox_id, _ = notifiers.enqueue_notification(
                db,
                idempotency_key=_outbox_idem_key(harness_id, dedupe_key),
                kind='hook_blocked',
                priority='P0',
                task_id=task['id'],
                run_id=active_run,
                now=ts,
                payload=dict(
                    harness=harness_id, task_id=task['id'], run_id=active_run,
                    blocker_code=bcode, summary=summary_short, verification=verification_dict,
                    guardrail=guardrail_dict,
                ),
            )
            _record_hook_event(db, harness_id, dedupe_key, task['id'], active_run, 'hook_blocked', occurred_at, ts,
                               dict(harness=harness_id, blocker_code=bcode, summary=summary_short,
                                    verification=verification_dict))

        elif event.canonical_event == 'decision_needed':
            spec = _validate_decision_spec(event, dedupe_key, task['id'], ts)
            card_id = spec['card_id']
            detail_code = 'decision_opened'
            db.execute(
                'INSERT OR IGNORE INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)'
                " VALUES (?,?,?,?,?,?,?,?,'open',?)",
                (card_id, task['id'], spec['scope'], spec['question'],
                 json.dumps(spec['options'], ensure_ascii=False), spec['advice'],
                 spec['reason'], spec['fallback'], spec['due_at']),
            )
            handoff_mod.metrics_on_block(db, task, 'decision', ts)
            handoff_mod.session_on_end(db, task['id'], 'blocked', ts)
            db.execute(
                "UPDATE task SET state='decision',rev=rev+1,ui_rev=ui_rev+1,term=NULL,session=NULL,runner='unknown',"
                "term_idle=0,wait_for='owner',last_action='hook-decision',last_at=?,check_at=?,next_action=? WHERE id=? AND rev=?",
                (ts, spec['due_at'], spec['reason'][:200], task['id'], task['rev']),
            )
            outbox_id, _ = notifiers.enqueue_notification(
                db,
                idempotency_key=_outbox_idem_key(harness_id, dedupe_key),
                kind='hook_decision_needed',
                priority='P0',
                task_id=task['id'],
                run_id=active_run,
                now=ts,
                payload=dict(
                    harness=harness_id, task_id=task['id'], run_id=active_run,
                    card_id=card_id, question=spec['question'], options=spec['options'],
                    verification=verification_dict, guardrail=guardrail_dict,
                ),
            )
            _record_hook_event(db, harness_id, dedupe_key, task['id'], active_run, 'hook_decision_needed', occurred_at, ts,
                               dict(harness=harness_id, card_id=card_id, scope=spec['scope']))

        elif event.canonical_event == 'quota_limited':
            quota_changed = _upsert_quota_tx(db, quota_entry, ts)
            detail_code = quota_entry['state']
            if task is not None:
                session_key = _upsert_session_active(db, task['id'], active_run, harness_id, event.external_session_id, ts)
            outbox_id, _ = notifiers.enqueue_notification(
                db,
                idempotency_key=_outbox_idem_key(harness_id, dedupe_key),
                kind='hook_quota_limited',
                priority='P0' if quota_entry['state'] == 'exhausted' else 'P1',
                task_id=task['id'] if task is not None else None,
                run_id=active_run,
                now=ts,
                payload=dict(
                    harness=harness_id, pool=quota_entry['pool'], quota_state=quota_entry['state'],
                    expires_at=quota_entry['expires_at'], task_id=task['id'] if task is not None else None,
                    run_id=active_run, fallback_suggested=True,
                ),
            )
            _record_hook_event(db, harness_id, dedupe_key, task['id'] if task is not None else None, active_run,
                               'hook_quota_limited', occurred_at, ts,
                               dict(harness=harness_id, pool=quota_entry['pool'], state=quota_entry['state'],
                                    expires_at=quota_entry['expires_at']))

        _insert_delivery(
            db, harness_id, dedupe_key, raw_ev, event.canonical_event,
            task['id'] if task is not None else None, active_run, event.external_session_id,
            'applied', detail_code, occurred_at, ts,
        )
        fresh = db.execute('SELECT id,state,rev,ui_rev,run_id FROM task WHERE id=?', (task['id'],)).fetchone() if task is not None else None

    result = dict(
        ok=True,
        v=1,
        harness=harness_id,
        raw_event=raw_ev,
        canonical_event=event.canonical_event,
        dedupe_key=dedupe_key,
        deduplicated=False,
        ignored_stale_run=False,
        status='applied',
        detail_code=detail_code,
        task_id=fresh['id'] if fresh else None,
        run_id=fresh['run_id'] if fresh else active_run,
        task_state=fresh['state'] if fresh else None,
        task_rev=fresh['rev'] if fresh else None,
        session_key=session_key,
        card_id=card_id,
        outbox_id=outbox_id,
        verification=verification_dict,
        guardrail=guardrail_dict,
    )
    if quota_entry is not None:
        result['quota'] = dict(
            harness=quota_entry['harness'], pool=quota_entry['pool'],
            state=quota_entry['state'], expires_at=quota_entry['expires_at'],
            changed=quota_changed,
        )
    return result
