"""Schema v1 task events for cross-machine CMO publish writeback.

A remote publishing runner reports stage progress by mailing one JSON event per change to
`sys:tt-cmo`; `tt sense` parses and applies them to `tasks.sqlite3`. Confidential projects,
confidential scopes/task IDs, and secret material are refused before any ledger write.
Pure Python 3.9+ standard library.
"""

from __future__ import annotations

import json
import time
from typing import Any

from .. import config as cfg_mod
from ..config import FactoryConfig
from .store import ConfidentialRedLineError, SecretLeakError, check_secret_leak

CMO_EVENT_RECIPIENT = "sys:tt-cmo"
CMO_EVENT_VERSION = 1
CMO_EVENT_KIND = "cmo_publish_event"
VALID_CMO_OPS = frozenset({"start", "update", "block", "done"})
VALID_CMO_MODES = frozenset({"draft", "publish"})
_VALID_CMO_STATES = frozenset({"", "ready", "running", "waiting", "blocked", "review", "closed", "done"})


def _cfg(config: FactoryConfig | None) -> FactoryConfig:
    return config if config is not None else cfg_mod.load_config()


def format_cmo_urls_note(urls: dict[str, str] | None) -> str:
    """Format platform channel URLs into a concise, deterministic note snippet."""
    if not isinstance(urls, dict) or not urls:
        return ""
    parts: list[str] = []
    for ch, url in urls.items():
        ch_clean = str(ch or "").strip()
        url_clean = str(url or "").strip()
        if ch_clean and url_clean:
            parts.append(f"{ch_clean}={url_clean}")
    return ", ".join(parts)


def check_cmo_redline(
    *,
    project: str | None = None,
    scope: str | None = None,
    task_id: str | None = None,
    texts: tuple[str | None, ...] = (),
    config: FactoryConfig | None = None,
) -> str | None:
    """Reason a CMO event must be refused (confidential project/scope/task or secret material), or None."""
    cfg = _cfg(config)
    raw_proj = str(project or "").strip()
    norm_proj = cfg.norm_project(raw_proj) if raw_proj else ""
    for p_val in (raw_proj, norm_proj):
        if p_val and (cfg.is_confidential_project(p_val) or cfg.has_blocked_marker(p_val)):
            return f"red-line violation: project '{raw_proj or norm_proj}' is confidential and blocked from CMO hub"
    if norm_proj and cfg.is_confidential_scope(f"project:{norm_proj}"):
        return f"red-line violation: scope 'project:{norm_proj}' is confidential"

    if scope and (cfg.is_confidential_scope(scope) or cfg.has_blocked_marker(scope)):
        return f"red-line violation: scope '{scope}' is confidential"

    tid = str(task_id or "").strip()
    if cfg.is_confidential_task_id(tid):
        return f"red-line violation: task_id '{tid}' is confidential"

    for txt in (raw_proj, norm_proj, scope, tid, *texts):
        if not txt:
            continue
        if cfg.has_blocked_marker(txt):
            return "red-line violation: confidential content blocked from CMO hub"
        leak = check_secret_leak(txt)
        if leak:
            return leak
    return None


