# Upgrade tt

Update your original checkout to the intended release. Put its install prefix’s `bin` directory first on PATH.
Run `./bin/tt doctor` and compare the `version` check with [VERSION](VERSION).
If the receipt is newer, confirm the checkout before downgrading. Read the [change history](CHANGELOG.md) and review the checklist below.

Preview `./scripts/install-cli` and `tt onboard install` with `--dry-run` (for the macOS UI LaunchAgent plist, preview with `./scripts/render-ui-plist` instead; `scripts/install-ui` does not accept `--dry-run`). Keep any custom prefix and runner choices. Use `--harness none` if you previously skipped harness wiring. From the checkout, run

```bash
./scripts/install-cli --init-config --with-skills && tt onboard install
```

Run `tt doctor --strict` until green, following [the repair guide](AGENT-README.md). Confirm `${XDG_CONFIG_HOME:-$HOME/.config}/tt/installed-version` matches `VERSION` with mode `0600`.
The marker records the last successful installer step. Check all components even if it matches. Keep existing user settings and databases. No schedule is activated.

## v0.4.1 → v0.4.2

This patch release adds the MIT [LICENSE](LICENSE), moves Office World to 100% original recolorable characters with an optional local custom-skin plugin (`/api/office/local-skins`, `~/.local/share/tt/office-skins/custom/skins.json`, overridable via `TT_OFFICE_SKINS_DIR`), adds full Traditional Chinese / English (`zh-TW` / `en`) frontend i18n, hides the RPG guild entry by default (`ENABLE_RPG_VIEW = false`), addresses community issues #11 and #13 (active display and one-click `register-track` binding for unlinked sessions, honest quick-dispatch delivery status, and placeholder `owner_bot` checks in `tt doctor`), adds passive multi-bot collaborative sensing (`[projects.<slug>.collab_bots]`), delegates Code Map v2 checks in `tt doctor`, and adds four real sandbox screenshots plus local custom-skin guidance in [README.md](README.md) and [AGENT-README.md](AGENT-README.md).

### Upgrade steps (`v0.4.1` → `v0.4.2`)

1. **Update checkout, CLI wrappers, and receipt**:
   No database schema migration is required between `v0.4.1` and `v0.4.2`.

```bash
./scripts/install-cli --init-config --with-skills && tt onboard install
```

2. **Restart any running Web UI process (required)**:
   `v0.4.2` adds new static frontend modules (such as `/i18n.js`) and new endpoints (`/api/office/local-skins`, `/api/studio/register-track`). Restart your running UI service (`launchctl kickstart -k gui/$(id -u)/<label>`, `systemctl --user restart tt-serve.service`, or restart `tt serve` with your existing flags/env) and hard-reload the browser tab.

| Upgrade checklist | Auto-applied idempotently | Manual / opt-in |
|---|---|---|
| New CLIs | None (`tt doctor` automatically gains Code Map v2 delegation and placeholder `owner_bot` diagnostics). | None |
| New Skills | None | Paired users can run F-Team’s `factory-setup-doctor` in Upgrade Mode. |
| New Hooks | None (`tt onboard install` preserves custom hooks). | None |
| New Rules | Updated documentation for local custom skins, short-pointer mailbox workflow, and operational boundaries in [README.md](README.md), [AGENT-README.md](AGENT-README.md), and [LLM-TT-OPERATIONS.md](docs/LLM-TT-OPERATIONS.md). | None |
| New DB Migrations | None (existing `v0.4.1` task ledger and Hub DB require no schema changes). | None |
| New Config Keys | Optional `[projects.<slug>.collab_bots]` in `~/.config/tt/factory.toml` (defaults to empty). | **Required if Web UI is running**: restart the UI process after updating to `v0.4.2`. Optional: place custom character `.png` sprites and `skins.json` under `~/.local/share/tt/office-skins/custom/` (or set `TT_OFFICE_SKINS_DIR`) and add `[projects.<slug>.collab_bots]` entries as needed. |

## v0.4.0 → v0.4.1

