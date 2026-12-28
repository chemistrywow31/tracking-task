"""Read-only aggregation behind GET /api/dashboard.

Machine fields (ids, states, counts, timestamps) and display strings are kept apart: every display
string is plain Chinese without field names, error codes or English time units. ``owner_aliases``
is supplied by the caller; the public default is only the generic role ``owner``.
"""
from collections import OrderedDict, defaultdict
import copy
import datetime
from decimal import Decimal, ROUND_HALF_UP
import math
from pathlib import Path
import sqlite3
import threading
import time

from .. import groups, metrics
from . import events, projects

SCHEMA_VERSION = 1
WINDOWS = (7, 14, 30)
DEFAULT_DAYS = 7
OWNER_ALIASES = ('owner',)
RUNNING_TIMEOUT = 7200  # same value as the CLI's running limit
PROJECT_LIMIT = 200
ATTENTION_LIMIT = 20
CACHE_SIZE = 6
CACHE_TTL = 30  # seconds: overdue and idle figures move with time alone, not only with data_rev
DAY_OFFSET = 8 * 3600  # daily buckets use UTC+8 calendar days
MAX_DURATION_SEC = 10 ** 12  # about 31,700 years; anything larger is not a real duration
OPEN_STATES = ('draft', 'waiting', 'ready', 'claiming', 'running', 'saved', 'review', 'decision', 'blocked')
CATEGORY_ORDER = ('owner', 'blocked', 'idle', 'review')
HEALTH_ORDER = ('red', 'amber', 'normal', 'quiet')


class Invalid(ValueError):
    """Bad query: callers answer 400 with ``message``."""
    status = 400
    code = 'invalid'


def parse_query(params):
    """Accept only ``days`` in {7, 14, 30}; ``params`` is a mapping of query names to strings."""
    params = dict(params or {})
    if set(params) - {'days'}:
        raise Invalid('只接受「天數」這一個條件')
    raw = params.get('days', str(DEFAULT_DAYS))
    if isinstance(raw, (list, tuple)):
        if len(raw) != 1:
            raise Invalid('天數只能指定一次')
        raw = raw[0]
    if not isinstance(raw, str) or raw not in {str(d) for d in WINDOWS}:
        raise Invalid('天數只能是 7、14 或 30')
    return int(raw)


def _tenths(numerator, denominator):
    """``numerator / denominator`` rounded half up to tenths, as an integer count of tenths."""
    return int((Decimal(numerator) * 10 / Decimal(denominator)).quantize(Decimal(1), ROUND_HALF_UP))


def _trim(tenths):
    whole, frac = divmod(tenths, 10)
    return str(whole) if frac == 0 else f'{whole}.{frac}'


def format_duration_zh(seconds):
    """Durations in Chinese units only: 秒, 分鐘, 小時 (one decimal), 天 (one decimal).

    Seconds and minutes are truncated (59.9 秒 → 59 秒, 59 分 59 秒 → 59 分鐘). Hours and days are
    rounded half up to one decimal, and the unit is chosen after rounding: a rounded value of 48
    hours or more is shown in days. Negative, missing, non-numeric, non-finite or implausibly large
    (over ``MAX_DURATION_SEC``) input gives 「—」.
    """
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
    hours = _tenths(seconds, 3600)
    if hours < 480:
        return f'{_trim(hours)} 小時'
    return f'{_trim(_tenths(seconds, 86400))} 天'


# ---------------------------------------------------------------- aggregation

def _tasks(db, now, has_gates):
    gate = ("EXISTS (SELECT 1 FROM spec_delivery sd WHERE sd.task_id=t.id AND sd.status='gated')"
            if has_gates else '0')
    sql = f"""SELECT t.id, t.project, t.title, t.state, t.priority, t.paused, lower(coalesce(t.wait_for,'')) AS wait_for,
        t.runner, t.term_idle, t.last_at, t.check_at,
        (SELECT count(*) FROM card c WHERE c.task_id=t.id AND c.status='open'
          AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you'))) AS open_cards,
        (SELECT count(*) FROM card c WHERE c.task_id=t.id AND c.status='open' AND c.due_at<=:now
          AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you'))) AS overdue_cards,
        (SELECT min(c.due_at) FROM card c WHERE c.task_id=t.id AND c.status='open' AND c.due_at<=:now
          AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you'))) AS overdue_since,
        EXISTS (SELECT 1 FROM unmet u WHERE u.child=t.id) AS unmet,
        {gate} AS gated
        FROM task t WHERE t.state!='closed'"""
    cursor = db.cursor()
    cursor.row_factory = sqlite3.Row
    return [dict(r) for r in cursor.execute(sql, dict(now=now))]


