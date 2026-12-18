#!/usr/bin/env bash
set -u

# Antigravity PreToolUse safety guard for run_command.
# Reads camelCase PreToolUse JSON from stdin; emits strict protojson on stdout.
# Fails open to {} on missing python3, malformed input, or unexpected errors.
if ! command -v python3 >/dev/null 2>&1; then
  printf '{}\n'
  exit 0
fi

IFS= read -r -d '' PY_SCRIPT <<'PY' || true
from __future__ import annotations

import json
import os
import re
import shlex
import sys

SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish", "python", "python3"}
POSIX_SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
DOWNLOADERS = {"curl", "wget"}

SAFE_ENV_NAMES = {
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.schema",
    "webhook.env.example",
    "webhook.env.sample",
    "webhook.env.template",
    "webhook.env.dist",
    "webhook.env.schema",
}
SAFE_ENV_SUFFIXES = (".example", ".sample", ".template", ".dist", ".schema")

DIRECT_READERS = {
    "cat", "head", "tail", "less", "more", "bat", "nl", "tac", "rev",
    "od", "hexdump", "xxd", "strings", "base64", "cut", "sort", "uniq",
    "source", ".", "pbcopy", "xclip", "xsel",
}
READER_VALUE_FLAGS = {
    "head": {"-n", "-c", "--lines", "--bytes"},
    "tail": {"-n", "-c", "--lines", "--bytes", "-s", "--sleep-interval"},
    "cut": {"-b", "-c", "-d", "-f", "--bytes", "--characters", "--delimiter", "--fields"},
    "sort": {"-k", "-t", "-o", "-T", "-S", "--key", "--field-separator", "--output"},
    "uniq": {"-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"},
    "nl": {"-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"},
    "od": {"-A", "-j", "-N", "-S", "-t", "-w"},
    "hexdump": {"-e", "-f", "-n", "-s"},
    "xxd": {"-c", "-g", "-l", "-o", "-s"},
    "strings": {"-n", "-t", "-e"},
    "base64": {"-w", "--wrap", "-b", "--break"},
}

GREP_LIKE = {"grep", "egrep", "fgrep", "rg", "ag"}
POSIX_GREP_VALUE_FLAGS = {
    "-m", "--max-count",
    "-A", "--after-context", "-B", "--before-context", "-C", "--context",
    "--label", "--binary-files", "-D", "--devices", "-d", "--directories",
    "--exclude", "--exclude-from", "--exclude-dir", "--include",
}
RG_VALUE_FLAGS = {
    "-m", "--max-count",
    "-A", "--after-context", "-B", "--before-context", "-C", "--context",
    "-E", "--encoding",
    "-g", "--glob", "--iglob",
    "-t", "--type", "-T", "--type-not", "--type-add", "--type-clear",
    "-r", "--replace",
    "-j", "--threads", "-M", "--max-columns",
    "-d", "--max-depth", "--max-filesize",
    "--color", "--colors",
    "--context-separator", "--field-context-separator", "--field-match-separator",
    "--engine", "--hostname-bin", "--hyperlink-format",
    "--ignore-file", "--path-separator",
    "--pre", "--pre-glob",
    "--regex-size-limit", "--dfa-size-limit",
    "--sort", "--sortr",
}
AG_VALUE_FLAGS = {
    "-m", "--max-count",
    "-A", "--after", "-B", "--before", "-C", "--context",
    "-G", "--file-search-regex",
    "--depth", "--ignore", "--ignore-dir", "--path-to-ignore",
    "--workers", "--width",
    "--color-line-number", "--color-match", "--color-path",
}
GREP_VALUE_FLAGS_BY_EXE = {
    "grep": POSIX_GREP_VALUE_FLAGS,
    "egrep": POSIX_GREP_VALUE_FLAGS,
    "fgrep": POSIX_GREP_VALUE_FLAGS,
    "rg": RG_VALUE_FLAGS,
    "ag": AG_VALUE_FLAGS,
}

GIT_GLOBAL_VAL_FLAGS = {
    "-C", "-c", "--git-dir", "--work-tree", "--namespace",
    "--super-prefix", "--config-env", "--exec-path",
}

