# Pairing `F-Team` with `tracking-task` (`tt`) — Complete Two-Repo Guide

> **Audience**: Developers who already have **Orca** installed and want to clone **`F-Team`** + **`tracking-task` (`tt`)** side-by-side to run the full Personal AI Software Factory end-to-end — with **zero third-party pip dependencies**, **zero "command not found" gaps**, and **zero personal paths or secrets in Git**.
>
> **Installing with an AI agent?** The integrated install-and-doctor procedure for the pair has one source of truth, owned by `F-Team`: its `AGENT-README.md` and its `skills/factory-setup-doctor/SKILL.md` (the `factory-setup-doctor` skill, linked by `f-bootstrap --with-skills`). `tt` ships no copy of that skill. The `tt` side of the procedure — standalone install, the joints between the two repositories, `WARN` / `FAIL` triage and the smoke test — is [`AGENT-README.md`](../AGENT-README.md). For first-project registration, vertical slicing, and Mode A/B/C onboarding after install, read [`docs/PROJECT-ONBOARDING.md`](PROJECT-ONBOARDING.md) and [`F-Team` `docs/GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md). This guide is the reference behind both: ownership map, stage mapping, complete hook snippets and the self-hosted Hub.

---

## 1. Architecture & Repository Boundaries

`F-Team` and `tracking-task` (`tt`) are designed as clean, complementary layers:

```mermaid
flowchart LR
    subgraph FT["F-Team (Workflow, Safety & Bot Operating System)"]
        RULES["Pattern B Rules & C0–C3 Matrix<br/>AGENTS.md / CLAUDE.md"]
        SKILLS["Portable Skills<br/>task-loop | grill-me | ship-review | product-discovery"]
        BOTS["6-Role Orca Bot Roster<br/>Dispatcher | Project-Lead | Architect<br/>UI-Director | Helpdesk | SRE"]
        GATES["0-Token L1 + L2 Gates<br/>f-guard-safety.py | f-pre-commit | f-check | f-ship-preflight"]
    end

    subgraph TT["tracking-task / tt (Live Control Plane, Sensing & Hub)"]
        SYNC["7-Stage Task Ledger<br/>tt sync / tt-sync (tasks.sqlite3)"]
        UI["127.0.0.1:8764 Live Web UI<br/>Kanban + 8-bit Studio + Office World"]
        SENSE["0-Token Live Sensing & Heartbeat<br/>tt sense | tt-hook-ping.sh (<30ms)"]
        HUB["Shared Decision Brain, Mailbox & MCP<br/>tt mem | tt mail | tt mcp (9 tools)"]
        SRE["Self-Hosted Hub & SRE Writeback<br/>tt hubd | hub-webhook-pusher | tt sre"]
        PIPE["Hot-Reloaded Pipeline Blueprints<br/>pipelines.json + pipeline-builder"]
    end

    BOTS -->|"dispatch..done"| SYNC
    GATES -. "PreToolUse" .- SENSE
    SENSE -->|"SSE live updates"| UI
    SYNC <--> UI
    BOTS <-->|"stdio / HTTP MCP"| HUB
    HUB <-->|"read-only ?mode=ro"| SRE
    PIPE -->|"SSE hot-reload"| UI
```

### Standalone `F-Team` vs. Paired `F-Team` + `tracking-task` (`tt`)

| Capability | `F-Team` Standalone | `F-Team` + `tracking-task` (`tt`) Paired |
|---|---|---|
| **Workflow & Governance** | C0–C3 complexity matrix, Pattern B rules, `task-loop`, `grill-me`, `ship-review`, `product-discovery`, Mode A/B/C [`GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md), 6-role Orca Bot `SOUL.md` templates | Same (owned by `F-Team`) |
| **L1 Safety & L2 Quality** | `f-guard-safety.py` (`PreToolUse`), `f-pre-commit`, `f-check`, `f-ship-preflight` (incl. `--local-only`), `f-codemap` (v2 universal dynamic Code Map, `<=160` lines), `f-new-project` | Same + coexists cleanly with `tt-hook-ping.sh` (`SessionStart`/`PostToolUse`/`Stop`) and `tt doctor`'s read-only `codemap` check |
| **Task Tracking & UI** | CLI-only 7-stage SQLite ledger (`f-task-sync`) | **Upgrades to** live loopback Web UI (`127.0.0.1:8764`), Requirement Groups Kanban, **8-bit Live Studio**, **Office World**, `--after` dependency chains & auto-relay (`tt sync` / `tt-sync`) |
| **Live Worker Sensing** | Manual check or optional `f-task-sync` note | **Upgrades to** 0-token background stall/CI/dependency sensor (`tt sense`) + `<30ms` non-blocking multi-runner heartbeats (`tt-hook-ping`) |
| **Decision Brain & Mailbox** | Local CLI policies (`f-decide`) & alert inbox (`f-notify`) | **Upgrades to** 6-step context-rot-proof `tt mem`, durable `pending -> claimed -> acked` `tt mail`, and 9-tool stdio/HTTP **MCP server** (`tt mcp`) |
| **Cross-Machine SRE Deploy** | Reference pusher template (`templates/sre-webhook/`) + `bot:DeployLead` `SOUL.md` | **Upgrades to** production pure-stdlib `tt hubd`, 3-layer red-line `hub-webhook-pusher` LaunchAgent (`deploy/selfhost-hub/`), and `tt sre` (`dispatch\|start\|update\|block\|done`) local/remote writeback |
| **Custom Pipelines** | Static `templates/pipelines/default-7stage.json` | **Upgrades to** Schema v1 `~/.config/tt/pipelines.json` + SSE hot-reload + `skills/pipeline-builder` + `tt-sync pipelines` |
| **Workstation Rebuild** | `f-bootstrap` + 100% read-only `f-verify` + workstation SSOT templates | Same + `./scripts/install-cli` idempotent CLI/config/skill linker for `tt` |

