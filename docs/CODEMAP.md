# `tt` — 專案架構地圖（CODEMAP）

> **用途**：開工前先讀此地圖定位模組與既有可複用函式，避免全倉暴力 grep 與重複造輪子。
> **刷新指令**：`f-codemap . --write`（搭配 `F-Team` 時，僅在新增／搬移模組、入口或共用 helper 時刷新；嚴格維持 ≤180 行）。

## 1. 關鍵架構備註
<!-- MANUAL_NOTES_START -->

| Status | Layer / Area | Paths | Responsibility & Maintenance Policy |
|---|---|---|---|
| **Active Core** | Unified CLI & External Config | `bin/tt`, `scripts/install-cli`, `src/tt/__main__.py`, `src/tt/config.py`, `examples/factory.toml.example`, `examples/local.json.example`, `examples/pipelines.json.example`, `examples/hub-mcp-client-configs.json` | Unified `tt` + hyphenated `tt-*` dispatcher, idempotent CLI/config/skill installer, and Python 3.9+ stdlib externalized config templates (zero hardcoded private config) |
| **Active Core** | Anti-Rot Shared Decision Brain & Hub | `src/tt/hub/store.py`, `src/tt/hub/mem_cli.py`, `src/tt/hub/mail_cli.py`, `src/tt/hub/mcp_server.py`, `src/tt/hub/hubd.py`, `src/tt/hub/sync_client.py` | 6-step `mem_match()`, durable mailbox, 9-tool stdio MCP server, self-hosted HTTP Hub (`tt hubd`), bidirectional sync (`tt hub-sync`) |
| **Active Core** | Factory Operations & 0-Token Sensing | `src/tt/ops/sync_cli.py`, `src/tt/ops/sense_cli.py`, `src/tt/ops/hook_ping.py`, `src/tt/ops/sre_cli.py`, `src/tt/ops/verify_merge.py`, `src/tt/ops/gc_cli.py`, `hooks/` | Anti-drop 7-stage backlog & auto-relay (`tt sync`), 0-token live sensing (`tt sense`), `<30ms` direct runtime heartbeat hook (`tt hook-ping` & `hooks/` templates), cross-machine SRE writeback (`tt sre`), first-parent merge verification (`tt verify-merge`), squash-safe cleanup (`tt gc`) |
| **Active Core** | Self-Hosted Hub Deployment | `deploy/selfhost-hub/install-hubd.sh`, `deploy/selfhost-hub/com.tt.hubd.plist.template`, `deploy/selfhost-hub/hub-webhook-pusher`, `deploy/selfhost-hub/install-webhook-pusher.sh` | Tailscale-only Hub LaunchAgent installer with persistent `0600` `--token-file` + zero-restart read-only outbound HTTPS SRE webhook pusher sidecar |
| **Active Core** | Core Task Register & Migrations | `bin/track`, `src/tt/cli.py`, `src/tt/core_ops.py`, `src/tt/merge.py`, `src/tt/deps.py`, `src/tt/milestones.py`, `src/tt/paths.py`, `src/tt/compat.py` (Windows-safe fcntl/O_NOFOLLOW/fchmod shims), `src/tt/schema.sql`, `src/tt/migrate.py`, `src/tt/migrations/` | Transactional task ledger, additive SQLite migrations with backup, dependency & merge-receipt invariants |
| **Active Core** | Requirement Groups & Metrics | `src/tt/groups.py`, `src/tt/group_bridge.py`, `src/tt/metrics.py`, `src/tt/ui/groups_api.py` | Requirement group CRUD, O(1) progress rollups, and Web UI API |
| **Active Core** | Loopback Web UI, 8-bit Live Studio & Interactive Office World | `bin/serve`, `src/tt/ui/server.py`, `src/tt/ui/store.py`, `src/tt/ui/dbconn.py`, `src/tt/ui/pipelines.py`, `src/tt/ui/sense.py`, `src/tt/ui/office.py`, `src/tt/ui/blocked_asks.py`, `src/tt/ui/dashboard.py`, `src/tt/ui/projects.py`, `src/tt/ui/events.py`, `src/tt/ui/static/`, `src/tt/ui/static/office/` (`office-packs.js`, `office-cards.js`, `office-render.js`, `office-sim.js`, `office-view.js` entry + its view modules `office-chrome-defs.js`, `office-dialogue.js`, `office-panels.js`, `office-popovers.js`, `office-input.js`, `office-snapshot.js`), `skills/pipeline-builder/SKILL.md` | `127.0.0.1` web dashboard (static `ETag`/`Last-Modified`/`304`, `/api/*` `no-store`, cached `/api/tasks` bytes), SSE live updates (`changed` for content, `sense` for heartbeats), in-process-safe SQLite readers (`dbconn.reader`), dynamic pipeline blueprints, sensing bridge (`TT_HUB_DB`), 8-bit pixel studio, and Style C Office World 2.0 (`?view=office`: pluggable Office Packs, Modular Role Cards, Decision Memory, 5-mode AgentRelayAdapter, WebAudio Lo-Fi synth) |
| **Active Core** | Documentation & AI Runbook | `README.md`, `docs/PAIRING-WITH-F-TEAM.md`, `docs/LLM-TT-OPERATIONS.md`, `docs/OFFICE-EXTENSIBILITY.md`, `docs/CODEMAP.md` | Public architecture overview, two-repo `F-Team` pairing quickstart, LLM operations reference, and zero-lock-in Office Pack & AgentRelay extensibility guide |
| **Active Core** | Sandbox Tests & Public Hygiene Audit | `scripts/test`, `scripts/audit-public`, `tests/hub/`, `tests/ops/`, `tests/core/`, `tests/ui/` | Isolated temp-DB tests and zero-leak public publication scanner |
| **Frozen Legacy** | Model Routing & Quota | `src/tt/catalog.py`, `src/tt/routing.py`, `src/tt/quota.py` | Maintained for backward-compatibility tests only; do not expand |
| **Frozen Legacy** | Task-Parallel Judge & Live Slots | `src/tt/task_parallel.py`, `src/tt/parallel_judge.py`, `src/tt/spec_delivery.py`, `src/tt/live_slots.py`, `src/tt/ui/parallel_api.py` | Maintained for backward-compatibility tests only; do not expand |
| **Frozen Legacy** | Multi-Harness SPI & Legacy Register MCP | `src/tt/harnesses/`, `src/tt/mcp_server.py` | Legacy `bin/track mcp` & SPI retained for existing core tests; new MCP tools go in `src/tt/hub/mcp_server.py` |
| **Frozen Legacy** | Legacy Poller & Import Shims | `src/tt/event_source.py`, `src/tt/shadow.py`, `src/tt/delivery.py`, `src/tt/legacy_from_ccwatch.py` | Legacy migration/polling shims; do not expand |