LAUNCHCTL_MUTATING = {
    "kickstart", "unload", "bootout", "stop", "kill",
    "bootstrap", "load", "start", "remove", "disable", "enable",
}
SERVICE_SCRIPTS = {"install-ui", "uninstall-ui", "install-poll", "uninstall-poll"}
PROD_UI_PORT = "8764"

ENV_ASSIGN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$")
LEAD_KEYWORDS = {"if", "then", "elif", "else", "do", "while", "until", "!", "{", "time", "coproc"}
UI_PORT_REF_RE = re.compile(r"(?:[:=\s]|^)(?:8764|local\.tracking-task\.(?:ui|poll))\b")


def emit(decision: str | None = None, reason: str | None = None) -> None:
    if decision:
        out = {"decision": decision, "reason": reason or ""}
    else:
        out = {}
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.exit(0)


def is_temp_path(path: str) -> bool:
    p = path.strip().strip("'\"")
    if not p or ".." in p.split("/"):
        return False
    return p.startswith(("/tmp/", "/private/tmp/", "/var/folders/", "$TMPDIR", "${TMPDIR}"))


def is_sensitive_path(token: str) -> bool:
    s = token.strip().strip("'\"")
    if not s or s.startswith("-"):
        return False
    s = s.rstrip("/")
    if not s:
        return False
    base = os.path.basename(s)
    low = base.lower()
    if low in SAFE_ENV_NAMES or any(low.endswith(suf) for suf in SAFE_ENV_SUFFIXES):
        return False
    if low == ".env" or low == "webhook.env" or low.endswith(".env"):
        return True
    if low.startswith(".env.") or low.startswith("webhook.env."):
        return True
    if low.startswith((".env*", ".env?", ".env[", "webhook.env*", "webhook.env?", "webhook.env[")):
        return True
    if low.endswith(".pem") or low.endswith(".key"):
        return True
    return False


def extract_balanced_paren(s: str, start: int) -> tuple[str, int]:
    """Given s[start] == '(', return (inner_text, index_after_closing_paren)."""
    depth = 1
    i = start + 1
    n = len(s)
    in_sq = False
    in_dq = False
    while i < n and depth > 0:
        ch = s[i]
        if in_sq:
            if ch == "'":
                in_sq = False
        elif in_dq:
            if ch == "\\" and i + 1 < n:
                i += 1
            elif ch == '"':
                in_dq = False
            elif ch == "$" and i + 1 < n and s[i + 1] == "(":
                depth += 1
                i += 1
        else:
            if ch == "\\" and i + 1 < n:
                i += 1
            elif ch == "'":
                in_sq = True
            elif ch == '"':
                in_dq = True
            elif ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    return s[start + 1 : i], i + 1
        i += 1
    return s[start + 1 : n], n


