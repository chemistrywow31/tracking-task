# LLM Operations Runbook: `tt` Factory CLI & MCP

> **Audience**: Coding & coordinator LLM agents (Claude Code, Codex, Grok Build, Antigravity, multi-agent bots).
> **Rule**: Always operate `tt` through CLI (`tt sync`, `tt sense`, `tt sre`, `tt mem`, `tt mail`, `tt verify-merge`, `tt gc`) or MCP (`tt mcp`). Never curl CSRF-protected UI POST endpoints or mutate SQLite tables with raw SQL.

---

## 0. Onboarding a Workstation or a New Harness

> **Full ordered procedure** (preflight, standalone vs. paired with `F-Team`, `WARN` / `FAIL` triage, acceptance smoke test): [`AGENT-README.md`](../AGENT-README.md). The table below is the command reference it builds on.

| Step | Command | What it does |
|---|---|---|
| **Install** | `./scripts/install-cli --init-config --with-skills --with-hooks --doctor` | Links `tt` + `tt-*` into `~/.local/bin`, writes `0600` config templates only where none exist, then runs the two commands below. |
| **Wire a harness** | `tt onboard install [--harness auto\|all\|claude,codex,gemini,antigravity,grok] [--rules-file <AGENTS.md>] [--dry-run]` | Merges heartbeat hooks (`SessionStart` / `PostToolUse` / `Stop` -> `tt-hook-ping.sh`) and the `tt-hub` MCP entry into the harness configs, and creates the ledger (with heartbeat tables) and hub databases. Adds only what is missing; keeps existing entries; backs up each file it changes; leaves an unparsable file untouched and exits `1`. Idempotent. |
| **Verify** | `tt doctor [--harness ...] [--strict] [--json]` | Read-only check of links, configs, databases and each harness's wiring, plus heartbeat / MCP / `tt sync` self-tests in a temp database. `PASS` / `WARN` (optional piece missing) / `FAIL` (prints `fix:`; exit `1`). |
| **Harness without hooks** | `tt onboard install --harness none --rules-file <rules file>` | Maintains a marker-delimited rules block (the same operating rules as this runbook, in short form). `tt onboard rules` prints it for pasting into a rules or skill file. |

- Where each harness is wired: Claude Code `~/.claude/settings.json` + `~/.claude.json`; Codex `~/.codex/hooks.json` + `~/.codex/config.toml`; Gemini `~/.gemini/config/hooks.json` + `~/.gemini/settings.json`; Antigravity shares the Gemini hooks file, MCP in `~/.gemini/antigravity/mcp_config.json`; Grok `~/.grok/hooks/tt-heartbeat.json` + `~/.grok/config.toml`.
- A heartbeat hook always exits `0`. If the ledger has no heartbeat tables it records nothing and says nothing; `tt doctor` reports that as `db:heartbeat FAIL` and `tt onboard install` (or `tt-track migrate --ai-native`) fixes it.
- Run the installer while the harness is closed when you can: a running harness may rewrite its own config. If a file changes mid-merge, the installer writes nothing and asks you to run it again.

---

## 1. Task Lifecycle Command Sequence

| Stage | Command | Purpose |
|---|---|---|
| **0. Intake check** | `tt sync board [project]` | Inspect all open/queued tasks before dispatching (anti-drop). |
| **1. Register task** | `tt sync add <project> "<title>" --complexity <C0\|C1\|C2\|C3> --state <dispatch\|ready> [--stage <slug>] [--priority 0-3] [--contract <path>] [--after <parent_id>]` | Log work immediately. Chain serial PR slices with `--after` so `tt sense` marks downstream slices `queued`. |
| **1b. Amend a queued task** | `tt sync update <id> [--title "<new title>"] [--append-note "<more requirements>"] [--next "..."] [--wait-for "..."] [--after <parent_id>]` (no state) | In-place edit. The task keeps its state, queue position and stall clocks; the note is appended to the existing history (` ;; ` separator, never overwritten); the event is recorded as `edit`; no auto-relay wake, no dependency unlock. |
| **1c. Split a parent** | `tt sync split <parent_id> "<slice 1>" "<slice 2>" ... [--parallel] [--parent-state waiting\|running\|closed]` | Creates child slices (chained with `--after` by default, independent with `--parallel`). The parent closes by itself when every child is done. Re-running with the same titles creates nothing new. |
| **2. Start work** | `tt sync update <id> <spec\|dev\|test\|running> [--stage <slug>] --runner <agent> --next "<next step>"` | Mark active execution (7-stage shorthands `dispatch`, `spec`, `dev`, `test`, `review`, `deploy`, `done` set `stage=` automatically). |
| **3. Open PR / Review** | `tt sync update <id> review --pr <N> --sha <head_sha> --next "<review status>"` | Bind PR + head SHA for CI/conflict/merge sensing (C3 triggers architect relay). |
| **4. Waiting / Hold** | `tt sync update <id> waiting --wait-for "<reason>" --next "<unblock condition>"` | Use `waiting` or `decision` when awaiting human/external input (`tt sense` never false-alarms these). |
| **5. Verify merge** | `tt verify-merge <repo_path> <merge_sha> [--ref origin/main] [--no-fetch]` | Deterministic first-parent check. Must return `"verified": true` before closing. |
| **6. Safe cleanup** | `tt gc <repo_path> --pr <N> [--delete-remote] [--dry-run]` | Squash-aware cleanup of merged branch & clean worktree (never runs `git worktree prune`). |
| **7. SRE deploy (optional)** | `tt sre dispatch <project> "<summary>" --task-id <id> --sha <merge_sha>` / `tt sre start\|update\|block\|done <id>` | Enqueue outbound webhook wake (`hub-webhook-pusher`) and write back SRE progress locally or via `--remote` to `tt hubd`. |
| **8. Close task** | `tt sync update <id> done --sha <merge_sha> --note "<summary>"` | Closes task and unlocks `--after` downstream slices via 0-token auto-relay. |

