"""0-Token, <30ms non-blocking direct heartbeat hook engine (`tt hook-ping`).

Pure Python standard library with minimal imports for sub-30ms cold start.
Never blocks host coding tools: swallows all runtime/SQLite errors, enforces a
50ms SQLite busy timeout, never creates a missing database file, and always
exits 0 (emitting `{}` or `{"decision":""}` for Gemini/AGY hooks unless
`--quiet` is passed).

Owner waits: a session parked on a prompt only a person can answer (a permission
request, a question, an input dialog) is recorded as one `hook_delivery` row whose
`canonical_event` is `owner_wait.<kind>`. The newest row of a session decides: any
later heartbeat of the same session (the tool ran, a new prompt, a stop) ends the
wait, so nothing has to be deleted. Only the wait kind, the tool name and the agent
process id are stored (`run_id`, see `encode_wait_meta`), never a command or a prompt.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import time

THROTTLE_SEC = 15
PRUNE_AGE_SEC = 86400
MAX_STDIN_BYTES = 65536
MAX_CONFIG_BYTES = 262144
SQLITE_TIMEOUT_SEC = 0.05

WAIT_EVENT_PREFIX = "owner_wait."
WAIT_KINDS = ("permission", "question", "input")
HEARTBEAT_EVENTS = ("heartbeat_active", "heartbeat_idle")
# Notification payloads that mean "a person has to answer"; idle_prompt is the end of a turn, the rest say nothing.
_WAIT_NOTIFICATION_KINDS = {"permission_prompt": "permission", "elicitation_dialog": "input"}
_IDLE_NOTIFICATION_TYPES = frozenset({"idle_prompt"})
_SHELL_NAMES = frozenset({"sh", "bash", "zsh", "dash", "ksh", "fish", "env"})
_QUESTION_TOOLS = frozenset({"askuserquestion", "requestuserinput"})
_WAIT_TOOL_MAX = 48
_PANE_REF_RE = re.compile(r"[0-9a-f]{12}")

_EVENT_ALIASES: dict[str, str] = {
    "session_start": "session_start",
    "sessionstart": "session_start",
    "start": "session_start",
    "userpromptsubmit": "session_start",
    "preinvocation": "session_start",
    "promptsubmit": "session_start",
    "tool_use": "tool_use",
    "tooluse": "tool_use",
    "posttooluse": "tool_use",
    "post_tool_use": "tool_use",
    "pretooluse": "tool_use",
    "pre_tool_use": "tool_use",
    "postinvocation": "tool_use",
    "posttoolusefailure": "tool_use",
    "elicitationresult": "tool_use",
    "tool": "tool_use",
    "heartbeat": "tool_use",
    "stop": "stop",
    "session_end": "stop",
    "sessionend": "stop",
    "subagentstop": "stop",
    "subagent_stop": "stop",
    "afteragent": "stop",
    "after_agent": "stop",
    "idle": "stop",
    "stopfailure": "stop",
    "stopcancelled": "stop",
    "interrupt": "stop",
    # A session parked on a person (see WAIT_KINDS). Keys are compared with "-" and "_" removed.
    "permissionrequest": "wait_permission",
    "waitpermission": "wait_permission",
    "question": "wait_question",
    "askuser": "wait_question",
    "waitquestion": "wait_question",
    "elicitation": "wait_input",
    "waitinput": "wait_input",
    # Resolved against the payload's notification_type in main(); on its own it records nothing.
    "notification": "notification",
    "post_commit": "post_commit",
    "post-commit": "post_commit",
    "postcommit": "post_commit",
    "commit": "post_commit",
}

_RUNTIME_ALIASES: dict[str, str] = {
    "claude": "claude",
    "claude-code": "claude",
    "cc": "claude",
    "gemini": "gemini",
    "gemini-cli": "gemini",
    "agy": "gemini",
    "antigravity": "gemini",
    "codex": "codex",
    "grok": "grok",
    "grok-cli": "grok",
    "git": "git",
    "custom": "custom",
}

_EXPLICIT_ROLE_RE = re.compile(
    r"^[a-z0-9]+(?:_[a-z0-9]+)*?[-_](rev|review|test|qa|e2e|spec|plan|grill|dev|sre|deploy)(?:[-_]|$)",
    re.IGNORECASE,
)
_EXPLICIT_ROLE_STAGE: dict[str, str] = {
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
}
_REVIEW_TOKENS = frozenset({"rev", "review", "reviewer", "verifier"})
_TEST_TOKENS = frozenset({"test", "qa", "e2e", "smoke"})
_SPEC_TOKENS = frozenset({"spec", "plan", "grill"})
_DEPLOY_TOKENS = frozenset({"sre", "deploy", "deployer", "rollout"})
_DEV_TOKENS = frozenset({"dev", "develop"})
_REVIEW_SUBS = ("-rev-", "_rev_", "-review", "_review", "reviewer", "verifier")
_TEST_SUBS = ("-test-", "_test_", "-qa-", "_qa_", "-e2e-", "_e2e_", "-smoke-", "_smoke_")
_SPEC_SUBS = ("-spec-", "_spec_", "-plan-", "_plan_", "-grill-", "_grill_")
_DEPLOY_SUBS = ("-sre-", "_sre_", "-deploy-", "_deploy_")
_DEV_SUBS = ("-dev-", "_dev_")
_IGNORED_CWD_PAIRS: tuple[tuple[str, str], ...] = (
    (".orca", "bots"),
    (".orca", "agent-hooks"),
)

_USAGE = (
    "usage: python3 -m tt.ops.hook_ping "
    "--runtime <claude|gemini|codex|grok|git|custom> "
    "--event <session_start|tool_use|stop|post_commit|permission_request|question|notification> "
    "[--cwd DIR] [--session-id ID] [--task-id ID] "
    "[--project PROJ] [--stage STAGE] [--db PATH] [--quiet]\n"
)


def _slugify(raw: str, max_len: int = 64, fallback: str = "default") -> str:
    out: list[str] = []
    prev_dash = False
    for ch in str(raw or "").strip().lower():
        if ("a" <= ch <= "z") or ("0" <= ch <= "9") or ch in ("-", "_"):
            out.append(ch)
            prev_dash = False
        else:
            if out and not prev_dash:
                out.append("-")
                prev_dash = True
    slug = "".join(out).strip("-_")[:max_len].strip("-_")
    return slug or fallback


def _sanitize_id(raw: str, max_len: int = 96) -> str:
    out: list[str] = []
    for ch in str(raw or "").strip():
        if ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch in (".", "_", "-", ":"):
            out.append(ch)
        else:
            out.append("_")
    cleaned = "".join(out).strip("_")[:max_len]
    return cleaned


def _normalize_runtime(raw: str | None) -> str:
    key = str(raw or "").strip().lower()
    if not key:
        return "custom"
    if key in _RUNTIME_ALIASES:
        return _RUNTIME_ALIASES[key]
    return _slugify(key, max_len=64, fallback="custom")


def _normalize_event(raw: str | None) -> str:
    key = str(raw or "").strip().lower().replace(" ", "")
    if not key:
        return "tool_use"
    if key in _EVENT_ALIASES:
        return _EVENT_ALIASES[key]
    compact = key.replace("-", "").replace("_", "")
    return _EVENT_ALIASES.get(compact, "tool_use")


def _normalize_stage_explicit(raw: str | None) -> str:
    st = str(raw or "").strip().lower()
    if not st or st in ("none", "null"):
        return ""
    if len(st) > 25:
        return ""
    first = st[0]
    if not (("a" <= first <= "z") or ("0" <= first <= "9")):
        return ""
    for ch in st:
        if not (("a" <= ch <= "z") or ("0" <= ch <= "9") or ch in ("-", "_")):
            return ""
    return st


def _split_tokens(text: str) -> set[str]:
    tokens: set[str] = set()
    buf: list[str] = []
    for ch in text.lower():
        if ("a" <= ch <= "z") or ("0" <= ch <= "9"):
            buf.append(ch)
        elif buf:
            tokens.add("".join(buf))
            buf = []
    if buf:
        tokens.add("".join(buf))
    return tokens


def derive_stage(
    worktree_name: str,
    branch_name: str = "",
    explicit_stage: str | None = None,
    *,
    has_task: bool = True,
) -> str:
    """Derive pipeline stage from explicit override or worktree/branch naming.

    Tracked sessions (``has_task=True``) default to ``'dev'`` when no explicit
    stage or stage keyword is present; unlinked sessions (``has_task=False``)
    return ``''`` so the UI displays generic active (``進行中``) instead of
    claiming ``開發中``.
    """
    default_stage = "dev" if has_task else ""
    explicit = _normalize_stage_explicit(explicit_stage)
    if explicit:
        return explicit
    wt = str(worktree_name or "").strip()
    if wt:
        m = _EXPLICIT_ROLE_RE.match(wt)
        if m:
            return _EXPLICIT_ROLE_STAGE[m.group(1).lower()]
    combined = f"{wt} {branch_name or ''}".strip().lower()
    if not combined:
        return default_stage
    tokens = _split_tokens(combined)
    if (tokens & _REVIEW_TOKENS) or any(sub in combined for sub in _REVIEW_SUBS):
        return "review"
    if (tokens & _TEST_TOKENS) or any(sub in combined for sub in _TEST_SUBS):
        return "test"
    if (tokens & _SPEC_TOKENS) or any(sub in combined for sub in _SPEC_SUBS):
        return "spec"
    if (tokens & _DEPLOY_TOKENS) or any(sub in combined for sub in _DEPLOY_SUBS):
        return "deploy"
    if (tokens & _DEV_TOKENS) or any(sub in combined for sub in _DEV_SUBS):
        return "dev"
    return default_stage


def _read_stdin_json(stdin: object = None) -> dict[str, object]:
    stream = sys.stdin if stdin is None else stdin
    if stream is None:
        return {}
    try:
        if hasattr(stream, "isatty") and stream.isatty():
            return {}
    except Exception:
        return {}
    try:
        raw = stream.read(MAX_STDIN_BYTES + 1)
    except Exception:
        return {}
    if not raw:
        return {}
    if isinstance(raw, bytes):
        if len(raw) > MAX_STDIN_BYTES:
            return {}
        try:
            text = raw.decode("utf-8", errors="replace").strip()
        except Exception:
            return {}
    else:
        if len(raw) > MAX_STDIN_BYTES:
            return {}
        text = raw.strip()
    if not text or not text.startswith("{"):
        return {}
    try:
        parsed = json.loads(text)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _extract_stdin_fields(payload: dict[str, object]) -> dict[str, str]:
    out: dict[str, str] = {}
    if not payload:
        return out

    cwd = (
        payload.get("cwd")
        or payload.get("working_directory")
        or payload.get("workingDirectory")
        or payload.get("workspace_path")
        or payload.get("workspacePath")
    )
    if not cwd:
        ws_paths = payload.get("workspacePaths") or payload.get("workspace_paths")
        if isinstance(ws_paths, list):
            for entry in ws_paths:
                if isinstance(entry, str) and entry.strip():
                    cwd = entry.strip()
                    break
    if isinstance(cwd, str) and cwd.strip():
        out["cwd"] = cwd.strip()

    sess = (
        payload.get("session_id")
        or payload.get("sessionId")
        or payload.get("conversation_id")
        or payload.get("conversationId")
        or payload.get("thread_id")
        or payload.get("threadId")
    )
    if isinstance(sess, str) and sess.strip():
        out["session_id"] = sess.strip()

    ev = (
        payload.get("hook_event_name")
        or payload.get("hookEventName")
        or payload.get("event_name")
        or payload.get("eventName")
        or payload.get("event")
    )
    if isinstance(ev, str) and ev.strip():
        out["event"] = ev.strip()

    tool = payload.get("tool_name") or payload.get("toolName")
    if not tool:
        tc = payload.get("toolCall") or payload.get("tool_call")
        if isinstance(tc, dict):
            tool = tc.get("name")
    if isinstance(tool, str) and tool.strip():
        out["tool_name"] = tool.strip()

    ntype = payload.get("notification_type") or payload.get("notificationType")
    if isinstance(ntype, str) and ntype.strip():
        out["notification_type"] = ntype.strip().lower()

    return out


def resolve_notification_event(notification_type: str | None) -> str | None:
    """What a Notification hook means for liveness: a wait, the end of a turn, or nothing (None)."""
    ntype = str(notification_type or "").strip().lower()
    kind = _WAIT_NOTIFICATION_KINDS.get(ntype)
    if kind:
        return "wait_" + kind
    if ntype in _IDLE_NOTIFICATION_TYPES:
        return "stop"
    return None


def is_question_tool(name: str | None) -> bool:
    """A tool whose whole purpose is to ask the person something (AskUserQuestion, request_user_input)."""
    compact = "".join(ch for ch in str(name or "").lower() if ("a" <= ch <= "z") or ("0" <= ch <= "9"))
    return compact in _QUESTION_TOOLS


def _clean_tool_name(raw: str | None) -> str:
    """A tool name as a short identifier: letters, digits, ``_ . -`` only (MCP names keep their shape)."""
    out = []
    for ch in str(raw or "").strip():
        if ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch in ("_", ".", "-"):
            out.append(ch)
        elif out and out[-1] != "_":
            out.append("_")
    return "".join(out).strip("_")[:_WAIT_TOOL_MAX]


def pane_ref(pane_key: str | None) -> str:
    """A short fingerprint of a runner pane key: enough to pair a wait with the runner's own row for that pane."""
    key = str(pane_key or "").strip()
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:12] if key else ""


