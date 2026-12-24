"""Single-source-of-truth helpers for split-PR requirement mapping, PR parsing, and project normalization.

Pure stdlib module with zero DB writes or external dependencies, shared by:
- ``tt.ops.sync_cli`` (``tt sync split`` metadata writing)
- ``tt.ui.store`` (read-only backward-compatible enrichment on ``/api/tasks``)
- ``tt.ui.trends`` (read-only aggregation on ``/api/trends``)
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Iterable, Mapping
from typing import Any

_EMPTY_TOKENS = frozenset({"", "none", "null", "-"})
_PR_URL_RE = re.compile(r"/pull/(\d+)(?:[/?#].*)?$", re.IGNORECASE)
_PR_NUM_RE = re.compile(r"^(?:pr\s*)?#?(\d+)$", re.IGNORECASE)
_PR_ORDER_FRAC_RE = re.compile(r"^(\d+)/(\d+)$")

# Pure test/smoke residual slugs that should never pollute trend reports or active rosters
# when they have no open tasks and are not explicitly registered/configured.
RESIDUAL_TEST_PROJECTS = frozenset({
    "smoke",
    "sandbox",
    "test-smoke",
    "e2e-smoke",
    "tmp-smoke",
})


def parse_meta(handoff_ref: str | None) -> dict[str, str]:
    """Parse pipe-separated ``key=value`` pairs from ``task.handoff_ref``."""
    out: dict[str, str] = {}
    if not handoff_ref or not isinstance(handoff_ref, str):
        return out
    for part in handoff_ref.split("|"):
        seg = part.strip()
        if not seg or "=" not in seg:
            continue
        k, v = seg.split("=", 1)
        k, v = k.strip(), v.strip()
        if k and v:
            out[k] = v
    return out


def sanitize_meta_value(value: str | None, *, limit: int = 240) -> str:
    """Make free text safe for pipe-delimited ``handoff_ref`` values (no newlines, control chars, or ``|``)."""
    if value is None:
        return ""
    cleaned = str(value).replace("\r\n", " ").replace("\r", " ").replace("\n", " ").replace("|", "/")
    cleaned = "".join(ch for ch in cleaned if ord(ch) >= 32 and ord(ch) != 127)
    cleaned = " ".join(cleaned.split()).strip()
    return cleaned[:limit]


def clean_parent_id(raw: str | None) -> str:
    """Normalize a ``parent`` reference; return empty string for blank or sentinel tokens."""
    val = str(raw or "").strip()
    if val.lower() in _EMPTY_TOKENS:
        return ""
    return val


def parse_pr_number(raw: Any) -> str:
    """Extract canonical positive PR number string from ``42``, ``#42``, ``PR #42``, or a GitHub PR URL."""
    if raw is None or isinstance(raw, bool):
        return ""
    if isinstance(raw, int):
        return str(raw) if raw > 0 else ""
    text = str(raw).strip()
    if not text or text.lower() in _EMPTY_TOKENS:
        return ""
    m_url = _PR_URL_RE.search(text)
    if m_url:
        num = int(m_url.group(1))
        return str(num) if num > 0 else ""
    m_num = _PR_NUM_RE.fullmatch(text)
    if m_num:
        num = int(m_num.group(1))
        return str(num) if num > 0 else ""
    return ""


def parse_pr_order(raw: Any) -> tuple[int | None, int | None]:
    """Parse ``pr_order`` as ``(index, total)``. Supports ``'2/3'`` and positive integers."""
    if raw is None or isinstance(raw, bool):
        return None, None
    if isinstance(raw, int):
        return (raw, None) if raw > 0 else (None, None)
    text = str(raw).strip()
    if not text or text.lower() in _EMPTY_TOKENS:
        return None, None
    m = _PR_ORDER_FRAC_RE.fullmatch(text)
    if m:
        idx, total = int(m.group(1)), int(m.group(2))
        if idx > 0 and total > 0:
            return idx, total
        return None, None
    if text.isdigit():
        num = int(text)
        return (num, None) if num > 0 else (None, None)
    return None, None


