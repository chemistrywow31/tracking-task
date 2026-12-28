"""O(1) batch HTTP backend for /api/groups/*: group tree, live metrics, bottleneck, legacy inference and writes."""
from collections import defaultdict
import sqlite3
import time
import uuid

from ..model_dispatch import ModelSnapshot
from .. import groups, metrics, paths, split_groups
from . import dbconn, events, sense, store

Error, require = store.Error, store.require
QUERY_KEYS = frozenset({'project', 'status', 'include_closed', 'infer_legacy', 'q'})
CREATE_OPT = frozenset({'refined_spec', 'original_quote', 'split_criteria', 'priority', 'status',
                        'source_channel', 'initial_tasks'})
UPDATE_OPT = frozenset({'title', 'refined_spec', 'original_quote', 'split_criteria', 'status', 'priority'})
ATTACH_OPT = frozenset({'split_rationale', 'pr_order', 'role', 'force_move', 'allow_cross_project'})
INIT_TASK_OPT = frozenset({'split_rationale', 'pr_order', 'role', 'allow_cross_project', 'force_move'})
TM_COLS = metrics.COLS[1:-1]  # created_at .. metrics_quality
MAX_INITIAL_TASKS = 200


_busy = dbconn.busy


def _short_sha(ev):
    return ev[:7] if ev and len(ev) > 7 and groups.SHA_RE.fullmatch(ev) else ev


def parse_query(params):
    """Parse GET /api/groups query pairs/dict; unknown or malformed parameters raise 400 invalid."""
    raw = {}
    items = params.items() if isinstance(params, dict) else (params or ())
    for k, v in items:
        require(k in QUERY_KEYS and k not in raw, 400, 'invalid', '查詢參數不支援或重複')
        raw[k] = v[0] if isinstance(v, (list, tuple)) and len(v) == 1 else v
        require(isinstance(raw[k], str), 400, 'invalid', '查詢參數格式錯誤')
    proj = raw.get('project')
    if proj is not None:
        require(bool(groups.PROJECT_RE.fullmatch(proj)), 400, 'invalid', '專案篩選格式錯誤')
    st_raw = raw.get('status', 'active,draft')
    statuses = groups.STATUSES if st_raw == 'all' else tuple(s.strip() for s in st_raw.split(',') if s.strip())
    require(bool(statuses) and all(s in groups.STATUSES for s in statuses), 400, 'invalid', '群組狀態篩選無效')
    inc_raw, inf_raw = raw.get('include_closed', '0'), raw.get('infer_legacy', '1')
    require(inc_raw in ('0', '1') and inf_raw in ('0', '1'), 400, 'invalid', '布林篩選僅接受 0 或 1')
    q = raw.get('q', '')
    require(len(q) <= 200, 400, 'invalid', '搜尋關鍵字最多 200 字')
    return dict(project=proj, statuses=statuses, include_closed=inc_raw == '1',
                infer_legacy=inf_raw == '1', q=q.strip().lower())


