"""Harness onboarding for `tt`: wire, verify, repeat (`tt onboard install|doctor|rules`, `tt doctor`).

``install`` wires a coding harness to this checkout without ever replacing what the user already has:

* heartbeat hooks (``SessionStart`` / ``PostToolUse`` / ``Stop`` -> ``tt-hook-ping.sh``),
* the 9-tool Hub MCP server (``tt mcp``) registration,
* a marker-delimited operating-rules block for harnesses that have no hooks (``--rules-file``),
* the databases the hooks write to: the task ledger with its heartbeat tables (the additive
  ``005_ai_native_harness`` migration, which backs the ledger up first) and the hub database.
  Without those tables a heartbeat hook exits 0 and records nothing.

Every write is a merge: an entry that is already there is left alone, a file that will change is
copied to ``<name>.bak-tt-onboard-<timestamp>`` first, the new content replaces the old atomically,
and a file that does not parse is reported and left untouched. Running it twice changes nothing.

``doctor`` reads the result back and exercises it: links, configs, databases, each harness's hooks
and MCP entry, plus heartbeat / MCP / ``tt sync`` self-tests that run against a throwaway temp
database. It writes nothing outside that temp directory and exits non-zero on any ``FAIL``.

Pure Python 3.9+ standard library.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import re
import shlex
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .. import __version__
from .. import config as cfg_mod

HOOK_MARK = "tt-hook-ping"
HOOK_SCRIPT = "tt-hook-ping.sh"
HOOK_TIMEOUT_SEC = 5
HOOK_EVENTS: tuple[tuple[str, str], ...] = (
    ("SessionStart", "session_start"),
    ("PostToolUse", "tool_use"),
    ("Stop", "stop"),
)
# Only explicit question tools and prompt notifications signal waits. Other tools
# and ordinary notifications must never be interpreted as permission requests.
WAIT_HOOKS = {
    "claude": (
        ("PermissionRequest", "permission_request"), ("PreToolUse", "question"),
        ("Notification", "notification"), ("Elicitation", "elicitation"),
        ("ElicitationResult", "elicitation_result"), ("PostToolUseFailure", "post_tool_use_failure"),
        ("UserPromptSubmit", "user_prompt_submit"), ("StopFailure", "stop_failure"),
        ("Interrupt", "interrupt"), ("SessionEnd", "session_end"),
    ),
    "codex": (
        ("PermissionRequest", "permission_request"), ("PreToolUse", "question"),
        ("UserPromptSubmit", "user_prompt_submit"), ("Interrupt", "interrupt"), ("SessionEnd", "session_end"),
    ),
    "grok": (
        ("Notification", "notification"), ("PreToolUse", "question"),
        ("PostToolUseFailure", "post_tool_use_failure"), ("UserPromptSubmit", "user_prompt_submit"),
        ("StopFailure", "stop_failure"), ("StopCancelled", "stop_cancelled"), ("SessionEnd", "session_end"),
    ),
}
QUESTION_MATCHERS = {
    "claude": "^AskUserQuestion$",
    "codex": "^request_user_input$",
    "grok": "^(ask_user_question|AskUserQuestion)$",
}
HOOK_NAMES = tuple(dict.fromkeys(name for events in (HOOK_EVENTS, *WAIT_HOOKS.values()) for name, _ in events))
NAMED_GROUP = "tt-heartbeat"
# The paired F-Team lifecycle hook forwards each of these events to tt-hook-ping unless it carries the
# off flag. An event it already forwards counts as wired, so one tool call is never recorded twice.
FORWARDER_MARK = "f-hook-lifecycle"
FORWARDER_OFF_FLAG = "--no-heartbeat-forward"
FORWARDER_EVENTS = {"session_start": "session-start", "tool_use": "post-tool", "stop": "stop"}
MCP_SERVER_NAME = "tt-hub"
MCP_TOOL_COUNT = 9
HEARTBEAT_TABLES = ("harness_session", "hook_delivery")
REQUIRED_LINKS = ("tt", "tt-sync", "tt-sense", "tt-mcp", HOOK_SCRIPT)
CONFIG_FILES = ("factory.toml", "local.json", "pipelines.json")
CODEMAP_GIT_TIMEOUT_SEC = 5
CODEMAP_CMD_TIMEOUT_SEC = 10
_CODEMAP_MAX_PATH_LEN = 200
_GIT_PATHSPEC_CHARS = frozenset("*?[]")
_ANSI_CSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
_ESCAPED_CTRL_RE = re.compile(r"\\(?:[rnt]|x[0-9a-fA-F]{2})")
_RM_FORCE_RE = re.compile(r"(?i)\brm\s+-[a-z]*f[a-z]*\b")
_CODEMAP_FAIL_STATES = frozenset(
    {
        "uncovered",
        "broken-markers",
        "empty-head-root",
        "invalid-sidecar",
        "unreadable-sidecar",
        "non-sidecar-target",
        "symlink-target",
        "git-error",
    }
)
RULES_BEGIN = "<!-- tt:rules:begin (managed by `tt onboard install --rules-file`; edit outside this block) -->"
RULES_END = "<!-- tt:rules:end -->"
RULES_BODY = """## tt task ledger (operating rules)

- Before dispatching or starting work, read the backlog: `tt-sync board <project>`.
- Register new work the moment it is assigned: `tt-sync add <project> "<title>" --complexity <C0|C1|C2|C3>`.
- More requirements for a task that has not started yet (`waiting` / `ready` / `todo`) on the same topic:
  edit it in place with `tt-sync update <id> --append-note "<text>"` (and `--title` if needed).
  Do not register a duplicate with `tt-sync add`.
- Move a task with `tt-sync update <id> <spec|dev|test|review|deploy|done|waiting|blocked> --runner <agent>`.
- Serial slices: chain them with `--after <parent_id>`, or `tt-sync split <parent_id> "<title>" ...`.
- Before asking a human, check recorded decisions: `tt-mem match "<question>" --project <project> --json`. When asking (`MUST_ASK` / `NO_MATCH_OR_CONFLICT`), attach a plain-language 5-element decision card with full context, tradeoffs, and recommendation via `tt-sync update <id> decision --reason "<background>" --question "<question>" --option "A::tradeoffs" --option "B::tradeoffs" --recommend "A"` (see `docs/LLM-TT-OPERATIONS.md`).
- Close only after `tt-verify-merge <repo> <sha>` reports `"verified": true`:
  `tt-sync update <id> done --sha <merge_sha>`.
