"""Requirement groups (006_req_groups): additive migration, validation, CRUD, membership and read-only suggest."""
from collections import Counter, defaultdict
import heapq
import json
import re
import sqlite3
import time
import unicodedata
import uuid
from pathlib import Path
from . import migrate
from .ui import store

Error, require = store.Error, store.require
NAME = '006_req_groups'
SOURCE = Path(__file__).resolve().parent / 'migrations' / (NAME + '.sql')
DDL = [s.strip() for s in SOURCE.read_text(encoding='utf-8').split(';') if s.strip()]
ID_RE, PROJECT_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}'), re.compile(r'[A-Za-z0-9_-]{1,64}')
RESERVED = frozenset({'all', 'none', 'null', 'new', 'api', 'static', 'undefined', 'ungrouped', 'legacy', 'inferred'})
STATUSES, CREATE_STATUSES = ('draft', 'active', 'done', 'archived'), ('draft', 'active')
ROLES = ('spec', 'impl', 'test', 'docs', 'ops', 'review', 'chore')
BAD_CATS = frozenset({'Cc', 'Cf', 'Zl', 'Zp'})
SUFFIX_RE = re.compile(r'(?:-(?:pr\d+[a-z]?|t\d+|phase\d+|stage\d+|spec|dev|ship|plan|review|fix|test|ui|api|cli))+$', re.I)
SHA_RE, UNSET = re.compile(r'[0-9a-f]+'), object()
UNAVAILABLE = '需求群組尚未啟用，請先執行 track migrate --req-groups'
TEXT_LIMITS = (('title', 120, True), ('refined_spec', 32768, False), ('original_quote', 32768, False), ('split_criteria', 8192, False))

def _rows(db, sql, args=()):
    cur = db.execute(sql, args)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]

def _one(db, sql, args=()):
    r = _rows(db, sql, args)
    return r[0] if r else None

def supported(db):
    """True only when 006_req_groups is recorded and its 3 tables and 5 indexes match."""
    try:
        return bool(db.execute('SELECT 1 FROM schema_migration WHERE name=?', (NAME,)).fetchone()) and not migrate.missing(db, DDL)
    except sqlite3.OperationalError as exc:
        if getattr(exc, 'sqlite_errorcode', 0) & 255 in (5, 6) or 'locked' in str(exc):
            raise
        return False
    except (ValueError, sqlite3.Error):
        return False

def require_supported(db):
    require(supported(db), 409, 'req_groups_unavailable', UNAVAILABLE)

def apply_006(path, ddl=None):
    """Install 006_req_groups: validate, single 0600 backup, apply DDL, verify, record; rollback on failure."""
    ddl, path = (DDL if ddl is None else ddl), Path(path).resolve()
    db = sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=10, isolation_level=None)
    try:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migration'").fetchone():
            raise ValueError('請先執行 track migrate')
        todo = migrate.missing(db, ddl)
        recorded = db.execute('SELECT 1 FROM schema_migration WHERE name=?', (NAME,)).fetchone()
        if not todo and recorded:
            db.rollback()
            return 'already_applied'
        if recorded:
            raise ValueError('已登記 migration 但結構不完整')
        if todo:
            migrate.backup(path, '006')
        for statement in todo:
            db.execute(statement)
        if migrate.missing(db, ddl):
            raise ValueError('遷移驗證失敗')
        db.execute('INSERT INTO schema_migration VALUES (?,?)', (NAME, int(time.time())))
        if db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('遷移驗證失敗')
        db.commit()
        return 'applied'
    except BaseException:
        if db.in_transaction:
            db.rollback()
        raise
    finally:
        db.close()

def _scan(value, field):
    hits = store.scan(value)
    require(not hits, 422, 'sensitive', f'{field} 含有疑似敏感資料，請移除後再送出', field=field, issues=hits)

def _text(value, limit, field, single=False, min_len=0):
    require(isinstance(value, str), 422, 'group_invalid', f'{field} 格式不符', field=field)
    value = value.strip() if single else value.replace('\r\n', '\n').replace('\r', '\n')
    require(min_len <= len(value) <= limit, 422, 'group_invalid', f'{field} 長度不符（上限 {limit}）', field=field)
    require(not any((single or c not in ('\n', '\t')) and unicodedata.category(c) in BAD_CATS for c in value),
            422, 'group_invalid', f'{field} 不可包含控制字元', field=field)
    _scan(value, field)
    return value