def _batch_context(db, tables, task_ids, now, *, scoped=False):
    """Load milestone/unmet/card/model_claim/spec_delivery in O(1) fixed queries."""
    ph, args = ((','.join('?' * len(task_ids)), tuple(task_ids)) if scoped else (None, ()))
    if scoped and not task_ids:
        return {}, {}, defaultdict(list), defaultdict(list), defaultdict(int), {}, {}, {}, set()
    w_tid = f' AND task_id IN ({ph})' if scoped else ''
    merged_sha, merged_at = {}, {}
    for tid, ev, at in db.execute(f"SELECT task_id, evidence, at FROM milestone WHERE name='MERGED'{w_tid} ORDER BY at ASC, rowid ASC", args):
        merged_sha[tid], merged_at[tid] = _short_sha(ev), at
    unmet_rows, unmet_parents = defaultdict(list), defaultdict(list)
    for child, parent, needs, scope in db.execute(
            f"SELECT child, parent, needs, scope FROM unmet{f' WHERE child IN ({ph})' if scoped else ''}", args):
        unmet_rows[child].append(dict(child=child, parent=parent, needs=needs, scope=scope))
        if parent not in unmet_parents[child]:
            unmet_parents[child].append(parent)
    open_cards, overdue_since = defaultdict(int), {}
    w_ctid = f' AND c.task_id IN ({ph})' if scoped else ''
    for tid, due in db.execute(
        f"""SELECT c.task_id, c.due_at FROM card c JOIN task t ON t.id = c.task_id
            WHERE c.status='open' AND t.state!='closed'
              AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you')){w_ctid}""",
        args,
    ):
        open_cards[tid] += 1
        if due <= now and (tid not in overdue_since or due < overdue_since[tid]):
            overdue_since[tid] = due
    alerts, alert_rank, locked_h = {}, {}, {}
    if 'model_claim' in tables and 'wake' in tables:
        c_filter = f'c.task_id IN ({ph}) AND ' if scoped else ''
        for tid, seg, st, err, fidx, manual, freason, req_h, h, deliv in db.execute(f"""
            SELECT c.task_id, c.segment, c.status, c.error_code, c.fallback_index, c.needs_manual,
                   c.fallback_reason, c.requested_harness, c.harness, w.delivery
            FROM model_claim c
            LEFT JOIN wake w ON w.task_id=c.task_id AND w.reason=c.reason AND w.condition_key=c.condition_key
            WHERE {c_filter}((c.status='blocked' AND w.delivery='leased')
               OR c.rowid IN (SELECT max(rowid) FROM model_claim WHERE status='locked' GROUP BY task_id, segment))
            ORDER BY c.claimed_at DESC, c.rowid DESC""", args):
            if st == 'locked' and h and tid not in locked_h:
                locked_h[tid] = h
            cand = None
            if st == 'blocked' and deliv == 'leased':
                cand = (3, dict(kind='claim_error', segment=seg, code=err, reason_zh='模型領取受阻'))
            elif st == 'locked' and manual:
                cand = (2, dict(kind='needs_manual', segment=seg, code=freason or 'needs_manual', reason_zh='備援鏈需人工確認'))
            elif st == 'locked' and req_h is not None and (fidx or 0) > 0:
                cand = (1, dict(kind='fallback', segment=seg, code=freason or 'fallback', reason_zh='已切換備援模型'))
            if cand and cand[0] > alert_rank.get(tid, 0):
                alert_rank[tid], alerts[tid] = cand
    has_gates = 'spec_delivery' in tables and events.gates_supported(db)
    gated = ({r[0] for r in db.execute(f"SELECT DISTINCT task_id FROM spec_delivery WHERE status='gated'{w_tid}", args)}
             if has_gates else set())
    return merged_sha, merged_at, unmet_rows, unmet_parents, open_cards, overdue_since, alerts, locked_h, gated


def _task_select(tables, where='', args=(), order='t.priority, t.sort_key, t.id'):
    has_006 = {'req_group', 'req_group_task'} <= tables
    has_tm, has_draft, has_002 = 'task_metrics' in tables, 'task_draft' in tables, 'task_model' in tables
    cols = [
        't.id', 't.project', 't.title', 't.state', 't.priority', 't.sort_key', 't.paused',
        't.segment' if has_002 else 'NULL AS segment', 't.wait_for', 't.next_action', 't.last_at',
        't.check_at', 't.runner', 't.term', 't.term_idle', 't.handoff_ref', 't.rev', 't.ui_rev',
        'd.status AS draft_status' if has_draft else 'NULL AS draft_status',
    ]
    joins = ['LEFT JOIN task_draft d ON d.task_id=t.id'] if has_draft else []
    if has_006:
        cols += ['rgt.group_id', 'rgt.split_rationale', 'rgt.pr_order', 'rgt.role', 'rgt.attached_at']
        joins.append('LEFT JOIN req_group_task rgt ON rgt.task_id=t.id')
    if has_tm:
        cols += [f'tm.{c} AS m_{c}' for c in TM_COLS]
        joins.append('LEFT JOIN task_metrics tm ON tm.task_id=t.id')
    sql = f"SELECT {','.join(cols)} FROM task t {' '.join(joins)}" + (f' WHERE {where}' if where else '') + f' ORDER BY {order}'
    return sql, args, has_006, has_tm


def _compute_views(db, rows, merged_at, locked_h, has_tm, now, *, scoped=False):
    missing = [r for r in rows if not has_tm or r.get('m_metrics_quality') is None]
    ev_by_task = defaultdict(list)
    if missing:
        if scoped:
            ph = ','.join('?' * len(missing))
            q = f'SELECT task_id, run_id, kind, happened_at, evidence_ref FROM event WHERE task_id IN ({ph}) ORDER BY task_id, happened_at ASC, rowid ASC'
            cur = db.execute(q, tuple(r['id'] for r in missing))
        else:
            cur = db.execute('SELECT task_id, run_id, kind, happened_at, evidence_ref FROM event WHERE task_id IS NOT NULL ORDER BY task_id, happened_at ASC, rowid ASC')
        for tid, run_id, kind, at, ref in cur:
            ev_by_task[tid].append((run_id, kind, at, ref))
    views = {}
    for r in rows:
        if has_tm and r.get('m_metrics_quality') is not None:
            m = {c: r['m_' + c] for c in TM_COLS}
        else:
            m = metrics._compute_from_events(r, ev_by_task.get(r['id'], ()), merged_at.get(r['id']), locked_h.get(r['id']), now)
        views[r['id']] = metrics._view_from_row(r, m, now)
    return views