- Never put secrets, tokens or confidential data into `tt-sync`, `tt-mem` or `tt-mail`.
"""

PASS, WARN, FAIL, SKIP = "PASS", "WARN", "FAIL", "SKIP"


@dataclass(frozen=True)
class Harness:
    key: str
    label: str
    detect: str  # directory under $HOME that shows the harness is installed
    runtime: str  # tt-hook-ping --runtime value
    hooks_file: str
    hooks_style: str  # "events" | "named-group"
    matcher: str
    mcp_file: str
    mcp_style: str  # "json" | "toml"
    mcp_type_field: bool = False
    alt_hooks: tuple[str, ...] = ()  # glob patterns of other hook files the harness also loads


HARNESSES: dict[str, Harness] = {
    h.key: h
    for h in (
        Harness("claude", "Claude Code", ".claude", "claude", ".claude/settings.json", "events", "*", ".claude.json", "json", True),
        Harness("codex", "Codex CLI", ".codex", "codex", ".codex/hooks.json", "events", ".*", ".codex/config.toml", "toml"),
        Harness("gemini", "Gemini CLI", ".gemini", "gemini", ".gemini/config/hooks.json", "named-group", "*", ".gemini/settings.json", "json"),
        Harness("antigravity", "Antigravity", ".gemini/antigravity", "gemini", ".gemini/config/hooks.json", "named-group", "*", ".gemini/antigravity/mcp_config.json", "json"),
        Harness("grok", "Grok CLI", ".grok", "grok", ".grok/hooks/tt-heartbeat.json", "events", ".*", ".grok/config.toml", "toml", alt_hooks=(".grok/hooks.json", ".grok/hooks/*.json")),
    )
}


class MergeError(Exception):
    """An existing user file cannot be merged safely; it is left exactly as it was."""


# ---------------------------------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------------------------------


def home_dir() -> Path:
    return Path(os.path.expanduser("~"))


def bin_dir(prefix: str | None = None) -> Path:
    return (Path(prefix).expanduser() if prefix else home_dir() / ".local") / "bin"


def config_dir() -> Path:
    base = os.environ.get("XDG_CONFIG_HOME", "").strip()
    return (Path(base).expanduser() if base else home_dir() / ".config") / "tt"


def _resolve_command(name: str, prefix: str | None) -> str:
    """Absolute path of an installed link when there is one, else the bare name (resolved via PATH)."""
    linked = bin_dir(prefix) / name
    if linked.exists():
        return str(linked)
    return name


def select_harnesses(spec: str | None) -> tuple[list[Harness], list[str]]:
    """Resolve ``--harness``: ``auto`` (installed ones), ``all``, ``none``, or a comma-separated list."""
    raw = (spec or "auto").strip().lower()
    if raw == "none":
        return [], []
    if raw == "all":
        return list(HARNESSES.values()), []
    if raw == "auto":
        home = home_dir()
        return [h for h in HARNESSES.values() if (home / h.detect).is_dir()], []
    chosen: list[Harness] = []
    unknown: list[str] = []
    for part in raw.split(","):
        key = part.strip()
        if not key:
            continue
        if key in HARNESSES:
            if HARNESSES[key] not in chosen:
                chosen.append(HARNESSES[key])
        else:
            unknown.append(key)
    return chosen, unknown


# ---------------------------------------------------------------------------------------------------
# Pure merge functions (no I/O)
# ---------------------------------------------------------------------------------------------------


def hook_events(harness: Harness) -> tuple[tuple[str, str], ...]:
    if harness.hooks_style == "named-group":
        return (("PreInvocation", "session_start"), *HOOK_EVENTS[1:])
    return HOOK_EVENTS + WAIT_HOOKS.get(harness.key, ())


def hook_command(base: str, runtime: str, event: str) -> str:
    """The shell line a harness runs; the program path is quoted only when it needs to be."""
    return f"{shlex.quote(base)} --runtime {runtime} --event {event}"


def _hook_entry(command: str) -> dict[str, Any]:
    return {"type": "command", "command": command, "timeout": HOOK_TIMEOUT_SEC}


def _commands_in(node: Any) -> list[str]:
    found: list[str] = []
    if isinstance(node, dict):
        cmd = node.get("command")
        if isinstance(cmd, str):
            found.append(cmd)
        for value in node.values():
            found.extend(_commands_in(value))
    elif isinstance(node, list):
        for item in node:
            found.extend(_commands_in(item))
    return found


def delivers_heartbeat(command: str, event: str) -> bool:
    """Does this hook command record ``event`` as a heartbeat (directly, or by forwarding it)?"""
    words = command.replace("--event=", "--event ").split()
    named = {after for flag, after in zip(words, words[1:]) if flag == "--event"}
    if HOOK_MARK in command:
        return event in named
    if FORWARDER_MARK in command and FORWARDER_OFF_FLAG not in words:
        return FORWARDER_EVENTS.get(event) in named
    return False


def _has_heartbeat(node: Any, event: str) -> bool:
    return any(delivers_heartbeat(cmd, event) for cmd in _commands_in(node))


def _covers_event(node: Any, event: str, harness: Harness) -> bool:
    """A question callback restricted to an unrelated tool can never detect a wait."""
    if event != "question":
        return _has_heartbeat(node, event)
    expected = QUESTION_MATCHERS[harness.key]
    # Do not execute a user's regex while inspecting hook configuration.
    accepted = (None, "", "*", ".*", expected, expected.strip("^$"))
    return isinstance(node, list) and any(
        isinstance(group, dict) and group.get("matcher") in accepted and _has_heartbeat(group, event)
        for group in node
    )


def _named_handlers(doc: Any, name: str) -> list[Any]:
    """A command under another event (e.g. legacy SessionStart) cannot cover PreInvocation."""
    if not isinstance(doc, dict):
        return []
    return [group[name] for group in doc.values() if isinstance(group, dict) and name in group]


def hook_template(harness: Harness, base_command: str = HOOK_SCRIPT) -> dict[str, Any]:
    """The complete heartbeat document for a harness (what a fresh file gets)."""
    return merge_hooks({}, harness, base_command)[0]


def merge_hooks(data: Any, harness: Harness, base_command: str, skip: Any = ()) -> tuple[dict[str, Any], list[str]]:
    """Add the heartbeat hooks that are missing. Returns ``(document, added_events)``.

    The input is never mutated. An event that already delivers a heartbeat here is left as the user has
    it, and an event named in ``skip`` (delivered from another hook file) is not added.
    """
    if not isinstance(data, dict):
        raise MergeError("top level is not a JSON object")
    doc = json.loads(json.dumps(data))
    added: list[str] = []

    if harness.hooks_style == "events":
        hooks = doc.get("hooks", {})
        if not isinstance(hooks, dict):
            raise MergeError('"hooks" is not an object')
        for name, event in hook_events(harness):
            groups = hooks.get(name, [])
            if not isinstance(groups, list):
                raise MergeError(f'"hooks.{name}" is not a list')
            if name in skip or _covers_event(groups, event, harness):
                continue
            group: dict[str, Any] = {}
            if name == "PostToolUse":
                group["matcher"] = harness.matcher
            elif name == "PreToolUse":
                group["matcher"] = QUESTION_MATCHERS[harness.key]
            group["hooks"] = [_hook_entry(hook_command(base_command, harness.runtime, event))]
            doc.setdefault("hooks", hooks).setdefault(name, groups).append(group)
            added.append(name)
        return doc, added

    # named-group: one top-level key holds the three events (Gemini / Antigravity hooks.json).
    group_doc = doc.get(NAMED_GROUP, {})
    if not isinstance(group_doc, dict):
        raise MergeError(f'"{NAMED_GROUP}" is not an object')
    for name, event in hook_events(harness):
        if name in skip or (name == "PreInvocation" and "SessionStart" in skip) or _has_heartbeat(_named_handlers(doc, name), event):
            continue
        entry = _hook_entry(hook_command(base_command, harness.runtime, event))
        slot = group_doc.get(name, [])
        if not isinstance(slot, list):
            raise MergeError(f'"{NAMED_GROUP}.{name}" is not a list')
        slot.append({"matcher": harness.matcher, "hooks": [entry]} if name == "PostToolUse" else entry)
        doc.setdefault(NAMED_GROUP, group_doc)[name] = slot
        added.append(name)
    return doc, added


def missing_hook_events(data: Any, harness: Harness) -> list[str]:
    scope = data.get("hooks", {}) if (harness.hooks_style == "events" and isinstance(data, dict)) else data
    missing = []
    for name, event in hook_events(harness):
        node = scope.get(name) if (harness.hooks_style == "events" and isinstance(scope, dict)) else _named_handlers(scope, name)
        if not _covers_event(node, event, harness):
            missing.append(name)
    return missing


def merge_mcp_json(data: Any, harness: Harness, command: str) -> tuple[dict[str, Any], bool]:
    if not isinstance(data, dict):
        raise MergeError("top level is not a JSON object")
    doc = json.loads(json.dumps(data))
    servers = doc.setdefault("mcpServers", {})
    if not isinstance(servers, dict):
        raise MergeError('"mcpServers" is not an object')
    if MCP_SERVER_NAME in servers:
        return doc, False
    entry: dict[str, Any] = {"type": "stdio"} if harness.mcp_type_field else {}
    entry.update({"command": command, "args": ["mcp"]})
    servers[MCP_SERVER_NAME] = entry
    return doc, True


_TOML_TABLE_RE = re.compile(r"(?m)^[ \t]*\[\s*mcp_servers\s*\.\s*(?:\"tt-hub\"|'tt-hub'|tt-hub)\s*\][ \t]*(?:#.*)?$")


def toml_has_mcp(text: str) -> bool:
    if _TOML_TABLE_RE.search(text):
        return True
    try:
        servers = cfg_mod.parse_toml(text).get("mcp_servers")
    except Exception:  # noqa: BLE001 - an unparsable file is handled by the caller; here it only means "not found"
        return False
    return isinstance(servers, dict) and MCP_SERVER_NAME in servers


def merge_mcp_toml(text: str, command: str) -> tuple[str, bool]:
    """Append the ``[mcp_servers.tt-hub]`` table when absent; never rewrites existing lines."""
    if toml_has_mcp(text):
        return text, False
    block = f'[mcp_servers.{MCP_SERVER_NAME}]\ncommand = {json.dumps(command)}\nargs = ["mcp"]\n'
    if not text.strip():
        return block, True
    sep = "\n" if text.endswith("\n") else "\n\n"
    return f"{text}{sep}{block}", True


def rules_block() -> str:
    return f"{RULES_BEGIN}\n{RULES_BODY.rstrip()}\n{RULES_END}\n"


def merge_rules(text: str) -> tuple[str, str]:
    """Insert or refresh the managed rules block. Returns ``(text, 'added'|'updated'|'current')``."""
    block = rules_block()
    start = text.find(RULES_BEGIN.split(" (", 1)[0])  # match the marker even if its hint text changes
    if start >= 0:
        end = text.find(RULES_END, start)
        if end < 0:
            raise MergeError("rules block has a begin marker but no end marker")
        end += len(RULES_END)
        if text[end : end + 1] == "\n":
            end += 1
        if text[start:end] == block:
            return text, "current"
        return text[:start] + block + text[end:], "updated"
    if not text.strip():
        return block, "added"
    sep = "\n" if text.endswith("\n") else "\n\n"
    return f"{text}{sep}{block}", "added"


# ---------------------------------------------------------------------------------------------------
# File I/O: read, back up, write atomically
# ---------------------------------------------------------------------------------------------------


def _read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8") if path.is_file() else ""


def _parse_json(text: str) -> Any:
    if not text.strip():
        return {}
    try:
        return json.loads(text)
    except ValueError as exc:
        raise MergeError(f"not valid JSON ({exc})") from exc


def _load_json(path: Path) -> Any:
    return _parse_json(_read_text(path))


def _backup(path: Path, stamp: str) -> Path:
    target = path.with_name(f"{path.name}.bak-tt-onboard-{stamp}")
    counter = 1
    while target.exists():
        target = path.with_name(f"{path.name}.bak-tt-onboard-{stamp}-{counter}")
        counter += 1
    shutil.copy2(path, target)
    return target


def _write_atomic(path: Path, text: str, *, mode: int | None = None) -> None:
    """Replace ``path`` in one rename, keeping its mode (new files are owner-only)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if mode is None:
        mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tt-onboard.tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _dump_json(doc: Any) -> str:
    return json.dumps(doc, ensure_ascii=False, indent=2) + "\n"


