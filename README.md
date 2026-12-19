# `tt` — AI-Native Software Factory Monorepo

> **In one sentence**: Turn scattered coding agents (Claude Code, Codex, Grok Build, Antigravity, and multi-agent orchestrators) into a single **local-first, zero-dependency software factory** where you only state goals and decide red-line questions — while task tracking, stall recovery, policy recall, and cross-agent handoffs run automatically on your own hardware.

Pure **Python 3.9+ standard library** + **SQLite (WAL)**. Zero third-party pip packages, zero cloud SaaS lock-in, runs directly from checkout.

---

## Pairing with `F-Team` (Complete Personal AI Software Factory)

`tracking-task` (`tt`) pairs directly with **[`F-Team`](https://github.com/chemistrywow31/F-Team)** so any developer with Orca installed can clone both repositories side-by-side and run a turnkey Personal AI Software Factory with zero external pip dependencies:

- **`F-Team` owns the workflow & safety OS**: Pattern B rules (`AGENTS.md` / `CLAUDE.md`), C0–C3 complexity matrix, portable skills (`task-loop`, `grill-me`, `product-discovery`), 6-role Orca Bot `SOUL.md` templates (`Dispatcher`, `Project-Lead`, `Architect`, `UI-Director`, `Helpdesk`, `SRE`), L1 `PreToolUse` safety guard (`f-guard-safety.py`), and L2 quality gates (`f-pre-commit`, `f-check`).
- **`tracking-task` (`tt`) owns the live control plane, sensing & Hub**: loopback Web UI + 8-bit Live Studio / Office World (`127.0.0.1:8764`), 7-stage task ledger & auto-relay (`tt sync` / `tt-sync`), 0-token background sensing (`tt sense`), `<30ms` multi-runner heartbeats (`tt-hook-ping.sh`), 9-tool Decision Brain & Mailbox MCP server (`tt mem`, `tt mail`, `tt mcp`), self-hosted Hub + outbound SRE webhook pusher + writeback CLI (`tt hubd`, `hub-webhook-pusher`, `tt sre`), and hot-reloaded `pipelines.json` (`skills/pipeline-builder`).

### Quick Two-Repo Setup (`F-Team` + `tracking-task`) — LLM-Executable Order

Run these steps strictly in order when bootstrapping a fresh workstation (requires `git`, `python3 >= 3.9`, `bash`; zero external pip packages):

```bash
# 1. Clone both repositories side-by-side and add ~/.local/bin to PATH
mkdir -p "$HOME/workspaces" "$HOME/.local/bin"
git clone https://github.com/chemistrywow31/F-Team.git "$HOME/workspaces/F-Team"
git clone https://github.com/chemistrywow31/tracking-task.git "$HOME/workspaces/tracking-task"
export PATH="$HOME/.local/bin:$PATH"

# 2. Bootstrap F-Team first (installs f-* CLIs, skills, decisions & Pattern B local pointer outside Git)
cd "$HOME/workspaces/F-Team"
./bin/f-bootstrap --with-skills --init-decisions
cp templates/pattern-b/LOCAL-FACTORY-POINTER.md.example "$HOME/.config/f-team/LOCAL-FACTORY-POINTER.md"
f-bootstrap --link-rules "$HOME/.config/f-team/LOCAL-FACTORY-POINTER.md"

# 3. Install tracking-task CLIs, 0600 configs & canonical pipeline-builder skill, wire the
#    heartbeat hooks + Hub MCP of every harness found under $HOME, create the databases, and verify.
#    (--with-hooks merges: existing hook / MCP entries are kept and each changed file is backed up first.
#     Preview with --dry-run. It safely auto-upgrades F-Team's pipeline-builder symlink without --force.)
cd "$HOME/workspaces/tracking-task"
./scripts/install-cli --init-config --with-skills --with-hooks --doctor

# 4. Enforce strict owner-only 0600 permissions and start the loopback Web UI
chmod 600 "$HOME/.config/tt/factory.toml" "$HOME/.config/tt/local.json" "$HOME/.config/tt/pipelines.json"
tt-sync board
tt-serve --port 8764 &
```

**Verify end-to-end (all 4 checks must succeed):**

```bash
# A. F-Team read-only workstation verifier -> 0 FAIL
f-verify

# A2. tt self-check -> "result: PASS" (WARN names something optional; FAIL prints the fix and exits 1)
tt doctor

# B. 7-stage tt-sync smoke test (isolated temp DB so live state stays clean)
(SMOKE_DIR="$(mktemp -d)" && trap 'rm -rf "$SMOKE_DIR"' EXIT && SMOKE_DB="$SMOKE_DIR/tasks.sqlite3" && \
  tt-sync --db "$SMOKE_DB" add demo-app "Verify 7-stage flow" --id smoke-1 --complexity C1 --state dispatch --no-wake && \
  tt-sync --db "$SMOKE_DB" update smoke-1 spec --no-wake && \
  tt-sync --db "$SMOKE_DB" update smoke-1 dev --runner claude --no-wake && \
  tt-sync --db "$SMOKE_DB" update smoke-1 test --no-wake && \
  tt-sync --db "$SMOKE_DB" update smoke-1 review --pr 1 --no-wake && \
  tt-sync --db "$SMOKE_DB" update smoke-1 deploy --runner sre --no-wake && \
  tt-sync --db "$SMOKE_DB" update smoke-1 done --sha demo00000001 --no-wake && \
  tt-sync --db "$SMOKE_DB" board demo-app)

# C. Loopback Web UI health check -> HTTP 200 on GET / and GET /api/tasks (HEAD / returns 404)
curl -sf -o /dev/null -w "GET /: %{http_code}\n" http://127.0.0.1:8764/
curl -sf -o /dev/null -w "GET /api/tasks: %{http_code}\n" http://127.0.0.1:8764/api/tasks
```

👉 **Full guides**: See **`F-Team/README.md`** (full LLM-Executable Two-Repo Setup Guideline) and **[`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md)** (architecture map, multi-runner hook snippets, self-hosted Hub & SRE writeback).

---

## 1. System Architecture

```mermaid
flowchart TB
    subgraph L1["Layer 1 | Minimal Human Entry Points"]
        HUMAN["Human Chat & 4-Line Decision Cards<br/>(Assign goals; decide only red-line / novel questions)"]
        WEB["tt Loopback Web UI (127.0.0.1)<br/>Requirement Groups Board + 8-bit Live Studio"]
    end

    subgraph L2A["Layer 2A | Autonomous Delivery Pipeline"]
        AGENTS["Project Lead & Coding Agents<br/>(Claude Code, Codex, Grok Build, Antigravity)"]
        OPS["tt sync / tt verify-merge / tt gc<br/>Frozen Scope -> Isolated Worktree -> CI -> First-Parent Verify -> Safe GC"]
        AGENTS --> OPS
    end

    subgraph L2B["Layer 2B | 0-Token Live Sensing & Auto-Relay"]
        TTDB[("tasks.sqlite3<br/>Requirement Groups + --after Dependency Chains")]
        SENSE["tt sense (Pure Python, 0 LLM Tokens)<br/>Scans Live Workers + PR CI + Unmet Dependencies"]
        RELAY["0-Token Auto-Relay & Anti-Stall Wake<br/>5 Anti-Waste Locks | Cooldown + Burst Cap + Escalation"]
        TTDB <--> SENSE --> RELAY
    end

    subgraph L3["Layer 3 | Anti-Rot Shared Decision Brain & Self-Hosted Hub"]
        MCP["Unified Stdio / HTTP MCP Server (tt mcp)<br/>9 Generic Tools for Any MCP-Compatible Agent"]
        MEM[("Shared Decision Brain (tt mem)<br/>6-Step Context-Rot-Proof Policy Match")]
        MAIL[("Durable Mailbox (tt mail)<br/>pending -> claimed -> acked + Offline Flush")]
        HUBD["Always-On LAN / Tailscale Host (tt hubd)<br/>Pure Python HTTP + 0600 Bearer Token<br/>Confidential & Secret Payloads Hard-Blocked (HTTP 403)"]
        MCP <--> MEM
        MCP <--> MAIL
        MEM <-->|"tt hub-sync (Bidirectional Incremental)"| HUBD
        MAIL <-->|"tt hub-sync (Bidirectional Incremental)"| HUBD
    end

    HUMAN --> AGENTS
    WEB <--> TTDB
    AGENTS <--> TTDB
    RELAY -->|"tt mail send --wake"| AGENTS
    AGENTS <--> MCP
    SENSE -->|"Live Telemetry"| WEB
```

---

## 2. Four Subsystems in Plain Language

### 1. Local Task Tracker & 8-bit Live Studio (`src/tt/` + `src/tt/ui/`)
- **Anti-drop task ledger**: Register multi-slice work immediately with `tt sync add`, group tasks by user requirement, chain serial PRs with `--after`, and cut a parent into serial or parallel slices with `tt sync split`.
- **Edit in place, do not duplicate**: `tt sync update <id> --title "..." --append-note "..."` (no state argument) changes a task's title and appends to its note history without moving it, restarting its clocks, or waking anyone. **When appending requirements to an unstarted/queued task (`waiting`/`ready`/`todo`) on the same topic, prefer `tt-sync update` in-place rather than creating duplicate `tt-sync add` tasks.**
- **Loopback Web UI (`bin/serve`)**: Bound strictly to `127.0.0.1` with Origin + per-launch CSRF protection. Includes both a requirement-group kanban board and an **8-bit Live Studio** showing active workers, shelf queues, and pipeline flow in real time.
- **Deterministic merge & cleanup**: `tt verify-merge` proves a commit SHA actually landed on `origin/main` first-parent history before closing a task; `tt gc` removes merged squash branches and clean worktrees without ever running `git worktree prune` or touching dirty/live worktrees.

### 2. 0-Token Sensing & Auto-Relay (`src/tt/ops/`)
- **`tt sense`** runs as a lightweight pure-Python periodic sensor (zero LLM tokens when healthy) and distinguishes four live states accurately:
  - `LIVE`: an active worker is currently executing the task (`live_seen` grace period prevents false alarms right after handoffs).
  - `QUEUED`: waiting on an unmet `--after` upstream task (auto-unlocks and relays as soon as the parent closes).
  - `WAITING`: waiting on human input or external review (never false-alarmed).
  - `STALLED` / `STARVED`: no active worker beyond `stall_min`, CI failure, merge conflict, or an idle project with ready work -> wakes the project lead via `tt mail` under **5 anti-waste locks**:
    1. Single active concurrency per project
    2. Queue-head priority check (only wakes the #1 unblocked ready task)
    3. Per-`(task, reason)` cooldown (default 30 min)
    4. Global burst cap (default 3 wakes / 5 min)
    5. Respects `paused`, unmet dependencies, and human wait holds (escalates to coordinator on 2nd+ unchanged stall).

### 3. Anti-Rot Shared Decision Brain (`tt mem`)
- **Problem solved**: Instead of copying huge prompt files into every agent (causing context rot and conflicting advice), durable preferences and policies live once in local SQLite (`hub.sqlite3`) and are queried on demand.
- **6-Step Context-Rot-Proof Retrieval (`tt mem match`)**:
  1. **Hard SQL pruning**: only `status = 'active'` rows in `global` + `project:<slug>`, filtered to 6 fixed categories (`arch | test_review | delivery | ui_product | ops_cost | security_redline`, plus legacy `general`) while **always including `security_redline`**.
  2. **0-token bilingual tokenization**: English alphanumeric tokens + CJK 2-grams/3-grams with stopword pruning.
  3. **Weighted field scoring**: `when_trigger` > `tags` > `topic` > `principle`/`default_action` > `decision`/`exceptions`.
  4. **Specificity, red-line boost & decay**: project-specific rules (`×1.35`), `must_ask` red-line supremacy boost, and 90-day `seasonal` decay (`×0.6`) if unused.
  5. **Deterministic verdict**: returns `MUST_ASK`, `AUTO_DECIDE`, `DECIDE_AND_NOTIFY`, or `NO_MATCH_OR_CONFLICT` (with same-tier conflict detection).
  6. **Constant O(1) compact output**: top `K = 5` compact policy cards. Each primary match counts itself (`hit_count`, `last_hit_at`) by default, with a 30s same-query dedupe window; pass `--no-record-hit` to look without counting. `tt mem stale` lists rules nobody has hit.

```mermaid
flowchart LR
    A["Agent faces a decision"] --> B["Run tt mem match (0 tokens)"]
    B -->|"AUTO_DECIDE"| C["Apply policy directly<br/>(cite policy code in summary)"]
    B -->|"DECIDE_AND_NOTIFY"| D["Proceed without blocking<br/>(notify human; easy override)"]
    B -->|"MUST_ASK or NO_MATCH_OR_CONFLICT"| E["Ask human with a 4-line<br/>plain-language decision card"]
    E --> F["Human picks an option"]
    F --> G["Save reusable rule via tt mem put<br/>(all agents inherit immediately)"]
```

*Illustrative generic policy examples (stored locally in your SQLite DB, never committed to git):*
- `"Prefer self-hosted SQLite over external SaaS"` (`category=arch`, `authority=auto_decide`)
- `"Block merges only on HIGH severity findings"` (`category=test_review`, `authority=auto_decide`)
- `"Require explicit human approval before schema drops or production deploys"` (`category=security_redline`, `authority=must_ask`)

### 4. Durable Cross-Agent Mailbox & Self-Hosted LAN/Tailscale Hub (`tt mail`, `tt mcp`, `tt hubd`, `tt hub-sync`)
- **`tt mail`**: SQLite-backed cross-agent handoff mailbox (`pending -> claimed -> acked`) with thread references, deduplication, optional runner wake, and `flush-offline` retry.
- **`tt mcp`**: Dual-framing (NDJSON + `Content-Length`) stdio JSON-RPC 2.0 MCP server exposing 9 generic tools (`mem_match`, `mem_search`, `mem_put`, `mem_list`, `mail_send`, `mail_inbox`, `mail_claim`, `mail_ack`, `sense_status`).
- **`tt hubd` + `tt hub-sync`**: Pure-Python `ThreadingHTTPServer` for an always-on LAN/Tailscale self-hosted server (`GET /health`, constant-time Bearer auth from a `0600` `--token-file`, `POST /mcp`, `/api/mem/match`, `/api/sync/push`, `/api/sync/pull`). Confidential scopes/agents/markers configured in `factory.toml` and any detected secret patterns are hard-blocked with **HTTP 403** and never leave the local machine.

---

## 3. Dynamic Pipelines, Interview Skill & Standalone Hooks

Beyond software engineering, the **8-bit Live Studio** adapts to any multi-stage workflow without modifying source code or requiring an external orchestrator.

### Cross-Domain Dynamic Pipeline Blueprints (3–6 Stage Workshops)
Three open-source presets ship out of the box:

| Blueprint ID | Workshop | Stages | Default Flow |
|---|---|---|---|
| `software-factory` | Software Engineering (`軟體工程產線`) | 6 | `spec` -> `dev` -> `test` -> `review` -> `deploy` -> `done` (`dispatch`/`ready` on intake shelf) |
| `content-studio` | Content & Video Studio (`內容影音工作坊`) | 5 | `research` -> `draft` -> `produce` -> `approve` -> `publish` |
| `ops-desk` | Lightweight Ops Desk (`輕量營運作業流`) | 3 | `intake` -> `execute` -> `done` |

- **Externalized & hot-reloaded**: Personal 3–6 stage blueprints and project bindings live strictly outside Git in `~/.config/tt/pipelines.json` (overridable via `TT_PIPELINES_PATH`). Changes hot-reload into the Live Studio over SSE — no server restart needed.
- **Edit & bind in the UI**: Click **流水線設定** (Pipeline Settings) at the top-right of the Live Studio to create or edit blueprints via the visual form or JSON import/export, or open **員工名冊** (Roster) to bind any project to a specific workshop.

### 5-Question Customizer Skill (`skills/pipeline-builder/SKILL.md`)
- [`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md) guides an AI agent through a 5-question interview (domain, 3–6 stages, staffing & room blocks, fast-tracks & sensing toggles, preview & project binding) to generate Schema v1 JSON, validate it, and apply it directly to `~/.config/tt/pipelines.json` with immediate SSE hot-reload:
  ```sh
  # Validate Schema v1 JSON and apply to ~/.config/tt/pipelines.json (prefix PYTHONPATH=src when running from checkout)
  python3 -m tt.ui.pipelines validate <blueprint.json>
  python3 -m tt.ui.pipelines apply <blueprint.json> --bind proj-a,proj-b
  ```
- **Mount into your agent runtime(s)** via symlink (replace `<path-to-tt>` with your local checkout path):
  ```sh
  mkdir -p ~/.agents/skills && ln -sfn "<path-to-tt>/skills/pipeline-builder" ~/.agents/skills/pipeline-builder  # Antigravity / shared agents
  mkdir -p ~/.claude/skills && ln -sfn "<path-to-tt>/skills/pipeline-builder" ~/.claude/skills/pipeline-builder  # Claude Code
  mkdir -p ~/.codex/skills  && ln -sfn "<path-to-tt>/skills/pipeline-builder" ~/.codex/skills/pipeline-builder   # Codex CLI
  mkdir -p ~/.grok/skills   && ln -sfn "<path-to-tt>/skills/pipeline-builder" ~/.grok/skills/pipeline-builder    # Grok CLI
  ```

### Standalone 0-Token Heartbeat Hooks (`tt hook-ping`)
- Run live worker sensing **without an external orchestrator or Hub DB** via the `tt hook-ping` entrypoint.
- [`hooks/`](hooks/README.md) provides depersonalized templates for **Claude Code**, **Gemini / Antigravity**, **Codex**, **Grok**, and **Git `post-commit`**, wired through `hooks/tt-hook-ping.sh`.
- Pure Python stdlib (`<30ms`, 0 LLM tokens, always exits `0` so host tools never block): writes heartbeats straight to `tasks.sqlite3` and triggers `0.25s` Live Studio SSE updates.
- **Install them with one command**: `tt onboard install` (or `./scripts/install-cli --with-hooks`) merges the heartbeat hooks and the `tt-hub` MCP entry into the configs of the harnesses it finds (`--harness claude,codex,gemini,antigravity,grok`, `all`, or `auto`). It adds only what is missing, keeps every existing entry, backs each file up before changing it (`<file>.bak-tt-onboard-<timestamp>`), and leaves a file it cannot parse untouched. Running it again changes nothing. `--dry-run` previews.
- **It also creates what the hooks write to**: heartbeats need the `harness_session` / `hook_delivery` tables (additive migration `005_ai_native_harness`). Without them a hook exits `0` and records nothing. `tt onboard install` applies that migration (the ledger is backed up first); by hand it is `tt-track migrate --ai-native`.
- **No hooks in your harness?** `tt onboard install --rules-file <AGENTS.md|CLAUDE.md|...>` maintains a marker-delimited rules block with the same operating rules (`tt onboard rules` prints it).
- **Check the result**: `tt doctor` verifies CLI links, configs, databases, each harness's hooks and MCP entry, and runs heartbeat / MCP / `tt sync` self-tests against a temp database. It writes nothing to your state and exits `1` on any `FAIL`.

---

## 4. Directory Map

| Path | Responsibility |
|---|---|
| `bin/tt` | Unified CLI entry point (`mem`, `mail`, `mcp`, `hubd`, `hub-sync`, `sync`, `sense`, `hook-ping`, `sre`, `verify-merge`, `gc`, `onboard`, `doctor`, `serve`, `track`; also supports hyphenated `tt-*` symlinks) |
| `scripts/install-cli` | Idempotent CLI, `0600` config template, and `skills/pipeline-builder` installer into `~/.local/bin` (`--dry-run`, `--init-config`, `--with-skills`); `--with-hooks` / `--doctor` run `tt onboard install` and `tt doctor` |
| `bin/track`, `bin/serve` | Direct core task-register CLI and loopback Web UI launcher |
| `src/tt/config.py` | Externalized Python 3.9+ stdlib `factory.toml` / JSON config loader |
| `src/tt/hub/` | Shared Decision Brain (`store.py`, `mem_cli.py`), Mailbox (`mail_cli.py`), Stdio MCP (`mcp_server.py`), Self-Hosted Daemon (`hubd.py`), Sync Client (`sync_client.py`) |
| `src/tt/ops/` | Factory operations: `sync_cli.py`, `sense_cli.py`, `hook_ping.py`, `sre_cli.py`, `verify_merge.py`, `gc_cli.py`, `onboard_cli.py` |
| `src/tt/ui/` | Loopback Web UI server, store, dynamic pipeline blueprints (`pipelines.py`), requirement-group API, real-time sensing bridge, and 8-bit Live Studio static assets |
| `src/tt/` | Core task register (`cli.py`, `core_ops.py`, `schema.sql`, `migrate.py`, `migrations/`, `groups.py`, `metrics.py`, `merge.py`, `deps.py`) |
| `skills/pipeline-builder/` | 5-question interview skill (`SKILL.md`) for designing and applying custom 3–6 stage pipeline blueprints |
| `hooks/` | Portable 0-token runtime heartbeat templates (Claude Code, Gemini, Codex, Grok, Git `post-commit`) and `tt-hook-ping.sh` wrapper |
| `deploy/selfhost-hub/` | Tailscale-only Hub LaunchAgent installer (`install-hubd.sh`) and zero-restart outbound SRE webhook pusher sidecar (`hub-webhook-pusher`, `install-webhook-pusher.sh`) |
| `examples/` | Generic config templates (`factory.toml.example`, `local.json.example`, `pipelines.json.example`, `hub-mcp-client-configs.json`, `model-catalog.example.json`, `mcp-client-configs.json`) |
| `docs/` | Two-repo pairing guide ([`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md)), AI agent runbook ([`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md)), architecture map ([`docs/CODEMAP.md`](docs/CODEMAP.md)), and specs |
| `tests/` | Isolated sandbox test suites (`tests/core/`, `tests/ui/`, `tests/hub/`, `tests/ops/`, `tests/ui/js/`) |

---

## 5. CLI & MCP Operations Summary

> **For AI Agents**: Read the concise step-by-step runbook in **[`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md)**.

| Command / Interface | Purpose | Key Operations |
|---|---|---|
| **`tt sync`** (`tt-sync`) | 7-stage task ledger & auto-relay | `board`, `add --state dispatch --after <id> --complexity C0..C3`, `update <id> <state> [--stage <slug>]`, `update <id> --title "..." --append-note "..."` (in place, state kept), `split <parent_id> "<title>" ... [--parallel]`, `reconcile`, `archive-stale`, `sense`, `pipelines` |
| **`tt sense`** (`tt-sense`) | 0-token live pulse & anti-stall | `--dry-run --no-nudge --json`, live worker matching, PR CI checks, cooldown-guarded wake & escalation |
| **`tt hook-ping`** (`tt-hook-ping.sh`) | Standalone 0-token heartbeat | `<30ms` non-blocking hook (`--runtime claude\|gemini\|codex\|grok\|git --event ...`); see [`hooks/README.md`](hooks/README.md) |
| **`tt sre`** (`tt-sre`) | Cross-machine SRE dispatch & writeback | `dispatch` (enqueues `[tt-sre:dispatch]` for `hub-webhook-pusher`), `start`, `update`, `block`, `done` (local SQLite or `--remote` to `tt hubd`) |
| **`tt verify-merge`** (`tt-verify-merge`) | Post-merge proof | `<repo> <sha> [--ref origin/main] [--no-fetch]` — deterministic first-parent check before marking `done` |
| **`tt gc`** (`tt-gc`) | Squash-safe repo cleanup | `<repo> --pr <N> \| --all-merged [--delete-remote] [--dry-run]` (never runs `git worktree prune`) |
| **`tt mem`** (`tt-mem`) | Anti-rot shared decision brain | `match "<query>" --project <p>` (counts the hit by default; `--no-record-hit` to inspect), `put`, `search`, `list`, `supersede`, `stale`, `export-summary` |
| **`tt mail`** (`tt-mail`) | Durable cross-agent mailbox | `send [--wake]`, `inbox`, `claim`, `ack`, `reply`, `status`, `flush-offline` |
| **`tt mcp`** (`tt-mcp`) | Stdio JSON-RPC 2.0 MCP server | 9 tools: `mem_match`, `mem_search`, `mem_put`, `mem_list`, `mail_send`, `mail_inbox`, `mail_claim`, `mail_ack`, `sense_status` |
| **`tt hubd` / `tt hub-sync`** | Self-hosted LAN/Tailscale hub | `hubd --host <tailscale-ip> --token-file ...`; `hub-sync status\|push\|pull\|sync` |
| **`tt onboard`** / **`tt doctor`** (`tt-onboard`, `tt-doctor`) | Harness wiring & self-check | `onboard install [--harness ...] [--rules-file <file>] [--dry-run]` (merge, never overwrite), `onboard rules`, `doctor [--strict] [--json]` (exit `1` on `FAIL`) |
| **`bin/serve`** (`tt-serve`) | Loopback Web UI & Live Studio | `bin/serve --fixtures` (demo) or `bin/serve` (local DB on `127.0.0.1:8764`) |
| **`python3 -m tt.ui.pipelines`** | Dynamic pipeline blueprints | `list`, `validate <file>`, `apply <file> [--bind proj-a,proj-b]` (writes `~/.config/tt/pipelines.json`) |

---

## 6. Quick Start & Externalized Configuration

All personal paths, repositories, owner bots, confidential scopes, and hub sync URLs stay **outside git** in `~/.config/tt/` (`factory.toml`, `local.json`, `pipelines.json`):

```sh
# 0. Idempotently expose `tt` + `tt-*` CLIs in ~/.local/bin, initialize 0600 configs, link pipeline-builder,
#    merge heartbeat hooks + Hub MCP into the harnesses found under $HOME, create the databases, and verify.
#    Existing hook / MCP entries are kept; each changed file is backed up first. Re-running changes nothing.
./scripts/install-cli --dry-run --init-config --with-skills --with-hooks
./scripts/install-cli --init-config --with-skills --with-hooks --doctor
bin/tt doctor          # any time later: "result: PASS", or the fix for whatever is not

# 1. Start the loopback Web UI with synthetic demo data
bin/serve --fixtures

# 2. Register and track tasks
bin/tt sync add my-api "Add healthcheck endpoint" --id my-api-1 --complexity C1 --state ready --no-wake
#    More requirements for the same, not-yet-started task: edit it in place instead of adding a duplicate
bin/tt sync update my-api-1 --title "Add healthcheck + readiness endpoints" --append-note "readiness must check the DB"
bin/tt sync board my-api

# 3. Store & match reusable engineering policies
bin/tt mem put --scope global --category arch --authority auto_decide \
  --topic "Database engine" --when-trigger "local storage database sqlite saas" \
  --principle "Prefer self-hosted SQLite over external SaaS" \
  --default-action "Use local SQLite WAL with 0600 permissions"
bin/tt mem match "should we use local sqlite or external saas database?" --project my-api --json

# 4. Run self-hosted hub dry-run installer (macOS Tailscale host)
deploy/selfhost-hub/install-hubd.sh --dry-run --host 100.64.0.10
```

---

## 7. Testing & Public Hygiene Audit

All tests run in isolated temporary directories and never touch live state or ports:

```sh
# Hub & Ops suites (isolated temp DBs; includes the Blank-HOME quickstart in tests/ops/test_onboard_blank_home.py)
pytest tests/hub tests/ops

# Sandboxed Core + UI suites (temporary HOME & synthetic profile)
./scripts/test --core-python /usr/bin/python3 --ui-python "$(which python3)"

# Frontend UI & 8-bit Studio module tests
node --test tests/ui/js/test_*.mjs

# Public hygiene audit (both must report 0 findings / no leaks before anything is published)
scripts/audit-public --tree --index
gitleaks detect --no-git --source . --redact
```
