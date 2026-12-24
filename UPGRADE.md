# Upgrade tt

Update your original checkout to the intended release. Put its install prefix’s `bin` directory first on PATH.
Run `./bin/tt doctor` and compare the `version` check with [VERSION](VERSION).
If the receipt is newer, confirm the checkout before downgrading. Read the [change history](CHANGELOG.md) and review the checklist below.

Preview each installer with `--dry-run`. Keep any custom prefix and runner choices. Use `--harness none` if you previously skipped harness wiring. From the checkout, run

```bash
./scripts/install-cli --init-config --with-skills && tt onboard install
```

Run `tt doctor --strict` until green, following [the repair guide](AGENT-README.md). Confirm `${XDG_CONFIG_HOME:-$HOME/.config}/tt/installed-version` matches `VERSION` with mode `0600`.
The marker records the last successful installer step. Check all components even if it matches. Keep existing user settings and databases. No schedule is activated.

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