def _task_item(r, merged_sha, unmet_rows, alerts, view, pr_order=None, sense_info=None, split_info=None, requirement=None):
    is_split = bool(split_info and split_info.get('group_source') == 'split')
    resolved_rationale = r.get('split_rationale') or (split_info.get('split_rationale') if split_info else '') or ''
    if pr_order is None:
        resolved_order = r.get('pr_order')
        if resolved_order is None:
            resolved_order = split_info.get('pr_order') if is_split else 0
    elif is_split and pr_order == 0 and split_info.get('pr_order'):
        resolved_order = split_info.get('pr_order')
    else:
        resolved_order = pr_order
    item = dict(
        id=r['id'], project=r['project'], title=r['title'], state=r['state'], priority=r['priority'],
        paused=int(bool(r['paused'])), segment=r['segment'], wait_for=r['wait_for'], next_action=r['next_action'],
        last_at=r['last_at'], ui_rev=r['ui_rev'], draft_status=r['draft_status'],
        split_rationale=resolved_rationale,
        pr_order=resolved_order,
        role=r.get('role'), merged_sha=merged_sha.get(r['id']), unmet=unmet_rows.get(r['id'], []),
        route_alert=alerts.get(r['id']) if r['state'] != 'closed' else None, metrics=view,
        requirement=requirement,
    )
    if split_info:
        if split_info.get('group_id'):
            item['group_id'] = split_info['group_id']
            item['group_title'] = split_info.get('group_title')
        if split_info.get('group_source'):
            item['group_source'] = split_info['group_source']
        if split_info.get('pr'):
            item['pr'] = split_info['pr']
        if split_info.get('merge_sha') and not item.get('merged_sha'):
            item['merge_sha'] = split_info['merge_sha']
        if split_info.get('split_children_count'):
            item['split_children_count'] = split_info['split_children_count']
    if sense_info is not None:
        item.update(sense_info)
    return item


def _match_task(t, q):
    req = t.get('requirement') or {}
    return (q in t['id'].lower() or q in t['title'].lower() or q in t['project'].lower()
            or q in (t.get('split_rationale') or '').lower()
            or q in (t.get('group_title') or '').lower()
            or q in (req.get('title') or '').lower()
            or q in (req.get('root_task_title') or '').lower())


