# `tt` (tracking-task) — Local-First Control Plane for Coding Agents

[繁體中文](README.md) · **English**

Quick Jump: [Features](#1-core-features-and-data-boundaries) · [Quick Start](#2-two-line-quick-start) · [Agent Prompt](#3-copy-paste-prompt-for-your-agent) · [Architecture](#4-architecture-and-optional-f-team-pairing) · [Custom Pipelines](#5-custom-pipelines-and-daily-workflow) · [Docs](#6-documentation)

**v0.4.2** · [Upgrade Guide](UPGRADE.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)

Check your installed version with `tt --version` (not internal MCP/hubd handshake versions). After pulling updates, run `./bin/tt doctor` from the checkout to verify against your last install receipt.

> **In one sentence**: `tt` brings scattered coding agents (Claude Code, Codex, Grok CLI, Gemini CLI, Antigravity) under one **local-first, zero-dependency** control plane — you set goals and handle high-stakes approvals while task tracking, stall sensing, decision memory, and cross-agent handoffs run locally.

Pure **Python 3.9+ stdlib** + **SQLite (WAL)**. No pip packages, no cloud account, and works standalone in two commands without `F-Team` or Orca.

> **This README is for humans** — why it exists, what it does, data boundaries, and quick start.
> **Point your AI agent to [`AGENT-README.md`](AGENT-README.md)** for the complete install procedure, doctor triage, and smoke test.

| 2.5D Pixel Office Live View (Original Cast + Pending Decisions) | 8-bit Live Studio (7-Stage Pipeline + Live Sensing + zh-TW/en Toggle) |
| :---: | :---: |
| ![2.5D Pixel Office Live View](docs/images/01-office-live.png) | ![8-bit Live Studio](docs/images/02-studio-live.png) |
| **Boss Office Unified Decision Inbox & 5-Part Plain-Language Cards** | **Global Multi-Stage Model & Fallback Settings + Instant English UI** |
| ![Boss Office Unified Decision Inbox](docs/images/03-boss-decision-card.png) | ![Global Multi-Stage Model Settings and English UI](docs/images/04-models-and-i18n.png) |

---

## 1. Core Features and Data Boundaries

| Pain point | How `tt` handles it |
|---|---|
| **Dropped tasks across parallel terminals** | **Persistent task ledger** (`tt sync`): tracks tasks along the standard 7-stage pipeline (`dispatch -> spec -> dev -> test -> review -> deploy -> done`, with a 5-stage C0/C1 fast track and 3–8 stage custom pipelines), amends unstarted tasks in place instead of spawning duplicates, and lets you adopt unlinked active sessions from the live view in one click (`register-track`). |
| **No visibility into who is actually working** | **Loopback live board**: binds strictly to `127.0.0.1` with Dashboard, Kanban, List, Trends, 8-bit Live Studio, and Office World, plus an instant Traditional Chinese / English (`zh-TW` / `en`) UI switcher across all views. |
| **Approvals buried across terminal panes** | **Boss Office unified decision inbox**: consolidates terminal permission prompts, runner questions, and task decisions into 5-part plain-language cards and writes your answers back right away. |
| **Repeating the same rules across sessions** | **Local-first decision memory & mailbox** (`tt mem` / `tt mail` / `tt mcp`): decisions live in local SQLite so agents check precedent before acting; cross-agent handoffs carry durable receipts. |
| **Silent stalls & manual model switching** | **0-token live sensing** (`tt sense` + heartbeat hooks) with passive multi-bot seats (`[projects.<slug>.collab_bots]` in `factory.toml`), plus global and per-task multi-stage model/fallback config (`tt sync models`; editable suggestion catalog in `~/.config/tt/model-catalog.json`, global defaults and per-stage settings in `~/.config/tt/models.json`, per-task overrides in a separate ledger-scoped JSON file under `~/.config/tt/`, supporting any custom model ID). |

- **Local-first & outbound boundaries**: Configs live in `~/.config/tt/` and SQLite databases (ledger, memory, mailbox) live in `~/.local/state/tt/`, strictly outside Git. The board listens on `127.0.0.1` only and needs no cloud account. For the local board and `tt sense`, outbound traffic is limited to opt-in features — self-hosted hub sync (`[hub_sync]`), external dispatch, or media embeds — plus throttled `gh` PR status checks in `tt sense` whenever an open task has a configured repo and PR number (disable with `tt sense --no-gh`); manual helpers `tt sync reconcile` and `tt verify-merge` also query GitHub or fetch from `origin` when run (pass `tt verify-merge --no-fetch` to stay offline). `tt sense` and heartbeat hooks spend **0 tokens**; any agent you wake or call uses its own model quota.
- **Custom Office character skins (local plugin)**: Ships with 100% original recolorable Office characters. You can also have your own AI draw or export custom `.png` sprites (idle/walk/work and optional chair actions) with a `skins.json` manifest into `~/.local/share/tt/office-skins/custom/` (override via `TT_OFFICE_SKINS_DIR`). The board discovers regular `.png` files via `GET /api/office/local-skins` without ever putting them in Git; see [`AGENT-README.md`](AGENT-README.md#optional-local-office-character-skins).

---

## 2. Two-Line Quick Start

**Requirements**: macOS, Linux, or Windows via **WSL2 (Ubuntu / Linux)**; Python 3.9+, Git, Bash. Run from the repo root with `~/.local/bin` on `PATH` (`export PATH="$HOME/.local/bin:$PATH"`).

```bash
./scripts/install-cli --init-config --with-skills --with-hooks --doctor   # install, wire hooks, check health; merges only, never overwrites
tt-serve --port 8764                                                       # open http://127.0.0.1:8764/ (add ?view=office for Office World)
```

> **Standalone strict check**: Without `F-Team`, run `cd "$HOME" && tt doctor --strict` from a non-Git directory so project Code Map checks are skipped until everything is green.
> **Windows users — WSL2 (Ubuntu / Linux) only**: Native Windows and Git Bash are **not supported**. Keep repos and SQLite databases on **WSL2 native Linux ext4** (never under `/mnt/c/...`), then open `http://localhost:8764/` in your Windows browser. See [`AGENT-README.md`](AGENT-README.md#windows--wsl2) and [`deploy/wsl2-systemd/`](deploy/wsl2-systemd/).

---

## 3. Copy-Paste Prompt for Your Agent

Drop these three lines into your coding agent:

```text
Read AGENT-README.md at the root of this repo and complete the tt install and health check; merge only, never overwrite my existing config files.
Use Scenario A for standalone tt, or Scenario B if F-Team is also present (treating F-Team's skills/factory-setup-doctor/SKILL.md as the source of truth).
Fix any warnings or failures and re-run tt doctor --strict until green (use tt doctor --harness all --strict only if every supported runner is installed), run the 30-second smoke test, and summarize what you changed in plain English.
```

---

## 4. Architecture and Optional F-Team Pairing

```mermaid
flowchart LR
    YOU["You<br/>Set goals & approve decisions"] --> AG["Coding Agents"]
    AG <-->|"tt sync / tt mem / tt mail"| DB[("Local SQLite<br/>Ledger + Memory + Mailbox")]
    HOOK["Heartbeat Hook + tt sense<br/>0 tokens"] --> DB
    DB --> UI["127.0.0.1:8764<br/>Board + 8-bit Studio + Office World"]
    UI --> YOU
```

Standalone `tt` already includes the ledger, sensing, decision memory, and live board. If you also want safety hooks, review gates, and multi-agent workflow templates, pair it with [`F-Team`](https://github.com/chemistrywow31/F-Team):

| | Standalone `tt` | `F-Team` + `tt` paired |
|---|---|---|
| **Scope** | Task ledger, live board, Boss decision inbox, 0-token sensing, decision memory, mailbox, MCP, and custom pipelines. | **`F-Team`** adds workflow discipline, safety hooks, and cross-runner skills (`task-loop`, `product-discovery`); **`tt`** provides the live control plane, board, and local memory. |
| **Install & check** | [`AGENT-README.md`](AGENT-README.md) Scenario A; verify from a non-project dir with `cd "$HOME" && tt doctor --strict`. | Follow `F-Team`'s `skills/factory-setup-doctor/SKILL.md` (single source of truth via `f-bootstrap --with-skills`; `tt` ships no duplicate); verify with `f-verify --strict` + `f-hooks verify --strict` + `tt doctor --strict`. |

---

## 5. Custom Pipelines and Daily Workflow

`pipeline-builder` ([`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md)) works standalone with `tt`: a 5-question interview builds a 3–8 stage blueprint in `~/.config/tt/pipelines.json`, and the board picks up changes over **SSE** typically without a restart:

```bash
./scripts/install-cli --with-skills                                       # link the pipeline-builder skill
tt sync pipelines validate <file> && tt sync pipelines apply <file>       # validate Schema v1 and apply
```

Once installed, day-to-day usage comes down to three habits: open the board at `http://127.0.0.1:8764/` (`?view=office` for Office World), check open work with `tt-sync board`, and verify setup health with `tt doctor`.

---

## 6. Documentation

| What you need | Read | Audience |
|---|---|---|
| Install, doctor triage, `WARN` / `FAIL` fixes, 30-second smoke test | [`AGENT-README.md`](AGENT-README.md) | AI Agents |
| Project onboarding, `factory.toml`, task slicing, startup modes | [`docs/PROJECT-ONBOARDING.md`](docs/PROJECT-ONBOARDING.md), [`F-Team` Getting Started](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md) | Humans & Agents |
| Daily CLI runbook (ledger, sensing, decision memory, mailbox) | [`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md) | AI Agents |
| Full architecture and command reference | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Humans & Agents |
| `F-Team` + `tt` two-repo split and integration details | [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md) | Humans & Agents |
| Contributing to this repo (rules, isolated tests, guardrails) | [`AGENTS.md`](AGENTS.md), [`docs/CODEMAP.md`](docs/CODEMAP.md) | Contributors & Agents |
