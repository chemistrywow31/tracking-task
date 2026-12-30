"""0-Token Live Sensing, True-vs-False Stall Classification & Anti-Stall Engine (`tt sense`).

Config-driven (loads project mappings, GitHub repos, owner bots, dispatcher and SRE routing, timing
thresholds, and confidential rules from ``tt.config``). Runs cleanly in single-instance ``flock`` mode:
1. Parses live workers and bot home folders from the runner CLI (or a ``--ps-file`` fixture)
2. Evaluates unmet dependencies from both ``dep`` table and ``handoff_ref`` ``after=``
3. Throttled GitHub PR status check with MERGED auto-close & dependent auto-unlock
4. Deterministically matches active working workers to open tasks (1-to-1, then parallel workers)
5. Classifies ``live_state`` (live|stalled|starved|queued|waiting|idle), ``live_stage`` &
   ``stall_reason`` respecting ``live_seen`` grace period and stall holds
6. Updates ``tasks.sqlite3`` (never mutates ``last_at``; bumps ``ui_rev`` only on meaningful change)
7. Writes telemetry into Hub DB ``sense_state``
8. Auto-nudges owner bot on actionable stalls with cooldown, single-concurrency & burst cap;
   escalates on 2nd+ nudge and records why every other wake-up was skipped
9. Flushes offline-queued mailbox messages (with retry backoff and dead-lettering)
10. Optionally runs quiet bidirectional hub sync (0ms no-op when unconfigured) and ingests the
    cross-machine SRE task events it brought in
"""

from __future__ import annotations

import argparse
import errno
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from .. import config as cfg_mod
from .. import messages, model_dispatch
from ..config import FactoryConfig
from ..hub import cmo_events, sre_events, sync_client
from ..hub import store as hub_store
from ..ui import sense as ui_sense
from . import sync_cli

ACTIONABLE_STALL_REASONS = frozenset(
    {
        "no_active_worker",
        "ci_failed",
        "merge_conflict",
        "starved_project_idle",
    }
)
# An owner working in its home folder holds a task's stall clock only this long past the task's last ledger update
OWNER_HOME_HOLD_MAX_SEC = 2 * 3600
# Runner label of the folder that holds bot home directories (not a project repository)
BOT_HOME_REPO_LABEL = "Bots (folder)"


HEADER_RE = re.compile(
    r"^([^·\n]+?)\s+·\s+([^·\n]+?)\s+·\s+host=([^\s·]+)\s+·\s+active\s+([^·\n]+?)(?:\s+·\s+(.*))?$"
)
AGENT_RE = re.compile(
    r"^agent\s+(\S+)\s+(working|idle|open)\b(?:,\s*(.*?))?(?:\s+\(--terminal\s+([^)]+)\))?$"
)
PR_REF_RE = re.compile(r"\bPR\s*#(\d+)\b", re.IGNORECASE)
PULL_URL_RE = re.compile(r"\bpull/(\d+)\b", re.IGNORECASE)
BRANCH_PR_RE = re.compile(r"(?:refs/heads/|^branch\s+)pr[-_/]?(\d+)(?=$|\s|·)", re.IGNORECASE)
WT_ITEM_SLICE_RE = re.compile(r"(?:^|[-_/])item[-_]?\d+[-_]pr[-_]?\d+(?=$|[-_/])", re.IGNORECASE)
WT_PR_RE = re.compile(r"(?:^|[-_/])(?:(rev[-_])?pr([-_]?)(\d+))(?=$|[-_/])", re.IGNORECASE)
ITEM_REF_RE = re.compile(r"(?<![a-z0-9])item[:\s#=_-]+(\d+)(?!\d)", re.IGNORECASE)

EXPLICIT_ROLE_PREFIX_RE = re.compile(
    r"^[a-z0-9]+(?:_[a-z0-9]+)*?[-_](rev|review|test|qa|e2e|spec|plan|grill|dev|sre|deploy|dispatch|triage)(?:[-_]|$)",
    re.IGNORECASE,
)
EXPLICIT_ROLE_STAGE_MAP: dict[str, str] = {
    "rev": "review",
    "review": "review",
    "test": "test",
    "qa": "test",
    "e2e": "test",
    "spec": "spec",
    "plan": "spec",
    "grill": "spec",
    "dev": "dev",
    "sre": "deploy",
    "deploy": "deploy",
    "dispatch": "dispatch",
    "triage": "dispatch",
}
REVIEW_WT_RE = re.compile(
    r"(?:^|[-_])(?:rev\d*|review(?:er)?\d*|arch[-_]review\d*|verify[-_]pr\d*|c[23][-_]verif(?:y|ier)\d*)(?:[-_]|$)",
    re.IGNORECASE,
)
TEST_WT_RE = re.compile(
    r"(?:^|[-_])(?:test(?:s|er|ing)?\d*|qa\d*|e2e\d*|smoke\d*|verif(?:y|ier)\d*)(?:[-_]|$)",
    re.IGNORECASE,
)
SPEC_WT_RE = re.compile(
    r"(?:^|[-_])(?:spec\d*|plan(?:ning)?\d*|grill\d*|design\d*)(?:[-_]|$)",
    re.IGNORECASE,
)
DEPLOY_WT_RE = re.compile(
    r"(?:^|[-_])(?:sre\d*|deploy(?:er|ment)?\d*)(?:[-_]|$)",
    re.IGNORECASE,
)
DEV_WT_RE = re.compile(
    r"(?:^|[-_])(?:dev\d*|impl\d*|feat\d*|fix\d*)(?:[-_]|$)",
    re.IGNORECASE,
)
DISPATCH_WT_RE = re.compile(
    r"(?:^|[-_])(?:dispatch\d*|triage\d*)(?:[-_]|$)",
    re.IGNORECASE,
)
REVIEW_ASKED_RE = re.compile(
    r"^\s*(?:review\s+pr\b|code\s+review\b|(?:independent\s+)?c[23]\s+verif(?:y|ier)\b|獨立審查|總架構師審查|pr\s*審查)",
    re.IGNORECASE,
)
TEST_ASKED_RE = re.compile(
    r"^\s*(?:run\s+(?:e2e|qa|smoke)\b|qa\s*驗收|e2e\s*測試|瀏覽器實測)",
    re.IGNORECASE,
)
SPEC_ASKED_RE = re.compile(
    r"^\s*(?:/grill-me\b|撰寫\s*spec|規劃\s*spec)",
    re.IGNORECASE,
)
STAGE_PRIORITY: dict[str, int] = {
    "publish": 6,
    "deploy": 5,
    "review": 4,
    "test": 3,
    "dev": 2,
    "spec": 1,
    "dispatch": 0,
}
DISPATCH_STAGE_ALIASES: frozenset[str] = frozenset({"dispatch", "triage", "assign"})
DISPATCH_OPEN_STATES: frozenset[str] = frozenset({"ready", "running", "blocked", "waiting"})
DISPATCH_MAIL_KINDS: frozenset[str] = frozenset({"handoff", "task", "dispatch"})
DISPATCH_MAIL_WINDOW_SEC = 600
DISPATCH_ALERT_SUBJECT_RE = re.compile(
    r"^\s*(?:\[(?:alert|warn|warning|critical|error|recovery|tt-sense)\b|alert\s*:|告警)",
    re.IGNORECASE,
)
SRE_HEARTBEAT_TTL_SEC = 1800
SRE_STAGE_ALIASES = {"sre": "deploy", "ship": "deploy"}
HEADLESS_ACTIVE_HOOK_EVENTS: frozenset[str] = frozenset(
    {
        "heartbeat_active",
        "session_start",
        "session_started",
        "turn_start",
        "tool_use",
        "progress",
    }
)


def _text_contains_task_id(text: str, task_id: str) -> bool:
    """Case-insensitive token-boundary match for task_id in worktree, branch, or prompt text.

    Allows slug/path separators (`/`, `-`, `_`, whitespace, punctuation) around task_id so
    `tt-1` matches `fix/TT-1-dev`, while forbidding adjacent alphanumeric characters so `tt-1`
    never matches `tt-10`, `wtT-1`, or `tt-1z`.
    """
    hay = (text or "").strip()
    tid = (task_id or "").strip()
    if not hay or not tid:
        return False
    return bool(re.search(rf"(?<![A-Za-z0-9]){re.escape(tid)}(?![A-Za-z0-9])", hay, re.IGNORECASE))


def _normalize_headless_stage(raw: str | None) -> str:
    st = (raw or "").strip().lower()
    if not st:
        return ""
    st = SRE_STAGE_ALIASES.get(st, st)
    if st in DISPATCH_STAGE_ALIASES:
        return "dispatch"
    return st if st in STAGE_PRIORITY else ""


def infer_worker_stage(worktree: str, last_asked: str = "", *, default: str = "dev") -> str:
    """Infer pipeline stage ('dispatch'|'spec'|'dev'|'test'|'review'|'deploy') from worktree name and optional role prompt."""
    wt = (worktree or "").strip()
    m_role = EXPLICIT_ROLE_PREFIX_RE.match(wt)
    if m_role:
        return EXPLICIT_ROLE_STAGE_MAP[m_role.group(1).lower()]
    if REVIEW_WT_RE.search(wt):
        return "review"
    if TEST_WT_RE.search(wt):
        return "test"
    if SPEC_WT_RE.search(wt):
        return "spec"
    if DEPLOY_WT_RE.search(wt):
        return "deploy"
    if DEV_WT_RE.search(wt):
        return "dev"
    if DISPATCH_WT_RE.search(wt):
        return "dispatch"
    asked = (last_asked or "").strip()
    if asked:
        if REVIEW_ASKED_RE.search(asked):
            return "review"
        if TEST_ASKED_RE.search(asked):
            return "test"
        if SPEC_ASKED_RE.search(asked):
            return "spec"
    return default


_AGE_TOKEN_RE = re.compile(r"(\d+)\s*([dhms])\b", re.IGNORECASE)
_AGE_UNIT_SEC: dict[str, int] = {"d": 86400, "h": 3600, "m": 60, "s": 1}


def _parse_age_sec(age_text: str | None) -> int | None:
    """Parse runner age text like '0m ago', '12m', '2h 15m ago', '30s ago' into seconds."""
    raw = (age_text or "").strip().lower()
    if not raw:
        return None
    if raw in ("now", "just now"):
        return 0
    matches = _AGE_TOKEN_RE.findall(raw)
    if not matches:
        return None
    total = 0
    for num, unit in matches:
        total += int(num) * _AGE_UNIT_SEC[unit.lower()]
    return total


def _asked_matches_item(asked: str, item_num: str) -> bool:
    num = (item_num or "").strip()
    if not num or not asked:
        return False
    return bool(re.search(rf"(?<![A-Za-z0-9])item\s*[:#]\s*{re.escape(num)}(?!\d)", asked, re.IGNORECASE))


def _worker_stage(worker: dict[str, Any]) -> str:
    return worker.get("stage") or infer_worker_stage(worker.get("worktree") or "", worker.get("last_asked") or "")


def _best_stage_for_workers(
    workers_list: list[dict[str, Any]],
    *,
    task_stage: str = "",
) -> str:
    """Pick the best live_stage among workers matched to one task.

    Supports any valid custom stage slug. When multiple workers match one task and any worker's
    stage matches the task's ledger ``task_stage`` (``meta['stage']``), preserve ``task_stage``
    so a background chat cannot drag the task back to an earlier stage; otherwise prefer the most
    recently active worker (smallest ``age_sec``) for custom stages or highest ``STAGE_PRIORITY``.
    """
    candidates: list[tuple[str, dict[str, Any]]] = []
    for w in workers_list:
        st = _worker_stage(w)
        if st:
            candidates.append((st, w))
    if not candidates:
        return ""

    norm_task_stage = ""
    if task_stage:
        try:
            norm_task_stage = sync_cli.normalize_stage(task_stage) or ""
        except ValueError:
            norm_task_stage = ""
    if norm_task_stage and any(st == norm_task_stage for st, _ in candidates):
        return norm_task_stage

    def _age_of(w: dict[str, Any]) -> int | None:
        age = w.get("age_sec")
        if isinstance(age, int):
            return age
        return _parse_age_sec(w.get("age_text"))

    if any(st not in STAGE_PRIORITY for st, _ in candidates):
        def _custom_key(pair: tuple[str, dict[str, Any]]) -> tuple[int, int, int]:
            st, w = pair
            age = _age_of(w)
            return (0 if age is not None else 1, age if age is not None else 0, -STAGE_PRIORITY.get(st, -1))

        return min(candidates, key=_custom_key)[0]

    best_stage = ""
    best_prio = -1
    best_age: int | None = None
    for st, w in candidates:
        prio = STAGE_PRIORITY.get(st, 0)
        age = _age_of(w)
        if prio > best_prio or (
            prio == best_prio and age is not None and (best_age is None or age < best_age)
        ):
            best_prio = prio
            best_stage = st
            best_age = age
    return best_stage


def _compute_unmet_map(
    open_tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    dep_map: dict[str, list[str]],
    all_states: dict[str, str],
) -> dict[str, list[str]]:
    """Compute unmet dependencies from both `dep` table and `handoff_ref` `after=`."""
    unmet_map: dict[str, list[str]] = {}
    for t in open_tasks:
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
    return unmet_map


