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

> **Restate ambiguous requirements**: Never block immediate anti-drop logging (`tt sync add` / `tt sync split`), `AUTO_DECIDE` execution, or `spec`/`dev` handoff; only when a requirement is genuinely ambiguous (skip clear single-step fixes and work already covered by an `AUTO_DECIDE` policy), briefly restate the understood goal and root problem in 1–2 plain sentences before scoping or editing code (or record it in the task note/contract when no interactive channel exists).

| Stage | Command | Purpose |
|---|---|---|
| **0. Intake check** | `tt sync board [project]` | Inspect all open/queued tasks before dispatching (anti-drop). |
| **1. Register task** | `tt sync add <project> "<title>" --complexity <C0\|C1\|C2\|C3> --state <dispatch\|ready> [--stage <slug>] [--priority 0-3] [--contract <path>] [--after <parent_id>]` | Log work immediately. Chain serial PR slices with `--after` so `tt sense` marks downstream slices `queued`. |
| **1b. Amend a queued task** | `tt sync update <id> [--title "<new title>"] [--append-note "<more requirements>"] [--next "..."] [--wait-for "..."] [--after <parent_id>]` (no state) | In-place edit. The task keeps its state, queue position and stall clocks; the note is appended to the existing history (` ;; ` separator, never overwritten); the event is recorded as `edit`; no auto-relay wake, no dependency unlock. |
| **1c. Split a parent** | `tt sync split <parent_id> "<slice 1>" "<slice 2>" ... [--parallel] [--parent-state waiting\|running\|closed]` | Creates child slices (chained with `--after` by default, independent with `--parallel`). The parent closes by itself when every child is done. Re-running with the same titles creates nothing new. |
| **2. Start work** | `tt sync update <id> <spec\|dev\|test\|running> [--stage <slug>] --runner <agent> --next "<next step>"` | Mark active execution only while an agent/worker is actively working (7-stage shorthands `dispatch`, `spec`, `dev`, `test`, `review`, `deploy`, `done` set `stage=` automatically). |
| **3. Open PR / Review** | `tt sync update <id> review --pr <N> --sha <head_sha> --next "<review status>"` | Bind PR + head SHA for CI/conflict/merge sensing (C3 triggers architect relay). |
| **4. Waiting / Hold** | `tt sync update <id> waiting --wait-for "<reason>" --next "<unblock condition>"` | Use `waiting` when work is done and awaiting owner trial/review, external reply, or a schedule (releases the project slot so `project_busy` does not block other ready tasks; `tt sense` never false-alarms `waiting`). |
| **4b. Decision card** | `tt sync update <id> decision --question "<plain question>" --reason "<background & status>" --option "A::pros & cons" --option "B::pros & cons" --recommend "A" [--fallback "<default action>"] [--detail-file "<path>"]` | Use `decision` when owner approval is required to continue: attaches a plain-language 5-element decision card so the Boss Command Deck renders one-click approval choices instead of raw status text. Also accepted on `tt sync add --state decision` (omitting `--state` with `--question`/`--option` defaults to `decision`). Leaving `decision` for any other state automatically retires unanswered `open` decision cards (`skipped`). |
| **5. Verify merge** | `tt verify-merge <repo_path> <merge_sha> [--ref origin/main] [--no-fetch]` | Deterministic first-parent check. Must return `"verified": true` before closing. |
| **6. Safe cleanup** | `tt gc <repo_path> --pr <N> [--delete-remote] [--dry-run]` | Squash-aware cleanup of merged branch & clean worktree (never runs `git worktree prune`). |
| **7. SRE deploy (optional)** | `tt sre dispatch <project> "<summary>" --task-id <id> --sha <merge_sha>` / `tt sre start\|update\|block\|done <id>` | Enqueue outbound webhook wake (`hub-webhook-pusher`) and write back SRE progress locally or via `--remote` to `tt hubd`. |
| **8. Close task** | `tt sync update <id> done --sha <merge_sha> --note "<summary>"` | Closes task and unlocks `--after` downstream slices via 0-token auto-relay. |

**Valid states**: `draft` | `todo`/`ready`/`dispatch`/`triage`/`assign` | `spec`/`dev`/`test`/`deploy`/`sre`/`ship`/`running`/`in-progress` | `review` | `waiting` | `decision`/`needs-you` | `blocked` | `done`/`closed`.
**Dynamic pipelines**: Inspect or apply custom 3–8 stage blueprints via `tt sync pipelines list|validate|apply`.
- Standalone interactive authoring (5-question interview, no `F-Team` required): [`skills/pipeline-builder/SKILL.md`](../skills/pipeline-builder/SKILL.md).
- Blueprint store: `~/.config/tt/pipelines.json` (writes trigger instant SSE hot-reload on the Live Studio board).
**Batch seeding**: Pass `--no-wake` on `tt sync add`/`update` during bulk seeding or metadata-only edits.

