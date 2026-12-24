"""Read-only aggregation behind GET /api/trends.

Computes honest development throughput trends, deduplicated PR counts vs. local
(no-PR) deliveries, period-over-period comparisons, and per-project requirement
group -> split PR breakdowns directly from ``tasks.sqlite3`` with zero writes.
"""

from __future__ import annotations

import datetime
import re
import sqlite3
import time
from collections import OrderedDict, defaultdict
from typing import Any

from .. import split_groups
from . import events, pipelines, sense

SCHEMA_VERSION = 1
VALID_WINDOWS = frozenset({"7", "14", "30", "all"})
DEFAULT_DAYS = "14"
WEEKLY_THRESHOLD_DAYS = 45
PROJECT_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
IN_PROGRESS_STATES = frozenset({"running", "review", "claiming", "saved"})
STANDALONE_CAP = 25


class Invalid(ValueError):
    """Bad query parameter: HTTP handler replies 400."""

    status = 400
    code = "invalid"


def local_tz_offset_sec(now: int | None = None) -> int:
    """Return current local timezone UTC offset in seconds (defaults to UTC+8 if unavailable)."""
    try:
        ts = time.time() if now is None else float(now)
        offset = datetime.datetime.fromtimestamp(ts).astimezone().utcoffset()
        if offset is not None:
            return int(offset.total_seconds())
    except (OSError, OverflowError, ValueError):
        pass
    return 8 * 3600


def parse_query(params: Any) -> dict[str, Any]:
    """Validate GET /api/trends query parameters (`days` in 7|14|30|all, optional `project`)."""
    raw: dict[str, str] = {}
    items = params.items() if isinstance(params, dict) else (params or ())
    for k, v in items:
        if k not in ("days", "project"):
            raise Invalid("只接受 days 與 project 查詢條件")
        if k in raw:
            raise Invalid(f"查詢參數 {k} 不可重複指定")
        val = v[0] if isinstance(v, (list, tuple)) and len(v) == 1 else v
        if not isinstance(val, str):
            raise Invalid("查詢參數格式錯誤")
        raw[k] = val

    days_raw = raw.get("days", DEFAULT_DAYS).strip().lower()
    if days_raw not in VALID_WINDOWS:
        raise Invalid("days 僅支援 7、14、30 或 all")
    days_val: int | str = "all" if days_raw == "all" else int(days_raw)

    proj_raw = raw.get("project", "").strip()
    if proj_raw:
        if not PROJECT_RE.fullmatch(proj_raw):
            raise Invalid("project 參數格式不符")
        project_val: str | None = proj_raw
    else:
        project_val = None

    return {"days": days_val, "project": project_val}


def _date_for_ts(ts: int, tz_offset_sec: int) -> datetime.date:
    return datetime.datetime.fromtimestamp(int(ts) + tz_offset_sec, datetime.timezone.utc).date()


def _midnight_ts(day: datetime.date, tz_offset_sec: int) -> int:
    dt = datetime.datetime.combine(day, datetime.time.min, tzinfo=datetime.timezone.utc)
    return int(dt.timestamp()) - tz_offset_sec


def _delta_obj(current: float, previous: float | None) -> dict[str, Any]:
    if previous is None:
        return {"current": current, "previous": None, "delta": None, "delta_pct": None}
    diff = round(current - previous, 2) if isinstance(current, float) or isinstance(previous, float) else current - previous
    if previous == 0:
        pct = None
    else:
        pct = round(((current - previous) / previous) * 100.0, 1)
    return {"current": current, "previous": previous, "delta": diff, "delta_pct": pct}


def _short_sha(raw: str | None) -> str | None:
    s = str(raw or "").strip()
    if not s:
        return None
    return s[:7] if len(s) > 7 and re.fullmatch(r"[0-9a-fA-F]+", s) else s


def _configured_projects_safe(explicit: Any = None) -> list[str]:
    if explicit is not None:
        return [str(x).strip() for x in explicit if str(x or "").strip()]
    try:
        return list(pipelines._configured_factory_projects())
    except (OSError, ValueError, RuntimeError, AttributeError, ImportError):
        return []


