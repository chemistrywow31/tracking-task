"""Cross-machine SRE dispatch & progress writeback CLI (`tt sre` / `tt-sre`).

Interoperates natively with:
- ``deploy/selfhost-hub/hub-webhook-pusher`` (produces ``[tt-sre:dispatch]`` JSON mail
  for outbound coalesced webhook wake, and ``start`` / ``update`` / ``block`` / ``done``
  activity records that prevent duplicate repushes)
- ``tt hubd`` (``POST /api/mail`` with Bearer token from ``--token-file`` / ``client.env``
  for remote deployment hosts without direct access to Control Host SQLite)
- ``tasks.sqlite3`` (atomically updates ``stage=deploy`` / ``stage=done``, ``state``,
  ``wait_for``, ``merge_sha``/``deployed_sha``, and ``event`` timeline when present)
- ``F-Team`` SRE 4-state progress protocol (``start`` -> ``update`` -> ``block`` -> ``done``)

Pure Python 3.9+ standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
import time
import urllib.parse
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from ..config import FactoryConfig
from ..hub import hubd, sync_client
from ..hub import store as hub_store
from . import sync_cli

DEFAULT_SRE_RECIPIENT = "sre:worker"
DEFAULT_SRE_SENDER = "sre:worker"

_ENV_SECRET_LINE_RE = re.compile(
    r"(?:^|[\r\n])\s*(?:export\s+)?[A-Za-z0-9_]*"
    r"(?:api[_-]?key|secret|token|passw(?:or)?d|webhook[_-]?key)"
    r"\s*[:=]\s*['\"]?[^\s'\"]{8,}",
    re.IGNORECASE,
)


def _iter_raw_strings(value: Any) -> Iterator[str]:
    """Recursively yield every raw string value before JSON encoding."""
    if value is None:
        return
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for k, v in value.items():
            if isinstance(k, str):
                yield k
            yield from _iter_raw_strings(v)
    elif isinstance(value, (list, tuple, set)):
        for item in value:
            yield from _iter_raw_strings(item)


def _ensure_no_raw_secret_leak(*values: Any) -> None:
    """Scan all raw string fields before JSON escaping so newlines cannot evade word boundaries."""
    for val in values:
        for text in _iter_raw_strings(val):
            hub_store.ensure_no_secret_leak(text)
            if _ENV_SECRET_LINE_RE.search(text):
                raise hub_store.SecretLeakError(
                    "secret leak blocked: detected env-style secret assignment; do not persist secrets into shared hub"
                )

_PRIO_TO_P = {
    "p0": "P0",
    "0": "P0",
    "critical": "P0",
    "urgent": "P0",
    "p1": "P1",
    "1": "P1",
    "high": "P1",
    "p2": "P2",
    "2": "P2",
    "normal": "P2",
    "medium": "P2",
    "p3": "P3",
    "3": "P3",
    "low": "P3",
}

_PRIO_TO_MAIL = {
    "P0": "critical",
    "P1": "high",
    "P2": "normal",
    "P3": "low",
}


def _norm_priority(raw: str | None) -> tuple[str, str]:
    key = str(raw or "P2").strip().lower()
    p_level = _PRIO_TO_P.get(key, "P2")
    return p_level, _PRIO_TO_MAIL[p_level]


def _emit_error(message: str) -> int:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False), file=sys.stderr)
    return 2


def _resolve_tasks_db(args: argparse.Namespace, cfg: FactoryConfig) -> Path:
    return hub_store.get_tasks_db_path(getattr(args, "db", None), config=cfg)


def _should_use_remote(args: argparse.Namespace) -> bool:
    return bool(getattr(args, "remote", False) or getattr(args, "hub_url", None))


def _update_local_task(
    tasks_db: Path,
    *,
    task_id: str,
    new_state: str,
    stage: str,
    summary: str,
    next_action: str | None = None,
    wait_for: str | None = None,
    sha: str = "",
    project: str = "",
    create_if_missing: bool = False,
    now: int,
) -> dict[str, Any]:
    """Update (or optionally create) a task in local tasks.sqlite3 at deploy/done stage."""
    if not create_if_missing and not tasks_db.is_file():
        return {"updated": False, "reason": "tasks_db_absent"}

    if create_if_missing:
        sync_cli.ensure_tasks_db(tasks_db)

    with sync_cli.connect_tasks_db(tasks_db, init_if_missing=create_if_missing) as conn:
        row = conn.execute("SELECT * FROM task WHERE id = ?", (task_id,)).fetchone()
        has_seg = sync_cli._has_column(conn, "task", "segment")
        seg = sync_cli.stage_to_segment(stage, new_state)
        runner_col = "active" if new_state in ("running", "review") else "idle"

        if row is None:
            if not create_if_missing:
                return {"updated": False, "reason": "task_not_found"}
            proj_val = project or "ops"
            meta: dict[str, str] = {"stage": stage, "harness": "sre"}
            if sha:
                meta["merge_sha" if new_state == "closed" else "sha"] = sha
            nxt = next_action or summary or f"SRE {stage}"
            cols = (
                "id, project, title, state, driver, term, run_id, rev, "
                "wait_for, next_action, last_action, last_at, check_at, "
                "handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev"
            )
            vals: list[Any] = [
                task_id,
                proj_val,
                summary or f"SRE deploy {task_id}",
                new_state,
                "sre",
                wait_for,
                nxt,
                summary or f"tt sre -> {stage}",
                now,
                now + 86400,
                hub_store.format_meta(meta),
                runner_col,
                1,
                float(now),
            ]
            if has_seg:
                cols += ", segment"
                placeholders = "?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0, ?"
                vals.append(seg)
            else:
                placeholders = "?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0"
            conn.execute(f"INSERT INTO task ({cols}) VALUES ({placeholders})", vals)
            sync_cli.insert_event(
                conn,
                task_id,
                "add",
                f"tt-sre create [{hub_store.format_meta(meta)}] {summary}",
                now,
                source="tt-sre",
            )
            conn.commit()
            return {"updated": True, "created": True, "state": new_state, "stage": stage, "project": proj_val}

        meta = hub_store.parse_meta(row["handoff_ref"])
        meta["stage"] = stage
        meta["harness"] = "sre"
        if sha:
            if new_state == "closed":
                meta["merge_sha"] = sha
                meta["deployed_sha"] = sha
            else:
                meta["sha"] = sha

        nxt = next_action if next_action is not None else ("Done" if new_state == "closed" else row["next_action"])
        last_act = summary or f"tt sre -> {stage}"
        wf = wait_for if wait_for is not None else (None if new_state in ("running", "closed", "ready") else row["wait_for"])
        term_val = None if new_state == "closed" else row["term"]

        if has_seg:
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
                    wf,
                    nxt,
                    last_act,
                    now,
                    now + 86400,
                    hub_store.format_meta(meta),
                    seg,
                    task_id,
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
                    wf,
                    nxt,
                    last_act,
                    now,
                    now + 86400,
                    hub_store.format_meta(meta),
                    task_id,
                ),
            )
        hub_store.retire_open_cards(conn, task_id, prev_state=row["state"], new_state=new_state, now=now)
        ev_kind = "closed" if new_state == "closed" else "progress"
        sync_cli.insert_event(
            conn,
            task_id,
            ev_kind,
            f"{row['state']}->{new_state} | {last_act} | {hub_store.format_meta(meta)}",
            now,
            source="tt-sre",
        )
        conn.commit()
        return {
            "updated": True,
            "created": False,
            "prev_state": row["state"],
            "state": new_state,
            "stage": stage,
            "project": row["project"],
        }


def _lookup_local_project(tasks_db: Path, task_id: str) -> str:
    """Read-only lookup of a task's project from local tasks.sqlite3 (never creates or mutates DB)."""
    if not tasks_db.is_file():
        return ""
    conn: sqlite3.Connection | None = None
    try:
        resolved = tasks_db.expanduser().resolve()
        quoted = urllib.parse.quote(str(resolved), safe="/:")
        conn = sqlite3.connect(f"file:{quoted}?mode=ro", uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA query_only = ON")
        row = conn.execute("SELECT project FROM task WHERE id = ?", (task_id,)).fetchone()
        return str(row["project"]) if row else ""
    except sqlite3.Error:
        return ""
    finally:
        if conn is not None:
            conn.close()


def _deliver_mail(
    args: argparse.Namespace,
    cfg: FactoryConfig,
    *,
    from_agent: str,
    to_agent: str,
    subject: str,
    body_obj: dict[str, Any],
    task_id: str,
    scope: str,
    priority: str,
    contract_path: str | None = None,
    dedupe_key: str | None = None,
    enforce_redline: bool = False,
) -> dict[str, Any]:
    # Scan every raw string field BEFORE JSON escaping (prevents `\n` from defeating `\b` regex boundaries).
    _ensure_no_raw_secret_leak(
        subject,
        body_obj,
        contract_path,
        task_id,
        from_agent,
        to_agent,
        scope,
        priority,
        dedupe_key,
    )
    body_json = json.dumps(body_obj, ensure_ascii=False)
    hub_store.ensure_no_secret_leak(body_json)
    hub_store.validate_mail_recipient(to_agent, config=cfg)

    mail_item: dict[str, Any] = {
        "from_agent": from_agent,
        "to_agent": to_agent,
        "subject": subject,
        "body": body_json,
        "task_id": task_id,
        "contract_path": contract_path,
        "scope": scope,
        "priority": priority,
        "dedupe_key": dedupe_key,
    }

    use_remote = _should_use_remote(args)
    if enforce_redline or use_remote:
        redline = hubd.check_mail_redline(mail_item, config=cfg)
        if redline:
            raise hub_store.ConfidentialRedLineError(f"red-line blocked: {redline}")

    if getattr(args, "dry_run", False):
        return {
            "mode": "remote" if use_remote else "local",
            "dry_run": True,
            "mail": mail_item,
        }

    if use_remote:
        url, bearer = sync_client.resolve_endpoint(
            url=getattr(args, "hub_url", None),
            bearer=getattr(args, "token", None),
            token_file=getattr(args, "token_file", None),
            env_file=getattr(args, "env_file", None),
            config=cfg,
        )
        if not url:
            raise ValueError(
                "hub URL required for --remote via --hub-url, TT_HUB_URL, factory.toml [hub_sync], or client.env"
            )
        if not bearer:
            raise ValueError(
                "hub Bearer token required for --remote via --token-file, TT_HUB_TOKEN_FILE, TT_HUB_TOKEN, or client.env"
            )
        timeout = max(0.5, float(getattr(args, "timeout", sync_client.DEFAULT_TIMEOUT_SEC)))
        resp = sync_client._http_json(
            f"{url.rstrip('/')}/api/mail",
            bearer,
            method="POST",
            payload=mail_item,
            timeout=timeout,
        )
        return {"mode": "remote", "url": url, "remote": resp}

    res = hub_store.mail_send(
        getattr(args, "hub_db", None),
        from_agent=from_agent,
        to_agent=to_agent,
        subject=subject,
        body=body_json,
        task_id=task_id,
        contract_path=contract_path,
        scope=scope,
        priority=priority,
        dedupe_key=dedupe_key,
        wake=False,
        dry_run=False,
        config=cfg,
    )
    return {"mode": "local", **res}


def cmd_dispatch(args: argparse.Namespace, cfg: FactoryConfig) -> int:
    now = int(time.time())
    proj = cfg.norm_project(args.project)
    if not proj:
        return _emit_error("project is required")
    summary = str(args.summary or "").strip()
    if not summary:
        return _emit_error("summary is required")

    task_id = args.task_id or f"{proj}-sre-{time.strftime('%m%d')}-{uuid.uuid4().hex[:6]}"
    if args.task_id:
        local_proj_raw = _lookup_local_project(_resolve_tasks_db(args, cfg), task_id)
        local_proj = cfg.norm_project(local_proj_raw) if local_proj_raw else ""
        if local_proj and cfg.is_confidential_project(local_proj):
            return _emit_error(f"red-line blocked: task {task_id} belongs to confidential project {local_proj}")
    p_level, mail_prio = _norm_priority(args.priority)
    scope = f"project:{proj}"
    from_agent = (
        (args.from_agent or "").strip()
        or cfg.owner_bot_for(proj)
        or cfg.runner_sender
        or "cli:tt-sre"
    )
    to_agent = DEFAULT_SRE_RECIPIENT if args.to_agent is None else args.to_agent
    sha = str(args.sha or "").strip()
    deploy_card = str(args.deploy_card or "").strip()

    body_obj: dict[str, Any] = {
        "op": "dispatch",
        "task_id": task_id,
        "project": proj,
        "priority": p_level,
        "commit_sha": sha,
        "deploy_card_path": deploy_card,
        "summary": summary,
    }
    subject = f"[tt-sre:dispatch] {proj}: {summary}"

    try:
        mail_res = _deliver_mail(
            args,
            cfg,
            from_agent=from_agent,
            to_agent=to_agent,
            subject=subject,
            body_obj=body_obj,
            task_id=task_id,
            scope=scope,
            priority=mail_prio,
            contract_path=deploy_card or None,
            dedupe_key=args.dedupe_key or f"tt-sre:dispatch:{task_id}",
            enforce_redline=True,
        )
    except (hub_store.SecretLeakError, hub_store.ConfidentialRedLineError, ValueError, RuntimeError, OSError) as exc:
        return _emit_error(str(exc))

    task_res: dict[str, Any] = {"updated": False, "reason": "skipped"}
    if not args.dry_run and not args.no_local_task:
        tasks_db = _resolve_tasks_db(args, cfg)
        task_res = _update_local_task(
            tasks_db,
            task_id=task_id,
            new_state="running",
            stage="deploy",
            summary=summary,
            next_action=f"SRE deploy queued ({to_agent})",
            sha=sha,
            project=proj,
            create_if_missing=bool(args.create_task),
            now=now,
        )

    out = {
        "ok": True,
        "op": "dispatch",
        "task_id": task_id,
        "project": proj,
        "priority": p_level,
        "stage": "deploy",
        "mail": mail_res,
        "task": task_res,
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


def cmd_progress(args: argparse.Namespace, cfg: FactoryConfig, op: str) -> int:
    now = int(time.time())
    task_id = str(args.task_id or "").strip()
    if not task_id:
        return _emit_error("task_id is required")

    tasks_db = _resolve_tasks_db(args, cfg)
    # Always inspect local tasks.sqlite3 read-only when present (even with --no-local-task)
    # so locally tracked confidential tasks cannot evade red-line checks by omitting --project.
    local_proj_raw = _lookup_local_project(tasks_db, task_id)
    local_proj = cfg.norm_project(local_proj_raw) if local_proj_raw else ""
    arg_proj = cfg.norm_project(args.project) if args.project else ""
    proj = arg_proj or local_proj

    use_remote = _should_use_remote(args)
    sending_mail = not getattr(args, "no_mail", False)
    if sending_mail and use_remote:
        if local_proj and cfg.is_confidential_project(local_proj):
            return _emit_error(f"red-line blocked: task {task_id} belongs to confidential project {local_proj}")
        if not proj:
            return _emit_error(
                "remote SRE writeback requires --project (project unknown; refusing to fall back to global scope)"
            )

    scope = f"project:{proj}" if proj else "global"

    sha = str(getattr(args, "sha", "") or "").strip()
    host = str(getattr(args, "host", "") or "").strip()
    reason = str(getattr(args, "reason", "") or "").strip()
    summary = str(getattr(args, "summary", "") or "").strip()
    if op == "block" and not summary and reason:
        summary = reason
    if not summary:
        summary = f"SRE {op} for {task_id}"

    if op in ("start", "update"):
        task_state = "running"
        stage = "deploy"
        wait_for = None
    elif op == "block":
        task_state = getattr(args, "state", None) or "decision"
        stage = "deploy"
        wait_for = reason or summary
    else:
        task_state = "closed"
        stage = "done"
        wait_for = None

    body_obj: dict[str, Any] = {
        "op": op,
        "status": op,
        "task_id": task_id,
        "project": proj,
        "stage": stage,
        "summary": summary,
    }
    if host:
        body_obj["host"] = host
    if sha:
        body_obj["commit_sha"] = sha
        if op == "done":
            body_obj["deployed_sha"] = sha
    if op == "block":
        if reason:
            body_obj["reason"] = reason
        if getattr(args, "preflight", None):
            body_obj["preflight"] = args.preflight
        if getattr(args, "decision_card", None):
            body_obj["decision_card"] = args.decision_card
    if op == "done" and getattr(args, "healthcheck", None):
        body_obj["healthcheck"] = args.healthcheck

    try:
        _ensure_no_raw_secret_leak(
            task_id,
            proj,
            sha,
            host,
            summary,
            reason,
            getattr(args, "next", None),
            getattr(args, "preflight", None),
            getattr(args, "decision_card", None),
            getattr(args, "healthcheck", None),
            getattr(args, "from_agent", None),
            getattr(args, "to_agent", None),
            body_obj,
        )
    except hub_store.SecretLeakError as exc:
        return _emit_error(str(exc))

    mail_res: dict[str, Any] = {"skipped": True}
    if not getattr(args, "no_mail", False):
        from_agent = (args.from_agent or "").strip() or DEFAULT_SRE_SENDER
        if args.to_agent is not None:
            to_agent = args.to_agent
        else:
            to_agent = cfg.owner_bot_for(proj) if proj else cfg.default_owner_bot
        if args.to_agent is None and not to_agent and not use_remote:
            mail_res = {"skipped": True, "reason": "no_owner_bot_configured"}
        else:
            subject = f"[tt-sre:{op}] {proj or task_id}: {summary}"
            mail_prio = "high" if op == "block" else "normal"
            try:
                mail_res = _deliver_mail(
                    args,
                    cfg,
                    from_agent=from_agent,
                    to_agent=to_agent,
                    subject=subject,
                    body_obj=body_obj,
                    task_id=task_id,
                    scope=scope,
                    priority=mail_prio,
                    enforce_redline=False,
                )
            except (hub_store.SecretLeakError, hub_store.ConfidentialRedLineError, ValueError, RuntimeError, OSError) as exc:
                return _emit_error(str(exc))

    task_res: dict[str, Any] = {"updated": False, "reason": "skipped"}
    if not args.dry_run and not args.no_local_task:
        task_res = _update_local_task(
            tasks_db,
            task_id=task_id,
            new_state=task_state,
            stage=stage,
            summary=summary,
            next_action=getattr(args, "next", None),
            wait_for=wait_for,
            sha=sha,
            project=proj,
            create_if_missing=False,
            now=now,
        )

    out = {
        "ok": True,
        "op": op,
        "task_id": task_id,
        "project": proj,
        "state": task_state,
        "stage": stage,
        "mail": mail_res,
        "task": task_res,
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


def _add_transport_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--remote", action="store_true", help="Send writeback over HTTP to tt hubd (POST /api/mail)")
    p.add_argument("--hub-url", default=None, help="Explicit tt hubd base URL (implies --remote)")
    p.add_argument("--token", default=None, help="Bearer token (prefer --token-file or TT_HUB_TOKEN_FILE)")
    p.add_argument("--token-file", default=None, help="Path to 0600 Hub Bearer token file")
    p.add_argument("--env-file", default=None, help="Path to ~/.config/tt-hub/client.env")
    p.add_argument("--timeout", type=float, default=sync_client.DEFAULT_TIMEOUT_SEC, help="HTTP timeout in seconds")
    p.add_argument("--no-local-task", action="store_true", help="Do not update local tasks.sqlite3")
    p.add_argument("--dry-run", action="store_true", help="Validate and preview payload without writing or sending")
    p.add_argument("--json", action="store_true", help="Emit JSON output (default)")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="tt sre",
        description="Cross-machine SRE dispatch & progress writeback CLI (dispatch|start|update|block|done)",
    )
    ap.add_argument("--db", default=None, help="Path to local tasks.sqlite3")
    ap.add_argument("--hub-db", default=None, help="Path to local hub.sqlite3")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_disp = sub.add_parser("dispatch", help="Enqueue an SRE deploy event for hub-webhook-pusher")
    p_disp.add_argument("project", help="Project slug (normalized via factory.toml)")
    p_disp.add_argument("summary", help="Concise deployment or check summary (zero secrets)")
    p_disp.add_argument("--task-id", default=None, help="Existing or explicit task ID")
    p_disp.add_argument("--sha", default="", help="Verified merge commit SHA to deploy")
    p_disp.add_argument("--priority", default="P1", help="Priority (P0|P1|P2|P3 or critical|high|normal|low)")
    p_disp.add_argument("--deploy-card", default="", help="Optional contract or deploy card path")
    p_disp.add_argument("--from", dest="from_agent", default=None, help="Sender agent (default: project owner bot)")
    p_disp.add_argument("--to", dest="to_agent", default=None, help="SRE recipient (default: sre:worker)")
    p_disp.add_argument("--dedupe-key", default=None, help="Optional mailbox dedupe key")
    p_disp.add_argument("--create-task", action="store_true", help="Create task in local tasks.sqlite3 if absent")
    _add_transport_args(p_disp)

    for op_name, help_text in (
        ("start", "Report SRE wake / read-only preflight start"),
        ("update", "Report SRE progress heartbeat"),
        ("block", "Pause after read-only preflight and request Owner approval"),
        ("done", "Report verified deployment SHA and healthcheck completion"),
    ):
        sp = sub.add_parser(op_name, help=help_text)
        sp.add_argument("task_id", help="Tracked task ID")
        sp.add_argument("--project", default=None, help="Project slug")
        sp.add_argument("--sha", default="", help="Target or deployed commit SHA")
        sp.add_argument("--host", default="", help="Deployment host label (e.g. deploy-host)")
        sp.add_argument("--summary", default="", help="Concise status summary (zero secrets)")
        sp.add_argument("--next", default=None, help="Optional next_action text for local task board")
        sp.add_argument("--from", dest="from_agent", default=DEFAULT_SRE_SENDER, help="Sender agent (default: sre:worker)")
        sp.add_argument("--to", dest="to_agent", default=None, help="Recipient agent (default: project owner bot)")
        sp.add_argument("--no-mail", action="store_true", help="Skip Hub mailbox writeback (local tasks.sqlite3 only)")
        if op_name == "block":
            sp.add_argument("--reason", default="", help="Blocking reason / approval request")
            sp.add_argument("--preflight", default="", help="Read-only preflight check summary")
            sp.add_argument("--decision-card", default="", help="4-line plain-language decision card text")
            sp.add_argument("--state", choices=("decision", "waiting"), default="decision", help="Local task hold state")
        if op_name == "done":
            sp.add_argument("--healthcheck", default="", help="Live healthcheck evidence (e.g. HTTP 200, 0%% errors)")
        _add_transport_args(sp)

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    cfg = cfg_mod.load_config(args.config)
    if args.cmd == "dispatch":
        return cmd_dispatch(args, cfg)
    return cmd_progress(args, cfg, args.cmd)


if __name__ == "__main__":
    raise SystemExit(main())
