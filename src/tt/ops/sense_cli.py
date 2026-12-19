"""0-Token Live Sensing, True-vs-False Stall Classification & Anti-Stall Engine (`tt sense`).

Config-driven (loads project mappings, GitHub repos, owner bots, timing thresholds, and
confidential rules from ``tt.config``). Runs cleanly in single-instance ``flock`` mode:
1. Parses live workers from runner CLI (or ``--ps-file`` fixture)
2. Evaluates unmet dependencies from both ``dep`` table and ``handoff_ref`` ``after=``
3. Throttled GitHub PR status check with MERGED auto-close & dependent auto-unlock
4. Deterministically matches active working workers to open tasks
5. Classifies ``live_state`` (live|stalled|starved|queued|waiting|idle) & ``stall_reason``
   respecting ``live_seen`` grace period
6. Updates ``tasks.sqlite3`` (never mutates ``last_at``; bumps ``ui_rev`` only on meaningful change)
7. Writes telemetry into Hub DB ``sense_state``
8. Auto-nudges owner bot on actionable stalls with cooldown, single-concurrency & burst cap;
   escalates to coordinator on 2nd+ nudge
9. Flushes offline-queued mailbox messages
10. Optionally runs quiet bidirectional hub sync (0ms no-op when unconfigured)
"""

from __future__ import annotations

import argparse
import errno
import fcntl
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from ..config import FactoryConfig
from ..hub import store as hub_store
from ..hub import sync_client
from . import sync_cli

ACTIONABLE_STALL_REASONS = frozenset(
    {
        "no_active_worker",
        "ci_failed",
        "merge_conflict",
        "starved_project_idle",
    }
)

HEADER_RE = re.compile(
    r"^([^·\n]+?)\s+·\s+([^·\n]+?)\s+·\s+host=([^\s·]+)\s+·\s+active\s+([^·\n]+?)(?:\s+·\s+(.*))?$"
)
AGENT_RE = re.compile(
    r"^agent\s+(\S+)\s+(working|idle|open)\b(?:,\s*(.*?))?(?:\s+\(--terminal\s+([^)]+)\))?$"
)
PR_REF_RE = re.compile(r"\bPR\s*#(\d+)\b", re.IGNORECASE)
WT_PR_RE = re.compile(r"(?:^|[-_])pr(\d+)\b", re.IGNORECASE)
REVIEW_WT_RE = re.compile(r"(?:^|[-_])rev(?:[-_]|$)", re.IGNORECASE)


RUNTIME_HOST_PREFIX = "runtime:"


def is_remote_host(host: str | None, remote_host: str | None = "") -> bool:
    """Whether a runner ``host=`` label names the remote hub rather than this machine.

    A remote worktree is reported either under the configured remote host name
    (``[defaults] remote_host`` / ``--remote-host``) or under an opaque ``runtime:<id>`` label,
    depending on how the runner is paired. Both mean the same machine class, so every remote
    check goes through here instead of comparing against one literal name.
    """
    label = (host or "").strip()
    if not label:
        return False
    if label.startswith(RUNTIME_HOST_PREFIX):
        return True
    target = (remote_host or "").strip()
    return bool(target) and label == target


def parse_worktree_ps(
    text: str,
    *,
    config: FactoryConfig,
    remote_host: str = "",
) -> tuple[list[dict[str, Any]], bool]:
    """Parse ``worktree ps`` output into ``(worker_records, remote_hub_online)``."""
    target_remote = (remote_host or config.remote_host or "").strip()
    remote_online = False
    blocks: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    stop_blocks = False

    for raw_line in text.splitlines():
        line = raw_line.rstrip("\r")
        stripped = line.strip()

        if stripped.startswith("scope:"):
            stop_blocks = True
            not_cov_idx = stripped.find("not covered:")
            covered = stripped[:not_cov_idx] if not_cov_idx >= 0 else stripped
            not_covered = stripped[not_cov_idx:] if not_cov_idx >= 0 else ""
            if target_remote and target_remote in not_covered:
                remote_online = False
            elif (target_remote and target_remote in covered) or RUNTIME_HOST_PREFIX in covered:
                remote_online = True
            continue

        if stripped.startswith("Other bots,"):
            stop_blocks = True
            continue

        if stop_blocks or not stripped:
            continue

        hm = HEADER_RE.match(line)
        if hm:
            worktree = hm.group(1).strip()
            repo = hm.group(2).strip()
            host = hm.group(3).strip()
            age_text = hm.group(4).strip()
            extra = (hm.group(5) or "").strip()
            if is_remote_host(host, target_remote):
                remote_online = True
            cur = {
                "worktree": worktree,
                "repo": repo,
                "host": host,
                "age_text": age_text,
                "extra": extra,
                "worktree_path": None,
                "branch_pr": None,
                "agents": [],
            }
            blocks.append(cur)
            continue

        if cur is None:
            continue

        if stripped.startswith("--worktree "):
            m_wt = re.search(r"::([^\s'\"]+)", stripped)
            if m_wt:
                cur["worktree_path"] = m_wt.group(1).strip("'\"")
            continue

        if stripped.startswith("branch "):
            m_pr = PR_REF_RE.search(stripped)
            if m_pr:
                cur["branch_pr"] = int(m_pr.group(1))
            continue

        am = AGENT_RE.match(stripped)
        if am:
            agent_name = am.group(1).strip()
            raw_status = am.group(2).strip().lower()
            age_part = (am.group(3) or "").strip()
            age_part = re.sub(r"^no handle yet,\s*", "", age_part)
            term_id = (am.group(4) or "").strip() or None
            cur["agents"].append(
                {
                    "agent": agent_name,
                    "status": "working" if raw_status == "working" else "idle",
                    "age_text": age_part or cur["age_text"],
                    "terminal_id": term_id,
                    "last_asked": "",
                    "last_said": "",
                }
            )
            continue

        if stripped.startswith("last asked:") and cur["agents"]:
            cur["agents"][-1]["last_asked"] = stripped[len("last asked:") :].strip()
            continue

        if stripped.startswith("last said:") and cur["agents"]:
            cur["agents"][-1]["last_said"] = stripped[len("last said:") :].strip()
            continue

    workers: list[dict[str, Any]] = []
    for blk in blocks:
        repo = blk["repo"]
        extra = blk["extra"]
        if repo == "Bots (folder)" or extra.startswith("home of bot "):
            continue

        project = config.norm_project(repo)
        m_bot = re.search(r"under bot\s+(\S+)", extra)
        owner_bot = f"bot:{m_bot.group(1)}" if m_bot else config.owner_bot_for(project)

        agents = blk["agents"]
        working_agents = [a for a in agents if a["status"] == "working"]
        selected: list[dict[str, Any]]
        if working_agents:
            selected = working_agents
        elif agents:
            with_prompt = [a for a in agents if a["last_asked"]]
            selected = [with_prompt[-1] if with_prompt else agents[0]]
        else:
            selected = [
                {
                    "agent": "",
                    "status": "idle",
                    "age_text": blk["age_text"],
                    "terminal_id": None,
                    "last_asked": "",
                    "last_said": "",
                }
            ]

        for ag in selected:
            pr_num = blk["branch_pr"]
            if pr_num is None:
                m_pr = PR_REF_RE.search(ag["last_asked"])
                if m_pr:
                    pr_num = int(m_pr.group(1))
            if pr_num is None:
                m_wt_pr = WT_PR_RE.search(blk["worktree"])
                if m_wt_pr:
                    pr_num = int(m_wt_pr.group(1))
            workers.append(
                {
                    "worktree": blk["worktree"],
                    "worktree_path": blk["worktree_path"],
                    "repo": repo,
                    "project": project,
                    "host": blk["host"],
                    "remote": is_remote_host(blk["host"], target_remote),
                    "owner_bot": owner_bot,
                    "agent": ag["agent"],
                    "status": ag["status"],
                    "age_text": ag["age_text"],
                    "terminal_id": ag["terminal_id"],
                    "pr_num": pr_num,
                    "last_asked": ag["last_asked"],
                }
            )

    return workers, remote_online