def classify(t, now, aliases):
    """Flags for one open task; every flag requires the task to be unpaused."""
    active = not t['paused']
    s = t['state']
    owner = active and (s == 'decision' or t['wait_for'] in aliases or t['open_cards'] > 0 or bool(t['gated']))
    overdue_active = active and t['check_at'] <= now and (
        s in ('claiming', 'blocked') or (s == 'running' and t['last_at'] <= now - RUNNING_TIMEOUT))
    blocked = active and s == 'blocked'
    waiting_dep = active and s == 'waiting' and bool(t['unmet'])
    idle = active and s in ('saved', 'running') and (
        t['runner'] == 'idle' or t['term_idle'] == 1 or (s == 'saved' and t['check_at'] <= now))
    return dict(owner=owner, overdue_active=overdue_active, blocked=blocked, waiting_dep=waiting_dep,
                blocked_total=blocked or waiting_dep or overdue_active, idle=idle,
                review=active and s == 'review')


def _reason(t, f, category, now, aliases):
    since = format_duration_zh(now - t['last_at'])
    parts = []
    if category == 'owner':
        if t['overdue_cards']:
            parts.append('確認卡逾期 ' + format_duration_zh(now - t['overdue_since']))
        elif t['open_cards']:
            parts.append('有確認卡等你回覆')
        if t['state'] == 'decision':
            parts.append('等你拍板')
        elif t['wait_for'] in aliases:
            parts.append('等你回覆')
        if t['gated']:
            parts.append('規格關卡等你確認')
    elif category == 'blocked':
        if t['state'] == 'blocked':
            parts.append('流程受阻 ' + since)
        if f['waiting_dep']:
            parts.append('等前置任務完成')
        if f['overdue_active'] and t['state'] == 'claiming':
            parts.append('派工後遲遲沒有回報')
        elif f['overdue_active'] and t['state'] == 'running':
            parts.append('超過 ' + since + ' 沒有進展')
    elif category == 'idle':
        if t['state'] == 'saved' and t['runner'] != 'idle' and t['term_idle'] != 1:
            parts.append('交接後尚未接續 ' + since)
        else:
            parts.append('終端閒置 ' + since)
    else:
        parts.append('等待審查 ' + since)
    return ' · '.join(parts)


def _category(f):
    for name, flag in (('owner', 'owner'), ('blocked', 'blocked_total'), ('idle', 'idle'), ('review', 'review')):
        if f[flag]:
            return name
    return None


def _day(ts):
    return datetime.datetime.fromtimestamp(ts + DAY_OFFSET, datetime.timezone.utc).date()


def window_start(now, days):
    """Unix time of 00:00 (UTC+8) on the first of the ``days`` calendar days ending today.

    Counts and daily bars share this boundary, so the bars always add up to the counts.
    """
    first = _day(now) - datetime.timedelta(days=days - 1)
    midnight = datetime.datetime.combine(first, datetime.time.min, tzinfo=datetime.timezone.utc)
    return int(midnight.timestamp()) - DAY_OFFSET


def _health(c):
    if c['needs_owner'] or c['blocked'] or c['overdue']:
        return 'red'
    if c['idle'] or c['waiting_dep'] or c['review'] >= 3:
        return 'amber'
    return 'normal' if c['open'] else 'quiet'


def _health_reason(c, health):
    if health == 'red':
        items = (('等你決定', c['needs_owner']), ('受阻', c['blocked']), ('逾期', c['overdue']))
    elif health == 'amber':
        items = (('閒置', c['idle']), ('等前置', c['waiting_dep']), ('待審', c['review']))
    elif health == 'normal':
        return f'未結 {c["open"]} · 執行中 {c["running"]}' if c['running'] else f'未結 {c["open"]}'
    else:
        return '靜止 · 0 未結'
    return ' · '.join(f'{k} {v}' for k, v in items if v)


