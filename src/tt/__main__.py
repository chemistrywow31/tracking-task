"""Unified CLI dispatcher for the `tt` AI-native software factory monorepo.

Supports both subcommand invocation (`tt <command> ...`) and hyphenated symlink/script
invocation (`tt-sync`, `tt-sense`, `tt-hook-ping`, `tt-sre`, `tt-verify-merge`, `tt-gc`,
`tt-mem`, `tt-mail`, `tt-mcp`, `tt-hub-mcp`, `tt-hubd`, `tt-hub-sync`, `tt-serve`, `tt-track`,
`tt-onboard`, `tt-doctor`).

Usage:
  tt mem ...           Shared Decision Brain (put, match, search, list, supersede, stale, export-summary)
  tt mail ...          Durable Cross-Agent Mailbox (send, inbox, claim, ack, reply, status, flush-offline)
  tt mcp ...           Stdio JSON-RPC 2.0 MCP server (9 Hub tools; pass --tasks for task-register MCP)
  tt hubd ...          Self-hosted LAN/Tailscale HTTP Hub daemon
  tt hub-sync ...      Bidirectional incremental sync client (status, push, pull, sync)
  tt sync ...          Anti-drop 7-stage task backlog & auto-relay CLI (add, update, split, board, reconcile, archive-stale, sense, pipelines)
  tt sense ...         0-token live worker / PR CI / dependency sensing engine
  tt hook-ping ...     0-token <30ms direct runtime heartbeat hook (claude, gemini, codex, grok, git)
  tt sre ...           Cross-machine SRE dispatch & progress writeback (dispatch, start, update, block, done)
  tt verify-merge ...  Deterministic git first-parent merge verifier
  tt gc ...            Squash-aware safe post-merge worktree & branch garbage collector
  tt onboard ...       Wire harness heartbeat hooks, Hub MCP and rules without overwriting user config (install, doctor, rules)
  tt doctor ...        Verify the install: links, configs, databases, harness wiring, sandboxed self-tests
  tt serve ...         Loopback Web UI & 8-bit Live Studio server
  tt <track-cmd> ...   Core task register commands (migrate, show, add, dispatch, group, metrics, ...)
"""

from __future__ import annotations

import os
import runpy
import sys
from pathlib import Path
from typing import Callable

_HUB_OPS_DISPATCH: dict[str, tuple[str, str]] = {
    "mem": ("tt.hub.mem_cli", "main"),
    "mail": ("tt.hub.mail_cli", "main"),
    "mcp": ("tt.hub.mcp_server", "main"),
    "hub-mcp": ("tt.hub.mcp_server", "main"),
    "hubd": ("tt.hub.hubd", "main"),
    "hub-sync": ("tt.hub.sync_client", "main"),
    "sync": ("tt.ops.sync_cli", "main"),
    "sense": ("tt.ops.sense_cli", "main"),
    "hook-ping": ("tt.ops.hook_ping", "main"),
    "sre": ("tt.ops.sre_cli", "main"),
    "verify-merge": ("tt.ops.verify_merge", "main"),
    "gc": ("tt.ops.gc_cli", "main"),
    "onboard": ("tt.ops.onboard_cli", "main"),
    "doctor": ("tt.ops.onboard_cli", "main_doctor"),
}

_PROG_ALIASES: dict[str, str] = {
    "tt-mem": "mem",
    "tt-mail": "mail",
    "tt-mcp": "mcp",
    "tt-hub-mcp": "hub-mcp",
    "tt-hubd": "hubd",
    "tt-hub-sync": "hub-sync",
    "tt-sync": "sync",
    "tt-sense": "sense",
    "tt-hook-ping": "hook-ping",
    "tt-sre": "sre",
    "tt-verify-merge": "verify-merge",
    "tt-gc": "gc",
    "tt-onboard": "onboard",
    "tt-doctor": "doctor",
    "tt-serve": "serve",
    "tt-track": "track",
}

