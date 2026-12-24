"""Schema v1 task events for cross-machine SRE writeback.

A remote operations host reports task progress by mailing one JSON event per change to the
`[sre] event_recipient` mailbox; the scheduler that owns the task ledger parses and applies them.
Confidential projects and secret material are refused when an event is built. The default runner
and host labels come from `[sre]` in factory.toml. Pure Python 3.9+ standard library.
"""

from __future__ import annotations

import json
import time
from typing import Any

from .. import config as cfg_mod
from ..config import FactoryConfig
from .store import ConfidentialRedLineError, SecretLeakError, check_secret_leak

SRE_EVENT_VERSION = 1
VALID_SRE_OPS = frozenset({"add", "start", "update", "block", "done"})
_VALID_SRE_PRIORITIES = frozenset({"P0", "P1", "P2", "P3"})
_VALID_SRE_STATES = frozenset({"", "ready", "running", "waiting", "blocked", "review", "closed", "done", "todo"})
_SRE_STAGE_ALIASES = {"sre": "deploy", "ship": "deploy"}


def _cfg(config: FactoryConfig | None) -> FactoryConfig:
    return config if config is not None else cfg_mod.load_config()


def default_sre_runner(config: FactoryConfig | None = None) -> str:
    """Runner label an event carries when it names none: the first of `[sre] runners`."""
    runners = _cfg(config).sre.runners
    return runners[0] if runners else ""


def _normalize_sre_priority(priority: str | int | None) -> str:
    raw = str(priority if priority is not None else "P2").strip().upper()
    if not raw:
        return "P2"
    if raw in ("0", "1", "2", "3"):
        raw = f"P{raw}"
    if raw not in _VALID_SRE_PRIORITIES:
        raise ValueError(f"invalid priority '{priority}'; expected one of P0, P1, P2, P3")
    return raw


def check_sre_redline(
    *,
    project: str | None = None,
    scope: str | None = None,
    task_id: str | None = None,
    texts: tuple[str | None, ...] = (),
    config: FactoryConfig | None = None,
) -> str | None:
    """Reason an SRE event must be refused (confidential project/scope/task or secret material), or None."""
    cfg = _cfg(config)
    raw_proj = str(project or "").strip()
    norm_proj = cfg.norm_project(raw_proj) if raw_proj else ""
    for p_val in (raw_proj, norm_proj):
        if p_val and (cfg.is_confidential_project(p_val) or cfg.has_blocked_marker(p_val)):
            return f"red-line violation: project '{raw_proj or norm_proj}' is confidential and blocked from SRE hub"
    if norm_proj and cfg.is_confidential_scope(f"project:{norm_proj}"):
        return f"red-line violation: scope 'project:{norm_proj}' is confidential"

    if scope and cfg.has_blocked_marker(scope):
        return f"red-line violation: scope '{scope}' is confidential"

    tid = str(task_id or "").strip()
    if cfg.is_confidential_task_id(tid):
        return f"red-line violation: task_id '{tid}' is confidential"

    for txt in (raw_proj, norm_proj, scope, tid, *texts):
        if not txt:
            continue
        if cfg.has_blocked_marker(txt):
            return "red-line violation: confidential content blocked from SRE hub"
        leak = check_secret_leak(txt)
        if leak:
            return leak
    return None


def build_sre_task_event(
    op: str,
    *,
    task_id: str = "",
    project: str = "",
    title: str = "",
    note: str = "",
    state: str = "",
    priority: str = "P2",
    runner: str = "",
    sha: str = "",
    stage: str = "deploy",
    host: str = "",
    ts: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    """Build and validate a schema v1 SRE task event payload for mailbox transport."""
    cfg = _cfg(config)
    op_clean = str(op or "").strip().lower()
    if op_clean not in VALID_SRE_OPS:
        raise ValueError(f"invalid SRE op '{op}'; expected one of {', '.join(sorted(VALID_SRE_OPS))}")

    raw_proj = str(project or "").strip() or cfg.sre.project
    tid_clean = str(task_id or "").strip()
    title_clean = str(title or "").strip()
    note_clean = str(note or "").strip()
    state_clean = str(state or "").strip().lower()
    if state_clean not in _VALID_SRE_STATES:
        raise ValueError(f"invalid SRE state '{state}'")
    prio_clean = _normalize_sre_priority(priority)
    runner_clean = str(runner or "").strip() or default_sre_runner(cfg)
    sha_clean = str(sha or "").strip()
    raw_stage = str(stage or "").strip().lower() or "deploy"
    stage_clean = _SRE_STAGE_ALIASES.get(raw_stage, raw_stage)
    host_clean = str(host or "").strip() or cfg.sre_host()
    eff_ts = int(time.time()) if ts is None else int(ts)

    redline = check_sre_redline(
        project=raw_proj,
        scope=f"project:{cfg.norm_project(raw_proj)}",
        task_id=tid_clean,
        texts=(title_clean, note_clean, runner_clean, sha_clean, stage_clean, host_clean),
        config=cfg,
    )
    if redline:
        if redline.startswith("secret leak blocked"):
            raise SecretLeakError(redline)
        raise ConfidentialRedLineError(redline)

    return {
        "schema_version": SRE_EVENT_VERSION,
        "op": op_clean,
        "task_id": tid_clean,
        "project": cfg.norm_project(raw_proj),
        "title": title_clean,
        "note": note_clean,
        "state": state_clean,
        "priority": prio_clean,
        "runner": runner_clean,
        "sha": sha_clean,
        "stage": stage_clean,
        "host": host_clean,
        "ts": eff_ts,
    }


def parse_sre_task_event(body: str, *, config: FactoryConfig | None = None) -> dict[str, Any] | None:
    """Parse a JSON mail body into a validated schema v1 SRE task event dict, or None on non-event text."""
    if not isinstance(body, str) or not body.strip():
        return None
    try:
        data = json.loads(body)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    ver = data.get("schema_version")
    if type(ver) is not int or ver != SRE_EVENT_VERSION:
        return None
    op = str(data.get("op") or "").strip().lower()
    if op not in VALID_SRE_OPS:
        return None
    cfg = _cfg(config)

    raw_stage = str(data.get("stage") or "deploy").strip().lower() or "deploy"
    stage = _SRE_STAGE_ALIASES.get(raw_stage, raw_stage)
    raw_ts = data.get("ts")
    ts_val: int | None = None
    if type(raw_ts) is int:
        ts_val = raw_ts
    elif isinstance(raw_ts, str) and raw_ts.strip().isdigit():
        ts_val = int(raw_ts.strip())

    raw_prio = str(data.get("priority") or "P2").strip().upper()
    if raw_prio in ("0", "1", "2", "3"):
        raw_prio = f"P{raw_prio}"
    prio = raw_prio if raw_prio in _VALID_SRE_PRIORITIES else "P2"

    return {
        "schema_version": SRE_EVENT_VERSION,
        "op": op,
        "task_id": str(data.get("task_id") or "").strip(),
        "project": str(data.get("project") or "").strip() or cfg.sre.project,
        "title": str(data.get("title") or "").strip(),
        "note": str(data.get("note") or "").strip(),
        "state": str(data.get("state") or "").strip().lower(),
        "priority": prio,
        "runner": str(data.get("runner") or "").strip() or default_sre_runner(cfg),
        "sha": str(data.get("sha") or "").strip(),
        "stage": stage,
        "host": str(data.get("host") or "").strip() or cfg.sre_host(),
        "ts": ts_val,
    }