def _hints(summary, throughput, days):
    def pick(value, empty, full):
        return empty if not value else full
    return dict(
        needs_owner=pick(summary['needs_owner'], '目前沒有等你決定的項目',
                         f'{summary["needs_owner"]} 項等你決定' +
                         (f'，其中 {summary["overdue_cards"]} 張確認卡已逾期' if summary['overdue_cards'] else '')),
        blocked_total=pick(summary['blocked_total'], '流程與前置條件皆暢通',
                           f'受阻 {summary["blocked"]} · 等前置 {summary["waiting_dep"]} · 逾期 {summary["overdue_active"]}'),
        idle_sessions=pick(summary['idle_sessions'], '所有執行中終端運作正常',
                           '最久閒置 ' + format_duration_zh(summary['max_idle_sec'])),
        open_tasks=pick(summary['open_tasks'], '尚無未結任務',
                        f'執行中 {summary["running"]} · 待派 {summary["ready_unblocked"]} · 受阻 {summary["blocked"]}'),
        throughput=pick(throughput['closed_count'], f'近 {days} 天尚無完成紀錄',
                        f'近 {days} 天完成 {throughput["closed_count"]} 項，合併 {throughput["merged_count"]} 項'),
        dwell='平均停留 ' + format_duration_zh(throughput['avg_open_dwell_sec']),
        attention_empty='目前沒有需要立即介入的項目',
    )


