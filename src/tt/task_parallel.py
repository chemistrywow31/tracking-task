"""task-parallel work scope (spec §2) and built-in grouping rules (spec §3).

Each field has three states: None = not yet checked, [] = confirmed empty, a list = declared values.
Values are stored as canonical JSON (deduplicated, stably sorted) so later snapshot hashes are stable.
Nothing here writes: store.py owns write transactions; the rules only read a snapshot.
"""
import datetime as dt
import hashlib
import json
import re
import unicodedata

FIELDS = ('depends_on', 'touches', 'resources')
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,127}')
KEY = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
MODES = ('exclusive', 'shared')
LIMITS = dict(touches=262144, resources=65536, pending_parents=65536)
MAX_ITEMS = 256


class ScopeError(ValueError):
    """field: which input is wrong; message: readable reason (no user data echoed)."""
    def __init__(self, field, message):
        super().__init__(message)
        self.field, self.message = field, message


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def is_int(value):
    return type(value) is int


def check(condition, field, message):
    if not condition:
        raise ScopeError(field, message)


def closed(item, keys, field):
    check(isinstance(item, dict) and set(item) == set(keys), field, '欄位須剛好是 ' + '、'.join(sorted(keys)))


def pattern(value):
    """Relative POSIX path or v1 glob: literal text, * inside one component, ** as a whole component,
    trailing slash for a subtree. Returns the NFC form or raises."""
    check(isinstance(value, str) and 1 <= len(value) <= 1024, 'touches', 'path 長度須為 1–1024')
    value = unicodedata.normalize('NFC', value)
    check(not value.startswith('/') and '\\' not in value, 'touches', 'path 須為相對 POSIX 路徑')
    check(not any(unicodedata.category(c) == 'Cc' for c in value), 'touches', 'path 不可含控制字元')
    check(not any(c in value for c in '?[]{}'), 'touches', 'v1 只接受 * 與 ** 這兩種 glob')
    parts = (value[:-1] if value.endswith('/') else value).split('/')
    for part in parts:
        check(part not in ('', '.', '..'), 'touches', 'path 不可有空元件、. 或 ..')
        check(part == '**' or '**' not in part, 'touches', '** 只能單獨成為一個元件')
    return value


def touches(value, config):
    if value is None:
        return None
    check(isinstance(value, list) and len(value) <= MAX_ITEMS, 'touches', 'touches 須為 null 或陣列')
    out = {}
    for item in value:
        check(isinstance(item, dict), 'touches', 'touches 每項須為物件')
        if item.get('kind') == 'path':
            closed(item, ('kind', 'domain', 'pattern'), 'touches')
            check(isinstance(item['domain'], str) and item['domain'] in config['domains'], 'touches',
                  'domain 未在本機 profile 登錄')
            norm = dict(kind='path', domain=item['domain'], pattern=pattern(item['pattern']))
        else:
            closed(item, ('kind', 'key'), 'touches')
            check(item['kind'] == 'area', 'touches', 'kind 須為 path 或 area')
            check(isinstance(item['key'], str) and item['key'] in config['areas'], 'touches',
                  'area 未在本機 profile 登錄')
            norm = dict(kind='area', key=item['key'])
        out[canonical(norm)] = norm
    return [out[k] for k in sorted(out)]


def resources(value, config):
    if value is None:
        return None
    check(isinstance(value, list) and len(value) <= MAX_ITEMS, 'resources', 'resources 須為 null 或陣列')
    out = {}
    for item in value:
        closed(item, ('key', 'mode', 'units'), 'resources')
        key, mode, units = item['key'], item['mode'], item['units']
        check(isinstance(key, str) and key in config['resources'], 'resources', '資源 key 未在本機 profile 登錄')
        check(key not in out, 'resources', '每個資源 key 只能出現一次')
        check(mode in MODES, 'resources', 'mode 須為 exclusive 或 shared')
        check(is_int(units) and units >= 1, 'resources', 'units 須為正整數')
        if mode == 'exclusive':
            check(units == 1, 'resources', 'exclusive 的 units 固定為 1')
        else:
            check(units <= config['resources'][key], 'resources', 'shared 的 units 不可超過容量')
        out[key] = dict(key=key, mode=mode, units=units)
    return [out[k] for k in sorted(out)]


