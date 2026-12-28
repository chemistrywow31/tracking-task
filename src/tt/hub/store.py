"""SQLite WAL Hub Store: Anti-Rot Shared Decision Brain, Durable Mailbox, and 0-Token Auto-Relay.

Pure Python 3.9+ standard library only. All project mappings, owner bots, confidential
scopes, and sync rules are loaded from ``tt.config`` (never hardcoded).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any
from urllib.parse import quote

from .. import config as cfg_mod
from .. import messages, model_dispatch
from ..config import FactoryConfig
from . import synonym_match

VALID_PRIORITIES = ("low", "normal", "high", "critical")
FIXED_CATEGORIES = (
    "arch",
    "test_review",
    "delivery",
    "ui_product",
    "ops_cost",
    "security_redline",
)
VALID_CATEGORIES = (*FIXED_CATEGORIES, "general")
VALID_AUTHORITIES = ("auto_decide", "decide_and_notify", "must_ask")
VALID_TTL_CLASSES = ("evergreen", "permanent", "seasonal", "temporary")
# What a peer that only knows the two original classes is sent instead (`[hub_sync] legacy_ttl_compat`)
LEGACY_TTL_CLASS_MAP = {"evergreen": "permanent", "temporary": "seasonal"}

SEASONAL_DECAY_DAYS = 90
SEASONAL_DECAY_FACTOR = 0.6
PROJECT_SPECIFICITY_MULTIPLIER = 1.35
MUST_ASK_MULTIPLIER = 1.25
MUST_ASK_BONUS = 2.0
HIT_DEDUPE_WINDOW_SEC = 30

_EN_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "can",
        "do",
        "for",
        "from",
        "how",
        "if",
        "in",
        "into",
        "is",
        "it",
        "of",
        "on",
        "or",
        "should",
        "that",
        "the",
        "this",
        "to",
        "use",
        "was",
        "what",
        "when",
        "will",
        "with",
    }
)

_CJK_STOP_SINGLE = frozenset(
    "的是了在要不要嗎呢把給用做跟和與或就都也很到從對這那可以會能有個一請問如果需被讓"
)
_CJK_STOP_NGRAMS = frozenset(
    {
        "的是",
        "可以",
        "是否",
        "這個",
        "那個",
        "一個",
        "需要",
        "應該",
        "怎麼",
        "什麼",
        "如果",
        "我們",
        "目前",
        "已經",
        "沒有",
        "相關",
        "進行",
        "處理",
        "方式",
        "要不要",
        "是不是",
        "能不能",
    }
)

_EN_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_.-]*")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")

_NEGATIVE_POLARITY_RE = re.compile(
    r"\b(?:never|forbid|forbidden|block|disallow|disable|refuse|deny|avoid|prohibit|do not|don't)\b|"
    r"(?:禁止|嚴禁|不可|不要|不得|拒絕|阻擋|停用|勿)",
    re.IGNORECASE,
)
_POSITIVE_POLARITY_RE = re.compile(
    r"\b(?:always|allow|enable|prefer|auto|approve|proceed|merge|use)\b|"
    r"(?:允許|啟用|優先|自動|直接|放行|採用)",
    re.IGNORECASE,
)

SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "private key block",
        re.compile(r"-----BEGIN[ \t]+(?:[A-Z0-9]{1,32}[ \t]+){0,6}PRIVATE[ \t]+KEY(?:[ \t]+[A-Z0-9]{1,32}){0,4}-----"),
    ),
    ("GitHub classic PAT", re.compile(r"\bghp_[A-Za-z0-9_]{8,}")),
    ("GitHub fine-grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{8,}")),
    ("API secret key", re.compile(r"(?<![A-Za-z0-9_])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}")),
    ("Slack token", re.compile(r"\bxox[abpr]-[A-Za-z0-9-]{8,}")),
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_-]{16,}")),
    ("AWS access key ID", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Bearer credential", re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{24,}")),
)

HUB_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  topic TEXT NOT NULL,
  decision TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived')),
  supersedes_id TEXT,
  cloud_sync INTEGER NOT NULL DEFAULT 0 CHECK (cloud_sync IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  policy_code TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  when_trigger TEXT NOT NULL DEFAULT '',
  principle TEXT NOT NULL DEFAULT '',
  default_action TEXT NOT NULL DEFAULT '',
  authority TEXT NOT NULL DEFAULT 'decide_and_notify',
  exceptions TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  ttl_class TEXT NOT NULL DEFAULT 'evergreen',
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER,
  last_hit_query_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_decisions_scope_status ON decisions(scope, status, updated_at);

CREATE TABLE IF NOT EXISTS mailbox (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  thread_ref TEXT,
  task_id TEXT,
  contract_path TEXT,
  scope TEXT NOT NULL DEFAULT 'global',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'critical')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'acked')),
  delivery_state TEXT NOT NULL DEFAULT 'queued',
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  last_delivery_error TEXT,
  claimed_by TEXT,
  receipt_note TEXT,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  acked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mailbox_to_status ON mailbox(to_agent, status, created_at);
CREATE INDEX IF NOT EXISTS idx_mailbox_dedupe ON mailbox(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_mailbox_delivery ON mailbox(status, delivery_state);

CREATE TABLE IF NOT EXISTS sense_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nudge_cooldown (
  nudge_key TEXT PRIMARY KEY,
  last_nudged_at INTEGER NOT NULL,
  nudge_count INTEGER NOT NULL DEFAULT 1,
  escalated_gg INTEGER NOT NULL DEFAULT 0 CHECK (escalated_gg IN (0, 1)),
  task_state TEXT NOT NULL DEFAULT '',
  task_stage TEXT NOT NULL DEFAULT '',
  task_last_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS auto_dispatch_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatched_at INTEGER NOT NULL,
  project TEXT NOT NULL,
  task_id TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auto_dispatch_at ON auto_dispatch_log(dispatched_at);

CREATE TABLE IF NOT EXISTS dispatch_skip_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  project TEXT NOT NULL,
  reason TEXT NOT NULL,
  blockers TEXT NOT NULL DEFAULT '',
  blocker_kind TEXT NOT NULL DEFAULT '',
  is_head INTEGER NOT NULL DEFAULT 0 CHECK (is_head IN (0, 1)),
  source TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dispatch_skip_open ON dispatch_skip_log(ended_at, task_id);
CREATE INDEX IF NOT EXISTS idx_dispatch_skip_started ON dispatch_skip_log(started_at);
"""

# Sync rows stamped further ahead than this are treated as clock/test pollution: a future timestamp
# always satisfies `updated_at >= since`, so one such row would be re-sent on every sync forever.
SYNC_FUTURE_SKEW_SEC = 300


def mail_sync_ts(row: dict[str, Any]) -> int:
    """Latest change time of a mailbox row as used by the sync cursors."""

    def _int(val: Any) -> int:
        try:
            return int(val or 0)
        except (TypeError, ValueError):
            return 0

    return max(_int(row.get("created_at")), _int(row.get("claimed_at")), _int(row.get("acked_at")))


def is_future_sync_ts(ts: Any, now: int, skew_sec: int = SYNC_FUTURE_SKEW_SEC) -> bool:
    """True when a sync row claims a time further ahead of `now` than clock skew can explain."""
    try:
        return int(ts or 0) > int(now) + int(skew_sec)
    except (TypeError, ValueError):
        return False


_DECISION_MIGRATION_COLUMNS: tuple[tuple[str, str], ...] = (
    ("policy_code", "TEXT NOT NULL DEFAULT ''"),
    ("category", "TEXT NOT NULL DEFAULT 'general'"),
    ("when_trigger", "TEXT NOT NULL DEFAULT ''"),
    ("principle", "TEXT NOT NULL DEFAULT ''"),
    ("default_action", "TEXT NOT NULL DEFAULT ''"),
    ("authority", "TEXT NOT NULL DEFAULT 'decide_and_notify'"),
    ("exceptions", "TEXT NOT NULL DEFAULT ''"),
    ("evidence", "TEXT NOT NULL DEFAULT ''"),
    ("ttl_class", "TEXT NOT NULL DEFAULT 'evergreen'"),
    ("hit_count", "INTEGER NOT NULL DEFAULT 0"),
    ("last_hit_at", "INTEGER"),
    ("last_hit_query_hash", "TEXT NOT NULL DEFAULT ''"),
)

# Additive mailbox columns for hub DBs created before they existed (never drop or rewrite columns here)
_MAILBOX_MIGRATION_COLUMNS: tuple[tuple[str, str], ...] = (
    # Earliest time the next offline delivery retry may run (0 = retry on the next flush)
    ("next_retry_at", "INTEGER NOT NULL DEFAULT 0"),
)

# Additive nudge_cooldown columns for substantive-progress auto-reset
_NUDGE_COOLDOWN_MIGRATION_COLUMNS: tuple[tuple[str, str], ...] = (
    ("task_state", "TEXT NOT NULL DEFAULT ''"),
    ("task_stage", "TEXT NOT NULL DEFAULT ''"),
    ("task_last_at", "INTEGER NOT NULL DEFAULT 0"),
)

AUTO_RELAY_READY_REASONS = frozenset({"new_ready", "dep_unlocked", "starved_project_idle"})
# How long scheduling telemetry (wake-ups sent, wake-ups skipped) is kept for later review
SCHEDULING_TELEMETRY_RETENTION_SEC = 30 * 86400
DISPATCH_SKIP_REASONS = (
    "single_concurrency_skipped",
    "burst_budget_skipped",
    "project_busy",
    "not_highest_priority",
    "escalated_capped",
)
AUTO_RELAY_STARVED_SIBLING_REASONS = ("new_ready", "dep_unlocked")
HUMAN_HOLD_KEYWORDS = (
    "human",
    "manual",
    "owner",
    "user",
    "approval",
    "approve",
    "confirm",
    "hold",
    "vendor",
    "external",
    "人工",
    "手動",
    "確認",
    "核准",
    "實測",
    "外部",
    "回覆",
    "等待人",
)


class SecretLeakError(ValueError):
    """Raised when text contains high-confidence secret material."""


class ConfidentialRedLineError(ValueError):
    """Raised when confidential data is requested to sync off-machine."""


def _cfg(config: FactoryConfig | None) -> FactoryConfig:
    return config if config is not None else cfg_mod.load_config()


def get_hub_db_path(
    db_path: Path | str | None = None,
    *,
    config: FactoryConfig | None = None,
) -> Path:
    if db_path is not None and str(db_path).strip():
        return Path(str(db_path)).expanduser()
    return _cfg(config).hub_db


def get_tasks_db_path(
    db_path: Path | str | None = None,
    *,
    config: FactoryConfig | None = None,
) -> Path:
    if db_path is not None and str(db_path).strip():
        return Path(str(db_path)).expanduser()
    return _cfg(config).tasks_db


def parse_meta(handoff_ref: str | None) -> dict[str, str]:
    meta: dict[str, str] = {}
    if not handoff_ref:
        return meta
    for part in handoff_ref.split("|"):
        if "=" in part:
            k, v = part.split("=", 1)
            key = k.strip()
            if key:
                meta[key] = v.strip()
    return meta


def format_meta(meta: dict[str, str]) -> str:
    return "|".join(f"{k}={v}" for k, v in meta.items() if v is not None and str(v) != "")


def check_secret_leak(text: str | None) -> str | None:
    """Return an error reason if high-confidence secret patterns are found, else None."""
    if not text:
        return None
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            return f"secret leak blocked: detected {label}; do not persist secrets into shared hub"
    return None


def ensure_no_secret_leak(*texts: str | None) -> None:
    for txt in texts:
        reason = check_secret_leak(txt)
        if reason:
            raise SecretLeakError(reason)


def resolve_runner_cli(config: FactoryConfig | None = None) -> str | None:
    """Resolve optional multi-agent runner CLI via TT_RUNNER_CLI or factory.toml."""
    cfg = _cfg(config)
    candidates = [
        cfg_mod.env("TT_RUNNER_CLI") or None,
        cfg.runner_cli or None,
    ]
    for cand in candidates:
        if not cand:
            continue
        p = Path(cand).expanduser()
        if p.is_file() and os.access(str(p), os.X_OK):
            return str(p)
        resolved = shutil.which(cand)
        if resolved:
            return resolved
    return None


def remote_host_state_key(config: FactoryConfig | None = None) -> str:
    """`sense_state` key holding the default remote host's reachability: `<host>_online`."""
    host = re.sub(r"[^a-z0-9]+", "_", _cfg(config).remote_host.strip().lower()).strip("_")
    return f"{host}_online" if host else "remote_hub_online"


_HUB_CORE_TABLES = frozenset(
    {
        "decisions",
        "mailbox",
        "sense_state",
        "nudge_cooldown",
        "auto_dispatch_log",
        "dispatch_skip_log",
    }
)
_HUB_MIGRATION_INDEXES = frozenset(
    {
        "idx_decisions_cat_status",
        "idx_decisions_policy_code",
    }
)


def _backup_hub_db(conn: sqlite3.Connection, db_path: Path, label: str) -> Path:
    """Create a 0600 consistent SQLite backup of an existing Hub DB before additive ALTER TABLE."""
    resolved = db_path.resolve()
    backup_dir = resolved.parent / "backup"
    if backup_dir.is_symlink():
        raise ValueError("unsafe backup directory")
    backup_dir.mkdir(mode=0o700, exist_ok=True)
    os.chmod(backup_dir, 0o700)
    fd, tmp_name = tempfile.mkstemp(dir=backup_dir, prefix=f".{resolved.stem}.{label}-")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        os.chmod(tmp_path, 0o600)
        dst = sqlite3.connect(str(tmp_path))
        try:
            conn.backup(dst)
            if dst.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise ValueError("hub backup verification failed")
        finally:
            dst.close()
        os.chmod(tmp_path, 0o600)
        final_path = backup_dir / f"{resolved.stem}.{label}-{int(time.time())}-{uuid.uuid4().hex[:8]}.sqlite3"
        os.replace(tmp_path, final_path)
        return final_path
    finally:
        tmp_path.unlink(missing_ok=True)


def ensure_schema(
    conn: sqlite3.Connection,
    config: FactoryConfig | None = None,
    *,
    db_path: Path | None = None,
) -> None:
    """Create Hub tables and apply seamless additive ALTER TABLE migrations.

    With a config, a policy column added to an older DB takes the `[decisions]` default as its
    column default, so rows written before the column existed read as that deployment intends.
    """
    existing_tables = {
        row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    existing_nc_cols = (
        {row[1] for row in conn.execute("PRAGMA table_info(nudge_cooldown)").fetchall()}
        if "nudge_cooldown" in existing_tables
        else set()
    )
    if _HUB_CORE_TABLES <= existing_tables:
        dec_cols = {row[1] for row in conn.execute("PRAGMA table_info(decisions)").fetchall()}
        mb_cols = {row[1] for row in conn.execute("PRAGMA table_info(mailbox)").fetchall()}
        existing_indexes = {
            row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()
        }
        if (
            all(col_name in dec_cols for col_name, _ in _DECISION_MIGRATION_COLUMNS)
            and all(col_name in mb_cols for col_name, _ in _MAILBOX_MIGRATION_COLUMNS)
            and all(col_name in existing_nc_cols for col_name, _ in _NUDGE_COOLDOWN_MIGRATION_COLUMNS)
            and _HUB_MIGRATION_INDEXES <= existing_indexes
        ):
            return

    if (
        db_path is not None
        and str(db_path) != ":memory:"
        and db_path.is_file()
        and "nudge_cooldown" in existing_tables
        and any(col_name not in existing_nc_cols for col_name, _ in _NUDGE_COOLDOWN_MIGRATION_COLUMNS)
    ):
        _backup_hub_db(conn, db_path, "pre-nudge-cols")

    conn.executescript(HUB_SCHEMA_SQL)
    overrides: dict[str, str] = {}
    if config is not None:
        if config.decisions.default_authority in VALID_AUTHORITIES:
            overrides["authority"] = f"TEXT NOT NULL DEFAULT '{config.decisions.default_authority}'"
        if config.decisions.default_ttl_class in VALID_TTL_CLASSES:
            overrides["ttl_class"] = f"TEXT NOT NULL DEFAULT '{config.decisions.default_ttl_class}'"
    existing = {row[1] for row in conn.execute("PRAGMA table_info(decisions)").fetchall()}
    for col_name, col_def in _DECISION_MIGRATION_COLUMNS:
        if col_name not in existing:
            conn.execute(f"ALTER TABLE decisions ADD COLUMN {col_name} {overrides.get(col_name, col_def)}")
    mailbox_cols = {row[1] for row in conn.execute("PRAGMA table_info(mailbox)").fetchall()}
    for col_name, col_def in _MAILBOX_MIGRATION_COLUMNS:
        if col_name not in mailbox_cols:
            conn.execute(f"ALTER TABLE mailbox ADD COLUMN {col_name} {col_def}")
    nudge_cols = {row[1] for row in conn.execute("PRAGMA table_info(nudge_cooldown)").fetchall()}
    for col_name, col_def in _NUDGE_COOLDOWN_MIGRATION_COLUMNS:
        if col_name not in nudge_cols:
            conn.execute(f"ALTER TABLE nudge_cooldown ADD COLUMN {col_name} {col_def}")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_decisions_cat_status ON decisions(category, status, updated_at)"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_decisions_policy_code ON decisions(policy_code, status)")
    conn.commit()


