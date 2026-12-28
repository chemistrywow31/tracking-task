# tt changelog

[Upgrade instructions](UPGRADE.md) give the command that applies the automatic column. Check [VERSION](VERSION) for the current release.

## [0.4.1] — v0.4.0 → v0.4.1

This patch release hardens Web UI error handling and reverse-proxy origin support, converges decision-card lifecycle retirement, ensures `tt-sense` resolves cleanly under minimal `launchd` environments once the UI process is restarted on `v0.4.1` (without reinstalling plists), adds task-level optimistic-concurrency updates and event replay (`007_task_event_cursor.sql`), adds stepped stall-nudge backoff (with automatic `0600` pre-upgrade Hub backup before adding `nudge_cooldown` columns) and unified mailbox recipient validation, and improves Office World NPC diagonal routing.

### Highlights
- **Web UI error handling & reverse-proxy origin allowlist (Addresses community issue #8)**:
  - Unified non-JSON and non-2xx HTTP error handling across frontend views via [http-json.js](src/tt/ui/static/http-json.js), surfacing decision query failures cleanly instead of crashing on non-JSON responses. **Upgrade note**: restart any running Web UI process after pulling `v0.4.1` so the server registers `/http-json.js` alongside `/app.js`, then reload the page and confirm both return HTTP `200`.
  - Added explicit opt-in reverse-proxy origin support via comma-separated `TT_ALLOWED_ORIGINS` (strict fail-closed validation on exact `http(s)://host[:port]` origins) while keeping the `127.0.0.1` loopback bind, `Host` allowlist, and `X-CSRF-Token` check enforced.
  - Separated HTTP `403` diagnostics for `origin` vs `csrf` rejections and added bounded request-body draining (`250ms` deadline / `256 KiB` cap) so early-4xx responses return cleanly without connection resets.
- **Decision-card lifecycle convergence & CLI guardrails (Addresses community issue #9)**:
  - Leaving `decision` state via `tt sync update` (or UI transitions) now automatically retires unanswered open `decision` cards on that task while preserving independent non-decision confirmation cards.
  - Tightened decision-card scope, CLI conflict gates, answer guards, and read-side stale-card filtering to prevent invisible or lingering decision cards.
- **Minimal-PATH `tt-sense` resolution & macOS UI LaunchAgent PATH (Addresses community issue #10)**:
  - `resolve_binary()` in [sense.py](src/tt/ui/sense.py) now falls back to `~/.local/bin/<name>` and the checkout’s own `bin/tt` (`tt sense`) when `PATH` is minimal (such as macOS `launchd`), taking effect after restarting the running UI process without needing to reinstall the LaunchAgent plist.
  - [render-ui-plist](scripts/render-ui-plist) and [install-ui](scripts/install-ui) now prepend `$HOME/.local/bin` (configurable via `--bin-dir`) to the generated LaunchAgent `PATH` for fresh or optional reinstalls.
- **Task-level conditional updates, idempotent receipts & event replay (`007_task_event_cursor.sql`)**:
  - Added additive SQLite migration [007_task_event_cursor.sql](src/tt/migrations/007_task_event_cursor.sql) (`task_event_cursor` table, per-task/per-project indexes, and `task_event_cursor_after_insert` trigger with automatic `backup/tasks.pre-007-*.sqlite3` snapshot and backfill), auto-applied idempotently on the first `tt-sync` call such as `tt-sync board`.
  - Added `tt sync events` (`--since`, `--limit`, `--task`, `--project`, `--json`) for incremental cursor replay and `tt sync update` conditional/idempotent receipt flags (`--expect-rev`, `--expect-cursor`, `--idempotency-key`, `--origin`, `--causation-id`, `--json`; exit `5` on CAS/cursor/idempotency conflict). Run `tt-sync board` once after upgrading an existing ledger before invoking read-only `tt-sync events` or machine-mode `tt-sync update --json`.
- **Stepped stall-nudge backoff, stall recovery, Hub pre-upgrade backup & unified mailbox recipient guard**:
  - Added stepped/exponential cooldown backoff for consecutive stall nudges (`nudge_backoff_multiplier`, `nudge_max_cooldown_min`), automatic stall-reset on recovery, and project-scoped order-independent shared review/worker binding in `tt sense`.
  - Added automatic `0600` pre-upgrade SQLite backup (`backup/<db_stem>.pre-nudge-cols-<timestamp>.sqlite3`) in [store.py](src/tt/hub/store.py) before adding `task_state`, `task_stage`, and `task_last_at` to `nudge_cooldown` on an existing `v0.4.0` Hub DB (idempotent; skipped on fresh DBs and subsequent opens).
  - Enforced unified mailbox recipient validation across `tt mail`, `tt mcp`, `tt hubd`, `tt sense`, `tt sre`, and the Web UI: rejects placeholder recipients such as `bot:Lead`, trims unstripped targets, handles read-only legacy DBs safely, and hardens offline queue / SRE writeback paths.
- **Office World NPC diagonal routing & side-walk sprite stability**:
  - Improved Office World NPC diagonal pathfinding routes and stabilized the side-walk sprite frames (`right_walk_b.png`, `right_walk_b_z.png`).

| Upgrade checklist | Auto-applied idempotently | Manual / opt-in |
|---|---|---|
| New CLIs | `tt sync events` subcommand and `tt sync update` conditional/receipt flags (`--expect-rev`, `--expect-cursor`, `--idempotency-key`, `--origin`, `--causation-id`, `--json`) are available through existing `tt` / `tt-sync` launchers once `007_task_event_cursor.sql` is applied. | Run `tt-sync board` once on an existing `v0.4.0` ledger before calling read-only `tt-sync events --since 0 --json` or machine-mode `tt-sync update --json`. |
| New Skills | None (existing `pipeline-builder` skill unchanged). | Paired users can run F-Team’s `factory-setup-doctor` in Upgrade Mode. |
| New Hooks | None (`tt onboard install` remains idempotent and preserves custom hooks). | None |
| New Rules | Conditional update, event-cursor replay, and concrete `owner_bot` rules documented in [LLM-TT-OPERATIONS.md](docs/LLM-TT-OPERATIONS.md), [PROJECT-ONBOARDING.md](docs/PROJECT-ONBOARDING.md), and [ARCHITECTURE.md](docs/ARCHITECTURE.md). | None |
| New DB Migrations | **Task ledger**: additive `007_task_event_cursor.sql` is auto-applied idempotently (with automatic `backup/tasks.pre-007-*.sqlite3` backup and event backfill) on the first `tt-sync` invocation such as `tt-sync board`. **Hub DB**: distinct from task-ledger `007`, the first writable open of an existing `v0.4.0` Hub DB automatically writes one `0600` backup (`backup/<db_stem>.pre-nudge-cols-<timestamp>.sqlite3`) before adding `task_state`, `task_stage`, and `task_last_at` to `nudge_cooldown`. | Run `tt-sync board` once before calling read-only `tt-sync events --since 0 --json` or machine-mode `tt-sync update --json` on an existing ledger. |
| New Config Keys | `[sense]` defaults to `nudge_backoff_multiplier = 2.0` and `nudge_max_cooldown_min = 480`; `[defaults] owner_bot` no longer defaults to the placeholder `bot:Lead`. | **Required if Web UI is running**: restart the running UI process (e.g. `launchctl kickstart -k gui/$(id -u)/<label>`, `systemctl --user restart tracking-task-ui`, or restart `tt serve`, preserving custom port/prefix/label/env) and verify `/app.js` and `/http-json.js` both return `200`. Replace any placeholder `owner_bot = "bot:Lead"` in `~/.config/tt/factory.toml` with a concrete label (e.g. `bot:ProjectLead`). Optional: set `TT_ALLOWED_ORIGINS` for reverse-proxied UI access; macOS LaunchAgent users may optionally preview with `./scripts/render-ui-plist` and reinstall via `./scripts/uninstall-ui` and `./scripts/install-ui --python /abs/python3` (plus optional `--bin-dir`) to also expose `~/.local/bin` in `launchd` `PATH`. |

## v0.3.0 → v0.4.0

This minor release adds out-of-the-box model configuration degradation, requirement groups and trend reporting, zero-amnesia pending approval cards, Office World 2.0 polish, hub/sensing event-gate convergence, and official Windows/WSL2 onboarding.

### Highlights
- **Effective Model Config & `catalog_missing` graceful degradation**: Unified `tt sync models` effective configuration resolution and receipt tracking, with clean out-of-the-box UI fallback when no model catalog file is configured (zero broken banners, zero HTTP 503 responses on blank `HOME`).
- **Requirement Groups & `?view=trends` development reports**: Optional additive SQLite schema (`006_req_groups.sql`, enabled via `tt-track migrate --req-groups`) grouping related tasks under requirement groups, paired with a `?view=trends` dashboard for PR throughput, delivered task counts, and period-over-period delivery trends.
- **Pending Approvals zero-amnesia decision cards & cross-runner hooks**: Persistent pending-approval cards and review inbox integration so human decisions are never lost across turns, alongside unified cross-runner hook wiring.
- **Office World 2.0**: Manual hiding of empty project desks (which reappear automatically when new work arrives) for cleaner floor layouts, plus expanded pixel characters, chair actions, and diorama polish.
- **Hub, sensing & event-gate convergence**: Tighter deduplication, idle/stall classification, and loopback durability across `tt sense`, `tt hubd`, `tt hub-sync`, and `tt mcp`.
- **Windows/WSL2 support, project onboarding & standalone `pipeline-builder`**: Official WSL2 guide and `systemd --user` templates in [deploy/wsl2-systemd/](deploy/wsl2-systemd/) with LF `.gitattributes` protection, a dedicated [PROJECT-ONBOARDING.md](docs/PROJECT-ONBOARDING.md) guide, and the standalone 5-question [pipeline-builder](skills/pipeline-builder/SKILL.md) workflow (3–8 stations with live SSE reload via `tt sync pipelines`).

| Upgrade checklist | Auto-applied idempotently | Manual / opt-in |
|---|---|---|
| New CLIs | `tt sync models` and `tt sync pipelines` subcommands are available immediately through existing `tt` / `tt-sync` launchers. | None |
| New Skills | Standalone `pipeline-builder` skill updated to 5-question 3–8 station blueprints via `./scripts/install-cli --with-skills`. | Paired users can also run F-Team’s `factory-setup-doctor` in Upgrade Mode. |
| New Hooks | `tt onboard install` merges missing baseline cross-runner hook entries without overwriting custom hooks. | Re-run with `--harness` selection if you add a new runner; see [AGENT-README.md](AGENT-README.md). |
| New Rules | Portable onboarding and WSL2 ext4 rules documented in [AGENT-README.md](AGENT-README.md) and [PROJECT-ONBOARDING.md](docs/PROJECT-ONBOARDING.md). | WSL2 users can install [deploy/wsl2-systemd/](deploy/wsl2-systemd/) user units if desired. |
| New DB Migrations | None (existing SQLite ledgers remain compatible without migration). | Optional additive `006_req_groups.sql` for requirement groups — run `tt-track migrate --req-groups` (idempotent; re-running reports `already_applied`). |
| New Config Keys | None. Model settings degrade cleanly (`catalog_missing` safe default) when optional files are absent. | Optional on-demand `0600` files `~/.config/tt/models.json` and `~/.config/tt/task-model-overrides.json` for global/per-task model settings (plus optional `~/.config/tt/pipelines.json`). |

## v0.2.0 → v0.3.0

This minor release makes checkout and installation versions visible from the CLI and doctor.

| Upgrade checklist | Auto-applied idempotently | Manual / opt-in |
|---|---|---|
| New CLIs | Existing `tt` and dispatcher aliases gain `--version`. | None |
| New Skills | None | Paired users can run F-Team’s factory-setup-doctor. |
| New Hooks | None. Onboarding merges missing baseline entries for detected harnesses. | Review the harness selection before applying. |
| New Rules | The doctor compares the installation receipt against `VERSION`. | Review Upgrade Mode in [AGENT-README.md](AGENT-README.md). |
| New DB Migrations | None. Existing onboarding still initializes absent databases. | None |
| New Config Keys | None. A separate `installed-version` receipt records installation. | None |

## Baseline v0.2.0

The package metadata already identified v0.2.0. That release included the unified CLI, pipeline-builder skill, harness onboarding, migrations and strict doctor. Older installations have no receipt. Treat them as `unknown (pre-versioning)` and review the full checklist above.