def list_tree(db, params=None, *, now=None, model_options=None, owner_aliases=metrics.OWNER_ALIASES):
    """GET /api/groups: O(1) batch SQL group tree with live metrics, bottlenecks and read-only legacy inference."""
    cfg = parse_query(params)
    now = int(time.time()) if now is None else int(now)
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    data_rev = events.data_rev(db, tables=tables)
    sql, _, has_006, has_tm = _task_select(tables)
    grp_rows = (groups._rows(db, 'SELECT * FROM req_group ORDER BY priority, sort_key, id') if has_006 else [])
    all_rows = groups._rows(db, sql)
    grp_by_id = {g['id']: g for g in grp_rows}
    formal_group_map = {}
    if has_006:
        for r in all_rows:
            gid = r.get('group_id')
            if gid is not None and gid in grp_by_id:
                g = grp_by_id[gid]
                formal_group_map[r['id']] = {
                    'task_id': r['id'], 'group_id': gid, 'group_title': g['title'], 'group_project': g['project'],
                    'group_status': g['status'], 'group_priority': g['priority'], 'group_rev': g['rev'],
                    'refined_spec': g['refined_spec'], 'original_quote': g['original_quote'],
                    'split_criteria': g['split_criteria'], 'split_rationale': r.get('split_rationale') or '',
                    'pr_order': r.get('pr_order'), 'role': r.get('role'), 'attached_at': r.get('attached_at'),
                }
    req_index = split_groups.build_requirement_index(
        all_rows, formal_group_map=formal_group_map, formal_groups=grp_by_id,
    )
    split_map = req_index['split_map']
    req_summaries = req_index['summary_by_id']
    merged_sha, merged_at, unmet_rows, unmet_parents, open_cards, overdue_since, alerts, locked_h, gated = _batch_context(
        db, tables, None, now, scoped=False)
    edges = ([(p, c) for c, p in db.execute('SELECT DISTINCT child, parent FROM dep')] if cfg['infer_legacy'] else [])

    proj, q = cfg['project'], cfg['q']
    by_gid, ungrouped_all, ungrouped_open, ungrouped_closed = defaultdict(list), {}, [], []
    grouped_open = 0
    for r in all_rows:
        gid = r.get('group_id') if has_006 else None
        if gid is not None:
            by_gid[gid].append(r)
            if r['state'] != 'closed' and (proj is None or r['project'] == proj):
                grouped_open += 1
        else:
            ungrouped_all[r['id']] = r
            if proj is None or r['project'] == proj:
                (ungrouped_closed if r['state'] == 'closed' else ungrouped_open).append(r)
    for members in by_gid.values():
        members.sort(key=lambda r: (r.get('pr_order') or 0, r['id']))

    scoped_groups = [g for g in grp_rows if proj is None or g['project'] == proj or any(r['project'] == proj for r in by_gid.get(g['id'], ()))]
    groups_active = sum(g['status'] in ('active', 'draft') for g in scoped_groups)
    groups_done = sum(g['status'] == 'done' for g in scoped_groups)
    selected_groups = [g for g in scoped_groups if g['status'] in cfg['statuses']]

    inferred_raw, claimed_ids = [], set()
    if cfg['infer_legacy'] and ungrouped_open:
        cl = groups.cluster_ungrouped(ungrouped_all, edges, project=proj, open_only=True, limit=500)
        inferred_raw = cl['suggestions']
        claimed_ids = {t['id'] for sg in inferred_raw for t in sg['tasks']}
    standalone_rows = [r for r in ungrouped_open if r['id'] not in claimed_ids]
    closed_rows = ungrouped_closed if cfg['include_closed'] else []

    needed = {}
    for g in selected_groups:
        for r in by_gid.get(g['id'], ()):
            needed[r['id']] = r
    for sg in inferred_raw:
        for t in sg['tasks']:
            needed[t['id']] = ungrouped_all[t['id']]
    for r in standalone_rows + closed_rows:
        needed[r['id']] = r

    views = _compute_views(db, list(needed.values()), merged_at, locked_h, has_tm, now, scoped=False)
    all_states = {r['id']: r['state'] for r in all_rows}
    sessions = {}
    if 'harness_session' in tables:
        for sr in db.execute(
            """SELECT task_id, harness, handle, worktree_path, state, last_seen_at
               FROM (
                 SELECT task_id, harness, handle, worktree_path, state, last_seen_at,
                        row_number() OVER (
                          PARTITION BY task_id
                          ORDER BY CASE WHEN state='active' THEN 0 ELSE 1 END, last_seen_at DESC, rowid DESC
                        ) AS _rn
                 FROM harness_session
               ) WHERE _rn = 1"""
        ):
            sessions[sr[0]] = dict(task_id=sr[0], harness=sr[1], handle=sr[2], worktree_path=sr[3], state=sr[4], last_seen_at=sr[5])

    models = ModelSnapshot(db, tables=tables, **(model_options or {}))

    def sense_for(r):
        dep_u = [p for p in unmet_parents.get(r['id'], ()) if all_states.get(p) not in (None, 'closed')]
        info = sense.enrich_task(r, now, dep_unmet=dep_u, session=sessions.get(r['id']), task_states=all_states)
        info['effective_model_config'] = models.resolve(r)
        return info

    ctx = dict(live=needed, open_cards=open_cards, overdue_since=overdue_since, unmet=unmet_parents, gated=gated, views=views)

    out_groups = []
    for g in selected_groups:
        m_rows = by_gid.get(g['id'], ())
        items = [_task_item(r, merged_sha, unmet_rows, alerts, views[r['id']], sense_info=sense_for(r),
                            split_info=split_map.get(r['id']), requirement=req_summaries.get(r['id'])) for r in m_rows]
        if q and not (any(q in (g.get(k) or '').lower() for k in ('id', 'project', 'title', 'refined_spec', 'original_quote', 'split_criteria'))
                      or any(_match_task(t, q) for t in items)):
            continue
        roll = metrics.group_metrics_rollup(db, g['id'], items, now=now, group_row=g, owner_aliases=owner_aliases, ctx=ctx)
        out_groups.append(dict(g, refined_summary=groups._summary(g['refined_spec']), progress=groups._progress(items),
                               metrics=roll['metrics'], bottleneck=roll['bottleneck'], tasks=items))

    inferred_out = []
    for sg in inferred_raw:
        items = [_task_item(ungrouped_all[t['id']], merged_sha, unmet_rows, alerts, views[t['id']], pr_order=t['pr_order'],
                            sense_info=sense_for(ungrouped_all[t['id']]), split_info=split_map.get(t['id']),
                            requirement=req_summaries.get(t['id'])) for t in sg['tasks']]
        title = next((t['title'] for t in items if t['state'] != 'closed'), items[0]['title']) if items else sg['suggested_id']
        if q and not (q in sg['suggested_id'].lower() or q in sg['project'].lower() or q in title.lower() or any(_match_task(t, q) for t in items)):
            continue
        roll = metrics.group_metrics_rollup(db, None, items, now=now, owner_aliases=owner_aliases, ctx=ctx)
        inferred_out.append(dict(id=sg['suggested_id'], suggested_id=sg['suggested_id'], project=sg['project'],
                                 title=title, inferred=True, confidence=sg['confidence'], cross_project=sg['cross_project'],
                                 reason=sg['reason'], task_count=sg['task_count'], open_count=sg['open_count'],
                                 progress=groups._progress(items), metrics=roll['metrics'], bottleneck=roll['bottleneck'], tasks=items))

    standalone_out = [_task_item(r, merged_sha, unmet_rows, alerts, views[r['id']], pr_order=0, sense_info=sense_for(r),
                                 split_info=split_map.get(r['id']), requirement=req_summaries.get(r['id'])) for r in standalone_rows]
    closed_out = [_task_item(r, merged_sha, unmet_rows, alerts, views[r['id']], pr_order=0, sense_info=sense_for(r),
                             split_info=split_map.get(r['id']), requirement=req_summaries.get(r['id'])) for r in closed_rows]
    if q:
        standalone_out = [t for t in standalone_out if _match_task(t, q)]
        closed_out = [t for t in closed_out if _match_task(t, q)]

    return dict(
        schema_version=1, req_groups_table=has_006, metrics_table=has_tm,
        capabilities=dict(req_groups=has_006, task_metrics=has_tm), data_rev=data_rev,
        counts=dict(groups_active=groups_active, groups_done=groups_done, grouped_open_tasks=grouped_open,
                    ungrouped_open_tasks=len(ungrouped_open), ungrouped_closed_tasks=len(ungrouped_closed)),
        groups=out_groups,
        legacy=dict(inferred_groups=inferred_out, standalone_open=standalone_out,
                    closed_ungrouped_count=len(ungrouped_closed), closed_ungrouped=closed_out),
    )


