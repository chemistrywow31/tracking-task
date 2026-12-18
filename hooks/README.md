# Direct Runtime Heartbeat Hooks (`tt hook-ping`)

Portable, zero-token, non-blocking heartbeat hooks for standalone `tracking-task` (`tt`) installations (no orchestrator or Hub DB required).

## Quick Setup

1. Put `hooks/tt-hook-ping.sh` on your `PATH` (for example, symlink it to `~/.local/bin/tt-hook-ping.sh`), or set `TT_SRC=/path/to/tt/src` in your shell environment.
2. Merge the matching example template into your coding tool's hook configuration:
   - **Claude Code**: merge `hooks/claude-settings.example.json` into `~/.claude/settings.json`
   - **Gemini / Antigravity**: merge the `"tt-heartbeat"` group from `hooks/gemini-hooks.example.json` into `~/.gemini/config/hooks.json` or `.agents/hooks.json`
   - **Grok CLI**: copy `hooks/grok-hook.example.json` to `~/.grok/hooks/tt-heartbeat.json`
   - **Codex CLI**: merge `hooks/codex-hooks.example.json` into `~/.codex/hooks.json`
   - **Git (optional)**: copy `hooks/git-post-commit.example.sh` to `.git/hooks/post-commit` and `chmod +x`

## Environment Overrides

- `TT_DB_PATH`: explicit path to `tasks.sqlite3` (falls back to `~/.config/tt/local.json`, then `~/.local/state/tt/tasks.sqlite3`; silently exits `0` if missing)
- `TT_PROJECT`: override derived project slug
- `TT_TASK_ID`: associate heartbeats with a specific task ID
- `TT_SRC`: path to `tt/src` when `tt` is not installed in site-packages
- `TT_PYTHON`: Python 3 interpreter binary (defaults to `python3`)

## Safety Guarantees

- Pure Python standard library (`<30ms` target execution, `50ms` SQLite lock ceiling).
- Always exits `0` and swallows all I/O or lock errors so host tools are never blocked.
- High-frequency `tool_use` events are throttled to at most one write per 15 seconds per session; `session_start`, `stop`, and `post_commit` write immediately and trigger UI SSE updates within `0.25s`.
- Emits `{}` (or `{"decision":""}` for `stop`) on stdout for `--runtime gemini` unless `--quiet` is passed; silent on stdout for all other runtimes.