def is_auto_pr_order(raw: Any) -> bool:
    """Return True if ``raw`` is empty or matches the auto-generated ``k/n`` format."""
    if raw is None:
        return True
    text = str(raw).strip()
    return not text or bool(_PR_ORDER_FRAC_RE.fullmatch(text))


def pr_order_sort_key(raw: Any, fallback_ts: float = 0.0, fallback_id: str = "") -> tuple[int, int, float, str]:
    """Deterministic sort key ordering tasks by ``pr_order`` first, then timestamp and ID."""
    idx, _total = parse_pr_order(raw)
    if idx is not None:
        return (0, idx, float(fallback_ts or 0.0), str(fallback_id or ""))
    return (1, 0, float(fallback_ts or 0.0), str(fallback_id or ""))


def _row_get(row: Any, key: str, default: Any = None) -> Any:
    if isinstance(row, Mapping):
        return row.get(key, default)
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return default


def _stable_child_sort_key(row: Any, tid: str) -> tuple[float, float, str]:
    created = _row_get(row, "created_at")
    sort_key = _row_get(row, "sort_key")
    last_at = _row_get(row, "last_at")
    primary = float(created) if created is not None else (float(sort_key) if sort_key not in (None, 0, 0.0) else float(last_at or 0.0))
    secondary = float(last_at or 0.0)
    return (primary, secondary, str(tid))