def build_cmo_publish_event(
    op: str,
    *,
    task_id: str,
    project: str = "",
    stage: str = "publish",
    mode: str = "draft",
    channels: list[str] | tuple[str, ...] | None = None,
    urls: dict[str, str] | None = None,
    note: str = "",
    state: str = "",
    runner: str = "",
    host: str = "",
    ts: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    """Build and validate a schema v1 CMO publish event payload for mailbox transport."""
    cfg = _cfg(config)
    op_clean = str(op or "").strip().lower()
    if op_clean not in VALID_CMO_OPS:
        raise ValueError(f"invalid CMO op '{op}'; expected one of {', '.join(sorted(VALID_CMO_OPS))}")

    tid_clean = str(task_id or "").strip()
    if not tid_clean:
        raise ValueError("CMO publish event requires non-empty 'task_id'")

    raw_proj = str(project or "").strip()
    stage_clean = str(stage or "publish").strip().lower() or "publish"
    mode_clean = str(mode or "draft").strip().lower()
    if mode_clean not in VALID_CMO_MODES:
        raise ValueError(f"invalid CMO mode '{mode}'; expected 'draft' or 'publish'")

    state_clean = str(state or "").strip().lower()
    if state_clean not in _VALID_CMO_STATES:
        raise ValueError(f"invalid CMO state '{state}'")

    note_clean = str(note or "").strip()
    runner_clean = str(runner or "").strip()
    host_clean = str(host or "").strip()
    eff_ts = int(time.time()) if ts is None else int(ts)

    channels_list: list[str] = []
    if channels is not None:
        if not isinstance(channels, (list, tuple)):
            raise TypeError("CMO 'channels' must be a list of strings")
        for ch in channels:
            if not isinstance(ch, str):
                raise TypeError("CMO 'channels' entries must be strings")
            ch_s = ch.strip()
            if ch_s:
                channels_list.append(ch_s)

    urls_map: dict[str, str] = {}
    if urls is not None:
        if not isinstance(urls, dict):
            raise TypeError("CMO 'urls' must be a dict of channel -> url strings")
        for k, v in urls.items():
            if not isinstance(k, str) or not isinstance(v, str):
                raise TypeError("CMO 'urls' keys and values must be strings")
            ks, vs = k.strip(), v.strip()
            if ks and vs:
                urls_map[ks] = vs

    norm_proj = cfg.norm_project(raw_proj) if raw_proj else ""
    redline = check_cmo_redline(
        project=raw_proj or None,
        scope=f"project:{norm_proj}" if norm_proj else None,
        task_id=tid_clean,
        texts=(
            note_clean,
            runner_clean,
            host_clean,
            stage_clean,
            mode_clean,
            *channels_list,
            *urls_map.keys(),
            *urls_map.values(),
        ),
        config=cfg,
    )
    if redline:
        if redline.startswith("secret leak blocked"):
            raise SecretLeakError(redline)
        raise ConfidentialRedLineError(redline)

    return {
        "schema_version": CMO_EVENT_VERSION,
        "kind": CMO_EVENT_KIND,
        "op": op_clean,
        "task_id": tid_clean,
        "project": norm_proj,
        "stage": stage_clean,
        "mode": mode_clean,
        "channels": channels_list,
        "urls": urls_map,
        "note": note_clean,
        "state": state_clean,
        "runner": runner_clean,
        "host": host_clean,
        "ts": eff_ts,
    }


def parse_cmo_publish_event(body: str, *, config: FactoryConfig | None = None) -> dict[str, Any] | None:
    """Parse a JSON mail body into a validated schema v1 CMO publish event dict, or None if malformed."""
    if not isinstance(body, str) or not body.strip():
        return None
    try:
        data = json.loads(body)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None

    ver = data.get("schema_version")
    if type(ver) is not int or ver != CMO_EVENT_VERSION:
        return None

    kind = str(data.get("kind") or "").strip()
    if kind != CMO_EVENT_KIND:
        return None

    op = str(data.get("op") or "").strip().lower()
    if op not in VALID_CMO_OPS:
        return None

    raw_mode = data.get("mode")
    if raw_mode is None or raw_mode == "":
        mode = ""
    elif isinstance(raw_mode, str) and raw_mode.strip().lower() in VALID_CMO_MODES:
        mode = raw_mode.strip().lower()
    else:
        return None

    raw_channels = data.get("channels")
    if raw_channels is None:
        channels: list[str] = []
    elif isinstance(raw_channels, list) and all(isinstance(c, str) for c in raw_channels):
        channels = [c.strip() for c in raw_channels if c.strip()]
    else:
        return None

    raw_urls = data.get("urls")
    if raw_urls is None:
        urls: dict[str, str] = {}
    elif isinstance(raw_urls, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in raw_urls.items()):
        urls = {k.strip(): v.strip() for k, v in raw_urls.items() if k.strip() and v.strip()}
    else:
        return None

    raw_ts = data.get("ts")
    ts_val: int | None = None
    if type(raw_ts) is int:
        ts_val = raw_ts
    elif isinstance(raw_ts, str) and raw_ts.strip().isdigit():
        ts_val = int(raw_ts.strip())

    raw_state = str(data.get("state") or "").strip().lower()
    state = raw_state if raw_state in _VALID_CMO_STATES else ""

    stage = str(data.get("stage") or "publish").strip().lower() or "publish"
    cfg = _cfg(config)
    raw_proj = str(data.get("project") or "").strip()
    project = cfg.norm_project(raw_proj) if raw_proj else ""

    return {
        "schema_version": CMO_EVENT_VERSION,
        "kind": CMO_EVENT_KIND,
        "op": op,
        "task_id": str(data.get("task_id") or "").strip(),
        "project": project,
        "stage": stage,
        "mode": mode,
        "channels": channels,
        "urls": urls,
        "note": str(data.get("note") or "").strip(),
        "state": state,
        "runner": str(data.get("runner") or "").strip(),
        "host": str(data.get("host") or "").strip(),
        "ts": ts_val,
    }
