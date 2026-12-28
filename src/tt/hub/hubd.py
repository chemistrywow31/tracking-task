"""Pure-Python Self-Hosted Hub Daemon (`tt hubd`, Zero External Dependencies).

Designed to run 24/7 on an always-on LAN/Tailscale host:
- Pure Python 3.9+ stdlib (ThreadingHTTPServer + SQLite WAL)
- Persistent Bearer credential read from 0600 file (--token-file) or TT_HUB_TOKEN
- Streamable HTTP MCP JSON-RPC 2.0 endpoint (POST /mcp)
- REST API (/health, /api/mem, /api/mem/match, /api/mail, /api/mail/<id>/claim, /api/mail/<id>/ack)
- Bidirectional incremental sync endpoints (POST /api/sync/push, GET /api/sync/pull)
- Hard Red-Line Isolation (HTTP 403): rejects config-defined confidential scopes/agents/markers & secret leaks
"""

from __future__ import annotations

import argparse
import hmac
import http.server
import json
import re
import signal
import sqlite3
import stat
import sys
import threading
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from ..config import FactoryConfig
from . import store

# Service name in health / MCP serverInfo / log lines; a wrapper installed under another name sets it
SERVER_NAME = "tt-hubd"
# Public MCP tool name -> core tool name. A wrapper that must keep older tool names fills this in:
# tools/list then advertises the public names (in this order) and calls under either name work.
TOOL_ALIASES: dict[str, str] = {}
SERVER_VERSION = "2.4.0"
DEFAULT_PROTOCOL_VERSION = "2024-11-05"
DEFAULT_DB_PATH = "~/.local/state/tt/hub.sqlite3"
DEFAULT_TOKEN_FILE = "~/.config/tt-hub/token"
DEFAULT_MAX_BODY_BYTES = 1048576  # 1 MiB
MIN_TOKEN_LEN = 24

_CLAIM_RE = re.compile(r"^/api/mail/([^/]+)/claim$")
_ACK_RE = re.compile(r"^/api/mail/([^/]+)/ack$")

MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "mem_match",
        "description": "6-step context-rot-proof policy matching returning deterministic verdict (MUST_ASK | AUTO_DECIDE | DECIDE_AND_NOTIFY | NO_MATCH_OR_CONFLICT).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "project": {"type": "string"},
                "scope": {"type": "string"},
                "category": {"type": "string", "enum": [*store.VALID_CATEGORIES, "all"]},
                "limit": {"type": "integer", "default": 5},
                "record_hit": {
                    "type": "boolean",
                    "default": True,
                    "description": (
                        "Automatically increment hit_count & last_hit_at on clear primary_policy match "
                        "(set false for dry-run/read-only inspection)"
                    ),
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "mem_search",
        "description": "Search synced non-confidential locked decisions across agents and projects.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "scope": {"type": "string"},
                "category": {"type": "string", "enum": list(store.VALID_CATEGORIES)},
                "include_inactive": {"type": "boolean", "default": False},
                "limit": {"type": "integer", "default": 20},
            },
            "required": ["query"],
        },
    },
    {
        "name": "mem_put",
        "description": "Store a non-confidential policy or decision in the self-hosted Hub DB.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "scope": {"type": "string"},
                "topic": {"type": "string"},
                "decision": {"type": "string", "default": ""},
                "policy_code": {"type": "string", "default": ""},
                "category": {"type": "string", "enum": list(store.VALID_CATEGORIES), "default": "general"},
                "when_trigger": {"type": "string", "default": ""},
                "principle": {"type": "string", "default": ""},
                "default_action": {"type": "string", "default": ""},
                "authority": {
                    "type": "string",
                    "enum": list(store.VALID_AUTHORITIES),
                    "description": "Defaults to [decisions] default_authority",
                },
                "exceptions": {"type": "string", "default": ""},
                "evidence": {"type": "string", "default": ""},
                "ttl_class": {
                    "type": "string",
                    "enum": list(store.VALID_TTL_CLASSES),
                    "description": "Defaults to [decisions] default_ttl_class",
                },
                "merge_if_similar": {"type": "boolean", "default": False},
                "source": {"type": "string", "default": ""},
                "tags": {"type": "string"},
                "supersedes": {"type": "string"},
            },
            "required": ["scope", "topic"],
        },
    },
    {
        "name": "mem_list",
        "description": "List synced locked decisions from the self-hosted Hub DB.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "scope": {"type": "string"},
                "category": {"type": "string", "enum": list(store.VALID_CATEGORIES)},
                "include_inactive": {"type": "boolean", "default": False},
                "limit": {"type": "integer", "default": 30},
            },
        },
    },
    {
        "name": "mail_send",
        "description": "Send a durable non-confidential mailbox message across agents/machines.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "from_agent": {"type": "string"},
                "to_agent": {"type": "string"},
                "subject": {"type": "string"},
                "body": {"type": "string"},
                "thread_ref": {"type": "string"},
                "task_id": {"type": "string"},
                "contract_path": {"type": "string"},
                "scope": {"type": "string", "default": "global"},
                "priority": {"type": "string", "enum": list(store.VALID_PRIORITIES), "default": "normal"},
                "dedupe_key": {"type": "string"},
            },
            "required": ["from_agent", "to_agent", "subject", "body"],
        },
    },
    {
        "name": "mail_inbox",
        "description": "List durable mailbox messages by recipient and status.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to_agent": {"type": "string"},
                "status": {"type": "string", "enum": ["pending", "claimed", "acked", "open", "all"], "default": "pending"},
                "limit": {"type": "integer", "default": 30},
            },
        },
    },
    {
        "name": "mail_claim",
        "description": "Claim a pending mailbox message before working on it.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "mail_id": {"type": "string"},
                "by": {"type": "string"},
            },
            "required": ["mail_id", "by"],
        },
    },
    {
        "name": "mail_ack",
        "description": "Acknowledge a handled mailbox message with an optional receipt note.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "mail_id": {"type": "string"},
                "by": {"type": "string"},
                "note": {"type": "string"},
            },
            "required": ["mail_id"],
        },
    },
    {
        "name": "hub_health",
        "description": "Return tt-hubd health status and aggregate counts (no secrets or task titles).",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
    },
]