def _apply(path: Path, old_text: str, new_text: str, *, dry_run: bool, stamp: str) -> dict[str, Any]:
    """Write ``new_text`` over ``path`` (which held ``old_text`` when it was read).

    A symlinked config (dotfile managers) is written through to its target, so the link survives.
    If the file changed between the read and the write - a running harness rewrites its own
    config - nothing is written and the caller reports it; re-running merges into the new content.
    """
    existed = path.is_file()
    result: dict[str, Any] = {"path": str(path), "action": "merged" if existed else "created"}
    if dry_run:
        result["action"] = "would-merge" if existed else "would-create"
        return result
    target = path.resolve() if path.is_symlink() else path
    if _read_text(path) != old_text:
        raise MergeError("changed on disk while it was being merged; run the command again")
    if existed:
        result["backup"] = str(_backup(target, stamp))
    _write_atomic(target, new_text)
    return result


# ---------------------------------------------------------------------------------------------------
# install
# ---------------------------------------------------------------------------------------------------


def covered_elsewhere(harness: Harness) -> dict[str, Path]:
    """Heartbeat events that another hook file of this harness already delivers: ``{event name: file}``."""
    home = home_dir()
    primary = home / harness.hooks_file
    covered: dict[str, Path] = {}
    for pattern in harness.alt_hooks:
        for path in sorted(home.glob(pattern)):
            if path == primary or not path.is_file():
                continue
            try:
                missing = missing_hook_events(_load_json(path), harness)
            except MergeError:
                continue
            for name, _ in hook_events(harness):
                if name not in missing:
                    covered.setdefault(name, path)
    return covered


def _files_of(covered: dict[str, Path]) -> str:
    return ", ".join(sorted({str(p) for p in covered.values()}))


def install_hooks(harness: Harness, *, base_command: str, dry_run: bool, stamp: str) -> dict[str, Any]:
    path = home_dir() / harness.hooks_file
    step: dict[str, Any] = {"harness": harness.key, "step": "hooks", "path": str(path)}
    covered = covered_elsewhere(harness)
    try:
        old_text = _read_text(path)
        doc, added = merge_hooks(_parse_json(old_text), harness, base_command, skip=covered)
        elsewhere = f"; {', '.join(n for n in HOOK_NAMES if n in covered)} already delivered by {_files_of(covered)} (not duplicated)" if covered else ""
        if not added:
            return {**step, "action": "ok", "detail": "heartbeat already delivered for every event" + elsewhere}
        return {**step, **_apply(path, old_text, _dump_json(doc), dry_run=dry_run, stamp=stamp), "detail": f"added {', '.join(added)}" + elsewhere}
    except MergeError as exc:
        return {**step, "action": "error", "detail": f"left untouched: {exc}"}


def install_mcp(harness: Harness, *, command: str, dry_run: bool, stamp: str) -> dict[str, Any]:
    path = home_dir() / harness.mcp_file
    step: dict[str, Any] = {"harness": harness.key, "step": "mcp", "path": str(path)}
    try:
        old_text = _read_text(path)
        if harness.mcp_style == "json":
            doc, changed = merge_mcp_json(_parse_json(old_text), harness, command)
            new_text = _dump_json(doc)
        else:
            new_text, changed = merge_mcp_toml(old_text, command)
            if changed and old_text.strip():
                # Same rule as JSON: a file that cannot be read is never written to, not even appended to.
                problem = _toml_problem(old_text)
                if problem:
                    raise MergeError(problem)
                if _toml_problem(new_text):
                    raise MergeError("appending the MCP table would make the file unparsable")
        if not changed:
            return {**step, "action": "ok", "detail": f"{MCP_SERVER_NAME} already registered"}
        return {**step, **_apply(path, old_text, new_text, dry_run=dry_run, stamp=stamp), "detail": f"registered {MCP_SERVER_NAME} -> {command} mcp"}
    except MergeError as exc:
        return {**step, "action": "error", "detail": f"left untouched: {exc}"}


_TOML_ERROR_AT_RE = re.compile(r"at line (\d+), column (\d+)")
_TOML_BY_HAND = f"add the [mcp_servers.{MCP_SERVER_NAME}] table by hand"


def _toml_problem(text: str) -> str:
    """Why ``text`` cannot be merged as TOML, or ``""`` when it parses. Never quotes the file's content."""
    try:
        cfg_mod.parse_toml(text)
    except Exception as exc:  # noqa: BLE001 - any parser failure means "does not parse"
        if not _full_toml_reader():
            version = ".".join(str(part) for part in sys.version_info[:2])
            return f"Python {version} reads only a subset of TOML and cannot read this file; re-run with Python 3.11+ or {_TOML_BY_HAND}"
        at = _TOML_ERROR_AT_RE.search(str(exc))
        where = f" (line {at.group(1)}, column {at.group(2)})" if at else ""
        return f"not valid TOML{where}; fix the file or {_TOML_BY_HAND}"
    return ""


