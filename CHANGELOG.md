# tt changelog

[Upgrade instructions](UPGRADE.md) give the command that applies the automatic column. Check [VERSION](VERSION) for the current release.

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
