"""Task & group tracking metrics (006_req_groups): event backfill, live views, group rollup and transition hooks."""
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
import json
import math
import sqlite3
import time

OWNER_ALIASES, RUNNING_TIMEOUT, STALE_THRESHOLD, MAX_DURATION_SEC = ('owner',), 7200, 1800, 10 ** 12
CREATED_EXACT = frozenset({'add', 'ui_draft_create', 'ai_intake', 'ai_intake_item'})
STARTED_KINDS = frozenset({'dispatch', 'receipt', 'implicit-receipt', 'implicit-start', 'progress',
                           'DONE', 'SAVED', 'PLAN-READY', 'READY-LOCAL', 'ai_claim', 'ai_checkpoint'})
CLOSED_KINDS = frozenset({'merged', 'closed', 'verified-close'})
PROGRESS_KINDS = frozenset({'dispatch', 'receipt', 'implicit-receipt', 'implicit-start', 'progress',
                            'DONE', 'SAVED', 'PLAN-READY', 'READY-LOCAL', 'merged',
                            'ai_claim', 'ai_checkpoint', 'ai_handoff', 'ai_complete'})
ACTIVE_OPEN = frozenset({'dispatch', 'receipt', 'implicit-receipt', 'implicit-start', 'ai_claim'})
ACTIVE_CLOSE = frozenset({'DONE', 'PLAN-READY', 'READY-LOCAL', 'SAVED', 'BLOCKED', 'set-state', 'ui_pause',
                          'merged', 'closed', 'verified-close', 'open-card', 'card-reply', 'gate_opened',
                          'spec_ready', 'segment-advance', 'ai_complete', 'ai_block'})
BLOCKED_OPEN = frozenset({'child-blocked-parent-closed', 'BLOCKED', 'ui_pause'})
BLOCKED_CLOSE = frozenset({'dispatch', 'receipt', 'implicit-receipt', 'implicit-start', 'unlinked',
                           'dep-set-needs', 'ui_resume', 'merged', 'closed', 'verified-close', 'ai_claim'})
STATE_KINDS = frozenset({'add', 'ui_draft_create', 'ui_draft_register', 'dispatch', 'receipt', 'implicit-receipt',
                         'implicit-start', 'DONE', 'SAVED', 'PLAN-READY', 'READY-LOCAL', 'BLOCKED', 'set-state',
                         'child-blocked-parent-closed', 'unlinked', 'dep-set-needs', 'reviewed', 'segment-advance',
                         'merged', 'closed', 'verified-close', 'open-card', 'card-reply', 'gate_opened', 'spec_ready',
                         'spec_reopened', 'ai_intake', 'ai_intake_item', 'ai_claim', 'ai_handoff', 'ai_complete',
                         'ai_block'})
REVIEW_KINDS = frozenset({'DONE', 'PLAN-READY', 'READY-LOCAL', 'reviewed', 'segment-advance'})
GROUP_AUDIT = frozenset({p + s for p in ('group_', 'ui_group_') for s in ('create', 'update', 'attach', 'detach', 'reorder')})
NOOP_SIGNALS = frozenset({'set-next', 'set-title', 'ui_priority', 'ui_move', 'recheck-spread'})
COLS = ('task_id', 'created_at', 'created_at_source', 'started_at', 'closed_at', 'state_entered_at',
        'last_progress_at', 'active_run_sec', 'active_segment_since', 'blocked_sec', 'blocked_segment_since',
        'dispatch_count', 'review_rounds', 'handoff_count', 'last_harness', 'metrics_quality', 'updated_at')
UPSERT_SQL = (f"INSERT INTO task_metrics({','.join(COLS)}) VALUES ({','.join('?' * len(COLS))}) "
              f"ON CONFLICT(task_id) DO UPDATE SET " + ','.join(f'{c}=excluded.{c}' for c in COLS[1:]))