### CLI Ownership & Interoperability Map

| Concern | `F-Team` Command | `tt` Command | How They Interoperate When Paired |
|---|---|---|---|
| **7-Stage Task Ledger** | `f-task-sync` | `tt sync` / `tt-sync` | Share identical `task`/`event` schema. Set `FTEAM_TASK_DB="$HOME/.local/state/tt/tasks.sqlite3"` after running `tt-sync board` once, or use `tt-sync` directly (adds `--after` deps, auto-relay, `pipelines`). |
| **Merge Verification** | `f-verify-merge` | `tt verify-merge` / `tt-verify-merge` | Both perform deterministic offline first-parent `git` merge proof. Use either consistently (`tt verify-merge` returns compact JSON `"verified": true`). |
| **Safe Worktree GC** | `f-gc` | `tt gc` / `tt-gc` | Both are squash-merge-aware and **never** run `git worktree prune`. `tt gc` additionally checks live runner worktrees when `TT_RUNNER_CLI` is configured. |
| **Decision Brain** | `f-decide` | `tt mem` / `tt-mem` | Use `tt mem` (or MCP `mem_match`) when paired so every runner and `tt hubd` share one policy store (`~/.local/state/tt/hub.sqlite3`). |
| **Alerts & Handoffs** | `f-notify` | `tt mail` / `tt-mail` + `tt sense` | Keep `f-notify` for 30-min deduped owner alerts; use `tt mail` for durable agent-to-agent handoffs and `tt sense` for 0-token stall recovery. |
| **Universal Dynamic Code Map (v2)** | `f-codemap` (`--doctor`, `--check`, `--write`, `--upgrade --dry-run`, `--upgrade --adopt-manual --dry-run`) | `tt doctor` (`codemap` check) | Unified `docs/CODEMAP.md` (`<=160` lines) with `CODEMAP_META schema=2` and optional `.codemap.json` (`"include"` globs and non-destructive `"mode": "sidecar"` coexistence). Inside any project repo (non-Git projects must run from the project root), `tt doctor` delegates read-only to `f-codemap <repo> --doctor --json` and prints freshness (`v2-fresh` / `v2-sidecar-fresh`) or non-destructive upgrade/coexistence guidance (reporting `SKIP` outside project directories and `WARN` if `f-codemap` is absent; run `f-codemap . --doctor` directly for full repo wiring, timeouts, or invalid-JSON diagnostics). |
| **Multi-Runner Hooks** | `f-guard-safety.py` | `tt-hook-ping.sh` / `tt-hook-ping` | Zero overlap: `f-guard-safety.py` runs on `PreToolUse` (blocking guard); `tt-hook-ping.sh` runs on `SessionStart`/`PostToolUse`/`Stop` (always exits `0`). |
| **SRE Deploy & Writeback** | `templates/sre-webhook/` + `bot:DeployLead` | `tt sre` / `tt-sre` + `deploy/selfhost-hub/` | `tt sre dispatch` writes `[tt-sre:dispatch]` into `hub.sqlite3` for `hub-webhook-pusher`; `tt sre start\|update\|block\|done` writes back locally or via `--remote` to `tt hubd`. |
| **`pipeline-builder` Skill** | `skills/pipeline-builder/` | `skills/pipeline-builder/` | When paired, `./scripts/install-cli --with-skills` automatically upgrades an F-Team-owned `pipeline-builder` symlink (`*/F-Team/skills/pipeline-builder`) to `tt`'s Schema v1 copy (printing `[upgrade]`), while still preserving all other foreign symlinks unless `--force` is passed. |