def resolve_split_groups(
    task_rows: Iterable[Any],
    *,
    formal_group_map: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, dict[str, Any]]:
    """Read-only backward-compatible split-PR -> original requirement resolver.

    Never writes to SQLite. Formal ``req_group_task`` bindings always take precedence;
    legacy or ``tt sync split`` tasks carrying ``parent=<id>`` (or ``group_id``) in
    ``handoff_ref`` get derived ``group_id``, ``group_title``, ``pr_order`` (``k/n`` only
    when absent), and ``split_rationale`` with cycle protection and safe missing-parent
    fallbacks.
    """
    formal = formal_group_map or {}
    rows_by_id: dict[str, Any] = {}
    meta_by_id: dict[str, dict[str, str]] = {}
    ordered_ids: list[str] = []

    for row in task_rows:
        tid = str(_row_get(row, "id", "") or "").strip()
        if not tid:
            continue
        rows_by_id[tid] = row
        meta_by_id[tid] = parse_meta(_row_get(row, "handoff_ref"))
        ordered_ids.append(tid)

    # First pass: resolve parent chain, group_id, group_title, split_rationale, pr, merge_sha.
    resolved: dict[str, dict[str, Any]] = {}
    siblings_by_bucket: dict[str, list[str]] = defaultdict(list)
    children_count_by_parent: dict[str, int] = defaultdict(int)

    for tid in ordered_ids:
        kv = meta_by_id[tid]
        parent_id = clean_parent_id(kv.get("parent"))
        pr_num = parse_pr_number(kv.get("pr"))
        merge_sha = (kv.get("merge_sha") or "").strip()

        if parent_id and parent_id != tid:
            children_count_by_parent[parent_id] += 1

        fg = formal.get(tid)
        if fg is not None:
            resolved[tid] = {
                "parent": parent_id,
                "group_id": fg.get("group_id"),
                "group_title": fg.get("group_title"),
                "pr_order": fg.get("pr_order"),
                "split_rationale": fg.get("split_rationale") or "",
                "group_source": "formal",
                "pr": pr_num or None,
                "merge_sha": merge_sha or None,
            }
            continue

        explicit_gid = (kv.get("group_id") or "").strip()
        explicit_gtitle = (kv.get("group_title") or "").strip()
        explicit_order = (kv.get("pr_order") or "").strip()
        explicit_rationale = (kv.get("split_rationale") or "").strip()

        if not parent_id and not explicit_gid:
            resolved[tid] = {
                "parent": "",
                "group_id": None,
                "group_title": None,
                "pr_order": explicit_order or None,
                "split_rationale": explicit_rationale,
                "group_source": None,
                "pr": pr_num or None,
                "merge_sha": merge_sha or None,
            }
            continue

        # Walk parent chain with cycle guard to locate the root original requirement
        # and any formal req_group binding on an ancestor (nearest formal ancestor wins).
        root_id = parent_id or tid
        visited = {tid}
        cur = parent_id
        ancestor_fg: Mapping[str, Any] | None = None
        while cur and cur not in visited:
            visited.add(cur)
            root_id = cur
            if ancestor_fg is None and cur in formal:
                ancestor_fg = formal[cur]
            parent_row = rows_by_id.get(cur)
            if parent_row is None:
                break
            next_parent = clean_parent_id(meta_by_id.get(cur, {}).get("parent"))
            if not next_parent or next_parent in visited:
                break
            cur = next_parent

        if ancestor_fg is None and explicit_gid and explicit_gid in formal:
            ancestor_fg = formal[explicit_gid]

        root_meta = meta_by_id.get(root_id, {})
        root_row = rows_by_id.get(root_id)
        direct_parent_row = rows_by_id.get(parent_id) if parent_id else None

        gid = (
            (ancestor_fg.get("group_id") if ancestor_fg else None)
            or explicit_gid
            or (root_meta.get("group_id") or "").strip()
            or root_id
        )
        gtitle = (
            (ancestor_fg.get("group_title") if ancestor_fg else None)
            or explicit_gtitle
            or (root_meta.get("group_title") or "").strip()
            or (str(_row_get(root_row, "title", "") or "").strip() if root_row is not None else "")
            or (str(_row_get(direct_parent_row, "title", "") or "").strip() if direct_parent_row is not None else "")
            or parent_id
            or gid
        )

        # Only actual child tasks participate in sibling pr_order numbering, bucketed by (effective_group, direct_parent).
        if parent_id and parent_id != tid:
            bucket_key = f"{gid}::{parent_id}"
            siblings_by_bucket[bucket_key].append(tid)

        resolved[tid] = {
            "parent": parent_id,
            "group_id": gid or None,
            "group_title": gtitle or None,
            "pr_order": explicit_order or None,
            "split_rationale": explicit_rationale,
            "group_source": "split",
            "pr": pr_num or None,
            "merge_sha": merge_sha or None,
        }

    # Second pass: derive stable k/n pr_order ONLY when pr_order is absent.
    for sibling_ids in siblings_by_bucket.values():
        sorted_ids = sorted(sibling_ids, key=lambda sid: _stable_child_sort_key(rows_by_id[sid], sid))
        total = len(sorted_ids)
        for pos, sid in enumerate(sorted_ids, start=1):
            if not resolved[sid]["pr_order"]:
                resolved[sid]["pr_order"] = f"{pos}/{total}"

    # Attach split_children_count for parent containers without mutating their group_id.
    for tid in ordered_ids:
        resolved[tid]["split_children_count"] = children_count_by_parent.get(tid, 0)

    return resolved