def _listed_tools() -> list[dict[str, Any]]:
    """Tools as clients see them: aliased ones first, in alias order, under their public names."""
    if not TOOL_ALIASES:
        return MCP_TOOLS
    by_name = {tool["name"]: tool for tool in MCP_TOOLS}
    listed = [dict(by_name[core], name=alias) for alias, core in TOOL_ALIASES.items() if core in by_name]
    aliased = set(TOOL_ALIASES.values())
    return listed + [tool for tool in MCP_TOOLS if tool["name"] not in aliased]


def _tags_to_text(tags: Any, tags_json: Any = None) -> str:
    parts: list[str] = []
    if isinstance(tags, list):
        parts.extend(str(t) for t in tags)
    elif isinstance(tags, str) and tags:
        parts.append(tags)
    if isinstance(tags_json, str) and tags_json:
        parts.append(tags_json)
    return " ".join(parts)


def check_decision_redline(
    item: dict[str, Any],
    *,
    require_cloud_sync: bool = False,
    config: FactoryConfig | None = None,
) -> str | None:
    """Return a clear red-line violation message (HTTP 403) if forbidden, else None."""
    if not isinstance(item, dict):
        return None
    cfg = config if config is not None else cfg_mod.load_config()
    if require_cloud_sync and "cloud_sync" in item and int(item.get("cloud_sync") or 0) == 0:
        return "red-line forbidden: cloud_sync=0 decisions MUST remain local-only"
    if cfg.is_confidential_scope(item.get("scope")) or cfg.has_blocked_marker(item.get("scope")):
        return "red-line forbidden: confidential scope MUST NEVER enter remote hub"
    if cfg.is_confidential_task_id(item.get("task_id")):
        return "red-line forbidden: confidential task_id MUST NEVER enter remote hub"
    if cfg.has_blocked_marker(item.get("contract_path")):
        return "red-line forbidden: confidential contract_path MUST NEVER enter remote hub"
    tags_text = _tags_to_text(item.get("tags"), item.get("tags_json"))
    if cfg.has_blocked_marker(tags_text) or cfg.is_blocked_agent(tags_text):
        return "red-line forbidden: confidential tag MUST NEVER enter remote hub"
    if cfg.is_blocked_agent(item.get("source")):
        return "red-line forbidden: blocked confidential source MUST NEVER enter remote hub"
    for field in (
        "scope",
        "topic",
        "decision",
        "source",
        "policy_code",
        "when_trigger",
        "principle",
        "default_action",
        "exceptions",
        "evidence",
    ):
        leak = store.check_secret_leak(str(item.get(field) or ""))
        if leak:
            return f"red-line forbidden: {leak}"
    leak_tags = store.check_secret_leak(tags_text)
    if leak_tags:
        return f"red-line forbidden: {leak_tags}"
    return None


def check_mail_redline(
    item: dict[str, Any],
    *,
    config: FactoryConfig | None = None,
) -> str | None:
    """Return a clear red-line violation message (HTTP 403) if forbidden, else None."""
    if not isinstance(item, dict):
        return None
    cfg = config if config is not None else cfg_mod.load_config()
    if cfg.is_confidential_scope(item.get("scope")) or cfg.has_blocked_marker(item.get("scope")):
        return "red-line forbidden: confidential scope MUST NEVER enter remote hub"
    if cfg.is_confidential_task_id(item.get("task_id")):
        return "red-line forbidden: confidential task_id MUST NEVER enter remote hub"
    if cfg.has_blocked_marker(item.get("contract_path")):
        return "red-line forbidden: confidential contract_path MUST NEVER enter remote hub"
    tags_text = _tags_to_text(item.get("tags"), item.get("tags_json"))
    if cfg.has_blocked_marker(tags_text) or cfg.is_blocked_agent(tags_text):
        return "red-line forbidden: confidential tag MUST NEVER enter remote hub"
    for agent_field in ("from_agent", "to_agent", "claimed_by", "by", "source"):
        if cfg.is_blocked_agent(item.get(agent_field)):
            return f"red-line forbidden: blocked agent in {agent_field} MUST NEVER enter remote hub"
    for field in ("subject", "body", "receipt_note", "note", "scope", "task_id", "contract_path"):
        leak = store.check_secret_leak(str(item.get(field) or ""))
        if leak:
            return f"red-line forbidden: {leak}"
    return None


def _mail_updated_at(row: dict[str, Any]) -> int:
    return max(
        int(row.get("created_at") or 0),
        int(row.get("claimed_at") or 0),
        int(row.get("acked_at") or 0),
    )


def _normalize_tags_json(item: dict[str, Any]) -> str:
    raw_json = item.get("tags_json")
    if isinstance(raw_json, str) and raw_json.strip():
        try:
            parsed = json.loads(raw_json)
            if isinstance(parsed, list):
                return json.dumps(store.parse_tags(parsed), ensure_ascii=False)
        except ValueError:
            pass
    return json.dumps(store.parse_tags(item.get("tags")), ensure_ascii=False)