def task_ids(value, field):
    check(isinstance(value, list) and len(value) <= MAX_ITEMS, field, field + ' 須為陣列')
    for item in value:
        check(isinstance(item, str) and ID.fullmatch(item), field, '任務 ID 格式不符')
    return sorted(set(value))


def edges(value, field):
    check(isinstance(value, list) and len(value) <= MAX_ITEMS, field, field + ' 須為陣列')
    out = {}
    for item in value:
        closed(item, ('parent', 'needs', 'scope'), field)
        check(all(isinstance(item[k], str) and ID.fullmatch(item[k]) for k in item), field,
              'parent、needs、scope 須為識別碼')
        out[(item['parent'], item['needs'], item['scope'])] = dict(item)
    return [out[k] for k in sorted(out)]


EDIT_KEYS = {'revision', 'depends_known', 'pending_parents', 'add_edges', 'remove_edges', 'touches', 'resources'}


def edit(data, config):
    """Validate an edit request. Absent key = unchanged; 'revision' (current scope revision, 0 when the task
    has none yet) is required. Returns the normalised changes."""
    check(isinstance(data, dict), 'request', '內容須為 JSON 物件')
    unknown = set(data) - EDIT_KEYS
    check(not unknown, 'request', '不認識的欄位：' + '、'.join(sorted(unknown)))
    check(is_int(data.get('revision')) and data['revision'] >= 0, 'revision', 'revision 須為非負整數')
    check(set(data) != {'revision'}, 'request', '沒有要修改的欄位')
    out = dict(revision=data['revision'])
    if 'depends_known' in data:
        check(type(data['depends_known']) is bool, 'depends_known', 'depends_known 須為 true 或 false')
        out['depends_known'] = data['depends_known']
    if 'pending_parents' in data:
        out['pending_parents'] = task_ids(data['pending_parents'], 'pending_parents')
    for name in ('add_edges', 'remove_edges'):
        if name in data:
            out[name] = edges(data[name], name)
    if 'touches' in data:
        out['touches'] = touches(data['touches'], config)
    if 'resources' in data:
        out['resources'] = resources(data['resources'], config)
    for name in ('touches', 'resources', 'pending_parents'):
        if out.get(name) is not None:
            check(len(canonical(out[name])) <= LIMITS[name], name, name + ' 超過長度上限')
    return out


def view(task_id, row, parents_from_dep, edge_rows):
    """Public shape of one task's scope. row is the task_work_scope row or None (= all unknown)."""
    known = bool(row and row['depends_known'])
    pending = json.loads(row['pending_parents']) if row else []
    scope = dict(
        task_id=task_id,
        depends_on=sorted(set(parents_from_dep)) if known else None,
        depends_known=known,
        pending_parents=pending,
        edges=edge_rows,
        touches=json.loads(row['touches']) if row and row['touches'] is not None else None,
        resources=json.loads(row['resources']) if row and row['resources'] is not None else None,
        revision=row['revision'] if row else 0,
        updated_at=row['updated_at'] if row else None,
    )
    missing = [f for f in FIELDS if scope[f] is None or (f == 'depends_on' and pending)]
    scope['missing_fields'] = missing
    scope['complete'] = not missing
    return scope


# ---------------------------------------------------------------------------------------------------------
# Built-in rules (spec §3, Stage B). One pure judge over a normalised snapshot; the snapshot comes either
# from a read-only DB transaction or from a self-contained overlay file (dry run). Nothing here writes.
# Safety invariant: whatever cannot be proven disjoint is never put in the same group.

RULE_VERSION = 'tp-rules-1'
ACTIVE = ('claiming', 'running', 'saved')
LISTED = ('ready', 'waiting')
PATTERN_BUDGET = 10000
# Reason codes map to the §4 vocabulary so later stages can merge rule and external results.
CLASS = dict(independent='independent', no_companion='independent', unmet_dependency='dependency',
             cycle='dependency', parent_missing='missing', waiting='dependency', gate='dependency',
             paused='dependency', overlap='overlap', uncertain='insufficient_context',
             domain_unproven='insufficient_context', area_unmapped='insufficient_context',
             pattern_budget='insufficient_context', resource='resource', resource_unmapped='missing',
             holder_stale='insufficient_context', capacity='capacity', segment_serial='serial_policy',
             missing='missing', active_unknown='insufficient_context', judged_serial='serial_policy',
             judged_unknown='insufficient_context')