def encode_wait_meta(agent_pid: int | None = None, tool: str | None = None, pane: str | None = None) -> str | None:
    """``pid=<n>;tool=<name>;pane=<ref>`` for a wait row's ``run_id``: which process is parked, on which tool,
    and in which runner pane (``pane`` is a ``pane_ref`` fingerprint, never the key itself)."""
    parts = []
    if isinstance(agent_pid, int) and not isinstance(agent_pid, bool) and agent_pid > 1:
        parts.append(f"pid={agent_pid}")
    name = _clean_tool_name(tool)
    if name:
        parts.append(f"tool={name}")
    if pane and _PANE_REF_RE.fullmatch(str(pane)):
        parts.append(f"pane={pane}")
    return ";".join(parts)[:128] or None


def decode_wait_meta(raw: object) -> dict[str, object]:
    """Inverse of ``encode_wait_meta``; anything unreadable is simply left out."""
    out: dict[str, object] = {}
    for part in str(raw or "").split(";"):
        key, sep, value = part.partition("=")
        if not sep:
            continue
        if key == "pid" and value.isascii() and value.isdigit() and int(value) > 1:
            out["pid"] = int(value)
        elif key == "tool" and value == _clean_tool_name(value) and value:
            out["tool"] = value
        elif key == "pane" and _PANE_REF_RE.fullmatch(value):
            out["pane"] = value
    return out