def query_hub_readonly(
    db_path: Path | str | None,
    query_fn: Callable[[sqlite3.Connection], Any],
    *,
    default: Any = None,
    config: FactoryConfig | None = None,
) -> Any:
    """Run a read-only query against an existing Hub DB without running DDL or mutating files.

    Tolerates missing files, `0444` read-only files (falling back to SQLite `immutable=1` for
    read-only WAL files where `-shm` cannot be created), and older schemas missing newer tables.
    """
    cfg = _cfg(config)
    path = get_hub_db_path(db_path, config=cfg)
    if str(path) == ":memory:" or not path.is_file():
        return default
    resolved = path.resolve()
    encoded = quote(str(resolved), safe="/:@")
    for uri_params in ("mode=ro", "mode=ro&immutable=1"):
        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(f"file:{encoded}?{uri_params}", uri=True, timeout=5.0)
            conn.row_factory = sqlite3.Row
            return query_fn(conn)
        except sqlite3.OperationalError:
            if uri_params == "mode=ro":
                continue
            return default
        except sqlite3.Error:
            return default
        finally:
            if conn is not None:
                conn.close()
    return default


def connect_hub(
    db_path: Path | str | None = None,
    *,
    config: FactoryConfig | None = None,
) -> sqlite3.Connection:
    cfg = _cfg(config)
    path = get_hub_db_path(db_path, config=cfg)
    is_memory = str(path) == ":memory:"
    existed = (not is_memory) and path.is_file()
    if not is_memory:
        path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA journal_mode = WAL")
    ensure_schema(conn, cfg, db_path=path if existed else None)
    if not is_memory and path.exists():
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    return conn