class Budget(Exception):
    pass


def reason(code, **fields):
    return dict(code=code, category=CLASS[code], **fields)


def builtin_parallel(segment, has_deps):
    """Segment value when no stored setting is known (catalog.effective_parallel built-ins, §1.3)."""
    seg = segment or 'dev'
    if seg == 'spec':
        return 'parallel'
    if seg == 'ship':
        return 'serial'
    return 'serial' if has_deps else 'parallel'


def snapshot_hash(snap):
    return hashlib.sha256(canonical(snap).encode('utf-8')).hexdigest()


def order_key(task):
    return (task['priority'], task['sort_key'], task['id'].encode('utf-8'))


def finish(policy, tasks, edges, holders):
    """Sort every list so the same facts give the same snapshot (and hash) whatever the input order."""
    return dict(schema_version=1, rule_version=RULE_VERSION, policy=policy,
                tasks=sorted(tasks, key=lambda t: t['id'].encode('utf-8')),
                edges=sorted(edges, key=lambda e: tuple(e[k].encode('utf-8') for k in ('child', 'parent', 'needs', 'scope'))),
                holders=sorted(holders, key=lambda h: canonical(h)))


def snapshot_from_db(db, config, effective):
    """Read the live facts in one read transaction (or the caller's open one, left untouched).
    effective(task_id, segment) -> 'serial'|'parallel'."""
    own = not db.in_transaction
    if own:
        db.execute('BEGIN')
    try:
        scopes = {r['task_id']: r for r in db.execute('SELECT * FROM task_work_scope')}
        gated = {r[0] for r in db.execute("SELECT DISTINCT task_id FROM spec_delivery WHERE status='gated'")}
        tasks = []
        for r in db.execute("SELECT id,project,state,segment,paused,priority,sort_key,rev FROM task WHERE state IN (%s)"
                            % ','.join('?' * len(LISTED + ACTIVE)), LISTED + ACTIVE).fetchall():
            row = scopes.get(r['id'])
            scope = None if row is None else dict(
                depends_known=bool(row['depends_known']), pending_parents=json.loads(row['pending_parents']),
                touches=None if row['touches'] is None else json.loads(row['touches']),
                resources=None if row['resources'] is None else json.loads(row['resources']))
            tasks.append(dict(id=r['id'], project=r['project'], state=r['state'], segment=r['segment'],
                              paused=bool(r['paused']), priority=r['priority'], sort_key=r['sort_key'], rev=r['rev'],
                              gated=r['id'] in gated, parallel=effective(r['id'], r['segment']), scope=scope))
        edges = [dict(child=r[0], parent=r[1], needs=r[2], scope=r[3], met=bool(r[4]), parent_known=True) for r in db.execute(
            """SELECT d.child,d.parent,d.needs,d.scope,EXISTS(SELECT 1 FROM milestone m WHERE m.task_id=d.parent
               AND m.name=d.needs AND m.scope=d.scope) FROM dep d""")]
    finally:
        if own:
            db.rollback()
    return finish(config, tasks, edges, [])


OVERLAY_KEYS = {'schema_version', 'as_of', 'policy', 'tasks', 'edges', 'milestones', 'holders'}
TASK_KEYS = {'id', 'project', 'state', 'segment', 'paused', 'priority', 'sort_key', 'rev', 'gated', 'parallel', 'scope'}
STATES = ('draft', 'waiting', 'ready', 'claiming', 'running', 'saved', 'review', 'decision', 'blocked', 'closed')


def as_of_seconds(value):
    """Integer Unix seconds or ISO 8601 with an explicit offset; anything else raises ScopeError."""
    if is_int(value) and value >= 0:
        return value
    if isinstance(value, str):
        if value.isdigit():
            return int(value)
        try:
            parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            parsed = None
        if parsed is not None and parsed.tzinfo is not None:
            return int(parsed.timestamp())
    raise ScopeError('as_of', 'as-of 須為 Unix 秒或帶時區的 ISO 8601')