def aggregate(db, days=DEFAULT_DAYS, owner_aliases=OWNER_ALIASES, now=None, repos=None, rev=None):
    """Build the dashboard body from an open connection. Reads only; never writes."""
    if days not in WINDOWS:
        raise Invalid('天數只能是 7、14 或 30')
    now = int(time.time()) if now is None else int(now)
    aliases = {a.lower() for a in owner_aliases if isinstance(a, str) and a}
    repos = {} if repos is None else repos
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    has_projects = 'project' in tables
    has_gates = 'spec_delivery' in tables and events.gates_supported(db)
    has_groups = {'req_group', 'req_group_task'} <= tables
    has_metrics = 'task_metrics' in tables
    win = window_start(now, days)
    tasks = _tasks(db, now, has_gates)
    flags = {t['id']: classify(t, now, aliases) for t in tasks}
    active = [t for t in tasks if not t['paused']]

    tm_map = {}
    if has_metrics:
        cur = db.execute('SELECT * FROM task_metrics')
        tm_cols = [c[0] for c in cur.description]
        tm_map = {r[0]: dict(zip(tm_cols, r)) for r in cur.fetchall()}
    open_views = {t['id']: metrics._view_from_row(t, tm_map[t['id']], now) for t in tasks if t['id'] in tm_map}
    stale_tasks = sum(1 for t in active if t['state'] in ('claiming', 'running')
                      and open_views.get(t['id'], {}).get('stale_sec') is not None
                      and open_views[t['id']]['stale_sec'] >= RUNNING_TIMEOUT)

    active_groups, ungrouped_open, active_groups_preview = 0, len(tasks), []
    if has_groups:
        grp_rows = groups._rows(db, "SELECT id, project, title, status, priority, sort_key, created_at FROM req_group WHERE status IN ('active', 'draft') ORDER BY priority, sort_key, id")
        active_groups = len(grp_rows)
        grp_members = groups._rows(db, """SELECT r.group_id, r.pr_order, t.id, t.project, t.title, t.state, t.priority,
            t.paused, t.wait_for, t.last_at, t.check_at, t.runner, t.term_idle, t.handoff_ref
            FROM req_group_task r JOIN task t ON t.id=r.task_id ORDER BY r.group_id, r.pr_order, r.task_id""")
        grouped_ids = {r['id'] for r in grp_members}
        ungrouped_open = sum(1 for t in tasks if t['id'] not in grouped_ids)
        by_gid = defaultdict(list)
        for r in grp_members:
            by_gid[r['group_id']].append(r)
        top_groups = grp_rows[:5]
        top_tids = [r['id'] for g in top_groups for r in by_gid.get(g['id'], ())]
        if top_groups:
            merged_set = ({r[0] for r in db.execute(f"SELECT DISTINCT task_id FROM milestone WHERE name='MERGED' AND task_id IN ({','.join('?' * len(top_tids))})", tuple(top_tids))}
                          if top_tids else set())
            unmet_parents = defaultdict(list)
            for child, parent in (db.execute(f"SELECT DISTINCT child, parent FROM unmet WHERE child IN ({','.join('?' * len(top_tids))})", tuple(top_tids)) if top_tids else ()):
                unmet_parents[child].append(parent)
            open_by_id = {t['id']: t for t in tasks}
            ctx = dict(
                live={r['id']: r for g in top_groups for r in by_gid.get(g['id'], ())},
                open_cards=defaultdict(int, {tid: open_by_id[tid]['open_cards'] for tid in top_tids if tid in open_by_id}),
                overdue_since={tid: open_by_id[tid]['overdue_since'] for tid in top_tids if tid in open_by_id and open_by_id[tid]['overdue_since'] is not None},
                unmet=unmet_parents,
                gated={tid for tid in top_tids if tid in open_by_id and open_by_id[tid]['gated']},
                views={r['id']: (metrics._view_from_row(r, tm_map[r['id']], now) if r['id'] in tm_map
                                 else metrics.task_metrics_view(db, r, now=now))
                       for g in top_groups for r in by_gid.get(g['id'], ())},
            )
            for g in top_groups:
                members = [dict(r, merged_sha='merged' if r['id'] in merged_set else None) for r in by_gid.get(g['id'], ())]
                roll = metrics.group_metrics_rollup(db, g['id'], members, now=now, group_row=g, owner_aliases=owner_aliases, ctx=ctx)
                bn = roll['bottleneck']
                active_groups_preview.append(dict(
                    id=g['id'], project=g['project'], title=g['title'], status=g['status'], priority=g['priority'],
                    progress=groups._progress(members), total_active_run_sec=roll['metrics']['total_active_run_sec'],
                    active_run_display=format_duration_zh(roll['metrics']['total_active_run_sec']),
                    bottleneck=bn, bottleneck_summary=bn['reason_zh'] if bn else '目前進度正常',
                ))

    def count(flag):
        return sum(1 for t in tasks if flags[t['id']][flag])
    total, closed = db.execute("SELECT count(*), coalesce(sum(state='closed'),0) FROM task").fetchone()
    states = {s: sum(1 for t in active if t['state'] == s) for s in OPEN_STATES}
    idle_ages = [now - t['last_at'] for t in tasks if flags[t['id']]['idle']]
    summary = dict(
        total_tasks=total, open_tasks=len(tasks), closed_tasks=closed,
        needs_owner=count('owner'),
        overdue_cards=sum(t['overdue_cards'] for t in active),
        open_gates=sum(1 for t in active if t['gated']),
        blocked=count('blocked'), waiting_dep=count('waiting_dep'), overdue_active=count('overdue_active'),
        blocked_total=count('blocked_total'),
        idle_sessions=count('idle'), max_idle_sec=max(idle_ages) if idle_ages else None,
        running=states['running'], claiming=states['claiming'], saved=states['saved'],
        ready_unblocked=sum(1 for t in active if t['state'] == 'ready' and not t['unmet']),
        review=states['review'], decision=states['decision'], waiting=states['waiting'], draft=states['draft'],
        paused=sum(1 for t in tasks if t['paused']),
        active_groups=active_groups, ungrouped_open=ungrouped_open, stale_tasks=stale_tasks,
    )

    # Throughput over the window.
    closed_rows = db.execute("SELECT id, project, last_at FROM task WHERE state='closed' AND last_at>=? AND last_at<=?",
                             (win, now)).fetchall()
    merged_rows = db.execute("""SELECT task_id, min(at) FROM milestone WHERE name='MERGED' AND at>=? AND at<=?
        GROUP BY task_id""", (win, now)).fetchall()
    if has_metrics and tm_map:
        dwell_vals = [open_views[t['id']]['stage_dwell_sec'] for t in tasks
                      if t['state'] != 'draft' and t['id'] in open_views and open_views[t['id']]['stage_dwell_sec'] is not None]
        avg_open_dwell = round(sum(dwell_vals) / len(dwell_vals)) if dwell_vals else None
        closed_views = {cid: metrics._view_from_row(dict(id=cid, state='closed', paused=0), tm_map[cid], now)
                        for cid, _, _ in closed_rows if cid in tm_map}
        lead_vals = [v['lead_sec'] for v in closed_views.values() if v['lead_sec'] is not None]
        avg_lead = round(sum(lead_vals) / len(lead_vals)) if lead_vals else None
        sample = list(open_views.values()) + list(closed_views.values())
        q_vals = [v['queue_sec'] for v in sample if v['queue_sec'] is not None]
        a_vals = [v['active_run_sec'] for v in sample if v['active_run_sec'] is not None]
        r_vals = [v['blocked_ratio'] for v in sample if v['blocked_ratio'] is not None]
        avg_queue = round(sum(q_vals) / len(q_vals)) if q_vals else None
        avg_active_run = round(sum(a_vals) / len(a_vals)) if a_vals else None
        avg_blocked_ratio = round(sum(r_vals) / len(r_vals), 4) if r_vals else None
    else:
        dwell = [now - t['last_at'] for t in tasks if t['state'] != 'draft']
        lead = db.execute("""SELECT avg(t.last_at - e.first) FROM task t JOIN
            (SELECT task_id, min(happened_at) AS first FROM event WHERE task_id IS NOT NULL GROUP BY task_id) e
            ON e.task_id=t.id WHERE t.state='closed' AND t.last_at>=? AND t.last_at<=?""", (win, now)).fetchone()[0]
        avg_open_dwell = round(sum(dwell) / len(dwell)) if dwell else None
        avg_lead = round(lead) if lead is not None else None
        avg_queue = avg_active_run = avg_blocked_ratio = None
    today = _day(now)
    daily = OrderedDict(((today - datetime.timedelta(days=i)).isoformat(), dict(closed=0, merged=0))
                        for i in range(days - 1, -1, -1))
    for _, _, at in closed_rows:
        key = _day(at).isoformat()
        if key in daily:
            daily[key]['closed'] += 1
    for _, at in merged_rows:
        key = _day(at).isoformat()
        if key in daily:
            daily[key]['merged'] += 1
    throughput = dict(
        window_days=days, closed_count=len(closed_rows), merged_count=len(merged_rows),
        wip_count=sum(states[s] for s in ('claiming', 'running', 'saved', 'review', 'decision', 'blocked')),
        avg_open_dwell_sec=avg_open_dwell, avg_lead_sec=avg_lead,
        avg_queue_sec=avg_queue, avg_active_run_sec=avg_active_run, avg_blocked_ratio=avg_blocked_ratio,
        daily=[dict(date=k, **v) for k, v in daily.items()],
    )

    # Projects: registered (not archived) united with task.project.
    merged_projects = projects.union(db)
    blank = dict(open=0, needs_owner=0, blocked=0, overdue=0, idle=0, waiting_dep=0, running=0, review=0,
                 ready=0, draft=0, closed_window=0, closed_total=0)
    counts = {k: dict(blank) for k in merged_projects}
    last = {k: None for k in merged_projects}
    for t in tasks:
        c, f = counts[t['project']], flags[t['id']]
        c['open'] += 1
        c['needs_owner'] += f['owner']
        c['blocked'] += f['blocked']
        c['overdue'] += f['overdue_active'] or (not t['paused'] and t['overdue_cards'] > 0)
        c['idle'] += f['idle']
        c['waiting_dep'] += f['waiting_dep']
        if not t['paused'] and t['state'] in ('running', 'review', 'ready', 'draft'):
            c[t['state']] += 1
    for _, project, _ in closed_rows:
        counts[project]['closed_window'] += 1
    for project, n, at in db.execute('SELECT project, sum(state=\'closed\'), max(last_at) FROM task GROUP BY project'):
        counts[project]['closed_total'] = n or 0
        last[project] = at
    factory_projects_lower = set()
    try:
        from .. import config as config_module
        cfg = config_module.load_factory_config()
        factory_projects_lower = {str(k).strip().lower() for k in (cfg.projects or {}) if str(k).strip()}
    except (OSError, ValueError, RuntimeError, AttributeError, ImportError):
        factory_projects_lower = set()
    rows = []
    for key, p in merged_projects.items():
        c = counts[key]
        health = _health(c)
        bound, display = projects.repo_status(key, repos)
        is_configured = bool(p['registered'] or bound or key.lower() in factory_projects_lower)
        rows.append(dict(id=key, label=p['label'], description=p['description'], registered=p['registered'],
                         archived=bool(p['archived']), repo_bound=bound, repo_display=display,
                         configured=is_configured, health=health,
                         health_reason=_health_reason(c, health), counts=c,
                         last_at=last[key] if last[key] is not None else p.get('updated_at')))
    rows.sort(key=lambda r: (HEALTH_ORDER.index(r['health']), -r['counts']['open'], r['id']))

    # Attention list: one entry per task, at its most urgent category.
    items = []
    for t in tasks:
        f = flags[t['id']]
        category = _category(f)
        if category is None:
            continue
        overdue = bool(t['overdue_cards']) or f['overdue_active']
        items.append(dict(task_id=t['id'], project=t['project'], title=t['title'], state=t['state'],
                          priority=t['priority'], category=category, reason=_reason(t, f, category, now, aliases),
                          since_at=t['last_at'], open_cards=t['open_cards'], overdue=overdue))
    items.sort(key=lambda i: (CATEGORY_ORDER.index(i['category']), not i['overdue'], i['priority'], i['since_at'],
                              i['task_id']))
    body = dict(
        schema_version=SCHEMA_VERSION, generated_at=now, window_days=days,
        data_rev=events.data_rev(db, tables=tables) if rev is None else rev,
        capabilities=dict(projects_table=has_projects, task_parallel=has_gates,
                          req_groups=has_groups, task_metrics=has_metrics),
        summary=summary, throughput=throughput, hints=_hints(summary, throughput, days),
        active_groups_preview=active_groups_preview,
        projects_total=len(rows), projects_truncated=len(rows) > PROJECT_LIMIT, projects=rows[:PROJECT_LIMIT],
        attention_total=len(items), attention=items[:ATTENTION_LIMIT],
        # Task ids behind each drill-down preset, so the list shows exactly the rows a figure counted.
        drill=dict(owner=[t['id'] for t in tasks if flags[t['id']]['owner']],
                   blocked=[t['id'] for t in tasks if flags[t['id']]['blocked_total']],
                   overdue=[t['id'] for t in tasks if flags[t['id']]['overdue_active'] or (not t['paused'] and t['overdue_cards'] > 0)],
                   idle=[t['id'] for t in tasks if flags[t['id']]['idle']],
                   ready_unblocked=[t['id'] for t in active if t['state'] == 'ready' and not t['unmet']],
                   closed_window=[r[0] for r in closed_rows]),
    )
    return body