This patch release hardens Web UI error handling and opt-in reverse-proxy origin support (`TT_ALLOWED_ORIGINS`, community issue #8), automatically retires unanswered open `decision` cards when leaving `decision` state (community issue #9), makes `tt-sense` resolve cleanly under minimal `launchd` `PATH` once the UI process is restarted on `v0.4.1` without reinstalling plists (community issue #10), adds additive task-ledger migration `007_task_event_cursor.sql` with `tt sync events` and optimistic-concurrency `tt sync update` receipts, adds stepped stall-nudge backoff (with automatic `0600` pre-upgrade Hub backup before adding `nudge_cooldown` columns) and unified mailbox recipient validation, and improves Office World NPC diagonal routing.

### Upgrade steps (`v0.4.0` → `v0.4.1`)

1. **Update checkout, CLI wrappers, hooks, and task ledger (`007_task_event_cursor.sql`)**:
   Run `tt-sync board` once before calling read-only `tt-sync events --since 0 --json` or machine-mode `tt-sync update --json` (both return `migration_required`, exit `2`, on a `v0.4.0` ledger until `tt-sync board` applies `007_task_event_cursor.sql` with an automatic `backup/tasks.pre-007-*.sqlite3` snapshot).

```bash
./scripts/install-cli --init-config --with-skills && tt onboard install && tt-sync board
```

2. **Restart any running Web UI process (required)**:
   `v0.4.1` serves a new static module `/http-json.js` imported by `/app.js` and updates `src/tt/ui/sense.py`. An already-running `v0.4.0` UI process keeps its startup resource map and returns HTTP `404` for `/http-json.js` (and will not load the new `sense.py`) until restarted. Have the service owner schedule a restart while preserving any custom port, install prefix, label, and environment variables:
   - macOS `launchd` service: `launchctl kickstart -k gui/$(id -u)/<label>` (default label `local.tracking-task.ui`)
   - Linux / WSL2 `systemd --user` service: `systemctl --user restart tracking-task-ui`
   - Foreground / manual service: stop and start `tt serve` again with your usual flags and environment

   After restarting, reload the browser tab and confirm both `/app.js` and `/http-json.js` return HTTP `200` and the board loads normally.

3. **Optional macOS LaunchAgent plist refresh**:
   Restarting the existing `launchd` job in Step 2 is sufficient for `tt-sense` fallback (`~/.local/bin` and checkout `bin/tt`) to take effect. Only if you also want to prepend `~/.local/bin` (or a custom `--bin-dir`) to the plist `PATH`, preview with `./scripts/render-ui-plist --python /abs/path/to/python3` and reinstall with `./scripts/uninstall-ui && ./scripts/install-ui --python /abs/path/to/python3` (passing your existing `--port`, `--bin-dir`, and `TT_UI_LABEL` if customized).

| Upgrade checklist | Auto-applied idempotently | Manual / opt-in |
|---|---|---|
| New CLIs | `tt sync events` and `tt sync update` conditional/receipt flags (`--expect-rev`, `--expect-cursor`, `--idempotency-key`, `--origin`, `--causation-id`, `--json`) are available through `tt` / `tt-sync` launchers once the ledger has `007_task_event_cursor.sql`. | Run `tt-sync board` once after upgrading before calling read-only `tt-sync events --since 0 --json` or machine-mode `tt-sync update --json`. |
| New Skills | None | Paired users can run F-Team’s `factory-setup-doctor` in Upgrade Mode. |
| New Hooks | None (`tt onboard install` preserves custom hooks). | None |
| New Rules | Updated operational guidance in [LLM-TT-OPERATIONS.md](docs/LLM-TT-OPERATIONS.md), [PROJECT-ONBOARDING.md](docs/PROJECT-ONBOARDING.md), and [ARCHITECTURE.md](docs/ARCHITECTURE.md). | None |
| New DB Migrations | **Task ledger (`tasks.sqlite3`)**: additive `007_task_event_cursor.sql` is auto-applied idempotently (with automatic `backup/tasks.pre-007-*.sqlite3` snapshot and `event` backfill) on the first `tt-sync` call such as `tt-sync board`. **Hub DB (`hub.sqlite3`)**: separate from task-ledger `007`, the first writable `connect_hub()` on an existing `v0.4.0` Hub DB automatically writes one `0600` backup (`backup/<db_stem>.pre-nudge-cols-<timestamp>.sqlite3`) before adding `task_state`, `task_stage`, and `task_last_at` to `nudge_cooldown` (idempotent; new DBs and subsequent opens create no backup; do not run task-ledger migrations against the Hub DB). | Run `tt-sync board` once before using `tt-sync events --since 0 --json` or `tt-sync update --json` on an existing `v0.4.0` task ledger. |
| New Config Keys | `[sense]` adds defaults `nudge_backoff_multiplier = 2.0` and `nudge_max_cooldown_min = 480`; `[defaults] owner_bot` no longer falls back to placeholder `bot:Lead`. | **Required if Web UI is running**: restart the UI process after pulling `v0.4.1` (Step 2 above) and verify `/app.js` and `/http-json.js` both return `200`. Replace any placeholder `owner_bot = "bot:Lead"` in `~/.config/tt/factory.toml` with a concrete bot/label (e.g. `bot:ProjectLead`). Optional: set `TT_ALLOWED_ORIGINS` (comma-separated exact `http(s)://host[:port]` origins) for reverse-proxied UI access; optionally reinstall the macOS plist (Step 3 above) to also expose `~/.local/bin` in `launchd` `PATH`. |

## v0.3.0 → v0.4.0

This minor release adds Effective Model Config with `catalog_missing` graceful degradation, Requirement Groups and `?view=trends` reports, Pending Approvals zero-amnesia decision cards with cross-runner hooks, Office World 2.0 empty-desk hiding and new pixel characters, Hub/sensing/event-gate convergence, and official Windows/WSL2 support with [PROJECT-ONBOARDING.md](docs/PROJECT-ONBOARDING.md) and the standalone 5-question `pipeline-builder` skill.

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