def snapshot_from_overlay(data, as_of, policy_of):
    """Self-contained replay input (spec §7): tasks, edges, milestones, external holders and policy.
    Milestones after as_of do not count; a holder whose `until` is before as_of is stale."""
    f = 'overlay'
    check(isinstance(data, dict) and not set(data) - OVERLAY_KEYS, f, 'overlay 只接受 ' + '、'.join(sorted(OVERLAY_KEYS)))
    check(data.get('schema_version') == 1 and is_int(data.get('schema_version')), f, 'schema_version 須為 1')
    check(as_of_seconds(data.get('as_of')) == as_of, f, 'overlay 的 as_of 與 --as-of 不同，沒有該截面的資料')
    config = policy_of(data.get('policy') if isinstance(data.get('policy'), dict) else {})
    milestones = set()
    for m in data.get('milestones', []):
        check(isinstance(m, dict) and set(m) == {'task_id', 'name', 'scope', 'at'} and is_int(m['at']), f, 'milestone 格式不符')
        if m['at'] <= as_of:
            milestones.add((m['task_id'], m['name'], m['scope']))
    raw_edges = data.get('edges', [])
    check(isinstance(raw_edges, list) and all(isinstance(x, dict) and set(x) == {'child', 'parent', 'needs', 'scope'}
                                              for x in raw_edges), f, 'edge 格式不符')
    links = [dict(e, child=x['child']) for x in raw_edges for e in edges([{k: x[k] for k in ('parent', 'needs', 'scope')}], f)]
    check(all(isinstance(e['child'], str) and ID.fullmatch(e['child']) for e in links), f, 'edge 格式不符')
    links = [dict(e, met=(e['parent'], e['needs'], e['scope']) in milestones) for e in links]
    tasks, seen = [], set()
    for t in data.get('tasks', []):
        check(isinstance(t, dict) and not set(t) - TASK_KEYS and {'id', 'project', 'state'} <= set(t), f, 'task 格式不符')
        check(isinstance(t['id'], str) and ID.fullmatch(t['id']) and t['id'] not in seen, f, 'task id 不合法或重複')
        check(t['state'] in STATES and t.get('segment') in (None, 'spec', 'dev', 'ship'), f, 'state／segment 不合法')
        check(t.get('parallel') in (None, 'serial', 'parallel'), f, 'parallel 須為 serial 或 parallel')
        seen.add(t['id'])
        scope = t.get('scope')
        if scope is not None:
            check(isinstance(scope, dict) and not set(scope) - {'depends_known', 'pending_parents', 'touches', 'resources'},
                  f, 'scope 格式不符')
            scope = dict(depends_known=scope.get('depends_known') is True,
                         pending_parents=task_ids(scope.get('pending_parents', []), 'pending_parents'),
                         touches=touches(scope.get('touches'), config), resources=resources(scope.get('resources'), config))
        has_deps = any(e['child'] == t['id'] for e in links)
        tasks.append(dict(id=t['id'], project=str(t['project']), state=t['state'], segment=t.get('segment'),
                          paused=t.get('paused') is True, priority=t.get('priority', 2), sort_key=t.get('sort_key', 0),
                          rev=t.get('rev', 1), gated=t.get('gated') is True,
                          parallel=t.get('parallel') or builtin_parallel(t.get('segment'), has_deps), scope=scope))
        check(is_int(tasks[-1]['priority']) and isinstance(tasks[-1]['sort_key'], (int, float)), f, 'priority／sort_key 型別不符')
    holders = []
    for h in data.get('holders', []):
        check(isinstance(h, dict) and set(h) == {'holder', 'key', 'units', 'until'} and is_int(h['units'])
              and h['units'] >= 1 and is_int(h['until']) and isinstance(h['holder'], str) and isinstance(h['key'], str),
              f, 'holder 格式不符')
        holders.append(dict(holder=h['holder'], key=h['key'], units=h['units'], fresh=h['until'] >= as_of))
    for e in links:
        e['parent_known'] = e['parent'] in seen
    return finish(config, [t for t in tasks if t['state'] in LISTED + ACTIVE], links, holders)


# --- path / glob intersection -------------------------------------------------------------------------