DISPLAY_FIELDS = ('hints', 'projects[].health_reason', 'projects[].repo_display', 'attention[].reason',
                  'active_groups_preview[].active_run_display', 'active_groups_preview[].bottleneck_summary')


def display_strings(body):
    """Every display string the API emits (task titles and project labels are user data, not included)."""
    out = list(body['hints'].values())
    out += [p['health_reason'] for p in body['projects']] + [p['repo_display'] for p in body['projects']]
    out += [a['reason'] for a in body['attention']]
    for g in body.get('active_groups_preview', ()):
        out.extend((g['active_run_display'], g['bottleneck_summary']))
        if g.get('bottleneck') and g['bottleneck'].get('reason_zh'):
            out.append(g['bottleneck']['reason_zh'])
    return out


# ---------------------------------------------------------------- cached entry point

class Dashboard:
    """Per-database entry point with a tiny cache keyed by (data_rev, days, aliases, time bucket)."""

    def __init__(self, path, owner_aliases=OWNER_ALIASES, repos=None, size=CACHE_SIZE, ttl=CACHE_TTL):
        self.path = Path(path).resolve()
        self.aliases = tuple(owner_aliases)
        self.repos = repos
        self.size, self.ttl = size, ttl
        self.cache = OrderedDict()
        self.lock = threading.Lock()
        self.hits = self.misses = 0

    def get(self, params=None, now=None):
        days = parse_query(params)
        now = int(time.time()) if now is None else int(now)
        db = events.read_only(self.path)
        try:
            db.execute('BEGIN')  # one snapshot for the revision and the aggregation
            rev = events.data_rev(db)
            key = (rev, days, self.aliases, now // self.ttl)
            with self.lock:
                if key in self.cache:
                    self.cache.move_to_end(key)
                    self.hits += 1
                    return copy.deepcopy(self.cache[key])
            repos = projects.repositories() if self.repos is None else self.repos
            body = aggregate(db, days, self.aliases, now, repos, rev=rev)
            db.rollback()
        finally:
            db.close()
        with self.lock:
            self.misses += 1
            self.cache[key] = body
            while len(self.cache) > self.size:
                self.cache.popitem(last=False)
        return copy.deepcopy(body)