def _process_parent(pid: int) -> tuple[int, str] | None:
    """(parent pid, executable name) of a process: /proc where it exists, one bounded ``ps`` call elsewhere."""
    try:
        with open(f"/proc/{pid}/stat", "rb") as fh:
            data = fh.read(4096).decode("utf-8", "replace")
        close = data.rindex(")")
        return int(data[close + 2 :].split()[1]), data[data.index("(") + 1 : close]
    except (OSError, ValueError, IndexError):
        pass
    try:
        import subprocess  # only a wait event gets here; heartbeats never pay for this import

        proc = subprocess.run(
            ["ps", "-o", "ppid=,comm=", "-p", str(pid)],
            capture_output=True, text=True, timeout=0.5, stdin=subprocess.DEVNULL, check=False,
        )
        ppid, _, comm = proc.stdout.strip().partition(" ")
        return int(ppid), os.path.basename(comm.strip()).lstrip("-")
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _runner_pane_key() -> str:
    """The pane this session runs in, when a runner started it (``TT_PANE_KEY``, else the runner's own variable)."""
    for name in ("TT_PANE_KEY", "ORCA_PANE_KEY", "ORCA_AGENT_PANE", "ORCA_TERMINAL_HANDLE"):
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return ""


def resolve_agent_pid(start_pid: int | None = None) -> int | None:
    """The coding tool that ran this hook: the nearest ancestor that is not a shell (``TT_AGENT_PID`` overrides).

    The page uses it as proof of life for a wait: once that process is gone, nobody is waiting any more.
    """
    explicit = os.environ.get("TT_AGENT_PID", "").strip()
    if explicit.isascii() and explicit.isdigit() and int(explicit) > 1:
        return int(explicit)
    pid = os.getppid() if start_pid is None else int(start_pid)
    for _ in range(6):
        if pid <= 1:
            return None
        info = _process_parent(pid)
        if info is None:
            return None
        parent, name = info
        if name.lower() not in _SHELL_NAMES:
            return pid
        pid = parent
    return None


def _load_local_json() -> dict[str, object]:
    explicit = os.environ.get("TT_PROFILE")
    path = os.path.expanduser(explicit) if explicit else os.path.expanduser("~/.config/tt/local.json")
    try:
        st = os.stat(path)
        if st.st_size <= 0 or st.st_size > MAX_CONFIG_BYTES:
            return {}
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def resolve_db_path(explicit_db: str | None = None, local_cfg: dict[str, object] | None = None) -> str | None:
    """Resolve existing tasks.sqlite3 path without creating it; return None if missing."""
    candidate: str | None = None
    explicit_supplied = False
    if explicit_db:
        candidate = os.path.expanduser(explicit_db)
        explicit_supplied = True
    elif os.environ.get("TT_DB_PATH"):
        candidate = os.path.expanduser(os.environ["TT_DB_PATH"])
        explicit_supplied = True
    else:
        cfg = _load_local_json() if local_cfg is None else local_cfg
        for key in ("db", "db_path", "database"):
            val = cfg.get(key)
            if isinstance(val, str) and val.strip():
                candidate = os.path.expanduser(val.strip())
                break
        if not candidate:
            state_dir = cfg.get("state")
            if isinstance(state_dir, str) and state_dir.strip():
                candidate = os.path.join(os.path.expanduser(state_dir.strip()), "tasks.sqlite3")
        if not candidate:
            candidate = os.path.expanduser("~/.local/state/tt/tasks.sqlite3")

    if not candidate:
        return None
    if os.path.isfile(candidate):
        return candidate
    if explicit_supplied:
        return None
    return None


def _find_git_info(start_dir: str) -> tuple[str | None, str]:
    """Walk upward to locate .git (dir or worktree pointer) and branch without spawning git."""
    if not start_dir:
        return None, ""
    cur = os.path.abspath(start_dir)
    for _ in range(32):
        dot_git = os.path.join(cur, ".git")
        if os.path.isdir(dot_git):
            return cur, _read_git_head_branch(os.path.join(dot_git, "HEAD"))
        if os.path.isfile(dot_git):
            gitdir = _read_gitdir_pointer(dot_git)
            branch = _read_git_head_branch(os.path.join(gitdir, "HEAD")) if gitdir else ""
            return cur, branch
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return None, ""