- **Isolation Red Line**: Always run tests against temporary state directories (`TT_TEST_SANDBOX=1`, `--db`, `--hub-db`, or temp `TT_FACTORY_CONFIG`). Never touch live user DBs or running UI services during development or tests.
- **Office View Split (PR-5b)**: `office-view.js` is the single entry and coordinator (`app.js` imports only it; every public symbol is re-exported there). Pure labels/icons/helpers live in `office-chrome-defs.js`; each feature module exports one `createOffice*(ctx)` factory returning `{ link, api }`, reads shared mutable state through `state.*` accessors published by the owning module, and imports only `office-chrome-defs.js` or engine modules (one-way, no sibling imports). `tests/ui/js/office_view_family.mjs` lists the family for source and hygiene scans; `tests/ui/js/test_office_pr5b_split.mjs` guards the contract.
- **Public Hygiene Red Line**: Never commit personal paths, private repositories, internal bot rosters, or secrets; keep personal overrides in `~/.config/tt/factory.toml`.
<!-- MANUAL_NOTES_END -->

## 2. 主要入口點（Entrypoints）
- `src/tt/__main__.py`
- `src/tt/cli.py`
- `src/tt/ui/server.py`

## 3. 既有共用模組與可複用函式（寫新函式前先查這裡）
| 模組路徑 | 核心公開函式／類別 |
|---|---|
| `src/tt/core_ops.py` | `OpError, compute_metrics, task_snapshot, intake, next, claim_task` |
| `src/tt/hub/store.py` | `SecretLeakError, ConfidentialRedLineError, get_hub_db_path, get_tasks_db_path, parse_meta, format_meta` |
| `src/tt/hub/sync_client.py` | `resolve_client_env_path, load_client_env, collect_push_payload, do_push, do_pull, resolve_endpoint` |
| `src/tt/ui/store.py` | `Error, require, digest, scan, connection, rows` |

## 4. 功能模組索引表（Directory -> Key Files & Symbols）
| 模組區域 | 檔案數 | 代表檔案與公開符號 |
|---|---:|---|
| `src/tt/ui` | 49 | `office-chrome-defs.js` (BOSS_CHAIR_REACH_PX, resolveOfficeEAction, isBossNearChair, E_CARD_ACTIONS; re-exported by `office-view.js`); `store.py` (Error, require, digest, scan); `studio.js` (DEMO_STEP_COUNT, SFX_STORAGE_KEY, NON_DEV_LINE_PROJECTS, RECENT_CLOSED_WINDOW_SEC) |
| `src/tt` | 29 | `cli.py` (digest, connect, transaction, cursor); `catalog.py` (CatalogError, locate, hint, zoned); `task_parallel.py` (ScopeError, canonical, is_int, check) |
| `src/tt/harnesses` | 10 | `spi.py` (SpiError, canonical_json, sha256_hex, has_sensitive_data); `builtin.py` (PresetHarnessAdapter, ClaudeCodeAdapter, CodexAdapter, AgyAdapter); `notifiers.py` (backoff_seconds, enqueue_notification, NotifierSink, MemoryNotifier) |
| `src/tt/hub` | 7 | `store.py` (SecretLeakError, ConfidentialRedLineError, get_hub_db_path, get_tasks_db_path); `hubd.py` (check_decision_redline, check_mail_redline, HubService, HubHTTPServer); `mail_cli.py` (cmd_send, cmd_inbox, cmd_claim, cmd_ack) |
| `src/tt/ops` | 7 | `sync_cli.py` (ensure_tasks_db, connect_tasks_db, normalize_stage, parse_after_args); `sre_cli.py` (cmd_dispatch, cmd_progress, main); `gc_cli.py` (get_live_runner_worktrees, list_worktrees, is_worktree_clean, get_gh_repo); `sense_cli.py` (parse_worktree_ps, fetch_runner_ps, derive_pr_ci, fetch_gh_pr) |