def format_order_label(
    raw_pr_order: Any,
    order_index: int | None,
    order_total: int | None,
    *,
    source: str = "split",
    direct_index: int | None = None,
    direct_total: int | None = None,
) -> str:
    """Format a unified PR order label (e.g. ``'PR 2/3'``) without conflating completion progress."""
    if source == "formal":
        if order_index is not None and order_total:
            return f"PR {order_index}/{order_total}"
        if raw_pr_order is not None and not isinstance(raw_pr_order, bool):
            text = str(raw_pr_order).strip()
            if text:
                return text if text.startswith("PR ") else f"PR {text}"
        return ""

    raw_text = "" if (raw_pr_order is None or isinstance(raw_pr_order, bool)) else str(raw_pr_order).strip()
    if raw_text and raw_text.lower() not in _EMPTY_TOKENS:
        if _PR_ORDER_FRAC_RE.fullmatch(raw_text):
            return f"PR {raw_text}"
        if raw_text.isdigit():
            num = int(raw_text)
            if num > 0:
                denom = direct_total if direct_total else order_total
                if denom and num <= denom:
                    return f"PR {num}/{denom}"
                if direct_index is not None and direct_total:
                    return f"PR {direct_index}/{direct_total}"
                if order_index is not None and order_total:
                    return f"PR {order_index}/{order_total}"
                return f"PR {num}"
        return raw_text if raw_text.startswith("PR ") else f"PR {raw_text}"
    if direct_index is not None and direct_total and order_total and direct_total != order_total:
        return f"PR {direct_index}/{direct_total}"
    if order_index is not None and order_total:
        return f"PR {order_index}/{order_total}"
    if direct_index is not None and direct_total:
        return f"PR {direct_index}/{direct_total}"
    return ""


def _member_sort_key(
    tid: str,
    row: Any,
    sinfo: Mapping[str, Any],
    formal: Mapping[str, Mapping[str, Any]],
) -> tuple[Any, ...]:
    fg = formal.get(tid)
    if fg is not None:
        raw_ord = fg.get("pr_order")
        ord_int = raw_ord if isinstance(raw_ord, int) and not isinstance(raw_ord, bool) else 0
        return (0, ord_int, 0.0, 0.0, str(tid))
    idx, _tot = parse_pr_order(sinfo.get("pr_order"))
    primary, secondary, _ = _stable_child_sort_key(row, tid)
    if idx is not None:
        return (1, idx, primary, secondary, str(tid))
    return (2, 0, primary, secondary, str(tid))


def build_requirement_detail(
    req_index: Mapping[str, Any],
    task_id: str,
) -> dict[str, Any] | None:
    """Build a full requirement detail dict on demand from a prebuilt requirement index."""
    tid = str(task_id or "").strip()
    if not tid:
        return None
    cached = (req_index.get("detail_by_id") or {}).get(tid)
    if cached is not None:
        return cached
    summary = (req_index.get("summary_by_id") or {}).get(tid)
    if summary is None:
        return None
    gid = str(summary.get("id") or "")
    fg_meta = (req_index.get("formal_meta_by_gid") or {}).get(gid)
    members_base = (req_index.get("group_members") or {}).get(gid, [])
    return {
        **summary,
        "original_quote": fg_meta["original_quote"] if fg_meta else "",
        "refined_spec": fg_meta["refined_spec"] if fg_meta else "",
        "split_criteria": fg_meta["split_criteria"] if fg_meta else "",
        "members": [{**m, "is_current": m["id"] == tid} for m in members_base],
    }


