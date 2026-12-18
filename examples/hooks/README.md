# Open-Source Harness Hook Templates

These templates wire mainstream coding harnesses to `tt hook <harness> <event>` using the zero-daemon `hook_cli` transport.

> Note: Ensure `tt` is on your `PATH` (for example, symlink `bin/track` to `~/.local/bin/tt`), or replace `tt` with the path to `bin/track`.

## Included Templates

- `claude-code.settings.json`: Claude Code hooks (`SessionStart`, `Stop`, `SubagentStop`, `Notification`, `SessionEnd`) plus a thin `PreToolUse` exit-2 guardrail reference.
- `codex.config.toml`: OpenAI Codex CLI `notify` command plus thin `.codex/rules` execpolicy reference.
- `agy.hooks.json`: Antigravity `.agents/hooks.json` lifecycle hooks plus thin allow/ask/deny guardrail reference.
- `gemini-cli.settings.json`: Gemini CLI hooks (`SessionStart`, `AfterAgent`, `Notification`, `SessionEnd`).
- `opencode.plugin.mjs`: OpenCode plugin forwarding `session.idle` and `session.error` via `execFileSync` (strict argv array, no shell).
- `grok.config.toml`: Thin Grok CLI `ask` guardrail policy example.

## Architecture Principles

1. **Common Rule & Skill Projection**: Keep shared instructions in `AGENTS.md` and `.agents/skills/<name>/SKILL.md` (Claude Code maps to `CLAUDE.md` and `.claude/skills/` by reference without duplicating files or hardbinding models/efforts).
2. **Thin Stateless Guardrails**: Keep safety checks in each harness's native thin policy layer (`.agents/hooks.json`, Claude Code settings/exit-2 hook, Codex execpolicy, Grok `config.toml` `ask`) with `allow | ask | deny` semantics only—no `.worklog/` directories or phrase lockers.
3. **Explicit Verification Contracts**: Report skipped checks explicitly in `not_run` and separate blocking `high` findings from non-blocking `advisory` findings.
4. **No Credentials in Config**: Never place API keys, tokens, or webhook secrets in `harnesses.json` or hook files. Keep secrets strictly in dedicated `0600` files referenced by environment variables.