def _read_gitdir_pointer(dot_git_file: str) -> str | None:
    try:
        with open(dot_git_file, "r", encoding="utf-8", errors="replace") as fh:
            first = fh.readline(4096).strip()
        if first.startswith("gitdir:"):
            target = first[len("gitdir:") :].strip()
            if not target:
                return None
            if not os.path.isabs(target):
                target = os.path.normpath(os.path.join(os.path.dirname(dot_git_file), target))
            return target
    except Exception:
        return None
    return None


def _read_git_head_branch(head_path: str) -> str:
    try:
        with open(head_path, "r", encoding="utf-8", errors="replace") as fh:
            line = fh.readline(1024).strip()
        prefix = "ref: refs/heads/"
        if line.startswith(prefix):
            return line[len(prefix) :].strip()
    except Exception:
        return ""
    return ""


def _has_ignored_path_pair(path_str: str) -> bool:
    if not path_str:
        return False
    norm = os.path.normpath(path_str)
    parts = [p.lower() for p in norm.replace("\\", "/").split("/") if p]
    for idx in range(len(parts) - 1):
        if (parts[idx], parts[idx + 1]) in _IGNORED_CWD_PAIRS:
            return True
    return False


def _is_ignored_cwd(cwd: str) -> bool:
    """Return True when cwd is inside a non-project bot home or agent-hooks directory."""
    if not cwd:
        return False
    raw = os.path.abspath(os.path.expanduser(cwd))
    if _has_ignored_path_pair(raw):
        return True
    try:
        if os.path.exists(raw):
            real = os.path.realpath(raw)
            if real != raw and _has_ignored_path_pair(real):
                return True
    except Exception:
        pass
    return False


def _looks_like_path(raw: str) -> bool:
    s = raw.strip()
    if not s:
        return False
    return s.startswith("~") or ("/" in s) or ("\\" in s) or (len(s) >= 2 and s[1] == ":")


def _normalize_repo_prefixes_and_basenames(prefix_raw: str) -> tuple[list[str], list[str]]:
    """Return (candidate_prefixes, repo_basenames) for a configured repo path."""
    expanded = os.path.expanduser(prefix_raw.strip())
    raw_paths = [os.path.abspath(expanded)]
    try:
        real_p = os.path.realpath(expanded)
        if real_p != raw_paths[0]:
            raw_paths.append(real_p)
    except Exception:
        pass

    prefixes: list[str] = []
    basenames: list[str] = []

    def _add_prefix(p: str) -> None:
        clean = p.rstrip(os.sep) or os.sep
        if clean not in prefixes:
            prefixes.append(clean)

    def _add_basename(name: str) -> None:
        key = name.strip().lower()
        if key and key not in (".", "..", ".git") and key not in basenames:
            basenames.append(key)

    for p in raw_paths:
        clean = p.rstrip(os.sep) or os.sep
        _add_prefix(clean)
        base = os.path.basename(clean)
        if base.lower() == ".git":
            parent = os.path.dirname(clean)
            if parent and parent != clean:
                _add_prefix(parent)
                parent_base = os.path.basename(parent.rstrip(os.sep))
                if parent_base:
                    _add_basename(parent_base)
                    if parent_base.lower().endswith(".git") and len(parent_base) > 4:
                        _add_basename(parent_base[:-4])
        elif base:
            _add_basename(base)
            if base.lower().endswith(".git") and len(base) > 4:
                _add_basename(base[:-4])

    return prefixes, basenames


def _match_local_project(
    cwd_candidates: list[str],
    local_cfg: dict[str, object],
    *,
    ws_repo: str | None = None,
    fallback_base: str | None = None,
) -> str | None:
    best_proj: str | None = None
    best_len = -1
    explicit_basenames: dict[str, str] = {}
    path_basenames: dict[str, str] = {}

    def _register_path(prefix_raw: str, proj_raw: str, *, record_basename: bool = True) -> None:
        nonlocal best_proj, best_len
        if not prefix_raw or not proj_raw:
            return
        proj_slug = _slugify(proj_raw, max_len=64, fallback="")
        if not proj_slug:
            return
        prefixes, basenames = _normalize_repo_prefixes_and_basenames(prefix_raw)
        for clean_pref in prefixes:
            for cand in cwd_candidates:
                if cand == clean_pref or (clean_pref != os.sep and cand.startswith(clean_pref + os.sep)):
                    if len(clean_pref) > best_len:
                        best_len = len(clean_pref)
                        best_proj = proj_slug
        if record_basename:
            for bname in basenames:
                path_basenames.setdefault(bname, proj_slug)

    def _register_explicit_basename(bname_raw: str, proj_raw: str) -> None:
        bkey = bname_raw.strip().lower()
        proj_slug = _slugify(proj_raw, max_len=64, fallback="")
        if bkey and bkey not in (".", "..", ".git") and proj_slug:
            explicit_basenames.setdefault(bkey, proj_slug)

    for section in ("repos", "projects", "repositories"):
        mapping = local_cfg.get(section)
        if not isinstance(mapping, dict):
            continue
        for k, v in mapping.items():
            if not isinstance(k, str) or not k.strip():
                continue
            k_str = k.strip()
            if isinstance(v, str) and v.strip():
                v_str = v.strip()
                if _looks_like_path(k_str):
                    _register_path(k_str, v_str)
                elif _looks_like_path(v_str):
                    _register_path(v_str, k_str)
                else:
                    _register_explicit_basename(k_str, v_str)
            elif isinstance(v, dict):
                proj_override = v.get("project")
                if isinstance(proj_override, str) and proj_override.strip():
                    proj_name = proj_override.strip()
                    if not _looks_like_path(k_str):
                        _register_explicit_basename(k_str, proj_name)
                else:
                    proj_name = k_str
                for pkey in ("path", "root", "dir"):
                    pval = v.get(pkey)
                    if isinstance(pval, str) and pval.strip():
                        _register_path(pval, proj_name)
                for bkey in ("repo", "repo_name", "basename"):
                    bval = v.get(bkey)
                    if isinstance(bval, str) and bval.strip() and not _looks_like_path(bval):
                        _register_explicit_basename(bval, proj_name)
                for list_key in ("paths", "worktrees"):
                    extra = v.get(list_key)
                    if isinstance(extra, list):
                        for item in extra:
                            if isinstance(item, str) and item.strip():
                                _register_path(item, proj_name, record_basename=(list_key == "paths"))

    if best_proj:
        return best_proj

    if ws_repo:
        ws_key = ws_repo.strip().lower()
        if ws_key in explicit_basenames:
            return explicit_basenames[ws_key]
        if ws_key in path_basenames:
            return path_basenames[ws_key]
        ws_slug = _slugify(ws_repo, max_len=64, fallback="")
        if ws_slug and ws_slug != ws_key:
            if ws_slug in explicit_basenames:
                return explicit_basenames[ws_slug]
            if ws_slug in path_basenames:
                return path_basenames[ws_slug]

    if fallback_base:
        fb_key = fallback_base.strip().lower()
        if fb_key in explicit_basenames:
            return explicit_basenames[fb_key]

    return None