def get_group(db, group_id, *, now=None, model_options=None, owner_aliases=metrics.OWNER_ALIASES):
    """GET /api/groups/<id>: full single group detail with tasks, metrics, bottleneck and recent events."""
    groups.require_supported(db)
    now = int(time.time()) if now is None else int(now)
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    grp = groups._group(db, group_id)
    sql, args, _, has_tm = _task_select(tables, where='rgt.group_id=?', args=(group_id,), order='rgt.pr_order, rgt.task_id')
    m_rows = groups._rows(db, sql, args)
    tids = [r['id'] for r in m_rows]
    merged_sha, merged_at, unmet_rows, unmet_parents, open_cards, overdue_since, alerts, locked_h, gated = _batch_context(
        db, tables, tids, now, scoped=True)
    views = _compute_views(db, m_rows, merged_at, locked_h, has_tm, now, scoped=True)
    parent_ids = {p for ps in unmet_parents.values() for p in ps}
    p_states = ({r[0]: r[1] for r in db.execute(f"SELECT id, state FROM task WHERE id IN ({','.join('?' * len(parent_ids))})", tuple(parent_ids))}
                if parent_ids else {})
    s_sessions = {}
    if 'harness_session' in tables and tids:
        ph = ','.join('?' * len(tids))
        for sr in db.execute(
            f"""SELECT task_id, harness, handle, worktree_path, state, last_seen_at
                FROM (
                  SELECT task_id, harness, handle, worktree_path, state, last_seen_at,
                         row_number() OVER (
                           PARTITION BY task_id
                           ORDER BY CASE WHEN state='active' THEN 0 ELSE 1 END, last_seen_at DESC, rowid DESC
                         ) AS _rn
                  FROM harness_session WHERE task_id IN ({ph})
                ) WHERE _rn = 1""",
            tuple(tids),
        ):
            s_sessions[sr[0]] = dict(task_id=sr[0], harness=sr[1], handle=sr[2], worktree_path=sr[3], state=sr[4], last_seen_at=sr[5])
    req_rows_by_id = {r['id']: r for r in m_rows}
    for srow in groups._rows(
        db,
        "SELECT id,project,title,state,sort_key,last_at,handoff_ref FROM task "
        "WHERE handoff_ref IS NOT NULL AND (handoff_ref LIKE '%parent=%' OR handoff_ref LIKE '%group_id=%')",
    ):
        req_rows_by_id.setdefault(srow['id'], srow)
    ext_parents = sorted({
        p for r in req_rows_by_id.values()
        for p in (split_groups.clean_parent_id(split_groups.parse_meta(r.get('handoff_ref')).get('parent')),)
        if p and p not in req_rows_by_id
    })
    for i in range(0, len(ext_parents), 500):
        chunk = ext_parents[i:i + 500]
        ph = ','.join('?' * len(chunk))
        for prow in groups._rows(
            db,
            f'SELECT id,project,title,state,sort_key,last_at,handoff_ref FROM task WHERE id IN ({ph})',
            tuple(chunk),
        ):
            req_rows_by_id.setdefault(prow['id'], prow)
    req_tids = sorted(req_rows_by_id)
    req_formal_map = {}
    req_formal_groups = {group_id: grp}
    for i in range(0, len(req_tids), 500):
        chunk = req_tids[i:i + 500]
        ph = ','.join('?' * len(chunk))
        for fr in groups._rows(
            db,
            f"""SELECT r.task_id, r.group_id, g.title AS group_title, g.project AS group_project,
                       g.status AS group_status, g.priority AS group_priority, g.rev AS group_rev,
                       g.refined_spec, g.original_quote, g.split_criteria,
                       r.split_rationale, r.pr_order, r.role, r.attached_at
                FROM req_group_task r JOIN req_group g ON g.id=r.group_id
                WHERE r.task_id IN ({ph})""",
            tuple(chunk),
        ):
            req_formal_map[fr['task_id']] = fr
            req_formal_groups.setdefault(fr['group_id'], {
                'id': fr['group_id'], 'project': fr['group_project'], 'title': fr['group_title'],
                'status': fr['group_status'], 'priority': fr['group_priority'], 'rev': fr['group_rev'],
                'refined_spec': fr['refined_spec'], 'original_quote': fr['original_quote'],
                'split_criteria': fr['split_criteria'],
            })
    for r in m_rows:
        req_formal_map.setdefault(r['id'], {
            'task_id': r['id'], 'group_id': group_id, 'group_title': grp['title'], 'group_project': grp['project'],
            'group_status': grp['status'], 'group_priority': grp['priority'], 'group_rev': grp['rev'],
            'refined_spec': grp['refined_spec'], 'original_quote': grp['original_quote'],
            'split_criteria': grp['split_criteria'], 'split_rationale': r.get('split_rationale') or '',
            'pr_order': r.get('pr_order'), 'role': r.get('role'), 'attached_at': r.get('attached_at'),
        })
    req_index = split_groups.build_requirement_index(
        list(req_rows_by_id.values()),
        formal_group_map=req_formal_map,
        formal_groups=req_formal_groups,
        detail_ids=tids,
    )
    split_map = req_index['split_map']
    req_details = req_index['detail_by_id']
    items = [
        _task_item(
            r, merged_sha, unmet_rows, alerts, views[r['id']],
            sense_info=sense.enrich_task(
                r, now,
                dep_unmet=[p for p in unmet_parents.get(r['id'], ()) if p_states.get(p) not in (None, 'closed')],
                session=s_sessions.get(r['id']),
                db=db,
            ),
            split_info=split_map.get(r['id']),
            requirement=req_details.get(r['id']),
        )
        for r in m_rows
    ]
    models = ModelSnapshot(db, tables=tables, **(model_options or {}))
    for item, row in zip(items, m_rows):
        item['effective_model_config'] = models.resolve(row)
    grp_members = [{**m, 'is_current': False} for m in req_index['group_members'].get(group_id, [])]
    grp_requirement = {
        'id': grp['id'],
        'title': grp['title'],
        'source': 'formal',
        'parent_id': None,
        'parent_title': '',
        'parent_exists': False,
        'root_task_id': None,
        'root_task_title': '',
        'root_exists': False,
        'order_index': None,
        'order_total': len(grp_members),
        'order_label': '',
        'completed_count': sum(1 for m in grp_members if m['state'] == 'closed'),
        'split_rationale': '',
        'has_original_quote': bool(str(grp.get('original_quote') or '').strip()),
        'direct_order_index': None,
        'direct_order_total': None,
        'original_quote': grp.get('original_quote') or '',
        'refined_spec': grp.get('refined_spec') or '',
        'split_criteria': grp.get('split_criteria') or '',
        'members': grp_members,
    }
    ctx = dict(live={r['id']: r for r in m_rows}, open_cards=open_cards, overdue_since=overdue_since,
               unmet=unmet_parents, gated=gated, views=views)
    roll = metrics.group_metrics_rollup(db, group_id, items, now=now, group_row=grp, owner_aliases=owner_aliases, ctx=ctx)
    safe = ('ui', 'cli', 'track-ui', 'fixture', *paths.source_aliases('tt-default'), *paths.source_aliases('tt-model-fallback'))
    ev_where = "(evidence_ref=? AND kind LIKE '%group_%')" + (f" OR task_id IN ({','.join('?' * len(tids))})" if tids else '')
    ev_rows = groups._rows(db, f"""SELECT source, kind, task_id, happened_at,
        CASE WHEN source IN ({','.join('?' * len(safe))}) THEN evidence_ref END AS summary
        FROM event WHERE {ev_where} ORDER BY happened_at DESC, rowid DESC LIMIT 30""", (*safe, group_id, *tids))
    return dict(grp, schema_version=1, req_groups_table=True, metrics_table=has_tm,
                capabilities=dict(req_groups=True, task_metrics=has_tm), data_rev=events.data_rev(db, tables=tables),
                refined_summary=groups._summary(grp['refined_spec']), progress=groups._progress(items),
                metrics=roll['metrics'], bottleneck=roll['bottleneck'], tasks=items, events=ev_rows,
                requirement=grp_requirement)