class HubService:
    """Thread-safe SQLite-backed service logic for tt hubd."""

    def __init__(self, db_path: Path, *, config: FactoryConfig | None = None) -> None:
        self.db_path = db_path
        self.config = config if config is not None else cfg_mod.load_config()
        self._write_lock = threading.Lock()
        with store.connect_hub(self.db_path, config=self.config):
            pass

    def health(self) -> tuple[int, dict[str, Any]]:
        ts = int(time.time())
        try:
            with store.connect_hub(self.db_path, config=self.config) as conn:
                dec_cnt = int(conn.execute("SELECT COUNT(*) FROM decisions").fetchone()[0])
                mail_cnt = int(conn.execute("SELECT COUNT(*) FROM mailbox WHERE status = 'pending'").fetchone()[0])
            return 200, {
                "ok": True,
                "service": SERVER_NAME,
                "version": SERVER_VERSION,
                "db_ok": True,
                "decisions_count": dec_cnt,
                "mailbox_pending": mail_cnt,
                "ts": ts,
            }
        except (sqlite3.Error, OSError) as exc:
            print(f"{SERVER_NAME} health check error: {type(exc).__name__}", file=sys.stderr)
            return 503, {
                "ok": False,
                "service": SERVER_NAME,
                "version": SERVER_VERSION,
                "db_ok": False,
                "ts": ts,
            }

    def mem_query(
        self,
        *,
        query: str = "",
        scope: str | None = None,
        category: str | None = None,
        include_inactive: bool = False,
        limit: int = 30,
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(500, int(limit)))
        if query.strip():
            rows = store.mem_search(
                self.db_path,
                query,
                scope=scope or None,
                category=category or None,
                include_inactive=include_inactive,
                limit=safe_limit,
                config=self.config,
            )
        else:
            rows = store.mem_list(
                self.db_path,
                scope=scope or None,
                category=category or None,
                include_inactive=include_inactive,
                limit=safe_limit,
                config=self.config,
            )
        return [r for r in rows if check_decision_redline(r, config=self.config) is None]

    def mem_match(self, item: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if not isinstance(item, dict):
            return 400, {"ok": False, "error": "JSON object body required"}
        if self.config.is_confidential_scope(item.get("scope")) or self.config.is_confidential_project(item.get("project")):
            return 403, {"ok": False, "error": "red-line forbidden: confidential scope/project MUST remain local-only"}
        query = str(item.get("query") or item.get("q") or "").strip()
        if not query:
            return 400, {"ok": False, "error": "query is required"}
        try:
            safe_limit = max(1, min(50, int(item.get("limit", 5))))
        except (TypeError, ValueError):
            return 400, {"ok": False, "error": "limit must be an integer"}
        raw_record_hit = item.get("record_hit", True)
        record_hit = True if raw_record_hit is None else bool(raw_record_hit)
        try:
            with self._write_lock if record_hit else _NullContext():
                res = store.mem_match(
                    self.db_path,
                    query,
                    project=item.get("project"),
                    scope=item.get("scope"),
                    category=item.get("category"),
                    limit=safe_limit,
                    record_hit=record_hit,
                    config=self.config,
                )
        except ValueError as exc:
            return 400, {"ok": False, "error": str(exc)}
        # Belt-and-suspenders filter on response matches.
        safe_matches = [m for m in res.get("matches", []) if check_decision_redline(m, config=self.config) is None]
        if len(safe_matches) != len(res.get("matches", [])):
            res["matches"] = safe_matches
            if "count" in res:
                res["count"] = len(safe_matches)
            rec = res.get("recommended_policy")
            if rec is not None and check_decision_redline(rec, config=self.config) is not None:
                replacement = safe_matches[0] if safe_matches else None
                res["recommended_policy"] = replacement
                res["primary_policy"] = replacement
                if replacement is None:
                    res["verdict"] = "NO_MATCH_OR_CONFLICT"
                    res["reason"] = "no_matching_policy"
        return 200, res

    def mem_put(self, item: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if not isinstance(item, dict):
            return 400, {"ok": False, "error": "JSON object body required"}
        redline = check_decision_redline(item, require_cloud_sync=False, config=self.config)
        if redline:
            return 403, {"ok": False, "error": redline}
        scope = str(item.get("scope") or "").strip()
        topic = str(item.get("topic") or "").strip()
        decision = str(item.get("decision") or "").strip()
        principle = str(item.get("principle") or "").strip()
        default_action = str(item.get("default_action") or "").strip()
        if not scope or not topic or not (decision or principle or default_action):
            return 400, {"ok": False, "error": "scope, topic, and decision (or principle/default_action) are required"}

        supersedes_id = item.get("supersedes_id") or item.get("supersedes")
        with self._write_lock:
            try:
                dec = store.mem_put(
                    self.db_path,
                    scope=scope,
                    topic=topic,
                    decision=decision,
                    source=str(item.get("source") or ""),
                    tags=item.get("tags"),
                    supersedes_id=str(supersedes_id) if supersedes_id else None,
                    cloud_sync=True,
                    policy_code=str(item.get("policy_code") or ""),
                    category=str(item.get("category") or "general"),
                    when_trigger=str(item.get("when_trigger") or ""),
                    principle=principle,
                    default_action=default_action,
                    authority=str(item.get("authority") or "") or None,
                    exceptions=str(item.get("exceptions") or ""),
                    evidence=str(item.get("evidence") or ""),
                    ttl_class=str(item.get("ttl_class") or "") or None,
                    merge_if_similar=bool(item.get("merge_if_similar", False)),
                    config=self.config,
                )
            except (store.SecretLeakError, store.ConfidentialRedLineError) as exc:
                return 403, {"ok": False, "error": str(exc)}
            except LookupError as exc:
                return 404, {"ok": False, "error": str(exc)}
            except ValueError as exc:
                return 400, {"ok": False, "error": str(exc)}
        return 200, {"ok": True, "decision": dec}

    def mail_list(
        self,
        *,
        to_agent: str | None = None,
        status: str = "pending",
        limit: int = 30,
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(500, int(limit)))
        rows = store.mail_inbox(
            self.db_path,
            to_agent=to_agent or None,
            status=status or "pending",
            limit=safe_limit,
            config=self.config,
        )
        out: list[dict[str, Any]] = []
        for r in rows:
            if check_mail_redline(r, config=self.config) is None:
                r["updated_at"] = _mail_updated_at(r)
                out.append(r)
        return out

    def mail_send(self, item: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if not isinstance(item, dict):
            return 400, {"ok": False, "error": "JSON object body required"}
        redline = check_mail_redline(item, config=self.config)
        if redline:
            return 403, {"ok": False, "error": redline}
        from_agent = str(item.get("from_agent") or "").strip()
        raw_to = item.get("to_agent")
        to_agent = raw_to if isinstance(raw_to, str) else ""
        subject = str(item.get("subject") or "").strip()
        body = str(item.get("body") or "")
        if not from_agent or not to_agent or not subject or not body:
            return 400, {"ok": False, "error": "from_agent, to_agent, subject, and body are required"}

        with self._write_lock:
            try:
                res = store.mail_send(
                    self.db_path,
                    from_agent=from_agent,
                    to_agent=to_agent,
                    subject=subject,
                    body=body,
                    thread_ref=item.get("thread_ref"),
                    task_id=item.get("task_id"),
                    contract_path=item.get("contract_path"),
                    scope=str(item.get("scope") or "global"),
                    priority=str(item.get("priority") or "normal"),
                    dedupe_key=item.get("dedupe_key"),
                    wake=False,
                    config=self.config,
                )
            except store.SecretLeakError as exc:
                return 403, {"ok": False, "error": str(exc)}
            except ValueError as exc:
                return 400, {"ok": False, "error": str(exc)}
        mail = res["mail"]
        mail["updated_at"] = _mail_updated_at(mail)
        return 200, res

    def mail_claim(self, mail_id: str, by: str) -> tuple[int, dict[str, Any]]:
        redline = check_mail_redline({"claimed_by": by, "by": by}, config=self.config)
        if redline:
            return 403, {"ok": False, "error": redline}
        by_clean = str(by or "").strip()
        if not mail_id or not by_clean:
            return 400, {"ok": False, "error": "mail_id and by are required"}
        with self._write_lock:
            try:
                m = store.mail_claim(self.db_path, mail_id=mail_id, by=by_clean, config=self.config)
            except LookupError as exc:
                return 404, {"ok": False, "error": str(exc)}
            except ValueError as exc:
                return 409, {"ok": False, "error": str(exc)}
        m["updated_at"] = _mail_updated_at(m)
        return 200, {"ok": True, "mail": m}

    def mail_ack(self, mail_id: str, by: str | None = None, note: str | None = None) -> tuple[int, dict[str, Any]]:
        redline = check_mail_redline({"by": by, "note": note, "receipt_note": note}, config=self.config)
        if redline:
            return 403, {"ok": False, "error": redline}
        if not mail_id:
            return 400, {"ok": False, "error": "mail_id is required"}
        with self._write_lock:
            try:
                m = store.mail_ack(self.db_path, mail_id=mail_id, by=by, note=note, config=self.config)
            except store.SecretLeakError as exc:
                return 403, {"ok": False, "error": str(exc)}
            except LookupError as exc:
                return 404, {"ok": False, "error": str(exc)}
            except ValueError as exc:
                return 400, {"ok": False, "error": str(exc)}
        m["updated_at"] = _mail_updated_at(m)
        return 200, {"ok": True, "mail": m}

    def sync_push(self, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        if not isinstance(payload, dict):
            return 400, {"ok": False, "error": "JSON object body required"}
        decisions = payload.get("decisions")
        mailbox = payload.get("mailbox")
        if decisions is None:
            decisions = []
        if mailbox is None:
            mailbox = []
        if not isinstance(decisions, list) or not isinstance(mailbox, list):
            return 400, {"ok": False, "error": "decisions and mailbox must be arrays"}

        # Phase 1: pre-validate entire batch before opening write transaction.
        for d in decisions:
            if not isinstance(d, dict):
                return 400, {"ok": False, "error": "each decision must be an object"}
            err = check_decision_redline(d, require_cloud_sync=True, config=self.config)
            if err:
                return 403, {"ok": False, "error": err}
            if (
                not str(d.get("scope") or "").strip()
                or not str(d.get("topic") or "").strip()
                or not str(d.get("decision") or "").strip()
            ):
                return 400, {"ok": False, "error": "decision requires non-empty scope, topic, and decision"}
            st = str(d.get("status") or "active")
            if st not in ("active", "superseded", "archived"):
                return 400, {"ok": False, "error": f"invalid decision status: {st}"}
            try:
                store._validate_policy_enums(d.get("category"), d.get("authority"), d.get("ttl_class"), self.config)
            except ValueError as exc:
                return 400, {"ok": False, "error": str(exc)}

        for m in mailbox:
            if not isinstance(m, dict):
                return 400, {"ok": False, "error": "each mailbox item must be an object"}
            err = check_mail_redline(m, config=self.config)
            if err:
                return 403, {"ok": False, "error": err}
            if (
                not str(m.get("from_agent") or "").strip()
                or not str(m.get("to_agent") or "").strip()
                or not str(m.get("subject") or "").strip()
                or not str(m.get("body") or "")
            ):
                return 400, {"ok": False, "error": "mailbox item requires from_agent, to_agent, subject, and body"}
            pr = str(m.get("priority") or "normal")
            if pr not in store.VALID_PRIORITIES:
                return 400, {"ok": False, "error": f"invalid priority: {pr}"}
            mst = str(m.get("status") or "pending")
            if mst not in ("pending", "claimed", "acked"):
                return 400, {"ok": False, "error": f"invalid mailbox status: {mst}"}

        now = int(time.time())
        dec_count = 0
        mail_count = 0
        skipped_future = {"decisions": 0, "mailbox": 0}

        # Phase 2: atomic SQLite upsert batch. Future-stamped rows are skipped one by one (and counted)
        # rather than failing the batch: stored, they would match every later `since` cursor forever.
        with self._write_lock, store.connect_hub(self.db_path, config=self.config) as conn:
            for d in decisions:
                dec_id = str(d.get("id") or f"dec_{now}_{uuid.uuid4().hex[:6]}")
                created_at = int(d.get("created_at") or now)
                updated_at = int(d.get("updated_at") or created_at)
                if store.is_future_sync_ts(updated_at, now):
                    skipped_future["decisions"] += 1
                    continue
                supersedes_id = d.get("supersedes_id") or d.get("supersedes")
                if supersedes_id:
                    conn.execute(
                        "UPDATE decisions SET status = 'superseded', updated_at = MAX(updated_at, ?) WHERE id = ?",
                        (updated_at, str(supersedes_id)),
                    )
                has_structured = any(
                    k in d
                    for k in (
                        "policy_code",
                        "category",
                        "when_trigger",
                        "principle",
                        "default_action",
                        "authority",
                        "exceptions",
                        "evidence",
                        "ttl_class",
                    )
                )
                if has_structured:
                    eff_cat, eff_auth, eff_ttl = store._validate_policy_enums(
                        d.get("category"), d.get("authority"), d.get("ttl_class"), self.config
                    )
                    conn.execute(
                        """
                        INSERT INTO decisions (
                          id, scope, topic, decision, source, tags_json, status,
                          supersedes_id, cloud_sync, created_at, updated_at,
                          policy_code, category, when_trigger, principle, default_action,
                          authority, exceptions, evidence, ttl_class, hit_count, last_hit_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                          scope = excluded.scope,
                          topic = excluded.topic,
                          decision = excluded.decision,
                          source = excluded.source,
                          tags_json = excluded.tags_json,
                          status = excluded.status,
                          supersedes_id = excluded.supersedes_id,
                          cloud_sync = 1,
                          updated_at = excluded.updated_at,
                          policy_code = excluded.policy_code,
                          category = excluded.category,
                          when_trigger = excluded.when_trigger,
                          principle = excluded.principle,
                          default_action = excluded.default_action,
                          authority = excluded.authority,
                          exceptions = excluded.exceptions,
                          evidence = excluded.evidence,
                          ttl_class = excluded.ttl_class,
                          hit_count = MAX(decisions.hit_count, excluded.hit_count),
                          last_hit_at = COALESCE(
                            MAX(COALESCE(decisions.last_hit_at, 0), COALESCE(excluded.last_hit_at, 0)),
                            decisions.last_hit_at
                          )
                        WHERE excluded.updated_at >= decisions.updated_at
                        """,
                        (
                            dec_id,
                            str(d["scope"]).strip(),
                            str(d["topic"]).strip(),
                            str(d["decision"]).strip(),
                            str(d.get("source") or "").strip(),
                            _normalize_tags_json(d),
                            str(d.get("status") or "active"),
                            str(supersedes_id) if supersedes_id else None,
                            created_at,
                            updated_at,
                            str(d.get("policy_code") or "").strip().upper(),
                            eff_cat,
                            str(d.get("when_trigger") or "").strip(),
                            str(d.get("principle") or "").strip(),
                            str(d.get("default_action") or "").strip(),
                            eff_auth,
                            str(d.get("exceptions") or "").strip(),
                            str(d.get("evidence") or "").strip(),
                            eff_ttl,
                            max(0, int(d.get("hit_count") or 0)),
                            max(0, int(d.get("last_hit_at") or 0)),
                        ),
                    )
                else:
                    # Older peer push without the structured policy columns: never clobber existing structured fields.
                    conn.execute(
                        """
                        INSERT INTO decisions (
                          id, scope, topic, decision, source, tags_json, status,
                          supersedes_id, cloud_sync, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                          scope = excluded.scope,
                          topic = excluded.topic,
                          decision = excluded.decision,
                          source = excluded.source,
                          tags_json = excluded.tags_json,
                          status = excluded.status,
                          supersedes_id = excluded.supersedes_id,
                          cloud_sync = 1,
                          updated_at = excluded.updated_at
                        WHERE excluded.updated_at > decisions.updated_at
                        """,
                        (
                            dec_id,
                            str(d["scope"]).strip(),
                            str(d["topic"]).strip(),
                            str(d["decision"]).strip(),
                            str(d.get("source") or "").strip(),
                            _normalize_tags_json(d),
                            str(d.get("status") or "active"),
                            str(supersedes_id) if supersedes_id else None,
                            created_at,
                            updated_at,
                        ),
                    )
                dec_count += 1

            for m in mailbox:
                mail_id = str(m.get("id") or f"mail_{now}_{uuid.uuid4().hex[:6]}")
                created_at = int(m.get("created_at") or now)
                claimed_at = int(m["claimed_at"]) if m.get("claimed_at") is not None else None
                acked_at = int(m["acked_at"]) if m.get("acked_at") is not None else None
                if store.is_future_sync_ts(max(created_at, claimed_at or 0, acked_at or 0), now):
                    skipped_future["mailbox"] += 1
                    continue
                conn.execute(
                    """
                    INSERT INTO mailbox (
                      id, from_agent, to_agent, subject, body, thread_ref, task_id,
                      contract_path, scope, priority, status, delivery_state,
                      delivery_attempts, last_delivery_error, claimed_by, receipt_note,
                      dedupe_key, created_at, claimed_at, acked_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                      status = CASE
                        WHEN mailbox.status = 'acked' THEN 'acked'
                        WHEN excluded.status = 'acked' THEN 'acked'
                        WHEN mailbox.status = 'claimed' AND excluded.status = 'pending' THEN 'claimed'
                        ELSE excluded.status
                      END,
                      claimed_by = COALESCE(excluded.claimed_by, mailbox.claimed_by),
                      receipt_note = COALESCE(excluded.receipt_note, mailbox.receipt_note),
                      claimed_at = COALESCE(excluded.claimed_at, mailbox.claimed_at),
                      acked_at = COALESCE(excluded.acked_at, mailbox.acked_at)
                    """,
                    (
                        mail_id,
                        str(m["from_agent"]).strip(),
                        str(m["to_agent"]) if m.get("to_agent") is not None else "",
                        str(m["subject"]).strip(),
                        str(m["body"]),
                        m.get("thread_ref") or mail_id,
                        m.get("task_id"),
                        m.get("contract_path"),
                        str(m.get("scope") or "global").strip(),
                        str(m.get("priority") or "normal"),
                        str(m.get("status") or "pending"),
                        str(m.get("delivery_state") or "hub_synced"),
                        int(m.get("delivery_attempts") or 0),
                        m.get("last_delivery_error"),
                        m.get("claimed_by"),
                        m.get("receipt_note"),
                        m.get("dedupe_key"),
                        created_at,
                        claimed_at,
                        acked_at,
                    ),
                )
                mail_count += 1
            conn.commit()

        return 200, {
            "ok": True,
            "accepted_decisions": dec_count,
            "accepted_mailbox": mail_count,
            "skipped_future": skipped_future,
            "server_time": now,
        }

    def sync_pull(self, *, since: int = 0, limit: int = 200) -> tuple[int, dict[str, Any]]:
        safe_since = max(0, int(since))
        safe_limit = max(1, min(1000, int(limit)))
        now = int(time.time())
        # Rows stamped beyond clock skew match every `since` cursor: keep them out of the response
        # (and report how many are held back) instead of re-serving them on every pull.
        horizon = now + store.SYNC_FUTURE_SKEW_SEC
        with store.connect_hub(self.db_path, config=self.config) as conn:
            dec_rows = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM decisions WHERE updated_at >= ? AND updated_at <= ? ORDER BY updated_at ASC LIMIT ?",
                    (safe_since, horizon, safe_limit),
                ).fetchall()
            ]
            mail_rows = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT * FROM mailbox
                    WHERE MAX(created_at, COALESCE(claimed_at, 0), COALESCE(acked_at, 0)) >= ?
                      AND MAX(created_at, COALESCE(claimed_at, 0), COALESCE(acked_at, 0)) <= ?
                    ORDER BY MAX(created_at, COALESCE(claimed_at, 0), COALESCE(acked_at, 0)) ASC
                    LIMIT ?
                    """,
                    (safe_since, horizon, safe_limit),
                ).fetchall()
            ]
            skipped_future = {
                "decisions": int(conn.execute("SELECT COUNT(*) FROM decisions WHERE updated_at > ?", (horizon,)).fetchone()[0]),
                "mailbox": int(
                    conn.execute(
                        "SELECT COUNT(*) FROM mailbox WHERE MAX(created_at, COALESCE(claimed_at, 0), COALESCE(acked_at, 0)) > ?",
                        (horizon,),
                    ).fetchone()[0]
                ),
            }
        decisions = [d for d in dec_rows if check_decision_redline(d, require_cloud_sync=True, config=self.config) is None]
        mailbox: list[dict[str, Any]] = []
        for m in mail_rows:
            if check_mail_redline(m, config=self.config) is None:
                m["updated_at"] = _mail_updated_at(m)
                mailbox.append(m)
        return 200, {
            "ok": True,
            "since": safe_since,
            "server_time": now,
            "skipped_future": skipped_future,
            "decisions": decisions,
            "mailbox": mailbox,
        }

    def handle_mcp(self, rpc: Any) -> tuple[int, dict[str, Any]]:
        if not isinstance(rpc, dict):
            return 400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}

        method = rpc.get("method")
        req_id = rpc.get("id")
        params = rpc.get("params") or {}
        if not isinstance(params, dict):
            return 400, {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Invalid params"}}

        if req_id is None and isinstance(method, str) and method.startswith("notifications/"):
            return 202, {"ok": True}

        if method == "initialize":
            proto = params.get("protocolVersion") or DEFAULT_PROTOCOL_VERSION
            return 200, {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": proto,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                },
            }

        if method == "ping":
            return 200, {"jsonrpc": "2.0", "id": req_id, "result": {}}

        if method == "tools/list":
            return 200, {"jsonrpc": "2.0", "id": req_id, "result": {"tools": _listed_tools()}}

        if method == "tools/call":
            tname = params.get("name")
            targs = params.get("arguments")
            if targs is None:
                targs = {}
            if not isinstance(tname, str) or not isinstance(targs, dict):
                return 400, {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "tools/call requires string name and object arguments"},
                }
            http_status, payload, is_err = self._call_mcp_tool(tname, targs)
            return http_status, {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
                    "isError": is_err,
                },
            }

        return 200, {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }

    def _call_mcp_tool(self, name: str, args: dict[str, Any]) -> tuple[int, dict[str, Any], bool]:
        name = TOOL_ALIASES.get(name, name)
        if name == "mem_match":
            if "query" not in args:
                return 200, {"ok": False, "error": "query is required"}, True
            status, body = self.mem_match(args)
            http_code = 403 if status == 403 else 200
            return http_code, body, status >= 400

        if name == "mem_search":
            if "query" not in args:
                return 200, {"ok": False, "error": "query is required"}, True
            rows = self.mem_query(
                query=str(args.get("query") or ""),
                scope=args.get("scope"),
                category=args.get("category"),
                include_inactive=bool(args.get("include_inactive", False)),
                limit=int(args.get("limit", 20)),
            )
            return 200, {"ok": True, "count": len(rows), "decisions": rows}, False

        if name == "mem_list":
            rows = self.mem_query(
                query="",
                scope=args.get("scope"),
                category=args.get("category"),
                include_inactive=bool(args.get("include_inactive", False)),
                limit=int(args.get("limit", 30)),
            )
            return 200, {"ok": True, "count": len(rows), "decisions": rows}, False

        if name == "mem_put":
            status, body = self.mem_put(args)
            http_code = 403 if status == 403 else 200
            return http_code, body, status >= 400

        if name == "mail_send":
            status, body = self.mail_send(args)
            http_code = 403 if status == 403 else 200
            return http_code, body, status >= 400

        if name == "mail_inbox":
            rows = self.mail_list(
                to_agent=args.get("to_agent"),
                status=str(args.get("status", "pending")),
                limit=int(args.get("limit", 30)),
            )
            return 200, {"ok": True, "count": len(rows), "messages": rows}, False

        if name == "mail_claim":
            status, body = self.mail_claim(str(args.get("mail_id") or ""), str(args.get("by") or ""))
            http_code = 403 if status == 403 else 200
            return http_code, body, status >= 400

        if name == "mail_ack":
            status, body = self.mail_ack(str(args.get("mail_id") or ""), by=args.get("by"), note=args.get("note"))
            http_code = 403 if status == 403 else 200
            return http_code, body, status >= 400

        if name == "hub_health":
            status, body = self.health()
            return 200, body, status >= 400

        return 200, {"ok": False, "error": f"unknown tool: {name}"}, True


class _NullContext:
    def __enter__(self) -> None:
        return None

    def __exit__(self, *_exc: object) -> None:
        return None


class HubHTTPServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[http.server.BaseHTTPRequestHandler],
        *,
        service: HubService,
        bearer_secret: str,
        max_body_bytes: int,
    ) -> None:
        self.service = service
        self.bearer_secret = bearer_secret
        self.max_body_bytes = max_body_bytes
        super().__init__(server_address, handler_cls)

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc_type = sys.exc_info()[0]
        name = exc_type.__name__ if exc_type else "UnknownError"
        print(f"{SERVER_NAME} connection error from {client_address[0]}: {name}", file=sys.stderr, flush=True)


class HubRequestHandler(http.server.BaseHTTPRequestHandler):
    server: HubHTTPServer  # type: ignore[assignment]
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        path_only = urllib.parse.urlsplit(getattr(self, "path", "")).path
        cmd = getattr(self, "command", "-")
        ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
        status = str(args[1]) if len(args) >= 2 else "-"
        print(f"[{ts}] {SERVER_NAME} {self.client_address[0]} {cmd} {path_only} {status}", file=sys.stderr, flush=True)

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _check_auth(self) -> bool:
        expected = self.server.bearer_secret
        if not expected:
            return True
        auth = self.headers.get("Authorization") or ""
        if not auth.startswith("Bearer "):
            self._send_json(401, {"ok": False, "error": "unauthorized: missing Bearer credential"})
            return False
        supplied = auth[7:].strip()
        if not supplied or not hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8")):
            self._send_json(401, {"ok": False, "error": "unauthorized: invalid Bearer credential"})
            return False
        return True

    def _read_json_body(self, *, allow_empty: bool = False) -> tuple[bool, Any, int, dict[str, Any] | None]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None or not raw_len.strip():
            if allow_empty:
                return True, {}, 200, None
            return False, None, 400, {"ok": False, "error": "missing Content-Length"}
        if not raw_len.strip().isdigit():
            return False, None, 400, {"ok": False, "error": "invalid Content-Length"}
        length = int(raw_len.strip())
        if length > self.server.max_body_bytes:
            return False, None, 413, {"ok": False, "error": "payload too large"}
        if length == 0:
            if allow_empty:
                return True, {}, 200, None
            return False, None, 400, {"ok": False, "error": "empty request body"}
        raw = self.rfile.read(length)
        try:
            return True, json.loads(raw.decode("utf-8")), 200, None
        except (UnicodeDecodeError, ValueError):
            return False, None, 400, {"ok": False, "error": "invalid JSON body"}

    def _parse_int_param(self, qs: dict[str, list[str]], key: str, default: int) -> int:
        val = (qs.get(key) or [str(default)])[0].strip()
        try:
            return int(val)
        except ValueError:
            return default

    def do_GET(self) -> None:
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/health":
                status, body = self.server.service.health()
                self._send_json(status, body)
                return

            if not self._check_auth():
                return

            if path == "/api/mem":
                q = (qs.get("q") or [""])[0]
                scope = (qs.get("scope") or [""])[0]
                cat = (qs.get("category") or [""])[0]
                inc = (qs.get("include_inactive") or ["0"])[0].lower() in ("1", "true", "yes")
                limit = self._parse_int_param(qs, "limit", 30)
                rows = self.server.service.mem_query(
                    query=q,
                    scope=scope or None,
                    category=cat or None,
                    include_inactive=inc,
                    limit=limit,
                )
                self._send_json(200, {"ok": True, "count": len(rows), "decisions": rows})
                return

            if path == "/api/mem/match":
                raw_rh = (qs.get("record_hit") or [""])[0].strip().lower()
                if not raw_rh:
                    record_hit = True
                elif raw_rh in ("0", "false", "no", "off"):
                    record_hit = False
                else:
                    record_hit = raw_rh in ("1", "true", "yes", "on")
                payload = {
                    "query": (qs.get("q") or qs.get("query") or [""])[0],
                    "project": (qs.get("project") or [""])[0] or None,
                    "scope": (qs.get("scope") or [""])[0] or None,
                    "category": (qs.get("category") or [""])[0] or None,
                    "limit": self._parse_int_param(qs, "limit", 5),
                    "record_hit": record_hit,
                }
                status, body = self.server.service.mem_match(payload)
                self._send_json(status, body)
                return

            if path == "/api/mail":
                to_agent = (qs.get("to") or [""])[0]
                status_filter = (qs.get("status") or ["pending"])[0]
                limit = self._parse_int_param(qs, "limit", 30)
                rows = self.server.service.mail_list(to_agent=to_agent or None, status=status_filter, limit=limit)
                self._send_json(200, {"ok": True, "count": len(rows), "messages": rows})
                return

            if path == "/api/sync/pull":
                since = self._parse_int_param(qs, "since", 0)
                limit = self._parse_int_param(qs, "limit", 200)
                status, body = self.server.service.sync_pull(since=since, limit=limit)
                self._send_json(status, body)
                return

            self._send_json(404, {"ok": False, "error": "not found"})
        except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, RuntimeError) as exc:
            print(f"{SERVER_NAME} GET error: {type(exc).__name__}", file=sys.stderr, flush=True)
            self._send_json(500, {"ok": False, "error": "internal server error"})

    def do_POST(self) -> None:
        try:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path

            if not self._check_auth():
                return

            if path == "/mcp":
                ok, rpc, err_code, err_body = self._read_json_body(allow_empty=False)
                if not ok:
                    if err_code == 413:
                        self._send_json(413, err_body or {"ok": False, "error": "payload too large"})
                    else:
                        self._send_json(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
                    return
                status, body = self.server.service.handle_mcp(rpc)
                self._send_json(status, body)
                return

            if path == "/api/mem":
                ok, data, err_code, err_body = self._read_json_body(allow_empty=False)
                if not ok:
                    self._send_json(err_code, err_body or {"ok": False, "error": "bad request"})
                    return
                status, body = self.server.service.mem_put(data)
                self._send_json(status, body)
                return

            if path == "/api/mem/match":
                ok, data, err_code, err_body = self._read_json_body(allow_empty=False)
                if not ok:
                    self._send_json(err_code, err_body or {"ok": False, "error": "bad request"})
                    return
                status, body = self.server.service.mem_match(data)
                self._send_json(status, body)
                return

            if path == "/api/mail":
                ok, data, err_code, err_body = self._read_json_body(allow_empty=False)
                if not ok:
                    self._send_json(err_code, err_body or {"ok": False, "error": "bad request"})
                    return
                status, body = self.server.service.mail_send(data)
                self._send_json(status, body)
                return

            m_claim = _CLAIM_RE.match(path)
            if m_claim:
                ok, data, err_code, err_body = self._read_json_body(allow_empty=True)
                if not ok:
                    self._send_json(err_code, err_body or {"ok": False, "error": "bad request"})
                    return
                if not isinstance(data, dict):
                    self._send_json(400, {"ok": False, "error": "JSON object body required"})
                    return
                mail_id = urllib.parse.unquote(m_claim.group(1))
                status, body = self.server.service.mail_claim(mail_id, str(data.get("by") or ""))
                self._send_json(status, body)
                return

            m_ack = _ACK_RE.match(path)
            if m_ack:
                ok, data, err_code, err_body = self._read_json_body(allow_empty=True)
                if not ok:
                    self._send_json(err_code, err_body or {"ok": False, "error": "bad request"})
                    return
                if not isinstance(data, dict):
                    self._send_json(400, {"ok": False, "error": "JSON object body required"})
                    return
                mail_id = urllib.parse.unquote(m_ack.group(1))
                status, body = self.server.service.mail_ack(mail_id, by=data.get("by"), note=data.get("note"))
                self._send_json(status, body)
                return

            if path == "/api/sync/push":
                ok, data, err_code, err_body = self._read_json_body(allow_empty=False)
                if not ok:
                    self._send_json(err_code, err_body or {"ok": False, "error": "bad request"})
                    return
                status, body = self.server.service.sync_push(data)
                self._send_json(status, body)
                return

            self._send_json(404, {"ok": False, "error": "not found"})
        except (sqlite3.Error, OSError, ValueError, TypeError, KeyError, RuntimeError) as exc:
            print(f"{SERVER_NAME} POST error: {type(exc).__name__}", file=sys.stderr, flush=True)
            self._send_json(500, {"ok": False, "error": "internal server error"})


def load_bearer_secret(
    token_file_arg: str | None,
    *,
    allow_insecure_local_dev: bool,
    host: str,
) -> str:
    """Resolve and validate Bearer credential without ever printing its value."""
    val = ""
    if token_file_arg is not None:
        tf_path = Path(token_file_arg).expanduser()
        if not tf_path.is_file():
            raise ValueError(f"token file not found: {tf_path}")
        mode = stat.S_IMODE(tf_path.stat().st_mode)
        if mode != 0o600:
            print(
                f"{SERVER_NAME} warning: token file {tf_path} permissions are {oct(mode)}, expected 0o600",
                file=sys.stderr,
                flush=True,
            )
        val = tf_path.read_text(encoding="utf-8").strip()
    elif cfg_mod.env("TT_HUB_TOKEN").strip():
        val = cfg_mod.env("TT_HUB_TOKEN").strip()
    else:
        default_tf = Path(DEFAULT_TOKEN_FILE).expanduser()
        if default_tf.is_file():
            mode = stat.S_IMODE(default_tf.stat().st_mode)
            if mode != 0o600:
                print(
                    f"{SERVER_NAME} warning: token file {default_tf} permissions are {oct(mode)}, expected 0o600",
                    file=sys.stderr,
                    flush=True,
                )
            val = default_tf.read_text(encoding="utf-8").strip()

    if not allow_insecure_local_dev:
        if len(val) < MIN_TOKEN_LEN:
            raise ValueError(
                f"refusing to start: Bearer credential must be at least {MIN_TOKEN_LEN} characters "
                "(provide --token-file or TT_HUB_TOKEN; use --allow-insecure-local-dev only for local tests)"
            )
    elif not val and host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("refusing to start without credential on non-loopback host even with --allow-insecure-local-dev")

    return val


def build_server(
    *,
    host: str,
    port: int,
    db_path: Path,
    bearer_secret: str,
    max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
    config: FactoryConfig | None = None,
) -> HubHTTPServer:
    service = HubService(db_path, config=config)
    return HubHTTPServer(
        (host, port),
        HubRequestHandler,
        service=service,
        bearer_secret=bearer_secret,
        max_body_bytes=max_body_bytes,
    )


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt hubd"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog=PROG,
        description="Self-Hosted LAN/Tailscale Hub Daemon (Pure Python 3.9+ stdlib)",
    )
    ap.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1; use Tailscale IPv4 on server)")
    ap.add_argument("--port", type=int, default=8780, help="Listen port (default: 8780)")
    ap.add_argument("--db", default=None, help=f"SQLite DB path (default: factory.toml or {DEFAULT_DB_PATH})")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    ap.add_argument(
        "--token-file",
        default=None,
        help=f"Path to 0600 Bearer credential file (default: {DEFAULT_TOKEN_FILE} or TT_HUB_TOKEN env)",
    )
    ap.add_argument(
        "--max-body-bytes",
        type=int,
        default=DEFAULT_MAX_BODY_BYTES,
        help=f"Maximum HTTP request body size in bytes (default: {DEFAULT_MAX_BODY_BYTES})",
    )
    ap.add_argument(
        "--allow-insecure-local-dev",
        action="store_true",
        help="Allow short/empty credential for local unit tests only (NEVER use in production)",
    )
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    cfg = cfg_mod.load_config(args.config)

    if args.max_body_bytes <= 0:
        print(f"{SERVER_NAME} error: --max-body-bytes must be positive", file=sys.stderr)
        return 2

    try:
        bearer_secret = load_bearer_secret(
            args.token_file,
            allow_insecure_local_dev=bool(args.allow_insecure_local_dev),
            host=args.host,
        )
    except (OSError, ValueError) as exc:
        print(f"{SERVER_NAME} startup error: {exc}", file=sys.stderr)
        return 2

    db_path = store.get_hub_db_path(args.db, config=cfg)
    try:
        server = build_server(
            host=args.host,
            port=args.port,
            db_path=db_path,
            bearer_secret=bearer_secret,
            max_body_bytes=args.max_body_bytes,
            config=cfg,
        )
    except OSError as exc:
        print(f"{SERVER_NAME} failed to bind {args.host}:{args.port}: {exc}", file=sys.stderr)
        return 1

    shutting_down = threading.Event()

    def _handle_signal(signum: int, _frame: Any) -> None:
        if shutting_down.is_set():
            return
        shutting_down.set()
        print(f"{SERVER_NAME} received signal {signum}; shutting down...", file=sys.stderr, flush=True)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    actual_host, actual_port = server.server_address[:2]
    print(
        f"{SERVER_NAME} v{SERVER_VERSION} listening on http://{actual_host}:{actual_port} (db={db_path})",
        file=sys.stderr,
        flush=True,
    )
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