### 7-Stage Workflow Mapping (`F-Team` -> `tt` Live Board)

| # | `F-Team` Stage | `tt sync` Command | `tasks.sqlite3` `state` | `handoff_ref` `stage=` | `segment` | Live Studio / Office Zone |
|---|---|---|---|---|---|---|
| 1 | `dispatch` (`triage`, `assign`) | `tt-sync add <proj> "<title>" --state dispatch` | `ready` | `dispatch` | `spec` | Intake / Ready shelf |
| 2 | `spec` | `tt-sync update <id> spec` | `running` | `spec` | `spec` | Commander / Spec desk |
| 3 | `dev` | `tt-sync update <id> dev --runner <agent>` | `running` | `dev` | `dev` | Per-project Dev desk |
| 4 | `test` | `tt-sync update <id> test` | `running` | `test` | `dev` | Test lab |
| 5 | `review` | `tt-sync update <id> review --pr <N> --sha <sha>` | `review` | `review` | `ship` | Review gallery (C3 -> Architect) |
| 6 | `deploy` (`sre`, `ship`) | `tt-sync update <id> deploy` (or `tt-sre start <id>`) | `running` | `deploy` | `ship` | SRE Deploy station |
| 7 | `done` | `tt-sync update <id> done --sha <merge_sha>` | `closed` | `done` | `ship` | Delivery / Publish gate |

---

## 2. Side-by-Side Quickstart (Orca Already Installed)

> **Prerequisites**: Orca installed, `git`, `python3` (3.9+, 3.10+ recommended), `bash`; optionally `gh`, `ruff`, and `gitleaks`.

### Step 1: Clone `F-Team` and `tracking-task` Side-by-Side

```bash
mkdir -p "$HOME/repos" "$HOME/workspaces" "$HOME/.local/bin"

git clone https://github.com/chemistrywow31/F-Team.git "$HOME/workspaces/F-Team"
git clone https://github.com/chemistrywow31/tracking-task.git "$HOME/workspaces/tracking-task"

# Ensure ~/.local/bin is on PATH (add to ~/.zshrc or ~/.bashrc if absent)
export PATH="$HOME/.local/bin:$PATH"
```

### Step 2: Install `F-Team` and `tt` CLIs, Skills & 0600 Config Templates

```bash
# 1. Install F-Team (17 f-* CLIs, skills, Pattern B pointer, runner hooks, Decision Brain red lines, read-only doctor)
cd "$HOME/workspaces/F-Team"
./bin/f-bootstrap --dry-run --with-skills --init-pointer --init-decisions
./bin/f-bootstrap --with-skills --init-pointer --init-decisions --verify

# 2. Install tracking-task (tt + hyphenated tt-* CLIs, 0600 generic configs, canonical pipeline-builder skill)
# NOTE: install-cli automatically upgrades an F-Team-owned `pipeline-builder` symlink to tt's Schema v1 copy
# (printing `[upgrade]`), while refusing to overwrite regular files or any other foreign symlinks unless --force is passed.
cd "$HOME/workspaces/tracking-task"
./scripts/install-cli --dry-run --init-config --with-skills
./scripts/install-cli --init-config --with-skills

# Optional: also link pipeline-builder into runner-specific skill directories you use
# ./scripts/install-cli --with-skills --with-claude --with-codex --with-grok

# 3. Wire tt's heartbeat hooks + Hub MCP into the runners you have, create the databases, and verify.
#    Merge only: existing hook / MCP entries are kept, each changed file is backed up first, re-running changes nothing.
./scripts/install-cli --dry-run --with-hooks
./scripts/install-cli --with-hooks --doctor
```