### Model settings and worker receipts

Use the same ledger and configuration directory on the sender and receiver. Check the current settings before editing.

| Operation | Example |
|---|---|
| Read the global document and its integer revision | `tt sync models show --json` |
| Resolve the task, its revision and launch arguments | `tt sync models resolve <id> --json` |
| Preview a particular station | `tt sync models resolve <id> --stage review --json` |
| Set a global default and ordered fallback | `tt sync models set-global --runner worker-a --model model-a --effort high --fallback '[{"runner":"worker-b","model":"model-b","effort":"medium"}]' --expected-revision 0 --request-id initial-write` |
| Override one station for this task | `tt sync models set-task <id> --stage review --model model-c --effort high` |
| Disable inherited fallback across the task | `tt sync models set-task <id> --fallback '[]'` |
| Restore inheritance, including tasks with old manual SQLite routes | `tt sync models reset-task <id>` |
| Report a confirmed fallback | `tt sync models receipt <id> --status fallback_used --config-revision <revision> --stage review --runner worker-b --model model-b --effort medium --reason runner_unavailable` |

A setting without a stage changes the default. Stage-specific fields take precedence within each layer. Use `--config-json` on either setter to replace a whole document. The task document uses `mode="override"` and optional `default` and `stages` objects. Reset writes an explicit inherit marker. Existing locked claims retain their original snapshot.

For concurrent writers, pass the integer `--expected-revision` and a fresh `--request-id`. Retry the identical request with the same values. Global settings and each task have separate revisions. Task receipts advance the task revision. On conflict, re-read before editing. The opaque `effective_model_config.config_revision` identifies the launch choice and goes in `--config-revision`.

1. Read the final `TT_MODEL_V1` JSON line in a dispatch. Office CLI relays supply it in `TT_MODEL_CONTEXT`, and webhooks use `model_context`. Direct API routes keep their configured provider and model.
2. Resolve the actual task again and check the revision and stage against the dispatch. A compact message can omit the fallback list. On mismatch, refresh the assignment before launching. Stop if `dispatchable` is false.
3. Pass the concrete `launch_hints.argv` as separate arguments to a trusted adapter, then try `launch_hints.fallback` in order if needed. Never evaluate the message as shell code or pass `auto` or `default` as a model identifier.
4. A handoff alone can only be reported as `dispatched`. Report `adopted` or `fallback_used` with the actual runner, model and effort only after confirmation. If no candidate works, report `unsupported` with a short reason code and seek manual handling.

Back up both external settings files alongside the ledger. The directory is `TT_CONFIG_DIR`, then `$TT_STATE_ROOT/config` for non-default isolated state roots (under the default managed `TT_STATE_ROOT` `~/.local/state/tt`, UI and CLI still share `~/.config/tt/`; under `TT_TEST_SANDBOX=1` without explicit overrides, both isolate under `~/.local/state/tt/sandbox-config`), then `~/.config/tt`. The global file is `models.json`. The sibling task override file keys entries by canonical database path, so moving the database changes its identity. Repair malformed files before saving.


### Editing a task in place (`tt sync update` without a state)

> **Rule**: When appending requirements to an unstarted/queued task (`waiting`/`ready`/`todo`) on the same topic, prefer `tt-sync update` in-place rather than creating duplicate `tt-sync add` tasks.

- `state` is optional. `tt sync update <id> <state> ...` is a state transition exactly as before; `tt sync update <id> --title/--append-note/...` with no state edits the task where it stands.
- `--append-note` joins the new text to the existing note with ` ;; ` and never drops what is there (it fails instead of truncating once the note would pass 4000 characters). `--note` replaces the note. The two cannot be combined.
- `--append-note` also works together with a state (`tt sync update <id> review --pr 12 --append-note "PR opened"`).
- An in-place edit needs at least one field to change; an empty call is rejected. The state may be written before or after the options.
- It works on any task, started or not. On a closed task it corrects the record and does not reopen it.

### Conditional updates and event replay

```sh
tt sync capabilities --json
tt sync board demo --all --task T1 --json
tt sync events --since 16 --task T1 --project demo --limit 50 --json
tt sync update T1 --append-note "phase complete" --expect-rev 6 --expect-cursor 16 --idempotency-key bind1.e1 --origin adapter-a --causation-id e1 --no-wake --json
```