def _extract_workspaces_pair(path_str: str) -> tuple[str | None, str | None, str | None]:
    """Detect .../workspaces/<repo>/<worktree>[/...] and return (repo, worktree, wt_root)."""
    norm = os.path.normpath(path_str)
    parts = norm.split(os.sep)
    for idx in range(len(parts) - 3, -1, -1):
        if parts[idx].lower() == "workspaces":
            repo = parts[idx + 1]
            worktree = parts[idx + 2]
            if repo and worktree and repo not in (".", "..") and worktree not in (".", ".."):
                wt_root = os.sep.join(parts[: idx + 3]) or os.sep
                return repo, worktree, wt_root
    return None, None, None


def derive_context(
    *,
    cwd: str,
    explicit_project: str | None = None,
    explicit_stage: str | None = None,
    local_cfg: dict[str, object] | None = None,
    has_task: bool = True,
) -> dict[str, str]:
    """Derive (project, worktree, worktree_path, branch, stage) cleanly without spawning subprocesses."""
    cfg = _load_local_json() if local_cfg is None else local_cfg
    raw_cwd = os.path.abspath(os.path.expanduser(cwd)) if cwd else os.getcwd()
    try:
        real_cwd = os.path.realpath(raw_cwd) if os.path.exists(raw_cwd) else raw_cwd
    except Exception:
        real_cwd = raw_cwd

    git_root, branch = _find_git_info(raw_cwd)
    if git_root is None and real_cwd != raw_cwd:
        git_root, branch = _find_git_info(real_cwd)

    ws_repo, ws_wt, ws_root = _extract_workspaces_pair(git_root or raw_cwd)
    if ws_repo is None and real_cwd != raw_cwd:
        ws_repo, ws_wt, ws_root = _extract_workspaces_pair(real_cwd)

    wt_path = git_root or ws_root or raw_cwd
    worktree = ws_wt or os.path.basename(wt_path.rstrip(os.sep)) or "workspace"

    candidates = [raw_cwd]
    if real_cwd not in candidates:
        candidates.append(real_cwd)
    if wt_path not in candidates:
        candidates.append(wt_path)

    fallback_base = os.path.basename((git_root or raw_cwd).rstrip(os.sep))

    project = ""
    if explicit_project and explicit_project.strip():
        project = _slugify(explicit_project, max_len=64)
    elif os.environ.get("TT_PROJECT", "").strip():
        project = _slugify(os.environ["TT_PROJECT"], max_len=64)
    else:
        matched = _match_local_project(candidates, cfg, ws_repo=ws_repo, fallback_base=fallback_base)
        if matched:
            project = matched
        elif ws_repo:
            project = _slugify(ws_repo, max_len=64)
        else:
            project = _slugify(fallback_base, max_len=64)

    stage = derive_stage(worktree, branch, explicit_stage=explicit_stage, has_task=has_task)
    return {
        "project": project,
        "worktree": worktree[:128],
        "worktree_path": wt_path[:1024],
        "branch": branch,
        "stage": stage,
    }


def make_session_key(runtime: str, session_id: str | None, worktree_path: str) -> str:
    """Create deterministic session_key <= 128 chars."""
    rt = _normalize_runtime(runtime)
    sid = _sanitize_id(session_id or "", max_len=96)
    if not sid:
        digest = hashlib.sha256((worktree_path or "unknown").encode("utf-8")).hexdigest()[:16]
        sid = f"wt-{digest}"
    key = f"{rt}:{sid}"
    return key[:128]


def _make_detail_code(project: str, stage: str) -> str:
    st = (stage or "")[:25]
    max_proj = max(1, 63 - len(st))
    proj = (project or "default")[:max_proj]
    return f"{proj}:{st}"[:64]


def _insert_hook_delivery(
    conn: sqlite3.Connection,
    *,
    harness: str,
    session_key: str,
    now: int,
    event: str,
    raw_event: str,
    canonical_event: str,
    task_id: str | None,
    detail_code: str,
    run_id: str | None = None,
    occurred_at: int | None = None,
) -> None:
    """Insert a heartbeat (or owner-wait) row into hook_delivery with same-second collision safety."""
    base_key = f"{session_key}:{now}"[:128]
    dedupe_key = base_key
    exists = conn.execute(
        "SELECT 1 FROM hook_delivery WHERE harness = ? AND dedupe_key = ?",
        (harness, dedupe_key),
    ).fetchone()
    if exists is not None:
        ev_suffix = f":{now}:{event}"
        dedupe_key = f"{session_key[: max(1, 128 - len(ev_suffix))]}{ev_suffix}"[:128]
        seq = 1
        while conn.execute(
            "SELECT 1 FROM hook_delivery WHERE harness = ? AND dedupe_key = ?",
            (harness, dedupe_key),
        ).fetchone() is not None:
            seq_suffix = f":{now}:{event}:{seq}"
            dedupe_key = f"{session_key[: max(1, 128 - len(seq_suffix))]}{seq_suffix}"[:128]
            seq += 1

    conn.execute(
        """INSERT INTO hook_delivery (
             harness, dedupe_key, raw_event, canonical_event, task_id, run_id,
             external_session_id, status, detail_code, occurred_at, seen_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?)""",
        (
            harness,
            dedupe_key,
            raw_event,
            canonical_event,
            task_id,
            run_id,
            session_key[:256],
            detail_code,
            now if occurred_at is None else occurred_at,
            now,
        ),
    )


def _pending_wait(conn: sqlite3.Connection, session_key: str) -> tuple[int, str, int, str | None] | None:
    """The session's open owner wait as (rowid, canonical_event, occurred_at, run_id), or None.

    A wait is open while it is the newest heartbeat-or-wait row of its session.
    """
    row = conn.execute(
        """SELECT rowid, canonical_event, occurred_at, run_id
           FROM hook_delivery
           WHERE external_session_id = ?
             AND (canonical_event IN ('heartbeat_active', 'heartbeat_idle') OR canonical_event LIKE 'owner_wait.%')
           ORDER BY seen_at DESC, rowid DESC
           LIMIT 1""",
        (session_key[:256],),
    ).fetchone()
    if row is None or not str(row[1] or "").startswith(WAIT_EVENT_PREFIX):
        return None
    return int(row[0]), str(row[1]), int(row[2]), row[3]


