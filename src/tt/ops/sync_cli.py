"""Zero-friction anti-drop task backlog CLI (`tt sync`).

Config-driven (reads project aliases, GitHub repo mappings, owner bots, and DB paths
from ``tt.config``). Compatible with the ``tasks.sqlite3`` schema and Web UI while
supporting ``--after`` dependency chaining, ``split`` into child tasks, in-place edits of
queued tasks (``update`` without a state), and 0-token auto-relay.
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from .. import migrate as migrate_mod
from ..config import FactoryConfig
from ..hub import store as hub_store

STATE_MAP = {
    "todo": "ready",
    "ready": "ready",
    "draft": "draft",
    "dispatch": "ready",
    "triage": "ready",
    "assign": "ready",
    "spec": "running",
    "dev": "running",
    "test": "running",
    "running": "running",
    "in-progress": "running",
    "review": "review",
    "deploy": "running",
    "sre": "running",
    "ship": "running",
    "waiting": "waiting",
    "decision": "decision",
    "needs-you": "decision",
    "blocked": "blocked",
    "done": "closed",
    "closed": "closed",
}

STAGE_ALIASES = {
    "triage": "dispatch",
    "assign": "dispatch",
    "sre": "deploy",
    "ship": "deploy",
}

_IMPLICIT_STATE_STAGES = {
    "dispatch": "dispatch",
    "triage": "dispatch",
    "assign": "dispatch",
    "spec": "spec",
    "dev": "dev",
    "test": "test",
    "deploy": "deploy",
    "sre": "deploy",
    "ship": "deploy",
}

_STAGE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,24}$")
_STAGE_PLACEHOLDERS = frozenset({"none", "null"})
_STAGE_SEGMENT_SPEC = frozenset({"dispatch", "spec", "plan", "intake", "research", "brief"})
_STAGE_SEGMENT_SHIP = frozenset({"review", "approve", "audit", "deploy", "sre", "ship", "done"})


def normalize_stage(raw: str | None) -> str | None:
    """Validate and normalize a pipeline stage slug (7-stage canonical + aliases + custom slugs)."""
    if raw is None or not str(raw).strip():
        return None
    slug = str(raw).strip().lower()
    if slug in _STAGE_PLACEHOLDERS or not _STAGE_SLUG_RE.fullmatch(slug):
        raise ValueError(
            f"invalid stage '{raw}' (expected lowercase slug [a-z0-9][a-z0-9_-]{{0,24}}, "
            "e.g. dispatch, spec, dev, test, review, deploy, done)"
        )
    return STAGE_ALIASES.get(slug, slug)


def stage_to_segment(stage: str | None, state: str | None = None) -> str:
    """Map a pipeline stage onto task.segment CHECK ('spec' | 'dev' | 'ship')."""
    st = (stage or "").strip().lower()
    if st in _STAGE_SEGMENT_SHIP or state == "review":
        return "ship"
    if st in _STAGE_SEGMENT_SPEC:
        return "spec"
    return "dev"


def _has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    return column in cols

_SCHEMA_SQL = Path(__file__).resolve().parents[1] / "schema.sql"


def ensure_tasks_db(db_path: Path) -> None:
    """Create and migrate tasks.sqlite3 if missing or uninitialized."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=10.0)
    try:
        has_task = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task'").fetchone()
        if not has_task:
            conn.executescript(_SCHEMA_SQL.read_text(encoding="utf-8"))
            conn.commit()
    finally:
        conn.close()
    migrate_mod.ensure_migrated(db_path)


