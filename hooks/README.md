# Direct Runtime Heartbeat Hooks (`tt hook-ping`)

Portable, zero-token, non-blocking heartbeat hooks for standalone `tracking-task` (`tt`) installations (no orchestrator or Hub DB required).

## Quick Setup (one command)

```sh
./scripts/install-cli --with-hooks --doctor      # or, once the CLIs are linked: tt onboard install && tt doctor
```

`tt onboard install` merges the templates below into the harnesses it finds (`--harness auto`, the default), or the ones you name (`--harness claude,codex,gemini,antigravity,grok` / `all`):

- It adds only the heartbeat entries that are missing. Existing hooks, settings and MCP servers stay as they are; an event that already runs `tt-hook-ping` is not added again.
- Every file it changes is copied to `<file>.bak-tt-onboard-<timestamp>` first and replaced atomically. A file that is not valid JSON/TOML is reported and left untouched (exit `1`). That includes a TOML file: nothing is appended to a file that cannot be read. On Python older than 3.11 only a subset of TOML can be read (no `[[array of tables]]`, multi-line strings or dates); a config outside that subset is left untouched the same way, and the message says to re-run with Python 3.11+ or add the `[mcp_servers.tt-hub]` table by hand.
- Running it again changes nothing. `--dry-run` shows what would change. `--no-mcp` / `--no-hooks` / `--no-db` skip a part.
- It creates the ledger and its heartbeat tables (see "Heartbeat tables" below).
- One heartbeat per event, whoever installs first: an event already delivered by another hook is treated as wired and not added again. That covers a `tt-hook-ping` entry in any other hook file the harness loads (Grok: every `~/.grok/hooks/*.json` drop-in and a legacy `~/.grok/hooks.json`) and the paired F-Team lifecycle hook (`f-hook-lifecycle`), which forwards `SessionStart` / `PostToolUse` / `Stop` to `tt-hook-ping` unless it carries `--no-heartbeat-forward`.
- `--harness none` touches no harness config at all (use it with `--rules-file`, or to create only the databases).
- `tt doctor` then checks each harness has its lifecycle and supported wait events wired to commands that exist, and fires a real heartbeat into a temp database.

## Manual Setup

1. Put `hooks/tt-hook-ping.sh` on your `PATH` (for example, symlink it to `~/.local/bin/tt-hook-ping.sh`), or set `TT_SRC=/path/to/tt/src` in your shell environment.
2. Merge the matching example template into your coding tool's hook configuration:
   - **Claude Code**: merge `hooks/claude-settings.example.json` into `~/.claude/settings.json`
   - **Gemini / Antigravity**: merge the `"tt-heartbeat"` group from `hooks/gemini-hooks.example.json` into `~/.gemini/config/hooks.json` or `.agents/hooks.json`
   - **Grok CLI**: copy `hooks/grok-hook.example.json` to `~/.grok/hooks/tt-heartbeat.json`
   - **Codex CLI**: merge `hooks/codex-hooks.example.json` into `~/.codex/hooks.json`
   - **Git (optional)**: copy `hooks/git-post-commit.example.sh` to `.git/hooks/post-commit` and `chmod +x`
3. Create the heartbeat tables once: `tt-track migrate --ai-native` (see below).

## Heartbeat Tables

Heartbeats are stored in `harness_session` and `hook_delivery`, which come from the additive migration `005_ai_native_harness`. A ledger created by `tt-sync` alone does not have them, and the hook then exits `0` without recording anything — hooks look wired, the Live Studio stays still. `tt onboard install` applies the migration (the ledger is backed up to `<state>/backup/` first); `tt-track migrate --ai-native` does the same by hand. `tt doctor` reports the gap as `db:heartbeat`.

A heartbeat always writes a `hook_delivery` row. It writes a `harness_session` row when it can attach to a task: the one named by `--task-id` / `TT_TASK_ID`, or the project's most recent `running` / `review` task.

## Owner approvals and questions

The web UI reads `GET /api/office/blocked-asks`. The same queue appears above the views, on the Office command deck’s **待批准** tab, and in the corresponding project NPC’s dialogue. The owner can answer runner items, available decision gates and ledger questions. Task replies are recorded and relayed if configured. A reply never changes task state or releases a protected gate.

| Hook source | Evidence of a prompt | Limits and recovery |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/hooks) | `PermissionRequest`, `PreToolUse` for `AskUserQuestion`, `Elicitation`, typed `Notification` | A second notification refreshes the same wait. Tool completion/failure, elicitation result, interruption, new prompt, stop or session end clear it. |
| [Codex](https://developers.openai.com/codex/hooks/) | `PermissionRequest` and a narrow `PreToolUse` matcher for `request_user_input` | Internal input dialogs may never emit a tool event. Interrupt, session end, stop, new prompt and tool completion clear a wait. Check hook trust on the installed version. |
| [Grok CLI](https://docs.grok.com/build/features/hooks) | `Notification` with a recognized type or `PreToolUse` for `ask_user_question` / `AskUserQuestion` | No assumed permission-request hook. Untyped notifications and free text are ignored. Failed tools, cancelled turns and session end also clear a wait. |
| [Antigravity](https://antigravity.google/docs/hooks/) | The named group uses `PreInvocation`, `PostToolUse` and `Stop` for liveness | No documented native permission-wait signal. A tool about to run is insufficient evidence. The shared template targets the Antigravity hook format, not standalone Gemini CLI’s distinct settings format. |

When hooks cannot see a dialog, a runner can still report `worktree ps --agent-wait`, a live terminal or structured-host wait. For a standalone integration with a definite prompt signal, call `tt-hook-ping.sh --runtime custom --event wait_permission --session-id ID` (also `wait_question`, `wait_input`) and report `tool_use` or `stop` with the same ID on resumption. The UI never infers a wait from inactivity. `notification_type` / `notificationType` values `permission_prompt` and `elicitation_dialog` open waits. `idle_prompt` closes one.

The existing delivery table holds the wait type, tool identifier, optional process id and a pane fingerprint. Hook prompts and command arguments are never stored. A dead process removes the hint at the next read. Without a reliable process, hints expire after two hours (one day with a live process). Set `TT_AGENT_PID` or `TT_PANE_KEY` when a launcher hides the native identity. Matching by worktree and harness alone is best effort when a pane is unavailable.

Only the user can approve a terminal prompt. **定位終端機** requests a terminal switch without sending input. **清除過期提示** dismisses the current CLI hint only. SSE drives ledger changes. Visible pages also poll every four seconds for exits and runner changes, with a shared 12-second runner cache. The refresh button bypasses this cache. A runner without a bound run may not expose decision gates.

## Harnesses Without Hooks

`tt onboard install --harness none --rules-file <AGENTS.md|CLAUDE.md|...>` keeps a marker-delimited block of the operating rules in that file (it replaces only its own block; the rest of the file is untouched). `tt onboard rules` prints the block for pasting into a rules or skill file.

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