def _is_throttled(
    conn: sqlite3.Connection,
    session_key: str,
    now: int,
    has_hs: bool,
    has_hd: bool,
    has_task: bool = False,
) -> bool:
    """Return True when the session already wrote an active heartbeat within THROTTLE_SEC."""
    if has_hs:
        if has_task:
            row = conn.execute(
                """SELECT hs.state, hs.last_seen_at, t.state
                   FROM harness_session hs
                   LEFT JOIN task t ON t.id = hs.task_id
                   WHERE hs.session_key = ?""",
                (session_key,),
            ).fetchone()
            if row is not None and row[0] == "active" and str(row[2] or "") == "closed":
                return False
        else:
            row = conn.execute(
                "SELECT state, last_seen_at FROM harness_session WHERE session_key = ?",
                (session_key,),
            ).fetchone()
        if row is not None and row[0] == "active":
            age = now - int(row[1])
            if 0 <= age < THROTTLE_SEC:
                return True
    if has_hd:
        row = conn.execute(
            """SELECT canonical_event, seen_at
               FROM hook_delivery
               WHERE external_session_id = ?
                 AND canonical_event IN ('heartbeat_active', 'heartbeat_idle')
               ORDER BY seen_at DESC, rowid DESC
               LIMIT 1""",
            (session_key[:256],),
        ).fetchone()
        if row is not None and row[0] == "heartbeat_active":
            age = now - int(row[1])
            if 0 <= age < THROTTLE_SEC:
                return True
    return False


def _match_open_task(
    conn: sqlite3.Connection,
    has_task: bool,
    explicit_task_id: str | None,
    project: str,
    *,
    session_key: str | None = None,
    has_hs: bool = False,
    explicit_project: bool = False,
) -> tuple[str | None, str | None, bool, bool]:
    """Return (matched_task_id, task_project, is_explicit, has_project_conflict)."""
    if not has_task:
        return None, None, False, False

    bound_task_id: str | None = None
    bound_task_proj_raw = ""
    bound_proj = ""
    if has_hs and session_key:
        bound = conn.execute(
            """SELECT hs.task_id, t.project, t.state, hs.substrate
               FROM harness_session hs
               JOIN task t ON t.id = hs.task_id
               WHERE hs.session_key = ?
               LIMIT 1""",
            (session_key,),
        ).fetchone()
        if bound is not None and str(bound[2] or "") != "closed" and str(bound[3] or "") == "hook":
            bound_task_id = str(bound[0])
            bound_task_proj_raw = str(bound[1] or "")
            bound_proj = _slugify(bound_task_proj_raw, max_len=64, fallback="")

    tid = (explicit_task_id or os.environ.get("TT_TASK_ID") or "").strip()
    if tid:
        if bound_task_id and explicit_project and bound_proj and project and bound_proj != project:
            return None, None, False, True
        row = conn.execute("SELECT id, project, state FROM task WHERE id = ?", (tid,)).fetchone()
        if row is None or str(row[2] or "") == "closed":
            if bound_task_id is not None:
                if row is not None:
                    row_proj = _slugify(str(row[1] or ""), max_len=64, fallback="")
                    if bound_proj and row_proj and bound_proj != row_proj:
                        return None, None, False, True
                return bound_task_id, bound_task_proj_raw, True, False
            return None, None, False, False
        row_proj = _slugify(str(row[1] or ""), max_len=64, fallback="")
        if explicit_project and row_proj and project and row_proj != project:
            return None, None, False, True
        if bound_task_id and bound_proj and row_proj and bound_proj != row_proj:
            return None, None, False, True
        return str(row[0]), str(row[1] or ""), True, False

    if bound_task_id is not None:
        if explicit_project and bound_proj and project and bound_proj != project:
            # Explicit --project / TT_PROJECT conflicts with the active hook binding:
            # do not attribute this heartbeat to the bound task and do not overwrite its binding.
            return None, None, False, True
        return bound_task_id, bound_task_proj_raw, True, False

    row = conn.execute(
        """SELECT id, project FROM task
           WHERE project = ? AND state IN ('running', 'review')
           ORDER BY last_at DESC, rowid DESC
           LIMIT 1""",
        (project,),
    ).fetchone()
    if row is not None:
        return str(row[0]), str(row[1] or ""), False, False
    return None, None, False, False


def _record_owner_wait(
    conn: sqlite3.Connection,
    *,
    rt: str,
    ev: str,
    kind: str,
    ts: int,
    session_key: str,
    ctx: dict[str, str],
    has_hs: bool,
    meta: str | None,
) -> dict[str, object]:
    """Open (or refresh) the session's owner wait and park its task session, in one transaction.

    One wait is one row: a second event for a prompt that is already open (a permission request followed by
    its notification) refreshes that row and keeps when the wait began and what it first said about the tool.
    """
    canonical_event = WAIT_EVENT_PREFIX + kind
    conn.execute("BEGIN IMMEDIATE")
    pending = _pending_wait(conn, session_key)
    if pending is not None:
        rowid, _, _, known_meta = pending
        merged = dict(decode_wait_meta(meta))
        merged.update(decode_wait_meta(known_meta))
        conn.execute(
            "UPDATE hook_delivery SET canonical_event = ?, seen_at = ?, run_id = ? WHERE rowid = ?",
            (canonical_event, ts, encode_wait_meta(merged.get("pid"), merged.get("tool"), merged.get("pane")), rowid),
        )
    else:
        _insert_hook_delivery(
            conn,
            harness=rt[:64],
            session_key=session_key,
            now=ts,
            event=ev,
            raw_event=(ctx["worktree"] or ctx["project"] or "unknown")[:128],
            canonical_event=canonical_event,
            task_id=None,
            detail_code=_make_detail_code(ctx["project"], ctx["stage"]),
            run_id=meta,
        )
    if has_hs:
        conn.execute(
            "UPDATE harness_session SET state = 'blocked', last_seen_at = ? WHERE session_key = ? AND state = 'active'",
            (ts, session_key),
        )
    conn.execute("COMMIT")
    return {
        "ok": True,
        "action": "written",
        "wait": kind,
        "runtime": rt,
        "event": ev,
        "session_key": session_key,
        "project": ctx["project"],
        "worktree": ctx["worktree"],
        "stage": ctx["stage"],
        "refreshed": pending is not None,
    }