def connect_tasks(
    db_path: Path | str | None = None,
    *,
    config: FactoryConfig | None = None,
) -> sqlite3.Connection:
    path = get_tasks_db_path(db_path, config=config)
    conn = sqlite3.connect(str(path), timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def parse_tags(tags: str | list[str] | tuple[str, ...] | None) -> list[str]:
    if tags is None:
        return []
    if isinstance(tags, (list, tuple)):
        raw = [str(t).strip() for t in tags]
    else:
        raw = [part.strip() for part in str(tags).split(",")]
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _decision_row_to_dict(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    try:
        d["tags"] = json.loads(d.get("tags_json") or "[]")
    except (ValueError, TypeError):
        d["tags"] = []
    d.setdefault("policy_code", "")
    d.setdefault("category", "general")
    d.setdefault("when_trigger", "")
    d.setdefault("principle", "")
    d.setdefault("default_action", "")
    d.setdefault("authority", "decide_and_notify")
    d.setdefault("exceptions", "")
    d.setdefault("evidence", "")
    d.setdefault("ttl_class", "evergreen")
    d["hit_count"] = int(d.get("hit_count") or 0)
    d.setdefault("last_hit_query_hash", "")
    return d


def _validate_policy_enums(
    category: str | None,
    authority: str | None,
    ttl_class: str | None,
    config: FactoryConfig | None = None,
) -> tuple[str, str, str]:
    """Normalize the three policy enums; an omitted authority / ttl_class takes the `[decisions]` default."""
    defaults = _cfg(config).decisions
    cat = (category or "general").strip().lower()
    if cat not in VALID_CATEGORIES:
        raise ValueError(f"invalid category '{cat}'; expected one of {', '.join(VALID_CATEGORIES)}")
    auth = (authority or defaults.default_authority).strip().lower()
    if auth not in VALID_AUTHORITIES:
        raise ValueError(f"invalid authority '{auth}'; expected one of {', '.join(VALID_AUTHORITIES)}")
    ttl = (ttl_class or defaults.default_ttl_class).strip().lower()
    if ttl not in VALID_TTL_CLASSES:
        raise ValueError(f"invalid ttl_class '{ttl}'; expected one of {', '.join(VALID_TTL_CLASSES)}")
    return cat, auth, ttl


def mem_put(
    db_path: Path | str | None,
    *,
    scope: str,
    topic: str,
    decision: str = "",
    source: str = "",
    tags: str | list[str] | tuple[str, ...] | None = None,
    supersedes_id: str | None = None,
    cloud_sync: bool = False,
    policy_code: str = "",
    category: str = "general",
    when_trigger: str = "",
    principle: str = "",
    default_action: str = "",
    authority: str | None = None,
    exceptions: str = "",
    evidence: str = "",
    ttl_class: str | None = None,
    now: int | None = None,
    config: FactoryConfig | None = None,
    merge_if_similar: bool = False,
) -> dict[str, Any]:
    """Store one decision policy.

    An omitted `authority` / `ttl_class` takes the `[decisions]` default. Active policies in the same
    scope and category that look like the new one come back as `similar_existing`; with
    `merge_if_similar` the closest one is superseded instead (reported as `merged_from`).
    """
    cfg = _cfg(config)
    scope_clean = (scope or "").strip()
    topic_clean = (topic or "").strip()
    principle_clean = (principle or "").strip()
    action_clean = (default_action or "").strip()
    decision_clean = (decision or "").strip()
    if not decision_clean:
        decision_clean = " | ".join(p for p in (principle_clean, action_clean) if p)
    source_clean = (source or "").strip()
    code_raw = (policy_code or "").strip()
    code_clean = code_raw.upper()
    trigger_clean = (when_trigger or "").strip()
    exceptions_clean = (exceptions or "").strip()
    evidence_clean = (evidence or "").strip()

    if not scope_clean or not topic_clean or not decision_clean:
        raise ValueError("scope, topic, and decision (or principle/default_action) must be non-empty")

    cat_clean, auth_clean, ttl_clean = _validate_policy_enums(category, authority, ttl_class, cfg)
    tag_list = parse_tags(tags)
    ensure_no_secret_leak(
        scope_clean,
        topic_clean,
        decision_clean,
        source_clean,
        ",".join(tag_list),
        code_raw,
        code_clean,
        trigger_clean,
        principle_clean,
        action_clean,
        exceptions_clean,
        evidence_clean,
    )

    is_conf = cfg.is_confidential_scope(scope_clean)
    if is_conf and cloud_sync:
        raise ConfidentialRedLineError(
            f"red-line violation: scope '{scope_clean}' is confidential and MUST NOT set cloud_sync=1"
        )
    sync_flag = 0 if is_conf else (1 if cloud_sync else 0)
    ts = int(time.time()) if now is None else int(now)
    dec_id = f"dec_{time.strftime('%Y%m%d_%H%M%S', time.localtime(ts))}_{uuid.uuid4().hex[:6]}"
    tags_json = json.dumps(tag_list, ensure_ascii=False)

    similar_existing: list[dict[str, Any]] = []
    merged_from: str | None = None
    eff_supersedes = supersedes_id

    with connect_hub(db_path, config=cfg) as conn:
        similar_existing = synonym_match.find_similar_decisions(
            conn,
            scope=scope_clean,
            category=cat_clean,
            policy_code=code_clean,
            topic=topic_clean,
            when_trigger=trigger_clean,
            decision=decision_clean,
            exclude_id=eff_supersedes,
        )
        if merge_if_similar and not eff_supersedes and similar_existing:
            eff_supersedes = similar_existing[0]["id"]
            merged_from = eff_supersedes
            similar_existing = [x for x in similar_existing if x["id"] != eff_supersedes]

        if eff_supersedes:
            old = conn.execute("SELECT id FROM decisions WHERE id = ?", (eff_supersedes,)).fetchone()
            if not old:
                raise LookupError(f"decision to supersede not found: {eff_supersedes}")
            conn.execute(
                "UPDATE decisions SET status = 'superseded', updated_at = ? WHERE id = ?",
                (ts, eff_supersedes),
            )
        # `last_hit_at` is left to the table default: NULL on a fresh hub DB, 0 on one whose column is NOT NULL
        conn.execute(
            """
            INSERT INTO decisions (
              id, scope, topic, decision, source, tags_json, status,
              supersedes_id, cloud_sync, created_at, updated_at,
              policy_code, category, when_trigger, principle, default_action,
              authority, exceptions, evidence, ttl_class, hit_count
            ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
            """,
            (
                dec_id,
                scope_clean,
                topic_clean,
                decision_clean,
                source_clean,
                tags_json,
                eff_supersedes,
                sync_flag,
                ts,
                ts,
                code_clean,
                cat_clean,
                trigger_clean,
                principle_clean,
                action_clean,
                auth_clean,
                exceptions_clean,
                evidence_clean,
                ttl_clean,
            ),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM decisions WHERE id = ?", (dec_id,)).fetchone()
    result = _decision_row_to_dict(row)
    if merged_from:
        result["merged_from"] = merged_from
    if similar_existing:
        result["similar_existing"] = similar_existing
    return result


def mem_supersede(
    db_path: Path | str | None,
    *,
    old_id: str,
    decision: str,
    topic: str | None = None,
    source: str | None = None,
    tags: str | list[str] | tuple[str, ...] | None = None,
    cloud_sync: bool | None = None,
    policy_code: str | None = None,
    category: str | None = None,
    when_trigger: str | None = None,
    principle: str | None = None,
    default_action: str | None = None,
    authority: str | None = None,
    exceptions: str | None = None,
    evidence: str | None = None,
    ttl_class: str | None = None,
    now: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = _cfg(config)
    with connect_hub(db_path, config=cfg) as conn:
        old = conn.execute("SELECT * FROM decisions WHERE id = ?", (old_id,)).fetchone()
        if not old:
            raise LookupError(f"decision not found: {old_id}")
        old_d = _decision_row_to_dict(old)
        eff_scope = old_d["scope"]
        eff_topic = topic.strip() if topic else old_d["topic"]
        eff_source = source.strip() if source is not None else old_d["source"]
        eff_tags = parse_tags(tags) if tags is not None else old_d["tags"]
        if cloud_sync is None:
            eff_sync = bool(old_d["cloud_sync"]) and not cfg.is_confidential_scope(eff_scope)
        else:
            eff_sync = bool(cloud_sync)
    return mem_put(
        db_path,
        scope=eff_scope,
        topic=eff_topic,
        decision=decision,
        source=eff_source,
        tags=eff_tags,
        supersedes_id=old_id,
        cloud_sync=eff_sync,
        policy_code=old_d["policy_code"] if policy_code is None else policy_code,
        category=old_d["category"] if category is None else category,
        when_trigger=old_d["when_trigger"] if when_trigger is None else when_trigger,
        principle=old_d["principle"] if principle is None else principle,
        default_action=old_d["default_action"] if default_action is None else default_action,
        authority=old_d["authority"] if authority is None else authority,
        exceptions=old_d["exceptions"] if exceptions is None else exceptions,
        evidence=old_d["evidence"] if evidence is None else evidence,
        ttl_class=old_d["ttl_class"] if ttl_class is None else ttl_class,
        now=now,
        config=cfg,
    )


def tokenize_bilingual(text: str) -> list[str]:
    """0-token bilingual tokenizer: EN alphanumeric tokens + CJK 2-grams/3-grams with stopword pruning."""
    raw = (text or "").strip().lower()
    if not raw:
        return []
    tokens: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        if tok and tok not in seen:
            seen.add(tok)
            tokens.append(tok)

    for m in _EN_TOKEN_RE.finditer(raw):
        tok = m.group(0).strip("._-")
        if len(tok) < 2 or tok in _EN_STOPWORDS:
            continue
        _add(tok)
        if "-" in tok or "_" in tok:
            for part in re.split(r"[-_]+", tok):
                if len(part) >= 2 and part not in _EN_STOPWORDS:
                    _add(part)

    for m in _CJK_RUN_RE.finditer(raw):
        run = m.group(0)
        n = len(run)
        if n == 1:
            if run not in _CJK_STOP_SINGLE:
                _add(run)
            continue
        for i in range(n - 1):
            bg = run[i : i + 2]
            if bg not in _CJK_STOP_NGRAMS and not all(ch in _CJK_STOP_SINGLE for ch in bg):
                _add(bg)
        if n >= 3:
            for i in range(n - 2):
                tg = run[i : i + 3]
                if tg not in _CJK_STOP_NGRAMS and not all(ch in _CJK_STOP_SINGLE for ch in tg):
                    _add(tg)

    return tokens


def _token_in_field(token: str, field_lower: str) -> bool:
    if not field_lower or not token:
        return False
    if _CJK_RUN_RE.search(token) or len(token) >= 3:
        return token in field_lower
    return bool(re.search(rf"(?<![a-z0-9]){re.escape(token)}(?![a-z0-9])", field_lower))


def _score_decision_fields(row: dict[str, Any], query_tokens: list[str], raw_query_lower: str) -> float:
    score = 0.0
    code = (row.get("policy_code") or "").strip().lower()
    if code and raw_query_lower and _token_in_field(code, raw_query_lower):
        score += 10.0

    when_low = (row.get("when_trigger") or "").lower()
    tags_low = " ".join(str(t) for t in row.get("tags") or []).lower()
    topic_low = (row.get("topic") or "").lower()
    prin_act_low = f"{row.get('principle') or ''} {row.get('default_action') or ''}".lower()
    dec_exc_low = f"{row.get('decision') or ''} {row.get('exceptions') or ''}".lower()

    field_weights: tuple[tuple[str, float], ...] = (
        (when_low, 4.0),
        (tags_low, 3.0),
        (topic_low, 2.5),
        (prin_act_low, 1.5),
        (dec_exc_low, 1.0),
    )

    matched_tokens = 0
    for tok in query_tokens:
        tok_best = 0.0
        for ftext, weight in field_weights:
            if _token_in_field(tok, ftext):
                mult = 1.2 if (len(tok) >= 3 or not _CJK_RUN_RE.search(tok)) else 1.0
                tok_best += weight * mult
        if tok_best > 0.0:
            matched_tokens += 1
            score += tok_best

    if query_tokens and matched_tokens > 0:
        coverage = matched_tokens / len(query_tokens)
        score *= 1.0 + 0.35 * coverage
    return score


def _action_polarity(row: dict[str, Any]) -> int:
    text = f"{row.get('default_action') or ''} {row.get('principle') or ''} {row.get('decision') or ''}"
    has_neg = bool(_NEGATIVE_POLARITY_RE.search(text))
    has_pos = bool(_POSITIVE_POLARITY_RE.search(text))
    if has_neg and not has_pos:
        return -1
    if has_pos and not has_neg:
        return 1
    return 0


def _detect_conflict(top: dict[str, Any], contenders: list[dict[str, Any]]) -> bool:
    if len(contenders) < 2:
        return False
    top_scope = top["scope"]
    top_auth = top["authority"]
    top_cat = top["category"]
    top_pol = _action_polarity(top)
    top_score = float(top["score"])
    top_action = (top.get("default_action") or top.get("decision") or "").strip().lower()

    for other in contenders[1:]:
        if other["scope"] != top_scope:
            continue
        other_score = float(other["score"])
        if top_score <= 0 or (other_score / top_score) < 0.85:
            continue
        if other["authority"] != top_auth:
            return True
        if other["category"] == top_cat and (other_score / top_score) >= 0.90:
            other_pol = _action_polarity(other)
            if top_pol != 0 and other_pol != 0 and top_pol != other_pol:
                return True
            other_action = (other.get("default_action") or other.get("decision") or "").strip().lower()
            if top_action and other_action and top_action != other_action:
                top_topic_toks = set(tokenize_bilingual(top.get("topic") or ""))
                other_topic_toks = set(tokenize_bilingual(other.get("topic") or ""))
                if top_topic_toks and other_topic_toks:
                    overlap = len(top_topic_toks & other_topic_toks) / min(len(top_topic_toks), len(other_topic_toks))
                    if overlap >= 0.5:
                        return True
    return False


def _compact_match_item(d: dict[str, Any], *, score: float, decayed: bool) -> dict[str, Any]:
    return {
        "id": d["id"],
        "policy_code": d.get("policy_code", ""),
        "scope": d["scope"],
        "category": d.get("category", "general"),
        "authority": d.get("authority", "decide_and_notify"),
        "topic": d["topic"],
        "when_trigger": d.get("when_trigger", ""),
        "principle": d.get("principle", ""),
        "default_action": d.get("default_action", ""),
        "decision": d["decision"],
        "exceptions": d.get("exceptions", ""),
        "ttl_class": d.get("ttl_class", "evergreen"),
        "score": round(score, 3),
        "decayed": decayed,
        "hit_count": int(d.get("hit_count") or 0),
        "last_hit_at": d.get("last_hit_at"),
    }


def _hit_query_fingerprint(project: str | None, category: str | None, query: str) -> str:
    norm_proj = str(project or "").strip().lower()
    norm_cat = str(category or "").strip().lower()
    norm_q = " ".join(str(query or "").strip().lower().split())
    raw = f"{norm_proj}|{norm_cat}|{norm_q}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _record_policy_hit(
    db_path: Path | str | None,
    policy: dict[str, Any],
    q_hash: str,
    ts: int,
    dedupe_window_sec: int,
    cfg: FactoryConfig,
) -> bool:
    """Count one hit on the matched policy unless the same query hit it within the dedupe window."""
    win = max(0, int(dedupe_window_sec))
    conn = connect_hub(db_path, config=cfg)
    try:
        if win > 0:
            cur = conn.execute(
                """
                UPDATE decisions
                SET hit_count = COALESCE(hit_count, 0) + 1,
                    last_hit_at = MAX(COALESCE(last_hit_at, 0), ?),
                    last_hit_query_hash = ?
                WHERE id = ?
                  AND NOT (
                    COALESCE(last_hit_query_hash, '') = ?
                    AND COALESCE(last_hit_at, 0) > 0
                    AND ? >= COALESCE(last_hit_at, 0)
                    AND (? - COALESCE(last_hit_at, 0)) < ?
                  )
                """,
                (ts, q_hash, policy["id"], q_hash, ts, ts, win),
            )
        else:
            cur = conn.execute(
                """
                UPDATE decisions
                SET hit_count = COALESCE(hit_count, 0) + 1,
                    last_hit_at = MAX(COALESCE(last_hit_at, 0), ?),
                    last_hit_query_hash = ?
                WHERE id = ?
                """,
                (ts, q_hash, policy["id"]),
            )
        if cur.rowcount <= 0:
            return False
        conn.commit()
    finally:
        conn.close()
    policy["hit_count"] = int(policy["hit_count"]) + 1
    if "last_hit_at" in policy:
        policy["last_hit_at"] = max(int(policy.get("last_hit_at") or 0), ts)
    return True


def _mem_match_synonym(
    db_path: Path | str | None,
    query: str,
    *,
    project: str | None,
    category: str | None,
    limit: int,
    record_hit: bool,
    dedupe_window_sec: int,
    now: int | None,
    cfg: FactoryConfig,
) -> dict[str, Any]:
    """Policy match for `[decisions] matcher = "synonym"` (see synonym_match)."""
    ts = int(time.time()) if now is None else int(now)
    safe_limit = max(1, min(50, int(limit)))
    raw_query = str(query or "").strip()

    norm_proj: str | None = None
    project_scopes: set[str] = set()
    allowed_scopes: list[str] = []
    if project and str(project).strip():
        raw_p = str(project).strip()
        if raw_p.lower().startswith("project:"):
            raw_p = raw_p.split(":", 1)[1].strip()
        if raw_p:
            norm_proj = cfg.norm_project(raw_p)
            project_scopes.add(f"project:{norm_proj}")
            if raw_p != norm_proj:
                project_scopes.add(f"project:{raw_p}")
            if raw_p.lower() != norm_proj:
                project_scopes.add(f"project:{raw_p.lower()}")
            allowed_scopes = ["global", *sorted(project_scopes)]

    cat_clean: str | None = None
    if category and str(category).strip():
        cat_clean = _validate_policy_enums(category, None, None, cfg)[0]

    base = {"ok": True, "query": raw_query, "project": norm_proj, "category": cat_clean}
    if not raw_query:
        return {
            **base,
            "verdict": "NO_MATCH_OR_CONFLICT",
            "conflict": False,
            "reason": "empty_query",
            "primary_policy": None,
            "recommended_policy": None,
            "count": 0,
            "matches": [],
            "recorded_hit": False,
            "hit_deduped": False,
        }

    # Hard SQL filter: active + scope pruning + category, with security_redline always in scope
    sql = "SELECT * FROM decisions WHERE status = 'active'"
    params: list[Any] = []
    if allowed_scopes:
        placeholders = ",".join("?" for _ in allowed_scopes)
        sql += f" AND scope IN ({placeholders})"
        params.extend(allowed_scopes)
    if cat_clean:
        if cat_clean == "security_redline":
            sql += " AND category = 'security_redline'"
        else:
            sql += " AND category IN (?, 'security_redline')"
            params.append(cat_clean)

    with connect_hub(db_path, config=cfg) as conn:
        rows = conn.execute(sql, params).fetchall()

    defaults = (cfg.decisions.default_authority, cfg.decisions.default_ttl_class)
    top_matches = synonym_match.score_and_rank(
        rows,
        raw_query,
        project_scopes=project_scopes,
        now=ts,
        limit=safe_limit,
        synonym_map=synonym_match.build_synonym_map(cfg.decisions.synonym_groups or None),
        project_multiplier=PROJECT_SPECIFICITY_MULTIPLIER,
        seasonal_decay_days=SEASONAL_DECAY_DAYS,
        seasonal_decay_factor=SEASONAL_DECAY_FACTOR,
        defaults=defaults,
    )
    verdict, reason, primary_policy = synonym_match.synthesize_verdict(top_matches, project_scopes)

    recorded_hit = False
    hit_deduped = False
    if record_hit and primary_policy is not None:
        recorded_hit = _record_policy_hit(
            db_path, primary_policy, _hit_query_fingerprint(norm_proj, cat_clean, raw_query), ts, dedupe_window_sec, cfg
        )
        hit_deduped = not recorded_hit

    return {
        **base,
        "verdict": verdict,
        "conflict": reason == "conflicting_policies",
        "reason": reason,
        "primary_policy": primary_policy,
        "recommended_policy": primary_policy,
        "count": len(top_matches),
        "matches": top_matches,
        "recorded_hit": recorded_hit,
        "hit_deduped": hit_deduped,
    }


def mem_match(
    db_path: Path | str | None,
    query: str,
    *,
    project: str | None = None,
    scope: str | None = None,
    category: str | None = None,
    limit: int = 5,
    record_hit: bool = True,
    dedupe_window_sec: int = HIT_DEDUPE_WINDOW_SEC,
    now: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    """6-step Context-Rot-Proof policy retrieval with O(1) compact output and deterministic verdict."""
    cfg = _cfg(config)
    if cfg.decisions.matcher == "synonym":
        return _mem_match_synonym(
            db_path,
            query,
            project=project,
            category=category,
            limit=limit,
            record_hit=record_hit,
            dedupe_window_sec=dedupe_window_sec,
            now=now,
            cfg=cfg,
        )
    ts = int(time.time()) if now is None else int(now)
    safe_limit = max(1, min(20, int(limit)))

    norm_proj = cfg.norm_project(project) if project else ""
    target_project_scope = f"project:{norm_proj}" if norm_proj else ""
    explicit_scope = (scope or "").strip()
    if explicit_scope and not target_project_scope and explicit_scope.startswith("project:"):
        target_project_scope = explicit_scope

    cat_filter: str | None = None
    if category and str(category).strip().lower() not in ("", "all"):
        cat_clean = str(category).strip().lower()
        if cat_clean not in VALID_CATEGORIES:
            raise ValueError(f"invalid category '{cat_clean}'; expected one of {', '.join(VALID_CATEGORIES)}")
        cat_filter = cat_clean

    # Step 1: Hard SQL pruning (status='active', scope narrowing, category + always-on security_redline)
    sql = "SELECT * FROM decisions WHERE status = 'active'"
    params: list[Any] = []
    if explicit_scope:
        if explicit_scope == "global":
            sql += " AND scope = 'global'"
        else:
            sql += " AND scope IN ('global', ?)"
            params.append(explicit_scope)
    elif norm_proj:
        sql += " AND scope IN ('global', ?, ?)"
        params.extend([target_project_scope, norm_proj])

    if cat_filter is not None:
        sql += " AND category IN (?, 'security_redline')"
        params.append(cat_filter)

    sql += " ORDER BY updated_at DESC, created_at DESC"

    with connect_hub(db_path, config=cfg) as conn:
        candidates = [_decision_row_to_dict(r) for r in conn.execute(sql, params).fetchall()]

    # Step 2: 0-token bilingual EN + CJK 2-gram/3-gram tokenization
    raw_query = (query or "").strip()
    raw_query_lower = raw_query.lower()
    query_tokens = tokenize_bilingual(raw_query)

    # Step 3 & 4: Weighted field scoring + project specificity + must_ask boost + 90d seasonal decay
    scored: list[tuple[float, int, int, dict[str, Any]]] = []
    decay_threshold = SEASONAL_DECAY_DAYS * 86400

    for d in candidates:
        if raw_query:
            if not query_tokens:
                # Fallback substring match if query only had short/stopword chars
                hay = f"{d['topic']} {d['when_trigger']} {d['decision']}".lower()
                base = 1.0 if raw_query_lower in hay else 0.0
            else:
                base = _score_decision_fields(d, query_tokens, raw_query_lower)
            if base <= 0.0:
                continue
        else:
            base = 1.0

        score = base
        if target_project_scope and d["scope"] in (target_project_scope, norm_proj):
            score *= PROJECT_SPECIFICITY_MULTIPLIER

        decayed = False
        if d.get("ttl_class") == "seasonal":
            ref_ts = int(d.get("last_hit_at") or d.get("updated_at") or d.get("created_at") or ts)
            if (ts - ref_ts) >= decay_threshold:
                score *= SEASONAL_DECAY_FACTOR
                decayed = True

        if d.get("authority") == "must_ask":
            score = score * MUST_ASK_MULTIPLIER + MUST_ASK_BONUS
        elif d.get("category") == "security_redline":
            score *= 1.15

        item = _compact_match_item(d, score=score, decayed=decayed)
        must_rank = 0 if item["authority"] == "must_ask" else 1
        scored.append((score, -must_rank, int(d.get("updated_at") or 0), item))

    scored.sort(key=lambda t: (t[0], t[1], t[2]), reverse=True)
    top_items = [t[3] for t in scored[:safe_limit]]

    # Step 5: Deterministic verdict & conflict detection
    conflict = False
    primary_policy: dict[str, Any] | None = None
    if not top_items:
        verdict = "NO_MATCH_OR_CONFLICT"
        reason = "no_matching_policy"
    else:
        best = top_items[0]
        best_score = float(best["score"])
        contenders = [m for m in top_items if best_score > 0 and float(m["score"]) >= 0.75 * best_score]
        must_ask_hits = [m for m in top_items if m["authority"] == "must_ask" and float(m["score"]) >= 0.5 * best_score]
        if must_ask_hits:
            verdict = "MUST_ASK"
            reason = "must_ask_policy_matched"
            # Ensure the winning must_ask policy is placed first for human clarity.
            if best["authority"] != "must_ask":
                winner = must_ask_hits[0]
                top_items = [winner, *[m for m in top_items if m["id"] != winner["id"]]]
            primary_policy = top_items[0]
        elif _detect_conflict(best, contenders):
            verdict = "NO_MATCH_OR_CONFLICT"
            conflict = True
            reason = "conflicting_policies"
            primary_policy = None
        elif best["authority"] == "auto_decide":
            verdict = "AUTO_DECIDE"
            reason = "auto_decide_policy_matched"
            primary_policy = top_items[0]
        else:
            verdict = "DECIDE_AND_NOTIFY"
            reason = "decide_and_notify_policy_matched"
            primary_policy = top_items[0]

    # Step 6: Atomic primary-policy hit recording with lightweight anti-inflation dedupe
    recorded_hit = False
    hit_deduped = False
    if record_hit and primary_policy is not None:
        recorded_hit = _record_policy_hit(
            db_path, primary_policy, _hit_query_fingerprint(norm_proj, cat_filter, raw_query), ts, dedupe_window_sec, cfg
        )
        hit_deduped = not recorded_hit

    return {
        "ok": True,
        "verdict": verdict,
        "conflict": conflict,
        "reason": reason,
        "query": raw_query,
        "project": norm_proj or None,
        "scope": explicit_scope or (target_project_scope or None),
        "category": cat_filter,
        "query_tokens": query_tokens,
        "total_candidates": len(candidates),
        "matched_count": len(scored),
        "matches": top_items,
        "recommended_policy": primary_policy,
        "primary_policy": primary_policy,
        "recorded_hit": recorded_hit,
        "hit_deduped": hit_deduped,
    }


def mem_stale_candidates(
    db_path: Path | str | None,
    *,
    days: int = SEASONAL_DECAY_DAYS,
    scope: str | None = None,
    now: int | None = None,
    config: FactoryConfig | None = None,
    older_than_days: int | None = None,
) -> list[dict[str, Any]]:
    """Return active seasonal/temporary policies untouched for >= ``days`` days."""
    cfg = _cfg(config)
    ts = int(time.time()) if now is None else int(now)
    if older_than_days is not None:
        days = older_than_days
    cutoff = ts - max(1, int(days)) * 86400
    sql = """
    SELECT * FROM decisions
    WHERE status = 'active'
      AND ttl_class IN ('seasonal', 'temporary')
      AND COALESCE(NULLIF(last_hit_at, 0), updated_at, created_at) <= ?
    """
    params: list[Any] = [cutoff]
    if scope:
        sql += " AND scope = ?"
        params.append(scope.strip())
    sql += " ORDER BY COALESCE(NULLIF(last_hit_at, 0), updated_at, created_at) ASC"

    with connect_hub(db_path, config=cfg) as conn:
        rows = conn.execute(sql, params).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        d = _decision_row_to_dict(r)
        ref_ts = int(d.get("last_hit_at") or d.get("updated_at") or d.get("created_at") or ts)
        d["idle_days"] = round(max(0, ts - ref_ts) / 86400.0, 1)
        d["days_since_touch"] = max(0, ts - ref_ts) // 86400
        out.append(d)
    return out


def mem_search(
    db_path: Path | str | None,
    query: str,
    *,
    scope: str | None = None,
    category: str | None = None,
    include_inactive: bool = False,
    limit: int = 20,
    config: FactoryConfig | None = None,
) -> list[dict[str, Any]]:
    cfg = _cfg(config)
    tokens = [tok.lower() for tok in query.strip().split() if tok.strip()]
    sql = "SELECT * FROM decisions WHERE 1=1"
    params: list[Any] = []
    if not include_inactive:
        sql += " AND status = 'active'"
    if scope:
        sql += " AND scope = ?"
        params.append(scope.strip())
    if category:
        sql += " AND category = ?"
        params.append(category.strip().lower())
    sql += " ORDER BY updated_at DESC, created_at DESC"

    with connect_hub(db_path, config=cfg) as conn:
        rows = conn.execute(sql, params).fetchall()

    results: list[tuple[int, int, dict[str, Any]]] = []
    for r in rows:
        d = _decision_row_to_dict(r)
        haystack = " ".join(
            [
                d.get("policy_code") or "",
                d.get("topic") or "",
                d.get("when_trigger") or "",
                d.get("principle") or "",
                d.get("default_action") or "",
                d.get("decision") or "",
                d.get("exceptions") or "",
                d.get("tags_json") or "",
                d.get("source") or "",
                d.get("scope") or "",
            ]
        ).lower()
        if tokens and not all(tok in haystack for tok in tokens):
            continue
        topic_low = (d.get("topic") or "").lower()
        score = sum(2 if tok in topic_low else 1 for tok in tokens)
        results.append((score, int(d["updated_at"]), d))

    results.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in results[: max(1, int(limit))]]


def mem_list(
    db_path: Path | str | None,
    *,
    scope: str | None = None,
    category: str | None = None,
    include_inactive: bool = False,
    limit: int = 30,
    config: FactoryConfig | None = None,
) -> list[dict[str, Any]]:
    cfg = _cfg(config)
    sql = "SELECT * FROM decisions WHERE 1=1"
    params: list[Any] = []
    if not include_inactive:
        sql += " AND status = 'active'"
    if scope:
        sql += " AND scope = ?"
        params.append(scope.strip())
    if category:
        sql += " AND category = ?"
        params.append(category.strip().lower())
    sql += " ORDER BY updated_at DESC, created_at DESC LIMIT ?"
    params.append(max(1, int(limit)))
    with connect_hub(db_path, config=cfg) as conn:
        rows = conn.execute(sql, params).fetchall()
    return [_decision_row_to_dict(r) for r in rows]


def mem_export_summary(
    db_path: Path | str | None,
    *,
    scope: str | None = None,
    limit: int = 25,
    config: FactoryConfig | None = None,
) -> str:
    rows = mem_list(db_path, scope=scope, include_inactive=False, limit=limit, config=config)
    if not rows:
        return "_(no active decisions)_"
    lines = ["# Shared Decisions Summary"]
    for d in rows:
        sync_tag = "local-only" if d["cloud_sync"] == 0 else "syncable"
        code_tag = f"{d['policy_code']} " if d.get("policy_code") else ""
        lines.append(
            f"- **[{d['scope']}/{d['category']}/{d['authority']}] {code_tag}{d['topic']}** "
            f"(`{d['id']}`, {sync_tag}): {d['decision']}"
        )
    return "\n".join(lines)


_RUNNER_SYSTEM_SENDER_RE = re.compile(r"^(?:sys|notify):[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def runner_system_sender(from_agent: str | None = None, *, config: FactoryConfig | None = None) -> str:
    """Sender name for a wake-up sent outside a runner session.

    A mail already written by a system sender (`sys:*` / `notify:*`) keeps its name; anything else
    (a bot or person the scheduler must not impersonate) falls back to the configured `runner_sender`.
    """
    raw = (from_agent or "").strip()
    if _RUNNER_SYSTEM_SENDER_RE.match(raw):
        return raw
    fallback = _cfg(config).runner_sender.strip()
    return fallback if _RUNNER_SYSTEM_SENDER_RE.match(fallback) else ""


def has_runner_identity(
    *,
    config: FactoryConfig | None = None,
    env: Mapping[str, str] | None = None,
) -> bool | None:
    """Whether the calling process is inside a runner session that names the sender implicitly.

    None when `runner_identity_env` is not configured: the caller cannot tell, so nothing changes.
    """
    names = _cfg(config).runner_identity_env
    if not names:
        return None
    source = os.environ if env is None else env
    return any((source.get(name) or "").strip() for name in names)


_SESSION_TARGET_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}_session_id:")
_RUNNER_SEND_ARGS = ("orchestration", "send")


def runner_route(target: str, *, config: FactoryConfig | None = None) -> tuple[list[str] | None, str | None]:
    """Runner send arguments and remote host for a mail recipient.

    `bot:<name>` goes to the host `[bot_hosts]` gives it (local when it has none); a session address
    is always local; `remote:<host>:<agent>` and `<host>:<agent>` for a configured remote host go to
    that host. Anything else is not a runner address: (None, None).
    """
    cfg = _cfg(config)
    raw = (target or "").strip()
    if raw.startswith(("bot:", "session:")) or _SESSION_TARGET_RE.match(raw):
        host = cfg.host_for_bot(raw) if raw.startswith("bot:") else None
        if host:
            return [*_RUNNER_SEND_ARGS, "--on", host, "--to", raw, "--type", "handoff"], host
        return [*_RUNNER_SEND_ARGS, "--to", raw, "--type", "handoff"], None
    host = agent = ""
    if raw.startswith("remote:"):
        parts = raw.split(":", 2)
        if len(parts) == 3:
            host, agent = parts[1].strip(), parts[2].strip()
    else:
        head, _, rest = raw.partition(":")
        if head and head in cfg.remote_hosts():
            host, agent = head, rest.strip()
    if not host or not agent:
        return None, None
    if not agent.startswith("bot:"):
        agent = f"bot:{agent}"
    return [*_RUNNER_SEND_ARGS, "--on", host, "--to", agent, "--type", "handoff"], host


def run_runner_send(
    runner_bin: str,
    send_args: list[str],
    *,
    subject: str,
    body: str,
    from_agent: str | None = None,
    timeout: float = 15,
    config: FactoryConfig | None = None,
) -> tuple[bool, str]:
    """Run one runner send, naming a system sender when the caller has no session of its own.

    Returns (ok, detail): stdout on success, the runner's own error text on failure. A runner CLI
    resolves the sender from the session it is called in. A scheduler has no session, so the send
    is refused before it reaches anyone. When `runner_identity_env` is configured and none of those
    variables is set, the call names a system sender with `--from`; inside a session it never does.
    If the runner answers with one of `runner_sender_retry_markers`, the send is repeated once the
    other way round; such a refusal happens before delivery, so nothing is ever sent twice.
    Raises subprocess.TimeoutExpired / OSError like subprocess.run.
    """
    cfg = _cfg(config)
    sender = runner_system_sender(from_agent, config=cfg)
    with_sender = bool(sender) and has_runner_identity(config=cfg) is False

    def _send(use_sender: bool) -> tuple[bool, str]:
        # `--from` goes last so the positional layout of the command stays what it has always been
        full_cmd = [
            runner_bin,
            *send_args,
            "--subject",
            subject[:180],
            "--body",
            body[:3500],
            *(["--from", sender] if use_sender else []),
        ]
        proc = subprocess.run(full_cmd, capture_output=True, text=True, timeout=timeout, check=False)
        if proc.returncode == 0:
            return True, (proc.stdout or "").strip()
        return False, (proc.stderr or proc.stdout or f"rc={proc.returncode}").strip()

    ok, detail = _send(with_sender)
    if ok or not sender or not any(m and m in detail for m in cfg.runner_sender_retry_markers):
        return ok, detail
    ok, retry_detail = _send(not with_sender)
    if ok:
        return True, retry_detail
    return False, f"{retry_detail} (first attempt: {detail[:120]})"


def deliver_runner_handoff(
    *,
    to_agent: str,
    subject: str,
    body: str,
    dry_run: bool = False,
    config: FactoryConfig | None = None,
    from_agent: str | None = None,
    remote_host_online: bool | None = None,
) -> tuple[str, str | None, bool]:
    """Single non-blocking runner delivery attempt. Returns (delivery_state, error_or_detail, attempted).

    Never retries in a loop. `from_agent` is the mail's sender; it names the runner sender only when
    this process has no runner session of its own (see run_runner_send). `remote_host_online=False`
    (the caller already probed the remote host) queues mail for that host without spawning anything,
    so a known outage costs neither a subprocess nor a delivery attempt.
    """
    if dry_run:
        return "dry_run", "skipped (dry-run)", False

    cfg = _cfg(config)
    target = to_agent.strip()
    cmd_args, remote_host = runner_route(target, config=cfg)
    if not cmd_args:
        return "queued", f"non-runner target ({target}); stored in durable mailbox", False
    if remote_host and remote_host_online is False:
        return "offline_queued", f"remote host {remote_host} offline", False
    if cfg_mod.env("TT_MAIL_SKIP_WAKE") == "1":
        return "skipped", "wake disabled via env", False

    runner_bin = resolve_runner_cli(cfg)
    if not runner_bin:
        return "offline_queued", "runner CLI not found", True

    try:
        ok, detail = run_runner_send(
            runner_bin, cmd_args, subject=subject, body=body, from_agent=from_agent, config=cfg
        )
        if ok:
            return cfg.delivered_state(), None, True
        return "offline_queued", detail[:300], True
    except subprocess.TimeoutExpired:
        return "offline_queued", "runner wake delivery timed out (15s)", True
    except (OSError, subprocess.SubprocessError) as exc:
        return "offline_queued", str(exc)[:300], True


def format_mail_wake_body(mail: dict[str, Any]) -> str:
    lines = [
        f"Mail ID: {mail['id']}",
        f"From: {mail['from_agent']}",
        f"To: {mail['to_agent']}",
        f"Priority: {mail['priority']}",
    ]
    if mail.get("thread_ref"):
        lines.append(f"Thread Ref: {mail['thread_ref']}")
    if mail.get("task_id"):
        lines.append(f"Task ID: {mail['task_id']}")
    if mail.get("contract_path"):
        lines.append(f"Contract: {mail['contract_path']}")
    body = mail["body"]
    receipt = f'Receipt: `tt mail ack {mail["id"]} --by {mail["to_agent"]} --note "<summary>"`'
    envelope = "\n".join([*lines, "", "", "", receipt])
    if body.split("\n")[-1].startswith("TT_MODEL_V1 "):
        body = model_dispatch.fit_relay_body(body, 3500 - len(envelope))
    return "\n".join([*lines, "", body, "", receipt])


PLACEHOLDER_BOT_NAMES: frozenset[str] = frozenset(
    {
        "lead",
        "tbd",
        "todo",
        "placeholder",
        "example",
        "unknown",
        "none",
        "null",
        "changeme",
        "replace_me",
        "replaceme",
        "your_bot",
        "your-bot",
        "name",
        "bot",
        "xxx",
    }
)
_MAIL_PREFIX_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
_MAIL_TOKEN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_MAIL_SUFFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_PLACEHOLDER_TEMPLATE_RE = re.compile(r"^(?:<.*>|\{.*\}|\$\{.*\}|\[.*\])$")
_MAIL_RECIPIENT_HINT = (
    "expected a prefixed address such as 'bot:<name>', 'ui:<name>', 'sys:<name>', 'cli:<name>', "
    "'cmo:<name>', 'grok:<name>', 'dispatch:<id>', 'session:<id>', '<runner>_session_id:<id>', "
    "or 'remote:<host>:<agent>'"
)


def _check_bot_name(name: str, raw: str) -> None:
    if not name:
        raise ValueError(f"invalid recipient '{raw}': missing bot name after prefix ({_MAIL_RECIPIENT_HINT})")
    if _PLACEHOLDER_TEMPLATE_RE.match(name) or name.lower() in PLACEHOLDER_BOT_NAMES:
        raise ValueError(
            f"invalid recipient '{raw}': '{name}' is a reserved placeholder name; "
            "configure a concrete recipient (e.g. set [projects.<slug>] owner_bot or [defaults] owner_bot in factory.toml)"
        )
    if not _MAIL_TOKEN_RE.match(name):
        raise ValueError(f"invalid recipient '{raw}': invalid bot name '{name}' (use letters, digits, '.', '_' or '-')")


def _validate_remote_target(target: str, raw: str) -> None:
    if not target:
        raise ValueError(f"invalid recipient '{raw}': missing remote target")
    if ":" in target:
        t_prefix, _, t_rest = target.partition(":")
        if t_prefix.lower() == "bot":
            _check_bot_name(t_rest, raw)
            if t_prefix != "bot":
                raise ValueError(
                    f"invalid recipient '{raw}': inner namespace prefix must be lowercase 'bot:'"
                )
            return
        raise ValueError(
            f"invalid recipient '{raw}': invalid remote target '{target}' (expected '<agent>' or 'bot:<agent>')"
        )
    _check_bot_name(target, raw)


def validate_mail_recipient(to_agent: str | None, *, config: FactoryConfig | None = None) -> str:
    """Validate a mailbox recipient address across CLI, core, MCP, Hub HTTP, offline flush, and UI.

    Rejects empty values, leading/trailing/embedded whitespace or control chars, bare names missing
    a namespace prefix, uppercase or invalid prefixes, malformed inner remote targets, and reserved
    placeholder bot names (such as ``bot:Lead``, ``bot:TBD``, ``bot:<...>``).
    """
    if not isinstance(to_agent, str) or not to_agent:
        raise ValueError(f"invalid recipient '': recipient must be non-empty ({_MAIL_RECIPIENT_HINT})")
    if to_agent != to_agent.strip() or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in to_agent):
        raise ValueError(f"invalid recipient {to_agent!r}: whitespace and control characters are not allowed")
    raw = to_agent

    if _SESSION_TARGET_RE.match(raw):
        _, _, sess_id = raw.partition(":")
        if not sess_id or _PLACEHOLDER_TEMPLATE_RE.match(sess_id) or not _MAIL_SUFFIX_RE.match(sess_id):
            raise ValueError(f"invalid recipient '{raw}': missing or malformed session id")
        return raw

    if ":" not in raw:
        raise ValueError(
            f"invalid recipient '{raw}': missing namespace prefix "
            f"(did you mean 'bot:{raw}'? {_MAIL_RECIPIENT_HINT})"
        )

    prefix, _, rest = raw.partition(":")
    if prefix == "remote":
        host, sep, agent = rest.partition(":")
        if not sep or not host or not agent:
            raise ValueError(f"invalid recipient '{raw}': expected 'remote:<host>:<agent>'")
        if _PLACEHOLDER_TEMPLATE_RE.match(host) or not _MAIL_TOKEN_RE.match(host):
            raise ValueError(f"invalid recipient '{raw}': invalid remote host '{host}'")
        _validate_remote_target(agent, raw)
        return raw

    cfg = _cfg(config)
    if prefix in cfg.remote_hosts():
        _validate_remote_target(rest, raw)
        return raw

    if prefix.lower() == "bot":
        _check_bot_name(rest, raw)
        if prefix != "bot":
            raise ValueError(f"invalid recipient '{raw}': namespace prefix must be lowercase 'bot:' (use 'bot:{rest}')")
        return raw

    if not _MAIL_PREFIX_RE.match(prefix):
        if _MAIL_PREFIX_RE.match(prefix.lower()):
            raise ValueError(f"invalid recipient '{raw}': namespace prefix must be lowercase '{prefix.lower()}:'")
        raise ValueError(f"invalid recipient '{raw}': invalid namespace prefix '{prefix}:' ({_MAIL_RECIPIENT_HINT})")

    if not rest or _PLACEHOLDER_TEMPLATE_RE.match(rest) or not _MAIL_SUFFIX_RE.match(rest):
        raise ValueError(f"invalid recipient '{raw}': missing or invalid target after '{prefix}:'")
    return raw


def mail_send(
    db_path: Path | str | None,
    *,
    from_agent: str,
    to_agent: str,
    subject: str,
    body: str,
    thread_ref: str | None = None,
    task_id: str | None = None,
    contract_path: str | None = None,
    scope: str = "global",
    priority: str = "normal",
    dedupe_key: str | None = None,
    wake: bool = False,
    dry_run: bool = False,
    now: int | None = None,
    config: FactoryConfig | None = None,
    remote_host_online: bool | None = None,
    dedupe_all_statuses: bool = False,
) -> dict[str, Any]:
    cfg = _cfg(config)
    if priority not in VALID_PRIORITIES:
        raise ValueError(f"invalid priority: {priority}")
    clean_from = (from_agent or "").strip() if isinstance(from_agent, str) else ""
    if not clean_from:
        raise ValueError("from_agent must be non-empty")
    clean_to = validate_mail_recipient(to_agent, config=cfg)
    ensure_no_secret_leak(subject, body)

    ts = int(time.time()) if now is None else int(now)
    mail_id = f"mail_{time.strftime('%Y%m%d_%H%M%S', time.localtime(ts))}_{uuid.uuid4().hex[:6]}"
    eff_thread = thread_ref or mail_id

    mail_preview = {
        "id": mail_id,
        "from_agent": clean_from,
        "to_agent": clean_to,
        "subject": subject.strip(),
        "body": body,
        "thread_ref": eff_thread,
        "task_id": task_id,
        "contract_path": contract_path,
        "scope": (scope or "global").strip(),
        "priority": priority,
    }

    # Atomic reservation path (check ALL statuses + insert inside BEGIN IMMEDIATE BEFORE waking).
    # Guarantees at most one mailbox row and at most one external wake under concurrent callers.
    if dedupe_all_statuses and dedupe_key and not dry_run:
        conn = connect_hub(db_path, config=cfg)
        try:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT * FROM mailbox WHERE dedupe_key = ? ORDER BY created_at DESC LIMIT 1",
                (dedupe_key,),
            ).fetchone()
            if existing is not None:
                conn.rollback()
                return {"ok": True, "deduped": True, "mail": dict(existing)}
            conn.execute(
                """
                INSERT INTO mailbox (
                  id, from_agent, to_agent, subject, body, thread_ref, task_id,
                  contract_path, scope, priority, status, delivery_state,
                  delivery_attempts, last_delivery_error, claimed_by, receipt_note,
                  dedupe_key, created_at, claimed_at, acked_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'queued', 0, NULL, NULL, NULL, ?, ?, NULL, NULL)
                """,
                (
                    mail_id,
                    mail_preview["from_agent"],
                    mail_preview["to_agent"],
                    mail_preview["subject"],
                    mail_preview["body"],
                    eff_thread,
                    task_id,
                    contract_path,
                    mail_preview["scope"],
                    priority,
                    dedupe_key,
                    ts,
                ),
            )
            conn.commit()
            reserved_row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        except Exception:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            raise
        finally:
            conn.close()

        if not wake:
            return {"ok": True, "deduped": False, "mail": dict(reserved_row)}

        wake_body = format_mail_wake_body(mail_preview)
        delivery_state, last_err, attempted = deliver_runner_handoff(
            to_agent=mail_preview["to_agent"],
            subject=mail_preview["subject"],
            body=wake_body,
            dry_run=False,
            config=cfg,
            from_agent=mail_preview["from_agent"],
            remote_host_online=remote_host_online,
        )
        attempts = 1 if attempted else 0
        with connect_hub(db_path, config=cfg) as conn:
            conn.execute(
                """
                UPDATE mailbox
                SET delivery_state = ?, delivery_attempts = ?, last_delivery_error = ?
                WHERE id = ?
                """,
                (delivery_state, attempts, last_err, mail_id),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        return {"ok": True, "deduped": False, "mail": dict(row)}

    if dedupe_key and not dry_run:
        with connect_hub(db_path, config=cfg) as conn:
            existing = conn.execute(
                # A dead letter is no longer being delivered: it must not swallow the same alert raised again
                "SELECT * FROM mailbox WHERE dedupe_key = ? AND status != 'acked' AND delivery_state != ? "
                "ORDER BY created_at DESC LIMIT 1",
                (dedupe_key, DEAD_LETTER_STATE),
            ).fetchone()
            if existing:
                return {"ok": True, "deduped": True, "mail": dict(existing)}

    delivery_state = "queued"
    last_err: str | None = None
    attempts = 0
    if wake:
        wake_body = format_mail_wake_body(mail_preview)
        delivery_state, last_err, attempted = deliver_runner_handoff(
            to_agent=mail_preview["to_agent"],
            subject=mail_preview["subject"],
            body=wake_body,
            dry_run=dry_run,
            config=cfg,
            from_agent=mail_preview["from_agent"],
            remote_host_online=remote_host_online,
        )
        attempts = 1 if attempted else 0
    elif dry_run:
        delivery_state = "dry_run"

    if dry_run:
        mail_preview.update(
            {
                "status": "pending",
                "delivery_state": delivery_state,
                "delivery_attempts": attempts,
                "last_delivery_error": last_err,
                "claimed_by": None,
                "receipt_note": None,
                "dedupe_key": dedupe_key,
                "created_at": ts,
                "claimed_at": None,
                "acked_at": None,
            }
        )
        return {"ok": True, "dry_run": True, "deduped": False, "mail": mail_preview}

    with connect_hub(db_path, config=cfg) as conn:
        conn.execute(
            """
            INSERT INTO mailbox (
              id, from_agent, to_agent, subject, body, thread_ref, task_id,
              contract_path, scope, priority, status, delivery_state,
              delivery_attempts, last_delivery_error, claimed_by, receipt_note,
              dedupe_key, created_at, claimed_at, acked_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL)
            """,
            (
                mail_id,
                mail_preview["from_agent"],
                mail_preview["to_agent"],
                mail_preview["subject"],
                mail_preview["body"],
                eff_thread,
                task_id,
                contract_path,
                mail_preview["scope"],
                priority,
                delivery_state,
                attempts,
                last_err,
                dedupe_key,
                ts,
            ),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
    return {"ok": True, "deduped": False, "mail": dict(row)}


def mail_inbox(
    db_path: Path | str | None,
    *,
    to_agent: str | None = None,
    status: str = "pending",
    limit: int = 30,
    config: FactoryConfig | None = None,
) -> list[dict[str, Any]]:
    cfg = _cfg(config)
    sql = "SELECT * FROM mailbox WHERE 1=1"
    params: list[Any] = []
    if to_agent:
        sql += " AND to_agent = ?"
        params.append(to_agent.strip())
    if status and status != "all":
        if status == "open":
            sql += " AND status IN ('pending', 'claimed')"
        else:
            sql += " AND status = ?"
            params.append(status)
    sql += (
        " ORDER BY CASE priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 "
        "WHEN 'normal' THEN 3 ELSE 4 END, created_at DESC LIMIT ?"
    )
    params.append(max(1, int(limit)))
    with connect_hub(db_path, config=cfg) as conn:
        rows = conn.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def mail_claim(
    db_path: Path | str | None,
    *,
    mail_id: str,
    by: str,
    now: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = _cfg(config)
    ts = int(time.time()) if now is None else int(now)
    with connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        if not row:
            raise LookupError(f"mail not found: {mail_id}")
        if row["status"] == "acked":
            raise ValueError(f"mail already acked: {mail_id}")
        conn.execute(
            "UPDATE mailbox SET status = 'claimed', claimed_by = ?, claimed_at = ? WHERE id = ?",
            (by.strip(), ts, mail_id),
        )
        conn.commit()
        updated = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
    return dict(updated)


def mail_ack(
    db_path: Path | str | None,
    *,
    mail_id: str,
    by: str | None = None,
    note: str | None = None,
    now: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = _cfg(config)
    if note:
        ensure_no_secret_leak(note)
    ts = int(time.time()) if now is None else int(now)
    with connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        if not row:
            raise LookupError(f"mail not found: {mail_id}")
        claimed_by = row["claimed_by"] or (by.strip() if by else None)
        claimed_at = row["claimed_at"] or (ts if claimed_by else None)
        receipt = note if note is not None else row["receipt_note"]
        conn.execute(
            """
            UPDATE mailbox
            SET status = 'acked', claimed_by = ?, claimed_at = ?, receipt_note = ?, acked_at = ?
            WHERE id = ?
            """,
            (claimed_by, claimed_at, receipt, ts, mail_id),
        )
        conn.commit()
        updated = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
    return dict(updated)


def mail_reply(
    db_path: Path | str | None,
    *,
    mail_id: str,
    from_agent: str,
    body: str,
    subject: str | None = None,
    priority: str | None = None,
    wake: bool = False,
    dry_run: bool = False,
    now: int | None = None,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = _cfg(config)
    with connect_hub(db_path, config=cfg) as conn:
        orig = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        if not orig:
            raise LookupError(f"mail not found: {mail_id}")
    orig_subj = orig["subject"] or ""
    reply_subj = subject.strip() if subject else (orig_subj if orig_subj.startswith("Re: ") else f"Re: {orig_subj}")
    return mail_send(
        db_path,
        from_agent=from_agent,
        to_agent=orig["from_agent"],
        subject=reply_subj,
        body=body,
        thread_ref=orig["thread_ref"] or orig["id"],
        task_id=orig["task_id"],
        contract_path=orig["contract_path"],
        scope=orig["scope"],
        priority=priority or orig["priority"],
        wake=wake,
        dry_run=dry_run,
        now=now,
        config=cfg,
    )


def mail_status(
    db_path: Path | str | None,
    mail_id: str,
    *,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = _cfg(config)
    with connect_hub(db_path, config=cfg) as conn:
        row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        if not row:
            raise LookupError(f"mail not found: {mail_id}")
    return dict(row)


STALE_NUDGE_TTL_SEC = 1800
DEFAULT_OFFLINE_FLUSH_MAX_RETRY = 3
# Per-mail retry schedule for offline delivery: 30s, 60s, 120s ... capped at 30 min between tries.
# After OFFLINE_RETRY_MAX_ATTEMPTS failed sends (about 3 hours) the mail is parked as `dead_letter`:
# it stays pending in the recipient's inbox but is never auto-retried again. Only real send attempts
# count; a pass that skips a host already known to be offline costs the mail nothing.
OFFLINE_RETRY_BASE_SEC = 30
OFFLINE_RETRY_MAX_INTERVAL_SEC = 1800
OFFLINE_RETRY_MAX_ATTEMPTS = 12
DEAD_LETTER_STATE = "dead_letter"


def offline_retry_delay(attempts: int) -> int:
    """Seconds to wait before the next offline retry, given how many sends have failed so far."""
    n = max(1, int(attempts))
    if n >= 16:
        return OFFLINE_RETRY_MAX_INTERVAL_SEC
    return min(OFFLINE_RETRY_MAX_INTERVAL_SEC, OFFLINE_RETRY_BASE_SEC * (2 ** (n - 1)))

_MAIL_BODY_TASK_ID_RE = re.compile(
    r"(?:^|\n)\s*(?:-\s*)?Task\s+ID\s*:\s*([A-Za-z0-9][A-Za-z0-9._-]{1,127})\b",
    re.IGNORECASE,
)
_MAIL_SUBJ_AUTO_RELAY_TASK_RE = re.compile(
    r"^\[auto-relay(?::[^\]]+)?\]\s+\[[^\]]+\]\s+([A-Za-z0-9][A-Za-z0-9._-]{1,127})\s*:",
    re.IGNORECASE,
)
_MAIL_SUBJ_COLON_TASK_RE = re.compile(
    r":\s*([a-z][a-z0-9_]*-[a-z0-9][a-z0-9._-]{1,120})\s*$",
    re.IGNORECASE,
)


def record_done_milestones(
    tconn: sqlite3.Connection,
    task_id: str,
    evidence: str,
    now: int,
) -> int:
    """Insert DONE milestone rows for 'tt-sync' and any dep(parent=task_id, needs='DONE') scopes."""
    has_ms = tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='milestone'").fetchone()
    if not has_ms:
        return 0
    scopes: set[str] = {"tt-sync"}
    has_dep = tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone()
    if has_dep:
        for r in tconn.execute(
            "SELECT DISTINCT scope FROM dep WHERE parent = ? AND needs = 'DONE'",
            (task_id,),
        ).fetchall():
            sc = str(r[0] or "").strip()
            if sc:
                scopes.add(sc)
    ev = (evidence or "closed")[:300]
    for sc in sorted(scopes):
        tconn.execute(
            "INSERT OR REPLACE INTO milestone (task_id, name, scope, evidence, at) VALUES (?, 'DONE', ?, ?, ?)",
            (task_id, sc, ev, int(now)),
        )
    return len(scopes)


def clear_done_milestones(tconn: sqlite3.Connection, task_id: str) -> int:
    """Remove DONE milestone rows when a closed task is reopened to a non-closed state."""
    has_ms = tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='milestone'").fetchone()
    if not has_ms:
        return 0
    scopes: set[str] = {"tt-sync"}
    has_dep = tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone()
    if has_dep:
        for r in tconn.execute(
            "SELECT DISTINCT scope FROM dep WHERE parent = ? AND needs = 'DONE'",
            (task_id,),
        ).fetchall():
            sc = str(r[0] or "").strip()
            if sc:
                scopes.add(sc)
    deleted = 0
    for sc in sorted(scopes):
        cur = tconn.execute(
            "DELETE FROM milestone WHERE task_id = ? AND name = 'DONE' AND scope = ?",
            (task_id, sc),
        )
        deleted += int(cur.rowcount or 0)
    return deleted


def retire_open_cards(
    tconn: sqlite3.Connection,
    task_id: str,
    *,
    prev_state: str | None,
    new_state: str,
    now: int,
) -> int:
    """Retire unanswered open cards when a task leaves ``decision`` or closes (shared helper)."""
    from .. import milestones

    return milestones.retire_open_cards(tconn, task_id, prev_state=prev_state, new_state=new_state, now=now)


def _extract_mail_task_id(mail_row: dict[str, Any]) -> str | None:
    col = (mail_row.get("task_id") or "").strip()
    if col:
        return col
    body = mail_row.get("body") or ""
    m_body = _MAIL_BODY_TASK_ID_RE.search(body)
    if m_body:
        return m_body.group(1).strip()
    subj = (mail_row.get("subject") or "").strip()
    m_ar = _MAIL_SUBJ_AUTO_RELAY_TASK_RE.search(subj)
    if m_ar:
        return m_ar.group(1).strip()
    m_col = _MAIL_SUBJ_COLON_TASK_RE.search(subj)
    if m_col:
        return m_col.group(1).strip()
    return None


def _is_ephemeral_nudge_mail(mail_row: dict[str, Any]) -> bool:
    subj = (mail_row.get("subject") or "").strip().lower()
    from_ag = (mail_row.get("from_agent") or "").strip().lower()
    dedupe = (mail_row.get("dedupe_key") or "").strip().lower()
    if subj.startswith(("[tt-sense]", "[auto-relay")):
        return True
    if from_ag in ("sys:tt-sense", "sys:auto-relay", "notify:tt-sense"):
        return True
    return dedupe.startswith("auto-relay:")


def _load_task_states(tasks_db_path: Path | str | None) -> dict[str, str]:
    if tasks_db_path is None or not str(tasks_db_path).strip():
        return {}
    path = Path(tasks_db_path)
    if str(path) != ":memory:" and not path.exists():
        return {}
    conn = sqlite3.connect(str(path), timeout=5.0)
    try:
        has_task = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task'").fetchone()
        if not has_task:
            return {}
        return {str(r[0]): str(r[1]) for r in conn.execute("SELECT id, state FROM task").fetchall()}
    except sqlite3.Error:
        return {}
    finally:
        conn.close()


def mail_flush_offline(
    db_path: Path | str | None,
    *,
    dry_run: bool = False,
    tt_db_path: Path | str | None = None,
    now: int | None = None,
    stale_nudge_ttl_sec: int = STALE_NUDGE_TTL_SEC,
    max_retry: int = DEFAULT_OFFLINE_FLUSH_MAX_RETRY,
    offline_hosts: set[str] | frozenset[str] | None = None,
    max_attempts: int = OFFLINE_RETRY_MAX_ATTEMPTS,
    respect_backoff: bool = True,
    runner_available: bool = True,
    config: FactoryConfig | None = None,
) -> dict[str, Any]:
    """Retry offline-queued mail. Periodic callers keep `respect_backoff`; an explicit operator flush
    passes False to retry everything now (attempts still count towards the dead-letter cap).

    `runner_available=False` (the caller already knows the runner itself is down) expires what is due
    to expire but sends nothing, so an outage of any length never uses up a mail's attempts.
    """
    cfg = _cfg(config)
    delivered_state = cfg.delivered_state()
    ts = int(time.time()) if now is None else int(now)
    retry_cap = max(0, int(max_retry))
    attempts_cap = max(1, int(max_attempts))
    task_states = _load_task_states(tt_db_path)

    if dry_run:
        def _read_offline(conn: sqlite3.Connection) -> list[dict[str, Any]]:
            has_mb = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mailbox'").fetchone()
            if not has_mb:
                return []
            return [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT * FROM mailbox
                    WHERE status = 'pending' AND delivery_state = 'offline_queued'
                    ORDER BY created_at ASC
                    """
                ).fetchall()
            ]

        rows = query_hub_readonly(db_path, _read_offline, default=[], config=cfg)
    else:
        with connect_hub(db_path, config=cfg) as conn:
            rows = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT * FROM mailbox
                    WHERE status = 'pending' AND delivery_state = 'offline_queued'
                    ORDER BY created_at ASC
                    """
                ).fetchall()
            ]

    def _expire_reason(r: dict[str, Any]) -> str | None:
        tid = _extract_mail_task_id(r)
        if tid and task_states.get(tid) == "closed":
            return "expired:task_already_closed"
        if _is_ephemeral_nudge_mail(r) and stale_nudge_ttl_sec >= 0:
            created_at = int(r.get("created_at") or 0)
            age_sec = max(0, ts - created_at) if created_at > 0 else 0
            if age_sec > stale_nudge_ttl_sec:
                return "expired:stale_nudge_ttl"
        return None

    def _backoff_wait(r: dict[str, Any]) -> int:
        if not respect_backoff:
            return 0
        return max(0, int(r.get("next_retry_at") or 0) - ts)

    if dry_run:
        exp_closed = 0
        exp_ttl = 0
        invalid_rec = 0
        eligible = 0
        waiting = 0
        for r in rows:
            er = _expire_reason(r)
            if er == "expired:task_already_closed":
                exp_closed += 1
            elif er == "expired:stale_nudge_ttl":
                exp_ttl += 1
            else:
                try:
                    validate_mail_recipient(r.get("to_agent"), config=cfg)
                except ValueError:
                    invalid_rec += 1
                    continue
                if _backoff_wait(r) > 0:
                    waiting += 1
                else:
                    eligible += 1
        return {
            "ok": True,
            "dry_run": True,
            "queued_count": len(rows),
            "delivered": 0,
            "still_offline": len(rows),
            "expired_closed": exp_closed,
            "expired_ttl": exp_ttl,
            "invalid_recipient": invalid_rec,
            "would_retry": min(eligible, retry_cap),
            "skipped_backoff": waiting,
            "max_retry": retry_cap,
            "ids": [r["id"] for r in rows],
        }

    delivered = 0
    still_offline = 0
    skipped_cached = 0
    expired_closed = 0
    expired_ttl = 0
    invalid_recipient = 0
    skipped_batch_cap = 0
    skipped_backoff = 0
    skipped_runner_unavailable = 0
    dead_lettered = 0
    live_retry_attempts = 0
    failed_hosts: dict[str, str] = {h: f"host {h} offline" for h in (offline_hosts or ())}
    results: list[dict[str, Any]] = []

    with connect_hub(db_path, config=cfg) as conn:
        for r in rows:
            to_target = r["to_agent"]
            exp_reason = _expire_reason(r)
            if exp_reason is not None:
                if exp_reason == "expired:task_already_closed":
                    expired_closed += 1
                else:
                    expired_ttl += 1
                conn.execute(
                    """
                    UPDATE mailbox
                    SET delivery_state = 'skipped',
                        status = 'acked',
                        receipt_note = ?,
                        acked_at = ?,
                        last_delivery_error = ?
                    WHERE id = ?
                    """,
                    (exp_reason, ts, exp_reason, r["id"]),
                )
                results.append(
                    {
                        "id": r["id"],
                        "to": to_target,
                        "delivery_state": "skipped",
                        "status": "acked",
                        "expired_reason": exp_reason,
                    }
                )
                continue

            try:
                validate_mail_recipient(to_target, config=cfg)
            except ValueError as exc:
                invalid_recipient += 1
                err_msg = f"invalid_recipient: {exc}"[:300]
                conn.execute(
                    """
                    UPDATE mailbox
                    SET delivery_state = 'failed',
                        last_delivery_error = ?,
                        next_retry_at = 0
                    WHERE id = ?
                    """,
                    (err_msg, r["id"]),
                )
                results.append(
                    {
                        "id": r["id"],
                        "to": to_target,
                        "delivery_state": "failed",
                        "invalid_recipient": True,
                        "error": err_msg,
                    }
                )
                continue

            if not runner_available:
                skipped_runner_unavailable += 1
                still_offline += 1
                results.append(
                    {
                        "id": r["id"],
                        "to": to_target,
                        "delivery_state": "offline_queued",
                        "skipped_runner_unavailable": True,
                    }
                )
                continue

            host_key = runner_route(to_target, config=cfg)[1]
            if host_key and host_key in failed_hosts:
                skipped_cached += 1
                still_offline += 1
                results.append(
                    {
                        "id": r["id"],
                        "to": to_target,
                        "delivery_state": "offline_queued",
                        "skipped_cached_offline": True,
                    }
                )
                continue

            wait_sec = _backoff_wait(r)
            if wait_sec > 0:
                # Not due yet: costs no subprocess and does not use up this pass's retry budget
                skipped_backoff += 1
                still_offline += 1
                results.append(
                    {
                        "id": r["id"],
                        "to": to_target,
                        "delivery_state": "offline_queued",
                        "skipped_backoff": True,
                        "retry_in_sec": wait_sec,
                    }
                )
                continue

            if live_retry_attempts >= retry_cap:
                skipped_batch_cap += 1
                still_offline += 1
                results.append(
                    {
                        "id": r["id"],
                        "to": to_target,
                        "delivery_state": "offline_queued",
                        "skipped_batch_cap": True,
                    }
                )
                continue

            live_retry_attempts += 1
            wake_body = format_mail_wake_body(r)
            new_state, err, attempted = deliver_runner_handoff(
                to_agent=to_target,
                subject=r["subject"],
                body=wake_body,
                dry_run=False,
                config=cfg,
                from_agent=r["from_agent"],
            )
            new_attempts = int(r["delivery_attempts"]) + (1 if attempted else 0)
            if new_state == delivered_state:
                delivered += 1
                conn.execute(
                    """
                    UPDATE mailbox
                    SET delivery_state = ?,
                        delivery_attempts = ?,
                        last_delivery_error = NULL
                    WHERE id = ?
                    """,
                    (delivered_state, new_attempts, r["id"]),
                )
            else:
                still_offline += 1
                if host_key:
                    failed_hosts[host_key] = err or "host offline"
                stored_state = new_state if new_state != "skipped" else "offline_queued"
                next_retry_at = int(r.get("next_retry_at") or 0)
                if attempted and stored_state == "offline_queued":
                    if new_attempts >= attempts_cap:
                        # Give up on auto-retry; the mail itself stays pending for the recipient to read
                        dead_lettered += 1
                        stored_state = new_state = DEAD_LETTER_STATE
                        err = f"dead_letter:max_attempts({new_attempts}): {err or 'delivery failed'}"[:300]
                        next_retry_at = 0
                    else:
                        next_retry_at = ts + offline_retry_delay(new_attempts)
                conn.execute(
                    """
                    UPDATE mailbox
                    SET delivery_state = ?,
                        delivery_attempts = ?,
                        last_delivery_error = ?,
                        next_retry_at = ?
                    WHERE id = ?
                    """,
                    (stored_state, new_attempts, err, next_retry_at, r["id"]),
                )
            results.append({"id": r["id"], "to": to_target, "delivery_state": new_state, "error": err})
        conn.commit()

    return {
        "ok": True,
        "dry_run": False,
        "queued_count": len(rows),
        "delivered": delivered,
        "still_offline": still_offline,
        "skipped_cached_offline": skipped_cached,
        "expired_closed": expired_closed,
        "expired_ttl": expired_ttl,
        "invalid_recipient": invalid_recipient,
        "skipped_batch_cap": skipped_batch_cap,
        "skipped_backoff": skipped_backoff,
        "skipped_runner_unavailable": skipped_runner_unavailable,
        "dead_lettered": dead_lettered,
        "max_retry": retry_cap,
        "max_attempts": attempts_cap,
        "results": results,
    }


def set_sense_state(conn: sqlite3.Connection, values: dict[str, str], now: int) -> None:
    for k, v in values.items():
        conn.execute(
            """
            INSERT INTO sense_state (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            """,
            (k, str(v), int(now)),
        )


def get_sense_state(
    db_path: Path | str | None,
    *,
    config: FactoryConfig | None = None,
) -> dict[str, dict[str, Any]]:
    def _read(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
        has_tbl = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sense_state'").fetchone()
        if not has_tbl:
            return {}
        rows = conn.execute("SELECT key, value, updated_at FROM sense_state").fetchall()
        return {r["key"]: {"value": r["value"], "updated_at": r["updated_at"]} for r in rows}

    return query_hub_readonly(db_path, _read, default={}, config=config)


def _parse_after_csv(handoff_ref: str | None) -> list[str]:
    raw = parse_meta(handoff_ref).get("after", "")
    if not raw:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for part in raw.split(","):
        pid = part.strip()
        if pid and pid not in seen:
            seen.add(pid)
            out.append(pid)
    return out


def _get_unmet_deps(
    tconn: sqlite3.Connection,
    task_id: str,
    handoff_ref: str | None,
    *,
    all_states: dict[str, str] | None = None,
    has_dep: bool | None = None,
) -> list[str]:
    if all_states is None:
        all_states = {r["id"]: r["state"] for r in tconn.execute("SELECT id, state FROM task").fetchall()}
    if has_dep is None:
        has_dep = bool(tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone())

    parents: list[str] = []
    seen: set[str] = set()
    if has_dep:
        for dr in tconn.execute("SELECT parent FROM dep WHERE child = ?", (task_id,)).fetchall():
            pid = (dr["parent"] or "").strip()
            if pid and pid != task_id and pid not in seen:
                seen.add(pid)
                parents.append(pid)
    for pid in _parse_after_csv(handoff_ref):
        if pid != task_id and pid not in seen:
            seen.add(pid)
            parents.append(pid)

    return [p for p in parents if p in all_states and all_states[p] != "closed"]


def _active_worker_projects_from_hub(
    hub_db: Path | str | None,
    *,
    config: FactoryConfig,
) -> set[str]:
    projects: set[str] = set()
    path = get_hub_db_path(hub_db, config=config)
    if str(path) != ":memory:" and not path.exists():
        return projects
    conn = connect_hub(hub_db, config=config)
    try:
        row = conn.execute("SELECT value FROM sense_state WHERE key = 'active_workers_json'").fetchone()
        if not row or not row["value"]:
            return projects
        parsed = json.loads(row["value"])
        if isinstance(parsed, list):
            for item in parsed:
                if not isinstance(item, dict):
                    continue
                if item.get("status", "working") != "working":
                    continue
                proj = config.norm_project(item.get("project"))
                if proj:
                    projects.add(proj)
    except (ValueError, sqlite3.Error):
        return projects
    finally:
        conn.close()
    return projects


def _is_human_wait_hold(
    wait_for: str | None,
    completed_task_id: str,
    extra_keywords: tuple[str, ...] = (),
) -> bool:
    wf = (wait_for or "").strip()
    if not wf:
        return False
    wf_low = wf.lower()
    if completed_task_id and completed_task_id.lower() in wf_low:
        return False
    return any(kw in wf_low for kw in (*HUMAN_HOLD_KEYWORDS, *extra_keywords))


def _insert_tt_relay_event(
    tconn: sqlite3.Connection,
    *,
    task_id: str,
    kind: str,
    evidence: str,
    now: int,
    source: str = "auto-relay",
) -> None:
    has_ev = tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event'").fetchone()
    if not has_ev:
        return
    ev_key = f"{source}:{task_id}:{kind}:{now}:{uuid.uuid4().hex[:8]}"
    tconn.execute(
        """
        INSERT INTO event (source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
        """,
        (source[:64], ev_key, task_id, kind, now, now, evidence[:300]),
    )


def summarize_blockers(blockers: list[dict[str, Any]], *, live_worker: bool = False) -> tuple[str, str]:
    """Render the tasks occupying a project as (`id:state:stage,...`, kind).

    kind is `review_only` when every occupant is in review and no worker is live in the project,
    `review_with_worker` when every occupant is in review but a worker is live there as well
    (lifting a review-only lock would still leave that project busy, so it must not be counted
    as review-only time), `running` when at least one occupant is running, and `worker_only`
    when the project is busy only because a worker is live in it.
    The text ends with `+worker` whenever a live worker sits next to the listed occupants.
    """
    parts = sorted(
        f"{b['id']}:{b.get('state') or ''}:{b.get('stage') or ''}" + (":paused" if b.get("paused") else "")
        for b in blockers
    )
    if not parts:
        return "", "worker_only"
    if all((b.get("state") or "") == "review" for b in blockers):
        kind = "review_with_worker" if live_worker else "review_only"
    else:
        kind = "running"
    suffix = "+worker" if live_worker else ""
    return ",".join(parts)[: 1000 - len(suffix)] + suffix, kind


def record_dispatch_skips(
    hub_db: Path | str | None,
    observed: list[dict[str, Any]],
    *,
    now: int | None = None,
    source: str = "tt-sense",
    retention_sec: int = SCHEDULING_TELEMETRY_RETENTION_SEC,
    config: FactoryConfig | None = None,
) -> dict[str, int]:
    """Persist why wake-ups were skipped, as one row per episode (started_at .. ended_at).

    `observed` is the caller's complete view for this pass: one entry per task that is currently
    skipped, with task_id, project, reason and optional blockers / blocker_kind / is_head.
    A row is written only when a task's situation changes: a new or different skip opens a row
    (closing the superseded one), and a task that is no longer skipped gets its row closed.
    An unchanged pass performs no write at all, so a 10-second loop cannot grow the table.
    """
    cfg = _cfg(config)
    ts = int(time.time()) if now is None else int(now)
    wanted: dict[str, tuple[str, str, str, str, int]] = {}
    for obs in observed:
        tid = str(obs.get("task_id") or "").strip()
        reason = str(obs.get("reason") or "").strip()
        if not tid or reason not in DISPATCH_SKIP_REASONS:
            continue
        wanted[tid] = (
            cfg.norm_project(obs.get("project")),
            reason,
            str(obs.get("blockers") or ""),
            str(obs.get("blocker_kind") or ""),
            1 if obs.get("is_head") else 0,
        )

    conn = connect_hub(hub_db, config=cfg)
    try:
        open_rows = conn.execute(
            "SELECT id, task_id, project, reason, blockers, blocker_kind, is_head FROM dispatch_skip_log WHERE ended_at IS NULL"
        ).fetchall()
        to_close: list[int] = []
        unchanged: set[str] = set()
        for row in open_rows:
            current = (row["project"], row["reason"], row["blockers"], row["blocker_kind"], int(row["is_head"]))
            if wanted.get(row["task_id"]) == current and row["task_id"] not in unchanged:
                unchanged.add(row["task_id"])
            else:
                to_close.append(int(row["id"]))
        to_open = [(tid, vals) for tid, vals in wanted.items() if tid not in unchanged]
        if to_close or to_open:
            conn.execute("BEGIN IMMEDIATE")
            conn.executemany("UPDATE dispatch_skip_log SET ended_at = ? WHERE id = ?", [(ts, rid) for rid in to_close])
            conn.executemany(
                """
                INSERT INTO dispatch_skip_log (task_id, project, reason, blockers, blocker_kind, is_head, source, started_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [(tid, *vals, source[:64], ts) for tid, vals in to_open],
            )
            conn.execute(
                "DELETE FROM dispatch_skip_log WHERE ended_at IS NOT NULL AND ended_at < ?",
                (ts - max(0, int(retention_sec)),),
            )
            conn.commit()
        return {"open": len(unchanged) + len(to_open), "opened": len(to_open), "closed": len(to_close)}
    except Exception:
        try:
            conn.rollback()
        except sqlite3.Error:
            pass
        raise
    finally:
        conn.close()


def nudge_backoff_sec(
    base_cooldown_sec: int,
    nudge_count: int,
    *,
    multiplier: float = 2.0,
    max_cooldown_sec: int | None = None,
) -> int:
    """Compute stepped/exponential cooldown interval in seconds after ``nudge_count`` nudges.

    After nudge #1 the wait is ``1 * base_cooldown_sec``; after #2 it is ``multiplier * base``;
    after #3 it is ``multiplier**2 * base``, capped at ``max(base, max_cooldown_sec)`` when given.
    """
    base = max(0, int(base_cooldown_sec))
    count = int(nudge_count)
    if base == 0 or count <= 0:
        return 0
    mult = max(1.0, float(multiplier))
    exp = min(20, max(0, count - 1))
    delay = round(base * (mult**exp))
    if max_cooldown_sec is not None and int(max_cooldown_sec) > 0:
        delay = min(delay, max(base, int(max_cooldown_sec)))
    return delay


def describe_nudge_state(
    row: Mapping[str, Any],
    *,
    now: int,
    cooldown_sec: int,
    backoff_multiplier: float = 2.0,
    max_cooldown_sec: int | None = None,
    max_nudges: int = 2,
    stop_after_escalation: bool = True,
) -> dict[str, Any]:
    """Summarize one `nudge_cooldown` row into a JSON-ready backoff/cap status dict."""
    count = int(row.get("nudge_count") or 0)
    last_at = int(row.get("last_nudged_at") or 0)
    escalated = bool(int(row.get("escalated_gg") or 0))
    eff_max = max(0, int(max_nudges))
    is_capped = bool((stop_after_escalation and escalated) or (eff_max > 0 and count >= eff_max))
    if is_capped:
        return {
            "status": "capped",
            "nudge_count": count,
            "max_nudges": eff_max,
            "escalated": escalated,
            "capped": True,
            "last_nudged_at": last_at,
            "backoff_sec": 0,
            "next_nudge_at": None,
            "remaining_sec": 0,
        }
    eff_backoff = nudge_backoff_sec(
        cooldown_sec,
        count,
        multiplier=backoff_multiplier,
        max_cooldown_sec=max_cooldown_sec,
    )
    next_at = last_at + eff_backoff
    remaining = max(0, next_at - int(now))
    return {
        "status": "backoff" if remaining > 0 else "ready",
        "nudge_count": count,
        "max_nudges": eff_max,
        "escalated": escalated,
        "capped": False,
        "last_nudged_at": last_at,
        "backoff_sec": eff_backoff,
        "next_nudge_at": next_at,
        "remaining_sec": remaining,
    }


def load_nudge_states(
    hub_db: Path | str | None,
    *,
    now: int,
    config: FactoryConfig | None = None,
    cooldown_sec: int | None = None,
) -> dict[str, dict[str, Any]]:
    """Read-only snapshot of `nudge_cooldown` rows keyed by `nudge_key` (safe on absent/legacy/0444 DBs)."""
    cfg = _cfg(config)
    cd_sec = int(cfg.sense.nudge_cooldown_min * 60) if cooldown_sec is None else max(0, int(cooldown_sec))
    max_cd_sec = int(cfg.sense.nudge_max_cooldown_min * 60) if cfg.sense.nudge_max_cooldown_min > 0 else None

    def _read(conn: sqlite3.Connection) -> list[dict[str, Any]]:
        has_tbl = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='nudge_cooldown'"
        ).fetchone()
        if not has_tbl:
            return []
        return [dict(r) for r in conn.execute("SELECT * FROM nudge_cooldown").fetchall()]

    rows = query_hub_readonly(hub_db, _read, default=[], config=cfg)
    out: dict[str, dict[str, Any]] = {}
    for rd in rows:
        key = str(rd.get("nudge_key") or "").strip()
        if not key:
            continue
        out[key] = describe_nudge_state(
            rd,
            now=int(now),
            cooldown_sec=cd_sec,
            backoff_multiplier=cfg.sense.nudge_backoff_multiplier,
            max_cooldown_sec=max_cd_sec,
            max_nudges=cfg.sense.max_nudges,
            stop_after_escalation=cfg.sense.stop_after_escalation,
        )
    return out


def check_and_record_auto_dispatch(
    hub_db: Path | str | None,
    *,
    project: str,
    task_id: str,
    reason: str,
    now: int | None = None,
    cooldown_sec: int = 1800,
    burst_window_sec: int = 300,
    burst_limit: int = 3,
    dry_run: bool = False,
    config: FactoryConfig | None = None,
    max_nudges: int | None = None,
    stop_after_escalation: bool = False,
    nudge_key_override: str | None = None,
    backoff_multiplier: float = 1.0,
    max_cooldown_sec: int | None = None,
    task_state: str = "",
    task_stage: str = "",
    task_last_at: int = 0,
) -> dict[str, Any]:
    """Atomically enforce per-(task, reason) stepped backoff, episode cap, and global burst budget cap.

    `max_nudges` / `stop_after_escalation` bound one stall episode: once a (task, reason) key has been
    nudged `max_nudges` times, or has been escalated, further calls are refused with
    `skip_reason="escalated_capped"` and record nothing. Deleting the key (the task recovered or made
    substantive progress) starts a new episode.
    """
    cfg = _cfg(config)
    ts = int(time.time()) if now is None else int(now)
    proj = cfg.norm_project(project)
    nudge_key = (nudge_key_override or "").strip() or f"{task_id}:{reason}"
    cd_sec = max(0, int(cooldown_sec))
    win_sec = max(1, int(burst_window_sec))
    limit = max(1, int(burst_limit))
    eff_max_nudges = max(0, int(max_nudges)) if max_nudges is not None else 0

    conn = connect_hub(hub_db, config=cfg)
    try:
        if not dry_run:
            conn.execute("BEGIN IMMEDIATE")

        prev = conn.execute(
            "SELECT last_nudged_at, nudge_count, escalated_gg FROM nudge_cooldown WHERE nudge_key = ?",
            (nudge_key,),
        ).fetchone()
        if prev:
            prev_count = int(prev["nudge_count"])
            prev_escalated = int(prev["escalated_gg"])
            count_capped = eff_max_nudges > 0 and prev_count >= eff_max_nudges
            if (stop_after_escalation and prev_escalated >= 1) or count_capped:
                if not dry_run:
                    conn.rollback()
                return {
                    "allowed": False,
                    "skip_reason": "escalated_capped",
                    "nudge_key": nudge_key,
                    "nudge_count": prev_count,
                    "max_nudges": eff_max_nudges,
                    "escalated": prev_escalated,
                    "capped": True,
                }
            eff_cd_sec = nudge_backoff_sec(
                cd_sec,
                prev_count,
                multiplier=backoff_multiplier,
                max_cooldown_sec=max_cooldown_sec,
            )
            elapsed = ts - int(prev["last_nudged_at"])
            if elapsed < eff_cd_sec:
                if not dry_run:
                    conn.rollback()
                return {
                    "allowed": False,
                    "skip_reason": "cooldown",
                    "nudge_key": nudge_key,
                    "remaining_sec": eff_cd_sec - elapsed,
                    "backoff_sec": eff_cd_sec,
                    "next_nudge_at": int(prev["last_nudged_at"]) + eff_cd_sec,
                    "nudge_count": prev_count,
                    "max_nudges": eff_max_nudges,
                }

        if reason == "starved_project_idle":
            for sib in AUTO_RELAY_STARVED_SIBLING_REASONS:
                sib_key = f"{task_id}:{sib}"
                sib_row = conn.execute(
                    "SELECT last_nudged_at, nudge_count FROM nudge_cooldown WHERE nudge_key = ?",
                    (sib_key,),
                ).fetchone()
                if sib_row and (ts - int(sib_row["last_nudged_at"])) < cd_sec:
                    if not dry_run:
                        conn.rollback()
                    return {
                        "allowed": False,
                        "skip_reason": "cooldown",
                        "nudge_key": sib_key,
                        "remaining_sec": cd_sec - (ts - int(sib_row["last_nudged_at"])),
                        "backoff_sec": cd_sec,
                        "next_nudge_at": int(sib_row["last_nudged_at"]) + cd_sec,
                        "nudge_count": int(sib_row["nudge_count"]),
                        "max_nudges": eff_max_nudges,
                    }

        cnt_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM auto_dispatch_log WHERE dispatched_at >= ?",
            (ts - win_sec,),
        ).fetchone()
        recent_count = int(cnt_row["cnt"]) if cnt_row else 0
        if recent_count >= limit:
            if not dry_run:
                conn.rollback()
            return {
                "allowed": False,
                "skip_reason": "burst_budget_exceeded",
                "nudge_key": nudge_key,
                "recent_count": recent_count,
                "burst_limit": limit,
                "burst_window_sec": win_sec,
            }

        new_count = (int(prev["nudge_count"]) + 1) if prev else 1
        escalated = int(prev["escalated_gg"]) if prev else 0
        reached_count_cap = eff_max_nudges > 0 and new_count >= eff_max_nudges
        next_backoff = (
            0
            if reached_count_cap
            else nudge_backoff_sec(
                cd_sec,
                new_count,
                multiplier=backoff_multiplier,
                max_cooldown_sec=max_cooldown_sec,
            )
        )
        next_nudge_at = 0 if reached_count_cap else (ts + next_backoff)

        if not dry_run:
            conn.execute(
                "DELETE FROM auto_dispatch_log WHERE dispatched_at < ?",
                (ts - SCHEDULING_TELEMETRY_RETENTION_SEC,),
            )
            conn.execute(
                "INSERT INTO auto_dispatch_log (dispatched_at, project, task_id, reason) VALUES (?, ?, ?, ?)",
                (ts, proj, task_id, reason),
            )
            conn.execute(
                """
                INSERT INTO nudge_cooldown (
                  nudge_key, last_nudged_at, nudge_count, escalated_gg,
                  task_state, task_stage, task_last_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(nudge_key) DO UPDATE SET
                  last_nudged_at = excluded.last_nudged_at,
                  nudge_count = excluded.nudge_count,
                  escalated_gg = excluded.escalated_gg,
                  task_state = excluded.task_state,
                  task_stage = excluded.task_stage,
                  task_last_at = excluded.task_last_at
                """,
                (
                    nudge_key,
                    ts,
                    new_count,
                    escalated,
                    str(task_state or "").strip(),
                    str(task_stage or "").strip().lower(),
                    int(task_last_at or 0),
                ),
            )
            conn.commit()

        return {
            "allowed": True,
            "skip_reason": None,
            "nudge_key": nudge_key,
            "nudge_count": new_count,
            "max_nudges": eff_max_nudges,
            "escalated": escalated,
            "capped": reached_count_cap,
            "next_backoff_sec": next_backoff,
            "next_nudge_at": None if reached_count_cap else next_nudge_at,
            "recent_count": recent_count + (0 if dry_run else 1),
            "burst_limit": limit,
            "dry_run": bool(dry_run),
        }
    except Exception:
        if not dry_run:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
        raise
    finally:
        conn.close()


def _c3_review_anchor(meta: Mapping[str, str]) -> str:
    """Compute a stable review anchor from task metadata (PR, commit SHA, review round, or 'default')."""
    parts: list[str] = []
    pr_val = (meta.get("pr") or "").strip().lstrip("#")
    if pr_val:
        parts.append(f"pr:{pr_val}")
    sha_val = (
        meta.get("head_sha")
        or meta.get("sha")
        or meta.get("commit_sha")
        or meta.get("review_sha")
        or ""
    ).strip()
    if sha_val:
        parts.append(f"sha:{sha_val[:40]}")
    round_val = (meta.get("review_round") or meta.get("round") or "").strip()
    if round_val:
        parts.append(f"round:{round_val}")
    return ":".join(parts) if parts else "default"


def relay_auto_dispatch(
    tasks_db: Path | str | None,
    hub_db: Path | str | None,
    *,
    task_id: str,
    reason: str,
    from_agent: str = "sys:auto-relay",
    extra_note: str = "",
    now: int | None = None,
    dry_run: bool = False,
    burst_limit: int | None = None,
    cooldown_sec: int | None = None,
    burst_window_sec: int | None = None,
    live_worker_projects: set[str] | None = None,
    config: FactoryConfig | None = None,
    remote_host_online: bool | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """0-token pre-checked auto-dispatch relay with 5 anti-waste locks."""
    cfg = _cfg(config)
    ts = int(time.time()) if now is None else int(now)
    eff_burst_limit = cfg.sense.burst_limit if burst_limit is None else int(burst_limit)
    eff_cooldown_sec = int(cfg.sense.nudge_cooldown_min * 60) if cooldown_sec is None else int(cooldown_sec)
    eff_burst_win = cfg.sense.burst_window_sec if burst_window_sec is None else int(burst_window_sec)

    tconn = connect_tasks(tasks_db, config=cfg)
    try:
        row = tconn.execute("SELECT rowid, * FROM task WHERE id = ?", (task_id,)).fetchone()
        if not row:
            return {"dispatched": False, "skip_reason": "task_not_found", "task_id": task_id}
        task = dict(row)
        state = task["state"]
        if state == "closed":
            return {"dispatched": False, "skip_reason": "task_closed", "task_id": task_id}
        if int(task.get("paused") or 0) != 0:
            return {"dispatched": False, "skip_reason": "task_paused", "task_id": task_id}

        all_states = {r["id"]: r["state"] for r in tconn.execute("SELECT id, state FROM task").fetchall()}
        has_dep = bool(tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone())
        unmet = _get_unmet_deps(tconn, task_id, task.get("handoff_ref"), all_states=all_states, has_dep=has_dep)
        if unmet:
            return {"dispatched": False, "skip_reason": "unmet_deps", "task_id": task_id, "unmet": unmet}

        meta = parse_meta(task.get("handoff_ref"))
        proj = cfg.norm_project(task["project"])

        if reason in AUTO_RELAY_READY_REASONS:
            if state != "ready":
                return {
                    "dispatched": False,
                    "skip_reason": f"state_not_ready:{state}",
                    "task_id": task_id,
                    "project": proj,
                }

            # Lock 1: Single concurrency per project
            busy_rows = tconn.execute(
                """
                SELECT id, project, state FROM task
                WHERE id != ? AND state IN ('running', 'review', 'claiming') AND paused = 0
                """,
                (task_id,),
            ).fetchall()
            for br in busy_rows:
                if cfg.norm_project(br["project"]) == proj:
                    return {
                        "dispatched": False,
                        "skip_reason": "project_busy",
                        "task_id": task_id,
                        "project": proj,
                        "busy_task_id": br["id"],
                    }

            worker_projs = (
                {cfg.norm_project(p) for p in live_worker_projects if p}
                if live_worker_projects is not None
                else _active_worker_projects_from_hub(hub_db, config=cfg)
            )
            if proj in worker_projs:
                return {
                    "dispatched": False,
                    "skip_reason": "project_busy",
                    "task_id": task_id,
                    "project": proj,
                    "busy_source": "active_worker",
                }

            # Lock 2: Queue head priority ordering
            ready_rows = tconn.execute(
                """
                SELECT rowid, id, project, priority, last_at, handoff_ref
                FROM task
                WHERE state = 'ready' AND paused = 0
                ORDER BY priority ASC, last_at ASC, rowid ASC
                """
            ).fetchall()
            head_id: str | None = None
            for rr in ready_rows:
                if cfg.norm_project(rr["project"]) != proj:
                    continue
                if _get_unmet_deps(tconn, rr["id"], rr["handoff_ref"], all_states=all_states, has_dep=has_dep):
                    continue
                head_id = rr["id"]
                break
            if head_id is not None and head_id != task_id:
                return {
                    "dispatched": False,
                    "skip_reason": "not_highest_priority",
                    "task_id": task_id,
                    "project": proj,
                    "head_task_id": head_id,
                }

            recipient = cfg.owner_bot_for_task(proj, meta)
        elif reason == "c3_review_ready":
            if state != "review" or meta.get("complexity") != "C3":
                return {
                    "dispatched": False,
                    "skip_reason": "not_c3_review",
                    "task_id": task_id,
                    "project": proj,
                }
            recipient = cfg.architect_bot
        else:
            return {
                "dispatched": False,
                "skip_reason": f"unsupported_reason:{reason}",
                "task_id": task_id,
                "project": proj,
            }
    finally:
        tconn.close()

    try:
        recipient = validate_mail_recipient(recipient, config=cfg)
    except ValueError as exc:
        return {
            "dispatched": False,
            "skip_reason": "invalid_recipient",
            "task_id": task_id,
            "project": proj,
            "reason": reason,
            "recipient": str(recipient or ""),
            "error": str(exc),
        }

    contract_path = meta.get("contract") or None
    pr_num = meta.get("pr")
    complexity = meta.get("complexity") or ""
    next_act = (task.get("next_action") or "").strip()

    if reason == "c3_review_ready":
        subject = f"[auto-relay:C3-review] [{proj}] {task_id}: {task['title'][:60]}"
        header = messages.text("relay.c3_review_header", cfg.locale)
    elif reason == "dep_unlocked":
        subject = f"[auto-relay:unlocked] [{proj}] {task_id}: {task['title'][:60]}"
        header = messages.text("relay.dep_unlocked_header", cfg.locale)
    else:
        subject = f"[auto-relay:{reason}] [{proj}] {task_id}: {task['title'][:60]}"
        header = messages.text("relay.ready_header", cfg.locale)

    body_lines = [
        header,
        f"- Task ID: {task_id}",
        f"- Project: {proj}",
        f"- Title: {task['title']}",
        f"- Priority: P{task.get('priority', 2)}"
        + (f" | Complexity: {complexity}" if complexity else "")
        + (f" | PR: #{pr_num}" if pr_num else ""),
    ]
    if contract_path:
        body_lines.append(f"- Contract: {contract_path}")
    if next_act:
        body_lines.append(f"- Next Action: {next_act}")
    if extra_note:
        body_lines.append(f"- Note: {extra_note}")
    redline = cfg.confidential_redline_note(proj)
    if redline:
        body_lines.append(f"- {redline}")
    body = "\n".join(body_lines)
    ensure_no_secret_leak(subject, body)
    resolved = model_dispatch.resolve_task_effective_model(
        get_tasks_db_path(tasks_db, config=cfg), task_id, factory=cfg)
    body = model_dispatch.inject_model_context_into_body(body, resolved)
    model_info = {"effective_model_config": resolved["effective_model_config"],
                  "model_block": body.split("\n")[-1]}
    ensure_no_secret_leak(subject, body)

    if reason == "c3_review_ready":
        anchor = _c3_review_anchor(meta)
        budget_nudge_key = f"{task_id}:{reason}:{anchor}"
        cd_sec = 0 if force else max(0, int(eff_cooldown_sec))
        win_sec = max(1, int(eff_burst_win))
        limit = max(1, int(eff_burst_limit))
        c3_dedupe_key = (
            f"auto-relay:{task_id}:{reason}:{anchor}:force:{ts}:{uuid.uuid4().hex[:6]}"
            if force
            else f"auto-relay:{task_id}:{reason}:{anchor}"
        )
        mail_id = f"mail_{time.strftime('%Y%m%d_%H%M%S', time.localtime(ts))}_{uuid.uuid4().hex[:6]}"
        mail_preview = {
            "id": mail_id,
            "from_agent": from_agent.strip(),
            "to_agent": recipient.strip(),
            "subject": subject.strip(),
            "body": body,
            "thread_ref": mail_id,
            "task_id": task_id,
            "contract_path": contract_path,
            "scope": f"project:{proj}",
            "priority": "high",
        }

        # Single atomic BEGIN IMMEDIATE transaction:
        # 1. Check mailbox dedupe_key FIRST (across ALL statuses) so duplicate/losing contenders
        #    NEVER burn auto_dispatch_log burst slots or nudge_cooldown entries.
        # 2. Check cooldown and burst limit.
        # 3. Record auto_dispatch_log + nudge_cooldown + insert reserved mailbox row atomically
        #    BEFORE releasing the lock and performing the external wake for the single winner.
        conn = connect_hub(hub_db, config=cfg)
        try:
            if not dry_run:
                conn.execute("BEGIN IMMEDIATE")

            if not force:
                existing_c3 = conn.execute(
                    "SELECT * FROM mailbox WHERE dedupe_key = ? ORDER BY created_at DESC LIMIT 1",
                    (c3_dedupe_key,),
                ).fetchone()
                if existing_c3 is not None:
                    if not dry_run:
                        conn.rollback()
                    existing_mail = dict(existing_c3)
                    res: dict[str, Any] = {
                        "dispatched": False,
                        "deduped": True,
                        "skip_reason": "deduped",
                        "task_id": task_id,
                        "project": proj,
                        "reason": reason,
                        "recipient": recipient,
                        "mail_id": existing_mail["id"],
                        "delivery_state": existing_mail["delivery_state"],
                    }
                    if dry_run:
                        res["dry_run"] = True
                        res["would_dispatch"] = False
                    return res

            prev = conn.execute(
                "SELECT last_nudged_at, nudge_count, escalated_gg FROM nudge_cooldown WHERE nudge_key = ?",
                (budget_nudge_key,),
            ).fetchone()
            if prev and (ts - int(prev["last_nudged_at"])) < cd_sec:
                if not dry_run:
                    conn.rollback()
                return {
                    "dispatched": False,
                    "skip_reason": "cooldown",
                    "task_id": task_id,
                    "project": proj,
                    "reason": reason,
                    "recipient": recipient,
                    "budget": {
                        "allowed": False,
                        "skip_reason": "cooldown",
                        "nudge_key": budget_nudge_key,
                        "remaining_sec": cd_sec - (ts - int(prev["last_nudged_at"])),
                        "nudge_count": int(prev["nudge_count"]),
                    },
                }

            cnt_row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM auto_dispatch_log WHERE dispatched_at >= ?",
                (ts - win_sec,),
            ).fetchone()
            recent_count = int(cnt_row["cnt"]) if cnt_row else 0
            if recent_count >= limit:
                if not dry_run:
                    conn.rollback()
                return {
                    "dispatched": False,
                    "skip_reason": "burst_budget_exceeded",
                    "task_id": task_id,
                    "project": proj,
                    "reason": reason,
                    "recipient": recipient,
                    "budget": {
                        "allowed": False,
                        "skip_reason": "burst_budget_exceeded",
                        "nudge_key": budget_nudge_key,
                        "recent_count": recent_count,
                        "burst_limit": limit,
                        "burst_window_sec": win_sec,
                    },
                }

            if dry_run:
                return {
                    "dispatched": False,
                    "dry_run": True,
                    "would_dispatch": True,
                    **model_info,
                    "task_id": task_id,
                    "project": proj,
                    "reason": reason,
                    "recipient": recipient,
                }

            new_count = (int(prev["nudge_count"]) + 1) if prev else 1
            escalated = int(prev["escalated_gg"]) if prev else 0
            conn.execute(
                "DELETE FROM auto_dispatch_log WHERE dispatched_at < ?",
                (ts - SCHEDULING_TELEMETRY_RETENTION_SEC,),
            )
            conn.execute(
                "INSERT INTO auto_dispatch_log (dispatched_at, project, task_id, reason) VALUES (?, ?, ?, ?)",
                (ts, proj, task_id, reason),
            )
            conn.execute(
                """
                INSERT INTO nudge_cooldown (nudge_key, last_nudged_at, nudge_count, escalated_gg)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(nudge_key) DO UPDATE SET
                  last_nudged_at = excluded.last_nudged_at,
                  nudge_count = excluded.nudge_count,
                  escalated_gg = excluded.escalated_gg
                """,
                (budget_nudge_key, ts, new_count, escalated),
            )
            conn.execute(
                """
                INSERT INTO mailbox (
                  id, from_agent, to_agent, subject, body, thread_ref, task_id,
                  contract_path, scope, priority, status, delivery_state,
                  delivery_attempts, last_delivery_error, claimed_by, receipt_note,
                  dedupe_key, created_at, claimed_at, acked_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'high', 'pending', 'queued', 0, NULL, NULL, NULL, ?, ?, NULL, NULL)
                """,
                (
                    mail_id,
                    mail_preview["from_agent"],
                    mail_preview["to_agent"],
                    mail_preview["subject"],
                    mail_preview["body"],
                    mail_id,
                    task_id,
                    contract_path,
                    mail_preview["scope"],
                    c3_dedupe_key,
                    ts,
                ),
            )
            conn.commit()
        except Exception:
            if not dry_run:
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
            raise
        finally:
            conn.close()

        recipient_host = cfg.host_for_bot(recipient)
        remote_online = remote_host_online if recipient_host and recipient_host == cfg.remote_host else None
        wake_body = format_mail_wake_body(mail_preview)
        delivery_state, last_err, attempted = deliver_runner_handoff(
            to_agent=mail_preview["to_agent"],
            subject=mail_preview["subject"],
            body=wake_body,
            dry_run=False,
            config=cfg,
            from_agent=mail_preview["from_agent"],
            remote_host_online=remote_online,
        )
        attempts = 1 if attempted else 0
        with connect_hub(hub_db, config=cfg) as uconn:
            uconn.execute(
                """
                UPDATE mailbox
                SET delivery_state = ?, delivery_attempts = ?, last_delivery_error = ?
                WHERE id = ?
                """,
                (delivery_state, attempts, last_err, mail_id),
            )
            uconn.commit()
            updated = uconn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
        mail = dict(updated)
        return {
            "dispatched": True,
            **model_info,
            "task_id": task_id,
            "project": proj,
            "reason": reason,
            "recipient": recipient,
            "mail_id": mail["id"],
            "delivery_state": mail["delivery_state"],
            "deduped": False,
        }

    # Lock 3 & 4: Cooldown + Global burst budget cap
    budget = check_and_record_auto_dispatch(
        hub_db,
        project=proj,
        task_id=task_id,
        reason=reason,
        now=ts,
        cooldown_sec=eff_cooldown_sec,
        burst_window_sec=eff_burst_win,
        burst_limit=eff_burst_limit,
        dry_run=dry_run,
        config=cfg,
    )
    if not budget["allowed"]:
        return {
            "dispatched": False,
            "skip_reason": budget["skip_reason"],
            "task_id": task_id,
            "project": proj,
            "reason": reason,
            "recipient": recipient,
            "budget": budget,
        }

    if dry_run:
        return {
            "dispatched": False,
            "dry_run": True,
            "would_dispatch": True,
            **model_info,
            "task_id": task_id,
            "project": proj,
            "reason": reason,
            "recipient": recipient,
        }

    # A caller that already probed the default remote host passes the answer on: mail for a bot on
    # that host is queued without a doomed send when the host is known to be down
    recipient_host = cfg.host_for_bot(recipient)
    remote_online = remote_host_online if recipient_host and recipient_host == cfg.remote_host else None
    mail_res = mail_send(
        hub_db,
        from_agent=from_agent,
        to_agent=recipient,
        subject=subject,
        body=body,
        task_id=task_id,
        contract_path=contract_path,
        scope=f"project:{proj}",
        priority="high",
        dedupe_key=f"auto-relay:{task_id}:{reason}:{budget['nudge_count']}",
        wake=True,
        dry_run=False,
        now=ts,
        config=cfg,
        remote_host_online=remote_online,
    )
    mail = mail_res["mail"]
    is_deduped = bool(mail_res.get("deduped", False))
    out: dict[str, Any] = {
        "dispatched": not is_deduped,
        **model_info,
        "task_id": task_id,
        "project": proj,
        "reason": reason,
        "recipient": recipient,
        "mail_id": mail["id"],
        "delivery_state": mail["delivery_state"],
        "deduped": is_deduped,
    }
    if is_deduped:
        out["skip_reason"] = "deduped"
    return out


def unlock_and_relay_dependents(
    tasks_db: Path | str | None,
    hub_db: Path | str | None,
    *,
    completed_task_id: str,
    merge_sha: str = "",
    from_agent: str = "sys:auto-relay",
    now: int | None = None,
    dry_run: bool = False,
    burst_limit: int | None = None,
    wake: bool = True,
    live_worker_projects: set[str] | None = None,
    config: FactoryConfig | None = None,
    remote_host_online: bool | None = None,
) -> list[dict[str, Any]]:
    """Unlock children whose unmet deps are now empty and relay the highest-priority task per idle project."""
    cfg = _cfg(config)
    ts = int(time.time()) if now is None else int(now)
    eff_burst_limit = cfg.sense.burst_limit if burst_limit is None else int(burst_limit)
    sha_suffix = f" ({merge_sha})" if merge_sha else ""
    unlock_ev_msg = f"dep_unlocked: parent {completed_task_id} closed{sha_suffix}"
    source_tag = from_agent.split(":", 1)[-1] if ":" in from_agent else from_agent

    unlocked_records: list[dict[str, Any]] = []

    tconn = connect_tasks(tasks_db, config=cfg)
    try:
        all_states = {r["id"]: r["state"] for r in tconn.execute("SELECT id, state FROM task").fetchall()}
        has_dep = bool(tconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dep'").fetchone())

        dep_children: set[str] = set()
        if has_dep:
            for dr in tconn.execute("SELECT child FROM dep WHERE parent = ?", (completed_task_id,)).fetchall():
                if dr["child"] and dr["child"] != completed_task_id:
                    dep_children.add(dr["child"])

        open_rows = tconn.execute(
            "SELECT rowid, * FROM task WHERE state != 'closed' ORDER BY priority ASC, last_at ASC, rowid ASC"
        ).fetchall()

        candidates: list[dict[str, Any]] = []
        for r in open_rows:
            cid = r["id"]
            if cid == completed_task_id:
                continue
            after_ids = _parse_after_csv(r["handoff_ref"])
            if cid not in dep_children and completed_task_id not in after_ids:
                continue
            unmet = _get_unmet_deps(tconn, cid, r["handoff_ref"], all_states=all_states, has_dep=has_dep)
            if unmet:
                continue
            candidates.append(dict(r))

        if candidates and not dry_run:
            tconn.execute("BEGIN IMMEDIATE")

        mutated = False
        for child in candidates:
            cid = child["id"]
            proj = cfg.norm_project(child["project"])
            prev_state = child["state"]
            paused = int(child.get("paused") or 0)
            human_hold = prev_state == "waiting" and _is_human_wait_hold(
                child.get("wait_for"), completed_task_id, cfg.sense.human_hold_keywords
            )
            can_promote = prev_state == "waiting" and paused == 0 and not human_hold

            promoted = False
            new_state = prev_state
            meta = parse_meta(child.get("handoff_ref"))

            if can_promote:
                new_state = "ready"
                if not dry_run:
                    if meta.get("live_state") in ("waiting", "queued"):
                        meta["live_state"] = "idle"
                        meta["stall_reason"] = "none"
                    cur = tconn.execute(
                        """
                        UPDATE task
                        SET state = 'ready',
                            wait_for = NULL,
                            runner = 'idle',
                            rev = rev + 1,
                            ui_rev = ui_rev + 1,
                            last_action = ?,
                            last_at = ?,
                            handoff_ref = ?
                        WHERE id = ? AND state = 'waiting' AND paused = 0
                        """,
                        (unlock_ev_msg, ts, format_meta(meta) or None, cid),
                    )
                    if cur.rowcount == 1:
                        promoted = True
                        mutated = True
                        _insert_tt_relay_event(
                            tconn,
                            task_id=cid,
                            kind="dep_unlocked",
                            evidence=unlock_ev_msg,
                            now=ts,
                            source=source_tag,
                        )
            elif prev_state == "ready" and paused == 0 and not dry_run:
                if meta.get("live_state") == "queued":
                    meta["live_state"] = "idle"
                    meta["stall_reason"] = "none"
                    tconn.execute(
                        "UPDATE task SET ui_rev = ui_rev + 1, handoff_ref = ? WHERE id = ?",
                        (format_meta(meta) or None, cid),
                    )
                    mutated = True
                _insert_tt_relay_event(
                    tconn,
                    task_id=cid,
                    kind="dep_unlocked",
                    evidence=unlock_ev_msg,
                    now=ts,
                    source=source_tag,
                )
                mutated = True

            unlocked_records.append(
                {
                    "task_id": cid,
                    "project": proj,
                    "prev_state": prev_state,
                    "state": new_state if (promoted or (dry_run and can_promote)) else prev_state,
                    "promoted": promoted,
                    "would_promote": bool(dry_run and can_promote),
                    "human_hold": human_hold,
                    "paused": bool(paused),
                    "recipient": cfg.owner_bot_for_task(proj, meta),
                }
            )

        if candidates and not dry_run:
            if mutated:
                tconn.commit()
            else:
                tconn.rollback()
    except Exception:
        if not dry_run:
            try:
                tconn.rollback()
            except sqlite3.Error:
                pass
        raise
    finally:
        tconn.close()

    results: list[dict[str, Any]] = []
    dispatched_projects: set[str] = set()
    extra_note = messages.text(
        "relay.parent_closed_note", cfg.locale, task_id=completed_task_id, sha_suffix=sha_suffix
    )

    for rec in unlocked_records:
        cid = rec["task_id"]
        proj = rec["project"]
        if not wake:
            relay_res: dict[str, Any] = {"dispatched": False, "skip_reason": "wake_disabled", "task_id": cid}
        elif rec["human_hold"]:
            relay_res = {"dispatched": False, "skip_reason": "human_hold", "task_id": cid}
        elif rec["paused"]:
            relay_res = {"dispatched": False, "skip_reason": "task_paused", "task_id": cid}
        elif proj in dispatched_projects:
            relay_res = {"dispatched": False, "skip_reason": "project_already_dispatched", "task_id": cid, "project": proj}
        elif dry_run and rec["would_promote"]:
            budget = check_and_record_auto_dispatch(
                hub_db,
                project=proj,
                task_id=cid,
                reason="dep_unlocked",
                now=ts,
                burst_limit=eff_burst_limit,
                dry_run=True,
                config=cfg,
            )
            resolved = model_dispatch.resolve_task_effective_model(
                get_tasks_db_path(tasks_db, config=cfg), cid, factory=cfg)
            relay_res = {
                "effective_model_config": resolved["effective_model_config"],
                "model_block": model_dispatch.build_relay_model_block(resolved),
                "dispatched": False,
                "dry_run": True,
                "would_dispatch": bool(budget["allowed"]),
                "skip_reason": budget["skip_reason"],
                "task_id": cid,
                "project": proj,
                "recipient": rec.get("recipient") or cfg.owner_bot_for(proj),
            }
        else:
            relay_res = relay_auto_dispatch(
                tasks_db,
                hub_db,
                task_id=cid,
                reason="dep_unlocked",
                from_agent=from_agent,
                extra_note=extra_note,
                now=ts,
                dry_run=dry_run,
                burst_limit=eff_burst_limit,
                live_worker_projects=live_worker_projects,
                config=cfg,
                remote_host_online=remote_host_online,
            )
            if relay_res.get("dispatched"):
                dispatched_projects.add(proj)

        rec["relay"] = relay_res
        results.append(rec)

    return results