def _has(db, name):
    try:
        return bool(db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", (name,)).fetchone())
    except sqlite3.OperationalError as exc:
        if getattr(exc, 'sqlite_errorcode', 0) & 255 in (5, 6) or 'locked' in str(exc):
            raise
        return False
    except sqlite3.Error:
        return False

_REQUIRED_TM_COLS = frozenset({'task_id', 'created_at', 'metrics_quality', 'active_segment_since'})


def supported(db):
    if not _has(db, 'task_metrics'):
        return False
    try:
        cols = {r[1] for r in db.execute('PRAGMA table_info(task_metrics)')}
        return _REQUIRED_TM_COLS <= cols
    except sqlite3.OperationalError as exc:
        if getattr(exc, 'sqlite_errorcode', 0) & 255 in (5, 6) or 'locked' in str(exc):
            raise
        return False
    except sqlite3.Error:
        return False

def is_active(state, paused=0):
    return state in ('claiming', 'running') and not paused

def is_blocked_wait(state, paused=0):
    return state in ('blocked', 'waiting') or (state != 'closed' and bool(paused))

def _get(row, key, default=None):
    return row.get(key, default) if isinstance(row, dict) else (row[key] if key in row.keys() else default)

def _tenths(num, den):
    return int((Decimal(num) * 10 / Decimal(den)).quantize(Decimal(1), ROUND_HALF_UP))

def format_duration_zh(seconds):
    """Pure Chinese durations matching dashboard.format_duration_zh (no English units or tech terms)."""
    if seconds is None or isinstance(seconds, bool):
        return '—'
    try:
        seconds = float(seconds)
    except (TypeError, ValueError):
        return '—'
    if not math.isfinite(seconds) or seconds < 0 or seconds > MAX_DURATION_SEC:
        return '—'
    if seconds < 60:
        return f'{int(seconds)} 秒'
    if seconds < 3600:
        return f'{int(seconds // 60)} 分鐘'
    val, unit = (_tenths(seconds, 3600), '小時')
    if val >= 480:
        val, unit = _tenths(seconds, 86400), '天'
    whole, frac = divmod(val, 10)
    return f'{whole} {unit}' if frac == 0 else f'{whole}.{frac} {unit}'

def _compute_from_events(task, evs, merged_at, harness, now):
    """Deterministic event-interval state machine; never fabricates missing timestamps or intervals."""
    evs = [e for e in evs if e[1] not in GROUP_AUDIT]
    state, paused = task['state'], int(bool(_get(task, 'paused', 0)))
    created_at, created_src, started_at, closed_ev, state_at, prog_at = None, 'unknown', None, None, None, None
    a_since, a_tot, a_pair, paused_act = None, 0, False, False
    b_since, b_tot, b_pair, blk_state, is_p = None, 0, False, False, False
    disp_runs = {r for r, k, _, _ in evs if k in ('dispatch', 'launch') and r}
    seen_imp, dispatches, handoffs, rev_runs, rev_null, prev_rev, ai_harness = set(), 0, 0, set(), 0, False, None

    def close_a(ts):
        nonlocal a_since, a_tot, a_pair
        if a_since is not None:
            a_tot, a_since, a_pair = a_tot + max(0, ts - a_since), None, True

    def close_b(ts):
        nonlocal b_since, b_tot, b_pair
        if b_since is not None:
            b_tot, b_since, b_pair = b_tot + max(0, ts - b_since), None, True

    for run_id, kind, at, ev_ref in evs:
        ref = ev_ref or ''
        if kind in CREATED_EXACT and (created_src != 'exact' or at < created_at):
            created_at, created_src = at, 'exact'
        elif created_at is None:
            created_at, created_src = at, 'first_event'
        if kind in STARTED_KINDS and (started_at is None or at < started_at):
            started_at = at
        if kind in CLOSED_KINDS and (closed_ev is None or at > closed_ev):
            closed_ev = at
        if kind in STATE_KINDS:
            state_at = at
        if kind in PROGRESS_KINDS and (prog_at is None or at > prog_at):
            prog_at = at

        if kind in ACTIVE_OPEN:
            blk_state, paused_act = False, False
            if not is_p:
                close_b(at)
                a_since = at if a_since is None else a_since
        elif kind == 'ui_pause':
            is_p = True
            if a_since is not None:
                close_a(at)
                paused_act = True
            b_since = at if b_since is None else b_since
        elif kind == 'ui_resume':
            is_p = False
            if not blk_state:
                close_b(at)
                if paused_act and a_since is None:
                    a_since, paused_act = at, False
        elif kind == 'set-state':
            paused_act = False
            close_a(at)
            blk_state = '->blocked' in ref or '->waiting' in ref
            if blk_state:
                b_since = at if b_since is None else b_since
            elif not is_p:
                close_b(at)
        elif kind.startswith('ai_'):
            meta = None
            try:
                parsed = json.loads(ref) if ref else None
                meta = parsed.get('m') if isinstance(parsed, dict) else None
            except ValueError:
                meta = None
            to_st = meta.get('to') if isinstance(meta, dict) else None
            if kind in ('ai_intake', 'ai_intake_item'):
                if to_st in ('blocked', 'waiting'):
                    blk_state, b_since = True, (at if b_since is None else b_since)
            elif kind == 'ai_handoff':
                handoffs += 1
                if to_st and to_st != 'running':
                    paused_act = False
                    close_a(at)
                if to_st == 'review':
                    if run_id:
                        rev_runs.add(run_id)
                    else:
                        rev_null += 1
            elif kind == 'ai_complete':
                paused_act = False
                close_a(at)
                if to_st == 'closed':
                    closed_ev = at if (closed_ev is None or at > closed_ev) else closed_ev
                    blk_state = is_p = False
                    close_b(at)
                elif to_st == 'review':
                    if run_id:
                        rev_runs.add(run_id)
                    else:
                        rev_null += 1
            elif kind == 'ai_block':
                paused_act = False
                close_a(at)
                if to_st in ('blocked', 'waiting'):
                    blk_state, b_since = True, (at if b_since is None else b_since)
        else:
            if kind in ACTIVE_CLOSE:
                paused_act = False
                close_a(at)
            if kind in CLOSED_KINDS:
                blk_state = is_p = False
                close_b(at)
            elif kind in BLOCKED_OPEN:
                blk_state, b_since = True, (at if b_since is None else b_since)
            elif kind in BLOCKED_CLOSE:
                blk_state = False
                if not is_p:
                    close_b(at)

        if kind == 'ai_claim':
            dispatches += 1
            try:
                parsed = json.loads(ref) if ref else None
                meta = parsed.get('m') if isinstance(parsed, dict) else None
                if isinstance(meta, dict) and isinstance(meta.get('harness'), str) and meta['harness']:
                    ai_harness = meta['harness']
            except ValueError:
                pass
        elif kind in ('dispatch', 'launch'):
            dispatches += 1
        elif kind == 'implicit-start' and (not run_id or (run_id not in disp_runs and run_id not in seen_imp)):
            dispatches += 1
            if run_id:
                seen_imp.add(run_id)
        if kind in REVIEW_KINDS:
            if run_id:
                rev_runs.add(run_id)
            elif kind in ('DONE', 'PLAN-READY', 'READY-LOCAL') or not prev_rev:
                rev_null, prev_rev = rev_null + 1, kind in ('DONE', 'PLAN-READY', 'READY-LOCAL')
        elif kind in ACTIVE_OPEN:
            prev_rev = False
        if kind == 'SAVED':
            handoffs += 1

    handoffs = 1 if handoffs == 0 and _get(task, 'handoff_ref') else handoffs
    closed_at = (closed_ev if closed_ev is not None else merged_at) if state == 'closed' else None
    unclosed_a = (not is_active(state, paused)) and (a_since is not None)
    act_sec, act_seg = ((a_tot, a_since) if is_active(state, paused) and a_since is not None
                        else (a_tot if a_pair else None, None))
    blk_sec, blk_seg = ((b_tot, b_since) if is_blocked_wait(state, paused) and b_since is not None
                        else (b_tot if b_pair else None, None))
    quality = ('unknown' if not evs else 'backfilled'
               if (a_pair or act_seg is not None) and not unclosed_a and (state != 'closed' or closed_at is not None)
               else 'partial')
    return dict(task_id=task['id'], created_at=created_at, created_at_source=created_src, started_at=started_at,
                closed_at=closed_at, state_entered_at=state_at, last_progress_at=prog_at, active_run_sec=act_sec,
                active_segment_since=act_seg, blocked_sec=blk_sec, blocked_segment_since=blk_seg,
                dispatch_count=dispatches, review_rounds=len(rev_runs) + rev_null, handoff_count=handoffs,
                last_harness=harness or ai_harness, metrics_quality=quality, updated_at=now)

def locked_harness(db, task_id, run_id=None):
    """Latest locked model_claim harness for task (never guesses from task.driver)."""
    if not _has(db, 'model_claim'):
        return None
    for sql, args in ((("SELECT harness FROM model_claim WHERE task_id=? AND run_id=? AND status='locked' AND harness IS NOT NULL ORDER BY locked_at DESC, rowid DESC LIMIT 1", (task_id, run_id)),) if run_id else ()) + (
            ("SELECT harness FROM model_claim WHERE task_id=? AND status='locked' AND harness IS NOT NULL ORDER BY locked_at DESC, rowid DESC LIMIT 1", (task_id,)),):
        r = db.execute(sql, args).fetchone()
        if r:
            return r[0]
    return None

def record_harness(db, task_id, harness, now=None):
    """Update last_harness on an existing task_metrics row when model_claim locks; no-op without 006."""
    if harness and supported(db):
        db.execute('UPDATE task_metrics SET last_harness=?, updated_at=? WHERE task_id=?',
                   (harness, int(time.time()) if now is None else int(now), task_id))

def backfill_all(db, *, dry_run=False, force=False, now=None):
    """Batch-backfill task_metrics from event/milestone/model_claim without touching task or exact rows."""
    if not supported(db):
        raise ValueError('task_metrics table unavailable')
    now = int(time.time()) if now is None else int(now)
    cols = {r[1] for r in db.execute('PRAGMA table_info(task)')}
    sel = ['id', 'state', 'handoff_ref'] + [c for c in ('paused', 'segment') if c in cols]
    tasks = [dict(zip(sel, r)) for r in db.execute(f"SELECT {','.join(sel)} FROM task")]
    existing = dict(db.execute('SELECT task_id, metrics_quality FROM task_metrics').fetchall())
    ev_by_task = defaultdict(list)
    for tid, run_id, kind, at, ref in db.execute(
            'SELECT task_id, run_id, kind, happened_at, evidence_ref FROM event WHERE task_id IS NOT NULL ORDER BY task_id, happened_at ASC, rowid ASC'):
        ev_by_task[tid].append((run_id, kind, at, ref))
    merged = dict(db.execute("SELECT task_id, max(at) FROM milestone WHERE name='MERGED' GROUP BY task_id").fetchall())
    locked = (dict(db.execute("SELECT task_id, harness FROM model_claim WHERE status='locked' AND harness IS NOT NULL ORDER BY locked_at ASC, rowid ASC").fetchall())
              if _has(db, 'model_claim') else {})
    by_seg = ({(tid, seg): h for tid, seg, h in db.execute('SELECT task_id, segment, harness FROM task_model')}
              if _has(db, 'task_model') else {})
    quality, to_write, skipped_exact = dict(exact=0, backfilled=0, partial=0, unknown=0), [], 0
    for t in tasks:
        tid, prev_q = t['id'], existing.get(t['id'])
        if prev_q == 'exact':
            quality['exact'] += 1
            skipped_exact += 1
            continue
        if prev_q is not None and not force:
            quality[prev_q] = quality.get(prev_q, 0) + 1
            continue
        row = _compute_from_events(t, ev_by_task.get(tid, ()), merged.get(tid),
                                   locked.get(tid) or by_seg.get((tid, t.get('segment') or 'dev')), now)
        quality[row['metrics_quality']] += 1
        to_write.append(tuple(row[c] for c in COLS))
    if not dry_run and to_write:
        db.executemany(UPSERT_SQL, to_write)
    return dict(dry_run=bool(dry_run), scanned=len(tasks), written=0 if dry_run else len(to_write),
                would_write=len(to_write), skipped_exact=skipped_exact, quality=quality)

def _view_from_row(task_row, m, now):
    state, paused = task_row['state'], int(bool(_get(task_row, 'paused', 0)))
    closed, created, started = state == 'closed', m['created_at'], m['started_at']
    closed_at = m['closed_at'] if closed else None
    if created is not None and started is not None and started >= created:
        q_sec, q_pend = started - created, False
    elif not closed and started is None and created is not None:
        q_sec, q_pend = max(0, now - created), True
    else:
        q_sec, q_pend = None, False
    a_sec = ((m['active_run_sec'] or 0) + max(0, now - m['active_segment_since'])
             if m['active_segment_since'] is not None and is_active(state, paused) else m['active_run_sec'])
    b_sec = ((m['blocked_sec'] or 0) + max(0, now - m['blocked_segment_since'])
             if m['blocked_segment_since'] is not None and is_blocked_wait(state, paused) else m['blocked_sec'])
    end_at = closed_at if closed else now
    b_ratio = (round(min(1.0, b_sec / (end_at - created)), 4)
               if b_sec is not None and created is not None and end_at is not None and end_at > created else None)
    return dict(
        created_at=created, created_at_source=m['created_at_source'], started_at=started, closed_at=closed_at,
        queue_sec=q_sec, queue_pending=q_pend, active_run_sec=a_sec, blocked_sec=b_sec, blocked_ratio=b_ratio,
        stage_dwell_sec=max(0, now - m['state_entered_at']) if not closed and m['state_entered_at'] is not None else None,
        lead_sec=(closed_at - created) if closed and created is not None and closed_at is not None and closed_at >= created else None,
        elapsed_sec=max(0, now - created) if not closed and created is not None else None,
        stale_sec=max(0, now - m['last_progress_at']) if not closed and m['last_progress_at'] is not None else None,
        dispatch_count=int(m['dispatch_count'] or 0), review_rounds=int(m['review_rounds'] or 0),
        handoff_count=int(m['handoff_count'] or 0), last_harness=m['last_harness'], metrics_quality=m['metrics_quality'],
    )

def task_metrics_view(db, task_row, now=None, *, row=None):
    """Compute live metrics for one task; degrades read-only from events when 006 is absent or unbackfilled."""
    now = int(time.time()) if now is None else int(now)
    m = dict(row) if row is not None else None
    if m is None and supported(db):
        cur = db.execute('SELECT * FROM task_metrics WHERE task_id=?', (task_row['id'],))
        rec = cur.fetchone()
        if rec is not None:
            m = dict(zip([c[0] for c in cur.description], rec))
    if m is None:
        tid = task_row['id']
        evs = db.execute('SELECT run_id, kind, happened_at, evidence_ref FROM event WHERE task_id=? ORDER BY happened_at ASC, rowid ASC', (tid,)).fetchall()
        m_at = db.execute("SELECT max(at) FROM milestone WHERE task_id=? AND name='MERGED'", (tid,)).fetchone()
        h = locked_harness(db, tid)
        if h is None and _has(db, 'task_model'):
            r = db.execute('SELECT harness FROM task_model WHERE task_id=? AND segment=?', (tid, _get(task_row, 'segment') or 'dev')).fetchone()
            h = r[0] if r else None
        m = _compute_from_events(task_row, evs, m_at[0] if m_at else None, h, now)
    return _view_from_row(task_row, m, now)

def _step_seg(m, sec_k, since_k, was_on, now_on, now):
    if now_on:
        if not was_on or m[since_k] is None:
            m[since_k] = now
    elif m[since_k] is not None:
        m[sec_k], m[since_k] = (m[sec_k] or 0) + max(0, now - m[since_k]), None

def on_transition(db, task_id, *, event_kind, prev_state=None, new_state=None,
                  prev_paused=0, new_paused=0, now=None, harness=None):
    """In-transaction incremental metrics hook; zero-cost no-op when 006_req_groups is not installed."""
    if not supported(db):
        return
    now, prev_p, new_p = (int(time.time()) if now is None else int(now)), int(bool(prev_paused)), int(bool(new_paused))
    new_state = prev_state if new_state is None else new_state
    prev_state = new_state if prev_state is None else prev_state
    if event_kind in CREATED_EXACT:
        act, blk = is_active(new_state, new_p), is_blocked_wait(new_state, new_p)
        db.execute(f"INSERT INTO task_metrics({','.join(COLS)}) VALUES ({','.join('?' * len(COLS))}) ON CONFLICT(task_id) DO NOTHING",
                   (task_id, now, 'exact', now if act else None, now if new_state == 'closed' else None, now, None,
                    0, now if act else None, 0, now if blk else None, 0, 0, 0, harness, 'exact', now))
        return
    if prev_state == new_state and prev_p == new_p and event_kind in NOOP_SIGNALS:
        return
    cur = db.execute('SELECT * FROM task_metrics WHERE task_id=?', (task_id,))
    rec = cur.fetchone()
    m = (dict(zip([c[0] for c in cur.description], rec)) if rec is not None else
         dict(task_id=task_id, created_at=None, created_at_source='unknown', started_at=None, closed_at=None,
              state_entered_at=None, last_progress_at=None, active_run_sec=None, active_segment_since=None,
              blocked_sec=None, blocked_segment_since=None, dispatch_count=0, review_rounds=0, handoff_count=0,
              last_harness=None, metrics_quality='partial', updated_at=now))
    if m['metrics_quality'] == 'unknown':
        m['metrics_quality'] = 'partial'
    was_a, now_a = is_active(prev_state, prev_p), is_active(new_state, new_p)
    _step_seg(m, 'active_run_sec', 'active_segment_since', was_a, now_a, now)
    _step_seg(m, 'blocked_sec', 'blocked_segment_since', is_blocked_wait(prev_state, prev_p), is_blocked_wait(new_state, new_p), now)
    if (now_a or event_kind in STARTED_KINDS) and m['started_at'] is None:
        m['started_at'] = now
    if new_state != prev_state:
        m['state_entered_at'] = now
    if event_kind in PROGRESS_KINDS:
        m['last_progress_at'] = now
    if new_state == 'closed' and prev_state != 'closed':
        m['closed_at'] = now
    if event_kind in ('dispatch', 'implicit-start', 'launch', 'ai_claim'):
        m['dispatch_count'] = int(m['dispatch_count'] or 0) + 1
    if (new_state == 'review' or event_kind == 'reviewed') and prev_state != 'review':
        m['review_rounds'] = int(m['review_rounds'] or 0) + 1
    if event_kind in ('SAVED', 'ai_handoff'):
        m['handoff_count'] = int(m['handoff_count'] or 0) + 1
    if harness:
        m['last_harness'] = harness
    m['updated_at'] = now
    db.execute(UPSERT_SQL, tuple(m[c] for c in COLS))

def _pick_bottleneck(db, tasks, views, now, aliases, ctx=None):
    open_tasks = [t for t in tasks if t['state'] != 'closed']
    if not open_tasks:
        return None
    if ctx is not None:
        live, open_cards, overdue_since, unmet, gated = (
            ctx['live'], ctx['open_cards'], ctx['overdue_since'], ctx['unmet'], ctx['gated'])
    else:
        ids = [t['id'] for t in open_tasks]
        ph = ','.join('?' * len(ids))
        tcols = {r[1] for r in db.execute('PRAGMA table_info(task)')}
        sel = ['id', 'state', 'wait_for', 'check_at', 'last_at', 'runner', 'term_idle'] + (['paused'] if 'paused' in tcols else [])
        live = {r[0]: dict(zip(sel, r)) for r in db.execute(f"SELECT {','.join(sel)} FROM task WHERE id IN ({ph})", tuple(ids))}
        open_cards, overdue_since, unmet = defaultdict(int), {}, defaultdict(list)
        for tid, due in db.execute(f"SELECT task_id, due_at FROM card WHERE status='open' AND task_id IN ({ph})", tuple(ids)):
            open_cards[tid] += 1
            if due <= now and (tid not in overdue_since or due < overdue_since[tid]):
                overdue_since[tid] = due
        for child, parent in db.execute(f"SELECT DISTINCT child, parent FROM unmet WHERE child IN ({ph})", tuple(ids)):
            unmet[child].append(parent)
        try:
            has_gates = {'task_id', 'status'} <= {r[1] for r in db.execute('PRAGMA table_info(spec_delivery)')}
        except sqlite3.Error:
            has_gates = False
        gated = ({r[0] for r in db.execute(f"SELECT DISTINCT task_id FROM spec_delivery WHERE status='gated' AND task_id IN ({ph})", tuple(ids))}
                 if has_gates else set())

    enriched = [dict(id=t['id'], title=_get(t, 'title', ''), pr_order=int(_get(t, 'pr_order', 0) or 0),
                     state=live.get(t['id'], {}).get('state', t['state']),
                     paused=int(bool(live.get(t['id'], {}).get('paused', _get(t, 'paused', 0)))),
                     wait_for=(live.get(t['id'], {}).get('wait_for') if 'wait_for' in live.get(t['id'], {}) else _get(t, 'wait_for')) or '',
                     check_at=live.get(t['id'], {}).get('check_at', _get(t, 'check_at', now + 1)),
                     last_at=live.get(t['id'], {}).get('last_at', _get(t, 'last_at', now)),
                     runner=live.get(t['id'], {}).get('runner', _get(t, 'runner', 'unknown')),
                     term_idle=int(live.get(t['id'], {}).get('term_idle', _get(t, 'term_idle', 0)) or 0)) for t in open_tasks]
    by_id = {t['id']: t for t in enriched}
    pool = [t for t in enriched if not t['paused']] or enriched
    make = lambda t, cat, zh: dict(task_id=t['id'], title=t['title'], pr_order=t['pr_order'], category=cat,
                                   reason_zh=zh, dwell_sec=views[t['id']]['stage_dwell_sec'], stale_sec=views[t['id']]['stale_sec'])
    skey = lambda t, p='stage_dwell_sec', s='stale_sec': (-(-1 if views[t['id']][p] is None else views[t['id']][p]),
                                                          -(-1 if views[t['id']][s] is None else views[t['id']][s]), t['pr_order'], t['id'])
    dur = lambda label, sec: f'{label} {format_duration_zh(sec)}' if sec is not None else label

    t1 = [t for t in pool if t['state'] == 'decision' or open_cards[t['id']] > 0 or t['wait_for'].lower() in aliases or t['id'] in gated]
    if t1:
        w = min(t1, key=skey)
        d = views[w['id']]['stage_dwell_sec']
        zh = ('確認卡逾期 ' + format_duration_zh(max(0, now - overdue_since[w['id']])) if w['id'] in overdue_since
              else dur('規格關卡待確認', d) if w['id'] in gated else dur('確認卡待回覆', d) if open_cards[w['id']] > 0 else dur('等你決定', d))
        return make(w, 'owner', zh)

    t2 = [t for t in pool if t['state'] == 'blocked' or (t['state'] == 'claiming' and t['check_at'] <= now) or
          (t['state'] == 'running' and t['check_at'] <= now and
           (views[t['id']]['stale_sec'] >= RUNNING_TIMEOUT if views[t['id']]['stale_sec'] is not None else t['last_at'] <= now - RUNNING_TIMEOUT))]
    if t2:
        w = min(t2, key=skey)
        v = views[w['id']]
        zh = (dur('受阻', v['stage_dwell_sec']) if w['state'] == 'blocked'
              else dur('派工未回報', v['stage_dwell_sec']) if w['state'] == 'claiming'
              else '執行逾時 ' + format_duration_zh(v['stale_sec'] if v['stale_sec'] is not None else max(0, now - w['last_at'])))
        return make(w, 'blocked', zh)

    t3 = [t for t in pool if t['state'] == 'waiting' and unmet[t['id']]]
    if t3:
        def root_of(tid):
            cur, seen = tid, {tid}
            while True:
                ps = [p for p in unmet.get(cur, ()) if p in by_id and p not in seen]
                if not ps:
                    return cur
                cur = min(ps, key=lambda p: (by_id[p]['pr_order'], p))
                seen.add(cur)
        roots, blocked_by = {t['id']: root_of(t['id']) for t in t3}, defaultdict(set)
        for cid, rid in roots.items():
            if rid != cid:
                blocked_by[rid].add(cid)
        w = min(t3, key=lambda t: (roots[t['id']] == t['id'], *skey(by_id[roots[t['id']]]), *skey(t)))
        rid = roots[w['id']]
        if rid != w['id']:
            root, cnt, d = by_id[rid], len(blocked_by[rid]), views[rid]['stage_dwell_sec']
            pre = ('已暫停並阻塞下游任務' if root['paused'] else f'阻塞 {cnt} 項下游任務' if cnt > 1 else '阻塞下游任務')
            return make(root, 'upstream', f'{pre}，已停留 {format_duration_zh(d)}' if d is not None else pre)
        return make(w, 'waiting', dur('等待前置', views[w['id']]['stage_dwell_sec']))

    t4 = [t for t in pool if t['state'] == 'review' or (t['state'] == 'saved' and (t['runner'] == 'idle' or t['term_idle'] == 1 or t['check_at'] <= now))]
    if t4:
        w = min(t4, key=skey)
        return make(w, 'review' if w['state'] == 'review' else 'idle',
                    dur('等待審查' if w['state'] == 'review' else '交接後待接續', views[w['id']]['stage_dwell_sec']))

    t5 = [t for t in pool if t['state'] == 'running' and views[t['id']]['stale_sec'] is not None and views[t['id']]['stale_sec'] >= STALE_THRESHOLD]
    if t5:
        w = min(t5, key=lambda t: skey(t, 'stale_sec', 'stage_dwell_sec'))
        return make(w, 'stale', '進行中已停滯 ' + format_duration_zh(views[w['id']]['stale_sec']))
    return None

def task_metrics_views(db, tasks, now=None):
    """Batch-compute live metrics views for a list of tasks in one task_metrics query (no N+1)."""
    now = int(time.time()) if now is None else int(now)
    need = [t['id'] for t in tasks if not isinstance(_get(t, 'metrics'), dict)]
    stored = {}
    if need and supported(db):
        cur = db.execute(f"SELECT * FROM task_metrics WHERE task_id IN ({','.join('?' * len(need))})", tuple(need))
        cols = [c[0] for c in cur.description]
        stored = {r[0]: dict(zip(cols, r)) for r in cur.fetchall()}
    return {t['id']: (t['metrics'] if isinstance(_get(t, 'metrics'), dict)
                      else task_metrics_view(db, t, now=now, row=stored.get(t['id']))) for t in tasks}


def group_metrics_rollup(db, group_id, tasks, now=None, *, group_row=None, owner_aliases=OWNER_ALIASES, ctx=None):
    """Aggregate group-level timeline metrics and pick the highest-priority bottleneck PR."""
    now, tasks = (int(time.time()) if now is None else int(now)), list(tasks or ())
    aliases = {a.lower() for a in owner_aliases if isinstance(a, str) and a}
    grp_created = _get(group_row, 'created_at') if group_row is not None else None
    if grp_created is None and ctx is None and group_id and _has(db, 'req_group'):
        r = db.execute('SELECT created_at FROM req_group WHERE id=?', (group_id,)).fetchone()
        grp_created = r[0] if r else None
    views = ({t['id']: ctx['views'][t['id']] for t in tasks} if ctx is not None and 'views' in ctx
             else task_metrics_views(db, tasks, now=now))
    ml, all_closed = list(views.values()), bool(tasks) and all(t['state'] == 'closed' for t in tasks)
    c_vals = ([grp_created] if grp_created is not None else []) + [m['created_at'] for m in ml if m['created_at'] is not None]
    earliest = min(c_vals) if c_vals else None
    s_vals = [m['started_at'] for m in ml if m['started_at'] is not None]
    closed_at = max(m['closed_at'] for m in ml) if all_closed and all(m['closed_at'] is not None for m in ml) else None
    end_at = closed_at if all_closed else now
    a_vals = [m['active_run_sec'] for m in ml if m['active_run_sec'] is not None]
    q_vals = [m['queue_sec'] for m in ml if m['queue_sec'] is not None]
    r_vals = [m['blocked_ratio'] for m in ml if m['blocked_ratio'] is not None]
    summary = dict(
        earliest_created_at=earliest, first_started_at=min(s_vals) if s_vals else None, closed_at=closed_at,
        total_elapsed_sec=max(0, end_at - earliest) if earliest is not None and end_at is not None else None,
        total_active_run_sec=sum(a_vals) if a_vals else None, active_run_known_count=len(a_vals), total=len(tasks),
        avg_queue_sec=round(sum(q_vals) / len(q_vals)) if q_vals else None, queue_known_count=len(q_vals),
        avg_blocked_ratio=round(sum(r_vals) / len(r_vals), 4) if r_vals else None, blocked_ratio_known_count=len(r_vals),
        total_dispatches=sum(m['dispatch_count'] for m in ml), total_review_rounds=sum(m['review_rounds'] for m in ml),
        total_handoffs=sum(m['handoff_count'] for m in ml),
    )
    return dict(metrics=summary, bottleneck=_pick_bottleneck(db, tasks, views, now, aliases, ctx=ctx))