# ---------------------------------------------------------------- HTTP POST writes

def _req_id(data):
    rid = data.get('request_id')
    try:
        require(isinstance(rid, str) and str(uuid.UUID(rid)) == rid, 400, 'invalid', '請求識別碼格式錯誤')
    except ValueError:
        raise Error(400, 'invalid', '請求識別碼格式錯誤')
    return rid


def _keys(data, required, optional=()):
    require(isinstance(data, dict) and required <= set(data) <= (required | set(optional)), 400, 'invalid', '欄位格式錯誤')


def _write(path, fn):
    try:
        probe = events.read_only(path)
        try:
            groups.require_supported(probe)
        finally:
            probe.close()
    except sqlite3.OperationalError as exc:
        if not _busy(exc):
            raise
    for delay in (0, .05, .1, .2, .4):
        time.sleep(delay)
        db = store.connection(path)
        try:
            db.execute('BEGIN IMMEDIATE')
            try:
                out = fn(db, int(time.time()))
            except BaseException:
                if db.in_transaction:
                    db.rollback()
                raise
            db.commit()
            return out
        except sqlite3.OperationalError as exc:
            if not _busy(exc):
                raise
        finally:
            db.close()
    raise Error(503, 'busy', '資料庫忙碌，請重試')


def _clean_initial_tasks(raw):
    if raw is None:
        return []
    require(isinstance(raw, list) and len(raw) <= MAX_INITIAL_TASKS, 422, 'group_invalid', 'initial_tasks 需為陣列（上限 200）', field='initial_tasks')
    out, seen = [], set()
    for item in raw:
        require(isinstance(item, dict) and {'task_id'} <= set(item) <= ({'task_id'} | INIT_TASK_OPT), 400, 'invalid', 'initial_tasks 項目格式錯誤')
        tid = item['task_id']
        require(isinstance(tid, str) and tid and tid not in seen, 422, 'group_invalid', 'initial_tasks 任務代號無效或重複', field='initial_tasks')
        seen.add(tid)
        rat = groups._text((item.get('split_rationale') or '').strip(), 1024, 'split_rationale') if item.get('split_rationale') is not None else ''
        order = item.get('pr_order')
        require(order is None or (type(order) is int and order >= 0), 422, 'group_invalid', 'pr_order 需為非負整數', field='pr_order')
        role = None if item.get('role') in (None, '') else item.get('role')
        require(role is None or (isinstance(role, str) and role in groups.ROLES), 422, 'group_invalid', 'role 值無效', field='role')
        allow_cp, force = item.get('allow_cross_project', False), item.get('force_move', False)
        require(type(allow_cp) is bool and type(force) is bool, 422, 'group_invalid', '布林旗標格式不符', field='initial_tasks')
        out.append(dict(task_id=tid, split_rationale=rat, pr_order=order, role=role, allow_cross_project=allow_cp, force_move=force))
    return out