def record_heartbeat(
    *,
    runtime: str,
    event: str,
    cwd: str | None = None,
    session_id: str | None = None,
    task_id: str | None = None,
    project: str | None = None,
    stage: str | None = None,
    db_path: str | None = None,
    now: int | None = None,
    wait_tool: str | None = None,
    agent_pid: int | None = None,
    pane_key: str | None = None,
) -> dict[str, object]:
    """Record a single non-blocking heartbeat (or owner wait) into tasks.sqlite3.

    ``event`` ``wait_permission`` / ``wait_question`` / ``wait_input`` opens an owner wait for the session
    (``wait_tool``, ``agent_pid`` and the runner ``pane_key`` describe it); every other event is a heartbeat and ends an open one.

    Returns a compact status dict for testing/inspection; callers should never fail
    if this raises or skips.
    """
    rt = _normalize_runtime(runtime)
    ev = _normalize_event(event)
    ts = max(0, int(time.time()) if now is None else int(now))

    eff_cwd = (cwd or "").strip() or os.environ.get("PWD") or os.getcwd()
    if _is_ignored_cwd(eff_cwd):
        return {"ok": True, "action": "noop", "reason": "ignored_cwd", "runtime": rt, "event": ev}

    local_cfg = _load_local_json()
    resolved_db = resolve_db_path(explicit_db=db_path, local_cfg=local_cfg)
    if not resolved_db:
        return {"ok": True, "action": "no_db", "runtime": rt, "event": ev}

    ctx = derive_context(
        cwd=eff_cwd,
        explicit_project=project,
        explicit_stage=stage,
        local_cfg=local_cfg,
        has_task=False,
    )
    has_explicit_project = bool((project and project.strip()) or os.environ.get("TT_PROJECT", "").strip())
    eff_session_id = (session_id or "").strip() or os.environ.get("TT_SESSION_ID", "").strip()
    session_key = make_session_key(rt, eff_session_id, ctx["worktree_path"])
    wait_kind = ev[len("wait_"):] if ev.startswith("wait_") else ""
    if ev == "notification" or (wait_kind and wait_kind not in WAIT_KINDS):
        # A notification says nothing by itself (main() resolves it from the payload first)
        return {"ok": True, "action": "noop", "reason": "not_a_heartbeat", "runtime": rt, "event": ev}
    is_active = ev in ("session_start", "tool_use")
    target_state = "active" if is_active else "idle"
    canonical_event = "heartbeat_active" if is_active else "heartbeat_idle"
    raw_event = (ctx["worktree"] or ctx["project"] or "unknown")[:128]
    ext_sid = (eff_session_id[:256] if eff_session_id else session_key[:256])

    db_uri = (
        "file:"
        + os.path.abspath(resolved_db).replace("%", "%25").replace("?", "%3F").replace("#", "%23")
        + "?mode=rw"
    )
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(db_uri, uri=True, timeout=SQLITE_TIMEOUT_SEC, isolation_level=None)
        conn.execute(f"PRAGMA busy_timeout = {int(SQLITE_TIMEOUT_SEC * 1000)}")
        conn.execute("PRAGMA foreign_keys = ON")

        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall()
        }
        has_hs = "harness_session" in tables
        has_hd = "hook_delivery" in tables
        has_task = "task" in tables
        if not has_hs and not has_hd:
            return {"ok": True, "action": "no_tables", "runtime": rt, "event": ev}

        if wait_kind:
            if not has_hd:
                return {"ok": True, "action": "no_tables", "runtime": rt, "event": ev}
            return _record_owner_wait(
                conn, rt=rt, ev=ev, kind=wait_kind, ts=ts, session_key=session_key, ctx=ctx,
                has_hs=has_hs, meta=encode_wait_meta(agent_pid, wait_tool, pane_ref(pane_key)),
            )

        pending = _pending_wait(conn, session_key) if has_hd else None
        # A heartbeat that ends an open wait is never throttled away: it is what takes the wait off the page
        if ev == "tool_use" and pending is None and _is_throttled(conn, session_key, ts, has_hs, has_hd, has_task=has_task):
            return {
                "ok": True,
                "action": "throttled",
                "runtime": rt,
                "event": ev,
                "session_key": session_key,
            }

        matched_task_id, task_proj, task_explicit, proj_conflict = _match_open_task(
            conn,
            has_task,
            task_id,
            ctx["project"],
            session_key=session_key,
            has_hs=has_hs,
            explicit_project=has_explicit_project,
        )
        eff_project = ctx["project"]
        if not has_explicit_project and matched_task_id and task_proj:
            eff_project = _slugify(task_proj, max_len=64, fallback=ctx["project"])
        eff_stage = ctx["stage"] or ("dev" if matched_task_id else "")
        detail_code = _make_detail_code(eff_project, eff_stage)
        session_substrate = "hook" if task_explicit else "hook_inferred"

        conn.execute("BEGIN IMMEDIATE")
        wrote_hs = False
        wrote_hd = False

        if matched_task_id is not None and has_hs:
            try:
                conn.execute(
                    """INSERT INTO harness_session (
                         session_key, task_id, harness, role, substrate,
                         external_session_id, handle, worktree_path,
                         state, started_at, last_seen_at, ended_at
                       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(session_key) DO UPDATE SET
                         task_id = excluded.task_id,
                         role = excluded.role,
                         substrate = excluded.substrate,
                         handle = excluded.handle,
                         worktree_path = COALESCE(excluded.worktree_path, harness_session.worktree_path),
                         state = excluded.state,
                         last_seen_at = excluded.last_seen_at,
                         ended_at = CASE WHEN excluded.state = 'active' THEN NULL ELSE excluded.ended_at END""",
                    (
                        session_key,
                        matched_task_id,
                        rt[:64],
                        (eff_stage or "dev")[:64],
                        session_substrate,
                        ext_sid,
                        raw_event[:128],
                        ctx["worktree_path"][:1024] or None,
                        target_state,
                        ts,
                        ts,
                        None if is_active else ts,
                    ),
                )
                wrote_hs = True
            except sqlite3.Error:
                wrote_hs = False

        if has_hd and not proj_conflict:
            _insert_hook_delivery(
                conn,
                harness=rt[:64],
                session_key=session_key,
                now=ts,
                event=ev,
                raw_event=raw_event,
                canonical_event=canonical_event,
                task_id=matched_task_id if wrote_hs else None,
                detail_code=detail_code,
            )
            wrote_hd = True

        if not wrote_hs and has_hs and not proj_conflict:
            if not is_active:
                conn.execute(
                    """UPDATE harness_session
                       SET state = 'idle', last_seen_at = ?, ended_at = ?
                       WHERE session_key = ?""",
                    (ts, ts, session_key),
                )
            else:
                if has_task:
                    # Release any active/blocked session still pointing at a closed task so
                    # direct sensing and subsequent register-track see this session as unlinked.
                    conn.execute(
                        """UPDATE harness_session
                           SET state = 'completed', ended_at = coalesce(ended_at, ?)
                           WHERE session_key = ?
                             AND state IN ('active', 'blocked')
                             AND EXISTS (
                               SELECT 1 FROM task t
                               WHERE t.id = harness_session.task_id AND t.state = 'closed'
                             )""",
                        (ts, session_key),
                    )
                if pending is not None:
                    # The wait parked this session; it is working again even though no task claims it right now
                    conn.execute(
                        """UPDATE harness_session
                           SET state = 'active', last_seen_at = ?, ended_at = NULL
                           WHERE session_key = ? AND state = 'blocked'""",
                        (ts, session_key),
                    )

        if has_hd and ev in ("session_start", "stop"):
            conn.execute(
                """DELETE FROM hook_delivery
                   WHERE (canonical_event IN ('heartbeat_active', 'heartbeat_idle')
                          OR canonical_event LIKE 'owner_wait.%')
                     AND seen_at < ?""",
                (max(0, ts - PRUNE_AGE_SEC),),
            )

        conn.execute("COMMIT")
        return {
            "ok": True,
            "action": "written",
            "scenario": "A" if wrote_hs else "B",
            "runtime": rt,
            "event": ev,
            "session_key": session_key,
            "project": eff_project,
            "worktree": ctx["worktree"],
            "stage": eff_stage,
            "task_id": matched_task_id if wrote_hs else None,
            "wrote_hs": wrote_hs,
            "wrote_hd": wrote_hd,
            "cleared_wait": pending is not None,
        }
    except Exception:
        if conn is not None:
            try:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
            except Exception:
                pass
        return {"ok": True, "action": "swallowed", "runtime": rt, "event": ev}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _parse_args(argv: list[str]) -> tuple[dict[str, object], bool]:
    opts: dict[str, object] = {
        "runtime": None,
        "event": None,
        "cwd": None,
        "session_id": None,
        "task_id": None,
        "project": None,
        "stage": None,
        "db": None,
        "quiet": False,
    }
    flag_map = {
        "--runtime": "runtime",
        "--event": "event",
        "--cwd": "cwd",
        "--session-id": "session_id",
        "--task-id": "task_id",
        "--project": "project",
        "--stage": "stage",
        "--db": "db",
    }
    i = 0
    n = len(argv)
    while i < n:
        tok = argv[i]
        if tok in ("-h", "--help"):
            return opts, True
        if tok in ("-q", "--quiet"):
            opts["quiet"] = True
            i += 1
            continue
        if tok in flag_map:
            if i + 1 < n:
                opts[flag_map[tok]] = argv[i + 1]
                i += 2
            else:
                i += 1
            continue
        if "=" in tok:
            k, v = tok.split("=", 1)
            if k in flag_map:
                opts[flag_map[k]] = v
        i += 1
    return opts, False