def parse_shell(cmd: str, depth: int = 0) -> tuple[list[list[dict]], list[str]]:
    """Split shell text into pipelines of simple commands, skipping quotes/comments/heredocs.

    Returns (pipelines, nested_subcommands).
    Each simple command is {"tokens": [...], "raw_tokens": [...], "in_redirs": [...]}.
    """
    pipelines: list[list[dict]] = []
    nested: list[str] = []
    cur_pipe: list[dict] = []
    cur_cmd: dict = {"tokens": [], "raw_tokens": [], "in_redirs": []}

    buf: list[str] = []
    raw_buf: list[str] = []
    has_token = False
    expect_redir: str | None = None
    pending_heredocs: list[tuple[str, bool]] = []

    def flush_token() -> None:
        nonlocal has_token, expect_redir
        if not has_token:
            return
        tok = "".join(buf)
        rtok = "".join(raw_buf)
        buf.clear()
        raw_buf.clear()
        has_token = False
        if expect_redir == "in":
            cur_cmd["in_redirs"].append(tok)
            expect_redir = None
        elif expect_redir == "out":
            expect_redir = None
        elif expect_redir in ("heredoc", "heredoc_tab"):
            pending_heredocs.append((tok, expect_redir == "heredoc_tab"))
            expect_redir = None
        else:
            cur_cmd["tokens"].append(tok)
            cur_cmd["raw_tokens"].append(rtok)

    def flush_cmd() -> None:
        nonlocal cur_cmd, expect_redir
        flush_token()
        expect_redir = None
        if cur_cmd["tokens"] or cur_cmd["in_redirs"]:
            cur_pipe.append(cur_cmd)
            cur_cmd = {"tokens": [], "raw_tokens": [], "in_redirs": []}

    def flush_pipe() -> None:
        nonlocal cur_pipe
        flush_cmd()
        if cur_pipe:
            pipelines.append(cur_pipe)
            cur_pipe = []

    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]

        # Newline: flush pipeline and consume any queued heredoc bodies.
        if ch == "\n":
            flush_pipe()
            i += 1
            if pending_heredocs:
                for delim, strip_tab in pending_heredocs:
                    while i < n:
                        nl = cmd.find("\n", i)
                        if nl == -1:
                            line = cmd[i:]
                            i = n
                        else:
                            line = cmd[i:nl]
                            i = nl + 1
                        chk = line.rstrip("\r")
                        if strip_tab:
                            chk = chk.lstrip("\t")
                        if chk == delim:
                            break
                pending_heredocs.clear()
            continue

        if ch in " \t\r":
            flush_token()
            i += 1
            continue

        if ch == "#" and not has_token:
            nl = cmd.find("\n", i)
            i = n if nl == -1 else nl
            continue

        if ch == "'":
            has_token = True
            raw_buf.append(ch)
            i += 1
            while i < n and cmd[i] != "'":
                buf.append(cmd[i])
                raw_buf.append(cmd[i])
                i += 1
            if i < n:
                raw_buf.append("'")
                i += 1
            continue

        if ch == '"':
            has_token = True
            raw_buf.append(ch)
            i += 1
            while i < n and cmd[i] != '"':
                c2 = cmd[i]
                if c2 == "\\" and i + 1 < n:
                    nxt = cmd[i + 1]
                    if nxt in ('"', "\\", "$", "`", "\n"):
                        buf.append(nxt)
                    else:
                        buf.append(c2 + nxt)
                    raw_buf.append(c2 + nxt)
                    i += 2
                elif c2 == "$" and i + 1 < n and cmd[i + 1] == "(":
                    inner, end_i = extract_balanced_paren(cmd, i + 1)
                    if depth < 3:
                        nested.append(inner)
                    frag = "$(" + inner + ")"
                    buf.append(frag)
                    raw_buf.append(frag)
                    i = end_i
                elif c2 == "`":
                    j = i + 1
                    inner_chars: list[str] = []
                    while j < n and cmd[j] != "`":
                        if cmd[j] == "\\" and j + 1 < n:
                            inner_chars.append(cmd[j + 1])
                            j += 2
                        else:
                            inner_chars.append(cmd[j])
                            j += 1
                    inner = "".join(inner_chars)
                    if depth < 3:
                        nested.append(inner)
                    frag = "`" + inner + "`"
                    buf.append(frag)
                    raw_buf.append(frag)
                    i = j + 1 if j < n else n
                else:
                    buf.append(c2)
                    raw_buf.append(c2)
                    i += 1
            if i < n:
                raw_buf.append('"')
                i += 1
            continue

        if ch == "\\" and i + 1 < n:
            nxt = cmd[i + 1]
            if nxt == "\n":
                i += 2
                continue
            has_token = True
            buf.append(nxt)
            raw_buf.append(ch + nxt)
            i += 2
            continue

        if ch == "$" and i + 1 < n and cmd[i + 1] == "(":
            has_token = True
            inner, end_i = extract_balanced_paren(cmd, i + 1)
            if depth < 3:
                nested.append(inner)
            frag = "$(" + inner + ")"
            buf.append(frag)
            raw_buf.append(frag)
            i = end_i
            continue

        if ch == "`":
            has_token = True
            j = i + 1
            inner_chars = []
            while j < n and cmd[j] != "`":
                if cmd[j] == "\\" and j + 1 < n:
                    inner_chars.append(cmd[j + 1])
                    j += 2
                else:
                    inner_chars.append(cmd[j])
                    j += 1
            inner = "".join(inner_chars)
            if depth < 3:
                nested.append(inner)
            frag = "`" + inner + "`"
            buf.append(frag)
            raw_buf.append(frag)
            i = j + 1 if j < n else n
            continue

        if ch in ("<", ">") and i + 1 < n and cmd[i + 1] == "(":
            has_token = True
            inner, end_i = extract_balanced_paren(cmd, i + 1)
            if depth < 3:
                nested.append(inner)
            frag = ch + "(" + inner + ")"
            buf.append(frag)
            raw_buf.append(frag)
            i = end_i
            continue

        if ch == "&" and i + 1 < n and cmd[i + 1] == "&":
            flush_pipe()
            i += 2
            continue
        if ch == "|" and i + 1 < n and cmd[i + 1] == "|":
            flush_pipe()
            i += 2
            continue
        if ch == "|" and i + 1 < n and cmd[i + 1] == "&":
            flush_cmd()
            i += 2
            continue
        if ch == "|":
            flush_cmd()
            i += 1
            continue
        if ch in (";", "(", ")"):
            flush_pipe()
            i += 1
            continue
        if ch == "&":
            if i + 1 < n and cmd[i + 1] == ">":
                flush_token()
                expect_redir = "out"
                i += 2
                if i < n and cmd[i] == ">":
                    i += 1
                continue
            flush_pipe()
            i += 1
            continue

        if ch in ("<", ">"):
            fd_only = has_token and "".join(buf).isdigit() and len(buf) <= 2
            if fd_only:
                fd_num = "".join(buf)
                buf.clear()
                raw_buf.clear()
                has_token = False
            else:
                fd_num = ""
                flush_token()

            if ch == "<":
                if cmd[i : i + 3] == "<<<":
                    expect_redir = "out"
                    i += 3
                elif cmd[i : i + 3] == "<<-":
                    expect_redir = "heredoc_tab"
                    i += 3
                elif cmd[i : i + 2] == "<<":
                    expect_redir = "heredoc"
                    i += 2
                elif cmd[i : i + 2] == "<&":
                    expect_redir = "out"
                    i += 2
                else:
                    expect_redir = "in" if fd_num in ("", "0") else "out"
                    i += 1
            else:
                if cmd[i : i + 2] in (">>", ">&", ">|"):
                    expect_redir = "out"
                    i += 2
                else:
                    expect_redir = "out"
                    i += 1
            continue

        has_token = True
        buf.append(ch)
        raw_buf.append(ch)
        i += 1

    flush_pipe()
    return pipelines, nested