def create_group(path, data, *, source='ui', now=None, owner_aliases=metrics.OWNER_ALIASES):
    _keys(data, {'request_id', 'id', 'project', 'title'}, CREATE_OPT)
    req_id = _req_id(data)
    sc = data.get('source_channel')
    fields = dict(
        id=groups.valid_id(data['id']), project=groups.valid_project(data['project']),
        source_channel=None if sc in (None, '') else groups._text(sc, 64, 'source_channel', True, 1),
        **groups._clean_fields(dict(title=data['title'], refined_spec=data.get('refined_spec', ''),
                                    original_quote=data.get('original_quote', ''), split_criteria=data.get('split_criteria', ''),
                                    status=data.get('status', 'active'), priority=data.get('priority', 2)), groups.CREATE_STATUSES),
    )
    init_tasks = _clean_initial_tasks(data.get('initial_tasks'))

    def run(db, ts):
        t = ts if now is None else now
        _, sig, prev = groups._begin(db, source, req_id, 'group_create', dict(fields, initial_tasks=init_tasks))
        if prev:
            return dict(get_group(db, prev['evidence_ref'], now=t, owner_aliases=owner_aliases), replayed=True)
        require(not db.execute('SELECT 1 FROM req_group WHERE id=?', (fields['id'],)).fetchone(), 409, 'group_exists', '需求群組已存在', group_id=fields['id'])
        existing, old_groups = {}, set()
        for item in init_tasks:
            tid = item['task_id']
            row = groups._one(db, 'SELECT id, project FROM task WHERE id=?', (tid,))
            require(row, 404, 'missing', '找不到任務', task_id=tid)
            require(row['project'] == fields['project'] or item['allow_cross_project'], 422, 'cross_project_denied',
                    '任務專案與群組專案不同', task_id=tid, task_project=row['project'], group_id=fields['id'], group_project=fields['project'])
            ex = groups._one(db, 'SELECT group_id FROM req_group_task WHERE task_id=?', (tid,))
            if ex:
                require(item['force_move'], 409, 'task_already_grouped', '任務已歸屬於其他群組',
                        task_id=tid, current_group_id=ex['group_id'], target_group_id=fields['id'])
                old_groups.add(ex['group_id'])
            existing[tid] = ex
        db.execute("""INSERT INTO req_group(id,project,title,refined_spec,original_quote,split_criteria,status,priority,sort_key,source_channel,rev,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,0,?,1,?,?)""",
            tuple(fields[k] for k in ('id', 'project', 'title', 'refined_spec', 'original_quote', 'split_criteria', 'status', 'priority', 'source_channel')) + (t, t))
        max_ord = 0
        for item in init_tasks:
            tid = item['task_id']
            order = (max_ord + 10) if item['pr_order'] is None else item['pr_order']
            max_ord = max(max_ord, order)
            db.execute(('UPDATE req_group_task SET group_id=?,split_rationale=?,pr_order=?,role=?,attached_at=?,updated_at=? WHERE task_id=?'
                        if existing[tid] else 'INSERT INTO req_group_task(group_id,split_rationale,pr_order,role,attached_at,updated_at,task_id) VALUES (?,?,?,?,?,?,?)'),
                       (fields['id'], item['split_rationale'], order, item['role'], t, t, tid))
        for gid in old_groups:
            db.execute('UPDATE req_group SET rev=rev+1, updated_at=? WHERE id=?', (t, gid))
        groups._record(db, source, req_id, None, sig, 'group_create', t, fields['id'])
        return dict(get_group(db, fields['id'], now=t, owner_aliases=owner_aliases), replayed=False)

    return _write(path, run)