def valid_id(value):
    require(isinstance(value, str) and ID_RE.fullmatch(value) and value.lower() not in RESERVED,
            422, 'group_invalid', '群組 ID 格式不符或為系統保留字', field='id')
    _scan(value, 'id')
    return value

def valid_project(value):
    require(isinstance(value, str) and PROJECT_RE.fullmatch(value), 422, 'group_invalid', '專案代號格式不符', field='project')
    _scan(value, 'project')
    return value

def _begin(db, source, req_id, op, payload):
    require_supported(db)
    if req_id is None:
        req_id = str(uuid.uuid4())
    else:
        try:
            require(isinstance(req_id, str) and str(uuid.UUID(req_id)) == req_id, 422, 'group_invalid', 'request_id 需為 UUID', field='request_id')
        except ValueError:
            raise Error(422, 'group_invalid', 'request_id 需為 UUID', field='request_id')
    sig = store.digest(json.dumps([op, payload], sort_keys=True, ensure_ascii=False))
    prev = _one(db, 'SELECT run_id, evidence_ref FROM event WHERE source=? AND event_key=?', (source, req_id))
    if prev:
        require(prev['run_id'] == sig, 409, 'request_reused', 'request_id 已用於不同請求內容', request_id=req_id)
    return req_id, sig, prev

def _record(db, source, req_id, task_id, sig, op, now, evidence_ref):
    db.execute('INSERT INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref) VALUES (?,?,?,?,?,?,?,?)',
               (source, req_id, task_id, sig, ('ui_' if source == 'ui' else '') + op, now, now, evidence_ref))

def _group(db, group_id, expect_rev=None):
    grp = _one(db, 'SELECT * FROM req_group WHERE id=?', (group_id,))
    require(grp, 404, 'group_missing', '找不到需求群組', group_id=group_id)
    if expect_rev is not None:
        require(grp['rev'] == expect_rev, 409, 'revision', '需求群組版本已變更', group_id=group_id, current_rev=grp['rev'], expect_rev=expect_rev)
    return grp

def _progress(tasks):
    by_state = Counter(t['state'] for t in tasks)
    closed, merged, total = by_state.get('closed', 0), sum(bool(t.get('merged_sha')) for t in tasks), len(tasks)
    return dict(total=total, merged=merged, closed=closed, open=total - closed, all_tasks_closed=(total > 0 and total == closed), by_state=dict(by_state))

def _summary(text, limit=140):
    return next((s[:limit] for s in (line.strip() for line in (text or '').splitlines()) if s), '')

def _group_tasks(db, group_ids):
    if not group_ids:
        return {}
    rows = _rows(db, f"""SELECT rgt.group_id, t.id, t.project, t.title, t.state, t.priority, t.paused, t.segment,
        t.wait_for, t.next_action, t.last_at, t.rev, rgt.split_rationale, rgt.pr_order, rgt.role, rgt.attached_at
        FROM req_group_task rgt JOIN task t ON t.id=rgt.task_id
        WHERE rgt.group_id IN ({','.join('?' * len(group_ids))}) ORDER BY rgt.group_id, rgt.pr_order, rgt.task_id""", tuple(group_ids))
    shas = {tid: (ev[:7] if ev and len(ev) > 7 and SHA_RE.fullmatch(ev) else ev)
            for tid, ev in (db.execute(f"SELECT task_id, evidence FROM milestone WHERE name='MERGED' AND task_id IN ({','.join('?' * len(rows))}) ORDER BY at ASC, rowid ASC",
                                       tuple(r['id'] for r in rows)) if rows else ())}
    by_group = defaultdict(list)
    for r in rows:
        gid = r.pop('group_id')
        r['merged_sha'] = shas.get(r['id'])
        by_group[gid].append(r)
    return by_group

def task_group(db, task_id):
    return _one(db, """SELECT g.id, g.project, g.title, g.status, g.priority, g.rev, r.split_rationale, r.pr_order, r.role, r.attached_at
        FROM req_group_task r JOIN req_group g ON g.id=r.group_id WHERE r.task_id=?""", (task_id,))

def show_group(db, group_id, *, open_only=False, compact=False):
    require_supported(db)
    out, tasks = dict(_group(db, group_id)), _group_tasks(db, [group_id]).get(group_id, [])
    out['refined_summary'] = _summary(out['refined_spec'])
    if compact:
        out.pop('refined_spec', None)
        out.pop('original_quote', None)
    out.update(progress=_progress(tasks), tasks=[t for t in tasks if t['state'] != 'closed'] if open_only else tasks)
    return out

