# Project Onboarding Guide — From First Install to First Shipped Slice

> **Install & verify first**: If `tt` is not yet installed and passing `tt doctor --strict`, start at [`AGENT-README.md`](../AGENT-README.md).
> **Two-repo reference**: For the complete architecture diagram, hook snippets, and self-hosted Hub setup with `F-Team`, see [`docs/PAIRING-WITH-F-TEAM.md`](PAIRING-WITH-F-TEAM.md).
> **`F-Team` zero-barrier guide**: For Pattern B `AGENTS.md` / `CLAUDE.md`, Flow A vs. Flow B repo bootstrap, the 7-stage model-tier matrix, and 4-runner `ship-review` / `grill-me` commands, see [`F-Team` `docs/GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md).

---

## 1. Clean Boundary: `F-Team` vs. `tracking-task` (`tt`)

`F-Team` and `tt` have zero duplicate ownership. Each side owns one layer:

| Layer / Artifact | Owned by `F-Team` | Owned by `tracking-task` (`tt`) |
|---|---|---|
| **Onboarding & Workflow Rules** | [`docs/GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md), Pattern B `AGENTS.md` / `CLAUDE.md`, C0–C3 gates | [`docs/PROJECT-ONBOARDING.md`](PROJECT-ONBOARDING.md), [`AGENT-README.md`](../AGENT-README.md) |
| **Safety & Quality Gates** | L1 `f-guard-safety.py`, L2 `f-pre-commit` / `f-check`, `f-ship-preflight` | Loopback Web UI CSRF/Host guard, confidential HTTP 403 block, `scripts/audit-public` |
| **Portable Skills** | `factory-setup-doctor` (single source of truth; zero copy in `tt`), `task-loop`, `grill-me`, `ship-review`, `product-discovery` | Canonical [`skills/pipeline-builder/SKILL.md`](../skills/pipeline-builder/SKILL.md) (3–8 stage Schema v1 blueprints) |
| **Bot Templates** | Dr. Egg [`BOT-SOUL-TEMPLATE.md`](https://github.com/chemistrywow31/F-Team/blob/main/templates/orca-bots/BOT-SOUL-TEMPLATE.md) and 6-role roster | Project routing targets in `~/.config/tt/factory.toml` |
| **Live Control Plane** | Standalone CLI fallback (`f-task-sync`, `f-decide`, `f-notify`) | `~/.config/tt/factory.toml`, `tt-sync` ledger & `split`, `tt-serve` (`127.0.0.1:8764` Kanban / 8-bit Live Studio / Office World), 0-token `tt-sense`, `tt-mem` / `tt-mail` / `tt-mcp`, hot-reloaded `~/.config/tt/pipelines.json` |

---

## 2. Register a Project in `~/.config/tt/factory.toml`

All project mappings and routing stay outside Git in `~/.config/tt/factory.toml` (template: [`examples/factory.toml.example`](../examples/factory.toml.example)). Enforce owner-only permissions on your machine-local configs (`tt.paths` enforces `0600` on `~/.config/tt/local.json`):

```bash
chmod 600 "$HOME/.config/tt/factory.toml" "$HOME/.config/tt/local.json"
```

Add `[defaults]` and one `[projects.<slug>]` block per repository:

```toml
# ~/.config/tt/factory.toml (chmod 600 — never commit to Git)
[defaults]
owner_bot = "bot:ProjectLead"
architect_bot = "bot:Architect"
escalation_bot = "bot:Coordinator"

[projects.my-web-app]
repo = "acme-dev/my-web-app"
owner_bot = "bot:WebLead"
aliases = ["webapp", "web"]
confidential = false

[projects.private-finance-app]
repo = "acme-dev/private-finance-app"
owner_bot = "bot:FinanceLead"
aliases = ["finance", "fin-app"]
confidential = true
redline_note = "Confidential project: keep all work local-only; do not auto-push, auto-merge, or sync off-machine."

[confidential]
scopes = ["confidential", "project:private-finance-app"]
blocked_agents = ["bot:FinanceLead"]
blocked_markers = ["private-finance-app", "fin-app"]
```

- **Mode A / Mode B (no Orca bots)**: `owner_bot` can stay a concrete logical label (such as `"bot:ProjectLead"` or `"bot:Coordinator"`); `tt-sync`, `tt-serve`, and `tt-sense` work identically without Orca.
- **Confidential / local-only projects (`confidential = true`)**: never push to any remote, never sync off-machine (enforced with HTTP 403 by `tt hubd` / `tt hub-sync`), and pair with `F-Team`'s `f-ship-preflight --local-only` and `ship-review --local-only` (zero network, zero `gh`, zero push).

---

## 3. First Task, In-Place Amendments, Vertical Slicing & Close Loop

### Step 1 — Inspect the Board & Register the Root Task

```bash
tt-sync board my-web-app
ROOT_ID="$(tt-sync add my-web-app "Healthcheck endpoint rollout" --stage spec --complexity C2 | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
```

### Step 2 — Amend Unstarted Tasks In Place (Never Duplicate `add`)

When extra requirements arrive for a task that has not started (`waiting`, `ready`, or `todo`) on the same topic, omit the state argument to edit it in place without waking anyone or resetting queue order:

```bash
tt-sync update "$ROOT_ID" --append-note "Also include schema version in JSON response"
```

### Step 3 — Slice Vertically (Auto-Relay + Root Traceability)

Split a root task into sequential vertical PR slices with `tt-sync split` (`--chain` is the default, links slices via `--after`, and auto-closes the parent once every child closes; pass `--parallel` only for disjoint modules, and `--parent-state waiting|running|closed` when needed):

```bash
tt-sync split "$ROOT_ID" \
  "PR-1: pure health payload builder + unit tests" \
  "PR-2: /health HTTP route + integration smoke" \
  --chain
```

When you need an explicit core-registry parent link for Requirement Groups traceability, register a subtask directly with `tt-track add --parent`:

```bash
tt-track add --task my-web-app-s1 --project my-web-app \
  --title "PR-1: pure health payload builder + unit tests" \
  --state ready --next-action "Implement builder and tests" \
  --parent "$ROOT_ID" --segment dev
```

### Step 4 — Optional Custom 3–8 Stage Pipeline (`pipeline-builder`)

`software-factory` (7 stages) is only the out-of-the-box Default Preset. To design a custom **3–8 stage** workflow (software variant, content/video, research/case review, ops/marketing, or fully custom), invoke [`skills/pipeline-builder/SKILL.md`](../skills/pipeline-builder/SKILL.md) (5-question interview -> Schema v1 `~/.config/tt/pipelines.json` -> SSE auto-updates on `http://127.0.0.1:8764/`, typically without restart):

```bash
tt sync pipelines list
tt sync pipelines validate /tmp/my-blueprint.json
tt sync pipelines apply /tmp/my-blueprint.json
# To bind projects from the CLI in one call:
tt sync pipelines apply /tmp/my-blueprint.json --bind my-web-app
```

Move tasks across custom stages with `tt-sync update <task_id> running --stage <stage_key>` (use `review` for review gates and `done` for the terminal stage).

### Step 5 — Verify Merge, Clean Up & Close the Loop

After independent review returns `VERDICT: SHIP` and the slice merges cleanly:

```bash
tt-verify-merge "$HOME/repos/my-web-app" "<merge_sha>"
tt-gc "$HOME/repos/my-web-app" --pr 1
tt-sync update "<slice_id>" done --sha "<merge_sha>" --note "Merged and verified"
```

Closing a slice automatically unlocks the next `--after` slice via 0-token auto-relay and auto-closes `$ROOT_ID` when its last child finishes.

---

## 4. Cross-Runner Zero-Barrier Usage (Mode A / Mode B / Mode C)

`tt` works identically across all three `F-Team` starter modes — no Orca, Claude, or Antigravity lock-in required:

| Mode | Setup | How `tt` Operates |
|---|---|---|
| **Mode A — Single Coding Agent** (no Orca) | Any 1 runner (Claude Code, Codex, Antigravity, or Grok CLI) + `tt-sync` + `tt-serve` | Track every slice on `http://127.0.0.1:8764/`; open a second fresh read-only terminal (same runner, equal or higher model tier) to run `f-ship-preflight` + `ship-review`. |
| **Mode B — Multi-Runner Hybrid** (no Orca, zero vendor lock-in) | Any 2+ runners (e.g. Codex + Antigravity, Grok + Codex, Claude + Codex) | Build in runner 1 (`tt-sync update <id> dev --runner codex`), review in runner 2 (independent read-only `ship-review` via `f-ship-preflight`, zero Claude subscription required). Heartbeats from all installed runners light up `127.0.0.1:8764/` simultaneously. |
| **Mode C — Orca Multi-Bot Factory** | Start with 2 bots (`dispatcher` + `<project>-lead`) authored from `F-Team`'s Dr. Egg [`BOT-SOUL-TEMPLATE.md`](https://github.com/chemistrywow31/F-Team/blob/main/templates/orca-bots/BOT-SOUL-TEMPLATE.md) | Wire `owner_bot`, `architect_bot`, and `escalation_bot` in `~/.config/tt/factory.toml`; optionally attach `tt-mcp` (`tt-hub`) only to orchestration bots that need shared memory/mailbox tools. |