**Valid states**: `draft` | `todo`/`ready`/`dispatch`/`triage`/`assign` | `spec`/`dev`/`test`/`deploy`/`sre`/`ship`/`running`/`in-progress` | `review` | `waiting` | `decision`/`needs-you` | `blocked` | `done`/`closed`.
**Dynamic pipelines**: Inspect or apply custom 3–6 stage blueprints via `tt sync pipelines list|validate|apply`.
**Batch seeding**: Pass `--no-wake` on `tt sync add`/`update` during bulk seeding or metadata-only edits.

### Editing a task in place (`tt sync update` without a state)

> **Rule**: When appending requirements to an unstarted/queued task (`waiting`/`ready`/`todo`) on the same topic, prefer `tt-sync update` in-place rather than creating duplicate `tt-sync add` tasks.

- `state` is optional. `tt sync update <id> <state> ...` is a state transition exactly as before; `tt sync update <id> --title/--append-note/...` with no state edits the task where it stands.
- `--append-note` joins the new text to the existing note with ` ;; ` and never drops what is there (it fails instead of truncating once the note would pass 4000 characters). `--note` replaces the note. The two cannot be combined.
- `--append-note` also works together with a state (`tt sync update <id> review --pr 12 --append-note "PR opened"`).
- An in-place edit needs at least one field to change; an empty call is rejected. The state may be written before or after the options.
- It works on any task, started or not. On a closed task it corrects the record and does not reopen it.

---

## 2. 0-Token Sensing & Maintenance

| Operation | Command | Notes |
|---|---|---|
| **Read-only live pulse** | `tt sense --dry-run --no-nudge --json` (or MCP `sense_status`) | Snapshot of `live`, `queued`, `waiting`, `stalled`, `starved`, and `pr_ci`. |
| **Reconcile merged PRs** | `tt sync reconcile [--dry-run]` | Auto-closes open tasks whose configured GitHub PR is already `MERGED`. |
| **Archive stale tasks** | `tt sync archive-stale --older-than-hours 24 [--dry-run]` | Closes abandoned tasks untouched past threshold. |
| **Batch repo GC** | `tt gc <repo_path> --all-merged --clean-orphan-refs --dry-run` | Preview first, then run without `--dry-run`. |

---

## 3. Decision-Before-Ask & Memory Hygiene (`tt mem`)

1. **Always check before asking a human**. Hit counting is on by default: a primary policy match increments `hit_count` and refreshes `last_hit_at` (30s same-query anti-inflation dedupe window), so no flag is needed. Pass `--no-record-hit` or MCP `record_hit: false` for dry-run/read-only inspection:
   ```sh
   tt mem match "<decision question or keywords>" --project <project> --category <arch|test_review|delivery|ui_product|ops_cost|security_redline> --json
   ```
2. **Act strictly on the returned `verdict`**:
   - `AUTO_DECIDE` -> Execute the `recommended_policy` directly; cite its `policy_code` / `id` in your summary.
   - `DECIDE_AND_NOTIFY` -> Proceed without blocking; include a 1-line note stating the rule applied so the human can override later.
   - `MUST_ASK` or `NO_MATCH_OR_CONFLICT` -> Ask the human using a **4-line plain-language decision card**:
     1. **Project**: `<project>`
     2. **Question**: `<one-sentence dilemma, no internal IDs>`
     3. **Options**: `A (Recommended): <tradeoff>` vs `B: <tradeoff>`
     4. **Reuse rule?**: `Apply this choice automatically next time? (Yes / One-off)`
3. **Record or supersede reusable policies** (never store one-off PR status or SHAs here):
   ```sh
   tt mem put --scope <global|project:<p>> --category <cat> --authority <auto_decide|decide_and_notify|must_ask> \
     --topic "<short topic>" --when-trigger "<trigger keywords>" \
     --principle "<core principle>" --default-action "<default action>" --ttl-class <evergreen|seasonal>
   tt mem supersede <old_id> --decision "<updated rule>"
   tt mem stale --days 90 --json
   ```