def list_groups(db, *, project=None, status=None, include_empty=False, include_tasks=False, include_text=False, limit=100):
    require(type(limit) is int and 1 <= limit <= 500, 422, 'group_invalid', 'limit 需為 1–500 整數', field='limit')
    project = None if project is None else valid_project(project)
    statuses = ('active', 'draft') if status is None else STATUSES if status == 'all' else tuple(s.strip() for s in str(status).split(',') if s.strip())
    require(statuses and all(s in STATUSES for s in statuses), 422, 'group_invalid', 'status 值無效', field='status')
    if not supported(db):
        return dict(req_groups_table=False, total=0, truncated=False, groups=[])
    where, args = f"status IN ({','.join('?' * len(statuses))})" + (' AND project=?' if project else ''), list(statuses) + ([project] if project else [])
    rows = _rows(db, f'SELECT * FROM req_group WHERE {where} ORDER BY priority, sort_key, id', tuple(args))
    by_group, items = _group_tasks(db, [r['id'] for r in rows]), []
    for r in rows:
        tasks = by_group.get(r['id'], [])
        if not include_empty and not tasks:
            continue
        item = {k: r[k] for k in ('id', 'project', 'title', 'status', 'priority', 'sort_key', 'source_channel', 'rev', 'created_at', 'updated_at')}
        item.update(refined_summary=_summary(r['refined_spec']), progress=_progress(tasks))
        if include_text:
            item.update({k: r[k] for k in ('refined_spec', 'original_quote', 'split_criteria')})
        if include_tasks:
            item['tasks'] = tasks
        items.append(item)
    return dict(req_groups_table=True, total=len(items), truncated=len(items) > limit, groups=items[:limit])

def _clean_fields(values, allowed_status=STATUSES):
    out = {k: _text(values[k], lim, k, single, int(single)) for k, lim, single in TEXT_LIMITS if values.get(k, UNSET) is not UNSET}
    if values.get('status', UNSET) is not UNSET:
        require(isinstance(values['status'], str) and values['status'] in allowed_status, 422, 'group_invalid', 'status 值無效', field='status')
        out['status'] = values['status']
    if values.get('priority', UNSET) is not UNSET:
        require(type(values['priority']) is int and 0 <= values['priority'] <= 3, 422, 'group_invalid', 'priority 需為 0–3 整數', field='priority')
        out['priority'] = values['priority']
    return out

def create_group(db, *, group_id, project, title, refined_spec='', original_quote='', split_criteria='',
                 priority=2, status='active', source_channel=None, request_id=None, source='cli', now=None):
    require_supported(db)
    fields = dict(id=valid_id(group_id), project=valid_project(project),
                  source_channel=None if source_channel in (None, '') else _text(source_channel, 64, 'source_channel', True, 1),
                  **_clean_fields(dict(title=title, refined_spec=refined_spec, original_quote=original_quote,
                                       split_criteria=split_criteria, status=status, priority=priority), CREATE_STATUSES))
    req_id, sig, prev = _begin(db, source, request_id, 'group_create', fields)
    if prev:
        return dict(show_group(db, prev['evidence_ref']), replayed=True)
    require(not db.execute('SELECT 1 FROM req_group WHERE id=?', (fields['id'],)).fetchone(), 409, 'group_exists', '需求群組已存在', group_id=fields['id'])
    now = int(time.time()) if now is None else now
    db.execute("""INSERT INTO req_group(id,project,title,refined_spec,original_quote,split_criteria,status,priority,sort_key,source_channel,rev,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,0,?,1,?,?)""", tuple(fields[k] for k in ('id', 'project', 'title', 'refined_spec', 'original_quote', 'split_criteria', 'status', 'priority', 'source_channel')) + (now, now))
    _record(db, source, req_id, None, sig, 'group_create', now, fields['id'])
    return dict(show_group(db, fields['id']), replayed=False)