def unwrap_command(tokens: list[str]) -> tuple[str, list[str], dict[str, str], list[str]]:
    """Strip leading shell keywords, env assignments, and sudo/env/command/nohup/xargs wrappers.

    Returns (exe, args, env_vars, extra_commands) where extra_commands holds reconstructed
    command strings from `env -S` / `--split-string` for recursive inspection.
    """
    idx = 0
    n = len(tokens)
    env_vars: dict[str, str] = {}
    while idx < n:
        t = tokens[idx]
        if t in LEAD_KEYWORDS:
            idx += 1
            continue
        m = ENV_ASSIGN_RE.match(t)
        if m:
            env_vars[m.group(1)] = m.group(2)
            idx += 1
            continue
        base = os.path.basename(t)
        if base == "sudo":
            idx += 1
            while idx < n:
                a = tokens[idx]
                if a == "--":
                    idx += 1
                    break
                if a in ("-u", "-g", "-C", "-h", "-p", "-r", "-t", "-T", "-U", "-D"):
                    idx += 2
                    continue
                ma = ENV_ASSIGN_RE.match(a)
                if ma:
                    env_vars[ma.group(1)] = ma.group(2)
                    idx += 1
                    continue
                if a.startswith("-"):
                    idx += 1
                    continue
                break
            continue
        if base == "env":
            idx += 1
            split_parts: list[str] = []
            while idx < n:
                a = tokens[idx]
                if a == "--":
                    if not split_parts:
                        idx += 1
                    break
                if a in ("-u", "--unset", "-C", "--chdir", "-P"):
                    idx += 2
                    continue
                if a == "--split-string":
                    if idx + 1 < n:
                        split_parts.append(tokens[idx + 1])
                        idx += 2
                    else:
                        idx += 1
                    continue
                if a.startswith("--split-string="):
                    split_parts.append(a.split("=", 1)[1])
                    idx += 1
                    continue
                if a.startswith("-") and not a.startswith("--") and len(a) >= 2:
                    consumed_next = False
                    for pos_j, ch in enumerate(a[1:], 1):
                        if ch == "S":
                            if pos_j + 1 < len(a):
                                split_parts.append(a[pos_j + 1 :])
                            elif idx + 1 < n:
                                split_parts.append(tokens[idx + 1])
                                consumed_next = True
                            break
                        if ch in ("u", "C", "P"):
                            if pos_j == len(a) - 1:
                                consumed_next = True
                            break
                    idx += 2 if consumed_next else 1
                    continue
                ma = ENV_ASSIGN_RE.match(a)
                if ma:
                    env_vars[ma.group(1)] = ma.group(2)
                    idx += 1
                    continue
                if a.startswith("-"):
                    idx += 1
                    continue
                break
            if split_parts:
                prefix = " ".join(f"{k}={shlex.quote(v)}" for k, v in env_vars.items())
                tail = " ".join(shlex.quote(tok) for tok in tokens[idx:])
                parts = [p for p in [prefix, "env", *split_parts, tail] if p]
                return "", [], env_vars, [" ".join(parts)]
            continue
        if base == "command":
            idx += 1
            is_query = False
            while idx < n and tokens[idx].startswith("-"):
                a = tokens[idx]
                idx += 1
                if a == "--":
                    break
                if "v" in a[1:] or "V" in a[1:]:
                    is_query = True
            if is_query:
                return "", [], env_vars, []
            continue
        if base in ("nohup", "builtin"):
            idx += 1
            continue
        if base == "exec":
            idx += 1
            while idx < n and tokens[idx].startswith("-"):
                a = tokens[idx]
                if a == "--":
                    idx += 1
                    break
                if a == "-a":
                    idx += 2
                    continue
                idx += 1
            continue
        if base == "xargs":
            idx += 1
            while idx < n and tokens[idx].startswith("-"):
                a = tokens[idx]
                if a == "--":
                    idx += 1
                    break
                if a in ("-I", "-L", "-n", "-P", "-d", "-E", "-s", "-J", "-a"):
                    idx += 2
                    continue
                idx += 1
            continue
        return base, tokens[idx + 1 :], env_vars, []
    return "", [], env_vars, []