1. Check that the executable reports `contract_version=1` with all five capabilities enabled. This probe opens no configuration or ledger. On a standard ledger, `board` initializes the database if needed and applies migration 007 with a backup. Historical task events are ordered by their stored row order. Bare `track migrate` still reports only 001 and 002. A foreign board with a null `high_water_mark` cannot sync. Neither `events` nor a conditional or JSON update creates or upgrades a database.
2. Read `rev`, `paused` and the ledger-wide `high_water_mark` from **one board snapshot**. Include `--all` for closed tasks. Project and task filters intersect. Only a single-task query includes decision `cards` with id, rev and status. For a persisted stage, read `stage` in `handoff_ref`. The display stage may reflect live activity. Neither a card change nor a caller-supplied origin proves who approved an action.
3. Start a new subscription at the snapshot water mark. For an existing subscription, keep its saved cursor and identical filters. Read strictly after `--since` in cursor order, with a page size of 1–500 (default 100). Save `next_cursor` only after processing the entire page. With `has_more=true` it names the last returned event. Otherwise it advances to the global water mark, even for an empty filtered page. Gaps are valid. Deduplicate by ledger and `event_key` (`te1:<cursor>`). A null event `rev` means the final revision is unknown. Re-read the board after catching up because some changes produce no event.
4. Before writing, reconcile events through the snapshot water mark. Pass that mark and its matching task revision together. The revision catches edits and the cursor catches newer events on this task, including UI pauses. Other tasks can advance the global mark without blocking the write. Re-read on a conflict and resolve differences before retrying. Rebuild the baseline when replacing or restoring the ledger.
5. Any new update flag or `--json` selects a commit receipt. Supply a unique ledger-wide key to retry the same request after a lost response. The key, origin and causation ID each accept 1–128 printable characters after trimming. Keep the original conditions and wake intent. A retry returns the original task summary, revision and event key with `replayed=true`, without a second edit or relay. The receipt covers the database commit only. Use `--no-wake` for external synchronization.

Success exits 0. Machine-readable refusals carry `error.code` on stdout. Exit 5 covers `rev_conflict`, `cursor_conflict`, `idempotency_conflict` and `cursor_ahead` (check the ledger and snapshot). Exit 2 covers `invalid_input`, `missing`, `migration_required` and `integrity_error`. Argument syntax errors still print usage on stderr. If no receipt arrives, reconcile before sending another write.

---

## 2. 0-Token Sensing & Maintenance

| Operation | Command | Notes |
|---|---|---|
| **Read-only live pulse** | `tt sense --dry-run --no-nudge --no-gh --no-sync [--json]` (or MCP `sense_status`) | Preview `live`, `queued`, `waiting`, `stalled`, `starved`, and `pr_ci`; `--no-nudge` alone still syncs/writes state, and `--dry-run` may still probe runner activity (not an OS offline sandbox). |
| **Reconcile merged PRs** | `tt sync reconcile [--dry-run]` | Auto-closes open tasks whose configured GitHub PR is already `MERGED`. |
| **Archive stale tasks** | `tt sync archive-stale --older-than-hours 24 [--dry-run]` | Selects solely by open status and idle age — does **not** verify delivery or exclude all waiting/decision tasks; **never** use as a 30-day verified-artifact auto-archive. |
| **Batch repo GC** | `tt gc <repo_path> --all-merged --clean-orphan-refs --dry-run` | Preview first, then run without `--dry-run`. |

**Single-call `--no-wake`**: Applies only to that command (suited for batch seeding; stateless in-place edits never wake anyway). On `done` or C3 `review`, it skips immediate unlock relays or review notifications — **not** a global cost-saving switch.

---

## 3. Decision-Before-Ask & Memory Hygiene (`tt mem`)

1. **Always check before asking a human**. Hit counting is on by default: a primary policy match increments `hit_count` and refreshes `last_hit_at` (30s same-query anti-inflation dedupe window), so no flag is needed. Pass `--no-record-hit` or MCP `record_hit: false` for dry-run/read-only inspection:
   ```sh
   tt mem match "<decision question or keywords>" --project <project> --category <arch|test_review|delivery|ui_product|ops_cost|security_redline> --json
   ```