> **Safe foreign-symlink behavior**: `./scripts/install-cli` only upgrades `pipeline-builder` symlinks whose existing target clearly belongs to `F-Team` (`*/F-Team/skills/pipeline-builder`). Any other pre-existing symlink (such as custom `~/.local/bin/tt-*` wrappers) is skipped with a warning showing its current target unless you explicitly pass `--force` (preview with `--dry-run --force` first).

> **Alternative (Python venv)**: If you prefer a virtual environment over symlinks in `~/.local/bin`, run `python3 -m pip install --no-deps --no-build-isolation -e "$HOME/workspaces/tracking-task"`. Every hyphenated script (`tt`, `tt-sync`, `tt-sense`, `tt-hook-ping`, `tt-sre`, `tt-verify-merge`, `tt-gc`, `tt-mem`, `tt-mail`, `tt-mcp`, `tt-hub-mcp`, `tt-hubd`, `tt-hub-sync`, `tt-serve`, `tt-track`, `tt-onboard`, `tt-doctor`) is also registered in `pyproject.toml`.

### Step 3: Customize Externalized Configs (Zero Personal Paths in Git)

`./scripts/install-cli --init-config` copies three generic templates into `~/.config/tt/` with mode `0600` (never overwriting existing files). You can also copy them manually:

```bash
mkdir -p "$HOME/.config/tt" "$HOME/.local/state/tt"
chmod 700 "$HOME/.config/tt" "$HOME/.local/state/tt"

cp "$HOME/workspaces/tracking-task/examples/factory.toml.example"   "$HOME/.config/tt/factory.toml"
cp "$HOME/workspaces/tracking-task/examples/local.json.example"     "$HOME/.config/tt/local.json"
cp "$HOME/workspaces/tracking-task/examples/pipelines.json.example" "$HOME/.config/tt/pipelines.json"
chmod 600 "$HOME/.config/tt/factory.toml" "$HOME/.config/tt/local.json" "$HOME/.config/tt/pipelines.json"

# Required before starting tt-serve: initialize & migrate ~/.local/state/tt/tasks.sqlite3
tt-sync board
```

> If you ran `./scripts/install-cli --init-config --with-hooks` in Step 2, the config templates and both databases already exist; the commands above then report `[keep]` / change nothing.

> **Important (`chmod 600` & DB init)**: `tt.paths` enforces strict owner-only permissions (`0600`) on `~/.config/tt/local.json` and refuses to load group- or world-readable profiles. Running `tt-sync board` once is required to create `~/.local/state/tt/tasks.sqlite3` before starting `tt-serve`.

Customize two machine-local settings (strictly outside Git):
1. In **`~/.config/tt/factory.toml`**: register your projects under `[projects.<slug>]` (GitHub `repo`, `owner_bot`, `aliases`, `confidential = true/false`).
2. In **`~/.config/f-team/config.env`** (`chmod 600`): point `FTEAM_TASK_DB` at `tt`'s initialized SQLite DB so both `f-task-sync` and `tt-sync` write to the exact same live board:
   ```bash
   # In ~/.config/f-team/config.env:
   FTEAM_TASK_DB="$HOME/.local/state/tt/tasks.sqlite3"
   ```
3. Edit `F-Team`'s Pattern B local pointer with your local paths. `f-bootstrap --init-pointer` (Step 2) created `~/.config/f-team/LOCAL-FACTORY-POINTER.md` and linked it into each installed runner's global rules file; to mount a pointer file kept elsewhere instead:
   ```bash
   f-bootstrap --link-rules "$HOME/.config/f-team/LOCAL-FACTORY-POINTER.md"
   ```

### Step 4: Wire Multi-Runner Hooks (`f-guard-safety.py` + `tt-hook-ping.sh` + Optional `tt mcp`)

Neither installer overwrites your existing hook configs.