def extract_subcommand(args: list[str], val_flags: set[str]) -> tuple[str, list[str]]:
    i = 0
    n = len(args)
    while i < n:
        a = args[i]
        if a == "--":
            i += 1
            break
        if a in val_flags:
            i += 2
            continue
        if a.startswith("-"):
            i += 1
            continue
        return a, args[i + 1 :]
    return (args[i], args[i + 1 :]) if i < n else ("", [])


def extract_reader_files(exe: str, args: list[str]) -> list[str]:
    """Return file arguments that will be read by exe."""
    files: list[str] = []
    if exe in DIRECT_READERS:
        val_flags = READER_VALUE_FLAGS.get(exe, set())
        i = 0
        end_opts = False
        while i < len(args):
            a = args[i]
            if not end_opts:
                if a == "--":
                    end_opts = True
                    i += 1
                    continue
                if a in val_flags:
                    i += 2
                    continue
                if a.startswith("-") and a != "-":
                    i += 1
                    continue
            files.append(a)
            i += 1
        return files

    if exe == "dd":
        for a in args:
            if a.startswith("if="):
                files.append(a[3:])
        return files

    if exe in GREP_LIKE:
        val_flags = GREP_VALUE_FLAGS_BY_EXE.get(exe, POSIX_GREP_VALUE_FLAGS)
        short_val_chars = {f[1] for f in val_flags if len(f) == 2 and f.startswith("-")}
        has_explicit_pattern = False
        pos: list[str] = []
        i = 0
        end_opts = False
        while i < len(args):
            a = args[i]
            if not end_opts:
                if a == "--":
                    end_opts = True
                    i += 1
                    continue
                if a == "--regexp":
                    has_explicit_pattern = True
                    i += 2
                    continue
                if a.startswith("--regexp="):
                    has_explicit_pattern = True
                    i += 1
                    continue
                if a == "--file":
                    has_explicit_pattern = True
                    if i + 1 < len(args):
                        files.append(args[i + 1])
                    i += 2
                    continue
                if a.startswith("--file="):
                    has_explicit_pattern = True
                    files.append(a.split("=", 1)[1])
                    i += 1
                    continue
                if a.startswith("--"):
                    if a in val_flags:
                        i += 2
                    else:
                        i += 1
                    continue
                if a.startswith("-") and len(a) >= 2:
                    consumed_next = False
                    for pos_j, ch in enumerate(a[1:], 1):
                        if ch == "e":
                            has_explicit_pattern = True
                            if pos_j == len(a) - 1:
                                consumed_next = True
                            break
                        if ch == "f":
                            has_explicit_pattern = True
                            if pos_j == len(a) - 1:
                                if i + 1 < len(args):
                                    files.append(args[i + 1])
                                consumed_next = True
                            else:
                                files.append(a[pos_j + 1 :])
                            break
                        if ch in short_val_chars:
                            if pos_j == len(a) - 1:
                                consumed_next = True
                            break
                    i += 2 if consumed_next else 1
                    continue
            pos.append(a)
            i += 1
        files.extend(pos if has_explicit_pattern else pos[1:])
        return files

    if exe in ("sed", "awk", "gawk", "mawk", "nawk", "jq"):
        has_prog_flag = False
        pos = []
        i = 0
        end_opts = False
        two_arg_jq = {"--arg", "--argjson", "--slurpfile", "--rawfile", "--argfile"}
        val_flags = {
            "sed": {"-e", "--expression", "-f", "--file"},
            "awk": {"-F", "-v", "-f", "--file", "-W"},
            "gawk": {"-F", "-v", "-f", "--file", "-W"},
            "mawk": {"-F", "-v", "-f", "-W"},
            "nawk": {"-F", "-v", "-f"},
            "jq": {"-f", "--from-file", "--indent", "-L"},
        }[exe]
        while i < len(args):
            a = args[i]
            if not end_opts:
                if a == "--":
                    end_opts = True
                    i += 1
                    continue
                if exe == "sed" and a == "-i" and i + 1 < len(args) and args[i + 1] == "":
                    i += 2
                    continue
                if exe == "jq" and a in two_arg_jq:
                    if a in ("--slurpfile", "--rawfile", "--argfile") and i + 2 < len(args):
                        files.append(args[i + 2])
                    i += 3
                    continue
                if a in ("-f", "--file", "--from-file"):
                    has_prog_flag = True
                    if i + 1 < len(args):
                        files.append(args[i + 1])
                    i += 2
                    continue
                if exe == "sed" and (a in ("-e", "--expression") or a.startswith("--expression=")):
                    has_prog_flag = True
                    i += 2 if a in ("-e", "--expression") else 1
                    continue
                if a in val_flags:
                    i += 2
                    continue
                if a.startswith("-") and a != "-":
                    i += 1
                    continue
            pos.append(a)
            i += 1
        files.extend(pos if has_prog_flag else pos[1:])
        return files

    return files