def build_requirement_index(
    task_rows: Iterable[Any],
    *,
    formal_group_map: Mapping[str, Mapping[str, Any]] | None = None,
    formal_groups: Mapping[str, Mapping[str, Any]] | None = None,
    detail_ids: Iterable[str] | None = None,
    include_details: bool = False,
) -> dict[str, Any]:
    """Single-pass read-only requirement index shared by ``store.py`` and ``groups_api.py``.

    Never mutates SQLite. Returns:
    - ``split_map``: output of :func:`resolve_split_groups`
    - ``summary_by_id``: ``{task_id: compact_requirement_summary_dict}`` (only for tasks in a requirement)
    - ``detail_by_id``: ``{task_id: full_requirement_detail_dict}`` (populated only for ``detail_ids`` or when ``include_details=True``)
    - ``group_members``: ``{group_id: [member_dict, ...]}`` (parent/intermediate containers excluded from PR count)
    """
    rows_list = list(task_rows)
    formal = formal_group_map or {}
    split_map = resolve_split_groups(rows_list, formal_group_map=formal)

    rows_by_id: dict[str, Any] = {}
    meta_by_id: dict[str, dict[str, str]] = {}
    ordered_ids: list[str] = []
    for row in rows_list:
        tid = str(_row_get(row, "id", "") or "").strip()
        if not tid:
            continue
        rows_by_id[tid] = row
        meta_by_id[tid] = parse_meta(_row_get(row, "handoff_ref"))
        ordered_ids.append(tid)

    # Collect formal group metadata indexed by group_id (from both explicit formal_groups and formal_group_map).
    formal_meta_by_gid: dict[str, dict[str, Any]] = {}
    for gid, g in (formal_groups or {}).items():
        if not gid or not isinstance(g, Mapping):
            continue
        formal_meta_by_gid[str(gid)] = {
            "id": str(g.get("id") or gid),
            "title": str(g.get("title") or g.get("group_title") or gid),
            "project": str(g.get("project") or g.get("group_project") or ""),
            "status": str(g.get("status") or g.get("group_status") or "active"),
            "priority": g.get("priority") if g.get("priority") is not None else g.get("group_priority"),
            "rev": g.get("rev") if g.get("rev") is not None else g.get("group_rev"),
            "original_quote": str(g.get("original_quote") or ""),
            "refined_spec": str(g.get("refined_spec") or ""),
            "split_criteria": str(g.get("split_criteria") or ""),
        }
    for fg in formal.values():
        if not isinstance(fg, Mapping):
            continue
        gid = str(fg.get("group_id") or fg.get("id") or "").strip()
        if not gid:
            continue
        if gid not in formal_meta_by_gid:
            formal_meta_by_gid[gid] = {
                "id": gid,
                "title": str(fg.get("group_title") or fg.get("title") or gid),
                "project": str(fg.get("group_project") or fg.get("project") or ""),
                "status": str(fg.get("group_status") or fg.get("status") or "active"),
                "priority": fg.get("group_priority") if fg.get("group_priority") is not None else fg.get("priority"),
                "rev": fg.get("group_rev") if fg.get("group_rev") is not None else fg.get("rev"),
                "original_quote": str(fg.get("original_quote") or ""),
                "refined_spec": str(fg.get("refined_spec") or ""),
                "split_criteria": str(fg.get("split_criteria") or ""),
            }

    # Group all tasks belonging to a formal or split requirement by effective group_id.
    bucket_ids: dict[str, list[str]] = defaultdict(list)
    for tid in ordered_ids:
        sinfo = split_map.get(tid) or {}
        gid = sinfo.get("group_id")
        src = sinfo.get("group_source")
        if gid and src in ("formal", "split"):
            bucket_ids[str(gid)].append(tid)

    # First compute canonical sorted leaf member IDs per group_id (excluding split parent/intermediate containers).
    group_member_ids: dict[str, list[str]] = {}
    member_pos_by_id: dict[str, int] = {}
    for gid, tids in bucket_ids.items():
        split_parents = {
            str(split_map[tid].get("parent") or "")
            for tid in tids
            if split_map[tid].get("group_source") == "split" and split_map[tid].get("parent")
        }
        leaf_tids = [tid for tid in tids if tid not in split_parents]
        # Cycle guard: if excluding parents empties the bucket (e.g., A <-> B cycle), keep all tasks in bucket.
        effective_tids = leaf_tids if leaf_tids else list(tids)
        sorted_tids = sorted(
            effective_tids,
            key=lambda mid: _member_sort_key(mid, rows_by_id[mid], split_map[mid], formal),
        )
        group_member_ids[gid] = sorted_tids
        for idx, mid in enumerate(sorted_tids, start=1):
            member_pos_by_id[mid] = idx

    # Direct sibling index bucketed by (effective_group_id, direct_parent_id) over effective members only.
    direct_siblings: dict[tuple[str, str], list[str]] = defaultdict(list)
    for gid, sorted_tids in group_member_ids.items():
        for tid in sorted_tids:
            parent_id = (split_map.get(tid) or {}).get("parent") or ""
            if parent_id and parent_id != tid:
                direct_siblings[(gid, parent_id)].append(tid)

    direct_pos_by_id: dict[str, tuple[int, int]] = {}
    for sib_ids in direct_siblings.values():
        tot = len(sib_ids)
        for idx, sid in enumerate(sib_ids, start=1):
            direct_pos_by_id[sid] = (idx, tot)

    # Build canonical member summaries per group_id once (shared; never duplicated per summary row).
    group_members_base: dict[str, list[dict[str, Any]]] = {}
    group_completed: dict[str, int] = {}
    for gid, sorted_tids in group_member_ids.items():
        total = len(sorted_tids)
        completed = 0
        members_list: list[dict[str, Any]] = []
        for idx, mid in enumerate(sorted_tids, start=1):
            mrow = rows_by_id[mid]
            msinfo = split_map[mid]
            mstate = str(_row_get(mrow, "state", "") or "").strip()
            if mstate == "closed":
                completed += 1
            d_idx, d_tot = direct_pos_by_id.get(mid, (None, None))
            m_src = msinfo.get("group_source") or "split"
            m_label = format_order_label(
                msinfo.get("pr_order"),
                idx,
                total,
                source=m_src,
                direct_index=d_idx,
                direct_total=d_tot,
            )
            members_list.append({
                "id": mid,
                "title": str(_row_get(mrow, "title", "") or mid),
                "state": mstate,
                "pr": msinfo.get("pr"),
                "order_index": idx,
                "order_total": total,
                "order_label": m_label,
                "split_rationale": msinfo.get("split_rationale") or "",
            })
        group_members_base[gid] = members_list
        group_completed[gid] = completed

    # Resolve root_task_id / root_task_title helper with cycle guard.
    def _find_root_task(tid: str, parent_id: str, gid: str) -> tuple[str | None, str]:
        if parent_id and parent_id != tid:
            visited = {tid}
            cur = parent_id
            root_id = parent_id
            while cur and cur not in visited:
                visited.add(cur)
                root_id = cur
                if cur not in rows_by_id:
                    break
                nxt = clean_parent_id(meta_by_id.get(cur, {}).get("parent"))
                if not nxt or nxt in visited:
                    break
                cur = nxt
            rrow = rows_by_id.get(root_id)
            rtitle = str(_row_get(rrow, "title", "") or "").strip() if rrow is not None else ""
            return root_id, rtitle
        if gid and gid in rows_by_id and gid != tid:
            rrow = rows_by_id[gid]
            rtitle = str(_row_get(rrow, "title", "") or "").strip()
            return gid, rtitle
        return None, ""

    wanted_details: set[str] | None = None
    if not include_details and detail_ids is not None:
        wanted_details = {str(x).strip() for x in detail_ids if str(x or "").strip()}

    summary_by_id: dict[str, dict[str, Any]] = {}
    detail_by_id: dict[str, dict[str, Any]] = {}

    for tid in ordered_ids:
        sinfo = split_map.get(tid) or {}
        gid_raw = sinfo.get("group_id")
        src = sinfo.get("group_source")
        if not gid_raw or src not in ("formal", "split"):
            continue
        gid = str(gid_raw)
        fg_meta = formal_meta_by_gid.get(gid)
        members_base = group_members_base.get(gid, [])
        order_total = len(members_base)
        completed_count = group_completed.get(gid, 0)
        order_index = member_pos_by_id.get(tid)

        d_idx, d_tot = direct_pos_by_id.get(tid, (None, None))
        raw_parent = str(sinfo.get("parent") or "").strip()
        parent_id = raw_parent if (raw_parent and raw_parent != tid) else None
        prow = rows_by_id.get(parent_id) if parent_id else None
        parent_exists = prow is not None
        parent_title = str(_row_get(prow, "title", "") or "").strip() if prow is not None else ""

        root_task_id, root_task_title = _find_root_task(tid, raw_parent, gid)
        root_exists = bool(root_task_id and root_task_id in rows_by_id)

        original_quote = fg_meta["original_quote"] if fg_meta else ""
        refined_spec = fg_meta["refined_spec"] if fg_meta else ""
        split_criteria = fg_meta["split_criteria"] if fg_meta else ""
        has_original_quote = bool(original_quote.strip())

        title = str(
            sinfo.get("group_title")
            or (fg_meta["title"] if fg_meta else "")
            or root_task_title
            or root_task_id
            or gid
        ).strip() or gid

        order_label = format_order_label(
            sinfo.get("pr_order"),
            order_index,
            order_total,
            source=src,
            direct_index=d_idx,
            direct_total=d_tot,
        )
        split_rationale = str(sinfo.get("split_rationale") or "")

        summary = {
            "id": gid,
            "title": title,
            "source": src,
            "parent_id": parent_id,
            "parent_title": parent_title,
            "parent_exists": parent_exists,
            "root_task_id": root_task_id,
            "root_task_title": root_task_title,
            "root_exists": root_exists,
            "order_index": order_index,
            "order_total": order_total,
            "order_label": order_label,
            "completed_count": completed_count,
            "split_rationale": split_rationale,
            "has_original_quote": has_original_quote,
            "direct_order_index": d_idx,
            "direct_order_total": d_tot,
        }
        summary_by_id[tid] = summary
        if include_details or (wanted_details is not None and tid in wanted_details):
            detail_by_id[tid] = {
                **summary,
                "original_quote": original_quote,
                "refined_spec": refined_spec,
                "split_criteria": split_criteria,
                "members": [
                    {**m, "is_current": m["id"] == tid}
                    for m in members_base
                ],
            }

    return {
        "split_map": split_map,
        "summary_by_id": summary_by_id,
        "detail_by_id": detail_by_id,
        "group_members": group_members_base,
        "formal_meta_by_gid": formal_meta_by_gid,
    }