def update_group(db, group_id, *, expect_rev, title=UNSET, refined_spec=UNSET, original_quote=UNSET,
                 split_criteria=UNSET, status=UNSET, priority=UNSET, request_id=None, source='cli', now=None):
    require_supported(db)
    require(type(expect_rev) is int and expect_rev >= 1, 422, 'group_invalid', 'expect_rev 需為正整數', field='expect_rev')
    changes = _clean_fields(dict(title=title, refined_spec=refined_spec, original_quote=original_quote, split_criteria=split_criteria, status=status, priority=priority))
    require(changes, 422, 'group_invalid', '至少需要提供一個更新欄位')
    req_id, sig, prev = _begin(db, source, request_id, 'group_update', dict(id=group_id, expect_rev=expect_rev, **changes))
    if prev:
        return dict(show_group(db, prev['evidence_ref']), replayed=True)
    _group(db, group_id, expect_rev)
    now = int(time.time()) if now is None else now
    sets = ','.join(k + '=?' for k in changes) + ',rev=rev+1,updated_at=?'
    require(db.execute(f'UPDATE req_group SET {sets} WHERE id=? AND rev=?', (*changes.values(), now, group_id, expect_rev)).rowcount == 1, 409, 'revision', '需求群組版本已變更', group_id=group_id)
    _record(db, source, req_id, None, sig, 'group_update', now, group_id)
    return dict(show_group(db, group_id), replayed=False)

def attach_tasks(db, group_id, task_ids, *, split_rationale=None, pr_order=None, role=None,
                 force_move=False, allow_cross_project=False, request_id=None, source='cli', now=None):
    require_supported(db)
    task_ids = list(task_ids)
    require(task_ids and len(set(task_ids)) == len(task_ids), 422, 'group_invalid', 'task 清單不可為空或重複', field='task')
    rationale = None if split_rationale is None else _text(split_rationale.strip(), 1024, 'split_rationale')
    require(pr_order is None or (type(pr_order) is int and pr_order >= 0), 422, 'group_invalid', 'pr_order 需為非負整數', field='pr_order')
    role = None if role in (None, '') else role
    require(role is None or (isinstance(role, str) and role in ROLES), 422, 'group_invalid', 'role 值無效', field='role')
    req_id, sig, prev = _begin(db, source, request_id, 'group_attach',
                               dict(group_id=group_id, tasks=task_ids, split_rationale=rationale, pr_order=pr_order, role=role, force_move=bool(force_move), allow_cross_project=bool(allow_cross_project)))
    if prev:
        return dict(show_group(db, prev['evidence_ref']), replayed=True)
    grp, existing, old_groups = _group(db, group_id), {}, set()
    for tid in task_ids:
        t = _one(db, 'SELECT id, project FROM task WHERE id=?', (tid,))
        require(t, 404, 'missing', '找不到任務', task_id=tid)
        require(t['project'] == grp['project'] or allow_cross_project, 422, 'cross_project_denied',
                f"任務專案 {t['project']} 與群組專案 {grp['project']} 不同；跨專案請加 --allow-cross-project",
                task_id=tid, task_project=t['project'], group_id=group_id, group_project=grp['project'])
        ex = _one(db, 'SELECT group_id, split_rationale, pr_order, role FROM req_group_task WHERE task_id=?', (tid,))
        if ex and ex['group_id'] != group_id:
            require(force_move, 409, 'task_already_grouped', f"任務 {tid} 已歸屬於群組 {ex['group_id']}；搬移請加 --force-move",
                    task_id=tid, current_group_id=ex['group_id'], target_group_id=group_id)
            old_groups.add(ex['group_id'])
        existing[tid] = ex
    now = int(time.time()) if now is None else now
    max_ord = db.execute('SELECT coalesce(max(pr_order), 0) FROM req_group_task WHERE group_id=?', (group_id,)).fetchone()[0]
    for idx, tid in enumerate(task_ids):
        ex = existing[tid]
        if ex and ex['group_id'] == group_id:
            db.execute('UPDATE req_group_task SET split_rationale=?,pr_order=?,role=?,updated_at=? WHERE task_id=?',
                       (ex['split_rationale'] if rationale is None else rationale, ex['pr_order'] if pr_order is None else pr_order + idx * 10, ex['role'] if role is None else role, now, tid))
        else:
            order = (max_ord + 10) if pr_order is None else pr_order + idx * 10
            max_ord = max(max_ord, order)
            db.execute(('UPDATE req_group_task SET group_id=?,split_rationale=?,pr_order=?,role=?,attached_at=?,updated_at=? WHERE task_id=?'
                        if ex else 'INSERT INTO req_group_task(group_id,split_rationale,pr_order,role,attached_at,updated_at,task_id) VALUES (?,?,?,?,?,?,?)'),
                       (group_id, '' if rationale is None else rationale, order, role, now, now, tid))
    for gid in old_groups | {group_id}:
        db.execute('UPDATE req_group SET rev=rev+1, updated_at=? WHERE id=?', (now, gid))
    _record(db, source, req_id, task_ids[0] if len(task_ids) == 1 else None, sig, 'group_attach', now, group_id)
    return dict(show_group(db, group_id), replayed=False)