def is_harmless_kill(args: list[str]) -> bool:
    """Allow only signal-list (-l/-L) and liveness-probe (-0 / -s 0) invocations of kill."""
    if not args:
        return False
    first = args[0]
    if first in ("-l", "-L", "-0"):
        return True
    if first in ("-s", "-n", "--signal") and len(args) >= 2 and args[1] == "0":
        return True
    return False


def serve_targets_prod(args: list[str], env_vars: dict[str, str]) -> str | None:
    """Return a reason if serve/server.py targets port 8764 or stops a non-temp instance."""
    has_stop = False
    has_prod_port = False
    state_root: str | None = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--stop":
            has_stop = True
        elif a == "--port" and i + 1 < len(args):
            if args[i + 1] == PROD_UI_PORT:
                has_prod_port = True
            i += 2
            continue
        elif a == f"--port={PROD_UI_PORT}":
            has_prod_port = True
        elif a == "--state-root" and i + 1 < len(args):
            state_root = args[i + 1]
            i += 2
            continue
        elif a.startswith("--state-root="):
            state_root = a.split("=", 1)[1]
        i += 1

    if has_prod_port:
        return f"Binding or targeting UI port {PROD_UI_PORT} requires explicit human approval."
    if has_stop:
        if state_root and is_temp_path(state_root):
            return None
        for key in ("GG_TRACKING_STATE_ROOT", "HOME"):
            if key in env_vars and is_temp_path(env_vars[key]):
                return None
        return "Stopping the default UI service instance requires explicit human approval."
    return None