def _full_toml_reader() -> bool:
    """True when the standard-library TOML reader is in use (3.11+), so a failure proves the file is invalid."""
    return getattr(cfg_mod, "_tomllib", None) is not None


def install_rules(path: Path, *, dry_run: bool, stamp: str) -> dict[str, Any]:
    step: dict[str, Any] = {"harness": "-", "step": "rules", "path": str(path)}
    try:
        old_text = _read_text(path)
        new_text, state = merge_rules(old_text)
        if state == "current":
            return {**step, "action": "ok", "detail": "rules block already current"}
        return {**step, **_apply(path, old_text, new_text, dry_run=dry_run, stamp=stamp), "detail": f"rules block {state}"}
    except MergeError as exc:
        return {**step, "action": "error", "detail": f"left untouched: {exc}"}


def _table_names(path: Path) -> set[str] | None:
    """Table names of a SQLite file opened read-only; ``None`` when it is absent."""
    if not path.is_file():
        return None
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
    try:
        return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    finally:
        conn.close()


def install_databases(*, dry_run: bool) -> list[dict[str, Any]]:
    """Create the task ledger (with heartbeat tables) and the hub database when they are missing.

    Existing rows are never rewritten: the ledger step only applies the additive
    ``005_ai_native_harness`` migration, which takes its own backup before it changes anything.
    """
    from .. import migrate as migrate_mod
    from ..hub import store as hub_store
    from . import sync_cli

    steps: list[dict[str, Any]] = []
    try:
        cfg = cfg_mod.load_config(None)
    except Exception as exc:  # noqa: BLE001 - a broken config is reported, not raised
        return [{"harness": "-", "step": "db", "path": str(config_dir() / "factory.toml"), "action": "error", "detail": f"factory config does not load: {str(exc)[:120]}"}]

    tasks_db = Path(cfg.tasks_db)
    step: dict[str, Any] = {"harness": "-", "step": "db:tasks", "path": str(tasks_db)}
    try:
        tables = _table_names(tasks_db)
        absent = [t for t in HEARTBEAT_TABLES if t not in (tables or set())]
        if tables is not None and not absent:
            steps.append({**step, "action": "ok", "detail": "ledger and heartbeat tables present"})
        elif dry_run:
            steps.append({**step, "action": "would-create" if tables is None else "would-migrate", "detail": "heartbeat tables (additive migration 005_ai_native_harness)"})
        else:
            sync_cli.ensure_tasks_db(tasks_db)
            migrate_mod.ensure_ai_native(tasks_db)
            detail = "ledger created with heartbeat tables" if tables is None else f"heartbeat tables added (backup in {tasks_db.parent / 'backup'})"
            steps.append({**step, "action": "created" if tables is None else "migrated", "detail": detail})
    except Exception as exc:  # noqa: BLE001 - report and carry on with the remaining steps
        steps.append({**step, "action": "error", "detail": f"{type(exc).__name__}: {str(exc)[:160]}"})

    hub_db = Path(cfg.hub_db)
    step = {"harness": "-", "step": "db:hub", "path": str(hub_db)}
    try:
        if hub_db.is_file():
            steps.append({**step, "action": "ok", "detail": "hub database present"})
        elif dry_run:
            steps.append({**step, "action": "would-create", "detail": "decision memory + mailbox store"})
        else:
            hub_store.connect_hub(hub_db, config=cfg).close()
            steps.append({**step, "action": "created", "detail": "decision memory + mailbox store"})
    except Exception as exc:  # noqa: BLE001 - report and carry on
        steps.append({**step, "action": "error", "detail": f"{type(exc).__name__}: {str(exc)[:160]}"})
    return steps


def record_version() -> None:
    """Write only the installer-owned receipt, without following an existing symlink."""
    marker = config_dir() / "installed-version"
    text = __version__ + "\n"
    if (not marker.is_symlink() and marker.is_file()
            and stat.S_IMODE(marker.stat().st_mode) == 0o600 and marker.read_bytes() == text.encode()):
        return
    _write_atomic(marker, text, mode=0o600)


def run_install(args: argparse.Namespace) -> tuple[list[dict[str, Any]], int]:
    harnesses, unknown = select_harnesses(args.harness)
    if unknown:
        raise SystemExit(f"tt onboard: unknown harness: {', '.join(unknown)} (choose from {', '.join(HARNESSES)}, all, auto)")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    base_command = args.hook_command or _resolve_command(HOOK_SCRIPT, args.prefix)
    mcp_command = args.mcp_command or _resolve_command("tt", args.prefix)
    steps: list[dict[str, Any]] = []
    done_hook_files: set[str] = set()
    for harness in harnesses:
        if args.hooks:
            if harness.hooks_file in done_hook_files:
                steps.append({"harness": harness.key, "step": "hooks", "path": str(home_dir() / harness.hooks_file), "action": "ok", "detail": "shares the hooks file wired above"})
            else:
                done_hook_files.add(harness.hooks_file)
                steps.append(install_hooks(harness, base_command=base_command, dry_run=args.dry_run, stamp=stamp))
        if args.mcp:
            steps.append(install_mcp(harness, command=mcp_command, dry_run=args.dry_run, stamp=stamp))
    for raw in args.rules_file or []:
        steps.append(install_rules(Path(raw).expanduser(), dry_run=args.dry_run, stamp=stamp))
    if args.db:
        steps.extend(install_databases(dry_run=args.dry_run))
    rc = 1 if any(s["action"] == "error" for s in steps) else 0
    if not rc and not args.dry_run:
        try:
            record_version()
        except OSError as exc:
            steps.append({"harness": "tt", "step": "version", "path": str(config_dir() / "installed-version"),
                          "action": "error", "detail": str(exc)})
            rc = 1
    return steps, rc


# ---------------------------------------------------------------------------------------------------
# doctor
# ---------------------------------------------------------------------------------------------------


def _check(name: str, status: str, detail: str, fix: str = "") -> dict[str, str]:
    out = {"check": name, "status": status, "detail": detail}
    if fix and status in (WARN, FAIL):
        out["fix"] = fix
    return out


def _command_resolves(command: str) -> bool:
    try:
        words = shlex.split(command)
    except ValueError:
        words = command.split()
    head = words[0] if words else ""
    if not head:
        return False
    if os.sep in head:
        return os.path.isfile(head) and os.access(head, os.X_OK)
    return shutil.which(head) is not None


def _doctor_links(prefix: str | None) -> list[dict[str, str]]:
    target = bin_dir(prefix)
    checks = []
    for name in REQUIRED_LINKS:
        link = target / name
        if link.exists() and os.access(link, os.X_OK):
            checks.append(_check(f"cli:{name}", PASS, str(link)))
        elif link.is_symlink():
            checks.append(_check(f"cli:{name}", FAIL, f"{link} is a dangling symlink", "./scripts/install-cli --force"))
        else:
            checks.append(_check(f"cli:{name}", FAIL, f"{link} is missing", "./scripts/install-cli"))
    on_path = str(target) in [p.rstrip("/") for p in os.environ.get("PATH", "").split(os.pathsep)]
    checks.append(
        _check("path", PASS if on_path else WARN, f"{target} {'is' if on_path else 'is not'} on PATH", f'export PATH="{target}:$PATH"')
    )
    return checks


def _doctor_version() -> dict[str, str]:
    marker = config_dir() / "installed-version"
    installed = "unknown (pre-versioning)"
    ok = False
    try:
        if not marker.is_symlink() and marker.is_file():
            value = marker.read_bytes()
            installed = "v" + value.decode().strip() if re.fullmatch(rb"\d+\.\d+\.\d+\n?", value) else "invalid"
            ok = installed == f"v{__version__}" and stat.S_IMODE(marker.stat().st_mode) == 0o600
    except OSError:
        installed = "unreadable"
    detail = f"installed {installed} vs repo v{__version__}"
    return _check("version", PASS if ok else WARN, detail,
                  "See UPGRADE.md and check marker mode 0600. Run ./scripts/install-cli --init-config --with-skills && tt onboard install")