def _emit_runtime_output(runtime: str, event: str, quiet: bool, stdout: object = None) -> None:
    if quiet or runtime != "gemini":
        return
    out = sys.stdout if stdout is None else stdout
    try:
        if event == "stop":
            out.write('{"decision":""}\n')
        else:
            out.write("{}\n")
        out.flush()
    except Exception:
        pass


def main(argv: list[str] | None = None, *, stdin: object = None, stdout: object = None) -> int:
    """CLI entry point. Never raises and always returns exit code 0."""
    runtime = "custom"
    event = "tool_use"
    quiet = False
    is_help = False
    try:
        args = list(sys.argv[1:] if argv is None else argv)
        opts, is_help = _parse_args(args)
        if is_help:
            out = sys.stdout if stdout is None else stdout
            out.write(_USAGE)
            out.flush()
            return 0
        quiet = bool(opts["quiet"])
        runtime = _normalize_runtime(opts["runtime"])

        stdin_payload = _read_stdin_json(stdin=stdin)
        stdin_fields = _extract_stdin_fields(stdin_payload)

        # Grok also imports Claude hooks. Attribute both deliveries to the native
        # session so they refresh one wait instead of creating a second one.
        if os.environ.get("GROK_HOOK_EVENT") and os.environ.get("GROK_SESSION_ID") and runtime == "claude":
            runtime = "grok"
        raw_event = opts["event"] or stdin_fields.get("event")
        event = _normalize_event(raw_event)
        if str(raw_event).lower() == "pretooluse" and is_question_tool(stdin_fields.get("tool_name")):
            event = "wait_question"
        if event == "notification":
            # Only a prompt a person must answer, or the idle prompt that ends a turn, is worth a row
            event = resolve_notification_event(stdin_fields.get("notification_type")) or ""
        if not event:
            return 0
        if event == "wait_question" and stdin_fields.get("tool_name") and not is_question_tool(stdin_fields["tool_name"]):
            # Wired on every tool instead of the question tool alone: any other tool is ordinary work
            event = "tool_use"
        eff_cwd = opts["cwd"] or stdin_fields.get("cwd") or os.environ.get("PWD") or os.getcwd()
        eff_session = opts["session_id"] or stdin_fields.get("session_id")
        if runtime == "grok":
            eff_session = eff_session or os.environ.get("GROK_SESSION_ID")
        is_wait = event.startswith("wait_")

        record_heartbeat(
            runtime=runtime,
            event=event,
            cwd=eff_cwd,
            session_id=eff_session,
            task_id=opts["task_id"],
            project=opts["project"],
            stage=opts["stage"],
            db_path=opts["db"],
            wait_tool=stdin_fields.get("tool_name") if is_wait else None,
            agent_pid=resolve_agent_pid() if is_wait else None,
            pane_key=_runner_pane_key() if is_wait else None,
        )
    except Exception:
        pass
    finally:
        if not is_help:
            _emit_runtime_output(runtime, event, quiet, stdout=stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