def fetch_runner_ps(ps_file: str | None, *, config: FactoryConfig) -> tuple[str, bool]:
    if ps_file:
        return Path(ps_file).read_text(encoding="utf-8"), True
    runner_bin = hub_store.resolve_runner_cli(config)
    if not runner_bin:
        return "", False
    try:
        proc = subprocess.run(
            [runner_bin, "worktree", "ps", "--since", "2h"],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or f"rc={proc.returncode}").strip()[:200]
            print(f"tt sense warning: runner worktree ps failed: {err}", file=sys.stderr)
            return "", False
        return proc.stdout, True
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"tt sense warning: runner worktree ps error: {exc}", file=sys.stderr)
        return "", False


def derive_pr_ci(info: dict[str, Any]) -> str:
    if info.get("state") == "MERGED":
        return "merged"
    if info.get("mergeable") == "CONFLICTING":
        return "conflict"
    rollup = info.get("statusCheckRollup") or []
    if not isinstance(rollup, list) or not rollup:
        return "unknown"
    has_pending = False
    for chk in rollup:
        if not isinstance(chk, dict):
            continue
        conclusion = str(chk.get("conclusion") or "").upper()
        status = str(chk.get("status") or "").upper()
        state = str(chk.get("state") or "").upper()
        if conclusion in ("FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STALE"):
            return "fail"
        if state in ("FAILURE", "ERROR"):
            return "fail"
        if (status and status != "COMPLETED") or state in ("PENDING", "EXPECTED"):
            has_pending = True
    if has_pending:
        return "pending"
    return "pass"