def _meet(p, q, star, same, budget):
    """Is there a word matched by both pattern sequences? `star` matches zero or more units; `same(a, b)`
    says whether two non-star units can match one common unit. Product-automaton reachability."""
    seen, stack = set(), [(0, 0)]
    while stack:
        i, j = stack.pop()
        if (i, j) in seen:
            continue
        seen.add((i, j))
        budget[0] -= 1
        if budget[0] < 0:
            raise Budget()
        if i == len(p) and j == len(q):
            return True
        ps, qs = i < len(p) and p[i] == star, j < len(q) and q[j] == star
        if ps:
            stack.append((i + 1, j))
            if j < len(q):
                stack.append((i, j + 1))
        if qs:
            stack.append((i, j + 1))
            if i < len(p):
                stack.append((i + 1, j))
        if i < len(p) and j < len(q) and not ps and not qs and same(p[i], q[j]):
            stack.append((i + 1, j + 1))
    return False


def components(pattern_text):
    """Trailing slash = the directory itself plus everything below it. Case is folded on both sides, which
    can only make more pairs overlap (safe on case-insensitive file systems)."""
    text = pattern_text.casefold()
    return text[:-1].split('/') + ['**'] if text.endswith('/') else text.split('/')


def paths_meet(a, b, budget):
    def same(x, y):
        return _meet(x, y, '*', lambda c, d: c == d, budget)
    return _meet(components(a), components(b), '**', same, budget)


def regions(items, policy):
    """Expand touches into ('path', domain, pattern) / ('named', key) / ('unmapped', key)."""
    out = []
    for item in items:
        if item['kind'] == 'path':
            out.append(('path', item['domain'], item['pattern']))
            continue
        area = policy['areas'].get(item['key'])
        paths = area.get('paths') if isinstance(area, dict) else None
        if isinstance(paths, list) and paths and all(isinstance(p, str) for p in paths):
            try:
                out.extend(('path', area['domain'], pattern(p)) for p in paths)
            except ScopeError:
                out.append(('unmapped', item['key']))
        elif isinstance(area, dict) and area.get('independent') is True:
            out.append(('named', item['key']))
        else:
            out.append(('unmapped', item['key']))
    return out


def overlap(a, b, policy):
    """Two touches lists -> None (provably disjoint), ('overlap', [x, y]) or (unknown code, detail)."""
    unknown = None
    for x in regions(a, policy):
        for y in regions(b, policy):
            if 'unmapped' in (x[0], y[0]):
                unknown = unknown or ('area_unmapped', [x[1], y[1]] if x[0] == 'unmapped' else [y[1], x[1]])
            elif x[0] == 'named' or y[0] == 'named':
                if x == y:
                    return ('overlap', [x[1], y[1]])
            elif x[1] != y[1]:
                if not (x[1] in policy['isolated'] and y[1] in policy['isolated']):
                    unknown = unknown or ('domain_unproven', [x[1], y[1]])
            else:
                try:
                    if paths_meet(x[2], y[2], [PATTERN_BUDGET]):
                        return ('overlap', [x[1] + ':' + x[2], y[1] + ':' + y[2]])
                except Budget:
                    unknown = unknown or ('pattern_budget', [x[2], y[2]])
    return unknown


# --- the judge -------------------------------------------------------------------------------------------

def missing_fields(task):
    s = task['scope']
    if s is None:
        return list(FIELDS)
    out = []
    if not s['depends_known'] or s['pending_parents']:
        out.append('depends_on')
    out += [f for f in ('touches', 'resources') if s[f] is None]
    return out


def need(task, policy):
    """{key: units} with exclusive = whole capacity; None when a key is not registered."""
    out = {}
    for r in task['scope']['resources']:
        cap = policy['resources'].get(r['key'])
        if cap is None or r['units'] > cap:
            return None
        out[r['key']] = cap if r['mode'] == 'exclusive' else r['units']
    return out


def cycles(edges, nodes):
    """Strongly connected components with more than one member, or a self loop, over unmet edges."""
    graph = {}
    for e in edges:
        if not e['met']:
            graph.setdefault(e['parent'], set()).add(e['child'])
    index, low, stack, on, out, counter = {}, {}, [], set(), [], [0]

    def visit(v):
        index[v] = low[v] = counter[0]
        counter[0] += 1
        stack.append(v)
        on.add(v)
        for w in sorted(graph.get(v, ())):
            if w not in index:
                visit(w)
                low[v] = min(low[v], low[w])
            elif w in on:
                low[v] = min(low[v], index[w])
        if low[v] == index[v]:
            comp = []
            while True:
                w = stack.pop()
                on.discard(w)
                comp.append(w)
                if w == v:
                    break
            if len(comp) > 1 or v in graph.get(v, ()):
                out.append(sorted(comp))
    for v in sorted(set(graph) | set(nodes)):
        if v not in index:
            visit(v)
    return out