def _doctor_configs() -> list[dict[str, str]]:
    checks = []
    for name in CONFIG_FILES:
        path = config_dir() / name
        if not path.is_file():
            checks.append(_check(f"config:{name}", WARN, f"{path} is absent (built-in defaults apply)", "./scripts/install-cli --init-config"))
            continue
        try:
            text = path.read_text(encoding="utf-8")
            cfg_mod.parse_toml(text) if name.endswith(".toml") else json.loads(text)
        except Exception as exc:  # noqa: BLE001 - report whatever the parser raised
            checks.append(_check(f"config:{name}", FAIL, f"{path} does not parse: {str(exc)[:120]}", "fix the file or restore it from examples/"))
            continue
        mode = stat.S_IMODE(path.stat().st_mode)
        if mode & 0o077:
            checks.append(_check(f"config:{name}", WARN, f"{path} mode is {mode:04o} (group/other can read it)", f'chmod 600 "{path}"'))
        else:
            checks.append(_check(f"config:{name}", PASS, f"{path} (mode {mode:04o})"))
    return checks


def _doctor_owner_bots(cfg: Any) -> dict[str, str]:
    """Check factory.toml [defaults] and [projects.*] owner_bot against the mailbox recipient SSOT."""
    if cfg is None or not cfg.config_loaded:
        path = cfg.config_path if cfg is not None else (config_dir() / "factory.toml")
        return _check("config:owner_bot", SKIP, f"{path} is absent")

    from ..hub import store as hub_store

    entries: list[tuple[str, str]] = []
    if cfg.default_owner_bot:
        entries.append(("[defaults] owner_bot", cfg.default_owner_bot))
    for slug in sorted(cfg.projects):
        bot = cfg.projects[slug].owner_bot
        if bot:
            entries.append((f"[projects.{slug}] owner_bot", bot))

    if not entries:
        return _check("config:owner_bot", PASS, f"{cfg.config_path}: no owner_bot overrides configured")

    hits: list[str] = []
    for loc, value in entries:
        try:
            hub_store.validate_mail_recipient(value, config=cfg)
        except ValueError as exc:
            if "reserved placeholder name" in str(exc):
                hits.append(f"{loc}={value!r} (placeholder)")
            else:
                hits.append(f"{loc} (invalid recipient format)")
    if hits:
        return _check(
            "config:owner_bot",
            WARN,
            f"{cfg.config_path}: invalid or placeholder owner_bot at {', '.join(hits)}",
            f"edit {cfg.config_path} and set owner_bot to a real bot name (e.g. bot:MyLead)",
        )
    return _check("config:owner_bot", PASS, f"{cfg.config_path}: {len(entries)} owner_bot setting(s) valid")


def _doctor_db(name: str, path: Path, tables: tuple[str, ...], fix: str) -> dict[str, str]:
    try:
        present = _table_names(path)
    except sqlite3.Error as exc:
        return _check(name, FAIL, f"{path} cannot be opened read-only: {exc}", "check the file and its permissions")
    if present is None:
        return _check(name, WARN, f"{path} does not exist yet", fix)
    absent = [t for t in tables if t not in present]
    if absent:
        return _check(name, FAIL, f"{path} is missing table(s): {', '.join(absent)}", fix)
    return _check(name, PASS, f"{path} ({len(present)} tables)")


def _doctor_harness(harness: Harness, *, requested: bool) -> list[dict[str, str]]:
    home = home_dir()
    if not requested and not (home / harness.detect).is_dir():
        return [_check(f"harness:{harness.key}", SKIP, f"{harness.label} not installed (~/{harness.detect} absent)")]
    fix = f"tt onboard install --harness {harness.key}"
    checks = []

    hooks_path = home / harness.hooks_file
    covered = covered_elsewhere(harness)
    try:
        docs = [_load_json(hooks_path), *(_load_json(p) for p in sorted(set(covered.values())))]
    except MergeError as exc:
        checks.append(_check(f"hooks:{harness.key}", FAIL, f"{hooks_path}: {exc}", "repair the JSON, then re-run " + fix))
    else:
        missing = [name for name in missing_hook_events(docs[0], harness) if name not in covered]
        where = str(hooks_path) if len(missing_hook_events(docs[0], harness)) < len(hook_events(harness)) or not covered else ""
        where = ", ".join(x for x in (where, _files_of(covered)) if x)
        if len(missing) == len(hook_events(harness)):
            checks.append(_check(f"hooks:{harness.key}", WARN, f"{hooks_path}: no heartbeat hooks wired", fix))
        elif missing:
            checks.append(_check(f"hooks:{harness.key}", FAIL, f"{where}: heartbeat missing for {', '.join(missing)}", fix))
        else:
            delivering = {c for d in docs for c in _commands_in(d) if any(delivers_heartbeat(c, event) for _, event in hook_events(harness))}
            dead = sorted(c for c in delivering if not _command_resolves(c))
            if dead:
                checks.append(_check(f"hooks:{harness.key}", FAIL, f"hook command not found: {dead[0].split(' ', 1)[0]}", "./scripts/install-cli (or put tt-hook-ping.sh on the harness PATH)"))
            else:
                events = ", ".join(name for name, _ in hook_events(harness))
                if harness.hooks_style == "named-group":
                    events += " (liveness only, no native permission event)"
                checks.append(_check(f"hooks:{harness.key}", PASS, f"{where}: {events}"))

    mcp_path = home / harness.mcp_file
    try:
        if harness.mcp_style == "json":
            servers = _load_json(mcp_path).get("mcpServers")
            registered = isinstance(servers, dict) and MCP_SERVER_NAME in servers
        else:
            registered = toml_has_mcp(_read_text(mcp_path))
    except (MergeError, AttributeError) as exc:
        checks.append(_check(f"mcp:{harness.key}", FAIL, f"{mcp_path}: {exc}", "repair the file, then re-run " + fix))
    else:
        if registered:
            checks.append(_check(f"mcp:{harness.key}", PASS, f"{mcp_path}: {MCP_SERVER_NAME} registered"))
        else:
            checks.append(_check(f"mcp:{harness.key}", WARN, f"{mcp_path}: {MCP_SERVER_NAME} not registered (optional; the CLI covers everything)", fix))
    return checks


def _doctor_heartbeat_store(cfg: Any, checks: list[dict[str, str]]) -> list[dict[str, str]]:
    """Are heartbeats recorded, and in the ledger `tt sync` reads?

    A hook that finds no ledger, or a ledger without the heartbeat tables, exits 0 and records
    nothing - so wired hooks with no store behind them is a FAIL, not a detail.
    """
    from . import hook_ping

    if cfg is None:
        return []
    wired = any(c["check"].startswith("hooks:") and c["status"] == PASS for c in checks)
    fix = "tt onboard install (or: tt-track migrate --ai-native)"
    ledger = Path(cfg.tasks_db)
    try:
        tables = _table_names(ledger)
    except sqlite3.Error:
        return []  # db:tasks already reports the unreadable file
    out: list[dict[str, str]] = []
    absent = [t for t in HEARTBEAT_TABLES if t not in (tables or set())]
    if tables is None:
        out.append(_check("db:heartbeat", FAIL if wired else WARN, "no task ledger yet: heartbeat hooks exit 0 and record nothing", fix))
    elif absent:
        out.append(_check("db:heartbeat", FAIL if wired else WARN, f"{ledger} has no {', '.join(absent)} table: heartbeat hooks exit 0 and record nothing", fix))
    else:
        out.append(_check("db:heartbeat", PASS, f"{ledger}: heartbeat tables present"))
        target = hook_ping.resolve_db_path()
        if target and os.path.realpath(target) != os.path.realpath(str(ledger)):
            out.append(_check("db:heartbeat-target", WARN, f"hooks write to {target} but tt sync reads {ledger}", "point ~/.config/tt/local.json and factory.toml [paths] tasks_db at the same file"))
    return out