_HELP_TEXT = """usage: tt <command> [args...]

AI-Native Software Factory Monorepo CLI (pure Python 3.9+ stdlib)

Shared Decision Brain & Cross-Agent Hub:
  mem            Policy & decision store (put, match, search, list, supersede, stale, export-summary)
  mail           Durable cross-agent mailbox (send, inbox, claim, ack, reply, status, flush-offline)
  mcp            Stdio JSON-RPC 2.0 MCP server (9 Hub tools; use --tasks for task-register MCP)
  hubd           Self-hosted LAN/Tailscale HTTP Hub daemon
  hub-sync       Bidirectional incremental Hub sync (status, push, pull, sync)

Factory Operations & 0-Token Sensing:
  sync           Zero-friction 7-stage backlog & auto-relay (add, update, split, board, reconcile, archive-stale, sense, pipelines)
  sense          0-token live worker, PR CI & dependency sensing engine
  hook-ping      0-token <30ms non-blocking runtime heartbeat hook
  sre            Cross-machine SRE dispatch & progress writeback (dispatch, start, update, block, done)
  verify-merge   Deterministic git first-parent merge verifier
  gc             Squash-aware safe post-merge worktree & branch cleanup

Onboarding & Self-Verification:
  onboard        Wire harness heartbeat hooks, Hub MCP and rules (install, doctor, rules); merges, never overwrites
  doctor         Verify links, configs, databases and harness wiring; runs sandboxed self-tests

Web UI & Core Task Register:
  serve          Start the loopback Web UI & 8-bit Live Studio
  track          Forward directly to core task-register CLI (migrate, show, add, group, metrics, ...)

Use --version to print the checkout version.
Run `tt <command> --help` for command-specific options.
"""


def _load_entrypoint(module_name: str, func_name: str) -> Callable[[list[str]], int]:
    mod = __import__(module_name, fromlist=[func_name])
    return getattr(mod, func_name)


def dispatch_subcommand(cmd: str, rest: list[str]) -> int | None:
    """Dispatch Hub/Ops subcommands cleanly; return None if not a Hub/Ops command."""
    if cmd == "mcp" and "--tasks" in rest:
        forwarded = [a for a in rest if a != "--tasks"]
        sys.argv = ["tt", "mcp", *forwarded]
        from . import cli

        cli.run()
        return 0
    spec = _HUB_OPS_DISPATCH.get(cmd)
    if spec is None:
        return None
    fn = _load_entrypoint(spec[0], spec[1])
    return int(fn(rest))


def _resolve_prog_alias(prog_name: str | None) -> str | None:
    if not prog_name:
        return None
    name = Path(prog_name).name.removesuffix(".exe")
    return _PROG_ALIASES.get(name)


def main(argv: list[str] | None = None, *, prog_name: str | None = None) -> int:
    if argv is None:
        args = list(sys.argv[1:])
        effective_prog = prog_name if prog_name is not None else (sys.argv[0] if sys.argv else "")
    else:
        args = list(argv)
        effective_prog = prog_name or ""

    if args == ["--version"]:
        from . import __version__

        print(f"tt {__version__}")
        return 0

    alias_cmd = _resolve_prog_alias(effective_prog)
    if alias_cmd is not None:
        args = [alias_cmd, *args]

    if not args or args[0] in ("-h", "--help", "help"):
        if len(args) >= 2 and args[0] == "help":
            rc = dispatch_subcommand(args[1], ["--help"])
            if rc is not None:
                return rc
        print(_HELP_TEXT, end="")
        return 0

    cmd, rest = args[0], args[1:]
    if cmd == "serve":
        server_py = Path(__file__).resolve().parent / "ui" / "server.py"
        if argv is None and server_py.is_file():
            serve_args = list(rest)
            if not any(flag in serve_args for flag in ("--fixtures", "--stop", "--production", "-h", "--help")):
                serve_args.insert(0, "--production")
            os.execv(sys.executable, [sys.executable, "-IB", str(server_py), *serve_args])
        sys.argv = ["tt serve", *rest]
        runpy.run_module("tt.ui.server", run_name="__main__", alter_sys=False)
        return 0

    if cmd == "track":
        sys.argv = ["tt", *rest]
        from . import cli

        cli.run()
        return 0

    rc = dispatch_subcommand(cmd, rest)
    if rc is not None:
        return rc

    # Fallback to core task-register CLI (100% backward compatible with bin/track)
    sys.argv = ["tt", *args]
    from . import cli

    cli.run()
    return 0


def _subcmd_main(cmd: str) -> Callable[[], int]:
    def _entry() -> int:
        return main(sys.argv[1:], prog_name=f"tt-{cmd}")

    _entry.__name__ = f"main_{cmd.replace('-', '_')}"
    return _entry


main_sync = _subcmd_main("sync")
main_sense = _subcmd_main("sense")
main_hook_ping = _subcmd_main("hook-ping")
main_sre = _subcmd_main("sre")
main_verify_merge = _subcmd_main("verify-merge")
main_gc = _subcmd_main("gc")
main_onboard = _subcmd_main("onboard")
main_doctor = _subcmd_main("doctor")
main_mem = _subcmd_main("mem")
main_mail = _subcmd_main("mail")
main_mcp = _subcmd_main("mcp")
main_hub_mcp = _subcmd_main("hub-mcp")
main_hubd = _subcmd_main("hubd")
main_hub_sync = _subcmd_main("hub-sync")
main_serve = _subcmd_main("serve")
main_track = _subcmd_main("track")


if __name__ == "__main__":
    raise SystemExit(main())