def _collect_review_item_workers(
    task_meta: dict[str, dict[str, str]],
    task_workers_map: dict[str, list[dict[str, Any]]],
    working_workers: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    """Map item number -> active review-stage workers covering that item.

    Sources:
    (a) meta['item'] of any open task matched/attached to an active review-stage worker
    (b) item[:\\s#=_-]+(\\d+) references in an active review-stage worker's last_asked or worktree
    """
    item_workers: dict[str, list[dict[str, Any]]] = {}
    seen_wt: dict[str, set[str]] = {}

    def _add(item_num: str, worker: dict[str, Any]) -> None:
        key = item_num.strip()
        if not key:
            return
        wt = worker.get("worktree") or ""
        bucket = seen_wt.setdefault(key, set())
        if wt in bucket:
            return
        bucket.add(wt)
        item_workers.setdefault(key, []).append(worker)

    # Source (a): review workers paired to tasks carrying meta['item'] (exclude collab_bot from cross-project sharing)
    for tid, ws in task_workers_map.items():
        item_val = (task_meta.get(tid, {}).get("item") or "").strip()
        if not item_val:
            continue
        for w in ws:
            if _worker_stage(w) == "review" and w.get("role") != "collab_bot":
                _add(item_val, w)

    # Source (b): explicit item references in review worker last_asked or worktree
    for w in working_workers:
        if _worker_stage(w) != "review" or w.get("role") == "collab_bot":
            continue
        for src in (w.get("last_asked") or "", w.get("worktree") or ""):
            for item_num in ITEM_REF_RE.findall(src):
                _add(item_num, w)

    return item_workers


def _extract_worktree_pr(worktree: str) -> int | None:
    """Extract GitHub PR number from worktree name, excluding itemNNN-prN slice numbering."""
    wt = (worktree or "").strip()
    if not wt:
        return None
    cleaned = WT_ITEM_SLICE_RE.sub("-", wt)
    for m in WT_PR_RE.finditer(cleaned):
        has_rev = bool(m.group(1))
        sep = m.group(2)
        num = int(m.group(3))
        is_leading_pr_dash = m.start() == 0 and not has_rev and sep == "-"
        if num >= 10 or has_rev or is_leading_pr_dash:
            return num
    return None


def _bot_key(name: str | None) -> str:
    norm = (name or "").strip().lower()
    return norm.removeprefix("bot:").strip()


def _bare_agent(agent: str | None) -> str:
    """Lower-case agent name without its ``<kind>:`` prefix (``bot:Lead`` -> ``lead``)."""
    norm = (agent or "").strip().lower()
    return norm.split(":", 1)[1].strip() if ":" in norm else norm


def _bot_to_project(config: FactoryConfig) -> dict[str, str]:
    """Bare bot name -> the project it owns. The ops project's owner coordinates, it is no project bot."""
    mapping: dict[str, str] = {}
    for slug, pc in config.projects.items():
        owner = (pc.owner_bot or "").strip()
        if slug == config.ops_project or not owner.startswith("bot:"):
            continue
        key = _bot_key(owner)
        if key:
            mapping[key] = slug
    backup_key = _bot_key(config.sre.backup_bot)
    if backup_key:
        mapping.setdefault(backup_key, config.sre.project)
    return mapping


def _dispatcher_names(config: FactoryConfig) -> frozenset[str]:
    return frozenset(_bare_agent(a) for a in config.dispatcher_agents())


def _ops_bot_names(config: FactoryConfig) -> frozenset[str]:
    """Bots that belong to the ops project without owning a product project."""
    named = (config.architect_bot, config.escalation_bot, *config.coordinator_bots)
    return frozenset(_bare_agent(b) for b in named if b and b.strip()) | _dispatcher_names(config)


def _classify_bot(bot_name: str, config: FactoryConfig) -> tuple[str, str]:
    """Map bot name to (project, role) where role is 'dispatcher', 'project_bot', or 'coordinator'."""
    norm = _bot_key(bot_name)
    if norm in _dispatcher_names(config):
        return config.ops_project, "dispatcher"
    mapped = _bot_to_project(config).get(norm)
    if mapped:
        return mapped, "project_bot"
    return config.ops_project, "coordinator"


_LABEL_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")
_REDACTED_KV_RE = re.compile(r"[A-Za-z][A-Za-z0-9_-]*\s*[:=]\s*\[REDACTED\]")


def _sanitize_collab_text(raw: str | None, *, limit: int = 40) -> str:
    """Scrub user paths, compound secret keys/tokens, control chars, and pipe delimiters before display/worktree use."""
    clean = str(raw or "")
    if not clean:
        return ""
    clean = _LABEL_CTRL_RE.sub(" ", clean)
    clean = clean.replace("|", " / ")
    clean = ui_sense.scrub_line(clean)
    # Collapse `key=[REDACTED]` -> `[redacted]` so subsequent `·<bot_name>` suffix is never eaten by re-scrubbing.
    clean = _REDACTED_KV_RE.sub("[redacted]", clean)
    clean = " ".join(clean.split()).strip()
    return clean[:limit]


def _collab_session_prefix(session_prefix: str | None) -> str:
    """Canonical <=16-char lowercase prefix for collab_bot harness_session keys."""
    return ((session_prefix or "runner").strip().lower() or "runner")[:16]


def _sensor_session_prefixes(session_prefix: str | None) -> tuple[str, ...]:
    """All lowercase session_key prefixes recognized as legacy sensor rows when substrate is empty."""
    raw = (session_prefix or "runner").strip().lower() or "runner"
    prefixes = {"orca", "runner", raw, _collab_session_prefix(raw)}
    return tuple(sorted(p for p in prefixes if p))


def _is_sensor_session_row(session_key: str | None, substrate: str | None, session_prefix: str | None) -> bool:
    """True when a harness_session row belongs to tt-sense rather than an external hook session.

    Rows with `substrate == 'sense'` always belong to tt-sense; rows with any other explicit
    non-empty substrate (such as `'hook'`) are external; legacy rows with empty/NULL substrate
    fall back to the known sensor prefix set.
    """
    sub = (substrate or "").strip().lower()
    if sub == "sense":
        return True
    if sub:
        return False
    low = (session_key or "").strip().lower()
    return any(low.startswith(f"{p}:") for p in _sensor_session_prefixes(session_prefix))


def _worker_session_key(session_prefix: str, worker: dict[str, Any]) -> str:
    """Stable harness_session key; collab bots hash full (project, bot, chat_id) and always stay <= 80 chars."""
    if worker.get("role") == "collab_bot":
        proj = str(worker.get("project") or "").strip().lower()
        bkey = _bot_key(str(worker.get("bot_name") or worker.get("worktree") or ""))
        term_id = str(worker.get("terminal_id") or "").strip()
        chat_id = f"term:{term_id}" if term_id else f"slot:{int(worker.get('_chat_slot') or 1)}"
        digest16 = hashlib.sha256(f"{proj}\x00{bkey}\x00{chat_id}".encode()).hexdigest()[:16]
        prefix = _collab_session_prefix(session_prefix)
        return f"{prefix}:collab:{proj[:16]}:{bkey[:16]}:{digest16}"
    return f"{session_prefix}:{worker['worktree']}"[:128]


def _terminal_short_code(terminal_id: str | None) -> str:
    raw = str(terminal_id or "").strip()
    if not raw:
        return ""
    tail = raw.rsplit(":", 1)[-1]
    alnum = re.sub(r"[^a-z0-9]", "", tail.lower())
    if not alnum:
        return ""
    return alnum[-4:] if len(alnum) >= 4 else alnum


def _text_contains_token(text: str, token: str) -> bool:
    hay = (text or "").strip()
    tok = (token or "").strip()
    if not hay or len(tok) < 2:
        return False
    return bool(re.search(rf"(?<![A-Za-z0-9]){re.escape(tok)}(?![A-Za-z0-9])", hay, re.IGNORECASE))


def _resolve_collab_bot_workers(
    active_bots: list[dict[str, Any]],
    open_tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    *,
    config: FactoryConfig,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Resolve collab bot working chats into single-attributed ``(active_bots, collab_workers)``.

    Preserves static ``_bot_to_project`` / ``owner_bot_for`` sovereignty, guarantees every chat is
    attributed to at most one project (zero double-counting), and strips internal raw fields
    (``last_asked``, ``terminal_id``, ``age_sec``) from public ``active_bots``.
    """
    bot_owners = _bot_to_project(config)
    sre_backup_key = _bot_key(config.sre.backup_bot)

    open_by_project: dict[str, list[dict[str, Any]]] = {}
    active_rr_projects: set[str] = set()
    active_stages_by_project: dict[str, set[str]] = {}
    for t in open_tasks:
        proj = config.norm_project(t.get("project"))
        if not proj:
            continue
        open_by_project.setdefault(proj, []).append(t)
        if t.get("state") in ("running", "review") and int(t.get("paused") or 0) != 1:
            active_rr_projects.add(proj)
            st = (task_meta.get(t["id"], {}).get("stage") or "").strip().lower()
            if st:
                active_stages_by_project.setdefault(proj, set()).add(st)

    def _asked_hits_project(asked: str, proj_slug: str, self_bot_key: str) -> bool:
        if not asked:
            return False
        for t in open_by_project.get(proj_slug, ()):
            tid = str(t.get("id") or "")
            if tid and _text_contains_task_id(asked, tid):
                return True
            item_num = (task_meta.get(tid, {}).get("item") or "").strip()
            if item_num and _asked_matches_item(asked, item_num):
                return True
        tokens: list[str] = [proj_slug]
        pc = config.project_config(proj_slug)
        if pc is not None:
            tokens.extend(a for a in pc.aliases if a)
            if pc.repo:
                short_repo = pc.repo.rsplit("/", 1)[-1].strip()
                if short_repo:
                    tokens.append(short_repo)
            owner = (pc.owner_bot or "").strip()
            owner_key = _bot_key(owner)
            if owner and owner_key and owner_key != self_bot_key:
                tokens.append(owner)
                tokens.append(owner_key)
        return any(_text_contains_token(asked, tok) for tok in tokens)

    # First pass: determine single attribution per working chat.
    decisions: list[tuple[dict[str, Any], tuple[str, cfg_mod.CollabBotConfig] | None]] = []
    collab_group_counts: dict[tuple[str, str], int] = {}

    for raw_b in active_bots:
        bot_name = str(raw_b.get("name") or "").strip()
        bot_key = _bot_key(bot_name)
        role = str(raw_b.get("role") or "")
        is_sre_bot = bool(sre_backup_key) and bot_key == sre_backup_key and raw_b.get("project") == config.sre.project
        if not bot_name or role == "dispatcher" or is_sre_bot:
            decisions.append((raw_b, None))
            continue

        entries = config.collab_entries_for_bot(bot_name)
        owned_project = bot_owners.get(bot_key)
        if owned_project:
            entries = tuple((p, cb) for p, cb in entries if p != owned_project)
        if not entries:
            decisions.append((raw_b, None))
            continue

        asked = str(raw_b.get("last_asked") or "")
        chosen: tuple[str, cfg_mod.CollabBotConfig] | None = None

        if owned_project is None:
            # Exclusive collab bot: single attribution (explicit signal -> active same-stage -> active project -> first).
            if len(entries) == 1:
                chosen = entries[0]
            else:
                chosen = next((e for e in entries if _asked_hits_project(asked, e[0], bot_key)), None)
                if chosen is None:
                    chosen = next(
                        (e for e in entries if e[1].stage and e[1].stage in active_stages_by_project.get(e[0], set())),
                        None,
                    )
                if chosen is None:
                    chosen = next((e for e in entries if e[0] in active_rr_projects), None)
                if chosen is None:
                    chosen = entries[0]
        else:
            # Dual-role collab bot (owns A, collaborates on B): 4-tier single-attribution precedence.
            # (1) Explicit signal for B in last_asked -> B
            chosen = next((e for e in entries if _asked_hits_project(asked, e[0], bot_key)), None)
            if chosen is None:
                # (2) Project A has an open running/review task -> stay in A
                if owned_project in active_rr_projects:
                    chosen = None
                else:
                    # (3) Project B has an open running/review task at collab.stage -> B
                    chosen = next(
                        (e for e in entries if e[1].stage and e[1].stage in active_stages_by_project.get(e[0], set())),
                        None,
                    )
                    # (4) Default -> stay in A (chosen remains None)

        decisions.append((raw_b, chosen))
        if chosen is not None:
            gk = (chosen[0], bot_key)
            collab_group_counts[gk] = collab_group_counts.get(gk, 0) + 1

    # Second pass: pre-assign deterministic suffixes for colliding 4-char terminal_id codes (M1),
    # sanitize labels/names before building worktrees (H6), and emit clean active_bots + collab_workers.
    code_ranks: dict[tuple[tuple[str, str], int], str] = {}
    code_buckets: dict[tuple[tuple[str, str], str], list[tuple[str, int]]] = {}
    for dec_idx, (raw_b, chosen) in enumerate(decisions):
        if chosen is None:
            continue
        target_proj, _collab = chosen
        gk = (target_proj, _bot_key(str(raw_b.get("name") or "")))
        if collab_group_counts.get(gk, 1) <= 1:
            continue
        sc = _terminal_short_code(raw_b.get("terminal_id"))
        if sc:
            full_tid = str(raw_b.get("terminal_id") or "")
            code_buckets.setdefault((gk, sc), []).append((full_tid, dec_idx))
    for (gk, sc), bucket in code_buckets.items():
        # Sort by full terminal_id so colliding 4-char suffixes remain order-independent.
        bucket.sort(key=lambda pair: (pair[0], pair[1]))
        for rank, (_full_tid, dec_idx) in enumerate(bucket):
            code_ranks[(gk, dec_idx)] = sc if rank == 0 else f"{sc}-{rank + 1}"

    resolved_bots: list[dict[str, Any]] = []
    collab_workers: list[dict[str, Any]] = []
    used_wt_by_group: dict[tuple[str, str], set[str]] = {}
    fallback_seq_by_group: dict[tuple[str, str], int] = {}
    slot_seq_by_group: dict[tuple[str, str], int] = {}

    for dec_idx, (raw_b, chosen) in enumerate(decisions):
        bot_name = str(raw_b.get("name") or "").strip()
        if chosen is None:
            pub: dict[str, Any] = {
                "name": bot_name,
                "project": str(raw_b.get("project") or ""),
                "agent": str(raw_b.get("agent") or ""),
                "role": str(raw_b.get("role") or ""),
                "age_text": str(raw_b.get("age_text") or ""),
            }
            if raw_b.get("stage"):
                pub["stage"] = str(raw_b["stage"])
            if raw_b.get("label"):
                safe_raw_lbl = _sanitize_collab_text(str(raw_b["label"]), limit=40)
                if safe_raw_lbl:
                    pub["label"] = safe_raw_lbl
            resolved_bots.append(pub)
            continue

        target_proj, collab = chosen
        bot_key = _bot_key(bot_name)
        gk = (target_proj, bot_key)
        safe_label = _sanitize_collab_text(collab.label, limit=40)
        safe_bot = _sanitize_collab_text(bot_name, limit=64) or bot_name

        pub_collab: dict[str, Any] = {
            "name": safe_bot,
            "project": target_proj,
            "agent": str(raw_b.get("agent") or ""),
            "role": "collab_bot",
            "age_text": str(raw_b.get("age_text") or ""),
        }
        if collab.stage:
            pub_collab["stage"] = collab.stage
        if safe_label:
            pub_collab["label"] = safe_label
        resolved_bots.append(pub_collab)

        chat_slot = slot_seq_by_group.get(gk, 0) + 1
        slot_seq_by_group[gk] = chat_slot

        base_wt = f"{safe_label}·{safe_bot}" if safe_label else safe_bot
        if collab_group_counts.get(gk, 1) > 1:
            used_set = used_wt_by_group.setdefault(gk, set())
            assigned_code = code_ranks.get((gk, dec_idx))
            if assigned_code:
                cand = f"{base_wt}#{assigned_code}"
                if cand in used_set:
                    dup_idx = 2
                    while f"{cand}-{dup_idx}" in used_set:
                        dup_idx += 1
                    cand = f"{cand}-{dup_idx}"
            else:
                seq = fallback_seq_by_group.get(gk, 0) + 1
                while f"{base_wt}#{seq}" in used_set:
                    seq += 1
                fallback_seq_by_group[gk] = seq
                cand = f"{base_wt}#{seq}"
            used_set.add(cand)
            wt_name = cand
        else:
            wt_name = base_wt

        age_sec = raw_b.get("age_sec")
        if age_sec is None:
            age_sec = _parse_age_sec(raw_b.get("age_text"))

        collab_workers.append(
            {
                "worktree": wt_name,
                "worktree_path": None,
                "branch": "",
                "repo": BOT_HOME_REPO_LABEL,
                "project": target_proj,
                "host": "local",
                "remote": False,
                "owner_bot": config.owner_bot_for(target_proj),
                "agent": str(raw_b.get("agent") or ""),
                "status": "working",
                "stage": collab.stage,
                "age_text": str(raw_b.get("age_text") or ""),
                "age_sec": age_sec,
                "terminal_id": raw_b.get("terminal_id"),
                "pr_num": None,
                "last_asked": str(raw_b.get("last_asked") or ""),
                "role": "collab_bot",
                "bot_name": safe_bot,
                "label": safe_label,
                "_chat_slot": chat_slot,
            }
        )

    return resolved_bots, collab_workers


def _is_dispatch_stage(meta: dict[str, str]) -> bool:
    return (meta.get("stage") or "").strip().lower() in DISPATCH_STAGE_ALIASES


def _project_from_mail_row(
    row: dict[str, Any],
    task_project_map: dict[str, str] | None = None,
    *,
    config: FactoryConfig,
) -> str:
    scope = str(row.get("scope") or "").strip()
    if scope.lower().startswith("project:"):
        raw_proj = scope.split(":", 1)[1].strip()
        if raw_proj:
            return config.norm_project(raw_proj)
    tid = str(row.get("task_id") or "").strip()
    if tid and task_project_map and tid in task_project_map:
        return task_project_map[tid]
    to_low = str(row.get("to_agent") or "").strip().lower()
    sre_backup = config.sre.backup_bot.strip().lower()
    sre_recipients = {a for a in (config.sre.primary_agent.strip().lower(), sre_backup) if a}
    sre_host = config.sre_host().strip().lower()
    if sre_host and sre_backup:
        sre_recipients.update({f"{sre_host}:{sre_backup}", f"{sre_host}:{_bot_key(sre_backup)}"})
    if to_low in sre_recipients:
        return config.sre.project
    bot_key = to_low
    for host in config.remote_hosts():
        host_prefix = f"{host.lower()}:"
        if bot_key.startswith(host_prefix):
            bot_key = bot_key[len(host_prefix) :].strip()
            break
    bot_key = _bare_agent(bot_key)
    owned = _bot_to_project(config).get(bot_key)
    if owned:
        return owned
    if bot_key in _ops_bot_names(config):
        return config.ops_project
    return ""


def _collect_recent_dispatches(
    hub_db: Path,
    *,
    now: int,
    task_project_map: dict[str, str] | None = None,
    window_sec: int = DISPATCH_MAIL_WINDOW_SEC,
    limit: int = 5,
    config: FactoryConfig,
) -> list[dict[str, Any]]:
    """Collect recent real dispatcher mail rows as metadata ONLY (zero body/subject/secrets)."""
    cutoff = int(now) - max(0, int(window_sec))
    max_items = max(0, int(limit))
    senders = list(config.dispatcher_agents())
    if max_items == 0 or not senders:
        return []
    sender_marks = ", ".join("?" for _ in senders)
    def _read_dispatches(hconn: sqlite3.Connection) -> tuple[list[dict[str, Any]], bool]:
        cols = {r[1] for r in hconn.execute("PRAGMA table_info(mailbox)").fetchall()}
        if not cols:
            return [], False
        has_kind = "kind" in cols
        kind_sql = ", kind" if has_kind else ""
        fetched = hconn.execute(
            f"""
            SELECT id, from_agent, to_agent, subject, task_id, scope, status, dedupe_key, created_at{kind_sql}
            FROM mailbox
            WHERE created_at >= ?
              AND LOWER(TRIM(from_agent)) IN ({sender_marks})
            ORDER BY created_at DESC, rowid DESC
            LIMIT 50
            """,
            (cutoff, *senders),
        ).fetchall()
        return [dict(r) for r in fetched], has_kind

    rows, has_kind = hub_store.query_hub_readonly(
        hub_db,
        _read_dispatches,
        default=([], False),
        config=config,
    )

    recent: list[dict[str, Any]] = []
    for rd in rows:
        raw_kind = str(rd.get("kind") or "").strip().lower() if has_kind else ""
        if raw_kind:
            if raw_kind not in DISPATCH_MAIL_KINDS:
                continue
        else:
            subj = str(rd.get("subject") or "").strip()
            dedupe = str(rd.get("dedupe_key") or "").strip().lower()
            if not subj or DISPATCH_ALERT_SUBJECT_RE.search(subj) or dedupe.startswith(("al_", "alert:")):
                continue
        recent.append(
            {
                "id": str(rd["id"]),
                "from_agent": str(rd["from_agent"]),
                "to_agent": str(rd["to_agent"]),
                "project": _project_from_mail_row(rd, task_project_map=task_project_map, config=config),
                "status": str(rd["status"]),
                "created_at": int(rd["created_at"]),
            }
        )
        if len(recent) >= max_items:
            break
    return recent


def _build_dispatcher_status(
    *,
    active_bots: list[dict[str, Any]],
    open_tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    hub_db: Path,
    now: int,
    task_project_map: dict[str, str] | None = None,
    config: FactoryConfig,
) -> dict[str, Any]:
    """Synthesize dispatcher_status from real signals only (a working dispatcher bot, dispatch-stage tasks, recent dispatch mail)."""
    working_dispatchers = [
        b
        for b in active_bots
        if b.get("role") == "dispatcher" and b.get("status", "working") == "working"
    ]
    bot_working = bool(working_dispatchers)
    bot_name = str(working_dispatchers[0].get("name") or "") if working_dispatchers else ""

    dispatch_candidates = [
        t
        for t in open_tasks
        if t.get("state") in DISPATCH_OPEN_STATES and _is_dispatch_stage(task_meta.get(t["id"], {}))
    ]
    dispatch_candidates.sort(
        key=lambda t: (
            0 if t.get("state") == "running" else 1 if t.get("state") == "ready" else 2,
            int(t.get("priority") if t.get("priority") is not None else 2),
            -int(t.get("last_at") or 0),
            str(t.get("id") or ""),
        )
    )
    active_dispatch_tasks = [
        {
            "id": str(t["id"]),
            "project": config.norm_project(t.get("project")),
            "title": str(t.get("title") or ""),
            "state": str(t.get("state") or ""),
        }
        for t in dispatch_candidates[:10]
    ]

    recent_dispatches = _collect_recent_dispatches(
        hub_db,
        now=now,
        task_project_map=task_project_map,
        config=config,
    )

    return {
        "active": bool(bot_working or active_dispatch_tasks),
        "bot_working": bot_working,
        "bot_name": bot_name,
        "active_dispatch_tasks": active_dispatch_tasks,
        "recent_dispatches": recent_dispatches,
    }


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


def parse_worktree_ps_full(
    text: str,
    *,
    config: FactoryConfig,
    remote_host: str = "",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], bool]:
    """Parse ``worktree ps`` output into ``(worker_records, active_bots, remote_hub_online)``.

    ``active_bots`` are the bots with an agent working in their home folder. When ``[sre] backup_bot``
    is configured, its remote home folder and remote deploy worktrees are reported as SRE workers.
    """
    target_remote = (remote_host or config.remote_host or "").strip()
    sre_bot = config.sre.backup_bot.strip()
    sre_name = _bot_key(sre_bot).upper()
    sre_host = config.sre_host().strip() or target_remote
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
                "branch": "",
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
            branch_rest = stripped[len("branch ") :].strip()
            branch_head = branch_rest.split("·", 1)[0].strip()
            cur["branch"] = branch_head.split()[0] if branch_head else ""
            m_pr = PR_REF_RE.search(stripped) or BRANCH_PR_RE.search(stripped)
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
    active_bots: list[dict[str, Any]] = []
    for blk in blocks:
        repo = blk["repo"]
        extra = blk["extra"]
        host = blk["host"]
        is_remote = is_remote_host(host, target_remote)
        if repo == BOT_HOME_REPO_LABEL or extra.startswith("home of bot "):
            m_home = re.search(r"home of bot\s+(\S+)", extra)
            bot_name = m_home.group(1).strip() if m_home else blk["worktree"]
            bot_project, bot_role = _classify_bot(bot_name, config)
            is_remote_sre_bot = bool(sre_name) and is_remote and (
                bot_name.upper().startswith(sre_name)
                or blk["worktree"].upper().startswith(sre_name)
                or bool(DEPLOY_WT_RE.search(blk["worktree"]))
            )
            for ag in blk["agents"]:
                if ag["status"] == "working":
                    bot_age_sec = _parse_age_sec(ag["age_text"])
                    bot_entry: dict[str, Any] = {
                        "name": bot_name,
                        "project": config.sre.project if is_remote_sre_bot else bot_project,
                        "agent": ag["agent"],
                        "role": bot_role,
                        "age_text": ag["age_text"],
                        "age_sec": bot_age_sec,
                        "terminal_id": ag["terminal_id"],
                        "last_asked": ag["last_asked"],
                    }
                    if bot_role == "dispatcher":
                        bot_entry["stage"] = "dispatch"
                    active_bots.append(bot_entry)
                    if is_remote_sre_bot:
                        pr_num = blk["branch_pr"]
                        if pr_num is None:
                            m_pr = PR_REF_RE.search(ag["last_asked"]) or PULL_URL_RE.search(ag["last_asked"])
                            if m_pr:
                                pr_num = int(m_pr.group(1))
                        wt_label = (
                            f"{sre_host}:{sre_bot}"
                            if bot_name.upper() == sre_name or blk["worktree"].upper() == sre_name
                            else blk["worktree"]
                        )
                        workers.append(
                            {
                                "worktree": wt_label,
                                "worktree_path": blk["worktree_path"],
                                "branch": blk["branch"],
                                "repo": repo,
                                "project": config.sre.project,
                                "host": sre_host,
                                "remote": True,
                                "owner_bot": sre_bot,
                                "runner": config.sre.backup_runner,
                                "agent": ag["agent"],
                                "status": "working",
                                "stage": "deploy",
                                "age_text": ag["age_text"],
                                "age_sec": bot_age_sec,
                                "terminal_id": ag["terminal_id"],
                                "pr_num": pr_num,
                                "last_asked": ag["last_asked"],
                            }
                        )
            continue

        project = config.norm_project(repo)
        m_bot = re.search(r"under bot\s+(\S+)", extra)
        owner_bot = f"bot:{m_bot.group(1)}" if m_bot else config.owner_bot_for(project)
        is_remote_sre_wt = bool(sre_name) and is_remote and (
            blk["worktree"].upper().startswith(sre_name)
            or bool(DEPLOY_WT_RE.search(blk["worktree"]))
            or owner_bot == sre_bot
        )
        if is_remote_sre_wt:
            if config.project_config(repo) is None or project == config.ops_project:
                project = config.sre.project
            if not m_bot or m_bot.group(1).upper().startswith(sre_name):
                owner_bot = sre_bot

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
                m_pr = PR_REF_RE.search(ag["last_asked"]) or PULL_URL_RE.search(ag["last_asked"])
                if m_pr:
                    pr_num = int(m_pr.group(1))
            if pr_num is None:
                pr_num = _extract_worktree_pr(blk["worktree"])
            inferred_stage = infer_worker_stage(blk["worktree"], ag["last_asked"], default="")
            if is_remote_sre_wt and not inferred_stage:
                inferred_stage = "deploy"
            worker_rec: dict[str, Any] = {
                "worktree": blk["worktree"],
                "worktree_path": blk["worktree_path"],
                "branch": blk["branch"],
                "repo": repo,
                "project": project,
                "host": host,
                "remote": is_remote,
                "owner_bot": owner_bot,
                "agent": ag["agent"],
                "status": ag["status"],
                "stage": inferred_stage,
                "age_text": ag["age_text"],
                "age_sec": _parse_age_sec(ag["age_text"]),
                "terminal_id": ag["terminal_id"],
                "pr_num": pr_num,
                "last_asked": ag["last_asked"],
            }
            if is_remote_sre_wt:
                worker_rec["runner"] = config.sre.backup_runner
            workers.append(worker_rec)

    return workers, active_bots, remote_online


def parse_worktree_ps(
    text: str,
    *,
    config: FactoryConfig,
    remote_host: str = "",
) -> tuple[list[dict[str, Any]], bool]:
    """Parse ``worktree ps`` output into ``(worker_records, remote_hub_online)``."""
    workers, _active_bots, remote_online = parse_worktree_ps_full(text, config=config, remote_host=remote_host)
    return workers, remote_online


def fetch_runner_ps(ps_file: str | None, *, config: FactoryConfig) -> tuple[str, bool]:
    if ps_file:
        return Path(ps_file).read_text(encoding="utf-8"), True
    runner_bin = hub_store.resolve_runner_cli(config)
    if not runner_bin:
        print(f"{PROG} warning: runner binary not found", file=sys.stderr)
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
            print(f"{PROG} warning: runner worktree ps failed: {err}", file=sys.stderr)
            return "", False
        return proc.stdout, True
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"{PROG} warning: runner worktree ps error: {exc}", file=sys.stderr)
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


def _match_workers_to_tasks_all(
    tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    unmet_map: dict[str, list[str]],
    working_workers: list[dict[str, Any]],
    *,
    config: FactoryConfig,
) -> tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """Deterministically match active working workers to open tasks across Priorities 1 -> 2 -> 3.

    Pass 1 assigns distinct primary workers 1-to-1 across tasks so multiple open tasks each get
    coverage. Pass 2 attaches any remaining parallel workers (e.g. multiple reviewers on the same
    project/task) to matching eligible tasks so highest live_stage is accurately reflected.
    """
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
    tid_ordered_tasks = sorted(
        eligible_tasks,
        key=lambda t: (0 if t["state"] in ("running", "review") else 1, -len(t["id"]), -int(t.get("last_at") or 0)),
    )

    def worker_allows_task(w: dict[str, Any], t: dict[str, Any]) -> bool:
        """Collab bots match strictly inside their attributed project; regular git workers keep cross-repo match."""
        if w.get("role") == "collab_bot":
            w_proj = w.get("project")
            return bool(w_proj) and config.norm_project(t["project"]) == w_proj
        return True

    # Priority 0: explicit task_id binding (cross-repo for git worktrees; project-scoped for collab_bot)
    for wi, w in enumerate(working_workers):
        if wi in used_workers:
            continue
        w_tid = (w.get("task_id") or "").strip()
        if not w_tid:
            continue
        w_tid_low = w_tid.lower()
        for t in tid_ordered_tasks:
            tid = t["id"]
            if tid not in matched and tid.lower() == w_tid_low and worker_allows_task(w, t):
                matched[tid] = w
                used_workers.add(wi)
                break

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

    # Priority 2a: strict word-boundary task_id in worker worktree, branch, or last_asked
    # (cross-repo for regular git worktrees; strictly project-scoped for collab_bot)
    for wi, w in enumerate(working_workers):
        if wi in used_workers:
            continue
        sources = (
            w.get("worktree") or "",
            w.get("branch") or "",
            w.get("last_asked") or "",
        )
        for t in tid_ordered_tasks:
            tid = t["id"]
            if tid in matched or not worker_allows_task(w, t):
                continue
            if any(_text_contains_task_id(src, tid) for src in sources):
                matched[tid] = w
                used_workers.add(wi)
                break

    # Priority 2b: item:<N> in worker last_asked (same project, running/review only to avoid shared-item stealing)
    for wi, w in enumerate(working_workers):
        if wi in used_workers:
            continue
        asked = w.get("last_asked") or ""
        w_proj = w.get("project")
        for t in eligible_tasks:
            tid = t["id"]
            if tid in matched or t["state"] not in ("running", "review") or not worker_allows_task(w, t):
                continue
            item_num = task_meta[tid].get("item")
            if not item_num:
                continue
            if w_proj and config.norm_project(t["project"]) != w_proj:
                continue
            if _asked_matches_item(asked, item_num):
                matched[tid] = w
                used_workers.add(wi)
                break

    # H1: Before Priority 3 fallback, attach remaining collab_bot workers that explicitly target a task
    # (task_id or item:<N>) to that target task (even if already matched), so they never spill onto
    # an unattended sibling task in Priority 3.
    extra_attached: dict[str, list[dict[str, Any]]] = {}
    skip_fallback_workers: set[int] = set()
    for wi, w in enumerate(working_workers):
        if wi in used_workers or w.get("role") != "collab_bot":
            continue
        asked = w.get("last_asked") or ""
        sources = (w.get("worktree") or "", w.get("branch") or "", asked)
        explicit_tid: str | None = None
        for t in tid_ordered_tasks:
            if not worker_allows_task(w, t):
                continue
            if any(_text_contains_task_id(src, t["id"]) for src in sources):
                explicit_tid = t["id"]
                break
        if explicit_tid is None:
            for t in eligible_tasks:
                if t["state"] not in ("running", "review") or not worker_allows_task(w, t):
                    continue
                item_num = task_meta[t["id"]].get("item")
                if item_num and _asked_matches_item(asked, item_num):
                    explicit_tid = t["id"]
                    break
        if explicit_tid is not None:
            extra_attached.setdefault(explicit_tid, []).append(w)
            used_workers.add(wi)
            continue
        # If the collab worker explicitly names an ineligible open task in its project (e.g. waiting/paused),
        # keep it out of Priority 3 fallback so it does not falsely claim another task.
        for t in tasks:
            if not worker_allows_task(w, t):
                continue
            tid = t["id"]
            item_num = task_meta.get(tid, {}).get("item")
            if any(_text_contains_task_id(src, tid) for src in sources) or (
                item_num and _asked_matches_item(asked, item_num)
            ):
                skip_fallback_workers.add(wi)
                break

    # Priority 3: worker project matches task project & task in ('running', 'review')
    for wi, w in enumerate(working_workers):
        if wi in used_workers or wi in skip_fallback_workers or not w.get("project"):
            continue
        w_proj = w["project"]
        w_stage = w.get("stage") or infer_worker_stage(w.get("worktree") or "", w.get("last_asked") or "")
        w_stage_norm = (w_stage or "").strip().lower()
        is_rev = w_stage_norm == "review"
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
        candidates.sort(
            key=lambda t, pref=preferred, ws=w_stage_norm: (
                0 if (ws and (task_meta.get(t["id"], {}).get("stage") or "").strip().lower() == ws) else 1,
                0 if t["state"] == pref else 1,
                -int(t.get("last_at") or 0),
            )
        )
        best = candidates[0]
        matched[best["id"]] = w
        used_workers.add(wi)

    # Pass 2: attach any remaining parallel working workers to matching eligible tasks
    task_workers: dict[str, list[dict[str, Any]]] = {
        tid: [w, *extra_attached.get(tid, [])] for tid, w in matched.items()
    }
    for wi, w in enumerate(working_workers):
        if wi in used_workers or wi in skip_fallback_workers:
            continue
        attached_tid: str | None = None
        w_tid = (w.get("task_id") or "").strip()
        if w_tid:
            w_tid_low = w_tid.lower()
            for t in tid_ordered_tasks:
                if t["id"].lower() == w_tid_low and worker_allows_task(w, t):
                    attached_tid = t["id"]
                    break
        if attached_tid is None and w.get("pr_num") is not None:
            w_pr = str(w["pr_num"])
            for t in eligible_tasks:
                tid = t["id"]
                t_pr = _extract_task_pr(t, task_meta[tid])
                if t_pr == w_pr and (not w.get("project") or config.norm_project(t["project"]) == w["project"]):
                    attached_tid = tid
                    break
        if attached_tid is None:
            sources = (
                w.get("worktree") or "",
                w.get("branch") or "",
                w.get("last_asked") or "",
            )
            for t in tid_ordered_tasks:
                tid = t["id"]
                if not worker_allows_task(w, t):
                    continue
                if any(_text_contains_task_id(src, tid) for src in sources):
                    attached_tid = tid
                    break
        if attached_tid is None:
            asked = w.get("last_asked") or ""
            w_proj = w.get("project")
            for t in eligible_tasks:
                tid = t["id"]
                if t["state"] not in ("running", "review") or not worker_allows_task(w, t):
                    continue
                item_num = task_meta[tid].get("item")
                if not item_num:
                    continue
                if w_proj and config.norm_project(t["project"]) != w_proj:
                    continue
                if _asked_matches_item(asked, item_num):
                    attached_tid = tid
                    break
        if attached_tid is None and w.get("project"):
            w_proj = w["project"]
            w_stage = w.get("stage") or infer_worker_stage(w.get("worktree") or "", w.get("last_asked") or "")
            w_stage_norm = (w_stage or "").strip().lower()
            is_rev = w_stage_norm == "review"
            candidates = [
                t
                for t in eligible_tasks
                if config.norm_project(t["project"]) == w_proj
                and t["state"] in ("running", "review")
            ]
            if candidates:
                preferred = "review" if is_rev else "running"
                candidates.sort(
                    key=lambda t, pref=preferred, ws=w_stage_norm: (
                        0 if (ws and (task_meta.get(t["id"], {}).get("stage") or "").strip().lower() == ws) else 1,
                        0 if t["state"] == pref else 1,
                        -int(t.get("last_at") or 0),
                    )
                )
                attached_tid = candidates[0]["id"]
        if attached_tid is not None:
            task_workers.setdefault(attached_tid, []).append(w)
            used_workers.add(wi)

    return matched, task_workers


def _match_workers_to_tasks(
    tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    unmet_map: dict[str, list[str]],
    working_workers: list[dict[str, Any]],
    *,
    config: FactoryConfig,
) -> dict[str, dict[str, Any]]:
    """Primary matched worker per task (see ``_match_workers_to_tasks_all`` for parallel workers)."""
    matched, _ = _match_workers_to_tasks_all(tasks, task_meta, unmet_map, working_workers, config=config)
    return matched


def _norm_session_identity(harness: str, raw_sid: str) -> tuple[str, str]:
    """Normalize `(harness, raw_sid)` into canonical `(norm_harness, bare_sid)`.

    Strips a leading `<harness>:` prefix when present (or splits `<harness>:<id>` when `harness`
    is empty) so `("claude", "s1")` and `("claude", "claude:s1")` map to the same `("claude", "s1")`.
    """
    h = (harness or "").strip().lower()
    sid = (raw_sid or "").strip().lower()
    if not sid:
        return h, ""
    if h:
        pref = f"{h}:"
        if sid.startswith(pref):
            sid = sid[len(pref) :].strip()
    elif ":" in sid:
        prefix, _, rest = sid.partition(":")
        if prefix.strip() and rest.strip():
            h, sid = prefix.strip(), rest.strip()
    return h, sid


def _collect_headless_live_signals(
    tconn: sqlite3.Connection,
    *,
    now: int,
    ttl_sec: int,
    session_prefix: str,
) -> dict[str, dict[str, Any]]:
    """Collect strictly-validated headless CLI liveness per task_id from harness_session & hook_delivery.

    Gracefully tolerates missing tables or columns in older fixture DBs. Never counts stale,
    idle/closed/completed/blocked/lost, ended, expired-lease, rejected, ignored, or superseded
    sessions or events as live. Identified sessions are reconciled strictly by normalized
    `(harness, bare_sid)` so stopping session B never hides an independent active session A on
    the same task; task-wide fallback applies strictly to unidentified rows.
    """
    signals: dict[str, dict[str, Any]] = {}
    cutoff = int(now) - max(0, int(ttl_sec))

    tables = {
        str(r[0])
        for r in tconn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }

    veto_by_session: dict[tuple[str, str], tuple[int, bool]] = {}
    veto_by_task: dict[str, int] = {}
    hd_veto_by_session: dict[tuple[str, str], int] = {}
    hd_veto_by_task: dict[str, int] = {}
    inferred_sessions: set[tuple[str, str]] = set()
    hs_candidates: list[dict[str, Any]] = []

    def _record_veto_session(ident: tuple[str, str], ts_val: int, is_ended: bool) -> None:
        if not ident[1]:
            return
        prev = veto_by_session.get(ident)
        if prev is None:
            veto_by_session[ident] = (ts_val, is_ended)
        else:
            veto_by_session[ident] = (max(prev[0], ts_val), prev[1] or is_ended)

    def _record_hd_veto_session(ident: tuple[str, str], ts_val: int) -> None:
        if not ident[1]:
            return
        prev = hd_veto_by_session.get(ident)
        if prev is None or ts_val > prev:
            hd_veto_by_session[ident] = ts_val

    def _record_signal(
        tid: str,
        seen_at: int,
        live_worker: str,
        live_stage: str,
        source: str,
        *,
        explicit_task: bool = True,
    ) -> None:
        prev = signals.get(tid)
        if prev is None:
            signals[tid] = {
                "task_id": tid,
                "seen_at": int(seen_at),
                "live_worker": live_worker[:128],
                "live_stage": live_stage,
                "source": source,
                "explicit_task": bool(explicit_task),
            }
            return
        merged_explicit = bool(prev.get("explicit_task")) or bool(explicit_task)
        if seen_at > int(prev["seen_at"]):
            signals[tid] = {
                "task_id": tid,
                "seen_at": int(seen_at),
                "live_worker": live_worker[:128],
                "live_stage": live_stage,
                "source": source,
                "explicit_task": merged_explicit,
            }
        elif merged_explicit and not prev.get("explicit_task"):
            prev["explicit_task"] = True

    if "harness_session" in tables:
        hs_cols = {str(r[1]) for r in tconn.execute("PRAGMA table_info(harness_session)").fetchall()}
        if {"session_key", "task_id", "state", "last_seen_at"} <= hs_cols:
            select_cols = ["session_key", "task_id", "state", "last_seen_at"]
            for opt in (
                "harness",
                "role",
                "substrate",
                "handle",
                "worktree_path",
                "external_session_id",
                "lease_until",
                "ended_at",
            ):
                if opt in hs_cols:
                    select_cols.append(opt)
            try:
                hs_rows = tconn.execute(f"SELECT {', '.join(select_cols)} FROM harness_session").fetchall()
            except sqlite3.Error:
                hs_rows = []

            for row in hs_rows:
                rd = dict(row)
                skey = str(rd.get("session_key") or "").strip()
                tid = str(rd.get("task_id") or "").strip()
                state = str(rd.get("state") or "").strip().lower()
                harness = str(rd.get("harness") or "").strip()
                substrate = str(rd.get("substrate") or "").strip().lower()
                ext_sid = str(rd.get("external_session_id") or "").strip()
                last_seen_raw = rd.get("last_seen_at")
                ended_raw = rd.get("ended_at")
                lease_raw = rd.get("lease_until")

                last_seen = int(last_seen_raw) if last_seen_raw is not None else 0
                ended_at = int(ended_raw) if ended_raw is not None else None
                lease_until = int(lease_raw) if lease_raw is not None else None

                hs_identities: list[tuple[str, str]] = []
                for raw_id in (skey, ext_sid):
                    ident = _norm_session_identity(harness, raw_id)
                    if ident[1] and ident not in hs_identities:
                        hs_identities.append(ident)

                is_inferred = substrate == "hook_inferred"
                if is_inferred:
                    for ident in hs_identities:
                        inferred_sessions.add(ident)

                is_non_active = (state != "active") or (ended_at is not None)
                is_lease_expired = lease_until is not None and lease_until < int(now)

                if is_non_active or is_lease_expired:
                    veto_ts = max(ended_at if ended_at is not None else 0, last_seen)
                    is_ended = ended_at is not None or state in ("completed", "closed", "lost")
                    for ident in hs_identities:
                        _record_veto_session(ident, veto_ts, is_ended)
                    if tid:
                        prev_t = veto_by_task.get(tid)
                        if prev_t is None or veto_ts > prev_t:
                            veto_by_task[tid] = veto_ts
                    continue

                if _is_sensor_session_row(skey, substrate, session_prefix):
                    continue
                if not tid or last_seen_raw is None or last_seen < cutoff:
                    continue

                handle = str(rd.get("handle") or "").strip()
                wt_path = str(rd.get("worktree_path") or "").strip()
                wt_name = Path(wt_path).name if wt_path else ""
                live_worker = handle or wt_name or skey or harness or "headless"
                live_stage = _normalize_headless_stage(rd.get("role"))
                if not live_stage and (handle or wt_name):
                    live_stage = infer_worker_stage(handle or wt_name)
                hs_candidates.append(
                    {
                        "task_id": tid,
                        "identities": hs_identities,
                        "last_seen_at": last_seen,
                        "live_worker": live_worker,
                        "live_stage": live_stage,
                        "explicit_task": not is_inferred,
                    }
                )

    if "hook_delivery" in tables:
        hd_cols = {str(r[1]) for r in tconn.execute("PRAGMA table_info(hook_delivery)").fetchall()}
        if {"harness", "canonical_event", "task_id", "status"} <= hd_cols and (
            "occurred_at" in hd_cols or "seen_at" in hd_cols
        ):
            ts_expr = (
                "COALESCE(occurred_at, seen_at, 0)"
                if ("occurred_at" in hd_cols and "seen_at" in hd_cols)
                else ("COALESCE(occurred_at, 0)" if "occurred_at" in hd_cols else "COALESCE(seen_at, 0)")
            )
            order_tie = "id DESC" if "id" in hd_cols else "rowid DESC"
            select_cols = ["harness", "canonical_event", "task_id", f"{ts_expr} AS event_ts"]
            for opt in ("external_session_id", "detail_code", "raw_event"):
                if opt in hd_cols:
                    select_cols.append(opt)
            try:
                hd_rows = tconn.execute(
                    f"SELECT {', '.join(select_cols)} FROM hook_delivery "
                    f"WHERE status = 'applied' "
                    f"ORDER BY event_ts DESC, {order_tie}"
                ).fetchall()
            except sqlite3.Error:
                hd_rows = []

            seen_groups: set[tuple[str, str, str]] = set()
            for row in hd_rows:
                rd = dict(row)
                harness = str(rd.get("harness") or "").strip()
                ext_sid = str(rd.get("external_session_id") or "").strip()
                tid = str(rd.get("task_id") or "").strip()
                ev = str(rd.get("canonical_event") or "").strip().lower()
                event_ts = int(rd.get("event_ts") or 0)

                norm_harness, bare_sid = _norm_session_identity(harness, ext_sid)
                if bare_sid:
                    group_key = ("sid", norm_harness, bare_sid)
                elif tid:
                    group_key = ("task", norm_harness, tid)
                else:
                    continue

                if group_key in seen_groups:
                    continue
                seen_groups.add(group_key)

                if ev not in HEADLESS_ACTIVE_HOOK_EVENTS:
                    # Latest applied hook event for this session (or unidentified task) is terminal/idle/wait:
                    # identified sessions veto ONLY their own normalized (harness, bare_sid), never sibling sessions.
                    if bare_sid:
                        _record_hd_veto_session((norm_harness, bare_sid), event_ts)
                    elif tid:
                        prev_hd_t = hd_veto_by_task.get(tid)
                        if prev_hd_t is None or event_ts > prev_hd_t:
                            hd_veto_by_task[tid] = event_ts
                    continue

                if not tid or event_ts < cutoff:
                    continue

                vetoed = False
                if bare_sid:
                    v_info = veto_by_session.get((norm_harness, bare_sid))
                    if v_info is not None:
                        v_ts, v_ended = v_info
                        if v_ts >= event_ts or v_ended:
                            vetoed = True
                else:
                    task_v_ts = veto_by_task.get(tid)
                    if task_v_ts is not None and task_v_ts >= event_ts:
                        vetoed = True
                if vetoed:
                    continue

                detail = str(rd.get("detail_code") or "").strip()
                d_stage = detail.rpartition(":")[2] if ":" in detail else ""
                live_stage = _normalize_headless_stage(d_stage)
                if bare_sid:
                    live_worker = f"{norm_harness}:{bare_sid}" if norm_harness else bare_sid
                else:
                    live_worker = f"{norm_harness}:hook" if norm_harness else "headless:hook"
                is_explicit_hd = not (bool(bare_sid) and (norm_harness, bare_sid) in inferred_sessions)
                _record_signal(
                    tid,
                    event_ts,
                    live_worker,
                    live_stage,
                    "hook_delivery",
                    explicit_task=is_explicit_hd,
                )

    for cand in hs_candidates:
        tid = cand["task_id"]
        last_seen = int(cand["last_seen_at"])
        identities: list[tuple[str, str]] = cand["identities"]

        if identities:
            vetoed_by_hd = any(
                (hd_veto_by_session.get(ident) is not None and hd_veto_by_session[ident] >= last_seen)
                for ident in identities
            )
        else:
            hd_task_ts = hd_veto_by_task.get(tid)
            vetoed_by_hd = hd_task_ts is not None and hd_task_ts >= last_seen
        if vetoed_by_hd:
            continue

        _record_signal(
            tid,
            last_seen,
            cand["live_worker"],
            cand["live_stage"],
            "harness_session",
            explicit_task=bool(cand.get("explicit_task", True)),
        )

    return signals


def _upsert_harness_session(
    conn: sqlite3.Connection,
    *,
    session_key: str,
    task_id: str,
    worker: dict[str, Any],
    now: int,
    default_harness: str = "runner",
) -> None:
    harness = (worker.get("agent") or default_harness)[:64]
    wt_path = (worker.get("worktree_path") or "").strip()[:1024] or None
    ext_id = (worker.get("terminal_id") or "").strip()[:256] or None
    hs_cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(harness_session)").fetchall()}
    if "substrate" in hs_cols:
        conn.execute(
            """
            INSERT INTO harness_session (
              session_key, task_id, harness, substrate, external_session_id, worktree_path,
              state, started_at, last_seen_at, ended_at
            ) VALUES (?, ?, ?, 'sense', ?, ?, 'active', ?, ?, NULL)
            ON CONFLICT(session_key) DO UPDATE SET
              task_id = excluded.task_id,
              harness = excluded.harness,
              substrate = 'sense',
              external_session_id = COALESCE(excluded.external_session_id, harness_session.external_session_id),
              worktree_path = COALESCE(excluded.worktree_path, harness_session.worktree_path),
              state = 'active',
              last_seen_at = excluded.last_seen_at,
              ended_at = NULL
            """,
            (session_key[:128], task_id, harness, ext_id, wt_path, now, now),
        )
    else:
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


# A wrapper that already owns an alerting channel installs a function here; it then replaces the
# built-in escalation mail. Called with keywords hub_db, alerts_dir (the --alerts-dir value or None),
# task_id, project, stall_reason, title, nudge_count, owner_bot, now and config.
ESCALATION_HOOK: Callable[..., dict[str, Any]] | None = None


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
    owner_bot: str | None = None,
    effective_model_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Send durable escalation mail to coordinator and persist a deduped alert JSON."""
    subject = f"[tt-sense escalation] [{project}] repeated stall ({stall_reason}): {task_id}"
    body = (
        f"Task {task_id} ({title}) hit {stall_reason} on nudge #{nudge_count} after notifying "
        f"{owner_bot or config.owner_bot_for(project)}. Escalating to {config.escalation_bot}."
    )
    if effective_model_config:
        body = model_dispatch.inject_model_context_into_body(
            body, {"task_id": task_id, "effective_model_config": effective_model_config})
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


def _parse_sre_priority(raw: Any) -> int:
    s = str(raw if raw is not None else "P2").strip().upper().removeprefix("P")
    if s in ("0", "1", "2", "3"):
        return int(s)
    return 2


def _task_has_column(tconn: sqlite3.Connection, col_name: str) -> bool:
    cols = {r[1] for r in tconn.execute("PRAGMA table_info(task)").fetchall()}
    return col_name in cols


def _insert_sre_task_row(
    tconn: sqlite3.Connection,
    *,
    has_segment: bool,
    task_id: str,
    project: str,
    title: str,
    state: str,
    next_action: str,
    last_action: str,
    now_ts: int,
    handoff_ref: str,
    runner_col: str,
    priority: int,
) -> None:
    if has_segment:
        tconn.execute(
            """
            INSERT INTO task (
              id, project, title, state, driver, term, run_id, rev,
              wait_for, next_action, last_action, last_at, check_at,
              handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev, segment
            ) VALUES (?, ?, ?, ?, 'harness', NULL, NULL, 1, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0, 'ship')
            """,
            (
                task_id,
                project,
                title,
                state,
                next_action,
                last_action,
                now_ts,
                now_ts + 86400,
                handoff_ref or None,
                runner_col,
                priority,
                float(now_ts),
            ),
        )
    else:
        tconn.execute(
            """
            INSERT INTO task (
              id, project, title, state, driver, term, run_id, rev,
              wait_for, next_action, last_action, last_at, check_at,
              handoff_ref, baseline, runner, priority, sort_key, paused, paused_at, ui_rev
            ) VALUES (?, ?, ?, ?, 'harness', NULL, NULL, 1, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, NULL, 0)
            """,
            (
                task_id,
                project,
                title,
                state,
                next_action,
                last_action,
                now_ts,
                now_ts + 86400,
                handoff_ref or None,
                runner_col,
                priority,
                float(now_ts),
            ),
        )


def ingest_sre_mail_events(
    tt_db_path: Path | str,
    hub_db_path: Path | str,
    now_ts: int | None = None,
    *,
    config: FactoryConfig | None = None,
) -> int:
    """Ingest pending/claimed SRE task events (mail to ``[sre] event_recipient``) into tasks.sqlite3.

    Every event passes the confidential red line before the ledger is touched; a refused one is
    acknowledged as rejected and never written.
    """
    cfg = config if config is not None else cfg_mod.load_config()
    ts = int(time.time()) if now_ts is None else int(now_ts)
    sre_project = cfg.sre.project
    default_runner = sre_events.default_sre_runner(cfg)
    default_host = cfg.sre_host()
    with hub_store.connect_hub(hub_db_path, config=cfg) as hconn:
        rows = [
            dict(r)
            for r in hconn.execute(
                """
                SELECT * FROM mailbox
                WHERE to_agent = ? AND status IN ('pending', 'claimed')
                ORDER BY created_at ASC, rowid ASC
                """,
                (cfg.sre.event_recipient,),
            ).fetchall()
        ]
    if not rows:
        return 0

    ingested_count = 0
    for m in rows:
        body_raw = str(m.get("body") or "")
        ev = sre_events.parse_sre_task_event(body_raw, config=cfg)

        # Hard red-line guard BEFORE ever touching tasks.sqlite3
        raw_redline = sre_events.check_sre_redline(
            project=ev["project"] if ev else None,
            scope=m.get("scope"),
            task_id=(ev["task_id"] if ev and ev.get("task_id") else m.get("task_id")),
            texts=(
                m.get("from_agent"),
                m.get("subject"),
                body_raw,
                m.get("contract_path"),
                ev["title"] if ev else None,
                ev["note"] if ev else None,
                ev["sha"] if ev else None,
            ),
            config=cfg,
        )
        if raw_redline or cfg.is_confidential_scope(m.get("scope")) or hub_store.check_secret_leak(body_raw):
            hub_store.mail_ack(
                hub_db_path,
                config=cfg,
                mail_id=m["id"],
                by="sys:tt-sense",
                note="rejected:redline",
                now=ts,
            )
            continue

        if ev is None:
            continue

        op = ev["op"]
        proj = cfg.norm_project(ev.get("project") or sre_project) or sre_project
        ev_ts = int(ev["ts"]) if ev.get("ts") is not None else int(m.get("created_at") or ts)
        runner = (ev.get("runner") or default_runner).strip() or default_runner
        host = (ev.get("host") or default_host).strip() or default_host
        raw_stage = (ev.get("stage") or "deploy").strip().lower() or "deploy"
        stage = SRE_STAGE_ALIASES.get(raw_stage, raw_stage)
        note = (ev.get("note") or "").strip()
        title = (ev.get("title") or "").strip()
        sha = (ev.get("sha") or "").strip()
        prio = _parse_sre_priority(ev.get("priority"))
        ev_task_id = (ev.get("task_id") or m.get("task_id") or "").strip()

        receipt_note = ""
        applied = False
        with hub_store.connect_tasks(tt_db_path, config=cfg) as tconn:
            has_segment = _task_has_column(tconn, "segment")

            if op == "add":
                eff_task_id = ev_task_id or f"{proj}-sre-{ev_ts:x}"
                existing = tconn.execute("SELECT id FROM task WHERE id = ?", (eff_task_id,)).fetchone()
                if not existing:
                    add_state = ev.get("state") if ev.get("state") in ("ready", "running") else "ready"
                    runner_col = "active" if add_state == "running" else "idle"
                    next_act = (note or messages.text("sense.sre.next.add", cfg.locale))[:120]
                    last_act = f"tt-sre add ({runner}): {note or title or eff_task_id}"[:200]
                    meta = {
                        "stage": stage,
                        "runner": runner,
                        "host": host,
                        "sre_at": str(ev_ts),
                    }
                    _insert_sre_task_row(
                        tconn,
                        has_segment=has_segment,
                        task_id=eff_task_id,
                        project=proj,
                        title=title or eff_task_id,
                        state=add_state,
                        next_action=next_act,
                        last_action=last_act,
                        now_ts=ts,
                        handoff_ref=hub_store.format_meta(meta),
                        runner_col=runner_col,
                        priority=prio,
                    )
                    _insert_tt_event(tconn, eff_task_id, "sre_add", f"{title or eff_task_id} [{hub_store.format_meta(meta)}]", ts)
                tconn.commit()
                receipt_note = f"ingested:{eff_task_id}:add"
                applied = True

            elif op == "start":
                eff_task_id = ev_task_id or f"{proj}-sre-{ev_ts:x}"
                existing = tconn.execute("SELECT * FROM task WHERE id = ?", (eff_task_id,)).fetchone()
                next_act = (note or messages.text("sense.sre.next.start", cfg.locale))[:120]
                last_act = f"tt-sre start ({runner}): {note or title or eff_task_id}"[:200]
                if existing:
                    meta = hub_store.parse_meta(existing["handoff_ref"])
                    meta["stage"] = stage
                    meta["runner"] = runner
                    meta["host"] = host
                    meta["sre_at"] = str(ev_ts)
                    if has_segment:
                        tconn.execute(
                            """
                            UPDATE task
                            SET state = 'running',
                                rev = rev + 1,
                                ui_rev = ui_rev + 1,
                                runner = 'active',
                                paused = 0,
                                paused_at = NULL,
                                wait_for = NULL,
                                next_action = ?,
                                last_action = ?,
                                last_at = ?,
                                check_at = ?,
                                handoff_ref = ?,
                                segment = 'ship'
                            WHERE id = ?
                            """,
                            (next_act, last_act, ts, ts + 86400, hub_store.format_meta(meta), eff_task_id),
                        )
                    else:
                        tconn.execute(
                            """
                            UPDATE task
                            SET state = 'running',
                                rev = rev + 1,
                                ui_rev = ui_rev + 1,
                                runner = 'active',
                                paused = 0,
                                paused_at = NULL,
                                wait_for = NULL,
                                next_action = ?,
                                last_action = ?,
                                last_at = ?,
                                check_at = ?,
                                handoff_ref = ?
                            WHERE id = ?
                            """,
                            (next_act, last_act, ts, ts + 86400, hub_store.format_meta(meta), eff_task_id),
                        )
                    hub_store.retire_open_cards(
                        tconn, eff_task_id, prev_state=existing["state"], new_state="running", now=ts
                    )
                    if existing["state"] == "closed":
                        hub_store.clear_done_milestones(tconn, eff_task_id)
                else:
                    meta = {
                        "stage": stage,
                        "runner": runner,
                        "host": host,
                        "sre_at": str(ev_ts),
                    }
                    _insert_sre_task_row(
                        tconn,
                        has_segment=has_segment,
                        task_id=eff_task_id,
                        project=proj,
                        title=title or eff_task_id,
                        state="running",
                        next_action=next_act,
                        last_action=last_act,
                        now_ts=ts,
                        handoff_ref=hub_store.format_meta(meta),
                        runner_col="active",
                        priority=prio,
                    )
                _insert_tt_event(tconn, eff_task_id, "sre_start", f"{last_act} [{hub_store.format_meta(meta)}]", ts)
                tconn.commit()
                receipt_note = f"ingested:{eff_task_id}:start"
                applied = True

            elif op == "update":
                eff_task_id = ev_task_id
                existing = tconn.execute("SELECT * FROM task WHERE id = ?", (eff_task_id,)).fetchone() if eff_task_id else None
                if not existing:
                    receipt_note = f"skipped:not_found:{eff_task_id or 'empty'}:update"
                else:
                    raw_st = ev.get("state") or ""
                    new_state = raw_st if raw_st in ("ready", "running", "waiting", "blocked") else existing["state"]
                    runner_col = "active" if new_state in ("running", "review") else "idle"
                    meta = hub_store.parse_meta(existing["handoff_ref"])
                    if ev.get("stage"):
                        meta["stage"] = stage
                    meta["runner"] = runner
                    meta["host"] = host
                    meta["sre_at"] = str(ev_ts)
                    new_next = note[:120] if note else existing["next_action"]
                    last_act = f"tt-sre update ({runner}): {note or new_state}"[:200]
                    tconn.execute(
                        """
                        UPDATE task
                        SET state = ?,
                            rev = rev + 1,
                            ui_rev = ui_rev + 1,
                            runner = ?,
                            next_action = ?,
                            last_action = ?,
                            last_at = ?,
                            check_at = ?,
                            handoff_ref = ?
                        WHERE id = ?
                        """,
                        (new_state, runner_col, new_next, last_act, ts, ts + 86400, hub_store.format_meta(meta), eff_task_id),
                    )
                    hub_store.retire_open_cards(
                        tconn, eff_task_id, prev_state=existing["state"], new_state=new_state, now=ts
                    )
                    if existing["state"] == "closed" and new_state != "closed":
                        hub_store.clear_done_milestones(tconn, eff_task_id)
                    _insert_tt_event(
                        tconn,
                        eff_task_id,
                        "sre_update",
                        f"{existing['state']}->{new_state} | {last_act}",
                        ts,
                    )
                    tconn.commit()
                    receipt_note = f"ingested:{eff_task_id}:update"
                    applied = True

            elif op == "block":
                eff_task_id = ev_task_id
                existing = tconn.execute("SELECT * FROM task WHERE id = ?", (eff_task_id,)).fetchone() if eff_task_id else None
                if not existing:
                    receipt_note = f"skipped:not_found:{eff_task_id or 'empty'}:block"
                else:
                    meta = hub_store.parse_meta(existing["handoff_ref"])
                    meta["runner"] = runner
                    meta["host"] = host
                    meta["sre_at"] = str(ev_ts)
                    meta.pop("live_worker", None)
                    meta.pop("live_stage", None)
                    new_next = (note or messages.text("sense.sre.next.block", cfg.locale))[:120]
                    last_act = f"tt-sre block ({runner}): {note or 'blocked'}"[:200]
                    tconn.execute(
                        """
                        UPDATE task
                        SET state = 'blocked',
                            rev = rev + 1,
                            ui_rev = ui_rev + 1,
                            runner = 'idle',
                            wait_for = ?,
                            next_action = ?,
                            last_action = ?,
                            last_at = ?,
                            check_at = ?,
                            handoff_ref = ?
                        WHERE id = ?
                        """,
                        (new_next, new_next, last_act, ts, ts + 86400, hub_store.format_meta(meta), eff_task_id),
                    )
                    hub_store.retire_open_cards(
                        tconn, eff_task_id, prev_state=existing["state"], new_state="blocked", now=ts
                    )
                    _insert_tt_event(tconn, eff_task_id, "sre_block", last_act, ts)
                    tconn.commit()
                    receipt_note = f"ingested:{eff_task_id}:block"
                    applied = True

            elif op == "done":
                eff_task_id = ev_task_id
                existing = tconn.execute("SELECT * FROM task WHERE id = ?", (eff_task_id,)).fetchone() if eff_task_id else None
                if not existing:
                    receipt_note = f"skipped:not_found:{eff_task_id or 'empty'}:done"
                else:
                    meta = hub_store.parse_meta(existing["handoff_ref"])
                    meta["runner"] = runner
                    meta["host"] = host
                    meta["sre_at"] = str(ev_ts)
                    if sha:
                        meta["merge_sha"] = sha
                    meta.pop("live_stage", None)
                    meta.pop("live_state", None)
                    meta.pop("live_worker", None)
                    meta["stall_reason"] = "none"
                    new_next = (note or messages.text("sense.sre.next.done", cfg.locale))[:120]
                    sha_tag = f" ({sha})" if sha else ""
                    last_act = f"tt-sre done ({runner}): {note or 'verified'}{sha_tag}"[:200]
                    tconn.execute(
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
                            next_action = ?,
                            last_action = ?,
                            last_at = ?,
                            handoff_ref = ?
                        WHERE id = ?
                        """,
                        (new_next, last_act, ts, hub_store.format_meta(meta), eff_task_id),
                    )
                    hub_store.retire_open_cards(
                        tconn, eff_task_id, prev_state=existing["state"], new_state="closed", now=ts
                    )
                    hub_store.record_done_milestones(tconn, eff_task_id, last_act, ts)
                    _insert_tt_event(tconn, eff_task_id, "sre_done", last_act, ts)
                    sync_cli.maybe_auto_close_parent(
                        tconn, meta, ts, merge_sha=sha, locale=cfg.locale, clear_stall=True, event_source="tt-sense"
                    )
                    tconn.commit()
                    receipt_note = f"ingested:{eff_task_id}:done"
                    applied = True

        hub_store.mail_ack(
            hub_db_path,
            config=cfg,
            mail_id=m["id"],
            by="sys:tt-sense",
            note=receipt_note or f"ingested:{ev_task_id}:{op}",
            now=ts,
        )
        if applied:
            ingested_count += 1

    return ingested_count


def ingest_cmo_mail_events(
    tt_db_path: Path | str,
    hub_db_path: Path | str,
    now_ts: int | None = None,
    *,
    config: FactoryConfig | None = None,
    recipient: str = cmo_events.CMO_EVENT_RECIPIENT,
    wake: bool = True,
    burst_limit: int | None = None,
    live_worker_projects: set[str] | None = None,
    remote_host_online: bool | None = None,
    unlocked_relays_out: list[dict[str, Any]] | None = None,
) -> int:
    """Ingest pending/claimed CMO publish events (mail to ``sys:tt-cmo``) into tasks.sqlite3.

    Every event passes the confidential and secret-leak red line before the ledger is touched;
    a refused one is acknowledged as ``rejected:redline`` and never written. Malformed events,
    unknown task IDs, and already-closed tasks are safely acknowledged without crashing ``tt sense``.
    """
    cfg = config if config is not None else cfg_mod.load_config()
    ts = int(time.time()) if now_ts is None else int(now_ts)
    with hub_store.connect_hub(hub_db_path, config=cfg) as hconn:
        rows = [
            dict(r)
            for r in hconn.execute(
                """
                SELECT * FROM mailbox
                WHERE to_agent = ? AND status IN ('pending', 'claimed')
                ORDER BY created_at ASC, rowid ASC
                """,
                (recipient,),
            ).fetchall()
        ]
    if not rows:
        return 0

    ingested_count = 0
    for m in rows:
        body_raw = str(m.get("body") or "")
        ev = cmo_events.parse_cmo_publish_event(body_raw, config=cfg)

        raw_dict: dict[str, Any] | None = None
        if ev is None and body_raw.strip().startswith("{"):
            try:
                loaded = json.loads(body_raw)
                if isinstance(loaded, dict):
                    raw_dict = loaded
            except ValueError:
                raw_dict = None

        redline_project = (
            ev["project"]
            if ev and ev.get("project")
            else (str(raw_dict.get("project") or "").strip() if raw_dict else None)
        )
        redline_task_id = (
            ev["task_id"]
            if ev and ev.get("task_id")
            else (
                str(raw_dict.get("task_id") or "").strip()
                if raw_dict and raw_dict.get("task_id")
                else m.get("task_id")
            )
        )
        extra_texts: list[str | None] = [
            m.get("from_agent"),
            m.get("subject"),
            body_raw,
            m.get("contract_path"),
        ]
        if ev:
            extra_texts.extend(
                [
                    ev.get("note"),
                    ev.get("runner"),
                    ev.get("host"),
                    ev.get("stage"),
                    ev.get("mode"),
                    *ev.get("channels", ()),
                    *ev.get("urls", {}).keys(),
                    *ev.get("urls", {}).values(),
                ]
            )

        # Hard red-line guard BEFORE ever touching tasks.sqlite3
        raw_redline = cmo_events.check_cmo_redline(
            project=redline_project,
            scope=m.get("scope"),
            task_id=redline_task_id,
            texts=tuple(extra_texts),
            config=cfg,
        )
        if raw_redline or cfg.is_confidential_scope(m.get("scope")) or hub_store.check_secret_leak(body_raw):
            hub_store.mail_ack(
                hub_db_path,
                config=cfg,
                mail_id=m["id"],
                by="sys:tt-sense",
                note="rejected:redline",
                now=ts,
            )
            continue

        if ev is None:
            hub_store.mail_ack(
                hub_db_path,
                config=cfg,
                mail_id=m["id"],
                by="sys:tt-sense",
                note="skipped:malformed",
                now=ts,
            )
            continue

        op = ev["op"]
        ev_task_id = (ev.get("task_id") or m.get("task_id") or "").strip()
        if not ev_task_id:
            hub_store.mail_ack(
                hub_db_path,
                config=cfg,
                mail_id=m["id"],
                by="sys:tt-sense",
                note=f"skipped:not_found:empty:{op}",
                now=ts,
            )
            continue

        ev_ts = int(ev["ts"]) if ev.get("ts") is not None else int(m.get("created_at") or ts)
        runner = (ev.get("runner") or "").strip()
        runner_label = runner or "cmo"
        host = (ev.get("host") or "").strip()
        stage = (ev.get("stage") or "publish").strip().lower() or "publish"
        mode = (ev.get("mode") or "").strip().lower()
        channels = list(ev.get("channels") or [])
        urls = dict(ev.get("urls") or {})
        note = (ev.get("note") or "").strip()
        urls_note = cmo_events.format_cmo_urls_note(urls)
        combined_note = f"{note} | {urls_note}" if (note and urls_note) else (note or urls_note)

        receipt_note = ""
        applied = False
        completed_ids_to_unlock: list[str] = []

        with hub_store.connect_tasks(tt_db_path, config=cfg) as tconn:
            existing = tconn.execute("SELECT * FROM task WHERE id = ?", (ev_task_id,)).fetchone()
            if not existing:
                receipt_note = f"skipped:not_found:{ev_task_id}:{op}"
            elif cmo_events.check_cmo_redline(project=existing["project"], task_id=ev_task_id, config=cfg):
                receipt_note = "rejected:redline"
            elif existing["state"] == "closed":
                receipt_note = f"skipped:already_closed:{ev_task_id}:{op}"
            elif op == "start":
                meta = hub_store.parse_meta(existing["handoff_ref"])
                meta["stage"] = stage
                if runner:
                    meta["runner"] = runner
                if host:
                    meta["host"] = host
                meta["cmo_at"] = str(ev_ts)
                meta["live_seen"] = str(ts)
                if mode:
                    meta["cmo_mode"] = mode
                if channels:
                    meta["cmo_channels"] = ",".join(channels)
                new_next = (combined_note or messages.text("sense.cmo.next.start", cfg.locale))[:200]
                last_act = f"tt-cmo start ({runner_label}): {combined_note or ev_task_id}"[:300]
                tconn.execute(
                    """
                    UPDATE task
                    SET state = 'running',
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = 'active',
                        paused = 0,
                        paused_at = NULL,
                        wait_for = NULL,
                        next_action = ?,
                        last_action = ?,
                        last_at = ?,
                        check_at = ?,
                        handoff_ref = ?
                    WHERE id = ?
                    """,
                    (new_next, last_act, ts, ts + 86400, hub_store.format_meta(meta), ev_task_id),
                )
                hub_store.retire_open_cards(
                    tconn, ev_task_id, prev_state=existing["state"], new_state="running", now=ts
                )
                _insert_tt_event(tconn, ev_task_id, "cmo_start", f"{last_act} [{hub_store.format_meta(meta)}]", ts)
                tconn.commit()
                receipt_note = f"ingested:{ev_task_id}:start"
                applied = True
            elif op == "update":
                raw_st = ev.get("state") or ""
                new_state = raw_st if raw_st in ("ready", "running", "waiting", "blocked") else "running"
                runner_col = "active" if new_state in ("running", "review") else "idle"
                meta = hub_store.parse_meta(existing["handoff_ref"])
                meta["stage"] = stage
                if runner:
                    meta["runner"] = runner
                if host:
                    meta["host"] = host
                meta["cmo_at"] = str(ev_ts)
                if new_state == "running":
                    meta["live_seen"] = str(ts)
                if mode:
                    meta["cmo_mode"] = mode
                if channels:
                    meta["cmo_channels"] = ",".join(channels)
                new_next = combined_note[:200] if combined_note else existing["next_action"]
                last_act = f"tt-cmo update ({runner_label}): {combined_note or new_state}"[:300]
                tconn.execute(
                    """
                    UPDATE task
                    SET state = ?,
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = ?,
                        next_action = ?,
                        last_action = ?,
                        last_at = ?,
                        check_at = ?,
                        handoff_ref = ?
                    WHERE id = ?
                    """,
                    (new_state, runner_col, new_next, last_act, ts, ts + 86400, hub_store.format_meta(meta), ev_task_id),
                )
                hub_store.retire_open_cards(
                    tconn, ev_task_id, prev_state=existing["state"], new_state=new_state, now=ts
                )
                _insert_tt_event(
                    tconn,
                    ev_task_id,
                    "cmo_update",
                    f"{existing['state']}->{new_state} | {last_act}",
                    ts,
                )
                tconn.commit()
                receipt_note = f"ingested:{ev_task_id}:update"
                applied = True
            elif op == "block":
                meta = hub_store.parse_meta(existing["handoff_ref"])
                meta["stage"] = stage
                if runner:
                    meta["runner"] = runner
                if host:
                    meta["host"] = host
                meta["cmo_at"] = str(ev_ts)
                if mode:
                    meta["cmo_mode"] = mode
                if channels:
                    meta["cmo_channels"] = ",".join(channels)
                meta.pop("live_worker", None)
                meta.pop("live_stage", None)
                new_next = (combined_note or messages.text("sense.cmo.next.block", cfg.locale))[:200]
                last_act = f"tt-cmo block ({runner_label}): {combined_note or 'blocked'}"[:300]
                tconn.execute(
                    """
                    UPDATE task
                    SET state = 'blocked',
                        rev = rev + 1,
                        ui_rev = ui_rev + 1,
                        runner = 'idle',
                        wait_for = ?,
                        next_action = ?,
                        last_action = ?,
                        last_at = ?,
                        check_at = ?,
                        handoff_ref = ?
                    WHERE id = ?
                    """,
                    (new_next, new_next, last_act, ts, ts + 86400, hub_store.format_meta(meta), ev_task_id),
                )
                hub_store.retire_open_cards(
                    tconn, ev_task_id, prev_state=existing["state"], new_state="blocked", now=ts
                )
                _insert_tt_event(tconn, ev_task_id, "cmo_block", last_act, ts)
                tconn.commit()
                receipt_note = f"ingested:{ev_task_id}:block"
                applied = True
            elif op == "done":
                meta = hub_store.parse_meta(existing["handoff_ref"])
                meta["stage"] = stage
                if runner:
                    meta["runner"] = runner
                if host:
                    meta["host"] = host
                meta["cmo_at"] = str(ev_ts)
                if mode:
                    meta["cmo_mode"] = mode
                if channels:
                    meta["cmo_channels"] = ",".join(channels)
                meta.pop("live_stage", None)
                meta.pop("live_state", None)
                meta.pop("live_worker", None)
                meta["stall_reason"] = "none"
                new_next = (combined_note or messages.text("sense.cmo.next.done", cfg.locale))[:200]
                mode_tag = f" [{mode}]" if mode else ""
                last_act = f"tt-cmo done ({runner_label}){mode_tag}: {combined_note or 'published'}"[:400]
                tconn.execute(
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
                        next_action = ?,
                        last_action = ?,
                        last_at = ?,
                        handoff_ref = ?
                    WHERE id = ?
                    """,
                    (new_next, last_act, ts, hub_store.format_meta(meta), ev_task_id),
                )
                hub_store.retire_open_cards(
                    tconn, ev_task_id, prev_state=existing["state"], new_state="closed", now=ts
                )
                hub_store.record_done_milestones(tconn, ev_task_id, last_act, ts)
                _insert_tt_event(tconn, ev_task_id, "cmo_done", last_act, ts)
                closed_parent = sync_cli.maybe_auto_close_parent(
                    tconn, meta, ts, merge_sha="", locale=cfg.locale, clear_stall=True, event_source="tt-sense"
                )
                tconn.commit()
                completed_ids_to_unlock.append(ev_task_id)
                if closed_parent:
                    completed_ids_to_unlock.append(closed_parent)
                receipt_note = f"ingested:{ev_task_id}:done"
                applied = True

        for completed_id in completed_ids_to_unlock:
            relays = hub_store.unlock_and_relay_dependents(
                tt_db_path,
                hub_db_path,
                completed_task_id=completed_id,
                merge_sha="",
                from_agent="sys:tt-sense",
                now=ts,
                dry_run=False,
                burst_limit=burst_limit,
                wake=wake,
                live_worker_projects=live_worker_projects,
                remote_host_online=remote_host_online,
                config=cfg,
            )
            if unlocked_relays_out is not None:
                unlocked_relays_out.extend(relays)

        hub_store.mail_ack(
            hub_db_path,
            config=cfg,
            mail_id=m["id"],
            by="sys:tt-sense",
            note=receipt_note or f"ingested:{ev_task_id}:{op}",
            now=ts,
        )
        if applied:
            ingested_count += 1

    return ingested_count


def _synthesize_sre_virtual_workers(
    still_open: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    unmet_map: dict[str, list[str]],
    working_workers: list[dict[str, Any]],
    now: int,
    *,
    config: FactoryConfig,
) -> list[dict[str, Any]]:
    """Synthesize live virtual workers for running deploy-stage SRE tasks with fresh sre_at heartbeats."""
    synthesized: list[dict[str, Any]] = []
    virtual_runners = {r.strip().lower() for r in config.sre.runners if r.strip()}
    backup_runner = config.sre.backup_runner.strip().lower()
    if not virtual_runners:
        return synthesized
    for t in still_open:
        tid = t["id"]
        if t["state"] != "running" or int(t.get("paused") or 0) != 0 or unmet_map.get(tid):
            continue
        meta = task_meta[tid]
        raw_stage = (meta.get("stage") or "").strip().lower()
        stage_norm = SRE_STAGE_ALIASES.get(raw_stage, raw_stage)
        if stage_norm != "deploy":
            continue
        sre_runner = (meta.get("runner") or "").strip().lower()
        if sre_runner not in virtual_runners:
            continue
        sre_at_raw = str(meta.get("sre_at") or "").strip()
        if not sre_at_raw.isdigit():
            continue
        sre_at = int(sre_at_raw)
        if (now - sre_at) > SRE_HEARTBEAT_TTL_SEC or (sre_at - now) > 300:
            continue

        proj_norm = config.norm_project(t["project"])
        already_covered = any(
            (w.get("runner") or "").lower() == sre_runner
            and _worker_stage(w) == "deploy"
            and (
                w.get("task_id") == tid
                or tid.lower() in (w.get("worktree") or "").lower()
                or (sre_runner == backup_runner and w.get("project") == proj_norm)
            )
            for w in working_workers
        )
        if already_covered:
            continue

        sre_host = (meta.get("host") or config.sre_host()).strip() or config.sre_host()
        age_min = max(0, (now - sre_at) // 60)
        synthesized.append(
            {
                "worktree": f"{sre_runner}:{tid}",
                "worktree_path": None,
                "repo": proj_norm,
                "project": proj_norm,
                "host": sre_host,
                "owner_bot": config.sre.backup_bot if sre_runner == backup_runner else config.sre.primary_agent,
                "runner": sre_runner,
                "agent": sre_runner,
                "status": "working",
                "stage": "deploy",
                "age_text": f"{age_min}m ago",
                "terminal_id": None,
                "pr_num": None,
                "last_asked": t.get("next_action") or t.get("title") or "",
                "task_id": tid,
            }
        )
    return synthesized


# Wall-clock ceiling for the hub sync inside one sensing pass, and the most a single request may take
HUB_SYNC_BUDGET_SEC = 8.0
HUB_SYNC_REQUEST_TIMEOUT_SEC = 5.0


def _hub_sync_within_budget(hub_db: Path, url: str, bearer: str, config: FactoryConfig) -> dict[str, Any]:
    """Push then pull, bounded by HUB_SYNC_BUDGET_SEC. Returns {"push", "pull"} or {"error"}; never raises.

    The sync runs on a helper thread so that a peer that stalls, drips bytes or holds the hub DB
    cannot outlast the budget: the pass moves on and reports the sync as failed.
    """
    deadline = time.monotonic() + HUB_SYNC_BUDGET_SEC
    box: dict[str, Any] = {}

    def remaining() -> float:
        return deadline - time.monotonic()

    def work() -> None:
        try:
            push = sync_client.do_push(
                hub_db, url, bearer, dry_run=False, timeout=max(0.1, min(HUB_SYNC_REQUEST_TIMEOUT_SEC, remaining())), config=config
            )
            if remaining() <= 0.2:
                raise TimeoutError(f"hub sync budget ({HUB_SYNC_BUDGET_SEC:g}s) spent before pull")
            pull = sync_client.do_pull(
                hub_db, url, bearer, dry_run=False, timeout=max(0.1, min(HUB_SYNC_REQUEST_TIMEOUT_SEC, remaining())), config=config
            )
            box["push"], box["pull"] = push, pull
        except Exception as exc:  # noqa: BLE001 - a failed sync is a result, never a crashed pass
            box["error"] = f"{type(exc).__name__}: {exc}"

    worker = threading.Thread(target=work, name="tt-sense-hub-sync", daemon=True)
    worker.start()
    worker.join(max(0.0, remaining()))
    if worker.is_alive():
        return {"error": f"hub sync exceeded its {HUB_SYNC_BUDGET_SEC:g}s budget"}
    return box if box else {"error": "hub sync ended without a result"}


def _maybe_run_hub_sync(
    hub_db: Path,
    *,
    dry_run: bool,
    no_sync: bool,
    now: int,
    config: FactoryConfig,
) -> dict[str, Any]:
    """Optional quiet auto-sync to a self-hosted tt hubd (0ms no-op when unconfigured).

    The endpoint named in the config file belongs to the hub DB named there: a pass pointed at any
    other hub DB (a copy, a fixture) only syncs when the endpoint is named in the environment.
    Never raises and never blocks the pass for longer than HUB_SYNC_BUDGET_SEC: a failure of any
    kind (network, truncated reply, locked database, bad credential file) is reported as
    `{"ran": True, "ok": False, "error": ...}`.
    """
    if dry_run or no_sync:
        return {"ran": False, "reason": "disabled"}

    explicit_endpoint = bool(cfg_mod.env("TT_HUB_URL").strip()) or bool(cfg_mod.env("TT_HUB_CLIENT_ENV").strip())
    if not explicit_endpoint and not cfg_mod.same_path(hub_db, config.paired_hub_db):
        return {"ran": False, "reason": "unpaired_hub_db"}

    try:
        url, bearer = sync_client.resolve_endpoint(config=config)
        if not url or not bearer:
            return {"ran": False, "reason": "unconfigured"}
        outcome = _hub_sync_within_budget(hub_db, url, bearer, config)
        if "error" in outcome:
            return {"ran": True, "ok": False, "ts": now, "error": str(outcome["error"])[:200]}
        push_info, pull_info = outcome["push"], outcome["pull"]
        skipped = push_info.get("skipped") or {}
        return {
            "ran": True,
            "ok": True,
            "ts": now,
            "pushed_decisions": int(push_info.get("pushed_decisions") or 0),
            "pushed_mailbox": int(push_info.get("pushed_mailbox") or 0),
            "pulled_decisions": int(pull_info.get("pulled_decisions") or 0),
            "pulled_mailbox": int(pull_info.get("pulled_mailbox") or 0),
            "skipped_future": int(skipped.get("decisions_future_timestamp") or 0)
            + int(skipped.get("mailbox_future_timestamp") or 0),
            "rejected_future": int(pull_info.get("rejected_future") or 0),
        }
    except Exception as exc:  # noqa: BLE001 - see docstring: a failed sync never ends the pass
        return {"ran": True, "ok": False, "ts": now, "error": f"{type(exc).__name__}: {exc}"[:200]}


def _resolve_lock_path(
    args: argparse.Namespace,
    tasks_db: Path,
    config: FactoryConfig | None = None,
) -> Path | None:
    raw = getattr(args, "lock_file", None)
    if raw is not None:
        cleaned = str(raw).strip()
        if not cleaned or cleaned.lower() in ("none", "off", "false", "0"):
            return None
        return Path(cleaned).expanduser()
    if getattr(args, "dry_run", False):
        return None
    if config is not None and config.sense_lock is not None and cfg_mod.same_path(tasks_db, config.paired_tasks_db):
        return config.sense_lock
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

    lock_path = _resolve_lock_path(args, tasks_db, cfg)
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


NUDGE_SKIP_ACTIONS = frozenset({"single_concurrency_skipped", "burst_budget_skipped", "escalated_capped"})


def _collect_dispatch_skips(
    classified_tasks: list[dict[str, Any]],
    task_meta: dict[str, dict[str, str]],
    nudges: list[dict[str, Any]],
    *,
    ready_candidates: list[dict[str, Any]],
    head_ready_by_project: dict[str, str],
    active_projects: set[str],
    worker_projects: set[str],
) -> list[dict[str, Any]]:
    """Describe every task whose wake-up is currently being skipped, for ``record_dispatch_skips``.

    Two sources: skips decided in the nudge loop (single concurrency, burst budget, escalation cap)
    and the ready queue itself, where a doable task waits because its project is occupied
    (`project_busy`) or because it is not the head of an idle project (`not_highest_priority`).
    `worker_projects` are the projects with a live worker in them: a project held by a review AND
    a live worker is not counted as review-only, since the worker alone would keep it busy.
    """
    by_id = {ct["id"]: ct for ct in classified_tasks}
    occupants: dict[str, list[dict[str, Any]]] = {}
    for ct in classified_tasks:
        if ct["state"] in ("running", "review"):
            occupants.setdefault(ct["project"], []).append(
                {
                    "id": ct["id"],
                    "state": ct["state"],
                    "stage": (task_meta.get(ct["id"], {}).get("stage") or "").strip().lower(),
                    "paused": bool(ct.get("paused")),
                }
            )

    skips: dict[str, dict[str, Any]] = {}
    for n in nudges:
        ct = by_id.get(n.get("task_id") or "")
        if ct is None or n.get("action") not in NUDGE_SKIP_ACTIONS:
            continue
        head_id = n.get("head_task_id")
        skips[ct["id"]] = {
            "task_id": ct["id"],
            "project": ct["project"],
            "reason": n["action"],
            "blockers": f"head:{head_id}" if head_id and head_id != ct["id"] else "",
            "is_head": head_ready_by_project.get(ct["project"]) == ct["id"],
        }

    for rc in ready_candidates:
        tid = rc["id"]
        proj = rc["project"]
        if tid in skips or rc["live_state"] == "live":
            continue
        head_id = head_ready_by_project.get(proj)
        if proj in active_projects:
            blockers, kind = hub_store.summarize_blockers(
                [b for b in occupants.get(proj, []) if b["id"] != tid], live_worker=proj in worker_projects
            )
            skips[tid] = {
                "task_id": tid,
                "project": proj,
                "reason": "project_busy",
                "blockers": blockers,
                "blocker_kind": kind,
                "is_head": head_id == tid,
            }
        elif head_id is not None and head_id != tid:
            skips[tid] = {
                "task_id": tid,
                "project": proj,
                "reason": "not_highest_priority",
                "blockers": f"head:{head_id}",
                "is_head": False,
            }
    return list(skips.values())


def _parents_with_active_children(tconn: sqlite3.Connection, exclude_ids: set[str]) -> set[str]:
    """Ids of split parents that have at least one unpaused child (`parent=<id>`) in running/review.

    Such a parent is being driven through its children: the child owns any stall, so the parent
    must not be reported as `no_active_worker`. Children that are merely ready do not count.
    """
    parents: set[str] = set()
    rows = tconn.execute(
        "SELECT * FROM task WHERE state IN ('running', 'review') "
        "AND handoff_ref IS NOT NULL AND handoff_ref LIKE '%parent=%'"
    ).fetchall()
    for r in rows:
        child = dict(r)
        if child["id"] in exclude_ids or int(child.get("paused") or 0) == 1:
            continue
        parent_id = (hub_store.parse_meta(child["handoff_ref"]).get("parent") or "").strip()
        if parent_id and parent_id != child["id"]:
            parents.add(parent_id)
    return parents


def _home_working_coordinators(active_bots: list[dict[str, Any]]) -> set[str]:
    """Coordinator-role bots with an agent working in their own home folder right now.

    These bots do their own work at home instead of in a task worktree, so no worker can be matched
    to the tasks they own even though the owner is actively on them.
    """
    return {
        _bot_key(str(b.get("name") or ""))
        for b in active_bots
        if b.get("role") == "coordinator" and b.get("status", "working") == "working" and b.get("name")
    }


def _home_working_project_owners(
    active_bots: list[dict[str, Any]],
    *,
    config: FactoryConfig,
) -> set[tuple[str, str]]:
    """Normalized ``(project, bot_key)`` pairs for ``project_bot`` owners actively working at home."""
    pairs: set[tuple[str, str]] = set()
    for b in active_bots:
        if b.get("role") != "project_bot" or b.get("status", "working") != "working":
            continue
        proj = config.norm_project(b.get("project"))
        bkey = _bot_key(str(b.get("name") or ""))
        if proj and bkey:
            pairs.add((proj, bkey))
    return pairs


def _worker_explicitly_bound_to_task(
    worker: dict[str, Any],
    task: dict[str, Any],
    meta: dict[str, str],
    *,
    config: FactoryConfig,
) -> bool:
    """True when a working worker is tied to this specific task (task_id, PR#, worktree/branch/prompt token, or item#)."""
    tid = str(task.get("id") or "").strip()
    if not tid:
        return False
    w_proj = config.norm_project(worker.get("project"))
    t_proj = config.norm_project(task.get("project"))
    if worker.get("role") == "collab_bot" and (not w_proj or w_proj != t_proj):
        return False
    w_tid = (worker.get("task_id") or "").strip()
    if w_tid and w_tid.lower() == tid.lower():
        return True
    if (
        worker.get("pr_num") is not None
        and w_proj
        and w_proj == t_proj
        and _extract_task_pr(task, meta) == str(worker["pr_num"])
    ):
        return True
    for src in (worker.get("worktree") or "", worker.get("branch") or "", worker.get("last_asked") or ""):
        if _text_contains_task_id(src, tid):
            return True
    item_num = (meta.get("item") or "").strip()
    return _asked_matches_item(worker.get("last_asked") or "", item_num)


def _is_stall_recovered(ct: dict[str, Any], reason: str, *, runner_ok: bool) -> bool:
    """Return True only when a task genuinely recovered from a specific stall reason.

    Requires an explicitly bound active worker (never a same-project-only fallback worker,
    a project-inferred heartbeat without task_id, an unbound dispatcher, a coordinator
    stall_hold, or plain pr_ci='pending') or a real state/dependency/CI exit.
    """
    state = ct["state"]
    has_bound_worker = bool(ct.get("_has_bound_worker"))
    paused = bool(ct.get("paused"))
    has_unmet = bool(ct.get("unmet_deps"))
    if reason == "no_active_worker":
        return bool(has_bound_worker or paused or has_unmet or state not in ("running", "review"))
    if reason == "starved_project_idle":
        return bool(state != "ready" or has_bound_worker or paused or has_unmet)
    if reason == "ci_failed":
        if state not in ("running", "review") or paused or has_bound_worker:
            return True
        return ct.get("pr_ci") in ("pass", "merged")
    if reason == "merge_conflict":
        if state not in ("running", "review") or paused or has_bound_worker:
            return True
        return ct.get("pr_ci") in ("pass", "merged")
    return bool(runner_ok and ct.get("stall_reason") != reason)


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

    target_remote = (getattr(args, "remote_host", None) or cfg.remote_host or "").strip()
    # Namespace of this runner's rows in harness_session, and the harness name of an unnamed agent
    session_prefix = cfg.runner_name.strip().lower() or "runner"
    ps_text, runner_ok = fetch_runner_ps(args.ps_file, config=cfg)
    workers, active_bots, remote_hub_online = (
        parse_worktree_ps_full(ps_text, config=cfg, remote_host=target_remote) if runner_ok else ([], [], False)
    )
    working_workers = [w for w in workers if w["status"] == "working"]
    live_worker_projects = {w["project"] for w in working_workers if w.get("project")}
    working_dispatchers = [
        b
        for b in active_bots
        if b.get("role") == "dispatcher" and b.get("status", "working") == "working"
    ]
    dispatcher_bot_working = bool(working_dispatchers)
    dispatcher_bot_name = str(working_dispatchers[0].get("name") or "") if working_dispatchers else ""

    # Optional quiet auto-sync to self-hosted Hub (0ms no-op when unconfigured),
    # immediately followed by SRE & CMO mail event ingestion on every non-dry-run cycle.
    hub_sync_res = _maybe_run_hub_sync(
        hub_db,
        dry_run=bool(args.dry_run),
        no_sync=bool(getattr(args, "no_sync", False)),
        now=now,
        config=cfg,
    )
    sre_ingested = 0
    cmo_ingested = 0
    cmo_unlocked_relays: list[dict[str, Any]] = []
    if not args.dry_run:
        sre_ingested = ingest_sre_mail_events(tasks_db, hub_db, now, config=cfg)
        cmo_ingested = ingest_cmo_mail_events(
            tasks_db,
            hub_db,
            now,
            config=cfg,
            wake=not bool(args.no_nudge),
            burst_limit=burst_limit,
            live_worker_projects=live_worker_projects,
            remote_host_online=remote_hub_online if runner_ok else None,
            unlocked_relays_out=cmo_unlocked_relays,
        )

    gh_fixture: dict[str, Any] | None = None
    if args.gh_fixture_file:
        gh_fixture = json.loads(Path(args.gh_fixture_file).read_text(encoding="utf-8"))

    # Check GH throttle from hub sense_state (strictly read-only so --dry-run never writes DDL)
    sense_kv = hub_store.get_sense_state(hub_db, config=cfg)
    raw_gh_ts = str((sense_kv.get("last_gh_check_at") or {}).get("value") or "")
    last_gh_check = int(raw_gh_ts) if raw_gh_ts.isdigit() else 0
    should_check_gh = (not args.no_gh) and (gh_fixture is not None or (now - last_gh_check) >= cfg.sense.gh_check_interval_sec)

    auto_closed: list[dict[str, Any]] = []
    auto_closed_parents: list[str] = []
    virtual_closed_ids: set[str] = set()
    unlocked_relays: list[dict[str, Any]] = list(cmo_unlocked_relays)
    classified_tasks: list[dict[str, Any]] = []
    active_session_keys: set[str] = set()
    gh_checked_count = 0
    pr_ci_map: dict[str, str] = {}

    sql_open = "SELECT rowid, * FROM task WHERE state != 'closed'"
    sql_open_params: list[Any] = []
    if project_filter:
        sql_open += " AND project = ?"
        sql_open_params.append(project_filter)

    # Step 3: GitHub PR status check (throttled; 0 calls when no open tasks have PR numbers)
    with hub_store.connect_tasks(tasks_db, config=cfg) as tconn:
        open_rows = [dict(r) for r in tconn.execute(sql_open, sql_open_params).fetchall()]
        for t in open_rows:
            tid = t["id"]
            if tid in virtual_closed_ids:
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
                        ac_entry: dict[str, Any] = {"id": tid, "project": t["project"], "pr": pr_num, "merge_sha": msha}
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
                                    next_action = ?,
                                    last_action = ?, last_at = ?, handoff_ref = ?
                                WHERE id = ?
                                """,
                                (
                                    messages.text("sync.next.merged", cfg.locale),
                                    f"tt-sense: PR #{pr_num} merged ({msha})",
                                    now,
                                    hub_store.format_meta(meta),
                                    tid,
                                ),
                            )
                            hub_store.retire_open_cards(
                                tconn, tid, prev_state=t["state"], new_state="closed", now=now
                            )
                            hub_store.record_done_milestones(tconn, tid, f"tt-sense PR #{pr_num} merged {msha}", now)
                            _insert_tt_event(tconn, tid, "closed", f"tt-sense PR #{pr_num} merged {msha}", now)
                        virtual_closed_ids.add(tid)
                        closed_parent = sync_cli.maybe_auto_close_parent(
                            tconn,
                            meta,
                            now,
                            merge_sha=msha,
                            locale=cfg.locale,
                            dry_run=bool(args.dry_run),
                            virtual_closed=virtual_closed_ids,
                            clear_stall=True,
                            event_source="tt-sense",
                        )
                        auto_closed.append(ac_entry)
                        if closed_parent:
                            ac_entry["auto_closed_parent"] = closed_parent
                            auto_closed_parents.append(closed_parent)
                            virtual_closed_ids.add(closed_parent)
                            # The parent is a close of its own: listed right after the child that caused it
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

    # Auto-unlock & relay downstream dependents for every MERGED PR auto-closed above
    unlocked_dispatched_projects: set[str] = {
        cfg.norm_project(rel["project"])
        for rel in cmo_unlocked_relays
        if (rel.get("relay") or {}).get("dispatched") and rel.get("project")
    }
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
                remote_host_online=remote_hub_online if runner_ok else None,
                config=cfg,
            )
            unlocked_relays.extend(relays)
            for rel in relays:
                if (rel.get("relay") or {}).get("dispatched") and rel.get("project"):
                    unlocked_dispatched_projects.add(cfg.norm_project(rel["project"]))

    auto_closed_ids = {ac["id"] for ac in auto_closed} | set(auto_closed_parents)

    stall_min = args.stall_min if args.stall_min is not None else cfg.sense.stall_min
    starved_min = args.starved_min if args.starved_min is not None else cfg.sense.starved_min
    aging_min = args.aging_min if args.aging_min is not None else cfg.sense.aging_min
    cooldown_min = args.nudge_cooldown_min if args.nudge_cooldown_min is not None else cfg.sense.nudge_cooldown_min
    headless_ttl_sec = max(
        0,
        int(
            args.headless_ttl_sec
            if getattr(args, "headless_ttl_sec", None) is not None
            else cfg.sense.headless_session_ttl_sec
        ),
    )

    with hub_store.connect_tasks(tasks_db, config=cfg) as tconn:
        all_task_rows = tconn.execute("SELECT id, project, state FROM task").fetchall()
        all_states = {r["id"]: r["state"] for r in all_task_rows}
        task_project_map = {r["id"]: cfg.norm_project(r["project"]) for r in all_task_rows}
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

        # Step 2: Unmet dependencies from BOTH `dep` table and `handoff_ref` `after=`
        task_meta = {t["id"]: hub_store.parse_meta(t["handoff_ref"]) for t in still_open}
        unmet_map = _compute_unmet_map(still_open, task_meta, dep_map, all_states)

        # Step 3b: Synthesize virtual live workers for active SRE deploy tasks (<= 30m heartbeat)
        virtual_sre_workers = _synthesize_sre_virtual_workers(
            still_open, task_meta, unmet_map, working_workers, now, config=cfg
        )
        if virtual_sre_workers:
            working_workers = [*working_workers, *virtual_sre_workers]
            for vw in virtual_sre_workers:
                if vw.get("project"):
                    live_worker_projects.add(vw["project"])

        # Step 3c: Resolve collab bot working chats (single attribution + unique multi-chat workers)
        collab_open_tasks = still_open
        collab_task_meta = task_meta
        if project_filter and any(cfg.collab_entries_for_bot(str(b.get("name") or "")) for b in active_bots):
            collab_open_tasks = [
                dict(r)
                for r in tconn.execute("SELECT rowid, * FROM task WHERE state != 'closed'").fetchall()
                if r["id"] not in auto_closed_ids
            ]
            collab_task_meta = {t["id"]: hub_store.parse_meta(t["handoff_ref"]) for t in collab_open_tasks}
        active_bots, collab_workers = _resolve_collab_bot_workers(
            active_bots,
            collab_open_tasks,
            collab_task_meta,
            config=cfg,
        )
        if collab_workers:
            working_workers = [*working_workers, *collab_workers]
            for cw in collab_workers:
                if cw.get("project"):
                    live_worker_projects.add(cw["project"])

        # Step 4: Match active working workers to open tasks
        matched_map, task_workers_map = _match_workers_to_tasks_all(
            still_open, task_meta, unmet_map, working_workers, config=cfg
        )

        # Step 4b: Same-Item Batch-Review Sharing across projects (and sibling review tasks)
        review_source_meta = task_meta
        review_source_workers = task_workers_map
        if project_filter and any(
            _worker_stage(w) == "review" and w.get("role") != "collab_bot" and w.get("project") != project_filter
            for w in working_workers
        ):
            all_open_rows = [
                dict(r)
                for r in tconn.execute("SELECT rowid, * FROM task WHERE state != 'closed'").fetchall()
                if r["id"] not in auto_closed_ids
            ]
            all_open_meta = {r["id"]: hub_store.parse_meta(r["handoff_ref"]) for r in all_open_rows}
            all_open_unmet = _compute_unmet_map(all_open_rows, all_open_meta, dep_map, all_states)
            _, review_source_workers = _match_workers_to_tasks_all(
                all_open_rows, all_open_meta, all_open_unmet, working_workers, config=cfg
            )
            review_source_meta = all_open_meta
        review_item_workers = _collect_review_item_workers(
            review_source_meta, review_source_workers, working_workers
        )
        primary_session_keys = {
            _worker_session_key(session_prefix, w)
            for ws in task_workers_map.values()
            for w in ws
            if w.get("worktree")
        }

        # Step 4c: Collect strictly-validated headless CLI liveness from harness_session & hook_delivery
        headless_signals = _collect_headless_live_signals(
            tconn,
            now=now,
            ttl_sec=headless_ttl_sec,
            session_prefix=session_prefix,
        )

        # Compute per-project activity (for starved_project_idle detection)
        active_projects: set[str] = set()
        # Projects with a live worker in them (telemetry only: tells review-only blocking from review + worker)
        worker_projects: set[str] = set()
        for w in working_workers:
            if w.get("project"):
                active_projects.add(w["project"])
                worker_projects.add(w["project"])
        for t in still_open:
            proj_norm = cfg.norm_project(t["project"])
            has_headless = (
                t["id"] in headless_signals
                and t["state"] not in ("waiting", "decision")
                and int(t.get("paused") or 0) != 1
                and not unmet_map.get(t["id"])
            )
            if t["state"] in ("running", "review") or t["id"] in matched_map or has_headless:
                active_projects.add(proj_norm)
            if t["id"] in matched_map or has_headless:
                worker_projects.add(proj_norm)

        # Stall holds: a running/review task without a worker of its own is still being driven when a
        # split child is running/review, or when its owner is working in its home folder for this project.
        parents_with_active_children = _parents_with_active_children(tconn, auto_closed_ids)
        home_working_coordinators = _home_working_coordinators(active_bots)
        home_working_project_owners = _home_working_project_owners(active_bots, config=cfg)

        # Step 5 & 6: Classify & update tasks.sqlite3
        stall_sec = int(stall_min * 60)
        starved_sec = int(starved_min * 60)
        aging_sec = int(aging_min * 60)
        models = model_dispatch.ModelSnapshot(tconn, factory=cfg)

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
                old_meta.get("live_stage", ""),
                old_meta.get("stall_reason", ""),
                old_meta.get("pr_ci", ""),
            )

            pr_ci = pr_ci_map.get(tid, "unknown")
            unmet = unmet_map.get(tid, [])
            matched_worker = matched_map.get(tid)
            headless_signal = headless_signals.get(tid)
            workers_for_task = task_workers_map.get(tid) or ([matched_worker] if matched_worker is not None else [])
            item_num = (old_meta.get("item") or "").strip()
            shared_review_candidates: list[dict[str, Any]] = []
            shared_review_worker: dict[str, Any] | None = None
            if (
                state == "review"
                and paused != 1
                and not unmet
                and item_num
                and pr_ci not in ("fail", "conflict")
                and item_num in review_item_workers
            ):
                shared_review_candidates = [
                    w
                    for w in review_item_workers[item_num]
                    if w.get("role") != "collab_bot" or cfg.norm_project(w.get("project")) == proj_norm
                ]
                if shared_review_candidates:
                    shared_review_worker = next(
                        (w for w in shared_review_candidates if w.get("project") == proj_norm),
                        shared_review_candidates[0],
                    )

            new_runner = old_runner
            live_worker = ""
            live_stage = ""
            live_seen = old_meta.get("live_seen", "")
            can_have_bound_worker = not (
                state == "decision" or paused == 1 or (state == "waiting" and not unmet) or bool(unmet)
            )
            has_bound_worker = can_have_bound_worker and bool(
                any(_worker_explicitly_bound_to_task(w, t, old_meta, config=cfg) for w in workers_for_task)
                or any(
                    _worker_explicitly_bound_to_task(w, t, old_meta, config=cfg)
                    for w in shared_review_candidates
                )
                or (headless_signal is not None and bool(headless_signal.get("explicit_task", True)))
            )
            stall_hold = ""
            if state in ("running", "review"):
                owner_key = _bot_key(cfg.owner_bot_for_task(proj_norm, old_meta))
                if tid in parents_with_active_children:
                    stall_hold = "active_children"
                elif (
                    age_sec < OWNER_HOME_HOLD_MAX_SEC
                    and owner_key
                    and (
                        owner_key in home_working_coordinators
                        or (proj_norm, owner_key) in home_working_project_owners
                    )
                ):
                    stall_hold = "owner_at_home"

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
                live_stage = _best_stage_for_workers(workers_for_task, task_stage=old_meta.get("stage", ""))
                stage_matched_workers = [w for w in workers_for_task if _worker_stage(w) == live_stage]
                if len(stage_matched_workers) > 1:
                    stage_matched_workers.sort(
                        key=lambda w: (
                            0
                            if (
                                w.get("age_sec")
                                if isinstance(w.get("age_sec"), int)
                                else _parse_age_sec(w.get("age_text"))
                            )
                            is not None
                            else 1,
                            int(
                                w.get("age_sec")
                                if isinstance(w.get("age_sec"), int)
                                else (_parse_age_sec(w.get("age_text")) or 0)
                            ),
                        )
                    )
                best_worker = stage_matched_workers[0] if stage_matched_workers else matched_worker
                live_worker = best_worker["worktree"]
                used_shared_review = False
                if live_stage not in ("review", "deploy") and shared_review_worker is not None:
                    live_stage = "review"
                    live_worker = shared_review_worker["worktree"]
                    used_shared_review = True
                elif state in ("running", "review") and pr_ci == "pending" and live_stage not in ("review", "deploy"):
                    live_stage = "test"
                live_seen = str(now)
                new_runner = "active"
                for w in workers_for_task:
                    skey = _worker_session_key(session_prefix, w)
                    active_session_keys.add(skey)
                    if has_hs and not args.dry_run:
                        _upsert_harness_session(tconn, session_key=skey, task_id=tid, worker=w, now=now, default_harness=session_prefix)
                if used_shared_review and shared_review_worker is not None:
                    skey = _worker_session_key(session_prefix, shared_review_worker)
                    if has_hs and not args.dry_run and skey not in primary_session_keys and skey not in active_session_keys:
                        _upsert_harness_session(tconn, session_key=skey, task_id=tid, worker=shared_review_worker, now=now, default_harness=session_prefix)
                    active_session_keys.add(skey)
            elif shared_review_worker is not None:
                live_state = "live"
                live_stage = "review"
                live_worker = shared_review_worker["worktree"]
                live_seen = str(now)
                stall_reason = "none"
                new_runner = "active"
                skey = _worker_session_key(session_prefix, shared_review_worker)
                if has_hs and not args.dry_run and skey not in primary_session_keys and skey not in active_session_keys:
                    _upsert_harness_session(tconn, session_key=skey, task_id=tid, worker=shared_review_worker, now=now, default_harness=session_prefix)
                active_session_keys.add(skey)
            elif headless_signal is not None:
                live_state = "live"
                stall_reason = "none"
                live_worker = headless_signal["live_worker"]
                live_stage = (
                    headless_signal.get("live_stage")
                    or _normalize_headless_stage(old_meta.get("stage"))
                    or ("review" if state == "review" else "dev")
                )
                if state in ("running", "review") and pr_ci == "pending" and live_stage not in ("review", "deploy"):
                    live_stage = "test"
                seen_ts = max(prev_live_seen, min(now, int(headless_signal["seen_at"])))
                live_seen = str(seen_ts)
                new_runner = "active"
            elif state in ("running", "review") and pr_ci == "fail":
                live_state = "stalled"
                stall_reason = "ci_failed"
            elif state in ("running", "review") and pr_ci == "conflict":
                live_state = "stalled"
                stall_reason = "merge_conflict"
            elif state in ("running", "review") and pr_ci == "pending":
                live_state = "live"
                live_stage = "test"
                live_seen = str(now)
                stall_reason = "none"
                new_runner = "active"
            elif state in ("running", "ready") and _is_dispatch_stage(old_meta) and dispatcher_bot_working:
                live_state = "live"
                live_stage = "dispatch"
                live_worker = (
                    (
                        dispatcher_bot_name
                        if dispatcher_bot_name.startswith("bot:")
                        else f"bot:{dispatcher_bot_name}"
                    )
                    if dispatcher_bot_name
                    else cfg.effective_dispatcher_bot()
                )
                live_seen = str(now)
                stall_reason = "none"
                new_runner = "active"
            elif stall_hold:
                # Not a live worker and not a stall: keep the stall clock reset while the hold lasts, so
                # the task gets a full stall window once its children finish or its owner goes idle.
                live_state = "idle"
                stall_reason = "none"
                live_seen = str(now)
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
            if live_stage:
                new_meta["live_stage"] = live_stage
            else:
                new_meta.pop("live_stage", None)
            if live_seen:
                new_meta["live_seen"] = live_seen
            new_meta["stall_reason"] = stall_reason
            new_meta["pr_ci"] = pr_ci

            new_tuple = (new_runner, live_state, live_worker, live_stage, stall_reason, pr_ci)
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
                    "effective_model_config": models.resolve(dict(t, handoff_ref=new_ref)),
                    "id": tid,
                    "project": proj_norm,
                    "title": t["title"],
                    "state": state,
                    "priority": int(t.get("priority") if t.get("priority") is not None else 2),
                    "last_at": last_at,
                    "paused": paused,
                    "_rowid": int(t.get("rowid") or 0),
                    "_has_bound_worker": has_bound_worker,
                    "runner": new_runner,
                    "live_state": live_state,
                    "live_worker": live_worker,
                    "live_stage": live_stage or None,
                    "live_seen": int(live_seen) if live_seen.isdigit() else None,
                    "stall_reason": stall_reason,
                    "stall_hold": (stall_hold or None) if live_state == "idle" and stall_reason == "none" else None,
                    "pr_ci": pr_ci,
                    "unmet_deps": unmet,
                    "age_min": round(age_sec / 60.0, 1),
                    "owner_bot": cfg.owner_bot_for_task(proj_norm, new_meta),
                    "contract": new_meta.get("contract"),
                    "ui_rev_bumped": meaningful_change,
                }
            )

        # Mark stale sensor-owned harness_session rows idle (never touch explicit non-'sense' hook rows)
        if has_hs and not args.dry_run and runner_ok and not project_filter:
            hs_cols = {str(r[1]) for r in tconn.execute("PRAGMA table_info(harness_session)").fetchall()}
            sub_expr = "coalesce(substrate, '') AS substrate" if "substrate" in hs_cols else "'' AS substrate"
            hs_rows = tconn.execute(
                f"SELECT session_key, {sub_expr} FROM harness_session WHERE state = 'active'"
            ).fetchall()
            for hr in hs_rows:
                skey = str(hr["session_key"] or "")
                sub = str(hr["substrate"] or "")
                if _is_sensor_session_row(skey, sub, session_prefix) and skey not in active_session_keys:
                    tconn.execute(
                        "UPDATE harness_session SET state = 'idle', ended_at = ? WHERE session_key = ?",
                        (now, skey),
                    )

        if not args.dry_run:
            tconn.commit()

    # Step 8: Auto-nudge & cooldown cleanup in Hub DB
    nudges: list[dict[str, Any]] = []
    dispatch_skips: dict[str, Any] | None = None
    cooldown_sec = int(cooldown_min * 60)
    max_cooldown_sec = (
        int(cfg.sense.nudge_max_cooldown_min * 60) if cfg.sense.nudge_max_cooldown_min > 0 else None
    )
    backoff_multiplier = cfg.sense.nudge_backoff_multiplier

    if not args.dry_run:
        with hub_store.connect_hub(hub_db, config=cfg) as hconn:
            existing_cooldowns = {
                str(r["nudge_key"]): dict(r)
                for r in hconn.execute(
                    "SELECT nudge_key, last_nudged_at, task_state, task_stage, task_last_at FROM nudge_cooldown"
                ).fetchall()
            }
            if existing_cooldowns:
                # Clear cooldowns for all closed tasks (both auto-closed and manually closed/done).
                closed_ids = {tid for tid, st in all_states.items() if st == "closed"} | set(auto_closed_ids)
                for nkey in list(existing_cooldowns):
                    if nkey.partition(":")[0] in closed_ids:
                        hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (nkey,))
                        existing_cooldowns.pop(nkey, None)

                # Clear stall cooldowns ONLY on genuine recovery or substantive task progress
                # (never on stall_hold, project-inferred heartbeats, plain pr_ci='pending', or self-nudges).
                for ct in classified_tasks:
                    tid = ct["id"]
                    ct_stage = (task_meta.get(tid, {}).get("stage") or "").strip().lower()
                    for sr in ACTIONABLE_STALL_REASONS:
                        nkey = f"{tid}:{sr}"
                        prev_cd = existing_cooldowns.get(nkey)
                        if prev_cd is None:
                            continue
                        if ct["stall_reason"] != sr and _is_stall_recovered(ct, sr, runner_ok=runner_ok):
                            hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (nkey,))
                            existing_cooldowns.pop(nkey, None)
                            continue
                        prev_state = str(prev_cd.get("task_state") or "").strip()
                        prev_stage = str(prev_cd.get("task_stage") or "").strip().lower()
                        prev_last_at = int(prev_cd.get("task_last_at") or 0)
                        if not prev_state and prev_last_at == 0:
                            # Pre-migration 4-column row: backfill progress baseline without clearing count/cap.
                            hconn.execute(
                                "UPDATE nudge_cooldown SET task_state = ?, task_stage = ?, task_last_at = ? "
                                "WHERE nudge_key = ?",
                                (ct["state"], ct_stage, int(ct["last_at"] or 0), nkey),
                            )
                            continue
                        state_changed = bool(prev_state) and ct["state"] != prev_state
                        stage_changed = bool(prev_state) and ct_stage != prev_stage
                        progress_advanced = bool(prev_state) and int(ct["last_at"] or 0) > prev_last_at
                        if state_changed or stage_changed or progress_advanced:
                            hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (nkey,))
                            existing_cooldowns.pop(nkey, None)
                    if ct["state"] in ("running", "review"):
                        for rr in ("new_ready", "dep_unlocked"):
                            rkey = f"{tid}:{rr}"
                            if rkey in existing_cooldowns:
                                hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (rkey,))
                                existing_cooldowns.pop(rkey, None)
                    if ct["state"] != "review":
                        c3_exact = f"{tid}:c3_review_ready"
                        c3_pref = f"{tid}:c3_review_ready:"
                        for ckey in [k for k in existing_cooldowns if k == c3_exact or k.startswith(c3_pref)]:
                            hconn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = ?", (ckey,))
                            existing_cooldowns.pop(ckey, None)
                hconn.commit()

    if not args.dry_run and not args.no_nudge:
        # Compute single highest-priority unblocked ready task per project (shelf head)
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
        # Escalate on the 2nd nudge, or on the last allowed one when the cap is lower than that,
        # so a capped task is never left without anyone having been told.
        escalate_at = min(2, cfg.sense.max_nudges) if cfg.sense.max_nudges > 0 else 2
        for ct in actionable:
            reason = ct["stall_reason"]
            tid = ct["id"]
            proj = ct["project"]
            ct_stage = (task_meta.get(tid, {}).get("stage") or "").strip().lower()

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

            owner_bot = ct["owner_bot"]
            try:
                owner_bot = hub_store.validate_mail_recipient(owner_bot, config=cfg)
            except ValueError as exc:
                nudges.append(
                    {
                        "task_id": tid,
                        "stall_reason": reason,
                        "owner_bot": str(owner_bot or ""),
                        "action": "invalid_recipient_skipped",
                        "error": str(exc),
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
                backoff_multiplier=backoff_multiplier,
                max_cooldown_sec=max_cooldown_sec,
                task_state=ct["state"],
                task_stage=ct_stage,
                task_last_at=int(ct["last_at"] or 0),
            )
            if not budget["allowed"]:
                if budget["skip_reason"] == "escalated_capped":
                    nudges.append(
                        {
                            "task_id": tid,
                            "stall_reason": reason,
                            "action": "escalated_capped",
                            "nudge_count": budget.get("nudge_count"),
                            "max_nudges": budget.get("max_nudges"),
                            "escalated": bool(budget.get("escalated")),
                            "capped": True,
                        }
                    )
                elif budget["skip_reason"] == "cooldown":
                    nudges.append(
                        {
                            "task_id": tid,
                            "stall_reason": reason,
                            "action": "cooldown_skipped",
                            "nudge_count": budget.get("nudge_count"),
                            "max_nudges": budget.get("max_nudges"),
                            "backoff_sec": budget.get("backoff_sec"),
                            "next_nudge_at": budget.get("next_nudge_at"),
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
            will_escalate = new_count >= escalate_at and escalated == 0
            escalation_error = ""
            can_escalate = will_escalate
            if will_escalate and ESCALATION_HOOK is None:
                try:
                    hub_store.validate_mail_recipient(cfg.escalation_bot, config=cfg)
                except ValueError as exc:
                    can_escalate = False
                    escalation_error = str(exc)
            capped_now = bool(budget.get("capped")) or (
                cfg.sense.stop_after_escalation and (can_escalate or escalated >= 1)
            )
            subject = messages.text("sense.nudge.subject", cfg.locale, reason=reason, task_id=tid)
            body_lines = [
                messages.text("sense.nudge.intro", cfg.locale),
                f"- Task ID: {tid}",
                f"- Project: {proj}",
                f"- Title: {ct['title']}",
                f"- State: {ct['state']} | live_state: {ct['live_state']} | stall_reason: {reason} | pr_ci: {ct['pr_ci']}",
                messages.text("sense.nudge.age", cfg.locale, age=ct["age_min"], count=new_count),
            ]
            if capped_now:
                body_lines.append(messages.text("sense.nudge.final_cap", cfg.locale, count=new_count))
            redline = cfg.confidential_redline_note(proj)
            if redline:
                body_lines.append(f"- {redline}")
            body_lines.extend(
                [
                    "",
                    messages.text("sense.nudge.footer", cfg.locale),
                ]
            )
            body = model_dispatch.inject_model_context_into_body(
                "\n".join(body_lines), {"task_id": tid, "effective_model_config": ct["effective_model_config"]})

            owner_host = cfg.host_for_bot(owner_bot)
            remote_online = remote_hub_online if (runner_ok and owner_host and owner_host == target_remote) else None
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
                remote_host_online=remote_online,
                now=now,
                config=cfg,
            )

            escalated_now = False
            if can_escalate:
                if ESCALATION_HOOK is not None:
                    ESCALATION_HOOK(
                        hub_db=hub_db,
                        alerts_dir=args.alerts_dir,
                        task_id=tid,
                        project=proj,
                        stall_reason=reason,
                        title=ct["title"],
                        nudge_count=new_count,
                        owner_bot=owner_bot,
                        now=now,
                        config=cfg,
                    )
                else:
                    _escalate_to_coordinator(
                        hub_db=hub_db,
                        alerts_dir=Path(args.alerts_dir).expanduser() if args.alerts_dir else cfg.alerts_dir,
                        task_id=tid,
                        project=proj,
                        stall_reason=reason,
                        title=ct["title"],
                        nudge_count=new_count,
                        now=now,
                        config=cfg,
                        owner_bot=owner_bot,
                        effective_model_config=ct["effective_model_config"],
                    )
                with hub_store.connect_hub(hub_db, config=cfg) as hconn:
                    hconn.execute(
                        "UPDATE nudge_cooldown SET escalated_gg = 1 WHERE nudge_key = ?",
                        (nudge_key,),
                    )
                    hconn.commit()
                escalated_now = True

            nudge_entry: dict[str, Any] = {
                "task_id": tid,
                "stall_reason": reason,
                "owner_bot": owner_bot,
                "nudge_count": new_count,
                "max_nudges": cfg.sense.max_nudges,
                "mail_id": mail_res["mail"]["id"],
                "delivery_state": mail_res["mail"]["delivery_state"],
                "escalated": escalated_now,
                "capped": capped_now,
                "next_backoff_sec": 0 if capped_now else int(budget.get("next_backoff_sec") or 0),
                "next_nudge_at": None if capped_now else budget.get("next_nudge_at"),
                "action": "nudged",
            }
            if escalation_error:
                nudge_entry["escalation_error"] = escalation_error
            nudges.append(nudge_entry)
            if escalation_error:
                nudges.append(
                    {
                        "task_id": tid,
                        "stall_reason": reason,
                        "escalation_bot": str(cfg.escalation_bot or ""),
                        "action": "invalid_escalation_recipient",
                        "error": escalation_error,
                    }
                )

        # Step 8b: Persist why wake-ups were skipped (one row per episode, written only on change).
        # Only a whole-board pass may reconcile: a --project run must not close other projects' rows.
        if not project_filter:
            try:
                dispatch_skips = hub_store.record_dispatch_skips(
                    hub_db,
                    _collect_dispatch_skips(
                        classified_tasks,
                        task_meta,
                        nudges,
                        ready_candidates=ready_candidates,
                        head_ready_by_project=head_ready_by_project,
                        active_projects=active_projects,
                        worker_projects=worker_projects,
                    ),
                    now=now,
                    source="tt-sense",
                    config=cfg,
                )
            except sqlite3.Error as exc:
                # Telemetry is best-effort: a locked or failing hub write must not cost this pass
                # its offline-mail flush and state write. The next pass reconciles from scratch.
                dispatch_skips = {"error": f"{type(exc).__name__}: {exc}"[:200]}
                print(f"{PROG}: dispatch-skip telemetry not recorded: {type(exc).__name__}: {exc}", file=sys.stderr)

    # Strip internal fields and attach nudge backoff/cap status only when actionable stalls exist
    has_actionable = any(ct["stall_reason"] in ACTIONABLE_STALL_REASONS for ct in classified_tasks)
    nudge_states = (
        hub_store.load_nudge_states(hub_db, now=now, config=cfg, cooldown_sec=cooldown_sec)
        if has_actionable
        else {}
    )
    public_tasks = []
    for ct in classified_tasks:
        item = {k: v for k, v in ct.items() if k not in ("_rowid", "_has_bound_worker")}
        sr = item.get("stall_reason") or "none"
        if sr in ACTIONABLE_STALL_REASONS:
            ns = nudge_states.get(f"{item['id']}:{sr}")
            if ns is not None:
                item["nudge_state"] = ns
        public_tasks.append(item)

    # Step 9: Flush offline mailbox (with closed-task, stale-nudge TTL, and batch-cap guards)
    offline_hosts = {target_remote} if (target_remote and runner_ok and not remote_hub_online) else None
    flush_res = hub_store.mail_flush_offline(
        hub_db,
        dry_run=bool(args.dry_run),
        tt_db_path=tasks_db,
        now=now,
        offline_hosts=offline_hosts,
        # With the runner itself unreachable every send would fail: keep the mail's attempts for later
        runner_available=runner_ok,
        config=cfg,
    )

    # Build summary telemetry
    counts = {
        "live": sum(1 for c in classified_tasks if c["live_state"] == "live"),
        "stalled": sum(1 for c in classified_tasks if c["live_state"] == "stalled"),
        "starved": sum(1 for c in classified_tasks if c["live_state"] == "starved"),
        "queued": sum(1 for c in classified_tasks if c["live_state"] == "queued"),
        "waiting": sum(1 for c in classified_tasks if c["live_state"] == "waiting"),
        "idle": sum(1 for c in classified_tasks if c["live_state"] == "idle"),
        "total_open": len(classified_tasks),
    }

    # Which task each worker was matched to (primary or parallel). Keyed on (project, worktree): two
    # projects can run workers under the same worktree name, so the bare name is never an identity.
    worker_task: dict[tuple[Any, Any], str] = {}
    for tid, task_workers in task_workers_map.items():
        for tw in task_workers:
            worker_task.setdefault((tw.get("project"), tw.get("worktree")), tid)

    # Index active direct-hook sessions (within 120s, open or unlinked) by (project, worktree, agent)
    # so Hub active_workers_summary carries session_key and valid bindings whenever uniquely matched.
    direct_by_key: dict[tuple[str, str, str], list[tuple[str, str]]] = {}
    try:
        t_tables = {r[0] for r in tconn.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()}
        direct_cutoff = now - 120
        seen_skeys: set[str] = set()
        if "harness_session" in t_tables:
            hs_cols = {str(r[1]) for r in tconn.execute("PRAGMA table_info(harness_session)").fetchall()}
            sensor_prefixes = _sensor_session_prefixes(session_prefix)
            prefix_conds = " AND ".join("lower(hs.session_key) NOT LIKE ?" for _ in sensor_prefixes)
            prefix_params = tuple(f"{p}:%" for p in sensor_prefixes)
            if "substrate" in hs_cols:
                hs_filter = (
                    "((coalesce(hs.substrate, '') != '' AND lower(coalesce(hs.substrate, '')) != 'sense') "
                    f"OR (coalesce(hs.substrate, '') = '' AND {prefix_conds}))"
                )
            else:
                hs_filter = prefix_conds
            for hs_row in tconn.execute(
                f"""SELECT hs.session_key, hs.task_id, hs.harness, hs.handle, hs.worktree_path,
                          coalesce(t.project, '') AS project
                   FROM harness_session hs
                   LEFT JOIN task t ON t.id = hs.task_id
                   WHERE hs.state = 'active'
                     AND hs.last_seen_at >= ?
                     AND {hs_filter}
                     AND (t.id IS NULL OR t.state != 'closed')""",
                (direct_cutoff, *prefix_params),
            ).fetchall():
                skey = str(hs_row["session_key"] or "").strip()
                if not skey:
                    continue
                seen_skeys.add(skey)
                wt_p = str(hs_row["worktree_path"] or "").strip()
                wt_n = (str(hs_row["handle"] or "").strip() or (Path(wt_p).name if wt_p else "")).lower()
                proj_n = str(hs_row["project"] or "").strip().lower()
                ag_n = str(hs_row["harness"] or "").strip().lower()
                tid_n = str(hs_row["task_id"] or "").strip()
                if wt_n:
                    direct_by_key.setdefault((proj_n, wt_n, ag_n), []).append((skey, tid_n))
        if "hook_delivery" in t_tables:
            hd_tid_expr = (
                "CASE WHEN t.state = 'closed' THEN '' ELSE coalesce(latest.task_id, '') END AS task_id"
                if "task" in t_tables
                else "coalesce(latest.task_id, '') AS task_id"
            )
            hd_task_join = "LEFT JOIN task t ON t.id = latest.task_id" if "task" in t_tables else ""
            for hd_row in tconn.execute(
                f"""SELECT latest.harness, latest.raw_event, latest.canonical_event,
                           {hd_tid_expr}, latest.external_session_id, latest.detail_code
                    FROM (
                      SELECT harness, raw_event, canonical_event, task_id, external_session_id, detail_code,
                             row_number() OVER (
                               PARTITION BY external_session_id ORDER BY seen_at DESC, rowid DESC
                             ) AS _rn
                      FROM hook_delivery
                      WHERE (canonical_event IN ('heartbeat_active', 'heartbeat_idle')
                             OR canonical_event LIKE 'owner_wait.%')
                        AND external_session_id IS NOT NULL AND external_session_id != ''
                        AND seen_at >= ?
                    ) latest
                    {hd_task_join}
                    WHERE latest._rn = 1""",
                (direct_cutoff,),
            ).fetchall():
                skey = str(hd_row["external_session_id"] or "").strip()
                if not skey or skey in seen_skeys or hd_row["canonical_event"] != "heartbeat_active":
                    continue
                detail = str(hd_row["detail_code"] or "").strip()
                d_proj = (detail.rpartition(":")[0] if ":" in detail else detail).strip().lower()
                wt_n = str(hd_row["raw_event"] or "").strip().lower()
                ag_n = str(hd_row["harness"] or "").strip().lower()
                tid_n = str(hd_row["task_id"] or "").strip()
                if wt_n:
                    direct_by_key.setdefault((d_proj, wt_n, ag_n), []).append((skey, tid_n))
    except sqlite3.Error:
        direct_by_key = {}

    active_workers_summary: list[dict[str, Any]] = []
    for w in working_workers:
        # The task a worker names itself wins; otherwise unique direct hook binding or sensor match ("" = none).
        w_task_id = w.get("task_id") or ""
        d_matches = direct_by_key.get(
            (str(w.get("project") or "").strip().lower(), str(w.get("worktree") or "").strip().lower(), str(w.get("agent") or "").strip().lower()),
            [],
        )
        matched_skey = ""
        if len(d_matches) == 1:
            matched_skey, matched_direct_tid = d_matches[0]
            if not w_task_id and matched_direct_tid:
                w_task_id = matched_direct_tid
        if not w_task_id:
            w_task_id = worker_task.get((w.get("project"), w.get("worktree")), "")
        w_item: dict[str, Any] = {
            "worktree": w["worktree"],
            "project": w["project"],
            "agent": w["agent"],
            "stage": w.get("stage") or infer_worker_stage(
                w["worktree"], w.get("last_asked", ""), default="dev" if w_task_id else ""
            ),
            "owner_bot": w["owner_bot"],
            "pr_num": w.get("pr_num"),
            "age_text": w.get("age_text", ""),
        }
        if matched_skey:
            w_item["session_key"] = matched_skey
        if w.get("host"):
            w_item["host"] = w["host"]
        if w.get("runner"):
            w_item["runner"] = w["runner"]
        if w.get("role") == "collab_bot":
            w_item["role"] = "collab_bot"
        if w.get("label"):
            w_item["label"] = str(w["label"])
        w_item["task_id"] = w_task_id
        active_workers_summary.append(w_item)

    dispatcher_status = _build_dispatcher_status(
        active_bots=active_bots,
        open_tasks=still_open,
        task_meta=task_meta,
        hub_db=hub_db,
        now=now,
        task_project_map=task_project_map,
        config=cfg,
    )

    summary: dict[str, Any] = {
        "ok": True,
        "dry_run": bool(args.dry_run),
        "last_run_at": now,
        "runner_ok": runner_ok,
        "remote_hub_online": remote_hub_online,
        "gh_checked": should_check_gh,
        "gh_checked_count": gh_checked_count,
        "active_workers_count": len(active_workers_summary),
        "active_workers": active_workers_summary,
        "active_bots_count": len(active_bots),
        "active_bots": active_bots,
        "dispatcher_status": dispatcher_status,
        "counts": counts,
        "stalled_tasks": [c for c in public_tasks if c["live_state"] == "stalled"],
        "starved_tasks": [c for c in public_tasks if c["live_state"] == "starved"],
        "auto_closed": auto_closed,
        "auto_closed_parents": auto_closed_parents,
        "unlocked_relays": unlocked_relays,
        "nudges": nudges,
        "dispatch_skips": dispatch_skips,
        "flush_offline": flush_res,
        "hub_sync": hub_sync_res,
        "sre_ingested": sre_ingested,
        "cmo_ingested": cmo_ingested,
        "tasks": public_tasks,
    }
    if SUMMARY_ADAPTER is not None:
        summary = SUMMARY_ADAPTER(summary)

    # Step 7: Write summary telemetry into sense_state
    if not args.dry_run and not project_filter:
        state_kv = {
            "last_run_at": str(now),
            "active_workers_json": json.dumps(summary["active_workers"], ensure_ascii=False),
            "active_bots_json": json.dumps(summary["active_bots"], ensure_ascii=False),
            "dispatcher_status_json": json.dumps(summary["dispatcher_status"], ensure_ascii=False),
            "stalled_count": str(counts["stalled"]),
            "starved_count": str(counts["starved"]),
            "remote_hub_online": "true" if remote_hub_online else "false",
            # The same fact under the remote host's own name, for readers that key on the host
            hub_store.remote_host_state_key(cfg): "true" if remote_hub_online else "false",
            "summary_json": json.dumps(
                {k: v for k, v in summary.items() if k != "tasks"},
                ensure_ascii=False,
            ),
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


# Program name shown in usage and status text; a wrapper installed under another name sets it before main()
PROG = "tt sense"
# Flag names accepting the runner listing fixture; a wrapper may add the name its callers already use
PS_FILE_FLAGS: tuple[str, ...] = ("--ps-file", "--runner-ps-file")
# A wrapper that must keep an older output contract installs a function here: it receives the
# finished summary and returns the one that is stored in sense_state and printed.
SUMMARY_ADAPTER: Callable[[dict[str, Any]], dict[str, Any]] | None = None


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="0-Token Live Sensing & Anti-Stall Engine")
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
    ap.add_argument("--headless-ttl-sec", type=int, default=None, help="TTL in seconds for headless session/hook liveness")
    ap.add_argument("--burst-limit", type=int, default=None, help="Max automatic wakes per burst window")
    ap.add_argument(
        "--lock-file",
        default=None,
        help="Single-instance flock path (default: [paths] sense_lock, else beside the tasks DB; 'none' disables)",
    )
    ap.add_argument(*PS_FILE_FLAGS, dest="ps_file", default=None, help="Fixture file replacing runner ps")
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

    stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(int(summary["last_run_at"])))
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    elif summary.get("skipped"):
        print(f"{PROG} skipped | reason={summary.get('skip_reason')} lock={summary.get('lock_file')} | at={stamp}")
    else:
        c = summary["counts"]
        disp = summary.get("dispatcher_status") or {}
        disp_state = "active" if disp.get("active") else "idle"
        remote_label = hub_store.remote_host_state_key(cfg)[: -len("_online")]
        print(
            f"{PROG} ok | workers={summary['active_workers_count']} bots={summary['active_bots_count']} "
            f"dispatcher={disp_state} | "
            f"live={c['live']} stalled={c['stalled']} starved={c['starved']} "
            f"queued={c['queued']} waiting={c['waiting']} idle={c['idle']} | "
            f"{remote_label}={'on' if summary['remote_hub_online'] else 'off'} | "
            f"nudges={len(summary['nudges'])} auto_closed={len(summary['auto_closed'])} "
            f"unlocked={len(summary.get('unlocked_relays', []))} "
            f"sre_ingested={summary.get('sre_ingested', 0)} "
            f"cmo_ingested={summary.get('cmo_ingested', 0)} | "
            f"at={stamp}"
        )
        for t in summary["tasks"]:
            extra = f" worker={t['live_worker']}" if t["live_worker"] else ""
            if t.get("live_stage"):
                extra += f" stage={t['live_stage']}"
            if t["stall_reason"] != "none":
                extra += f" reason={t['stall_reason']}"
            ns = t.get("nudge_state")
            if isinstance(ns, dict):
                cnt = ns.get("nudge_count", 0)
                cap = ns.get("max_nudges", 0)
                ratio = f"{cnt}/{cap}" if cap else str(cnt)
                if ns.get("capped"):
                    extra += f" nudge={ratio}(capped)"
                elif ns.get("status") == "backoff":
                    rem_min = max(1, round(int(ns.get("remaining_sec") or 0) / 60.0))
                    extra += f" nudge={ratio}(backoff={rem_min}m)"
            if t["unmet_deps"]:
                extra += f" after={','.join(t['unmet_deps'])}"
            print(f"  - [{t['live_state'].upper()}] {t['id']} ({t['project']}/{t['state']}){extra}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
