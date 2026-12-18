"""Zero-friction anti-drop task backlog CLI (`tt sync`).

Config-driven (reads project aliases, GitHub repo mappings, owner bots, and DB paths
from ``tt.config``). Compatible with the ``tasks.sqlite3`` schema and Web UI while
supporting ``--after`` dependency chaining and 0-token auto-relay.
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


def cmd_update(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    tasks_db = _resolve_tasks_db(args, cfg)
    new_state = STATE_MAP[args.state]
    now = int(time.time())

    try:
        hub_store.ensure_no_secret_leak(args.next, args.note, args.wait_for)
    except hub_store.SecretLeakError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    try:
        explicit_stage = normalize_stage(getattr(args, "stage", None))
    except ValueError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    with connect_tasks_db(tasks_db) as conn:
        row = conn.execute("SELECT * FROM task WHERE id = ?", (args.id,)).fetchone()
        if not row:
            print(json.dumps({"ok": False, "error": f"task not found: {args.id}"}, ensure_ascii=False), file=sys.stderr)
            return 2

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
        if stage_val is None and args.state in _IMPLICIT_STATE_STAGES:
            stage_val = _IMPLICIT_STATE_STAGES[args.state]
        elif stage_val is None and new_state == "closed" and "stage" in meta:
            stage_val = "done"
        elif stage_val is None and new_state == "review" and "stage" in meta:
            stage_val = "review"
        if stage_val:
            meta["stage"] = stage_val

        runner_col = "active" if new_state in ("running", "review") else "idle"
        next_act = args.next if args.next is not None else ("Done" if new_state == "closed" else row["next_action"])
        last_act = args.note or f"tt sync -> {new_state}"
        wait_for = (
            args.wait_for
            if args.wait_for is not None
            else (None if new_state in ("running", "closed", "ready") else row["wait_for"])
        )
        term_val = None if new_state == "closed" else row["term"]
        has_seg = _has_column(conn, "task", "segment")

        try:
            if has_seg and stage_val:
                conn.execute(
                    """
                    UPDATE task
                    SET state = ?,
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = ?,
                        term = ?,
                        paused = CASE WHEN ? = 'closed' THEN 0 ELSE paused END,
                        paused_at = CASE WHEN ? = 'closed' THEN NULL ELSE paused_at END,
                        wait_for = ?,
                        next_action = ?,
                        last_action = ?,
                        last_at = ?,
                        check_at = ?,
                        handoff_ref = ?,
                        segment = ?
                    WHERE id = ?
                    """,
                    (
                        new_state,
                        runner_col,
                        term_val,
                        new_state,
                        new_state,
                        wait_for,
                        next_act,
                        last_act,
                        now,
                        now + 86400,
                        hub_store.format_meta(meta) or None,
                        stage_to_segment(stage_val, new_state),
                        args.id,
                    ),
                )
            else:
                conn.execute(
                    """
                    UPDATE task
                    SET state = ?,
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = ?,
                        term = ?,
                        paused = CASE WHEN ? = 'closed' THEN 0 ELSE paused END,
                        paused_at = CASE WHEN ? = 'closed' THEN NULL ELSE paused_at END,
                        wait_for = ?,
                        next_action = ?,
                        last_action = ?,
                        last_at = ?,
                        check_at = ?,
                        handoff_ref = ?
                    WHERE id = ?
                    """,
                    (
                        new_state,
                        runner_col,
                        term_val,
                        new_state,
                        new_state,
                        wait_for,
                        next_act,
                        last_act,
                        now,
                        now + 86400,
                        hub_store.format_meta(meta) or None,
                        args.id,
                    ),
                )
            if args.after:
                insert_deps(conn, args.id, after_ids)
            ev_kind = "closed" if new_state == "closed" else "progress"
            insert_event(
                conn,
                args.id,
                ev_kind,
                f"{row['state']}->{new_state} | {last_act} | {hub_store.format_meta(meta)}",
                now,
            )
            conn.commit()
        except sqlite3.IntegrityError as exc:
            conn.rollback()
            print(json.dumps({"ok": False, "error": f"dependency/integrity error: {exc}"}, ensure_ascii=False), file=sys.stderr)
            return 2

    out: dict[str, Any] = {"ok": True, "id": args.id, "prev_state": row["state"], "state": new_state, "meta": meta}
    if meta.get("stage"):
        out["stage"] = meta["stage"]
    if not args.no_wake:
        if new_state == "closed":
            unlocked_relays, relay_err = _safe_unlock_and_relay(
                args,
                cfg,
                tasks_db=tasks_db,
                completed_task_id=args.id,
                merge_sha=meta.get("merge_sha", ""),
            )
            out["unlocked_relays"] = unlocked_relays
            if relay_err is not None:
                out["auto_relay"] = relay_err
        elif new_state == "review" and meta.get("complexity") == "C3":
            out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=args.id, reason="c3_review_ready")
        elif new_state == "ready":
            out["auto_relay"] = _safe_auto_relay(args, cfg, tasks_db=tasks_db, task_id=args.id, reason="new_ready")
    else:
        out["auto_relay"] = {"dispatched": False, "skip_reason": "no_wake"}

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
    checked = 0

    with connect_tasks_db(tasks_db) as conn:
        rows = conn.execute("SELECT id, project, title, state, handoff_ref FROM task WHERE state != 'closed'").fetchall()

        for r in rows:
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
                closed_ids.append({"id": r["id"], "project": r["project"], "pr": pr_num, "merge_sha": msha})
                if not args.dry_run:
                    meta["pr"] = str(pr_num)
                    if msha:
                        meta["merge_sha"] = msha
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
                    insert_event(conn, r["id"], "closed", f"reconcile PR #{pr_num} merged {msha}", now)
        if not args.dry_run:
            conn.commit()

    print(
        json.dumps(
            {
                "ok": True,
                "dry_run": args.dry_run,
                "checked_prs": checked,
                "auto_closed": len(closed_ids),
                "items": closed_ids,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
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

    p_upd = sub.add_parser("update", help="Update a task atomically in 1 call")
    p_upd.add_argument("id")
    p_upd.add_argument("state", choices=tuple(STATE_MAP.keys()))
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
    p_upd.add_argument("--note")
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
    if extra:
        ap.error(f"unrecognized arguments: {' '.join(extra)}")
    cfg = cfg_mod.load_config(args.config)
    return int(args.func(args, cfg))


if __name__ == "__main__":
    raise SystemExit(main())