def connect_tasks_db(db_path: Path, *, init_if_missing: bool = True) -> sqlite3.Connection:
    if init_if_missing:
        ensure_tasks_db(db_path)
    conn = sqlite3.connect(str(db_path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _resolve_tasks_db(args: argparse.Namespace, cfg: FactoryConfig) -> Path:
    return hub_store.get_tasks_db_path(getattr(args, "db", None), config=cfg)


def _resolve_hub_db(args: argparse.Namespace, cfg: FactoryConfig) -> Path | None:
    explicit = getattr(args, "hub_db", None)
    if explicit and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser()
    if cfg.hub_db_configured or cfg.hub_db.exists():
        return cfg.hub_db
    return None


def _safe_auto_relay(
    args: argparse.Namespace,
    cfg: FactoryConfig,
    *,
    tasks_db: Path,
    task_id: str,
    reason: str,
) -> dict[str, Any]:
    if getattr(args, "no_wake", False):
        return {"dispatched": False, "skip_reason": "no_wake"}
    hub_db = _resolve_hub_db(args, cfg)
    if hub_db is None:
        return {"dispatched": False, "skip_reason": "hub_db_unconfigured"}
    try:
        return hub_store.relay_auto_dispatch(
            tasks_db,
            hub_db,
            task_id=task_id,
            reason=reason,
            from_agent="sys:tt-sync",
            config=cfg,
        )
    except (sqlite3.Error, OSError, ValueError, LookupError, RuntimeError, subprocess.SubprocessError) as exc:
        return {"dispatched": False, "error": str(exc)[:200]}


def _safe_unlock_and_relay(
    args: argparse.Namespace,
    cfg: FactoryConfig,
    *,
    tasks_db: Path,
    completed_task_id: str,
    merge_sha: str = "",
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    if getattr(args, "no_wake", False):
        return [], None
    hub_db = _resolve_hub_db(args, cfg)
    if hub_db is None:
        return [], {"dispatched": False, "skip_reason": "hub_db_unconfigured"}
    try:
        relays = hub_store.unlock_and_relay_dependents(
            tasks_db,
            hub_db,
            completed_task_id=completed_task_id,
            merge_sha=merge_sha,
            from_agent="sys:tt-sync",
            config=cfg,
        )
        return relays, None
    except (sqlite3.Error, OSError, ValueError, LookupError, RuntimeError, subprocess.SubprocessError) as exc:
        return [], {"dispatched": False, "error": str(exc)[:200]}


def parse_after_args(after_values: list[str] | None, existing_csv: str = "") -> list[str]:
    parents: list[str] = []
    seen: set[str] = set()
    sources: list[str] = []
    if existing_csv:
        sources.append(existing_csv)
    if after_values:
        sources.extend(after_values)
    for raw in sources:
        for part in str(raw).split(","):
            pid = part.strip()
            if pid and pid not in seen:
                seen.add(pid)
                parents.append(pid)
    return parents


def insert_deps(conn: sqlite3.Connection, child_id: str, parent_ids: list[str]) -> None:
    if not parent_ids:
        return
    has_dep = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone()
    if not has_dep:
        return
    for pid in parent_ids:
        conn.execute(
            "INSERT OR IGNORE INTO dep (child, parent, needs, scope) VALUES (?, ?, 'DONE', 'tt-sync')",
            (child_id, pid),
        )


def insert_event(
    conn: sqlite3.Connection,
    task_id: str,
    kind: str,
    evidence: str,
    now: int,
    source: str = "tt-sync",
) -> None:
    ev_key = f"{source}:{task_id}:{kind}:{now}:{uuid.uuid4().hex[:8]}"
    conn.execute(
        """
        INSERT INTO event (source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
        """,
        (source, ev_key, task_id, kind, now, now, evidence[:300]),
    )


NOTE_APPEND_SEP = " ;; "
NOTE_MAX_CHARS = 4000
SPLIT_CHILD_DEFAULT_NEXT = "Ready to start (split from parent)"
_TRANSIENT_LIVE_KEYS = ("live_stage", "live_state", "live_worker")


def append_note(existing: str | None, addition: str) -> str:
    """Append ``addition`` to an existing note without losing any of it.

    Raises ``ValueError`` instead of truncating once the combined note would exceed
    ``NOTE_MAX_CHARS``: note history is never dropped silently.
    """
    base = (existing or "").strip()
    extra = (addition or "").strip()
    if not extra:
        raise ValueError("--append-note must be non-empty")
    combined = f"{base}{NOTE_APPEND_SEP}{extra}" if base else extra
    if len(combined) > NOTE_MAX_CHARS:
        raise ValueError(
            f"note would exceed {NOTE_MAX_CHARS} chars ({len(combined)}); move long requirements into the "
            "task contract (--contract <path>) and append a short pointer instead"
        )
    return combined


def _has_table(conn: sqlite3.Connection, table: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone())


def record_done_milestones(conn: sqlite3.Connection, task_id: str, evidence: str, now: int) -> None:
    """Write the ``DONE`` milestone that ``dep`` edges created by ``tt sync`` wait on.

    The Web UI, task detail, and core ledger decide whether a dependency is met from ``milestone``
    rows, so every close path has to write one or a closed parent keeps showing as an unmet edge.
    """
    if not _has_table(conn, "milestone"):
        return
    ev = (evidence or "closed")[:300]
    conn.execute(
        "INSERT OR REPLACE INTO milestone (task_id, name, scope, evidence, at) VALUES (?, 'DONE', 'tt-sync', ?, ?)",
        (task_id, ev, int(now)),
    )
    if not _has_table(conn, "dep"):
        return
    scopes = conn.execute(
        "SELECT DISTINCT scope FROM dep WHERE parent = ? AND needs = 'DONE' AND scope != 'tt-sync'",
        (task_id,),
    ).fetchall()
    for row in scopes:
        scope = str(row[0] or "").strip()
        if scope:
            conn.execute(
                "INSERT OR IGNORE INTO milestone (task_id, name, scope, evidence, at) VALUES (?, 'DONE', ?, ?, ?)",
                (task_id, scope, ev, int(now)),
            )


def clear_done_milestones(conn: sqlite3.Connection, task_id: str) -> None:
    """Drop the ``tt-sync`` ``DONE`` milestone when a closed task is reopened."""
    if not _has_table(conn, "milestone"):
        return
    conn.execute("DELETE FROM milestone WHERE task_id = ? AND name = 'DONE' AND scope = 'tt-sync'", (task_id,))


def maybe_auto_close_parent(
    conn: sqlite3.Connection,
    child_meta: dict[str, str],
    now: int,
    merge_sha: str = "",
) -> str | None:
    """Close a split parent once every child carrying ``parent=<id>`` is closed."""
    parent_id = (child_meta.get("parent") or "").strip()
    if not parent_id or parent_id.lower() in ("none", "null", "-"):
        return None
    parent = conn.execute("SELECT id, state, handoff_ref FROM task WHERE id = ?", (parent_id,)).fetchone()
    if not parent or parent["state"] == "closed":
        return None
    candidates = conn.execute(
        "SELECT id, state, handoff_ref FROM task WHERE handoff_ref IS NOT NULL AND handoff_ref LIKE '%parent=%'"
    ).fetchall()
    children = [
        r
        for r in candidates
        if r["id"] != parent_id and hub_store.parse_meta(r["handoff_ref"]).get("parent") == parent_id
    ]
    if not children or not all(r["state"] == "closed" for r in children):
        return None

    p_meta = hub_store.parse_meta(parent["handoff_ref"])
    for key in _TRANSIENT_LIVE_KEYS:
        p_meta.pop(key, None)
    if merge_sha:
        p_meta["merge_sha"] = merge_sha
    last_act = f"auto-close parent ({len(children)}/{len(children)} children done)"
    conn.execute(
        """
        UPDATE task
        SET state = 'closed', rev = rev + 1, ui_rev = ui_rev + 1, runner = 'idle', term = NULL,
            paused = 0, paused_at = NULL, wait_for = NULL, next_action = 'All child tasks delivered',
            last_action = ?, last_at = ?, handoff_ref = ?
        WHERE id = ?
        """,
        (last_act, now, hub_store.format_meta(p_meta) or None, parent_id),
    )
    record_done_milestones(conn, parent_id, last_act, now)
    insert_event(conn, parent_id, "closed", f"{parent['state']}->closed | {last_act}", now)
    return parent_id


def cmd_add(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    proj = cfg.norm_project(args.project)
    now = int(time.time())
    task_id = args.id or f"{proj}-{time.strftime('%m%d')}-{uuid.uuid4().hex[:6]}"

    meta: dict[str, str] = {}
    if args.complexity:
        meta["complexity"] = args.complexity
    if args.pr:
        meta["pr"] = str(args.pr)
    if args.item:
        meta["item"] = str(args.item)
    if args.contract:
        meta["contract"] = args.contract
    if args.runner:
        meta["harness"] = args.runner
    after_ids = parse_after_args(args.after)
    if after_ids:
        meta["after"] = ",".join(after_ids)

    try:
        stage_val = normalize_stage(getattr(args, "stage", None))
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
    if stage_val is None and args.state in _IMPLICIT_STATE_STAGES:
        stage_val = _IMPLICIT_STATE_STAGES[args.state]
    if stage_val:
        meta["stage"] = stage_val

    state = STATE_MAP[args.state]
    runner_col = "active" if state in ("running", "review") else "idle"
    next_act = args.next or ("In progress" if state == "running" else "Ready for dispatch")
    last_act = args.note or f"tt sync add ({args.complexity})"
    title_clean = args.title.strip()

    try:
        hub_store.ensure_no_secret_leak(title_clean, next_act, last_act)
    except hub_store.SecretLeakError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    try:
        with connect_tasks_db(tasks_db) as conn:
            has_seg = _has_column(conn, "task", "segment")
            if has_seg and stage_val:
                conn.execute(
                    """
                    INSERT INTO task (
                      id, project, title, state, driver, term, run_id, rev,
                      wait_for, next_action, last_action, last_at, check_at,
                      handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev, segment
                    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0, ?)
                    """,
                    (
                        task_id,
                        proj,
                        title_clean,
                        state,
                        args.driver,
                        next_act,
                        last_act,
                        now,
                        now + 86400,
                        hub_store.format_meta(meta) or None,
                        runner_col,
                        args.priority,
                        float(now),
                        stage_to_segment(stage_val, state),
                    ),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO task (
                      id, project, title, state, driver, term, run_id, rev,
                      wait_for, next_action, last_action, last_at, check_at,
                      handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev
                    ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0)
                    """,
                    (
                        task_id,
                        proj,
                        title_clean,
                        state,
                        args.driver,
                        next_act,
                        last_act,
                        now,
                        now + 86400,
                        hub_store.format_meta(meta) or None,
                        runner_col,
                        args.priority,
                        float(now),
                    ),
                )
            insert_deps(conn, task_id, after_ids)
            if state == "closed":
                record_done_milestones(conn, task_id, last_act, now)
            insert_event(conn, task_id, "add", f"{title_clean} [{hub_store.format_meta(meta)}]", now)
            conn.commit()
    except sqlite3.IntegrityError as exc:
        print(json.dumps({"ok": False, "error": f"dependency/integrity error: {exc}"}, ensure_ascii=False), file=sys.stderr)
        return 2

    out: dict[str, Any] = {"ok": True, "id": task_id, "project": proj, "state": state, "meta": meta, "after": after_ids}
    if stage_val:
        out["stage"] = stage_val
    if state == "ready":
        if args.no_wake:
            out["auto_relay"] = {"dispatched": False, "skip_reason": "no_wake"}
        else:
            out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=task_id, reason="new_ready")
    print(json.dumps(out, ensure_ascii=False))
    return 0


def cmd_split(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    """Split a parent task into chained (default) or parallel ready child tasks, idempotently."""
    tasks_db = _resolve_tasks_db(args, cfg)
    parent_id = args.parent_id.strip()
    mode = args.mode or "chain"
    parent_state = args.parent_state
    now = int(time.time())

    clean_titles: list[str] = []
    for raw_title in args.titles:
        title = raw_title.strip()
        if not title:
            return _fail("child title must be non-empty")
        if title in clean_titles:
            return _fail(f"duplicate child title in split: {title}")
        clean_titles.append(title)
    try:
        hub_store.ensure_no_secret_leak(*clean_titles)
    except hub_store.SecretLeakError as exc:
        return _fail(str(exc))

    children_out: list[dict[str, Any]] = []
    created_ids: set[str] = set()
    reused_count = 0
    proj = ""

    conn = connect_tasks_db(tasks_db)
    try:
        conn.execute("BEGIN IMMEDIATE")
        parent = conn.execute("SELECT * FROM task WHERE id = ?", (parent_id,)).fetchone()
        if not parent:
            conn.rollback()
            return _fail(f"parent task not found: {parent_id}")

        has_seg = _has_column(conn, "task", "segment")
        proj = cfg.norm_project(parent["project"])
        parent_meta = hub_store.parse_meta(parent["handoff_ref"])
        complexity = args.complexity or parent_meta.get("complexity") or "C1"
        item_val = str(args.item) if args.item is not None else parent_meta.get("item")
        priority = args.priority if args.priority is not None else int(parent["priority"] if parent["priority"] is not None else 2)
        driver = parent["driver"] or "harness"

        # Children already created for this parent make a re-run a no-op for them.
        existing_by_title: dict[str, sqlite3.Row] = {}
        all_child_ids: set[str] = set()
        for er in conn.execute("SELECT * FROM task WHERE project = ?", (parent["project"],)).fetchall():
            if hub_store.parse_meta(er["handoff_ref"]).get("parent") == parent_id:
                all_child_ids.add(er["id"])
                existing_by_title[er["title"].strip()] = er

        prev_child_id: str | None = None
        for idx, title in enumerate(clean_titles):
            after_list = [prev_child_id] if (mode == "chain" and prev_child_id) else []
            existing = existing_by_title.get(title)
            if existing is not None:
                cid = existing["id"]
                c_meta = hub_store.parse_meta(existing["handoff_ref"])
                had_after = parse_after_args(None, existing_csv=c_meta.get("after", ""))
                merged_after = parse_after_args(after_list, existing_csv=c_meta.get("after", ""))
                if after_list and prev_child_id not in had_after:
                    c_meta["after"] = ",".join(merged_after)
                    conn.execute(
                        "UPDATE task SET handoff_ref = ?, rev = rev + 1, ui_rev = ui_rev + 1 WHERE id = ?",
                        (hub_store.format_meta(c_meta) or None, cid),
                    )
                    insert_deps(conn, cid, after_list)
                reused_count += 1
                children_out.append({"id": cid, "title": title, "state": existing["state"], "after": merged_after})
                prev_child_id = cid
                continue

            cid = f"{proj}-{time.strftime('%m%d')}-{uuid.uuid4().hex[:6]}"
            c_meta = {"parent": parent_id, "stage": "dev", "complexity": complexity}
            if item_val:
                c_meta["item"] = str(item_val)
            if parent_meta.get("contract"):
                c_meta["contract"] = parent_meta["contract"]
            if parent_meta.get("harness"):
                c_meta["harness"] = parent_meta["harness"]
            if after_list:
                c_meta["after"] = ",".join(after_list)
            ref_str = hub_store.format_meta(c_meta)
            columns = [
                "id", "project", "title", "state", "driver", "rev", "next_action", "last_action", "last_at",
                "check_at", "handoff_ref", "baseline", "runner", "priority", "sort_key", "paused", "ui_rev",
            ]  # fmt: skip
            values: list[Any] = [
                cid, parent["project"], title, "ready", driver, 1, SPLIT_CHILD_DEFAULT_NEXT,
                f"split from {parent_id}", now, now + 86400, ref_str or None, 0, "idle", priority,
                float(now) + idx * 0.001, 0, 0,
            ]  # fmt: skip
            if has_seg:
                columns.append("segment")
                values.append("dev")
            conn.execute(
                f"INSERT INTO task ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
                values,
            )
            insert_deps(conn, cid, after_list)
            insert_event(conn, cid, "add", f"split_from={parent_id} | {title} [{ref_str}]", now)
            created_ids.add(cid)
            all_child_ids.add(cid)
            children_out.append({"id": cid, "title": title, "state": "ready", "after": after_list})
            prev_child_id = cid

        total_children = len(all_child_ids)
        if parent_state == "waiting":
            parent_wait_for: str | None = f"child tasks in progress ({total_children})"
        elif parent_state == "closed":
            parent_wait_for = None
        else:
            parent_wait_for = parent["wait_for"]
        parent_next = f"Split into {total_children} child tasks"
        parent_last = f"tt sync split ({mode}) -> {total_children} children"
        if parent_state == "closed":
            for key in _TRANSIENT_LIVE_KEYS:
                parent_meta.pop(key, None)

        # Re-running an identical split leaves the parent untouched (no rev bump, no event).
        parent_needs_update = (
            bool(created_ids)
            or parent["state"] != parent_state
            or parent["wait_for"] != parent_wait_for
            or parent["next_action"] != parent_next
        )
        if parent_needs_update:
            conn.execute(
                """
                UPDATE task
                SET state = ?, rev = rev + 1, ui_rev = ui_rev + 1, runner = ?, term = ?,
                    paused = CASE WHEN ? = 'closed' THEN 0 ELSE paused END,
                    paused_at = CASE WHEN ? = 'closed' THEN NULL ELSE paused_at END,
                    wait_for = ?, next_action = ?, last_action = ?, last_at = ?, check_at = ?, handoff_ref = ?
                WHERE id = ?
                """,
                (
                    parent_state,
                    "active" if parent_state == "running" else "idle",
                    None if parent_state == "closed" else parent["term"],
                    parent_state,
                    parent_state,
                    parent_wait_for,
                    parent_next,
                    parent_last,
                    now,
                    now + 86400,
                    hub_store.format_meta(parent_meta) or None,
                    parent_id,
                ),
            )
            if parent_state == "closed":
                record_done_milestones(conn, parent_id, parent_last, now)
            child_ids_csv = ",".join(c["id"] for c in children_out)
            insert_event(
                conn,
                parent_id,
                "closed" if parent_state == "closed" else "progress",
                f"{parent['state']}->{parent_state} | split {mode} ({len(children_out)}): {child_ids_csv}",
                now,
            )
        conn.commit()
    except sqlite3.IntegrityError as exc:
        conn.rollback()
        return _fail(f"dependency/integrity error: {exc}")
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    # Only children created by this call and free of dependencies are relayed: a reused child was
    # relayed when it was first created, so re-running a split never wakes anyone twice.
    auto_relays: list[dict[str, Any]] = []
    for child in children_out:
        if child["after"] or child["id"] not in created_ids:
            continue
        if args.no_wake:
            auto_relays.append({"task_id": child["id"], "dispatched": False, "skip_reason": "no_wake"})
        else:
            auto_relays.append(_safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=child["id"], reason="new_ready"))

    print(
        json.dumps(
            {
                "ok": True,
                "parent_id": parent_id,
                "project": proj,
                "mode": mode,
                "parent_state": parent_state,
                "children": children_out,
                "created_count": len(created_ids),
                "reused_count": reused_count,
                "auto_relays": auto_relays,
            },
            ensure_ascii=False,
        )
    )
    return 0


_IN_PLACE_EDIT_FLAGS = (
    "title",
    "append_note",
    "note",
    "next",
    "wait_for",
    "stage",
    "pr",
    "sha",
    "runner",
    "complexity",
    "item",
    "contract",
    "after",
)


def _fail(message: str) -> int:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False), file=sys.stderr)
    return 2


def cmd_update(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    """Update a task in one atomic write.

    With a ``state`` argument this is a state transition (unchanged behaviour). Without one it is an
    in-place metadata edit: ``state``, ``runner``, ``wait_for``, ``term``, ``last_at`` and ``check_at``
    stay exactly as they are, the event is an ``edit`` (never ``progress``/``closed``), and no
    auto-relay or dependency unlock runs, so editing a queued task never wakes anyone or moves it
    in the ready queue.
    """
    tasks_db = _resolve_tasks_db(args, cfg)
    raw_state = getattr(args, "state", None)
    in_place = raw_state is None
    now = int(time.time())

    title_new: str | None = None
    if getattr(args, "title", None) is not None:
        title_new = str(args.title).strip()
        if not title_new:
            return _fail("--title must be non-empty")
    append_text: str | None = None
    if getattr(args, "append_note", None) is not None:
        append_text = str(args.append_note).strip()
        if not append_text:
            return _fail("--append-note must be non-empty")
    if append_text is not None and args.note is not None:
        return _fail("--note replaces the note and --append-note adds to it; pass only one of them")

    if in_place and not any(getattr(args, name, None) not in (None, "") for name in _IN_PLACE_EDIT_FLAGS):
        return _fail(
            "nothing to update: pass a state (e.g. running) or at least one edit flag "
            "(--title, --append-note, --note, --next, --wait-for, --stage, --pr, --sha, --runner, "
            "--complexity, --item, --contract, --after)"
        )

    try:
        hub_store.ensure_no_secret_leak(args.next, args.note, args.wait_for, title_new, append_text)
    except hub_store.SecretLeakError as exc:
        return _fail(str(exc))

    try:
        explicit_stage = normalize_stage(getattr(args, "stage", None))
    except ValueError as exc:
        return _fail(str(exc))

    auto_closed_parent: str | None = None
    with connect_tasks_db(tasks_db) as conn:
        row = conn.execute("SELECT * FROM task WHERE id = ?", (args.id,)).fetchone()
        if not row:
            return _fail(f"task not found: {args.id}")

        prev_state = row["state"]
        # An in-place edit keeps the stored state verbatim (it may be one STATE_MAP cannot name, e.g. claiming).
        new_state = prev_state if in_place else STATE_MAP[raw_state]

        meta = hub_store.parse_meta(row["handoff_ref"])
        if args.pr is not None:
            meta["pr"] = str(args.pr)
        if args.sha:
            if new_state == "closed":
                meta["merge_sha"] = args.sha
            else:
                meta["sha"] = args.sha
        if args.runner:
            meta["harness"] = args.runner
        if args.complexity:
            meta["complexity"] = args.complexity
        if args.item:
            meta["item"] = str(args.item)
        if args.contract:
            meta["contract"] = args.contract
        after_ids = parse_after_args(args.after, existing_csv=meta.get("after", ""))
        if args.after:
            meta["after"] = ",".join(after_ids)

        stage_val = explicit_stage
        if not in_place:
            if stage_val is None and raw_state in _IMPLICIT_STATE_STAGES:
                stage_val = _IMPLICIT_STATE_STAGES[raw_state]
            elif stage_val is None and new_state == "closed" and "stage" in meta:
                stage_val = "done"
            elif stage_val is None and new_state == "review" and "stage" in meta:
                stage_val = "review"
        if stage_val:
            meta["stage"] = stage_val
        if not in_place and new_state == "closed":
            for key in _TRANSIENT_LIVE_KEYS:
                meta.pop(key, None)

        try:
            if append_text is not None:
                last_act = append_note(row["last_action"], append_text)
            elif args.note:
                last_act = args.note
            elif in_place:
                last_act = row["last_action"]
            else:
                last_act = f"tt sync -> {new_state}"
        except ValueError as exc:
            return _fail(str(exc))

        if args.next is not None:
            next_act = args.next
        elif not in_place and new_state == "closed":
            next_act = "Done"
        else:
            next_act = row["next_action"]

        fields: dict[str, Any] = {
            "next_action": next_act,
            "last_action": last_act,
            "handoff_ref": hub_store.format_meta(meta) or None,
        }
        if title_new is not None:
            fields["title"] = title_new
        if in_place:
            if args.wait_for is not None:
                fields["wait_for"] = args.wait_for
        else:
            fields["state"] = new_state
            fields["runner"] = "active" if new_state in ("running", "review") else "idle"
            fields["term"] = None if new_state == "closed" else row["term"]
            fields["wait_for"] = (
                args.wait_for
                if args.wait_for is not None
                else (None if new_state in ("running", "closed", "ready") else row["wait_for"])
            )
            fields["last_at"] = now
            fields["check_at"] = now + 86400
            if new_state == "closed":
                fields["paused"] = 0
                fields["paused_at"] = None
        if stage_val and _has_column(conn, "task", "segment"):
            fields["segment"] = stage_to_segment(stage_val, new_state)

        assignments = ", ".join(f"{col} = ?" for col in fields)
        try:
            conn.execute(
                f"UPDATE task SET rev = rev + 1, ui_rev = ui_rev + 1, {assignments} WHERE id = ?",
                (*fields.values(), args.id),
            )
            if args.after:
                insert_deps(conn, args.id, after_ids)
            meta_str = hub_store.format_meta(meta)
            if in_place:
                changes: list[str] = []
                if title_new is not None and title_new != row["title"]:
                    changes.append(f"title: {row['title']} => {title_new}")
                if append_text is not None:
                    changes.append(f"+note: {append_text}")
                elif args.note:
                    changes.append(f"note: {args.note}")
                if args.next is not None:
                    changes.append(f"next: {args.next}")
                if args.wait_for is not None:
                    changes.append(f"wait_for: {args.wait_for}")
                detail = " | ".join(changes) or "meta"
                insert_event(conn, args.id, "edit", f"edit[{prev_state}] | {detail} | {meta_str}", now)
            else:
                if new_state == "closed":
                    record_done_milestones(conn, args.id, f"{last_act} | {meta_str}", now)
                elif prev_state == "closed":
                    clear_done_milestones(conn, args.id)
                ev_kind = "closed" if new_state == "closed" else "progress"
                insert_event(conn, args.id, ev_kind, f"{prev_state}->{new_state} | {last_act} | {meta_str}", now)
                if new_state == "closed":
                    auto_closed_parent = maybe_auto_close_parent(conn, meta, now, merge_sha=meta.get("merge_sha", ""))
            conn.commit()
        except sqlite3.IntegrityError as exc:
            conn.rollback()
            return _fail(f"dependency/integrity error: {exc}")

    out: dict[str, Any] = {"ok": True, "id": args.id, "prev_state": prev_state, "state": new_state, "meta": meta}
    if meta.get("stage"):
        out["stage"] = meta["stage"]
    if title_new is not None:
        out["title"] = title_new
    if append_text is not None:
        out["last_action"] = last_act
    if auto_closed_parent:
        out["auto_closed_parent"] = auto_closed_parent

    if in_place:
        # A metadata edit is not a state transition: never relay, never unlock.
        out["in_place"] = True
        out["auto_relay"] = {"dispatched": False, "skip_reason": "in_place_edit"}
    elif args.no_wake:
        out["auto_relay"] = {"dispatched": False, "skip_reason": "no_wake"}
    elif new_state == "closed":
        unlocked_relays, relay_err = _safe_unlock_and_relay(
            args,
            cfg,
            tasks_db=tasks_db,
            completed_task_id=args.id,
            merge_sha=meta.get("merge_sha", ""),
        )
        if auto_closed_parent:
            parent_relays, _ = _safe_unlock_and_relay(
                args,
                cfg,
                tasks_db=tasks_db,
                completed_task_id=auto_closed_parent,
                merge_sha=meta.get("merge_sha", ""),
            )
            unlocked_relays.extend(parent_relays)
        out["unlocked_relays"] = unlocked_relays
        if relay_err is not None:
            out["auto_relay"] = relay_err
    elif new_state == "review" and meta.get("complexity") == "C3":
        out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=args.id, reason="c3_review_ready")
    elif new_state == "ready":
        out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=args.id, reason="new_ready")

    print(json.dumps(out, ensure_ascii=False))
    return 0


def cmd_board(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    proj = cfg.norm_project(args.project) if args.project else None
    with connect_tasks_db(tasks_db) as conn:
        sql = (
            "SELECT id, project, title, state, priority, wait_for, next_action, last_action, last_at, handoff_ref "
            "FROM task WHERE 1=1"
        )
        params: list[Any] = []
        if not args.all:
            sql += " AND state != 'closed'"
        if proj:
            sql += " AND project = ?"
            params.append(proj)
        sql += (
            " ORDER BY project ASC, CASE state WHEN 'running' THEN 1 WHEN 'review' THEN 2 "
            "WHEN 'decision' THEN 3 WHEN 'ready' THEN 4 WHEN 'waiting' THEN 5 WHEN 'blocked' THEN 6 ELSE 9 END, "
            "priority ASC, last_at DESC"
        )
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]

    if args.json:
        print(json.dumps({"count": len(rows), "tasks": rows}, ensure_ascii=False, indent=2))
        return 0

    scope = proj or "all"
    if not rows:
        print(f"[tt sync board | {scope}] 0 open tasks.")
        return 0

    print(f"[tt sync board | {scope} | {len(rows)} tasks]")
    cur_p = None
    for r in rows:
        if r["project"] != cur_p:
            cur_p = r["project"]
            print(f"\n[{cur_p}]")
        meta = hub_store.parse_meta(r.get("handoff_ref"))
        tags = []
        if meta.get("complexity"):
            tags.append(meta["complexity"])
        if meta.get("stage"):
            tags.append(f"stage:{meta['stage']}")
        if meta.get("pr"):
            tags.append(f"PR#{meta['pr']}")
        if meta.get("item"):
            tags.append(f"item:{meta['item']}")
        if meta.get("harness"):
            tags.append(meta["harness"])
        tag_str = f" ({', '.join(tags)})" if tags else ""
        nxt = f" -> {r['next_action']}" if r.get("next_action") else ""
        print(f"  - [{r['state'].upper()}] {r['id']}{tag_str}: {r['title']}{nxt}")
    return 0


def cmd_reconcile(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    now = int(time.time())
    closed_ids: list[dict[str, Any]] = []
    auto_closed_parents: list[str] = []
    checked = 0

    with connect_tasks_db(tasks_db) as conn:
        rows = conn.execute("SELECT id, project, title, state, handoff_ref FROM task WHERE state != 'closed'").fetchall()

        for r in rows:
            if r["id"] in auto_closed_parents:
                continue
            meta = hub_store.parse_meta(r["handoff_ref"])
            pr_num = meta.get("pr")
            if not pr_num:
                m = re.search(r"#(\d+)", r["title"])
                if m:
                    pr_num = m.group(1)
            gh_repo = cfg.gh_repo_for(r["project"])
            if not pr_num or not gh_repo:
                continue
            checked += 1
            proc = subprocess.run(
                ["gh", "pr", "view", str(pr_num), "-R", gh_repo, "--json", "state,mergeCommit"],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode != 0 or not proc.stdout.strip():
                continue
            info = json.loads(proc.stdout)
            if info.get("state") == "MERGED":
                msha = (info.get("mergeCommit") or {}).get("oid", "")[:12]
                item_rec: dict[str, Any] = {"id": r["id"], "project": r["project"], "pr": pr_num, "merge_sha": msha}
                closed_ids.append(item_rec)
                if not args.dry_run:
                    meta["pr"] = str(pr_num)
                    if msha:
                        meta["merge_sha"] = msha
                    for key in _TRANSIENT_LIVE_KEYS:
                        meta.pop(key, None)
                    conn.execute(
                        """
                        UPDATE task
                        SET state = 'closed', rev = rev + 1, ui_rev = ui_rev + 1,
                            runner = 'idle', term = NULL, paused = 0, paused_at = NULL,
                            next_action = 'Auto-closed (PR merged)',
                            last_action = ?, last_at = ?, handoff_ref = ?
                        WHERE id = ?
                        """,
                        (f"tt sync reconcile: PR #{pr_num} merged ({msha})", now, hub_store.format_meta(meta), r["id"]),
                    )
                    record_done_milestones(conn, r["id"], f"reconcile PR #{pr_num} merged {msha}", now)
                    insert_event(conn, r["id"], "closed", f"reconcile PR #{pr_num} merged {msha}", now)
                    closed_parent = maybe_auto_close_parent(conn, meta, now, merge_sha=msha)
                    if closed_parent:
                        item_rec["auto_closed_parent"] = closed_parent
                        auto_closed_parents.append(closed_parent)
        if not args.dry_run:
            conn.commit()

    out: dict[str, Any] = {
        "ok": True,
        "dry_run": args.dry_run,
        "checked_prs": checked,
        "auto_closed": len(closed_ids),
        "items": closed_ids,
    }
    if auto_closed_parents:
        out["auto_closed_parents"] = auto_closed_parents
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_archive_stale(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    now = int(time.time())
    cutoff = now - int(args.older_than_hours * 3600)
    with connect_tasks_db(tasks_db) as conn:
        rows = conn.execute(
            "SELECT id, project, state, last_at FROM task WHERE state != 'closed' AND last_at < ?",
            (cutoff,),
        ).fetchall()
        ids = [r["id"] for r in rows]
        if not args.dry_run and ids:
            for tid in ids:
                conn.execute(
                    """
                    UPDATE task
                    SET state = 'closed',
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = 'idle',
                        term = NULL,
                        paused = 0,
                        paused_at = NULL,
                        wait_for = NULL,
                        next_action = 'Archived (stale backlog cleanup)',
                        last_action = 'archived-stale',
                        last_at = ?
                    WHERE id = ?
                    """,
                    (now, tid),
                )
                record_done_milestones(conn, tid, "archived-stale (stale backlog cleanup)", now)
                insert_event(conn, tid, "closed", "archived-stale (stale backlog cleanup)", now)
            conn.commit()

    print(
        json.dumps(
            {"ok": True, "dry_run": args.dry_run, "older_than_hours": args.older_than_hours, "archived_count": len(ids)},
            ensure_ascii=False,
        )
    )
    return 0


def cmd_sense(args: argparse.Namespace, extra_args: list[str]) -> int:
    from . import sense_cli

    fwd = list(extra_args)
    if args.db and "--db" not in fwd:
        fwd = ["--db", str(args.db), *fwd]
    if args.hub_db and "--hub-db" not in fwd:
        fwd = ["--hub-db", str(args.hub_db), *fwd]
    if args.config and "--config" not in fwd:
        fwd = ["--config", str(args.config), *fwd]
    return sense_cli.main(fwd)


def cmd_pipelines(extra_args: list[str]) -> int:
    from ..ui import pipelines as pipelines_mod

    fwd = list(extra_args) if extra_args else ["list"]
    return int(pipelines_mod.main(fwd))


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="tt sync", description="Zero-friction anti-drop backlog CLI")
    ap.add_argument("--db", default=None, help="Path to tasks.sqlite3 (default: TT_DB_PATH or factory.toml)")
    ap.add_argument("--hub-db", default=None, help="Path to hub SQLite DB (default: TT_HUB_DB or factory.toml)")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_add = sub.add_parser("add", help="Register a task immediately (anti-drop)")
    p_add.add_argument("project")
    p_add.add_argument("title")
    p_add.add_argument("--id")
    p_add.add_argument("--complexity", choices=("C0", "C1", "C2", "C3"), default="C1")
    p_add.add_argument("--state", choices=tuple(STATE_MAP.keys()), default="todo")
    p_add.add_argument("--stage", default=None, help="Pipeline stage slug (dispatch|spec|dev|test|review|deploy|done or custom)")
    p_add.add_argument("--pr", type=int)
    p_add.add_argument("--item", type=int)
    p_add.add_argument("--contract")
    p_add.add_argument("--runner", default="agent")
    p_add.add_argument("--driver", default="harness")
    p_add.add_argument("--priority", type=int, choices=(0, 1, 2, 3), default=2)
    p_add.add_argument("--after", action="append", help="Parent task ID(s) this task waits on (repeatable or CSV)")
    p_add.add_argument("--next")
    p_add.add_argument("--note")
    p_add.add_argument("--no-wake", action="store_true", help="Disable 0-token auto-relay wake after add")
    p_add.add_argument("--hub-db", dest="hub_db", default=argparse.SUPPRESS)
    p_add.set_defaults(func=cmd_add)

    p_spl = sub.add_parser("split", help="Split a parent task into chained or parallel ready child tasks")
    p_spl.add_argument("parent_id", help="Parent task ID")
    p_spl.add_argument("titles", nargs="+", help="Child task titles, created in order")
    spl_mode = p_spl.add_mutually_exclusive_group()
    spl_mode.add_argument("--chain", dest="mode", action="store_const", const="chain", help="Chain children one after another via --after deps (default)")
    spl_mode.add_argument("--parallel", dest="mode", action="store_const", const="parallel", help="Create independent children with no deps between them")
    p_spl.set_defaults(mode="chain")
    p_spl.add_argument("--complexity", choices=("C0", "C1", "C2", "C3"), default=None, help="Child complexity (default: inherit from parent)")
    p_spl.add_argument("--item", type=int, default=None)
    p_spl.add_argument("--priority", type=int, choices=(0, 1, 2, 3), default=None, help="Child priority (default: inherit from parent)")
    p_spl.add_argument("--parent-state", choices=("waiting", "running", "closed"), default="waiting", help="State the parent moves to after the split (default: waiting; auto-closes when all children are done)")
    p_spl.add_argument("--no-wake", action="store_true", help="Disable 0-token auto-relay wake after split")
    p_spl.add_argument("--hub-db", dest="hub_db", default=argparse.SUPPRESS)
    p_spl.set_defaults(func=cmd_split)

    p_upd = sub.add_parser(
        "update",
        help="Change a task's state, or edit a task in place when no state is given",
        description=(
            "Update a task atomically in 1 call. With STATE this is a state transition. "
            "Without STATE it is an in-place edit: the task keeps its current state, queue position "
            "and stall clocks, the event is recorded as 'edit', and no auto-relay wake or dependency "
            "unlock is triggered. To add requirements to a task that has not started yet "
            "(waiting/ready/todo), edit it in place with --append-note / --title rather than "
            "registering a duplicate with 'add'."
        ),
        epilog=(
            "examples:\n"
            "  tt sync update T1 dev --runner claude --next 'implement'      # state transition\n"
            "  tt sync update T1 --title 'New title'                          # in-place, state kept\n"
            "  tt sync update T1 --append-note 'also cover the retry path'    # in-place, note history kept\n"
            "  tt sync update T1 review --pr 12 --append-note 'PR opened'     # transition + appended note"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p_upd.add_argument("id")
    p_upd.add_argument(
        "state",
        nargs="?",
        default=None,
        choices=tuple(STATE_MAP.keys()),
        help="New state (optional). Omit to edit the task in place and keep its current state.",
    )
    p_upd.add_argument("--title", default=None, help="Replace the task title in place")
    p_upd.add_argument("--stage", default=None, help="Pipeline stage slug (dispatch|spec|dev|test|review|deploy|done or custom)")
    p_upd.add_argument("--pr", type=int)
    p_upd.add_argument("--sha")
    p_upd.add_argument("--runner")
    p_upd.add_argument("--complexity", choices=("C0", "C1", "C2", "C3"))
    p_upd.add_argument("--item", type=int)
    p_upd.add_argument("--contract")
    p_upd.add_argument("--after", action="append", help="Parent task ID(s) this task waits on (repeatable or CSV)")
    p_upd.add_argument("--wait-for")
    p_upd.add_argument("--next")
    upd_note = p_upd.add_mutually_exclusive_group()
    upd_note.add_argument("--note", help="Replace the note (last action) with this text")
    upd_note.add_argument(
        "--append-note",
        dest="append_note",
        default=None,
        help=f"Append to the existing note (joined with '{NOTE_APPEND_SEP.strip()}'), never overwriting it; "
        "cannot be combined with --note",
    )
    p_upd.add_argument("--no-wake", action="store_true", help="Disable 0-token auto-relay wake after update")
    p_upd.add_argument("--hub-db", dest="hub_db", default=argparse.SUPPRESS)
    p_upd.set_defaults(func=cmd_update)

    p_brd = sub.add_parser("board", help="Print compact remaining-tasks checklist")
    p_brd.add_argument("project", nargs="?")
    p_brd.add_argument("--json", action="store_true")
    p_brd.add_argument("--all", action="store_true")
    p_brd.set_defaults(func=cmd_board)

    p_rec = sub.add_parser("reconcile", help="Auto-close tasks whose PR is merged on GitHub")
    p_rec.add_argument("--dry-run", action="store_true")
    p_rec.set_defaults(func=cmd_reconcile)

    p_arc = sub.add_parser("archive-stale", help="Archive stale unclosed tasks")
    p_arc.add_argument("--older-than-hours", type=float, default=24.0)
    p_arc.add_argument("--dry-run", action="store_true")
    p_arc.set_defaults(func=cmd_archive_stale)

    sub.add_parser("sense", help="Forward arguments to tt sense 0-token live sensing engine", add_help=False)
    sub.add_parser("pipelines", help="List, validate, or apply dynamic pipeline blueprints", add_help=False)
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args, extra = ap.parse_known_args(argv)
    if args.cmd == "sense":
        return cmd_sense(args, extra)
    if args.cmd == "pipelines":
        return cmd_pipelines(extra)
    if args.cmd == "update" and args.state is None and len(extra) == 1 and extra[0] in STATE_MAP:
        # Python < 3.12 argparse settles an optional positional before it has read the options, so
        # `update <id> --note x running` leaves the state in the leftovers; put it back.
        args.state, extra = extra[0], []
    if extra:
        ap.error(f"unrecognized arguments: {' '.join(extra)}")
    cfg = cfg_mod.load_config(args.config)
    return int(args.func(args, cfg))


if __name__ == "__main__":
    raise SystemExit(main())