- **`tt` heartbeats and Hub MCP — automatic**: `./scripts/install-cli --with-hooks` (Step 2) or `tt onboard install` merges the `tt-hook-ping.sh` entries (`SessionStart` / `PostToolUse` / `Stop`) and the `tt-hub` MCP server into the runner configs it finds, keeping everything already there, and creates the heartbeat tables the hooks write to. Check with `tt doctor`.
- **One heartbeat per event, in either install order**: when F-Team's lifecycle hook (`f-hook-lifecycle`) already forwards `SessionStart` / `PostToolUse` / `Stop` to `tt-hook-ping`, `tt onboard install` treats those events as wired and adds nothing; when `tt`'s own heartbeat entries are there first, F-Team's installer stops forwarding. A tool call is never recorded twice.
- **`F-Team` safety guard (`f-guard-safety.py`, `PreToolUse`) and lifecycle hook — automatic**: `f-bootstrap` (Step 2) runs `f-hooks install`, which merges them into the runners you actually have installed. `tt onboard install` adds its own entries beside them and never edits or removes them.
- **After both installers have run**, re-run `F-Team`'s last and check it (idempotent / read-only); `f-hooks verify` reports `WARN` ("heartbeat is sent twice") until you do:
  ```bash
  f-hooks install && f-hooks verify --strict
  ```
- **Naming**: `F-Team` selects coding tools with `--runners claude,codex,agy,grok`; `tt` with `--harness claude,codex,gemini,antigravity,grok`. `f-bootstrap` has no `--with-hooks` flag (its hooks are on by default; `--no-hooks` skips them).

The complete snippets (guard + heartbeat) are kept here as the reference for what a fully wired runner looks like; you do not need to merge them by hand.