def _sanitize_codemap_text(value: Any, *, limit: int = 180) -> str:
    """Collapse ANSI/control/escaped-newline sequences to spaces, scrub rm -f tokens, and bound length."""
    text = _ANSI_CSI_RE.sub(" ", str(value))
    text = _CTRL_RE.sub(" ", text)
    text = _ESCAPED_CTRL_RE.sub(" ", text)
    text = " ".join(text.split())
    text = _RM_FORCE_RE.sub("[redacted-rm]", text)
    if len(text) > limit:
        return text[: max(0, limit - 3)].rstrip() + "..."
    return text


def _is_safe_path_text(raw: str) -> bool:
    """True when ``raw`` is free of control/escape/rm-f sequences and short enough to emit intact."""
    if not raw or raw != raw.strip() or len(raw) > _CODEMAP_MAX_PATH_LEN:
        return False
    if _ANSI_CSI_RE.search(raw) or _CTRL_RE.search(raw) or _ESCAPED_CTRL_RE.search(raw):
        return False
    return _RM_FORCE_RE.search(raw) is None


def _safe_sidecar_quoted(raw: Any) -> str | None:
    """Return a shell-quoted repo-relative sidecar path when safe and complete, else ``None``."""
    if not isinstance(raw, str) or not _is_safe_path_text(raw):
        return None
    if raw.startswith(("/", ":")) or "\\" in raw or any(ch in _GIT_PATHSPEC_CHARS for ch in raw):
        return None
    parts = raw.split("/")
    if any(p in ("", ".", "..", ".git") for p in parts):
        return None
    return shlex.quote(raw)


def _format_repo_cmd(subcmd: str, repo_root: Path, work_dir: Path, *, inline: bool = True) -> str:
    """Format ``subcmd`` anchored to ``repo_root`` when called from a subdirectory."""
    try:
        at_root = work_dir.resolve() == repo_root.resolve()
    except OSError:
        at_root = work_dir == repo_root
    if at_root:
        return f"`{subcmd}`" if inline else subcmd
    root_text = str(repo_root)
    if _is_safe_path_text(root_text):
        full = f"cd {shlex.quote(root_text)} && {subcmd}"
        return f"`{full}`" if inline else full
    return f"`{subcmd}` (from the project root)" if inline else f"from the project root, run: {subcmd}"


def _detect_codemap_repo(work_dir: Path) -> Path | None:
    """Return the project root when inside a git repo or a directory with docs/CODEMAP.md or .codemap.json."""
    proc: subprocess.CompletedProcess[bytes] | None = None
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=str(work_dir),
            capture_output=True,
            timeout=CODEMAP_GIT_TIMEOUT_SEC,
            check=False,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.TimeoutExpired):
        proc = None
    if proc is not None and proc.returncode == 0 and proc.stdout:
        top = os.fsdecode(proc.stdout.removesuffix(b"\r\n" if os.name == "nt" else b"\n"))
        if top:
            return Path(top)
    if os.path.lexists(work_dir / "docs" / "CODEMAP.md") or os.path.lexists(work_dir / ".codemap.json"):
        return work_dir
    return None