def detach_task(db, task_id, *, group_id=None, request_id=None, source='cli', now=None):
    require_supported(db)
    require(db.execute('SELECT 1 FROM task WHERE id=?', (task_id,)).fetchone(), 404, 'missing', '找不到任務', task_id=task_id)
    if group_id is not None:
        _group(db, group_id)
    req_id, sig, prev = _begin(db, source, request_id, 'group_detach', dict(task_id=task_id, group_id=group_id))
    if prev:
        ev = prev['evidence_ref'] or ''
        return dict(group_id=ev or group_id, task_id=task_id, detached=bool(ev), rev=(db.execute('SELECT rev FROM req_group WHERE id=?', (ev,)).fetchone()[0] if ev else None), replayed=True)
    now, row = (int(time.time()) if now is None else now), _one(db, 'SELECT group_id FROM req_group_task WHERE task_id=?', (task_id,))
    if not row or (group_id is not None and row['group_id'] != group_id):
        _record(db, source, req_id, task_id, sig, 'group_detach', now, '')
        return dict(group_id=group_id, task_id=task_id, detached=False, rev=None, replayed=False)
    old_gid = row['group_id']
    db.execute('DELETE FROM req_group_task WHERE task_id=?', (task_id,))
    db.execute('UPDATE req_group SET rev=rev+1, updated_at=? WHERE id=?', (now, old_gid))
    _record(db, source, req_id, task_id, sig, 'group_detach', now, old_gid)
    return dict(group_id=old_gid, task_id=task_id, detached=True, rev=db.execute('SELECT rev FROM req_group WHERE id=?', (old_gid,)).fetchone()[0], replayed=False)

def reorder_tasks(db, group_id, order, *, expect_rev, request_id=None, source='cli', now=None):
    require_supported(db)
    require(type(expect_rev) is int and expect_rev >= 1, 422, 'group_invalid', 'expect_rev 需為正整數', field='expect_rev')
    order = list(order)
    require(all(isinstance(x, str) and x for x in order) and len(set(order)) == len(order), 422, 'group_invalid', 'order 格式錯誤或含重複項目', field='order')
    req_id, sig, prev = _begin(db, source, request_id, 'group_reorder', dict(group_id=group_id, expect_rev=expect_rev, order=order))
    if prev:
        return dict(show_group(db, prev['evidence_ref']), replayed=True)
    _group(db, group_id, expect_rev)
    members = {r[0] for r in db.execute('SELECT task_id FROM req_group_task WHERE group_id=?', (group_id,))}
    require(set(order) == members, 422, 'group_invalid', '排序清單必須與群組現有成員完全一致', group_id=group_id, missing=sorted(members - set(order)), extra=sorted(set(order) - members))
    now = int(time.time()) if now is None else now
    db.executemany('UPDATE req_group_task SET pr_order=?, updated_at=? WHERE group_id=? AND task_id=?', [(i * 10, now, group_id, tid) for i, tid in enumerate(order, 1)])
    require(db.execute('UPDATE req_group SET rev=rev+1, updated_at=? WHERE id=? AND rev=?', (now, group_id, expect_rev)).rowcount == 1, 409, 'revision', '需求群組版本已變更', group_id=group_id)
    _record(db, source, req_id, None, sig, 'group_reorder', now, group_id)
    return dict(show_group(db, group_id), replayed=False)

def _topo(nodes, edges):
    indeg, adj = {n: 0 for n in nodes}, defaultdict(list)
    for p, c in edges:
        if p in indeg and c in indeg and p != c:
            adj[p].append(c)
            indeg[c] += 1
    heap, out = [n for n, d in indeg.items() if d == 0], []
    heapq.heapify(heap)
    while heap:
        n = heapq.heappop(heap)
        out.append(n)
        for nxt in adj[n]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                heapq.heappush(heap, nxt)
    return out + sorted(set(nodes) - set(out))