#### Claude Code (`~/.claude/settings.json`)

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Read|Write|Edit|MultiEdit|NotebookEdit",
        "hooks": [
          {
            "type": "command",
            "command": "$HOME/.local/bin/f-guard-safety.py --runtime claude"
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime claude --event session_start",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime claude --event tool_use",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime claude --event stop",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

Optional 9-tool Hub MCP:
```bash
claude mcp add tt-hub -- tt mcp
```

#### Codex CLI (`~/.codex/hooks.json`)

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "shell|exec_command|read_file|write_file|edit_file",
        "hooks": [
          {
            "type": "command",
            "command": "$HOME/.local/bin/f-guard-safety.py --runtime codex"
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime codex --event session_start",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime codex --event tool_use",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime codex --event stop",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

Optional Codex rules + 9-tool Hub MCP:
```bash
mkdir -p "$HOME/.codex/rules"
cp "$HOME/workspaces/F-Team/hooks/codex-safety.example.rules" "$HOME/.codex/rules/f-team-safety.rules"
codex mcp add tt-hub -- tt mcp
```

#### Antigravity / Gemini (`~/.gemini/config/hooks.json`)

```json
{
  "f-team-safety-guard": {
    "PreToolUse": [
      {
        "matcher": "run_command|read_file|write_file|edit_file",
        "hooks": [
          {
            "type": "command",
            "command": "$HOME/.local/bin/f-guard-safety.py --runtime agy",
            "timeout": 10
          }
        ]
      }
    ]
  },
  "tt-heartbeat": {
    "SessionStart": [
      {
        "type": "command",
        "command": "tt-hook-ping.sh --runtime gemini --event session_start",
        "timeout": 5
      }
    ],
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime gemini --event tool_use",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "tt-hook-ping.sh --runtime gemini --event stop",
        "timeout": 5
      }
    ]
  }
}
```

Optional 9-tool Hub MCP: merge the `antigravity` or `gemini-cli` block from [`examples/hub-mcp-client-configs.json`](../examples/hub-mcp-client-configs.json).

#### Grok CLI (`~/.grok/hooks/*.json` & `~/.grok/config.toml`)

Grok loads hook files from the drop-in directory `~/.grok/hooks/`. Save the snippet as one file there, or keep the guard and the heartbeat in separate files; `tt onboard install` writes the heartbeat part to `~/.grok/hooks/tt-heartbeat.json`. If you already wired the heartbeat through a single `~/.grok/hooks.json`, it is detected and not duplicated.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Read|Write|Edit",
        "hooks": [
          {
            "type": "command",
            "command": "$HOME/.local/bin/f-guard-safety.py --runtime grok"
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime grok --event session_start",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime grok --event tool_use",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "tt-hook-ping.sh --runtime grok --event stop",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

Optional Grok config + Hub MCP: merge `F-Team/hooks/grok-config.example.toml` and the `grok` block from [`examples/hub-mcp-client-configs.json`](../examples/hub-mcp-client-configs.json) into `~/.grok/config.toml`.

#### Graceful Fallback When Only 1–2 Runners Are Installed

| Installed Runners | What Works Automatically | What Is Safely Skipped |
|---|---|---|
| **Any single runner** (e.g. Claude Code only, or Codex only) | `f-guard-safety.py`, `tt-hook-ping.sh`, `tt-sync`, `tt-serve`, `tt-sense`, `f-verify` (`0 FAIL`) | Uninstalled runners report `SKIP` in `f-verify`; only merge hooks for the runner you use. |
| **Any 2 runners** (e.g. Claude Code + Codex or Antigravity) | Cross-runner 40% handoffs, quota fallback independent review, live heartbeats for both runners on `127.0.0.1:8764` | Remaining runners skipped cleanly with zero errors. |
| **No MCP configured** | 100% feature parity via CLI (`tt-sync`, `tt-mem`, `tt-mail`, `tt-sense`, `tt-sre`) | `tt mcp` is purely optional. |
| **Single machine (no remote SRE host)** | Full local 7-stage board, Live Studio, Decision Brain, local `tt-sre` writeback | `deploy/selfhost-hub/install-hubd.sh` and `install-webhook-pusher.sh` are opt-in. |

### Step 5: Start the Local Live UI (`127.0.0.1:8764`) & Optional Self-Hosted Hub

```bash
# Ensure ~/.local/state/tt/tasks.sqlite3 is initialized before starting tt-serve
tt-sync board

# Option A: Run in foreground (bound strictly to 127.0.0.1:8764)
tt-serve --port 8764
# Open http://127.0.0.1:8764/ (Kanban + 8-bit Live Studio) or http://127.0.0.1:8764/?view=office

# Option B (macOS only): Install as a persistent LaunchAgent (`scripts/install-ui` / `scripts/install-poll` are macOS-only)
cd "$HOME/workspaces/tracking-task"
./scripts/install-ui --python "$(which python3)" --port 8764

# Option C (Windows 11 WSL2 with systemd=true, or Linux): Install `systemd --user` units
# Keep repo & ~/.local/state/tt/ on WSL2 native Linux ext4 (never /mnt/c/...); open http://localhost:8764/ from Windows Chrome / Edge.
mkdir -p "$HOME/.config/systemd/user"
cp "$HOME/workspaces/tracking-task/deploy/wsl2-systemd/tt-serve.service.example" "$HOME/.config/systemd/user/tt-serve.service"
# Optional 0-token periodic sensing:
cp "$HOME/workspaces/tracking-task/deploy/wsl2-systemd/tt-sense.service.example" "$HOME/.config/systemd/user/tt-sense.service"
cp "$HOME/workspaces/tracking-task/deploy/wsl2-systemd/tt-sense.timer.example" "$HOME/.config/systemd/user/tt-sense.timer"
systemctl --user daemon-reload && systemctl --user enable --now tt-serve.service
# Optional: systemctl --user enable --now tt-sense.timer
```

> **Windows (WSL2)**: Native Windows and Git Bash are not supported; see [`AGENT-README.md`](../AGENT-README.md#windows--wsl2) for the Linux ext4 rule, CRLF guard (`.gitattributes` + `core.autocrlf input`), and technical rationale.

Optional always-on self-hosted Hub & SRE webhook sidecar (on your LAN/Tailscale host):

```bash
cd "$HOME/workspaces/tracking-task"

# 1. Dry-run and install tt hubd (Tailscale-only bind, persistent 0600 token file)
./deploy/selfhost-hub/install-hubd.sh --dry-run --host 100.64.0.10
# ./deploy/selfhost-hub/install-hubd.sh --host 100.64.0.10

# 2. Dry-run and install zero-restart hub-webhook-pusher sidecar (safe WEBHOOK_ENABLED=0 default)
./deploy/selfhost-hub/install-webhook-pusher.sh --dry-run
# ./deploy/selfhost-hub/install-webhook-pusher.sh

# 3. Cross-machine SRE dispatch & writeback examples
# On Control Host (enqueues [tt-sre:dispatch] for hub-webhook-pusher):
#   tt-sre dispatch acme-shop "Deploy verified release v1.2" --task-id acme-demo --sha <merge_sha> --priority P1
# On Deployment Host (posts progress writeback to tt hubd via 0600 token file):
#   tt-sre start acme-demo --project acme-shop --host deploy-host --remote --hub-url http://100.64.0.10:8780 --token-file ~/.config/tt-hub/token --no-local-task
#   tt-sre block acme-demo --project acme-shop --reason "Preflight passed; approve live reload?" --remote --hub-url http://100.64.0.10:8780 --token-file ~/.config/tt-hub/token --no-local-task
#   tt-sre done  acme-demo --project acme-shop --sha <merge_sha> --healthcheck "GET /health 200" --remote --hub-url http://100.64.0.10:8780 --token-file ~/.config/tt-hub/token --no-local-task
```

---

## 3. 3-Command End-to-End Verification (`dispatch -> spec -> dev -> review -> deploy -> done`)

With `tt-serve` running at `http://127.0.0.1:8764/`, run these three commands to watch a task light up every stage of the paired factory in real time (each command completes in `<100ms`, zero LLM tokens):

```bash
# Command 1: Register at Stage 1 (dispatch) and verify it appears on the live board
tt-sync add acme-shop "Verify F-Team + tt pairing flow" --id pairing-demo-1 --complexity C1 --state dispatch --no-wake && tt-sync board acme-shop

# Command 2: Advance across spec -> dev -> review -> deploy (watch the Live Studio & Office World light up at 127.0.0.1:8764)
tt-sync update pairing-demo-1 spec --next "Freeze contract" --no-wake && \
  tt-sync update pairing-demo-1 dev --runner claude --next "Implement slice" --no-wake && \
  tt-sync update pairing-demo-1 review --pr 1 --next "Independent review SHIP" --no-wake && \
  tt-sync update pairing-demo-1 deploy --runner sre --next "Preflight & rollout" --no-wake && \
  tt-sync board acme-shop

# Command 3: Close at Stage 7 (done), verify 0 open tasks, and check 0-token read-only sensing
tt-sync update pairing-demo-1 done --sha demo00000001 --note "Pairing smoke verified" --no-wake && \
  tt-sync board acme-shop && \
  tt-sense --dry-run --no-nudge --json
```

> **Sandbox tip**: Add `--db "$(mktemp -d)/tasks.sqlite3"` to `tt-sync` if you want to test completely outside `~/.local/state/tt/tasks.sqlite3`.

**Editing a task that has not started** — add requirements to the task that is already queued instead of registering a second one:

```bash
tt-sync add acme-shop "Checkout retry policy" --id pairing-demo-2 --complexity C1 --no-wake
tt-sync update pairing-demo-2 --title "Checkout retry + idempotency keys" --append-note "also cover duplicate webhook delivery" --no-wake
tt-sync board acme-shop      # same task, still `ready`, new title; the note history keeps both entries
tt-sync update pairing-demo-2 done --note "pairing demo cleanup" --no-wake   # tt sync has no delete: close the demo task
```

The install acceptance smoke test (dedicated `factory-smoke` project, closes its own task) is in [`AGENT-README.md`](../AGENT-README.md) §4. After the smoke test passes, onboard your first project with [`docs/PROJECT-ONBOARDING.md`](PROJECT-ONBOARDING.md) and [`F-Team` `docs/GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md).

> **Rule**: When appending requirements to an unstarted/queued task (`waiting`/`ready`/`todo`) on the same topic, prefer `tt-sync update` in-place rather than creating duplicate `tt-sync add` tasks. `state` is optional on `tt-sync update`; without it the task keeps its state and nobody is woken.

---

## 4. Complete Reference: `tt` CLIs, Entrypoints & Config Templates

All commands below are exposed in `~/.local/bin` by `./scripts/install-cli` and in `pyproject.toml` `[project.scripts]`:

| Hyphenated CLI | Unified Equivalent | Purpose |
|---|---|---|
| `tt` | `bin/tt` | Unified dispatcher (`tt --help`) |
| `tt-sync` | `tt sync` | 7-stage task ledger (`add`, `update` with optional state / `--title` / `--append-note`, `split`, `board`, `reconcile`, `archive-stale`, `sense`, `pipelines`) |
| `tt-sense` | `tt sense` | 0-token live worker, PR CI & dependency sensing engine |
| `tt-hook-ping` / `tt-hook-ping.sh` | `tt hook-ping` | `<30ms` non-blocking multi-runner heartbeat hook |
| `tt-sre` | `tt sre` | Cross-machine SRE dispatch & progress writeback (`dispatch`, `start`, `update`, `block`, `done`) |
| `tt-verify-merge` | `tt verify-merge` | Offline deterministic `git` first-parent merge verifier |
| `tt-gc` | `tt gc` | Squash-merge-aware safe worktree & branch cleanup |
| `tt-mem` | `tt mem` | Anti-rot Shared Decision Brain (`put`, `match`, `search`, `list`, `supersede`, `stale`, `export-summary`) |
| `tt-mail` | `tt mail` | Durable cross-agent mailbox (`send`, `inbox`, `claim`, `ack`, `reply`, `status`, `flush-offline`) |
| `tt-mcp` / `tt-hub-mcp` | `tt mcp` | 9-tool dual-framing stdio MCP server (`--tasks` for legacy task-register MCP) |
| `tt-hubd` | `tt hubd` | Self-hosted LAN/Tailscale HTTP Hub daemon |
| `tt-hub-sync` | `tt hub-sync` | Bidirectional incremental Hub sync (`status`, `push`, `pull`, `sync`) |
| `tt-serve` | `tt serve` (`bin/tt` / `bin/serve`) | Loopback Web UI, 8-bit Live Studio & Office World (`127.0.0.1:8764`) |
| `tt-track` | `bin/track` | Direct core task-register CLI (`migrate`, `show`, `group`, `metrics`, ...) |
| `tt-onboard` | `tt onboard` | Merge heartbeat hooks, Hub MCP and the rules block into runner configs without overwriting them (`install`, `doctor`, `rules`) |
| `tt-doctor` | `tt doctor` | Read-only install & workspace check (`codemap` delegates to `f-codemap --doctor --json` inside project repos) with sandboxed heartbeat / MCP / sync self-tests (exit `1` on `FAIL`) |
| `tt-hub-webhook-pusher` | `deploy/selfhost-hub/hub-webhook-pusher` | Zero-restart read-only outbound HTTPS SRE webhook pusher sidecar |

### Config Templates & Installers

| Repo Path | Target Location (Outside Git) | Permissions |
|---|---|---|
| [`examples/factory.toml.example`](../examples/factory.toml.example) | `~/.config/tt/factory.toml` | `chmod 600` |
| [`examples/local.json.example`](../examples/local.json.example) | `~/.config/tt/local.json` | `chmod 600` (enforced by `tt.paths`) |
| [`examples/pipelines.json.example`](../examples/pipelines.json.example) | `~/.config/tt/pipelines.json` | `chmod 600` |
| [`examples/hub-mcp-client-configs.json`](../examples/hub-mcp-client-configs.json) | Runner MCP config (merge snippet) | — |
| [`deploy/selfhost-hub/webhook-pusher-env.example`](../deploy/selfhost-hub/webhook-pusher-env.example) | `~/.config/tt-hub/webhook-pusher.env` | `chmod 600` (enforced by pusher) |
| [`scripts/install-cli`](../scripts/install-cli) | Idempotent CLI, config & skill installer (`--dry-run`, `--init-config`, `--with-skills`, `--with-hooks`, `--harness`, `--rules-file`, `--doctor`) | `0755` |
| [`scripts/install-ui`](../scripts/install-ui) | macOS LaunchAgent installer for `127.0.0.1:8764` Web UI | `0755` |
| [`deploy/wsl2-systemd/tt-serve.service.example`](../deploy/wsl2-systemd/tt-serve.service.example) | `~/.config/systemd/user/tt-serve.service` (WSL2 / Linux `systemd --user` Web UI) | `0644` |
| [`deploy/wsl2-systemd/tt-sense.service.example`](../deploy/wsl2-systemd/tt-sense.service.example) + [`tt-sense.timer.example`](../deploy/wsl2-systemd/tt-sense.timer.example) | `~/.config/systemd/user/tt-sense.{service,timer}` (optional WSL2 / Linux 0-token sensing) | `0644` |
| [`deploy/selfhost-hub/install-hubd.sh`](../deploy/selfhost-hub/install-hubd.sh) | Tailscale-only macOS LaunchAgent installer for `tt hubd` | `0755` |
| [`deploy/selfhost-hub/install-webhook-pusher.sh`](../deploy/selfhost-hub/install-webhook-pusher.sh) | Zero-restart macOS LaunchAgent installer for `hub-webhook-pusher` | `0755` |