def _doctor_codemap(cwd: Path | None = None) -> dict[str, str]:
    """Lightweight read-only delegation to `f-codemap <repo> --doctor --json` when inside a project repo."""
    work_dir = Path(cwd) if cwd is not None else Path.cwd()
    repo_root = _detect_codemap_repo(work_dir)
    if repo_root is None:
        return _check("codemap", SKIP, "not inside a project repository (no git root, docs/CODEMAP.md, or .codemap.json)")

    def cmd(subcmd: str, *, inline: bool = True) -> str:
        return _format_repo_cmd(subcmd, repo_root, work_dir, inline=inline)

    cmd_doctor = cmd("f-codemap . --doctor")

    f_codemap_bin = shutil.which("f-codemap")
    if not f_codemap_bin:
        return _check(
            "codemap",
            WARN,
            "f-codemap not found on PATH (universal Code Map check unavailable)",
            f"install paired F-Team to enable dynamic Code Map checks ({cmd_doctor})",
        )

    try:
        proc = subprocess.run(
            [f_codemap_bin, str(repo_root), "--doctor", "--json"],
            capture_output=True,
            timeout=CODEMAP_CMD_TIMEOUT_SEC,
            check=False,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        return _check(
            "codemap",
            WARN,
            f"f-codemap --doctor timed out after {CODEMAP_CMD_TIMEOUT_SEC}s",
            f"run {cmd_doctor} directly to inspect the repository",
        )
    except OSError as exc:
        return _check(
            "codemap",
            WARN,
            f"failed to invoke f-codemap: {_sanitize_codemap_text(exc, limit=120)}",
            f"verify `f-codemap` is executable on PATH, then run {cmd_doctor}",
        )

    # Check exit 2 before trusting stdout or echoing untrusted stderr values (config/usage failure).
    if proc.returncode == 2:
        return _check(
            "codemap",
            FAIL,
            "invalid .codemap.json or f-codemap usage error (exit 2)",
            f"inspect .codemap.json and run {cmd_doctor}",
        )

    try:
        raw_stdout = (proc.stdout or b"").decode("utf-8")
    except UnicodeDecodeError:
        return _check(
            "codemap",
            WARN,
            f"f-codemap --doctor returned non-UTF-8 output (exit {proc.returncode})",
            f"run {cmd_doctor} to inspect output",
        )

    try:
        data = json.loads(raw_stdout) if raw_stdout.strip() else None
        if not isinstance(data, dict):
            raise TypeError("expected JSON object")
    except (ValueError, TypeError, RecursionError):
        stderr_text = (proc.stderr or b"").decode("utf-8", errors="replace")
        snippet = _sanitize_codemap_text(stderr_text or raw_stdout or f"exit {proc.returncode}", limit=120)
        return _check(
            "codemap",
            WARN,
            f"f-codemap --doctor returned invalid JSON ({snippet})",
            f"run {cmd_doctor} to inspect output",
        )

    ok = data.get("ok") is True
    raw_state = data.get("state")
    exact_fresh = isinstance(raw_state, str) and raw_state in ("v2-fresh", "v2-sidecar-fresh")
    state = _sanitize_codemap_text(raw_state or "unknown", limit=60) or "unknown"
    reason = _sanitize_codemap_text(data.get("reason") or "", limit=160)
    mode = _sanitize_codemap_text(data.get("mode") or "managed", limit=24)

    if proc.returncode == 0 and ok and exact_fresh:
        src = data.get("source_count")
        src_str = str(src) if isinstance(src, int) and not isinstance(src, bool) else "?"
        langs_raw = data.get("langs")
        langs_list = [_sanitize_codemap_text(item, limit=24) for item in langs_raw[:8] if item is not None] if isinstance(langs_raw, list) else []
        langs_str = ",".join(item for item in langs_list if item) or "none"
        wiring = data.get("wiring") if isinstance(data.get("wiring"), dict) else {}
        agents_wiring = _sanitize_codemap_text(wiring.get("agents_md") or "unknown", limit=40) or "unknown"
        detail = f"{raw_state} (source_count={src_str}, langs={langs_str}, agents_wiring={agents_wiring})"
        if agents_wiring in ("missing", "missing-codemap-rule"):
            detail += f"; tip: add docs/CODEMAP.md rule to AGENTS.md ({cmd('f-codemap . --upgrade --with-agents')})"
        return _check("codemap", PASS, detail)

    if proc.returncode != 0 and ok:
        return _check(
            "codemap",
            WARN,
            f"f-codemap --doctor exited {proc.returncode} despite reporting {state}",
            f"run {cmd_doctor} to inspect output",
        )

    if ok and not exact_fresh:
        return _check(
            "codemap",
            WARN,
            f"f-codemap --doctor reported non-exact state {state!r}",
            f"run {cmd_doctor} to inspect output",
        )

    if state == "legacy-v1":
        detail = f"legacy-v1: {reason}" if reason else "legacy-v1: docs/CODEMAP.md uses legacy v1 format"
        return _check(
            "codemap",
            WARN,
            detail,
            f"preview {cmd('f-codemap . --upgrade --dry-run')}, then run {cmd('f-codemap . --upgrade')} (creates out-of-tree backup)",
        )

    if state == "project-managed":
        detail = f"project-managed: {reason}" if reason else "project-managed: docs/CODEMAP.md is maintained outside f-codemap"
        return _check(
            "codemap",
            WARN,
            detail,
            f'coexist non-destructively with {{"mode": "sidecar"}} in .codemap.json + {cmd("f-codemap . --write")}, '
            f"or for pure MANUAL_NOTES maps preview {cmd('f-codemap . --upgrade --adopt-manual --dry-run')}",
        )

    sidecar_quoted = _safe_sidecar_quoted(data.get("sidecar_path"))
    if sidecar_quoted is not None:
        sidecar_stage_fix = cmd(f"f-codemap . --write && git add -- {sidecar_quoted}", inline=False)
    else:
        sidecar_stage_fix = (
            f"verify `sidecar_path` in .codemap.json, run {cmd('f-codemap . --write')}, "
            "and stage that configured sidecar file"
        )

    missing_codemap_in_sidecar = (
        state == "missing"
        and mode == "sidecar"
        and not os.path.lexists(repo_root / "docs" / "CODEMAP.md")
    )
    if missing_codemap_in_sidecar:
        missing_fix = f"create or populate a non-empty docs/CODEMAP.md first, then run {cmd('f-codemap . --write')} if needed"
    elif state == "missing" and mode == "sidecar":
        missing_fix = sidecar_stage_fix
    else:
        missing_fix = cmd("f-codemap . --write", inline=False)

    fixes = {
        "stale": sidecar_stage_fix if mode == "sidecar" else cmd("f-codemap . --write", inline=False),
        "missing": missing_fix,
        "missing-from-index": cmd("f-codemap . --write && git add -- docs/CODEMAP.md", inline=False),
        "empty-codemap": f"create or populate a non-empty docs/CODEMAP.md first, then run {cmd('f-codemap . --write')} if needed",
        "empty-source-tree": f"{cmd('f-codemap . --write --allow-empty', inline=False)} (for an intentionally 0-source scaffold)",
        "over-budget": f"{cmd('f-codemap . --write', inline=False)} (or move deep notes to docs/codemap/ or raise max_lines in .codemap.json)",
        "untracked-sidecar": sidecar_stage_fix,
        "unstaged-sidecar": sidecar_stage_fix,
        "uncovered": f"run {cmd_doctor} to inspect uncovered files or exclude non-source files in .codemap.json",
        "broken-markers": f"repair MANUAL_NOTES_START / MANUAL_NOTES_END markers in docs/CODEMAP.md, then run {cmd('f-codemap . --check')}",
        "empty-head-root": "run `f-codemap` inside an active worktree, or pass `--allow-empty` for an intentionally empty repo",
        "invalid-sidecar": f"run {cmd_doctor} to inspect `.codemap.json` (`sidecar_path`) and the existing file, or point `sidecar_path` to a dedicated state JSON path",
        "unreadable-sidecar": f"run {cmd_doctor} to inspect permissions on the configured `sidecar_path` in `.codemap.json`",
        "non-sidecar-target": f"run {cmd_doctor} and point `sidecar_path` in `.codemap.json` to a dedicated state JSON path",
        "symlink-target": f"replace the symlinked CODEMAP/sidecar target with a regular file inside the repo, then run {cmd('f-codemap . --check')}",
        "git-error": f"inspect git repository status and re-run {cmd_doctor}",
    }
    status = FAIL if state in _CODEMAP_FAIL_STATES else WARN
    if mode == "sidecar" and sidecar_quoted is None and data.get("sidecar_path") is not None and not missing_codemap_in_sidecar:
        detail = f"{state}: check sidecar_path in .codemap.json"
    else:
        detail = f"{state}: {reason}" if reason else f"codemap state: {state}"
    fix = fixes.get(state, f"run {cmd_doctor} and apply its non-destructive remediation")
    return _check("codemap", status, detail, fix)


def _selftest_heartbeat(prefix: str | None, sandbox: Path) -> dict[str, str]:
    """Fire one heartbeat the way a harness would and confirm a row lands in a throwaway database."""
    from .. import migrate as migrate_mod
    from . import hook_ping, sync_cli

    db = sandbox / "heartbeat.sqlite3"
    sync_cli.ensure_tasks_db(db)
    migrate_mod.ensure_ai_native(db)
    worktree = sandbox / "workspaces" / "tt-doctor" / "selftest"
    worktree.mkdir(parents=True, exist_ok=True)
    wrapper = bin_dir(prefix) / HOOK_SCRIPT
    via = "in-process"
    if wrapper.exists() and os.access(wrapper, os.X_OK):
        via = str(wrapper)
        env = dict(os.environ, TT_DB_PATH=str(db), TT_PYTHON=sys.executable)
        proc = subprocess.run(
            [str(wrapper), "--runtime", "claude", "--event", "session_start", "--cwd", str(worktree), "--session-id", "tt-doctor", "--project", "tt-doctor", "--quiet"],
            env=env, capture_output=True, text=True, timeout=20, check=False, stdin=subprocess.DEVNULL,
        )  # fmt: skip
        if proc.returncode != 0:
            return _check("selftest:heartbeat", FAIL, f"{wrapper} exited {proc.returncode} (a hook must always exit 0)")
    else:
        hook_ping.record_heartbeat(runtime="claude", event="session_start", cwd=str(worktree), session_id="tt-doctor", project="tt-doctor", db_path=str(db))
    conn = sqlite3.connect(str(db))
    try:
        rows = 0
        for table in HEARTBEAT_TABLES:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                rows += int(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])
    finally:
        conn.close()
    if rows < 1:
        return _check("selftest:heartbeat", FAIL, f"heartbeat via {via} wrote nothing to a fresh database", "./scripts/install-cli, then re-run tt doctor")
    return _check("selftest:heartbeat", PASS, f"heartbeat via {via} recorded in a temp database")


def _selftest_mcp(sandbox: Path) -> dict[str, str]:
    from ..hub import mcp_server

    hub_db = str(sandbox / "mcp-hub.sqlite3")
    tasks_db = str(sandbox / "mcp-tasks.sqlite3")
    init = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}, hub_db, tasks_db)
    listed = mcp_server.handle_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, hub_db, tasks_db)
    tools = ((listed or {}).get("result") or {}).get("tools") or []
    if not (init or {}).get("result") or len(tools) != MCP_TOOL_COUNT:
        return _check("selftest:mcp", FAIL, f"tt mcp answered with {len(tools)} tools (expected {MCP_TOOL_COUNT})")
    return _check("selftest:mcp", PASS, f"tt mcp initialize + tools/list -> {len(tools)} tools")


def _selftest_sync(sandbox: Path) -> dict[str, str]:
    """add -> in-place update -> board, against a throwaway database."""
    from . import sync_cli

    base = ["--db", str(sandbox / "sync.sqlite3"), "--hub-db", str(sandbox / "sync-hub.sqlite3")]
    outputs: list[str] = []
    for argv in (
        ["add", "tt-doctor", "Doctor self-test", "--id", "doctor-1", "--no-wake"],
        ["update", "doctor-1", "--title", "Doctor self-test (edited)", "--append-note", "edited in place"],
        ["board", "tt-doctor", "--json"],
    ):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
            try:
                rc = sync_cli.main([*base, *argv])
            except SystemExit as exc:
                rc = int(exc.code or 0)
        if rc != 0:
            return _check("selftest:sync", FAIL, f"tt sync {argv[0]} exited {rc}")
        outputs.append(buf.getvalue())
    edited = json.loads(outputs[1])
    board = json.loads(outputs[2])
    ok = edited.get("in_place") and edited.get("state") == "ready" and board.get("count") == 1 and board["tasks"][0]["title"] == "Doctor self-test (edited)"
    if not ok:
        return _check("selftest:sync", FAIL, "add / in-place update / board did not round-trip")
    return _check("selftest:sync", PASS, "tt sync add -> update (in place) -> board round-trip in a temp database")