def _suggest_id(prefix, key, used):
    clean = re.sub(r'[^A-Za-z0-9_-]+', '-', key).strip('-_') or 'group'
    base = (f'{prefix}-{clean}'.lstrip('-_') or 'grp')[:64]
    cand, i = base, 2
    while cand in used or cand.lower() in RESERVED:
        sfx = f'-{i}'
        cand, i = base[:64 - len(sfx)] + sfx, i + 1
    used.add(cand)
    return cand


def cluster_ungrouped(tasks, edges, *, project=None, open_only=True, limit=100):
    """Pure-Python read-only two-tier clustering over ungrouped tasks and dep edges."""
    edges = [(p, c) for p, c in edges if c in tasks and p in tasks and c != p]
    uf = {tid: tid for tid in tasks}

    def find(x):
        while uf[x] != x:
            uf[x] = uf[uf[x]]
            x = uf[x]
        return x

    for p, c in edges:
        rp, rc = find(p), find(c)
        if rp != rc:
            uf[rc] = rp
    comps = defaultdict(list)
    for tid in tasks:
        comps[find(tid)].append(tid)
    used, t1_ids, tier1 = set(), set(), []
    for tids in comps.values():
        open_t = [t for t in tids if tasks[t]['state'] != 'closed']
        if len(tids) < 2 or (open_only and not open_t) or (project and not any(tasks[t]['project'] == project for t in tids)):
            continue
        ordered = _topo(tids, edges)
        t1_ids.update(ordered)
        primary = sorted(Counter(tasks[t]['project'] for t in (open_t or ordered)).items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        tier1.append(dict(suggested_id=_suggest_id('dep', ordered[0], used), project=primary, confidence='dep',
                          cross_project=len({tasks[t]['project'] for t in ordered}) > 1, reason='dep',
                          task_count=len(ordered), open_count=len(open_t),
                          tasks=[dict(tasks[t], pr_order=i * 10) for i, t in enumerate(ordered, 1)]))
    tier1.sort(key=lambda g: (-g['open_count'], -g['task_count'], g['project'], g['suggested_id']))
    rem = [t for tid, t in sorted(tasks.items())
           if tid not in t1_ids and (not open_only or t['state'] != 'closed') and (project is None or t['project'] == project)]

    def strip(t):
        tid, proj = t['id'], t['project']
        return tid[len(proj) + 1:] if tid.startswith((proj + '-', proj + '_')) else tid

    claimed, tier2 = set(), []
    for reason, key_fn in (('stem', lambda t: SUFFIX_RE.sub('', strip(t)).lower()),
                           ('token', lambda t: re.split(r'[-_]', strip(t), maxsplit=1)[0].lower())):
        buckets = defaultdict(list)
        for t in rem:
            k = key_fn(t) if t['id'] not in claimed else ''
            if k:
                buckets[(t['project'], k)].append(t)
        for (proj, k), items in sorted(buckets.items()):
            if len(items) >= 2:
                claimed.update(t['id'] for t in items)
                tier2.append(dict(suggested_id=_suggest_id(proj, k, used), project=proj, confidence='prefix',
                                  cross_project=False, reason=reason, task_count=len(items),
                                  open_count=sum(t['state'] != 'closed' for t in items),
                                  tasks=[dict(t, pr_order=i * 10) for i, t in enumerate(sorted(items, key=lambda x: x['id']), 1)]))
    tier2.sort(key=lambda g: (-g['open_count'], -g['task_count'], g['project'], g['suggested_id']))
    suggestions = tier1 + tier2
    return dict(total=len(suggestions), truncated=len(suggestions) > limit,
                suggestions=suggestions[:limit], standalone_count=sum(t['id'] not in claimed for t in rem))


def suggest_groups(db, *, project=None, open_only=True, limit=100):
    """Read-only two-tier clustering (works without 006): Tier 1 dep components, Tier 2 ID prefixes."""
    require(type(limit) is int and 1 <= limit <= 500, 422, 'group_invalid', 'limit 需為 1–500 整數', field='limit')
    project, has_006 = (None if project is None else valid_project(project)), supported(db)
    grouped = {r[0] for r in db.execute('SELECT task_id FROM req_group_task')} if has_006 else set()
    tasks = {r['id']: r for r in _rows(db, 'SELECT id, project, title, state FROM task') if r['id'] not in grouped}
    edges = [(p, c) for c, p in db.execute('SELECT DISTINCT child, parent FROM dep')]
    return dict(req_groups_table=has_006, **cluster_ungrouped(tasks, edges, project=project, open_only=open_only, limit=limit))
