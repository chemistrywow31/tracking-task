# LLM Operations Runbook: `tt` Factory CLI & MCP

> **Audience**: Coding & coordinator LLM agents (Claude Code, Codex, Grok Build, Antigravity, multi-agent bots).
> **Rule**: Always operate `tt` through CLI (`tt sync`, `tt sense`, `tt sre`, `tt mem`, `tt mail`, `tt verify-merge`, `tt gc`) or MCP (`tt mcp`). Never curl CSRF-protected UI POST endpoints or mutate SQLite tables with raw SQL.

---

## 1. Task Lifecycle Command Sequence

| Stage | Command | Purpose |
|---|---|---|
| **0. Intake check** | `tt sync board [project]` | Inspect all open/queued tasks before dispatching (anti-drop). |
| **1. Register task** | `tt sync add <project> "<title>" --complexity <C0\|C1\|C2\|C3> --state <dispatch\|ready> [--stage <slug>] [--priority 0-3] [--contract <path>] [--after <parent_id>]` | Log work immediately. Chain serial PR slices with `--after` so `tt sense` marks downstream slices `queued`. |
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

1. **Always check before asking a human**:
   ```sh
   tt mem match "<decision question or keywords>" --project <project> --category <arch|test_review|delivery|ui_product|ops_cost|security_redline> --record-hit --json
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