def run_doctor(args: argparse.Namespace) -> list[dict[str, str]]:
    checks: list[dict[str, str]] = []
    version = ".".join(str(p) for p in sys.version_info[:3])
    checks.append(_check("python", PASS if sys.version_info >= (3, 9) else FAIL, version, "install Python 3.9 or newer"))
    checks.extend(_doctor_links(args.prefix))
    checks.append(_doctor_version())
    checks.extend(_doctor_configs())

    cfg: Any = None
    try:
        cfg = cfg_mod.load_config(None)
    except Exception as exc:  # noqa: BLE001 - a broken config is a finding, not a crash
        checks.append(_check("db:tasks", FAIL, f"factory config does not load: {str(exc)[:120]}", "fix ~/.config/tt/factory.toml"))
    else:
        checks.append(_doctor_owner_bots(cfg))
        checks.append(_doctor_db("db:tasks", cfg.tasks_db, ("task", "event", "dep"), "tt onboard install (or the first `tt-sync board`)"))
        checks.append(_doctor_db("db:hub", cfg.hub_db, ("decisions", "mailbox"), "tt onboard install (or the first `tt-mem` / `tt-mail` call)"))

    selected, unknown = select_harnesses(args.harness)
    for key in unknown:
        checks.append(_check(f"harness:{key}", FAIL, "unknown harness", f"choose from {', '.join(HARNESSES)}"))
    requested = (args.harness or "auto").strip().lower() not in ("auto",)
    seen = {h.key for h in selected}
    for harness in HARNESSES.values():
        if harness.key in seen:
            checks.extend(_doctor_harness(harness, requested=True))
        elif not requested:
            checks.extend(_doctor_harness(harness, requested=False))

    checks.extend(_doctor_heartbeat_store(cfg, checks))

    for raw in args.rules_file or []:
        path = Path(raw).expanduser()
        try:
            _, state = merge_rules(_read_text(path))
        except MergeError as exc:
            checks.append(_check(f"rules:{path.name}", FAIL, f"{path}: {exc}", "repair the markers"))
            continue
        fix = f"tt onboard install --harness none --rules-file {path}"
        if state == "current":
            checks.append(_check(f"rules:{path.name}", PASS, f"{path}: rules block current"))
        else:
            checks.append(_check(f"rules:{path.name}", WARN, f"{path}: rules block {'missing' if state == 'added' else 'out of date'}", fix))

    checks.append(_doctor_codemap())

    if not args.no_selftest:
        with tempfile.TemporaryDirectory(prefix="tt-doctor-") as tmp:
            sandbox = Path(tmp)
            for name, fn in (
                ("selftest:heartbeat", lambda: _selftest_heartbeat(args.prefix, sandbox)),
                ("selftest:mcp", lambda: _selftest_mcp(sandbox)),
                ("selftest:sync", lambda: _selftest_sync(sandbox)),
            ):
                try:
                    checks.append(fn())
                except Exception as exc:  # noqa: BLE001 - a crashing self-test is itself the finding
                    checks.append(_check(name, FAIL, f"{type(exc).__name__}: {str(exc)[:160]}"))
    return checks


# ---------------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------------


def _print_install(steps: list[dict[str, Any]], *, dry_run: bool) -> None:
    print(f"tt onboard install ({'dry-run' if dry_run else 'apply'}) - {len(steps)} step(s)")
    if not steps:
        print("  nothing to do: no harness detected under $HOME. Name one, e.g. --harness claude (or --harness all).")
    for step in steps:
        print(f"  [{step['action']}] {step['harness']}:{step['step']} {step['path']} - {step['detail']}")
        if step.get("backup"):
            print(f"      backup: {step['backup']}")
    print("Verify with: tt doctor")


def _print_doctor(checks: list[dict[str, str]], verdict: str) -> None:
    print(f"tt doctor - {len(checks)} checks")
    for chk in checks:
        print(f"  {chk['status']:<4}  {chk['check']:<22} {chk['detail']}")
        if chk.get("fix"):
            print(f"        fix: {chk['fix']}")
    counts = {s: sum(1 for c in checks if c["status"] == s) for s in (PASS, WARN, FAIL, SKIP)}
    print(f"result: {verdict} ({counts[PASS]} pass, {counts[WARN]} warn, {counts[FAIL]} fail, {counts[SKIP]} skip)")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="tt onboard",
        description="Wire coding harnesses to tt (heartbeat hooks, Hub MCP, rules block) without overwriting user config, and verify the result.",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)
    harness_help = f"auto (installed harnesses, default), all, none (touch / check no harness), or a comma list of: {', '.join(HARNESSES)}"

    p_ins = sub.add_parser("install", help="Idempotently merge heartbeat hooks, the Hub MCP entry and the rules block")
    p_ins.add_argument("--harness", default="auto", help=harness_help)
    p_ins.add_argument("--no-hooks", dest="hooks", action="store_false", help="Skip heartbeat hooks")
    p_ins.add_argument("--no-mcp", dest="mcp", action="store_false", help="Skip Hub MCP registration")
    p_ins.add_argument("--no-db", dest="db", action="store_false", help="Skip creating the task ledger (with heartbeat tables) and the hub database")
    p_ins.add_argument("--rules-file", action="append", help="Rules file (AGENTS.md, CLAUDE.md, ...) to receive the managed tt rules block; repeatable. Use this for harnesses without hooks.")
    p_ins.add_argument("--prefix", default=None, help="Install prefix whose bin/ holds the tt links (default: $HOME/.local)")
    p_ins.add_argument("--hook-command", default=None, help="Heartbeat command to wire (default: <prefix>/bin/tt-hook-ping.sh when installed, else tt-hook-ping.sh)")
    p_ins.add_argument("--mcp-command", default=None, help="MCP server command to register (default: <prefix>/bin/tt when installed, else tt)")
    p_ins.add_argument("--dry-run", action="store_true", help="Show what would change; write nothing")
    p_ins.add_argument("--json", action="store_true")

    p_doc = sub.add_parser("doctor", help="Verify links, configs, databases, harness wiring and run sandboxed self-tests")
    p_doc.add_argument("--harness", default="auto", help=harness_help)
    p_doc.add_argument("--rules-file", action="append", help="Rules file expected to carry the managed tt rules block; repeatable")
    p_doc.add_argument("--prefix", default=None, help="Install prefix whose bin/ holds the tt links (default: $HOME/.local)")
    p_doc.add_argument("--strict", action="store_true", help="Treat WARN as failure (exit 1)")
    p_doc.add_argument("--no-selftest", action="store_true", help="Skip the sandboxed heartbeat / MCP / sync self-tests")
    p_doc.add_argument("--json", action="store_true")

    sub.add_parser("rules", help="Print the managed tt rules block (for harnesses without hooks)")
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd == "rules":
        sys.stdout.write(rules_block())
        return 0
    if args.cmd == "install":
        steps, rc = run_install(args)
        if args.json:
            print(json.dumps({"ok": rc == 0, "dry_run": args.dry_run, "steps": steps}, ensure_ascii=False, indent=2))
        else:
            _print_install(steps, dry_run=args.dry_run)
        return rc
    checks = run_doctor(args)
    failed = any(c["status"] == FAIL for c in checks)
    warned = any(c["status"] == WARN for c in checks)
    verdict = FAIL if (failed or (args.strict and warned)) else (WARN if warned else PASS)
    if args.json:
        print(json.dumps({"ok": verdict != FAIL, "result": verdict, "checks": checks}, ensure_ascii=False, indent=2))
    else:
        _print_doctor(checks, verdict)
    return 1 if verdict == FAIL else 0


def main_doctor(argv: list[str] | None = None) -> int:
    """`tt doctor ...` == `tt onboard doctor ...`."""
    return main(["doctor", *(sys.argv[1:] if argv is None else argv)])


if __name__ == "__main__":
    raise SystemExit(main())