---

## 4. Cross-Agent Mailbox (`tt mail`) & MCP (`tt mcp`)

- **Send handoff**: `tt mail send --from <me> --to <bot:Lead|remote:host:Lead|cli:agent> --subject "..." --body "..." [--task-id <id>] [--thread-ref <ref>] [--wake]`
- **Receive & receipt**: `tt mail inbox --to <me>` -> `tt mail claim <mail_id> --by <me>` -> `tt mail ack <mail_id> --by <me> --note "<summary>"`
- **Reply / Offline recovery**: `tt mail reply <mail_id> --from <me> --body "..."` | `tt mail flush-offline`
- **MCP (`tt mcp`) 9 tools**: `mem_match`, `mem_search`, `mem_put`, `mem_list`, `mail_send`, `mail_inbox`, `mail_claim`, `mail_ack`, `sense_status`.
- **Self-hosted Hub sync**: `tt hub-sync status|push|pull|sync` (confidential scopes configured in `~/.config/tt/factory.toml` are strictly local-only and blocked with HTTP 403).

---

## 5. Hard Do-Nots

1. **Never** run `git worktree prune`, `git gc --prune`, or `rm -rf` on active worktrees — always use `tt gc`.
2. **Never** mark a task `done` before `tt verify-merge` returns `"verified": true`.
3. **Never** omit `--after <parent_id>` when registering serial PR slices (prevents false `starved` alerts).
4. **Never** store transient PR status, task IDs, or commit SHAs in `tt mem` (put short-lived state in `tt sync`).
5. **Never** send confidential-scope data off-machine or pass API keys, tokens, or secrets into `tt sync`, `tt mem`, or `tt mail`.
6. **Never** register a second task for more requirements on a topic that already has an unstarted task — edit that task in place (`tt sync update <id> --append-note ...`).
7. **Never** hand-edit over a harness's hook or MCP config when `tt onboard install` can merge it, and never treat hooks as working until `tt doctor` says so.

---

## 6. The Eight Factory Mechanisms and Where They Live in `tt`

`tt` pairs with `F-Team` (workflow rules and safety guard). Each mechanism below names the `tt` command that carries it; where the rule itself is owned by `F-Team`, the row says so.

| # | Mechanism | In `tt` | Rule owner |
|---|---|---|---|
| 1 | **Shared decision memory** | `tt mem match` before asking (hit count on by default, `--no-record-hit` to inspect), `tt mem put` / `supersede` / `stale`; MCP `mem_match`, `mem_search`, `mem_put`, `mem_list` | `tt` (store, matching). `F-Team` `f-decide` is the standalone equivalent: its own SQLite store, the same four verdicts, the same default hit counting |
| 2 | **7-station SOP** `dispatch -> spec -> dev -> test -> review -> deploy -> done` | `tt sync add --state dispatch`, `tt sync update <id> <station>`; serial slices wait on `--after <parent_id>` | `tt` (ledger, board, sensing); station definitions shared with `F-Team` |
| 3 | **Complete `tt-` CLI surface** | `tt --help`; reference table in [`PAIRING-WITH-F-TEAM.md`](PAIRING-WITH-F-TEAM.md) §4; `tt doctor` checks the links exist | `tt` |
| 4 | **Model choice by complexity (C0–C3) and quota fallback** | `tt` records the tier and the runner on every task (`--complexity C0..C3`, `--runner <agent>`) and relays a C3 task entering `review` to the architect bot. It does not pick models. | `F-Team` (`AGENTS.md` §2 Complexity Index & PR Review Policy: reviewer never below builder tier; on a quota limit fall back to another high-tier runner) |
| 5 | **Context 40% auto-handoff** | `--contract <path>` on `tt sync add` / `update` stores the pointer to the contract file with the task, so the next session finds it from the board | `F-Team` (`docs/03-workflows.md` §5: contract `active/<project>/<slug>.md`, at most 60 lines) |
| 6 | **Split, chain, edit in place** | `tt sync split`, `--after`, `tt sync update <id> --title/--append-note` (state kept) | `tt` |
| 7 | **Multi-agent dispatch** | Orchestrator track: `tt mail send --to bot:<Role> --wake`, auto-relay from `tt sense`. CLI track: `--to cli:<agent>`, `tt sync update --runner <agent>`. Independent review: `review` station + C3 architect relay. Cross-host: `tt sre dispatch|start|update|block|done`, `tt hubd`, `tt hub-sync` | `tt` (transport, sensing); `F-Team` (role templates) |
| 8 | **Public/private split and workstation checks** | Portable rules only in `AGENTS.md`; personal values in `~/.config/tt/`; `scripts/audit-public --tree --index [--terms <private list outside git>]` and `gitleaks detect --no-git --source . --redact` must both be clean before publishing; `tt doctor` verifies the workstation; `tt gc` never touches a live or dirty worktree | `tt` (audit, doctor); `F-Team` (`f-guard-safety.py` protected roots, `f-verify`) |