def judge(snap, observed_at, restrict=None):
    """§3: groups, blocked, unknown and per-task verdicts for one snapshot. Pure and deterministic.
    restrict (§4, optional) only adds limits from manual/external judgments: {'unknown': {id: sources},
    'solo': {id: sources}, 'pairs': {frozenset({a, b}): sources}}. Without it the output is the rule baseline."""
    restrict = restrict or {}
    r_unknown, r_solo, r_pairs = (restrict.get(k, {}) for k in ('unknown', 'solo', 'pairs'))
    policy = snap['policy']
    tasks = {t['id']: t for t in snap['tasks']}
    in_cycle = {m: c for c in cycles(snap['edges'], tasks) for m in c}
    unmet = {}
    for e in snap['edges']:
        if not e['met']:
            unmet.setdefault(e['child'], []).append(e)
    actives = [t for t in snap['tasks'] if t['state'] in ACTIVE]
    active_ids = {t['id'] for t in actives}
    used, stale = {}, set()
    for a in actives:
        if not missing_fields(a):
            for k, n in (need(a, policy) or {}).items():
                used[k] = used.get(k, 0) + n
    for h in snap['holders']:
        if h['holder'] in active_ids:
            continue
        if not h['fresh']:
            stale.add(h['key'])
        else:
            used[h['key']] = used.get(h['key'], 0) + h['units']
    vague_actives = sorted(a['id'] for a in actives if missing_fields(a) or need(a, policy) is None)

    verdicts, blocked, unknown, complete = {}, [], [], []
    for t in sorted((t for t in snap['tasks'] if t['state'] in LISTED), key=order_key):
        hard, doubt = [], []
        if t['paused']:
            hard.append(reason('paused'))
        if t['gated']:
            hard.append(reason('gate'))
        for e in sorted(unmet.get(t['id'], []), key=lambda e: (e['parent'], e['needs'], e['scope'])):
            if e['parent_known']:
                hard.append(reason('unmet_dependency', parent=e['parent'], needs=e['needs'], scope=e['scope']))
            else:
                doubt.append(reason('parent_missing', parent=e['parent'], needs=e['needs'], scope=e['scope']))
        if t['id'] in in_cycle:
            hard.append(reason('cycle', members=in_cycle[t['id']]))
        if t['state'] == 'waiting' and not unmet.get(t['id']):
            hard.append(reason('waiting'))
        if t['id'] in r_unknown:
            doubt.append(reason('judged_unknown', sources=r_unknown[t['id']]))
        miss = missing_fields(t)
        if miss:
            doubt.append(reason('missing', fields=miss))
        elif need(t, policy) is None:
            doubt.append(reason('resource_unmapped'))
        elif stale & set(need(t, policy)):
            doubt.append(reason('holder_stale', keys=sorted(stale & set(need(t, policy)))))
        if not doubt and not hard:
            if vague_actives:
                doubt.append(reason('active_unknown', peers=vague_actives))
            for a in actives:
                if a['id'] in vague_actives:
                    continue
                o = overlap(t['scope']['touches'], a['scope']['touches'], policy)
                if o and o[0] == 'overlap':
                    hard.append(reason('overlap', peer=a['id'], ranges=o[1]))
                elif o:
                    doubt.append(reason(o[0], peer=a['id'], ranges=o[1]))
                if a['project'] == t['project'] and 'serial' in (a['parallel'], t['parallel']):
                    hard.append(reason('segment_serial', peer=a['id']))
                judged = r_solo.get(t['id']) or r_pairs.get(frozenset((t['id'], a['id'])))
                if judged:
                    hard.append(reason('judged_serial', peer=a['id'], sources=judged))
            for k, n in sorted(need(t, policy).items()):
                if used.get(k, 0) + n > policy['resources'][k]:
                    hard.append(reason('resource', key=k, used=used.get(k, 0), need=n, capacity=policy['resources'][k]))
            if len(actives) >= policy['max_parallel']:
                hard.append(reason('capacity', used=len(actives), capacity=policy['max_parallel']))
        entry = dict(task_id=t['id'], reasons=hard + doubt)
        if doubt:
            unknown.append(dict(entry, missing_fields=miss, blocked_by=[r['code'] for r in hard]))
            verdicts[t['id']] = ('unknown', hard + doubt, False)
        elif hard:
            blocked.append(entry)
            verdicts[t['id']] = ('must_serial', hard, False)
        else:
            complete.append(t)

    conflicts, pair = [], {}
    for i, x in enumerate(complete):
        for y in complete[i + 1:]:
            found = []
            o = overlap(x['scope']['touches'], y['scope']['touches'], policy)
            if o:
                found.append(reason('overlap' if o[0] == 'overlap' else 'uncertain', ranges=o[1], detail=o[0]))
            if x['project'] == y['project'] and 'serial' in (x['parallel'], y['parallel']):
                found.append(reason('segment_serial'))
            judged = sorted(set(r_solo.get(x['id'], []) + r_solo.get(y['id'], []) +
                                r_pairs.get(frozenset((x['id'], y['id'])), [])))
            if judged:
                found.append(reason('judged_serial', sources=judged))
            nx, ny = need(x, policy), need(y, policy)
            for k in sorted(set(nx) & set(ny)):
                if used.get(k, 0) + nx[k] + ny[k] > policy['resources'][k]:
                    found.append(reason('resource', key=k, used=used.get(k, 0), need=nx[k] + ny[k],
                                        capacity=policy['resources'][k]))
            if found:
                pair[(x['id'], y['id'])] = pair[(y['id'], x['id'])] = found
                conflicts.append(dict(tasks=[x['id'], y['id']], reasons=found))

    groups, rejections = [], []
    for t in complete:
        n = need(t, policy)
        for g in groups:
            why = None
            peer = next((m for m in g['members'] if (t['id'], m) in pair), None)
            if peer:
                why = dict(code=pair[(t['id'], peer)][0]['code'], peer=peer)
            else:
                for k in sorted(n):
                    if g['usage'].get(k, 0) + n[k] > policy['resources'][k]:
                        why = dict(code='resource', key=k, used=g['usage'].get(k, 0), need=n[k],
                                   capacity=policy['resources'][k])
                        break
                if why is None and g['slots'] + 1 > policy['max_parallel']:
                    why = dict(code='capacity', used=g['slots'], capacity=policy['max_parallel'])
            if why is None:
                g['members'].append(t['id'])
                g['slots'] += 1
                for k in n:
                    g['usage'][k] = g['usage'].get(k, 0) + n[k]
                break
            rejections.append(dict(task_id=t['id'], group=g['group'], **why))
        else:
            usage = dict(used)
            for k in n:
                usage[k] = usage.get(k, 0) + n[k]
            groups.append(dict(group=len(groups) + 1, members=[t['id']], usage=usage, slots=len(actives) + 1))

    for g in groups:
        for m in g['members']:
            peers = [p for p in g['members'] if p != m] + sorted(active_ids)
            if peers:
                verdicts[m] = ('can_parallel', [reason('independent', peers=peers)], True)
            else:
                verdicts[m] = ('must_serial', [reason('no_companion')], True)
        g['capacity'] = {k: dict(used=v, capacity=policy['resources'][k])
                         for k, v in sorted(g.pop('usage').items()) if k in policy['resources']}
        g['slots'] = dict(used=g['slots'], capacity=policy['max_parallel'])

    out_tasks = {}
    for tid in sorted(verdicts, key=lambda k: k.encode('utf-8')):
        verdict, why, eligible = verdicts[tid]
        t = tasks[tid]
        rule = dict(verdict=verdict, reason=why, judged_by='rule', judged_at=observed_at)
        out_tasks[tid] = dict(segment_setting=dict(segment=t['segment'] or 'dev', value=t['parallel']),
                              eligible=eligible, missing_fields=missing_fields(t), rule=rule,
                              external=None, manual=None, effective=dict(rule))
    return dict(snapshot_hash=snapshot_hash(snap), observed_at=observed_at, rule_version=RULE_VERSION,
                max_parallel=policy['max_parallel'], active=sorted(active_ids), groups=groups, blocked=blocked,
                unknown=unknown, tasks=out_tasks, pair_conflicts=conflicts, group_capacity_rejections=rejections)