def aggregate(
    db: sqlite3.Connection,
    *,
    days: int | str = 14,
    project: str | None = None,
    now: int | None = None,
    tz_offset_sec: int | None = None,
    configured_projects: Any = None,
    live_worker_projects: Any = None,
    rev: str | None = None,
) -> dict[str, Any]:
    """Aggregate read-only development trends and per-project PR reports from an open DB connection."""
    if isinstance(days, str):
        days_clean = days.strip().lower()
        if days_clean not in VALID_WINDOWS:
            raise Invalid("days 僅支援 7、14、30 或 all")
        window: int | str = "all" if days_clean == "all" else int(days_clean)
    elif isinstance(days, int) and str(days) in VALID_WINDOWS:
        window = days
    else:
        raise Invalid("days 僅支援 7、14、30 或 all")

    if project is not None:
        project = str(project).strip() or None
        if project is not None and not PROJECT_RE.fullmatch(project):
            raise Invalid("project 參數格式不符")

    now_ts = int(time.time()) if now is None else int(now)
    offset = local_tz_offset_sec(now_ts) if tz_offset_sec is None else int(tz_offset_sec)

    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    data_rev = events.data_rev(db, tables=tables) if rev is None else rev

    task_cols = {r[1] for r in db.execute("PRAGMA table_info(task)")}
    has_segment = "segment" in task_cols
    has_paused = "paused" in task_cols
    has_sort_key = "sort_key" in task_cols
    has_priority = "priority" in task_cols
    select_cols = [
        "id",
        "project",
        "title",
        "state",
        "last_at",
        "handoff_ref",
        "segment" if has_segment else "NULL AS segment",
        "paused" if has_paused else "0 AS paused",
        "sort_key" if has_sort_key else "0 AS sort_key",
        "priority" if has_priority else "2 AS priority",
    ]
    cur = db.execute(f"SELECT {', '.join(select_cols)} FROM task")
    col_names = [c[0] for c in cur.description]
    task_rows = [dict(zip(col_names, r)) for r in cur.fetchall()]

    proj_rows: list[dict[str, Any]] = []
    if "project" in tables:
        pcur = db.execute("SELECT id, label, archived FROM project")
        pcols = [c[0] for c in pcur.description]
        proj_rows = [dict(zip(pcols, r)) for r in pcur.fetchall()]

    formal_gmap: dict[str, dict[str, Any]] = {}
    formal_groups_meta: dict[str, dict[str, Any]] = {}
    if {"req_group", "req_group_task"} <= tables:
        gcur = db.execute("SELECT id, project, title, status, priority, refined_spec, original_quote FROM req_group")
        gcols = [c[0] for c in gcur.description]
        for r in gcur.fetchall():
            gd = dict(zip(gcols, r))
            formal_groups_meta[gd["id"]] = gd
        mcur = db.execute(
            """SELECT r.task_id, r.group_id, g.title AS group_title, g.status AS group_status,
                      r.split_rationale, r.pr_order
               FROM req_group_task r JOIN req_group g ON g.id = r.group_id"""
        )
        mcols = [c[0] for c in mcur.description]
        for r in mcur.fetchall():
            md = dict(zip(mcols, r))
            formal_gmap[md["task_id"]] = md

    merged_sha_by_task: dict[str, str] = {}
    if "milestone" in tables:
        for tid, ev in db.execute("SELECT task_id, evidence FROM milestone WHERE name='MERGED' ORDER BY at ASC, rowid ASC"):
            if ev:
                merged_sha_by_task[tid] = str(ev)

    configured = _configured_projects_safe(configured_projects)
    catalog = split_groups.build_canonical_project_map(
        task_rows,
        project_rows=proj_rows,
        configured_projects=configured,
        live_worker_projects=live_worker_projects,
    )
    canonical_by_lower = catalog["canonical_by_lower"]
    info_by_lower = catalog["info_by_lower"]
    visible_lowers = set(catalog["visible_lowers"])

    req_index = split_groups.build_requirement_index(
        task_rows, formal_group_map=formal_gmap, formal_groups=formal_groups_meta,
    )
    split_map = req_index["split_map"]
    req_group_members = req_index["group_members"]
    req_member_ids_by_gid = {gid: {m["id"] for m in mlist} for gid, mlist in req_group_members.items()}
    req_member_pos_by_gid = {
        gid: {m["id"]: idx for idx, m in enumerate(mlist)}
        for gid, mlist in req_group_members.items()
    }
    rows_by_id = {r["id"]: r for r in task_rows}

    # Resolve optional project filter case-insensitively.
    filter_lower: str | None = None
    selected_project: str | None = None
    if project is not None:
        filter_lower = project.lower()
        selected_project = canonical_by_lower.get(filter_lower, project)

    # Enrich each task with canonical project, parsed PR, stage, split group info.
    enriched_all: list[dict[str, Any]] = []
    for row in task_rows:
        tid = row["id"]
        raw_proj = str(row["project"] or "").strip()
        proj_low = raw_proj.lower()
        canon_proj = canonical_by_lower.get(proj_low, raw_proj)
        sinfo = split_map.get(tid, {})
        kv = split_groups.parse_meta(row.get("handoff_ref"))
        pr_num = sinfo.get("pr") or split_groups.parse_pr_number(kv.get("pr")) or None
        raw_sha = sinfo.get("merge_sha") or merged_sha_by_task.get(tid) or ""
        stage = sense.normalize_stage_slug(kv.get("live_stage") or kv.get("stage") or "")
        if not stage:
            if row["state"] == "closed":
                stage = "done"
            elif row["state"] == "review" or row.get("segment") == "ship":
                stage = "review"
            elif row.get("segment") == "spec":
                stage = "spec"
            else:
                stage = "dev"
        enriched_all.append({
            "id": tid,
            "project": canon_proj,
            "project_lower": proj_low,
            "title": row["title"],
            "state": row["state"],
            "stage": stage,
            "paused": bool(row.get("paused")),
            "priority": int(row["priority"]) if row.get("priority") is not None else 2,
            "sort_key": float(row["sort_key"] or 0.0),
            "last_at": int(row["last_at"] or 0),
            "pr": pr_num,
            "merge_sha": _short_sha(raw_sha),
            "parent": sinfo.get("parent") or "",
            "group_id": sinfo.get("group_id"),
            "group_title": sinfo.get("group_title"),
            "pr_order": sinfo.get("pr_order"),
            "split_rationale": sinfo.get("split_rationale") or "",
            "group_source": sinfo.get("group_source"),
            "split_children_count": int(sinfo.get("split_children_count") or 0),
        })

    def _in_visible_scope(item: dict[str, Any]) -> bool:
        return item["project_lower"] in visible_lowers

    def _in_query_scope(item: dict[str, Any]) -> bool:
        if filter_lower is not None:
            return item["project_lower"] == filter_lower
        return item["project_lower"] in visible_lowers

    scoped_tasks = [t for t in enriched_all if _in_query_scope(t)]
    visible_tasks = [t for t in enriched_all if _in_visible_scope(t)]

    # Determine window boundaries & granularity.
    today = _date_for_ts(now_ts, offset)
    if window == "all":
        closed_ts = [t["last_at"] for t in scoped_tasks if t["state"] == "closed" and t["last_at"] > 0]
        if closed_ts:
            earliest_day = _date_for_ts(min(closed_ts), offset)
        else:
            earliest_day = today
        earliest_day = min(earliest_day, today)
        span_days = (today - earliest_day).days + 1
        win_start = _midnight_ts(earliest_day, offset)
        prev_start: int | None = None
        prev_end: int | None = None
        granularity = "week" if span_days > WEEKLY_THRESHOLD_DAYS else "day"
        effective_days = max(1, span_days)
    else:
        effective_days = int(window)
        first_day = today - datetime.timedelta(days=effective_days - 1)
        prev_first_day = first_day - datetime.timedelta(days=effective_days)
        win_start = _midnight_ts(first_day, offset)
        prev_start = _midnight_ts(prev_first_day, offset)
        prev_end = win_start - 1
        granularity = "day"

    # Build ordered time buckets.
    buckets: OrderedDict[str, dict[str, Any]] = OrderedDict()
    if granularity == "day":
        start_day = _date_for_ts(win_start, offset)
        cur_day = start_day
        while cur_day <= today:
            iso = cur_day.isoformat()
            buckets[iso] = {
                "date": iso,
                "end_date": iso,
                "label": cur_day.strftime("%m/%d"),
                "pr_count": 0,
                "pr_task_count": 0,
                "local_delivered": 0,
                "total_delivered": 0,
                "_proj_pr": defaultdict(int),
                "_proj_delivered": defaultdict(int),
                "_proj_local": defaultdict(int),
            }
            cur_day += datetime.timedelta(days=1)
    else:
        start_day = _date_for_ts(win_start, offset)
        # Anchor weekly buckets on Monday.
        cur_mon = start_day - datetime.timedelta(days=start_day.weekday())
        end_mon = today - datetime.timedelta(days=today.weekday())
        while cur_mon <= end_mon:
            wk_end = min(today, cur_mon + datetime.timedelta(days=6))
            key = cur_mon.isoformat()
            buckets[key] = {
                "date": key,
                "end_date": wk_end.isoformat(),
                "label": f"{cur_mon.strftime('%m/%d')}~{wk_end.strftime('%m/%d')}",
                "pr_count": 0,
                "pr_task_count": 0,
                "local_delivered": 0,
                "total_delivered": 0,
                "_proj_pr": defaultdict(int),
                "_proj_delivered": defaultdict(int),
                "_proj_local": defaultdict(int),
            }
            cur_mon += datetime.timedelta(days=7)

    def _bucket_key(ts: int) -> str:
        d = _date_for_ts(ts, offset)
        if granularity == "week":
            d = d - datetime.timedelta(days=d.weekday())
        return d.isoformat()

    # Period aggregation helper (deduplicates PRs per (canonical_project_lower, pr_num)).
    def _summarize_period(items: list[dict[str, Any]], start_ts: int, end_ts: int) -> dict[str, Any]:
        unique_prs: dict[tuple[str, str], dict[str, Any]] = {}
        delivered = 0
        local_delivered = 0
        pr_tasks = 0
        proj_set: set[str] = set()
        for t in items:
            if t["state"] != "closed":
                continue
            ts = t["last_at"]
            if ts < start_ts or ts > end_ts:
                continue
            delivered += 1
            proj_set.add(t["project_lower"])
            if t["pr"]:
                pr_tasks += 1
                pkey = (t["project_lower"], t["pr"])
                prev_rec = unique_prs.get(pkey)
                if prev_rec is None or ts >= prev_rec["last_at"]:
                    unique_prs[pkey] = {
                        "project": t["project"],
                        "project_lower": t["project_lower"],
                        "pr": t["pr"],
                        "last_at": ts,
                    }
            else:
                local_delivered += 1
        return {
            "unique_prs": unique_prs,
            "pr_count": len(unique_prs),
            "pr_tasks": pr_tasks,
            "delivered_tasks": delivered,
            "local_delivered_tasks": local_delivered,
            "delivered_projects": proj_set,
        }

    cur_period = _summarize_period(scoped_tasks, win_start, now_ts)
    prev_period = (
        _summarize_period(scoped_tasks, prev_start, prev_end)
        if prev_start is not None and prev_end is not None
        else None
    )

    # Populate series buckets with exact sum invariants.
    for t in scoped_tasks:
        if t["state"] != "closed":
            continue
        ts = t["last_at"]
        if ts < win_start or ts > now_ts:
            continue
        bkey = _bucket_key(ts)
        b = buckets.get(bkey)
        if b is None:
            continue
        b["total_delivered"] += 1
        b["_proj_delivered"][t["project"]] += 1
        if t["pr"]:
            b["pr_task_count"] += 1
        else:
            b["local_delivered"] += 1
            b["_proj_local"][t["project"]] += 1

    for rec in cur_period["unique_prs"].values():
        bkey = _bucket_key(rec["last_at"])
        b = buckets.get(bkey)
        if b is None:
            continue
        b["pr_count"] += 1
        b["_proj_pr"][rec["project"]] += 1

    series: list[dict[str, Any]] = []
    for b in buckets.values():
        projs_in_bucket = set(b["_proj_delivered"]) | set(b["_proj_pr"])
        top_projects = [
            {
                "project": pname,
                "pr_count": b["_proj_pr"].get(pname, 0),
                "delivered_tasks": b["_proj_delivered"].get(pname, 0),
                "local_delivered": b["_proj_local"].get(pname, 0),
            }
            for pname in projs_in_bucket
        ]
        top_projects.sort(key=lambda x: (-x["pr_count"], -x["delivered_tasks"], x["project"].lower()))
        series.append({
            "date": b["date"],
            "end_date": b["end_date"],
            "label": b["label"],
            "pr_count": b["pr_count"],
            "pr_task_count": b["pr_task_count"],
            "local_delivered": b["local_delivered"],
            "total_delivered": b["total_delivered"],
            "top_projects": top_projects[:5],
        })

    # Current live WIP / decision / blocked / open counts in scope.
    in_progress_count = sum(1 for t in scoped_tasks if t["state"] in IN_PROGRESS_STATES and not t["paused"])
    decision_count = sum(1 for t in scoped_tasks if t["state"] == "decision" and not t["paused"])
    blocked_count = sum(1 for t in scoped_tasks if t["state"] == "blocked" and not t["paused"])
    open_tasks_count = sum(1 for t in scoped_tasks if t["state"] != "closed")
    open_projects_set = {t["project_lower"] for t in scoped_tasks if t["state"] != "closed"}
    active_projects_count = len(cur_period["delivered_projects"] | open_projects_set)

    daily_delivered_avg = round(cur_period["delivered_tasks"] / effective_days, 2)
    daily_pr_avg = round(cur_period["pr_count"] / effective_days, 2)
    prev_daily_delivered_avg = (
        round(prev_period["delivered_tasks"] / effective_days, 2) if prev_period is not None else None
    )
    prev_daily_pr_avg = (
        round(prev_period["pr_count"] / effective_days, 2) if prev_period is not None else None
    )

    summary = {
        "pr_count": cur_period["pr_count"],
        "pr_task_count": cur_period["pr_tasks"],
        "delivered_tasks": cur_period["delivered_tasks"],
        "local_delivered_tasks": cur_period["local_delivered_tasks"],
        "active_projects": active_projects_count,
        "delivered_projects": len(cur_period["delivered_projects"]),
        "daily_delivered_avg": daily_delivered_avg,
        "daily_pr_avg": daily_pr_avg,
        "in_progress_count": in_progress_count,
        "decision_count": decision_count,
        "blocked_count": blocked_count,
        "open_tasks": open_tasks_count,
        "effective_days": effective_days,
    }

    comparison = None
    if prev_period is not None:
        comparison = {
            "window_days": effective_days,
            "pr_count": _delta_obj(cur_period["pr_count"], prev_period["pr_count"]),
            "delivered_tasks": _delta_obj(cur_period["delivered_tasks"], prev_period["delivered_tasks"]),
            "local_delivered_tasks": _delta_obj(cur_period["local_delivered_tasks"], prev_period["local_delivered_tasks"]),
            "delivered_projects": _delta_obj(len(cur_period["delivered_projects"]), len(prev_period["delivered_projects"])),
            "daily_delivered_avg": _delta_obj(daily_delivered_avg, prev_daily_delivered_avg),
            "daily_pr_avg": _delta_obj(daily_pr_avg, prev_daily_pr_avg),
        }

    # Build per-project report + original requirement groups -> split PR child lists.
    tasks_by_proj: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for t in scoped_tasks:
        tasks_by_proj[t["project_lower"]].append(t)

    proj_lowers_to_emit = set(tasks_by_proj)
    if filter_lower is not None and filter_lower in info_by_lower:
        proj_lowers_to_emit.add(filter_lower)

    projects_out: list[dict[str, Any]] = []
    for plow in proj_lowers_to_emit:
        ptasks = tasks_by_proj.get(plow, [])
        pinfo = info_by_lower.get(plow, {"id": ptasks[0]["project"] if ptasks else (selected_project or plow), "label": "", "configured": False})
        canon_name = pinfo["id"]
        label = pinfo.get("label") or canon_name

        p_unique_prs: set[str] = set()
        p_delivered = 0
        p_local = 0
        p_in_prog = 0
        p_decision = 0
        p_blocked = 0
        p_open = 0
        last_deliv_win: int | None = None
        last_deliv_any: int | None = None

        # Group tasks by requirement group_id.
        group_children: dict[str, list[dict[str, Any]]] = defaultdict(list)
        group_title_map: dict[str, str] = {}
        group_source_map: dict[str, str] = {}
        group_parent_map: dict[str, str | None] = {}
        parent_container_ids: set[str] = set()
        grouped_task_ids: set[str] = set()

        for t in ptasks:
            in_win = t["state"] == "closed" and win_start <= t["last_at"] <= now_ts
            if t["state"] == "closed":
                if last_deliv_any is None or t["last_at"] > last_deliv_any:
                    last_deliv_any = t["last_at"]
                if in_win:
                    p_delivered += 1
                    if last_deliv_win is None or t["last_at"] > last_deliv_win:
                        last_deliv_win = t["last_at"]
                    if t["pr"]:
                        p_unique_prs.add(t["pr"])
                    else:
                        p_local += 1
            else:
                p_open += 1
                if not t["paused"]:
                    if t["state"] in IN_PROGRESS_STATES:
                        p_in_prog += 1
                    elif t["state"] == "decision":
                        p_decision += 1
                    elif t["state"] == "blocked":
                        p_blocked += 1

            if t["split_children_count"] > 0:
                parent_container_ids.add(t["id"])

            gid = t["group_id"]
            if gid:
                grouped_task_ids.add(t["id"])
                if gid not in group_title_map or not group_title_map[gid]:
                    group_title_map[gid] = t["group_title"] or gid
                if gid not in group_source_map:
                    group_source_map[gid] = t["group_source"] or "split"
                if t["parent"] and gid not in group_parent_map:
                    group_parent_map[gid] = t["parent"]
                canonical_ids = req_member_ids_by_gid.get(gid)
                if canonical_ids is None or t["id"] in canonical_ids:
                    group_children[gid].append(t)
                else:
                    parent_container_ids.add(t["id"])

        # Build groups list (include groups with at least one task in window OR still open).
        groups_out: list[dict[str, Any]] = []
        for gid, members in group_children.items():
            if not members:
                continue
            in_win_count = sum(1 for m in members if m["state"] == "closed" and win_start <= m["last_at"] <= now_ts)
            open_cnt = sum(1 for m in members if m["state"] != "closed")
            if in_win_count == 0 and open_cnt == 0:
                continue
            pos_map = req_member_pos_by_gid.get(gid, {})
            members_sorted = sorted(
                members,
                key=lambda m: (
                    0 if m["id"] in pos_map else 1,
                    pos_map.get(m["id"], 0),
                    split_groups.pr_order_sort_key(m["pr_order"], m["sort_key"] or m["last_at"], m["id"]),
                ),
            )
            closed_cnt = sum(1 for m in members_sorted if m["state"] == "closed")
            pr_nums = {m["pr"] for m in members_sorted if m["pr"]}
            last_upd = max((m["last_at"] for m in members_sorted), default=0)
            formal_meta = formal_groups_meta.get(gid)
            parent_row = rows_by_id.get(gid) or (rows_by_id.get(group_parent_map.get(gid) or "") if group_parent_map.get(gid) else None)
            if formal_meta:
                g_status = formal_meta.get("status") or ("done" if open_cnt == 0 else "active")
            elif parent_row:
                g_status = "done" if (parent_row["state"] == "closed" and open_cnt == 0) else "active"
            else:
                g_status = "done" if open_cnt == 0 else "active"

            groups_out.append({
                "group_id": gid,
                "title": (formal_meta["title"] if formal_meta else None) or group_title_map.get(gid) or gid,
                "source": group_source_map.get(gid) or "split",
                "status": g_status,
                "parent_id": group_parent_map.get(gid) or (gid if parent_row is not None else None),
                "progress": {
                    "total": len(members_sorted),
                    "closed": closed_cnt,
                    "open": open_cnt,
                    "pr_count": len(pr_nums),
                },
                "in_window_delivered": in_win_count,
                "last_updated_at": last_upd,
                "tasks": [
                    {
                        "id": m["id"],
                        "title": m["title"],
                        "state": m["state"],
                        "stage": m["stage"],
                        "pr_order": m["pr_order"],
                        "pr": m["pr"],
                        "merge_sha": m["merge_sha"],
                        "split_rationale": m["split_rationale"],
                        "updated_at": m["last_at"],
                        "in_window": bool(m["state"] == "closed" and win_start <= m["last_at"] <= now_ts),
                    }
                    for m in members_sorted
                ],
            })
        groups_out.sort(key=lambda g: (0 if g["progress"]["open"] > 0 else 1, -g["last_updated_at"], g["group_id"]))

        # Standalone tasks (not in a group and not a parent container whose children form a group).
        standalone_all = [
            t for t in ptasks
            if t["id"] not in grouped_task_ids
            and t["id"] not in parent_container_ids
            and (t["state"] != "closed" or (win_start <= t["last_at"] <= now_ts))
        ]
        standalone_all.sort(key=lambda t: (0 if t["state"] != "closed" else 1, -t["last_at"], t["id"]))
        standalone_out = [
            {
                "id": t["id"],
                "title": t["title"],
                "state": t["state"],
                "stage": t["stage"],
                "pr": t["pr"],
                "merge_sha": t["merge_sha"],
                "updated_at": t["last_at"],
                "in_window": bool(t["state"] == "closed" and win_start <= t["last_at"] <= now_ts),
            }
            for t in standalone_all[:STANDALONE_CAP]
        ]

        # Skip projects with zero activity in the window AND zero open tasks (unless explicitly filtered).
        if filter_lower is None and p_delivered == 0 and p_open == 0:
            continue

        projects_out.append({
            "project": canon_name,
            "label": label,
            "configured": bool(pinfo.get("configured")),
            "pr_count": len(p_unique_prs),
            "delivered_tasks": p_delivered,
            "local_delivered_tasks": p_local,
            "in_progress_count": p_in_prog,
            "decision_count": p_decision,
            "blocked_count": p_blocked,
            "open_tasks": p_open,
            "last_delivered_at": last_deliv_win if last_deliv_win is not None else last_deliv_any,
            "groups": groups_out,
            "standalone_total": len(standalone_all),
            "standalone_tasks": standalone_out,
        })

    projects_out.sort(
        key=lambda p: (
            -p["pr_count"],
            -p["delivered_tasks"],
            -p["in_progress_count"],
            -p["open_tasks"],
            p["project"].lower(),
        )
    )

    # Available project selector across all visible projects (unfiltered by `?project`).
    avail_by_low: dict[str, dict[str, Any]] = {}
    avail_prs: dict[str, set[str]] = defaultdict(set)
    for t in visible_tasks:
        plow = t["project_lower"]
        pinfo = info_by_lower.get(plow, {"id": t["project"], "label": t["project"]})
        entry = avail_by_low.setdefault(
            plow,
            {"id": pinfo["id"], "label": pinfo.get("label") or pinfo["id"], "pr_count": 0, "delivered_tasks": 0, "open_tasks": 0},
        )
        if t["state"] != "closed":
            entry["open_tasks"] += 1
        elif win_start <= t["last_at"] <= now_ts:
            entry["delivered_tasks"] += 1
            if t["pr"]:
                avail_prs[plow].add(t["pr"])
    for plow, entry in avail_by_low.items():
        entry["pr_count"] = len(avail_prs.get(plow, ()))
    available_projects = [
        e for e in avail_by_low.values() if e["delivered_tasks"] > 0 or e["open_tasks"] > 0
    ]
    available_projects.sort(key=lambda e: (-e["pr_count"], -e["delivered_tasks"], -e["open_tasks"], e["id"].lower()))

    return {
        "schema_version": SCHEMA_VERSION,
        "generated_at": now_ts,
        "data_rev": data_rev,
        "window": "all" if window == "all" else int(window),
        "window_days": effective_days,
        "window_start": win_start,
        "granularity": granularity,
        "tz_offset_sec": offset,
        "project": selected_project,
        "methodology": "去重 PR 數僅計入期內已完成且具明確 PR 編號的交付（同專案同 PR 號去重）；無 PR 編號的本機／直接合併交付另列為本機交付。",
        "summary": summary,
        "comparison": comparison,
        "series": series,
        "projects": projects_out,
        "available_projects": available_projects,
    }