def fetch_gh_pr(gh_repo: str, pr_num: str, gh_fixture: dict[str, Any] | None) -> dict[str, Any] | None:
    if gh_fixture is not None:
        return gh_fixture.get(f"{gh_repo}#{pr_num}") or gh_fixture.get(str(pr_num))
    try:
        proc = subprocess.run(
            [
                "gh",
                "pr",
                "view",
                str(pr_num),
                "-R",
                gh_repo,
                "--json",
                "state,mergeCommit,mergeable,isDraft,statusCheckRollup",
            ],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        data = json.loads(proc.stdout)
        return data if isinstance(data, dict) else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def _extract_task_pr(task_row: dict[str, Any], meta: dict[str, str]) -> str | None:
    if meta.get("pr"):
        return str(meta["pr"]).strip()
    m = re.search(r"#(\d+)", task_row.get("title") or "")
    return m.group(1) if m else None


def _insert_tt_event(conn: sqlite3.Connection, task_id: str, kind: str, evidence: str, now: int) -> None:
    has_ev = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event'").fetchone()
    if not has_ev:
        return
    ev_key = f"tt-sense:{task_id}:{kind}:{now}:{uuid.uuid4().hex[:8]}"
    conn.execute(
        """
        INSERT INTO event (source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
        VALUES ('tt-sense', ?, ?, NULL, ?, ?, ?, ?)
        """,
        (ev_key, task_id, kind, now, now, evidence[:300]),
    )


def _match_workers_to_tasks(
    tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    unmet_map: dict[str, list[str]],
    working_workers: list[dict[str, Any]],
    *,
    config: FactoryConfig,
) -> dict[str, dict[str, Any]]:
    matched: dict[str, dict[str, Any]] = {}
    used_workers: set[int] = set()

    def is_eligible(t: dict[str, Any]) -> bool:
        if t["state"] in ("waiting", "decision") or int(t.get("paused") or 0) == 1:
            return False
        return not unmet_map.get(t["id"])

    def state_rank(t: dict[str, Any]) -> tuple[int, int]:
        st = t["state"]
        r = 0 if st in ("running", "review") else 1
        return (r, -int(t.get("last_at") or 0))

    eligible_tasks = sorted([t for t in tasks if is_eligible(t)], key=state_rank)

    # Priority 1: worker PR# matches task PR#
    for wi, w in enumerate(working_workers):
        if wi in used_workers or w.get("pr_num") is None:
            continue
        w_pr = str(w["pr_num"])
        for t in eligible_tasks:
            tid = t["id"]
            if tid in matched:
                continue
            t_pr = _extract_task_pr(t, task_meta[tid])
            if t_pr == w_pr and (not w.get("project") or config.norm_project(t["project"]) == w["project"]):
                matched[tid] = w
                used_workers.add(wi)
                break

    # Priority 2a: exact task id in worker worktree or last_asked
    for wi, w in enumerate(working_workers):
        if wi in used_workers:
            continue
        wt_low = (w.get("worktree") or "").lower()
        asked_low = (w.get("last_asked") or "").lower()
        for t in eligible_tasks:
            tid = t["id"]
            if tid in matched:
                continue
            tid_low = tid.lower()
            if tid_low in wt_low or tid_low in asked_low:
                matched[tid] = w
                used_workers.add(wi)
                break

    # Priority 2b: item:<N> in worker last_asked (same project, running/review only)
    for wi, w in enumerate(working_workers):
        if wi in used_workers:
            continue
        asked = w.get("last_asked") or ""
        w_proj = w.get("project")
        for t in eligible_tasks:
            tid = t["id"]
            if tid in matched or t["state"] not in ("running", "review"):
                continue
            item_num = task_meta[tid].get("item")
            if not item_num:
                continue
            if w_proj and config.norm_project(t["project"]) != w_proj:
                continue
            if re.search(rf"\bitem\s*[:#]\s*{re.escape(item_num)}\b", asked, re.IGNORECASE):
                matched[tid] = w
                used_workers.add(wi)
                break

    # Priority 3: worker project matches task project & task in ('running', 'review')
    for wi, w in enumerate(working_workers):
        if wi in used_workers or not w.get("project"):
            continue
        w_proj = w["project"]
        is_rev = bool(REVIEW_WT_RE.search(w.get("worktree") or ""))
        candidates = [
            t
            for t in eligible_tasks
            if t["id"] not in matched
            and config.norm_project(t["project"]) == w_proj
            and t["state"] in ("running", "review")
        ]
        if not candidates:
            continue

        preferred = "review" if is_rev else "running"
        candidates.sort(key=lambda t, pref=preferred: (0 if t["state"] == pref else 1, -int(t.get("last_at") or 0)))
        best = candidates[0]
        matched[best["id"]] = w
        used_workers.add(wi)

    return matched


def _upsert_harness_session(
    conn: sqlite3.Connection,
    *,
    session_key: str,
    task_id: str,
    worker: dict[str, Any],
    now: int,
) -> None:
    harness = (worker.get("agent") or "runner")[:64]
    wt_path = (worker.get("worktree_path") or "").strip()[:1024] or None
    ext_id = (worker.get("terminal_id") or "").strip()[:256] or None
    conn.execute(
        """
        INSERT INTO harness_session (
          session_key, task_id, harness, external_session_id, worktree_path,
          state, started_at, last_seen_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL)
        ON CONFLICT(session_key) DO UPDATE SET
          task_id = excluded.task_id,
          harness = excluded.harness,
          external_session_id = COALESCE(excluded.external_session_id, harness_session.external_session_id),
          worktree_path = COALESCE(excluded.worktree_path, harness_session.worktree_path),
          state = 'active',
          last_seen_at = excluded.last_seen_at,
          ended_at = NULL
        """,
        (session_key[:128], task_id, harness, ext_id, wt_path, now, now),
    )


def _escalate_to_coordinator(
    *,
    hub_db: Path,
    alerts_dir: Path,
    task_id: str,
    project: str,
    stall_reason: str,
    title: str,
    nudge_count: int,
    now: int,
    config: FactoryConfig,
) -> dict[str, Any]:
    """Send durable escalation mail to coordinator and persist a deduped alert JSON."""
    subject = f"[tt-sense escalation] [{project}] repeated stall ({stall_reason}): {task_id}"
    body = (
        f"Task {task_id} ({title}) hit {stall_reason} on nudge #{nudge_count} after notifying "
        f"{config.owner_bot_for(project)}. Escalating to {config.escalation_bot}."
    )
    mail_res = hub_store.mail_send(
        hub_db,
        from_agent="sys:tt-sense",
        to_agent=config.escalation_bot,
        subject=subject,
        body=body,
        task_id=task_id,
        scope=f"project:{project}",
        priority="high",
        dedupe_key=f"escalate:{task_id}:{stall_reason}",
        wake=True,
        now=now,
        config=config,
    )
    try:
        alerts_dir.mkdir(parents=True, exist_ok=True)
        safe_id = re.sub(r"[^A-Za-z0-9._-]+", "_", task_id)[:80]
        alert_file = alerts_dir / f"stall_{safe_id}.json"
        alert_file.write_text(
            json.dumps(
                {
                    "task_id": task_id,
                    "project": project,
                    "stall_reason": stall_reason,
                    "nudge_count": nudge_count,
                    "escalated_to": config.escalation_bot,
                    "mail_id": mail_res["mail"]["id"],
                    "ts": now,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
    except OSError:
        pass
    return {"ok": True, "mail_id": mail_res["mail"]["id"], "escalated_to": config.escalation_bot}


def _maybe_run_hub_sync(
    hub_db: Path,
    *,
    dry_run: bool,
    no_sync: bool,
    now: int,
    config: FactoryConfig,
) -> dict[str, Any]:
    """Optional quiet auto-sync to self-hosted tt hubd (0ms no-op when unconfigured)."""
    if dry_run or no_sync:
        return {"ran": False, "reason": "disabled"}

    url, bearer = sync_client.resolve_endpoint(config=config)
    if not url or not bearer:
        return {"ran": False, "reason": "unconfigured"}

    try:
        push_info = sync_client.do_push(hub_db, url, bearer, dry_run=False, timeout=5.0, config=config)
        pull_info = sync_client.do_pull(hub_db, url, bearer, dry_run=False, timeout=5.0, config=config)
        return {
            "ran": True,
            "ok": True,
            "ts": now,
            "pushed_decisions": int(push_info.get("pushed_decisions") or 0),
            "pushed_mailbox": int(push_info.get("pushed_mailbox") or 0),
            "pulled_decisions": int(pull_info.get("pulled_decisions") or 0),
            "pulled_mailbox": int(pull_info.get("pulled_mailbox") or 0),
        }
    except (OSError, ValueError, RuntimeError) as exc:
        return {"ran": True, "ok": False, "ts": now, "error": str(exc)[:200]}


def _resolve_lock_path(args: argparse.Namespace, tasks_db: Path) -> Path | None:
    raw = getattr(args, "lock_file", None)
    if raw is not None:
        cleaned = str(raw).strip()
        if not cleaned or cleaned.lower() in ("none", "off", "false", "0"):
            return None
        return Path(cleaned).expanduser()
    if getattr(args, "dry_run", False):
        return None
    return tasks_db.parent / "tt-sense.lock"


def _try_acquire_lock(lock_path: Path) -> int | None:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        os.close(fd)
        if exc.errno in (errno.EACCES, errno.EAGAIN):
            return None
        raise
    try:
        os.ftruncate(fd, 0)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
    except OSError:
        pass
    return fd


def _release_lock(fd: int | None) -> None:
    if fd is None:
        return
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        os.close(fd)
    except OSError:
        pass


def run_sense(args: argparse.Namespace, *, config: FactoryConfig | None = None) -> dict[str, Any]:
    cfg = config if config is not None else cfg_mod.load_config(getattr(args, "config", None))
    now = int(args.now) if args.now is not None else int(time.time())
    tasks_db = hub_store.get_tasks_db_path(args.db, config=cfg)
    hub_db = hub_store.get_hub_db_path(args.hub_db, config=cfg)
    project_filter = cfg.norm_project(args.project) if args.project else None
    burst_limit = max(1, int(args.burst_limit if args.burst_limit is not None else cfg.sense.burst_limit))

    lock_path = _resolve_lock_path(args, tasks_db)
    lock_fd: int | None = None
    if lock_path is not None:
        lock_fd = _try_acquire_lock(lock_path)
        if lock_fd is None:
            return {
                "ok": True,
                "skipped": True,
                "skip_reason": "already_running",
                "lock_file": str(lock_path),
                "dry_run": bool(args.dry_run),
                "last_run_at": now,
                "counts": {
                    "live": 0,
                    "stalled": 0,
                    "starved": 0,
                    "queued": 0,
                    "waiting": 0,
                    "idle": 0,
                    "total_open": 0,
                },
                "auto_closed": [],
                "unlocked_relays": [],
                "nudges": [],
                "tasks": [],
            }

    try:
        return _run_sense_locked(
            args,
            cfg=cfg,
            now=now,
            tasks_db=tasks_db,
            hub_db=hub_db,
            project_filter=project_filter,
            burst_limit=burst_limit,
        )
    finally:
        _release_lock(lock_fd)


def _run_sense_locked(
    args: argparse.Namespace,
    *,
    cfg: FactoryConfig,
    now: int,
    tasks_db: Path,
    hub_db: Path,
    project_filter: str | None,
    burst_limit: int,
) -> dict[str, Any]:
    if not tasks_db.is_file():
        sync_cli.ensure_tasks_db(tasks_db)

    ps_text, runner_ok = fetch_runner_ps(args.ps_file, config=cfg)
    workers, remote_hub_online = (
        parse_worktree_ps(ps_text, config=cfg, remote_host=args.remote_host or "") if runner_ok else ([], False)
    )
    working_workers = [w for w in workers if w["status"] == "working"]
    live_worker_projects = {w["project"] for w in working_workers if w.get("project")}

    gh_fixture: dict[str, Any] | None = None
    if args.gh_fixture_file:
        gh_fixture = json.loads(Path(args.gh_fixture_file).read_text(encoding="utf-8"))

    with hub_store.connect_hub(hub_db, config=cfg) as hconn:
        row_gh = hconn.execute("SELECT value FROM sense_state WHERE key = 'last_gh_check_at'").fetchone()
        last_gh_check = int(row_gh["value"]) if row_gh and str(row_gh["value"]).isdigit() else 0
    should_check_gh = (not args.no_gh) and (
        gh_fixture is not None or (now - last_gh_check) >= cfg.sense.gh_check_interval_sec
    )

    auto_closed: list[dict[str, Any]] = []
    unlocked_relays: list[dict[str, Any]] = []
    classified_tasks: list[dict[str, Any]] = []
    active_session_keys: set[str] = set()
    gh_checked_count = 0
    pr_ci_map: dict[str, str] = {}

    sql_open = "SELECT rowid, * FROM task WHERE state != 'closed'"
    sql_open_params: list[Any] = []
    if project_filter:
        sql_open += " AND project = ?"
        sql_open_params.append(project_filter)

    # Step 3: GitHub PR status check
    with hub_store.connect_tasks(tasks_db, config=cfg) as tconn:
        open_rows = [dict(r) for r in tconn.execute(sql_open, sql_open_params).fetchall()]
        parents_closed_this_pass: set[str] = set()
        for t in open_rows:
            tid = t["id"]
            if tid in parents_closed_this_pass:
                continue
            meta = hub_store.parse_meta(t["handoff_ref"])
            pr_num = _extract_task_pr(t, meta)
            gh_repo = cfg.gh_repo_for(t["project"])

            if should_check_gh and pr_num and gh_repo:
                gh_checked_count += 1
                info = fetch_gh_pr(gh_repo, pr_num, gh_fixture)
                if info is not None:
                    if info.get("state") == "MERGED":
                        msha = ((info.get("mergeCommit") or {}).get("oid") or "")[:12]
                        auto_closed.append({"id": tid, "project": t["project"], "pr": pr_num, "merge_sha": msha})
                        if not args.dry_run:
                            meta["pr"] = str(pr_num)
                            if msha:
                                meta["merge_sha"] = msha
                            meta["pr_ci"] = "merged"
                            meta["live_state"] = "idle"
                            meta["stall_reason"] = "none"
                            meta.pop("live_worker", None)
                            meta.pop("live_stage", None)
                            tconn.execute(
                                """
                                UPDATE task
                                SET state = 'closed', rev = rev + 1, ui_rev = ui_rev + 1,
                                    runner = 'idle', term = NULL, paused = 0, paused_at = NULL,
                                    next_action = 'Auto-closed (PR merged)',
                                    last_action = ?, last_at = ?, handoff_ref = ?
                                WHERE id = ?
                                """,
                                (f"tt sense: PR #{pr_num} merged ({msha})", now, hub_store.format_meta(meta), tid),
                            )
                            # Same close bookkeeping as `tt sync update <id> done`, so a PR merged behind the
                            # sensor's back leaves the ledger in the state a manual close would have.
                            sync_cli.record_done_milestones(tconn, tid, f"tt sense PR #{pr_num} merged {msha}", now)
                            _insert_tt_event(tconn, tid, "closed", f"tt sense PR #{pr_num} merged {msha}", now)
                            closed_parent = sync_cli.maybe_auto_close_parent(tconn, meta, now, merge_sha=msha)
                            if closed_parent:
                                parents_closed_this_pass.add(closed_parent)
                                auto_closed.append(
                                    {
                                        "id": closed_parent,
                                        "project": t["project"],
                                        "pr": None,
                                        "merge_sha": msha,
                                        "auto_closed_parent_of": tid,
                                    }
                                )
                        continue
                    pr_ci_map[tid] = derive_pr_ci(info)
                else:
                    pr_ci_map[tid] = meta.get("pr_ci", "unknown")
            else:
                pr_ci_map[tid] = meta.get("pr_ci", "unknown")

        if auto_closed and not args.dry_run:
            tconn.commit()

    # Auto-unlock & relay downstream dependents for auto-closed merged PRs
    unlocked_dispatched_projects: set[str] = set()
    if auto_closed:
        for ac in auto_closed:
            relays = hub_store.unlock_and_relay_dependents(
                tasks_db,
                hub_db,
                completed_task_id=ac["id"],
                merge_sha=ac.get("merge_sha", ""),
                from_agent="sys:tt-sense",
                now=now,
                dry_run=bool(args.dry_run),
                burst_limit=burst_limit,
                wake=not bool(args.no_nudge),
                live_worker_projects=live_worker_projects,
                config=cfg,
            )
            unlocked_relays.extend(relays)
            for rel in relays:
                if (rel.get("relay") or {}).get("dispatched") and rel.get("project"):
                    unlocked_dispatched_projects.add(cfg.norm_project(rel["project"]))

    auto_closed_ids = {ac["id"] for ac in auto_closed}

    stall_min = args.stall_min if args.stall_min is not None else cfg.sense.stall_min
    starved_min = args.starved_min if args.starved_min is not None else cfg.sense.starved_min
    aging_min = args.aging_min if args.aging_min is not None else cfg.sense.aging_min
    cooldown_min = args.nudge_cooldown_min if args.nudge_cooldown_min is not None else cfg.sense.nudge_cooldown_min

    with hub_store.connect_tasks(tasks_db, config=cfg) as tconn:
        all_states = {r["id"]: r["state"] for r in tconn.execute("SELECT id, state FROM task").fetchall()}
        for ac_id in auto_closed_ids:
            all_states[ac_id] = "closed"

        has_dep = bool(tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone())
        dep_map: dict[str, list[str]] = {}
        if has_dep:
            for dr in tconn.execute("SELECT child, parent FROM dep").fetchall():
                dep_map.setdefault(dr["child"], []).append(dr["parent"])

        has_hs = bool(
            tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_session'").fetchone()
        )

        still_open = [
            dict(r)
            for r in tconn.execute(sql_open, sql_open_params).fetchall()
            if r["id"] not in auto_closed_ids
        ]

        task_meta = {t["id"]: hub_store.parse_meta(t["handoff_ref"]) for t in still_open}
        unmet_map: dict[str, list[str]] = {}
        for t in still_open:
            tid = t["id"]
            parents: list[str] = []
            seen: set[str] = set()
            for p in dep_map.get(tid, []):
                if p not in seen:
                    seen.add(p)
                    parents.append(p)
            for p in task_meta[tid].get("after", "").split(","):
                pid = p.strip()
                if pid and pid not in seen:
                    seen.add(pid)
                    parents.append(pid)
            unmet_map[tid] = [p for p in parents if p in all_states and all_states[p] != "closed"]

        matched_map = _match_workers_to_tasks(still_open, task_meta, unmet_map, working_workers, config=cfg)

        active_projects: set[str] = set()
        for w in working_workers:
            if w.get("project"):
                active_projects.add(w["project"])
        for t in still_open:
            proj_norm = cfg.norm_project(t["project"])
            if t["state"] in ("running", "review") or t["id"] in matched_map:
                active_projects.add(proj_norm)

        stall_sec = int(stall_min * 60)
        starved_sec = int(starved_min * 60)
        aging_sec = int(aging_min * 60)

        for t in still_open:
            tid = t["id"]
            proj_norm = cfg.norm_project(t["project"])
            state = t["state"]
            paused = int(t.get("paused") or 0)
            last_at = int(t.get("last_at") or 0)
            age_sec = max(0, now - last_at)
            old_meta = dict(task_meta[tid])
            prev_live_seen = int(old_meta["live_seen"]) if str(old_meta.get("live_seen", "")).isdigit() else 0
            no_worker_idle_sec = max(0, now - max(last_at, prev_live_seen))
            old_runner = t["runner"]
            old_tuple = (
                old_runner,
                old_meta.get("live_state", ""),
                old_meta.get("live_worker", ""),
                old_meta.get("stall_reason", ""),
                old_meta.get("pr_ci", ""),
            )

            pr_ci = pr_ci_map.get(tid, "unknown")
            unmet = unmet_map.get(tid, [])
            matched_worker = matched_map.get(tid)

            new_runner = old_runner
            live_worker = ""
            live_seen = old_meta.get("live_seen", "")

            # A waiting task that a dependency still holds back is "queued" (the views key the
            # waiting-on-parent mark on it); "waiting" is a decision, a pause, or a wait on a person.
            if state == "decision" or paused == 1 or (state == "waiting" and not unmet):
                live_state = "waiting"
                stall_reason = "none"
                new_runner = "idle"
            elif unmet:
                live_state = "queued"
                stall_reason = "none"
                if state not in ("running", "review"):
                    new_runner = "idle"
            elif matched_worker is not None:
                live_state = "live"
                stall_reason = "none"
                live_worker = matched_worker["worktree"]
                live_seen = str(now)
                new_runner = "active"
                skey = f"runner:{live_worker}"[:128]
                active_session_keys.add(skey)
                if has_hs and not args.dry_run:
                    _upsert_harness_session(tconn, session_key=skey, task_id=tid, worker=matched_worker, now=now)
            elif state in ("running", "review") and pr_ci == "fail":
                live_state = "stalled"
                stall_reason = "ci_failed"
            elif state in ("running", "review") and pr_ci == "conflict":
                live_state = "stalled"
                stall_reason = "merge_conflict"
            elif state in ("running", "review") and runner_ok and no_worker_idle_sec >= stall_sec:
                live_state = "stalled"
                stall_reason = "no_active_worker"
                new_runner = "idle"
            elif state == "ready":
                new_runner = "idle"
                if proj_norm not in active_projects and age_sec >= starved_sec:
                    live_state = "starved"
                    stall_reason = "starved_project_idle"
                elif age_sec >= aging_sec:
                    live_state = "idle"
                    stall_reason = "backlog_aging"
                else:
                    live_state = "idle"
                    stall_reason = "none"
            else:
                live_state = "idle"
                stall_reason = "none"
                if state not in ("running", "review"):
                    new_runner = "idle"

            new_meta = dict(old_meta)
            new_meta["live_state"] = live_state
            if live_worker:
                new_meta["live_worker"] = live_worker
            else:
                new_meta.pop("live_worker", None)
            if live_seen:
                new_meta["live_seen"] = live_seen
            new_meta["stall_reason"] = stall_reason
            new_meta["pr_ci"] = pr_ci

            new_tuple = (new_runner, live_state, live_worker, stall_reason, pr_ci)
            meaningful_change = new_tuple != old_tuple
            new_ref = hub_store.format_meta(new_meta)

            if not args.dry_run and (meaningful_change or new_ref != (t["handoff_ref"] or "")):
                if meaningful_change:
                    tconn.execute(
                        "UPDATE task SET runner = ?, handoff_ref = ?, ui_rev = ui_rev + 1 WHERE id = ?",
                        (new_runner, new_ref, tid),
                    )
                else:
                    tconn.execute(
                        "UPDATE task SET runner = ?, handoff_ref = ? WHERE id = ?",
                        (new_runner, new_ref, tid),
                    )

            classified_tasks.append(
                {
                    "id": tid,
                    "project": proj_norm,
                    "title": t["title"],
                    "state": state,
                    "priority": int(t.get("priority") if t.get("priority") is not None else 2),
                    "last_at": last_at,
                    "paused": paused,
                    "_rowid": int(t.get("rowid") or 0),
                    "runner": new_runner,
                    "live_state": live_state,
                    "live_worker": live_worker,
                    "live_seen": int(live_seen) if live_seen.isdigit() else None,
                    "stall_reason": stall_reason,
                    "pr_ci": pr_ci,
                    "unmet_deps": unmet,
                    "age_min": round(age_sec / 60.0, 1),
                    "owner_bot": cfg.owner_bot_for(proj_norm),
                    "contract": new_meta.get("contract"),
                    "ui_rev_bumped": meaningful_change,
                }
            )

        if has_hs and not args.dry_run and runner_ok and not project_filter:
            hs_rows = tconn.execute(
                "SELECT session_key FROM harness_session WHERE session_key LIKE 'runner:%' AND state = 'active'"
            ).fetchall()
            for hr in hs_rows:
                if hr["session_key"] not in active_session_keys:
                    tconn.execute(
                        "UPDATE harness_session SET state = 'idle', ended_at = ? WHERE session_key = ?",
                        (now, hr["session_key"]),
                    )

        if not args.dry_run:
            tconn.commit()

    # Step 8: Auto-nudge & cooldown cleanup
    nudges: list[dict[str, Any]] = []
    cooldown_sec = int(cooldown_min * 60)

    if not args.dry_run:
        with hub_store.connect_hub(hub_db, config=cfg) as hconn:
            for ac in auto_closed:
                hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key LIKE ?", (f"{ac['id']}:%",))
            for ct in classified_tasks:
                tid = ct["id"]
                if ct["stall_reason"] not in ACTIONABLE_STALL_REASONS:
                    for sr in ACTIONABLE_STALL_REASONS:
                        hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (f"{tid}:{sr}",))
                if ct["state"] in ("running", "review"):
                    for rr in ("new_ready", "dep_unlocked"):
                        hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (f"{tid}:{rr}",))
                if ct["state"] != "review":
                    hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (f"{tid}:c3_review_ready",))
            hconn.commit()

    if not args.dry_run and not args.no_nudge:
        head_ready_by_project: dict[str, str] = {}
        ready_candidates = [
            ct
            for ct in classified_tasks
            if ct["state"] == "ready" and not ct.get("paused") and not ct.get("unmet_deps")
        ]
        ready_candidates.sort(key=lambda c: (c["priority"], c["last_at"], c["_rowid"]))
        for rc in ready_candidates:
            head_ready_by_project.setdefault(rc["project"], rc["id"])

        actionable = [ct for ct in classified_tasks if ct["stall_reason"] in ACTIONABLE_STALL_REASONS]
        actionable.sort(
            key=lambda c: (
                0 if c["stall_reason"] != "starved_project_idle" else 1,
                c["priority"],
                c["last_at"],
                c["_rowid"],
            )
        )

        starved_nudged_projects: set[str] = set(unlocked_dispatched_projects)
        alerts_dir = Path(args.alerts_dir).expanduser() if args.alerts_dir else cfg.alerts_dir

        for ct in actionable:
            reason = ct["stall_reason"]
            tid = ct["id"]
            proj = ct["project"]

            if reason == "starved_project_idle":
                head_id = head_ready_by_project.get(proj)
                if proj in starved_nudged_projects or (head_id is not None and head_id != tid):
                    nudges.append(
                        {
                            "task_id": tid,
                            "project": proj,
                            "stall_reason": reason,
                            "head_task_id": head_id,
                            "action": "single_concurrency_skipped",
                        }
                    )
                    continue

            budget = hub_store.check_and_record_auto_dispatch(
                hub_db,
                project=proj,
                task_id=tid,
                reason=reason,
                now=now,
                cooldown_sec=cooldown_sec,
                burst_window_sec=cfg.sense.burst_window_sec,
                burst_limit=burst_limit,
                dry_run=False,
                config=cfg,
                max_nudges=cfg.sense.max_nudges,
                stop_after_escalation=cfg.sense.stop_after_escalation,
            )
            if not budget["allowed"]:
                if budget["skip_reason"] == "escalated_capped":
                    nudges.append(
                        {
                            "task_id": tid,
                            "stall_reason": reason,
                            "action": "escalated_capped",
                            "nudge_count": budget.get("nudge_count"),
                            "escalated": bool(budget.get("escalated")),
                        }
                    )
                elif budget["skip_reason"] == "cooldown":
                    nudges.append(
                        {
                            "task_id": tid,
                            "stall_reason": reason,
                            "action": "cooldown_skipped",
                            "remaining_sec": budget["remaining_sec"],
                        }
                    )
                else:
                    nudges.append(
                        {
                            "task_id": tid,
                            "stall_reason": reason,
                            "action": "burst_budget_skipped",
                            "recent_count": budget.get("recent_count"),
                            "burst_limit": budget.get("burst_limit"),
                        }
                    )
                continue

            if reason == "starved_project_idle":
                starved_nudged_projects.add(proj)

            new_count = int(budget["nudge_count"])
            escalated = int(budget["escalated"])
            nudge_key = budget["nudge_key"]
            owner_bot = ct["owner_bot"]
            subject = f"[tt sense] stall alert ({reason}): {tid}"
            body_lines = [
                "tt sense 0-token check detected a stalled or starved task:",
                f"- Task ID: {tid}",
                f"- Project: {proj}",
                f"- Title: {ct['title']}",
                f"- State: {ct['state']} | live_state: {ct['live_state']} | stall_reason: {reason} | pr_ci: {ct['pr_ci']}",
                f"- Age: {ct['age_min']}m | nudge #{new_count}",
            ]
            redline = cfg.confidential_redline_note(proj)
            if redline:
                body_lines.append(f"- {redline}")
            body_lines.extend(
                [
                    "",
                    "Inspect the active worker / PR CI and resume progress; if awaiting human/external input, set state to waiting.",
                ]
            )
            body = "\n".join(body_lines)

            mail_res = hub_store.mail_send(
                hub_db,
                from_agent="sys:tt-sense",
                to_agent=owner_bot,
                subject=subject,
                body=body,
                task_id=tid,
                contract_path=ct.get("contract"),
                scope=f"project:{proj}",
                priority="high",
                wake=True,
                now=now,
                config=cfg,
            )

            escalated_now = False
            # Escalate on the 2nd nudge, or on the last allowed one when the cap is lower than that,
            # so a capped task is never left without anyone having been told.
            escalate_at = min(2, cfg.sense.max_nudges) if cfg.sense.max_nudges > 0 else 2
            if new_count >= escalate_at and escalated == 0:
                _escalate_to_coordinator(
                    hub_db=hub_db,
                    alerts_dir=alerts_dir,
                    task_id=tid,
                    project=proj,
                    stall_reason=reason,
                    title=ct["title"],
                    nudge_count=new_count,
                    now=now,
                    config=cfg,
                )
                with hub_store.connect_hub(hub_db, config=cfg) as hconn:
                    hconn.execute("UPDATE nudge_cooldown SET escalated_gg = 1 WHERE nudge_key = ?", (nudge_key,))
                    hconn.commit()
                escalated_now = True

            nudges.append(
                {
                    "task_id": tid,
                    "stall_reason": reason,
                    "owner_bot": owner_bot,
                    "nudge_count": new_count,
                    "mail_id": mail_res["mail"]["id"],
                    "delivery_state": mail_res["mail"]["delivery_state"],
                    "escalated": escalated_now,
                    "action": "nudged",
                }
            )

    public_tasks = [{k: v for k, v in ct.items() if k != "_rowid"} for ct in classified_tasks]

    # Step 9: Flush offline mailbox
    flush_res = hub_store.mail_flush_offline(hub_db, dry_run=bool(args.dry_run), config=cfg)

    # Step 10: Optional quiet auto-sync to self-hosted Hub
    hub_sync_res = _maybe_run_hub_sync(
        hub_db,
        dry_run=bool(args.dry_run),
        no_sync=bool(getattr(args, "no_sync", False)),
        now=now,
        config=cfg,
    )

    counts = {
        "live": sum(1 for c in classified_tasks if c["live_state"] == "live"),
        "stalled": sum(1 for c in classified_tasks if c["live_state"] == "stalled"),
        "starved": sum(1 for c in classified_tasks if c["live_state"] == "starved"),
        "queued": sum(1 for c in classified_tasks if c["live_state"] == "queued"),
        "waiting": sum(1 for c in classified_tasks if c["live_state"] == "waiting"),
        "idle": sum(1 for c in classified_tasks if c["live_state"] == "idle"),
        "total_open": len(classified_tasks),
    }

    # Which task each worker was matched to. Keyed on (project, worktree): two projects can run
    # workers under the same worktree name, so the bare name is never a worker's identity.
    worker_task: dict[tuple[Any, Any], str] = {}
    for tid, w in matched_map.items():
        worker_task.setdefault((w.get("project"), w.get("worktree")), tid)

    summary = {
        "ok": True,
        "dry_run": bool(args.dry_run),
        "last_run_at": now,
        "runner_ok": runner_ok,
        "remote_hub_online": remote_hub_online,
        "gh_checked": should_check_gh,
        "gh_checked_count": gh_checked_count,
        "active_workers_count": len(working_workers),
        "active_workers": [
            {
                "worktree": w["worktree"],
                "project": w["project"],
                "agent": w["agent"],
                "owner_bot": w["owner_bot"],
                "pr_num": w["pr_num"],
                "age_text": w["age_text"],
                "task_id": worker_task.get((w.get("project"), w.get("worktree")), ""),
            }
            for w in working_workers
        ],
        "counts": counts,
        "stalled_tasks": [c for c in public_tasks if c["live_state"] == "stalled"],
        "starved_tasks": [c for c in public_tasks if c["live_state"] == "starved"],
        "auto_closed": auto_closed,
        "unlocked_relays": unlocked_relays,
        "nudges": nudges,
        "flush_offline": flush_res,
        "hub_sync": hub_sync_res,
        "tasks": public_tasks,
    }

    if not args.dry_run and not project_filter:
        state_kv = {
            "last_run_at": str(now),
            "active_workers_json": json.dumps(summary["active_workers"], ensure_ascii=False),
            "stalled_count": str(counts["stalled"]),
            "starved_count": str(counts["starved"]),
            "remote_hub_online": "true" if remote_hub_online else "false",
            "summary_json": json.dumps({k: v for k, v in summary.items() if k != "tasks"}, ensure_ascii=False),
        }
        if should_check_gh and gh_checked_count > 0:
            state_kv["last_gh_check_at"] = str(now)
        if hub_sync_res.get("ran"):
            state_kv["last_hub_sync"] = json.dumps(hub_sync_res, ensure_ascii=False)
        with hub_store.connect_hub(hub_db, config=cfg) as hconn:
            hub_store.set_sense_state(hconn, state_kv, now)
            hconn.commit()
    elif not args.dry_run and hub_sync_res.get("ran"):
        with hub_store.connect_hub(hub_db, config=cfg) as hconn:
            hub_store.set_sense_state(hconn, {"last_hub_sync": json.dumps(hub_sync_res, ensure_ascii=False)}, now)
            hconn.commit()

    return summary


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="tt sense", description="0-Token Live Sensing & Anti-Stall Engine")
    ap.add_argument("--db", default=None, help="Path to tasks.sqlite3 (default: TT_DB_PATH or factory.toml)")
    ap.add_argument("--hub-db", default=None, help="Path to hub SQLite DB (default: TT_HUB_DB or factory.toml)")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-nudge", action="store_true")
    ap.add_argument("--no-gh", action="store_true")
    ap.add_argument("--no-sync", action="store_true", help="Skip optional hub-sync auto-sync")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--project", default=None)
    ap.add_argument("--nudge-cooldown-min", type=float, default=None)
    ap.add_argument("--stall-min", type=float, default=None)
    ap.add_argument("--starved-min", type=float, default=None)
    ap.add_argument("--aging-min", type=float, default=None)
    ap.add_argument("--burst-limit", type=int, default=None, help="Max automatic wakes per burst window")
    ap.add_argument("--lock-file", default=None, help="Single-instance flock path ('none' disables)")
    ap.add_argument("--ps-file", "--runner-ps-file", dest="ps_file", default=None, help="Fixture file replacing runner ps")
    ap.add_argument("--gh-fixture-file", default=None, help="JSON fixture replacing gh pr view")
    ap.add_argument("--remote-host", default=None, help="Remote hub host name to check in runner scope")
    ap.add_argument("--alerts-dir", default=None, help="Override escalation alerts directory")
    ap.add_argument("--now", type=int, default=None, help="Override unix timestamp (for deterministic tests)")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    cfg = cfg_mod.load_config(args.config)
    summary = run_sense(args, config=cfg)

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    elif summary.get("skipped"):
        print(f"tt sense skipped | reason={summary.get('skip_reason')} lock={summary.get('lock_file')}")
    else:
        c = summary["counts"]
        print(
            f"tt sense ok | workers={summary['active_workers_count']} | "
            f"live={c['live']} stalled={c['stalled']} starved={c['starved']} "
            f"queued={c['queued']} waiting={c['waiting']} idle={c['idle']} | "
            f"remote_hub={'on' if summary['remote_hub_online'] else 'off'} | "
            f"nudges={len(summary['nudges'])} auto_closed={len(summary['auto_closed'])} "
            f"unlocked={len(summary.get('unlocked_relays', []))}"
        )
        for t in summary["tasks"]:
            extra = f" worker={t['live_worker']}" if t["live_worker"] else ""
            if t["stall_reason"] != "none":
                extra += f" reason={t['stall_reason']}"
            if t["unmet_deps"]:
                extra += f" after={','.join(t['unmet_deps'])}"
            print(f"  - [{t['live_state'].upper()}] {t['id']} ({t['project']}/{t['state']}){extra}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