def check_command_tree(cmd: str, depth: int = 0) -> tuple[str | None, str | None]:
    """Return (decision, reason) with 'deny' taking priority over 'ask'."""
    pipelines, nested = parse_shell(cmd, depth=depth)
    ask_hit: tuple[str, str] | None = None

    def record_ask(reason: str) -> None:
        nonlocal ask_hit
        if ask_hit is None:
            ask_hit = ("ask", reason)

    for pipe in pipelines:
        seen_downloader = False
        pipe_mentions_ui_port = any(
            any(UI_PORT_REF_RE.search(tok) for tok in seg["tokens"])
            for seg in pipe
        )
        for c in pipe:
            # 1. Input redirection from sensitive files (< .env, < webhook.env, < key.pem, < tls.key)
            for rf in c["in_redirs"]:
                if is_sensitive_path(rf):
                    return "deny", f"Direct shell read of secret file ({rf}) is blocked."

            exe, args, env_vars, split_cmds = unwrap_command(c["tokens"])
            if split_cmds:
                for scmd in split_cmds:
                    sub_pipes, _ = parse_shell(scmd, depth=depth + 1)
                    if sub_pipes and sub_pipes[0]:
                        sub_exe, _, _, _ = unwrap_command(sub_pipes[0][0]["tokens"])
                        if sub_exe in DOWNLOADERS:
                            seen_downloader = True
                        elif seen_downloader and sub_exe in SHELLS:
                            return "deny", f"Piping curl/wget output into {sub_exe} is blocked."
                    if depth < 3:
                        d, r = check_command_tree(scmd, depth + 1)
                        if d == "deny":
                            return d, r
                        if d == "ask" and r:
                            record_ask(r)
                continue
            if not exe:
                continue

            # 2. curl/wget piped to shell/python
            if exe in DOWNLOADERS:
                seen_downloader = True
            elif seen_downloader and exe in SHELLS:
                return "deny", f"Piping curl/wget output into {exe} is blocked."

            # 2b. Shell reading curl/wget via process/command substitution
            if exe in SHELLS:
                for a in args:
                    if re.search(r"[<$]\(\s*(?:sudo\s+)?(?:curl|wget)\b", a):
                        return "deny", f"Executing curl/wget output via {exe} is blocked."

            # 3. Direct shell reads of .env / webhook.env / *.pem / *.key
            for fpath in extract_reader_files(exe, args):
                if is_sensitive_path(fpath):
                    return "deny", f"Direct shell read of secret file ({fpath}) is blocked."

            # 4. POSIX shell -c "..." recursive check and direct service script execution
            if exe in POSIX_SHELLS and depth < 3:
                idx = 0
                found_c = False
                while idx < len(args):
                    a = args[idx]
                    if a == "--":
                        idx += 1
                        break
                    if a in ("-o", "+o"):
                        idx += 2
                        continue
                    if a == "-c" or (a.startswith("-") and not a.startswith("--") and "c" in a[1:]):
                        found_c = True
                        if idx + 1 < len(args):
                            d, r = check_command_tree(args[idx + 1], depth + 1)
                            if d == "deny":
                                return d, r
                            if d == "ask" and r:
                                record_ask(r)
                        break
                    if a.startswith("-") or a.startswith("+"):
                        idx += 1
                        continue
                    break
                if not found_c and idx < len(args) and os.path.basename(args[idx]) in SERVICE_SCRIPTS:
                    record_ask(f"Running {os.path.basename(args[idx])} modifies LaunchAgent services and requires explicit human approval.")

            # 5. ASK rules
            if exe == "git":
                sub, sub_args = extract_subcommand(args, GIT_GLOBAL_VAL_FLAGS)
                if sub == "push":
                    record_ask("git push requires explicit human approval.")
                elif sub == "reset" and "--hard" in sub_args:
                    record_ask("git reset --hard discards changes and requires explicit human approval.")
                elif sub == "rebase":
                    record_ask("git rebase rewrites history and requires explicit human approval.")
                elif sub == "clean":
                    record_ask("git clean removes untracked files and requires explicit human approval.")
                elif sub == "branch":
                    for sa in sub_args:
                        if sa == "--":
                            break
                        if sa in ("-D", "--force", "-f") or (
                            sa.startswith("-") and not sa.startswith("--") and ("D" in sa[1:] or "f" in sa[1:])
                        ):
                            record_ask("git branch -D/--force requires explicit human approval.")
                            break

            elif exe == "rm":
                for a in args:
                    if a == "--":
                        break
                    if a == "--recursive" or (
                        a.startswith("-") and not a.startswith("--") and ("r" in a[1:] or "R" in a[1:])
                    ):
                        record_ask("Recursive rm requires explicit human approval.")
                        break

            elif exe == "launchctl":
                sub, _ = extract_subcommand(args, set())
                if sub in LAUNCHCTL_MUTATING:
                    record_ask(f"launchctl {sub} modifies LaunchAgent services and requires explicit human approval.")

            elif exe in SERVICE_SCRIPTS:
                record_ask(f"{exe} modifies LaunchAgent services and requires explicit human approval.")

            elif exe == "serve":
                reason = serve_targets_prod(args, env_vars)
                if reason:
                    record_ask(reason)

            elif exe in ("python", "python3"):
                for idx, a in enumerate(args):
                    if a in ("-c", "-m"):
                        break
                    if os.path.basename(a) == "server.py":
                        reason = serve_targets_prod(args[idx + 1 :], env_vars)
                        if reason:
                            record_ask(reason)
                        break

            elif exe in ("pkill", "killall"):
                record_ask(f"{exe} terminates processes and requires explicit human approval.")

            elif exe == "kill":
                if not is_harmless_kill(args):
                    if pipe_mentions_ui_port or any(UI_PORT_REF_RE.search(a) for a in args):
                        record_ask(f"Killing a process on UI port {PROD_UI_PORT} requires explicit human approval.")
                    else:
                        record_ask("Sending a termination signal via kill requires explicit human approval.")

    # Inspect nested command/process substitutions ($(...), `...`, <(...))
    if depth < 3:
        for sub_cmd in nested:
            d, r = check_command_tree(sub_cmd, depth + 1)
            if d == "deny":
                return d, r
            if d == "ask" and r:
                record_ask(r)

    if ask_hit:
        return ask_hit
    return None, None


try:
    raw = sys.stdin.read()
    if not raw or not raw.strip():
        emit()
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        emit()
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        emit()
    tool_name = tool_call.get("name")
    if tool_name and tool_name != "run_command":
        emit()
    args = tool_call.get("args")
    if not isinstance(args, dict):
        emit()
    cmd = args.get("CommandLine")
    if not isinstance(cmd, str) or not cmd.strip():
        emit()
    decision, reason = check_command_tree(cmd)
    emit(decision, reason)
except Exception:
    emit()
PY

python3 -IB -c "$PY_SCRIPT" || printf '{}\n'
exit 0