def update_group(path, group_id, data, *, source='ui', now=None, owner_aliases=metrics.OWNER_ALIASES):
    _keys(data, {'request_id', 'expected_rev'}, UPDATE_OPT)
    req_id = _req_id(data)
    kw = {k: data[k] for k in UPDATE_OPT if k in data}
    return _write(path, lambda db, ts: (
        lambda t, res: dict(get_group(db, group_id, now=t, owner_aliases=owner_aliases), replayed=res['replayed'])
    )(ts if now is None else now, groups.update_group(db, group_id, expect_rev=data['expected_rev'],
                                                      request_id=req_id, source=source, now=ts if now is None else now, **kw)))


def attach_task(path, group_id, data, *, source='ui', now=None, owner_aliases=metrics.OWNER_ALIASES):
    _keys(data, {'request_id', 'task_id'}, ATTACH_OPT)
    req_id, tid = _req_id(data), data['task_id']
    require(isinstance(tid, str) and tid, 422, 'group_invalid', 'task_id 格式不符', field='task_id')
    force, allow_cp = data.get('force_move', False), data.get('allow_cross_project', False)
    require(type(force) is bool and type(allow_cp) is bool, 422, 'group_invalid', '布林旗標格式不符')
    return _write(path, lambda db, ts: (
        lambda t, res: dict(get_group(db, group_id, now=t, owner_aliases=owner_aliases), replayed=res['replayed'])
    )(ts if now is None else now, groups.attach_tasks(
        db, group_id, [tid], split_rationale=data.get('split_rationale'), pr_order=data.get('pr_order'),
        role=data.get('role'), force_move=force, allow_cross_project=allow_cp,
        request_id=req_id, source=source, now=ts if now is None else now)))


def detach_task(path, group_id, data, *, source='ui', now=None):
    _keys(data, {'request_id', 'task_id'})
    req_id, tid = _req_id(data), data['task_id']
    require(isinstance(tid, str) and tid, 422, 'group_invalid', 'task_id 格式不符', field='task_id')
    return _write(path, lambda db, ts: groups.detach_task(db, tid, group_id=group_id, request_id=req_id,
                                                          source=source, now=ts if now is None else now))


def reorder_tasks(path, group_id, data, *, source='ui', now=None, owner_aliases=metrics.OWNER_ALIASES):
    _keys(data, {'request_id', 'expected_rev', 'order'})
    req_id = _req_id(data)
    require(isinstance(data['order'], list), 422, 'group_invalid', 'order 須為任務 ID 陣列', field='order')
    return _write(path, lambda db, ts: (
        lambda t, res: dict(get_group(db, group_id, now=t, owner_aliases=owner_aliases), replayed=res['replayed'])
    )(ts if now is None else now, groups.reorder_tasks(db, group_id, data['order'], expect_rev=data['expected_rev'],
                                                       request_id=req_id, source=source, now=ts if now is None else now)))