2. **Act strictly on the returned `verdict`**:
   - `AUTO_DECIDE` -> Execute the `recommended_policy` directly; cite its `policy_code` / `id` in your summary.
   - `DECIDE_AND_NOTIFY` -> Proceed without blocking; include a 1-line note stating the rule applied so the human can override later.
   - `MUST_ASK` or `NO_MATCH_OR_CONFLICT` -> Ask the human using the **5-Element Plain-Language Complete-Context Decision Card** (zero bare IDs such as `PR-3`, `T-12`, or `item #7` without plain-language explanation; readable in 15 seconds):
     1. **Project & Original Goal**: Name the project in plain language and briefly restate what user demand / goal this work belongs to (never assume the human remembers yesterday's task code).
     2. **Current Progress & What Happened**: Summarize what is already done, what checks ran, and what specific blocker or trade-off just appeared.
     3. **Core Decision Question**: State the exact decision needed in one clear, conversational sentence.
     4. **Options, Tradeoffs & Recommendation**: List concrete options (`Label::Pros, cons, risk, and scope`), explicitly mark the recommended choice with why, and state the safe default fallback if unanswered.
     5. **Reuse Rule?**: State whether this is a one-off decision or should be saved as a reusable rule via `tt mem put`.

   **Bad vs. Good Decision Card**:
   - **Bad** (bare codes, missing context, no tradeoffs):
     - Question: `Proceed with PR-3 or fallback?`
     - Options: `A` / `B`
   - **Good** (plain language, full 5-element context, clear tradeoffs & recommendation):
     ```sh
     tt-sync update <id> decision \
       --reason "專案：API 閘道服務（原始需求：高流量列表分頁穩定化）。已完成壓測與單元測試，目前列表超過 10 萬筆時 Offset 分頁會出現跳頁與慢查詢。本次生效範圍：僅套用本服務此次改版；若核准 Cursor 分頁，將以 tt mem put 記成專案預設規則。" \
       --question "列表查詢端點要改用 Cursor 分頁，還是先維持 Offset 分頁並加上限？" \
       --option "改用 Cursor 分頁::大資料集效能穩定、不會跳頁；需同步更新前端翻頁元件（多半天工時）" \
       --option "維持 Offset 並限 500 頁::改動最小今天可上線；深頁查詢仍較慢且即時新增時可能重複" \
       --recommend "改用 Cursor 分頁" \
       --fallback "暫緩合併，等待確認" \
       --detail-file "docs/pagination-tradeoffs.md"
     ```
     *(When registering a new task instead of updating an existing one, remember to edit unstarted queued tasks in place with `tt-sync update <id> --append-note "..."` rather than duplicating via `tt-sync add`.)*
3. **Record or supersede reusable policies** (never store one-off PR status or SHAs here):
   ```sh
   tt mem put --scope <global|project:<p>> --category <cat> --authority <auto_decide|decide_and_notify|must_ask> \
     --topic "<short topic>" --when-trigger "<trigger keywords>" \
     --principle "<core principle>" --default-action "<default action>" --ttl-class <evergreen|seasonal>
   tt mem supersede <old_id> --decision "<updated rule>"
   tt mem stale --days 90 --json
   ```
   - **High-SNR admission gate** (store in `tt mem` only if at least one holds; otherwise drop as noise):
     high information value (without it an agent would likely get it wrong), high recurrence frequency, or high impact (getting it wrong causes severe damage or heavy rework).
   - **Explicit corrections outrank inference**: never save uncertain model guesses as permanent facts; when a human corrects an existing rule, replace it directly with `tt mem supersede`.
   - **Verify stored facts against live sources**: before acting on an older memory hit, check stored implementation or config facts (paths, symbols, current settings) against the live repo and config, while preserving confirmed policies and `must_ask` safety red lines so current code or config never silently overrides policy.

---

## 4. Cross-Agent Mailbox (`tt mail`) & MCP (`tt mcp`)

- **Send handoff**: `tt mail send --from <me> --to <bot:Coordinator|remote:host:OpsLead|cli:agent> --subject "..." --body "..." [--task-id <id>] [--thread-ref <ref>] [--wake]`
- **Receive & receipt**: `tt mail inbox --to <me>` -> `tt mail claim <mail_id> --by <me>` -> `tt mail ack <mail_id> --by <me> --note "<summary>"`
- **Short-pointer workflow** (assumes `T1` exists, both sides share a workspace root with resolvable paths, and `<mail_id>` is replaced with the actual mail ID):
  ```sh
  tt mail send --from cli:lead --to cli:worker --subject "Check export" --task-id T1 --contract "active/demo/export.md" --body "Check date column only and report diffs."
  tt mail inbox --to cli:worker --status pending --limit 5              # headers only for picking; a small limit does not mean remaining mail is handled
  tt mail status "<mail_id>" --json                                     # read one message's full pointers without claiming (skip straight to claim --json if already taking it)
  tt mail claim "<mail_id>" --by cli:worker --json                      # claim to work; never treat claimed as done
  tt mail ack "<mail_id>" --by cli:worker --note "Diffs logged in contract"  # ack only after scoped work and results are recorded
  ```
- **Body & boundary rules**: `--body-file` stores the full UTF-8 file in the message body and returns it in CLI `--json` and MCP `mail_inbox` lists (convenient input, does not save body size) — put long specs in `--contract` and keep `--body` to a one-line scoped action. Report back if a contract file is unreadable, continue follow-ups on the same thread, and omit `--wake` unless needed. Human decision cards (§3) still carry full plain-language background, tradeoffs, and options — never replace them with bare paths.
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
