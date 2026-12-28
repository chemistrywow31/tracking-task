"""Dual-framing Stdio JSON-RPC 2.0 MCP Server for Shared Decision Brain, Mailbox & Sense (`tt mcp`).

Zero external dependencies. Speaks JSON-RPC 2.0 MCP over stdio supporting BOTH
newline-delimited JSON and Content-Length framed messages. Never writes logs to stdout.

Exposes 9 generic tools:
  - mem_match, mem_search, mem_put, mem_list
  - mail_send, mail_inbox, mail_claim, mail_ack
  - sense_status
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from typing import Any, BinaryIO

from .. import config as cfg_mod
from . import store

SERVER_NAME = "tt-hub-mcp"
# Public tool name -> core tool name. A wrapper that must keep older tool names alive fills this in;
# calls under either name reach the same handler.
TOOL_ALIASES: dict[str, str] = {}


def _listed_tools() -> list[dict[str, Any]]:
    """Tools as clients see them: aliased ones first, in alias order, under their public names."""
    if not TOOL_ALIASES:
        return TOOLS
    by_name = {tool["name"]: tool for tool in TOOLS}
    listed = [dict(by_name[core], name=alias) for alias, core in TOOL_ALIASES.items() if core in by_name]
    aliased = set(TOOL_ALIASES.values())
    return listed + [tool for tool in TOOLS if tool["name"] not in aliased]
SERVER_VERSION = "2.4.0"
DEFAULT_PROTOCOL_VERSION = "2024-11-05"

TOOLS: list[dict[str, Any]] = [
    {
        "name": "mem_match",
        "description": (
            "Run 6-step context-rot-proof policy matching (active + scope pruning, fixed categories + "
            "always-on security_redline, bilingual EN+CJK tokenization, specificity & seasonal decay) "
            "and return a deterministic verdict (MUST_ASK | AUTO_DECIDE | DECIDE_AND_NOTIFY | NO_MATCH_OR_CONFLICT)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Decision question or trigger keywords (EN/CJK)"},
                "project": {"type": "string", "description": "Optional project slug (narrows to global + project:<p>)"},
                "scope": {"type": "string", "description": "Optional explicit scope filter"},
                "category": {
                    "type": "string",
                    "enum": [*store.VALID_CATEGORIES, "all"],
                    "description": "Optional category slot (security_redline is always included)",
                },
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
        "description": "Search active locked decisions across agents and projects (EN & CJK).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search terms (space-separated tokens)"},
                "scope": {"type": "string", "description": "Optional scope filter (e.g. global, project:my-api)"},
                "category": {"type": "string", "enum": list(store.VALID_CATEGORIES)},
                "include_inactive": {"type": "boolean", "default": False},
                "limit": {"type": "integer", "default": 20},
            },
            "required": ["query"],
        },
    },
    {
        "name": "mem_put",
        "description": "Store a structured policy or decision (enforces secret-leak block and confidential local-only red line).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "scope": {"type": "string", "description": "e.g. global, project:my-api, confidential"},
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
                "tags": {"type": "string", "description": "Comma-separated tags"},
                "supersedes": {"type": "string", "description": "Optional old decision ID to mark superseded"},
                "cloud_sync": {"type": "boolean", "default": False},
            },
            "required": ["scope", "topic"],
        },
    },
    {
        "name": "mem_list",
        "description": "List stored decisions from the shared Hub DB.",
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
        "description": "Send a durable mailbox message to another agent (optionally waking it via runner CLI).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "from_agent": {"type": "string"},
                "to_agent": {"type": "string", "description": "e.g. bot:ApiLead, remote:hub-host:OpsLead, cli:agent"},
                "subject": {"type": "string"},
                "body": {"type": "string"},
                "thread_ref": {"type": "string"},
                "task_id": {"type": "string"},
                "contract_path": {"type": "string"},
                "scope": {"type": "string", "default": "global"},
                "priority": {"type": "string", "enum": list(store.VALID_PRIORITIES), "default": "normal"},
                "dedupe_key": {"type": "string"},
                "wake": {"type": "boolean", "default": False},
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
        "name": "sense_status",
        "description": "Read the latest 0-token sense telemetry and live task status (live/stalled/starved/queued/waiting).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {"type": "string", "description": "Optional project slug filter"},
            },
        },
    },
]


def sense_status_snapshot(
    hub_db: str | None,
    tasks_db: str | None,
    *,
    project: str | None = None,
    config: cfg_mod.FactoryConfig | None = None,
) -> dict[str, Any]:
    cfg = config if config is not None else cfg_mod.load_config()
    raw_state = store.get_sense_state(hub_db, config=cfg)
    parsed_state: dict[str, Any] = {}
    for k, entry in raw_state.items():
        val = entry["value"]
        if k.endswith("_json"):
            try:
                parsed_state[k] = json.loads(val)
            except (ValueError, TypeError):
                parsed_state[k] = val
        elif k in ("last_run_at", "stalled_count", "starved_count", "last_gh_check_at"):
            try:
                parsed_state[k] = int(val)
            except ValueError:
                parsed_state[k] = val
        elif k == "remote_hub_online" or k == store.remote_host_state_key(cfg):
            parsed_state[k] = val.lower() in ("true", "1", "yes")
        else:
            parsed_state[k] = val

    nudge_states = store.load_nudge_states(hub_db, now=int(time.time()), config=cfg)

    tasks: list[dict[str, Any]] = []
    tt_path = store.get_tasks_db_path(tasks_db, config=cfg)
    if tt_path.is_file():
        proj_filter = cfg.norm_project(project) if project else None
        with store.connect_tasks(tt_path, config=cfg) as conn:
            has_task = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task'").fetchone()
            if has_task:
                sql = "SELECT id, project, title, state, runner, paused, last_at, handoff_ref FROM task WHERE state != 'closed'"
                params: list[Any] = []
                if proj_filter:
                    sql += " AND project = ?"
                    params.append(proj_filter)
                sql += " ORDER BY project ASC, last_at DESC"
                for r in conn.execute(sql, params).fetchall():
                    meta = store.parse_meta(r["handoff_ref"])
                    stall_reason = meta.get("stall_reason", "none")
                    entry: dict[str, Any] = {
                        "id": r["id"],
                        "project": r["project"],
                        "title": r["title"],
                        "state": r["state"],
                        "runner": r["runner"],
                        "paused": bool(r["paused"]),
                        "last_at": r["last_at"],
                        "live_state": meta.get("live_state", "idle"),
                        "live_worker": meta.get("live_worker", ""),
                        "live_seen": int(meta["live_seen"]) if meta.get("live_seen", "").isdigit() else None,
                        "stall_reason": stall_reason,
                        "pr_ci": meta.get("pr_ci", "unknown"),
                        "after": [x for x in meta.get("after", "").split(",") if x],
                    }
                    if stall_reason and stall_reason != "none":
                        ns = nudge_states.get(f"{r['id']}:{stall_reason}")
                        if ns is not None:
                            entry["nudge_state"] = ns
                    tasks.append(entry)
    return {"ok": True, "sense_state": parsed_state, "open_tasks_count": len(tasks), "tasks": tasks}


def call_tool(
    name: str,
    arguments: dict[str, Any],
    hub_db: str | None,
    tasks_db: str | None,
    *,
    config: cfg_mod.FactoryConfig | None = None,
) -> tuple[dict[str, Any], bool]:
    cfg = config if config is not None else cfg_mod.load_config()
    try:
        if name == "mem_match":
            raw_record_hit = arguments.get("record_hit", True)
            record_hit = True if raw_record_hit is None else bool(raw_record_hit)
            res = store.mem_match(
                hub_db,
                str(arguments["query"]),
                project=arguments.get("project"),
                scope=arguments.get("scope"),
                category=arguments.get("category"),
                limit=int(arguments.get("limit", 5)),
                record_hit=record_hit,
                config=cfg,
            )
            return res, False

        if name == "mem_search":
            rows = store.mem_search(
                hub_db,
                str(arguments["query"]),
                scope=arguments.get("scope"),
                category=arguments.get("category"),
                include_inactive=bool(arguments.get("include_inactive", False)),
                limit=int(arguments.get("limit", 20)),
                config=cfg,
            )
            return {"ok": True, "count": len(rows), "decisions": rows}, False

        if name == "mem_put":
            dec = store.mem_put(
                hub_db,
                scope=str(arguments["scope"]),
                topic=str(arguments["topic"]),
                decision=str(arguments.get("decision", "")),
                source=str(arguments.get("source", "")),
                tags=arguments.get("tags"),
                supersedes_id=arguments.get("supersedes"),
                cloud_sync=bool(arguments.get("cloud_sync", False)),
                policy_code=str(arguments.get("policy_code", "")),
                category=str(arguments.get("category", "general")),
                when_trigger=str(arguments.get("when_trigger", "")),
                principle=str(arguments.get("principle", "")),
                default_action=str(arguments.get("default_action", "")),
                authority=arguments.get("authority") or None,
                exceptions=str(arguments.get("exceptions", "")),
                evidence=str(arguments.get("evidence", "")),
                ttl_class=arguments.get("ttl_class") or None,
                merge_if_similar=bool(arguments.get("merge_if_similar", False)),
                config=cfg,
            )
            return {"ok": True, "decision": dec}, False

        if name == "mem_list":
            rows = store.mem_list(
                hub_db,
                scope=arguments.get("scope"),
                category=arguments.get("category"),
                include_inactive=bool(arguments.get("include_inactive", False)),
                limit=int(arguments.get("limit", 30)),
                config=cfg,
            )
            return {"ok": True, "count": len(rows), "decisions": rows}, False

        if name == "mail_send":
            res = store.mail_send(
                hub_db,
                from_agent=str(arguments["from_agent"]),
                to_agent=str(arguments["to_agent"]),
                subject=str(arguments["subject"]),
                body=str(arguments["body"]),
                thread_ref=arguments.get("thread_ref"),
                task_id=arguments.get("task_id"),
                contract_path=arguments.get("contract_path"),
                scope=str(arguments.get("scope", "global")),
                priority=str(arguments.get("priority", "normal")),
                dedupe_key=arguments.get("dedupe_key"),
                wake=bool(arguments.get("wake", False)),
                config=cfg,
            )
            return res, False

        if name == "mail_inbox":
            rows = store.mail_inbox(
                hub_db,
                to_agent=arguments.get("to_agent"),
                status=str(arguments.get("status", "pending")),
                limit=int(arguments.get("limit", 30)),
                config=cfg,
            )
            return {"ok": True, "count": len(rows), "messages": rows}, False

        if name == "mail_claim":
            m = store.mail_claim(hub_db, mail_id=str(arguments["mail_id"]), by=str(arguments["by"]), config=cfg)
            return {"ok": True, "mail": m}, False

        if name == "mail_ack":
            m = store.mail_ack(
                hub_db,
                mail_id=str(arguments["mail_id"]),
                by=arguments.get("by"),
                note=arguments.get("note"),
                config=cfg,
            )
            return {"ok": True, "mail": m}, False

        if name == "sense_status":
            return sense_status_snapshot(hub_db, tasks_db, project=arguments.get("project"), config=cfg), False

        return {"ok": False, "error": f"unknown tool: {name}"}, True
    except (KeyError, ValueError, LookupError, store.SecretLeakError, store.ConfidentialRedLineError) as exc:
        return {"ok": False, "error": str(exc)}, True
    except OSError as exc:
        print(f"{SERVER_NAME} tool error ({name}): {exc}", file=sys.stderr)
        return {"ok": False, "error": f"internal error: {exc}"}, True


def handle_rpc(
    msg: dict[str, Any],
    hub_db: str | None,
    tasks_db: str | None,
    *,
    config: cfg_mod.FactoryConfig | None = None,
) -> dict[str, Any] | None:
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}

    if req_id is None and isinstance(method, str) and method.startswith("notifications/"):
        return None

    if method == "initialize":
        proto = params.get("protocolVersion") or DEFAULT_PROTOCOL_VERSION
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": proto,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": _listed_tools()}}

    if method == "tools/call":
        tname = params.get("name")
        targs = params.get("arguments")
        if targs is None:
            targs = {}
        if not isinstance(tname, str) or not isinstance(targs, dict):
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "Invalid params: tools/call requires string name and object arguments"},
            }
        payload, is_err = call_tool(TOOL_ALIASES.get(tname, tname), targs, hub_db, tasks_db, config=config)
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
                "isError": is_err,
            },
        }

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def _read_exact(stream: BinaryIO, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def read_message(stream: BinaryIO) -> tuple[dict[str, Any] | None, str]:
    """Read one MCP message in either newline-JSON or Content-Length framing."""
    while True:
        line = stream.readline()
        if not line:
            return None, "eof"
        stripped = line.strip()
        if not stripped:
            continue

        if stripped.startswith((b"{", b"[")):
            return json.loads(stripped.decode("utf-8")), "ndjson"

        headers: dict[str, str] = {}
        cur = line
        while cur and cur.strip():
            decoded = cur.decode("ascii", errors="replace")
            if ":" in decoded:
                k, v = decoded.split(":", 1)
                headers[k.strip().lower()] = v.strip()
            cur = stream.readline()
        length_raw = headers.get("content-length")
        if not length_raw or not length_raw.isdigit():
            raise ValueError(f"malformed MCP header: {headers}")
        body = _read_exact(stream, int(length_raw))
        return json.loads(body.decode("utf-8")), "lsp"


def write_message(stream: BinaryIO, payload: dict[str, Any], framing: str) -> None:
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    if framing == "lsp":
        header = f"Content-Length: {len(raw)}\r\n\r\n".encode("ascii")
        stream.write(header + raw)
    else:
        stream.write(raw + b"\n")
    stream.flush()


def serve_stdio(
    hub_db: str | None,
    tasks_db: str | None,
    *,
    config: cfg_mod.FactoryConfig | None = None,
    in_stream: BinaryIO | None = None,
    out_stream: BinaryIO | None = None,
) -> int:
    stdin = in_stream if in_stream is not None else sys.stdin.buffer
    stdout = out_stream if out_stream is not None else sys.stdout.buffer
    while True:
        try:
            msg, framing = read_message(stdin)
        except json.JSONDecodeError as exc:
            write_message(
                stdout,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {exc}"}},
                "ndjson",
            )
            continue
        except (OSError, ValueError, UnicodeDecodeError) as exc:
            print(f"tt-hub-mcp read error: {exc}", file=sys.stderr)
            break

        if msg is None:
            break
        if not isinstance(msg, dict):
            write_message(
                stdout,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}},
                framing,
            )
            continue

        resp = handle_rpc(msg, hub_db, tasks_db, config=config)
        if resp is not None:
            write_message(stdout, resp, framing)
    return 0


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt mcp"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="Unified Stdio MCP Server (Decision Brain, Mailbox & Sense)")
    ap.add_argument("--hub-db", default=None, help="Path to hub SQLite DB")
    ap.add_argument("--tasks-db", "--tt-db", dest="tasks_db", default=None, help="Path to tasks SQLite DB")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    cfg = cfg_mod.load_config(args.config)
    return serve_stdio(args.hub_db, args.tasks_db, config=cfg)


if __name__ == "__main__":
    raise SystemExit(main())