def build_canonical_project_map(
    task_rows: Iterable[Any],
    *,
    project_rows: Iterable[Mapping[str, Any]] | None = None,
    configured_projects: Iterable[str] | None = None,
    live_worker_projects: Iterable[str] | None = None,
    include_archived: bool = False,
) -> dict[str, dict[str, Any]]:
    """Canonical case-insensitive project normalization & residual test-project filtering (Item 626 SSOT).

    Returns a dict with:
    - ``canonical_by_lower``: ``{lower_slug: canonical_id}``
    - ``info_by_lower``: ``{lower_slug: {id, label, configured, archived, open_count, total_count, pr_count, hidden}}``
    - ``visible_lowers``: ``set[str]`` of non-archived, non-residual projects
    """
    archived_lower: set[str] = set()
    registered_by_lower: dict[str, dict[str, Any]] = {}
    for pr in project_rows or ():
        pid = str(_row_get(pr, "id", "") or "").strip()
        if not pid:
            continue
        low = pid.lower()
        is_arch = bool(_row_get(pr, "archived", 0))
        if is_arch:
            archived_lower.add(low)
        registered_by_lower[low] = {
            "id": pid,
            "label": str(_row_get(pr, "label", "") or "").strip(),
            "archived": is_arch,
        }

    configured_lower: set[str] = set()
    configured_casing: dict[str, str] = {}
    for slug in configured_projects or ():
        clean = str(slug or "").strip()
        if clean:
            low = clean.lower()
            configured_lower.add(low)
            configured_casing.setdefault(low, clean)

    live_lower: set[str] = set()
    for slug in live_worker_projects or ():
        clean = str(slug or "").strip()
        if clean:
            live_lower.add(clean.lower())

    open_by_id: dict[str, int] = defaultdict(int)
    open_by_lower: dict[str, int] = defaultdict(int)
    total_by_lower: dict[str, int] = defaultdict(int)
    pr_by_lower: dict[str, int] = defaultdict(int)
    seen_raw_ids: dict[str, set[str]] = defaultdict(set)

    for row in task_rows:
        pid = str(_row_get(row, "project", "") or "").strip()
        if not pid:
            continue
        low = pid.lower()
        seen_raw_ids[low].add(pid)
        total_by_lower[low] += 1
        if str(_row_get(row, "state", "") or "").strip().lower() != "closed":
            open_by_id[pid] += 1
            open_by_lower[low] += 1
        kv = parse_meta(_row_get(row, "handoff_ref"))
        if parse_pr_number(kv.get("pr")):
            pr_by_lower[low] += 1

    # Merge candidates across registered projects, configured projects, and tasks.
    all_lowers = set(seen_raw_ids) | set(registered_by_lower) | configured_lower
    canonical_by_lower: dict[str, str] = {}
    info_by_lower: dict[str, dict[str, Any]] = {}
    visible_lowers: set[str] = set()

    for low in sorted(all_lowers):
        reg = registered_by_lower.get(low)
        is_arch = low in archived_lower
        is_conf = low in configured_lower or (reg is not None and not is_arch)

        candidates: list[tuple[str, str]] = []
        if reg:
            candidates.append((reg["id"], reg["label"] or reg["id"]))
        if low in configured_casing:
            cid = configured_casing[low]
            candidates.append((cid, cid))
        for raw_id in sorted(seen_raw_ids.get(low, ())):
            candidates.append((raw_id, raw_id))

        best_id = ""
        best_label = ""
        best_score = -1
        for cand_id, cand_label in candidates:
            has_custom = bool(cand_label and cand_label != cand_id)
            has_upper = cand_id != cand_id.lower()
            cand_open = open_by_id.get(cand_id, 0)
            is_exact_conf = cand_id == configured_casing.get(low) or (reg is not None and cand_id == reg["id"])
            score = (
                (100000 if is_exact_conf else 0)
                + (10000 + min(cand_open, 999) if cand_open > 0 else 0)
                + (500 if has_custom else 0)
                + (10 if has_upper else 0)
            )
            if score > best_score or (score == best_score and (not best_id or cand_id < best_id)):
                best_score = score
                best_id = cand_id
                if has_custom:
                    best_label = cand_label
                elif not best_label or best_label == best_id:
                    best_label = cand_id

        if not best_id:
            continue
        if reg and reg["label"]:
            best_label = reg["label"]
        if not best_label:
            best_label = best_id

        open_cnt = open_by_lower.get(low, 0)
        tot_cnt = total_by_lower.get(low, 0)
        pr_cnt = pr_by_lower.get(low, 0)
        has_live = low in live_lower

        is_residual_name = low in RESIDUAL_TEST_PROJECTS or low.startswith(("smoke-", "smoke_"))
        # Hide archived projects and residual test projects with no open tasks & no live workers.
        hidden = False
        if is_arch and not include_archived or not is_conf and open_cnt == 0 and not has_live and is_residual_name or configured_lower and not is_conf and open_cnt == 0 and not has_live and pr_cnt == 0 and tot_cnt <= 1:
            hidden = True

        canonical_by_lower[low] = best_id
        info_by_lower[low] = {
            "id": best_id,
            "label": best_label,
            "configured": is_conf,
            "archived": is_arch,
            "open_count": open_cnt,
            "total_count": tot_cnt,
            "pr_count": pr_cnt,
            "hidden": hidden,
        }
        if not hidden:
            visible_lowers.add(low)

    return {
        "canonical_by_lower": canonical_by_lower,
        "info_by_lower": info_by_lower,
        "visible_lowers": visible_lowers,
    }
