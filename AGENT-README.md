# `tt` (`tracking-task`) — Agent Install & Verify Entry Point

> **Audience**: AI coding agents / LLMs (Claude Code, Codex, Grok Build, Antigravity, Gemini CLI, orchestrator bots). People read [`README.md`](README.md) instead.
> **What this file is**: the complete, ordered procedure to install `tt` on a workstation, verify it, repair what the check reports, and prove it works. Follow it top to bottom; every command here exists exactly as written.
> **What this file is not**: the day-to-day operating runbook ([`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md)), the design reference ([`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)), or the rules for changing this repository ([`AGENTS.md`](AGENTS.md)).

---

## 0. Pick the Scenario and Keep These Rules

| Situation | Follow |
|---|---|
| Only `tt` is wanted (no `F-Team` checkout, no `f-bootstrap` on `PATH`) | **Scenario A** (§1), then §3–§4 |
| `F-Team` is installed or is being installed together with `tt` | **Scenario B** (§2), then §3–§4 |

Rules that hold in both scenarios:

1. **Merge, never overwrite.** `./scripts/install-cli` and `tt onboard install` add only what is missing, keep every existing entry, and back up each file they change (`<file>.bak-tt-onboard-<timestamp>`). Never replace a harness config, rules file, or `~/.config/tt/*` file by hand when these commands can merge it.
2. **Preview first.** Run the `--dry-run` form, read it, then run the real command.
3. **A running board is the human's.** If `http://127.0.0.1:8764/` already answers, leave that service alone: do not stop, restart or reinstall it. Ask first.
4. **Machine-local state stays out of Git and out of your output.** Never print or commit `~/.config/tt/local.json`, `webhook.env`, token files, or SQLite databases.
5. **No third-party packages.** `tt` is pure Python 3.9+ standard library plus SQLite. There is nothing to `pip install`.
6. **Done means verified.** The install is finished only when `tt doctor --strict` exits `0` (§1 Step A6, or §2 Step B5) and the §4 smoke test passes.

---

## Upgrade Mode (closed-loop verification)

1. From the updated checkout run `./bin/tt doctor`. Compare `VERSION` with `${XDG_CONFIG_HOME:-$HOME/.config}/tt/installed-version`. Missing means an unknown baseline. For a newer marker, check the checkout before any downgrade.
2. Read [UPGRADE.md](UPGRADE.md) and [CHANGELOG.md](CHANGELOG.md). List missing CLIs, skills, hooks, rules, DB migrations and config keys for each intervening release.
3. Preview both steps with `--dry-run`. Keep custom config, data, prefixes and harness choices. After approval of any user-owned edits, run `./scripts/install-cli --init-config --with-skills && tt onboard install` with the target bin directory first on PATH. Leave schedules alone.
4. Run `tt doctor --strict`. Apply section 3 to each warning or failure and repeat until green. In Scenario B also run `f-verify --strict` and follow the paired setup skill. Stop and report unresolved issues if a retry makes no progress.
5. Confirm the marker is a regular file with mode `0600` matching `VERSION`, and `tt --version` agrees. Report skipped choices and run section 4.

## Windows / WSL2

**Official Windows environment: WSL2 (Ubuntu / Linux).** Run every Scenario A / Scenario B command inside WSL2; native Windows and Git Bash are **not supported**.

- **Mandatory Linux ext4 filesystem**: Keep the repo checkout (`$HOME/workspaces/tracking-task`), `~/.config/tt/`, and SQLite databases (default `~/.local/state/tt/`) on the **WSL2 native Linux ext4 filesystem**. **Never place repos or SQLite DBs under `/mnt/c/...`**: the 9P/DrvFs bridge does not reliably support SQLite WAL `-shm` locking and maps permissions to `0777` (which breaks `tt.paths`'s `0600` check on `~/.config/tt/local.json`).
- **Windows browser access**: `tt-serve --port 8764` binds strictly to `127.0.0.1:8764`. WSL2 forwards loopback ports automatically, so Windows Chrome / Edge can open `http://localhost:8764/` (and `http://localhost:8764/?view=office`) directly with full views and SSE live updates.
- **Background service (replacing macOS `launchd`)**: `scripts/install-ui` and `scripts/install-poll` are macOS-only (`launchd`). On Windows 11 WSL2 with `systemd=true` enabled in `/etc/wsl.conf` (`[boot]` + `systemd=true`, then `wsl --shutdown`), use the portable `systemd --user` templates in [`deploy/wsl2-systemd/`](deploy/wsl2-systemd/) (or run `tt-serve --port 8764` in the foreground + `cron` for `tt-sense`):

```bash
mkdir -p "$HOME/.config/systemd/user"
cp deploy/wsl2-systemd/tt-serve.service.example "$HOME/.config/systemd/user/tt-serve.service"
# Optional: 0-token periodic sensing
cp deploy/wsl2-systemd/tt-sense.service.example "$HOME/.config/systemd/user/tt-sense.service"
cp deploy/wsl2-systemd/tt-sense.timer.example "$HOME/.config/systemd/user/tt-sense.timer"
systemctl --user daemon-reload
systemctl --user enable --now tt-serve.service
# Optional: systemctl --user enable --now tt-sense.timer
```

- **Preventing CRLF**: [`.gitattributes`](.gitattributes) locks `bin/*`, `*.sh`, `hooks/*.sh`, `scripts/*`, `deploy/**/*.sh`, and unit templates to LF (`text eol=lf`). In WSL2, also run `git config --global core.autocrlf input` so Windows editors never break POSIX shebangs.
- **Why native Windows / Git Bash are not supported**: `tt` relies on POSIX `fcntl` locks, `O_NOFOLLOW` / `dir_fd` path guards (incompatible with NTFS junctions and OneDrive reparse points), `os.killpg` / `AF_UNIX` / strict POSIX `0600` permission checks, extensionless `bin/*` shebangs, and UTF-8 default I/O (not legacy Windows code pages such as CP950).

---

## 1. Scenario A — `tt` Standalone

### Step A1 — Preflight (read-only)

```bash
git --version
bash --version | head -1
python3 -c 'import sys, sqlite3; assert sys.version_info >= (3, 9), sys.version; print("python", sys.version.split()[0], "sqlite", sqlite3.sqlite_version)'
case ":$PATH:" in *":$HOME/.local/bin:"*) echo "PATH ok" ;; *) echo "PATH lacks $HOME/.local/bin" ;; esac
curl -s -o /dev/null -w "board already running: %{http_code}\n" http://127.0.0.1:8764/ || true
```

- `python3` older than 3.9: stop and tell the human; do not install an interpreter on your own.
- `PATH lacks ...`: run `export PATH="$HOME/.local/bin:$PATH"` for this session now. Persisting it means editing the human's shell profile — show the one line and ask (§3).
- `board already running: 200`: a board is live. Rule 3 applies; skip the start command in Step A6 and only run its two `curl` checks.

### Step A2 — Get the Checkout

If you are reading this file inside a checkout, stay in it. Otherwise:

```bash
mkdir -p "$HOME/workspaces" "$HOME/.local/bin"
[ -d "$HOME/workspaces/tracking-task/.git" ] || git clone https://github.com/chemistrywow31/tracking-task.git "$HOME/workspaces/tracking-task"
cd "$HOME/workspaces/tracking-task"
```

### Step A3 — Install the CLIs, Config Templates and Skill

```bash
./scripts/install-cli --dry-run --init-config --with-skills
./scripts/install-cli --init-config --with-skills
```

- Preview first with `--dry-run` (Rule 2): it prints every planned symlink, config copy, and skill upgrade without writing any files.
- Links `tt` and every hyphenated `tt-*` command into `~/.local/bin` (`--prefix DIR` installs into `DIR/bin` instead).
- `--init-config` copies four templates into `~/.config/tt/` with mode `0600`, **only where none exists** (never overwriting existing configs): `factory.toml`, `local.json`, `pipelines.json`, and `model-catalog.json` (editable model suggestion catalog; custom per-stage defaults and overrides live in `~/.config/tt/models.json`).
- `--with-skills` links `skills/pipeline-builder` into `~/.agents/skills/`; add `--with-claude`, `--with-codex` or `--with-grok` to link it into that harness's own skill directory too. If an existing `pipeline-builder` symlink points into an `F-Team` checkout (`*/F-Team/skills/pipeline-builder`), it is upgraded in place (`[upgrade]`); any other pre-existing link pointing elsewhere is skipped with a warning (`--force` replaces it only after the human agrees).

### Step A4 — Create and Migrate the Databases

Step A5 does this for you. Run it by hand only when you skip Step A5 (`--no-db`) or the check reports `db:heartbeat`:

```bash
tt-track migrate --ai-native   # creates ~/.local/state/tt/tasks.sqlite3 when absent, then applies every pending migration
tt-sync board                  # confirms the ledger opens: prints the open tasks (none on a fresh install)
```

- `--ai-native` applies the base migrations and `005_ai_native_harness` (the heartbeat tables `harness_session` / `hook_delivery`) in one step. Without those tables a hook exits `0` and records nothing.
- Migrations are additive and idempotent: a second run reports `already_applied`. The ledger is copied to `~/.local/state/tt/backup/` before a migration changes it.
- The hub database (`~/.local/state/tt/hub.sqlite3`: decision memory and mailbox) is created by Step A5, or by the first `tt-mem` / `tt-mail` call.

### Step A5 — Wire the Harnesses (`tt onboard install`)

```bash
tt onboard install --dry-run
tt onboard install
```

This one command merges the heartbeat hooks (`SessionStart` / `PostToolUse` / `Stop` -> `tt-hook-ping.sh`) and the `tt-hub` MCP entry into each harness it finds, and creates the ledger (with heartbeat tables) and the hub database. Running it again changes nothing.

| Flag | Effect |
|---|---|
| `--harness auto` (default) | Wire the harnesses whose config directory exists |
| `--harness all` | Wire all five: `claude`, `codex`, `gemini`, `antigravity`, `grok` (creates config files for harnesses that are not installed — use only when asked) |
| `--harness claude,codex` | Wire exactly the named ones |
| `--harness none` | Touch no harness config (databases and `--rules-file` only) |
| `--rules-file <AGENTS.md\|CLAUDE.md\|...>` | Maintain the managed `tt` rules block in that file (repeatable); for harnesses without hooks. `tt onboard rules` prints the block |
| `--no-hooks` / `--no-mcp` / `--no-db` | Skip that part |
| `--prefix DIR` | The install prefix used in Step A3 |
| `--hook-command CMD` / `--mcp-command CMD` | Wire a non-default heartbeat or MCP command |
| `--dry-run` / `--json` | Preview / machine-readable steps |

- Run it while the harness is closed when you can. If a config file changes while it is being merged, nothing is written and you are asked to run it again.
- A file that is not valid JSON/TOML is reported, left byte-identical, and the command exits `1` (§3).
- Which file each harness uses, and the manual templates: [`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md) §0 and [`hooks/README.md`](hooks/README.md).

Steps A3 + A5 + a quick non-strict doctor check in the current directory as one line, once you know what each part does: `./scripts/install-cli --init-config --with-skills --with-hooks --doctor` (`--harness LIST` and `--rules-file F` are passed through); finish with Step A6 (`cd "$HOME" && tt doctor --strict`) for final standalone verification.

### Step A6 — Verify (`tt doctor`) and Start the Board

```bash
cd "$HOME" && tt doctor --strict        # standalone check from a non-project directory; exits 0 only with no WARN and no FAIL
cd "$HOME" && tt doctor --harness all   # optional full matrix: only when every supported harness is installed
```

`tt doctor` is read-only: it checks the CLI links, `PATH`, configs, both databases and each harness's hooks and MCP entry, checks a project repository's Code Map when run inside one, and runs heartbeat / MCP / `tt sync` self-tests in a temp database. In standalone Scenario A (without a paired Code Map tool on `PATH`), run `tt doctor --strict` from a non-project directory such as `$HOME` so the workspace `codemap` check reports `SKIP` instead of `WARN`. It prints one line per check (`PASS`, `WARN`, `FAIL`, `SKIP`), a `fix:` line under every `WARN` / `FAIL`, and ends with `result: <PASS|WARN|FAIL> (...)`. Without `--strict` the exit status is `1` only on `FAIL`; with `--strict` a `WARN` fails too (`--json` for machine output; `--rules-file <file>` checks a rules block; `--no-selftest` skips the self-tests). If Step A3 used `--prefix DIR`, pass the same `--prefix DIR` to `tt doctor`, or it looks for the links in `~/.local/bin` and reports them missing.

**Green means `tt doctor --strict` exits `0`** (last line `result: PASS`; from a non-project directory such as `$HOME` in standalone Scenario A). It checks the harnesses whose config directory exists and reports the others as `SKIP`, which is never a problem.

`tt doctor --harness all` is the optional full-matrix variant. It names all five harnesses, so one that is not installed is reported as `WARN` (`hooks:<harness>`, `mcp:<harness>`) instead of `SKIP`, and `tt doctor --harness all --strict` then exits `1`. Use it only when every supported harness is installed; **never wire a harness the human does not have just to clear it.** To check a chosen set strictly, name it: `tt doctor --harness claude,codex --strict`.

Then start the loopback board (skip the first command when Step A1 found one running):

```bash
tt-serve --port 8764 &
sleep 2                   # let it bind before probing
curl -sf -o /dev/null -w "GET /: %{http_code}\n" http://127.0.0.1:8764/
curl -sf -o /dev/null -w "GET /api/tasks: %{http_code}\n" http://127.0.0.1:8764/api/tasks
```

Both must print `200` (`HEAD /` answers `404` by design, so use `GET`). `tt-serve --stop` stops the board of this state directory — run it only for a board you started yourself, never for one that was already running (Rule 3). Views: `http://127.0.0.1:8764/` (Kanban + 8-bit Live Studio; `http://localhost:8764/` from Windows Chrome / Edge when running in WSL2) and `http://127.0.0.1:8764/?view=office` (Office World). A board that survives reboots (macOS LaunchAgent or WSL2 `systemd --user` templates in [`deploy/wsl2-systemd/`](deploy/wsl2-systemd/)) is a decision for the human: [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md) §2 Step 5.

Continue with §4 (smoke test).

---

## 2. Scenario B — `F-Team` + `tt` Side by Side

**Single source of truth.** The integrated install-and-doctor procedure for the pair is owned by `F-Team`, in two files of the `F-Team` repository:

- `AGENT-README.md` — `F-Team`'s agent entry point.
- `skills/factory-setup-doctor/SKILL.md` — the `factory-setup-doctor` skill, linked into `~/.agents/skills/` by `f-bootstrap --with-skills`.

`tt` deliberately ships **no copy** of that skill. When `F-Team` is present, load `factory-setup-doctor` (or read `F-Team`'s `AGENT-README.md`) and follow it. If the two files ever disagree with this section about an `f-*` command, they win. This section lists only the joints between the two repositories.

Where to look in `F-Team`'s `AGENT-README.md`: [§3 Install Path B — `F-Team` + `tracking-task`](https://github.com/chemistrywow31/F-Team/blob/main/AGENT-README.md#3-install-path-b--f-team--tracking-task-tt), [§8 `WARN` / `FAIL` handling](https://github.com/chemistrywow31/F-Team/blob/main/AGENT-README.md#8-warn--fail-handling-summary), [§9 30-second acceptance smoke test](https://github.com/chemistrywow31/F-Team/blob/main/AGENT-README.md#9-30-second-acceptance-smoke-test).

Two naming differences to keep straight:

| | `F-Team` | `tt` |
|---|---|---|
| Selecting coding tools | `--runners claude,codex,agy,grok` | `--harness claude,codex,gemini,antigravity,grok` |
| Wiring hooks | on by default in `f-bootstrap` (`--no-hooks` skips it) | opt-in: `./scripts/install-cli --with-hooks`, or `tt onboard install` |

`f-bootstrap` has no `--with-hooks` flag. That flag belongs to `F-Team`'s lower-level `./install.sh` and to `tt`'s `./scripts/install-cli`.

### Step B1 — `F-Team` First

```bash
cd "$HOME/workspaces/F-Team"
./bin/f-bootstrap --dry-run --with-skills --init-pointer --init-decisions
./bin/f-bootstrap --with-skills --init-pointer --init-decisions --verify
```

- `--with-skills` links `F-Team`'s portable skills, `factory-setup-doctor`, `task-loop` and `product-discovery` among them.
- Hooks are wired by default: `f-bootstrap` runs `f-hooks install`, which merges the `PreToolUse` safety guard (`f-guard-safety.py`) and the lifecycle hook (`f-hook-lifecycle`) into each installed harness. `--no-hooks` skips it.
- **Pattern B rules**: `--init-pointer` creates `~/.config/f-team/LOCAL-FACTORY-POINTER.md` when absent and links it into each installed harness's global rules file; `--link-rules FILE` mounts a pointer kept elsewhere. Repositories carry portable rules only (`AGENTS.md`); machine-local paths live in that pointer, outside Git.

### Step B2 — `tt` Second

```bash
cd "$HOME/workspaces/tracking-task"
./scripts/install-cli --dry-run --init-config --with-skills --with-hooks
./scripts/install-cli --init-config --with-skills --with-hooks --doctor
tt-sync board          # confirms the task ledger opens
```

- `--with-skills` hands `pipeline-builder` over safely: a `pipeline-builder` link that belongs to `F-Team` is upgraded to `tt`'s copy (printed as `[upgrade]`); every other foreign link is left alone.
- `--with-hooks` runs `tt onboard install`. An event that `f-hook-lifecycle` already forwards to `tt-hook-ping` counts as wired, so no second heartbeat entry is added. It still registers the `tt-hub` MCP entry and creates the databases with the heartbeat tables.

### Step B3 — Re-run the `F-Team` Hook Installer Last, Then Verify It

```bash
f-hooks install            # always last: keeps one heartbeat per event
f-hooks verify --strict
```

Both are idempotent / read-only. One heartbeat per event is the invariant in either install order: when `tt`'s own heartbeat entries are present, `f-hooks install` stops forwarding. Until it has been re-run, `f-hooks verify` reports `WARN` ("heartbeat is sent twice").

### Step B4 — Database Order

1. `tt` creates and migrates the ledger first (Step B2 runs `tt onboard install`; by hand: §1 Step A4).
2. Only then point `F-Team` at it, so `f-task-sync` and `tt-sync` share one board. The line goes in `~/.config/f-team/config.env` (mode `0600`); that file is the human's, so show the one-line diff and ask before adding it:

```bash
FTEAM_TASK_DB="$HOME/.local/state/tt/tasks.sqlite3"
```

The two decision stores stay separate (`f-decide` and `tt-mem`). When paired, use `tt-mem` for day-to-day decisions, so every harness reads one store.

### Step B5 — Verify Both Sides

```bash
tt doctor --strict        # tt, installed harnesses
f-hooks verify --strict   # F-Team per-runner hook check
f-verify --strict         # F-Team read-only workstation check
```

All three must exit `0`. Full-matrix variants, only when every runner is installed (an absent one is a `WARN`, so they exit `1` otherwise): `tt doctor --harness all --strict` and `f-hooks verify --runners all --strict`.

When run inside a project repository, `tt doctor` also runs a lightweight read-only `codemap` check via `f-codemap <repo> --doctor --json` against the unified `docs/CODEMAP.md` (`<=160` lines) contract (`v2-fresh` / `v2-sidecar-fresh`, or non-destructive remediation with `f-codemap . --check`, `f-codemap . --write`, `f-codemap . --upgrade --dry-run`, `f-codemap . --upgrade --adopt-manual --dry-run`, and `.codemap.json` `"include"` / `"mode": "sidecar"` coexistence). Outside a project repository, `codemap` reports `SKIP`.

Then start the board exactly as in §1 Step A6. The acceptance smoke test for the pair is owned by `factory-setup-doctor`; the `tt` commands in §4 below are the same ones it runs. Layout, command ownership map and full hook snippets for the pair: [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md).

---

## 3. `WARN` / `FAIL` Triage

**Procedure for every finding:** read the `fix:` line -> apply the row below -> re-run `tt doctor --strict` (in standalone Scenario A, run `cd "$HOME" && tt doctor --strict` from a non-project directory) -> repeat until it exits `0` (§1 Step A6; when every harness is installed, finish with `tt doctor --harness all --strict`). Before changing any file the human owns, **back it up** (`cp -p <file> <file>.bak-<date>`); when the repair is not mechanical, or the file is a shell profile, a harness config or a rules file, **output the smallest possible diff and ask the human to confirm** instead of rewriting it.
If 2 fix attempts under the same premise still stall on the same `tt doctor` check, stop retrying blindly, question the premise or observation path (such as `PATH`, `--prefix`, or the target database), and report the actual command output.

### Reported by `tt doctor`

| Check id | Status | Meaning | What to do |
|---|---|---|---|
| `version` | `WARN` | Receipt missing, out of sync or wrong mode | Follow Upgrade Mode and [UPGRADE.md](UPGRADE.md) |
| `python` | `FAIL` | Interpreter older than 3.9 | Stop; ask the human to provide Python 3.9+ |
| `cli:<name>` | `FAIL` | A `tt` link is missing or dangling in the install prefix (`~/.local/bin` unless `--prefix DIR` was used) | Installed under another prefix: re-run as `tt doctor --prefix DIR`. Otherwise `./scripts/install-cli` (a dangling link needs `--force`: ask first) |
| `path` | `WARN` | `~/.local/bin` is not on `PATH` | `export PATH="$HOME/.local/bin:$PATH"` for this session; show that line as the diff for the human's shell profile and ask before editing it |
| `config:<file>` | `WARN` | Config absent (built-in defaults apply), or readable by group/other | `./scripts/install-cli --init-config`, or `chmod 600` on the named file |
| `config:<file>` | `FAIL` | `factory.toml` / `local.json` / `pipelines.json` does not parse | Back the file up; fix the syntax error with a minimal edit, or show the diff and ask. Templates are in `examples/`; never overwrite the human's file with a template without consent |
| `db:tasks`, `db:hub` | `WARN` | Database not created yet | `tt onboard install` |
| `db:tasks`, `db:hub` | `FAIL` | Tables missing, the file cannot be opened, or `factory.toml` does not load | Fix `config:factory.toml` first; then `tt onboard install`. Never delete or hand-edit a database |
| `db:heartbeat` | `FAIL` / `WARN` | Hooks are wired but the ledger has no heartbeat tables, so hooks exit `0` and record nothing | `tt onboard install` (or `tt-track migrate --ai-native`) |
| `db:heartbeat-target` | `WARN` | Hooks write to one ledger, `tt sync` reads another | Point `~/.config/tt/local.json` and `factory.toml` `[paths] tasks_db` at the same file — show the diff and ask |
| `hooks:<harness>` | `WARN` | No heartbeat hooks for that harness | Harness in use: `tt onboard install --harness <harness>`. Harness not installed (seen only under `--harness all` or when it is named): leave it and check with plain `tt doctor --strict` |
| `hooks:<harness>` | `FAIL` | Hook file is not valid JSON, some events are missing, or the hook command does not resolve | Broken JSON: back up, repair minimally (or diff + ask), then `tt onboard install --harness <harness>`. Command not found: `./scripts/install-cli` |
| `mcp:<harness>` | `WARN` | `tt-hub` MCP entry not registered (optional: the CLIs cover everything) | `tt onboard install --harness <harness>` when the human wants MCP |
| `mcp:<harness>` | `FAIL` | The MCP config file does not parse | Back up, repair minimally (or diff + ask), then `tt onboard install --harness <harness>`. On Python older than 3.11 only a subset of TOML can be read; a file outside it is reported, never guessed at ([`hooks/README.md`](hooks/README.md)) |
| `rules:<file>` | `WARN` / `FAIL` | Managed rules block missing, out of date, or its markers are damaged | `tt onboard install --harness none --rules-file <file>`; damaged markers: show the diff and ask |
| `codemap` | `WARN` | Inside a project repo (non-Git repos must be checked at the project root), `f-codemap` is absent from `PATH`, `f-codemap --doctor` timed out or returned invalid JSON, or `docs/CODEMAP.md` (`<=160` lines) is missing, empty, stale, `legacy-v1`, `project-managed`, or has an untracked/unstaged sidecar (outside a project repo this check is `SKIP`) | In standalone Scenario A, re-run from a non-project directory (`cd "$HOME" && tt doctor --strict`); in paired setups install `F-Team` if `f-codemap` is absent; for timeouts, invalid JSON, or full wiring checks run `f-codemap . --doctor`; for `empty-codemap` or missing main map in sidecar mode create/populate `docs/CODEMAP.md` first; refresh drift with `f-codemap . --write`; for `legacy-v1` preview `f-codemap . --upgrade --dry-run` then `f-codemap . --upgrade`; for `project-managed` either set `"mode": "sidecar"` in `.codemap.json` + `f-codemap . --write` or preview `f-codemap . --upgrade --adopt-manual --dry-run` |
| `codemap` | `FAIL` | Structural or safety Code Map error (`uncovered`, `broken-markers`, `empty-head-root`, `symlink-target`, `invalid-sidecar` / `unreadable-sidecar` / `non-sidecar-target`, invalid `.codemap.json` exit 2, or `git-error`) | Run `f-codemap . --doctor` to inspect the cause; repair `MANUAL_NOTES` markers, replace symlinks with regular files, inspect `.codemap.json` (`"include"` / `"sidecar_path"`, pointing to a dedicated state JSON file instead of blindly overwriting), or run inside an active worktree, then verify with `f-codemap . --check` |
| `harness:<key>` | `FAIL` | Unknown harness name in `--harness` | Use `claude`, `codex`, `gemini`, `antigravity`, `grok`, `all`, `auto` or `none` |
| `selftest:heartbeat`, `selftest:mcp`, `selftest:sync` | `FAIL` | A sandboxed self-test did not round-trip | `./scripts/install-cli`, then re-run; if it still fails, report the exact line — do not work around it |

### Not reported by `tt doctor`

| Symptom | Source | What to do |
|---|---|---|
| **Double heartbeat** — `WARN` "heartbeat is sent twice" | `f-hooks verify` (Scenario B) | Run `f-hooks install` again (it stops forwarding once `tt`'s own entries exist), then `f-hooks verify`. Do not delete hook entries by hand |
| **Hook trust / permission prompt** — the harness asks to approve newly added hooks on its next launch (Codex asks on first launch; Grok runs global hooks after `/hooks-trust`) | The harness itself | This is the human's decision. Tell them which file changed and what was added (the installer output lists it); never pre-approve, bypass, or edit a trust store |
| **`tt onboard install` exits `1` with "does not parse"** | `tt onboard install` | Same as `hooks:<harness>` / `mcp:<harness>` `FAIL` above: the file was left untouched; back up, repair minimally or diff + ask, re-run |
| **`tt: command not found` in a new shell** | Shell profile | The `path` row above |
| **Hooks look wired but the Live Studio stays still** | Missing heartbeat tables | The `db:heartbeat` row above |

Every repair ends the same way: `tt doctor --strict` again, until it exits `0` (in standalone Scenario A, run `cd "$HOME" && tt doctor --strict` from a non-project directory).

---

## 4. 30-Second Acceptance Smoke Test

Run it only after `tt doctor --strict` exits `0`. It registers a task in the dedicated `factory-smoke` project, edits it in place, reads the board, asks the decision memory, then closes its own task. These are the same `tt` commands `F-Team`'s `factory-setup-doctor` runs for the pair.

<!-- smoke-test:begin -->
```bash
SMOKE_ID="$(tt-sync add factory-smoke "Factory setup smoke test" --stage dispatch --complexity C0 --no-wake | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
tt-sync update "$SMOKE_ID" --append-note "in-place edit keeps the state" --no-wake
tt-sync board factory-smoke
tt-mem match "force push to main" --project factory-smoke --no-record-hit --json
tt-sync update "$SMOKE_ID" done --note "smoke test cleanup" --no-wake
```
<!-- smoke-test:end -->

Pass criteria:

| Step | Expect |
|---|---|
| `add` | `SMOKE_ID` is not empty (the command printed JSON with `"state": "ready"`) |
| `update` (no state argument = in-place edit) | `"in_place": true`, `"state": "ready"` |
| `board` | One `[READY]` line for the smoke task |
| `match` | `"ok": true` with any `verdict` (`NO_MATCH_OR_CONFLICT` on a store without rules) |
| `update ... done` | `"state": "closed"`; `tt-sync board factory-smoke` then prints `0 open tasks` |

**Cleanup.** `tt sync` has no delete command, so the test cleans up by design rather than by removal:

- the dedicated project name `factory-smoke` keeps it apart from real work, and the last line closes the task it created;
- `--no-wake` wakes no agent, and `--no-record-hit` leaves the decision hit counters untouched;
- if you stopped half-way, find the task with `tt-sync board factory-smoke` and close it with `tt-sync update <id> done --note "smoke test cleanup" --no-wake`.

To rehearse without writing to the live ledger at all, point every command at throwaway files and delete them afterwards: `tt-sync --db <tmp>/tasks.sqlite3 --hub-db <tmp>/hub.sqlite3 ...` and `tt-mem --db <tmp>/hub.sqlite3 ...`.

> **Rule**: when more requirements arrive for a task that has not started (`waiting` / `ready` / `todo`) on the same topic, edit it in place with `tt-sync update <id> --append-note "..."` rather than registering a duplicate with `tt-sync add`.

### 4.1 First-Project Onboarding Handoff

Once `tt doctor --strict` exits `0` and the §4 smoke test passes, onboard the first real project in four steps (full copy-pasteable guide: [`docs/PROJECT-ONBOARDING.md`](docs/PROJECT-ONBOARDING.md)):

1. **Register the project in `~/.config/tt/factory.toml`** (`chmod 600`, strictly outside Git):
   - Add `[projects.<slug>]` with `repo`, `owner_bot`, `aliases`, `confidential = false|true` (plus `redline_note` and a `[confidential]` block when `confidential = true`), and check `[defaults]` (`owner_bot`, `architect_bot`, `escalation_bot`).
   - Under **Mode A / Mode B** (no Orca bots), `owner_bot` can stay a concrete logical label (for example `"bot:Coordinator"` or `"bot:ProjectLead"`); `tt-sync`, `tt-serve`, and `tt-sense` operate identically without Orca.
2. **Register the root task & vertical slices**:
   ```bash
   tt-sync board <slug>                                                             # check open work first
   tt-sync add <slug> "<title>" --stage spec --complexity <C0|C1|C2|C3>             # register the root task
   tt-sync update <id> --append-note "<requirement>"                                # amend unstarted tasks in place (never duplicate add)
   tt-sync split <parent_id> "PR-1: <slice>" "PR-2: <slice>" --chain                # serial vertical slices (--after auto-relay; --parallel only for disjoint modules)
   tt-track add --task <id> --project <slug> --title "<slice>" --state ready --next-action "<step>" --parent <root_id> --segment <spec|dev|ship>
   ```
3. **Optional custom 3–8 stage pipeline**: trigger [`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md) to author `~/.config/tt/pipelines.json`, then inspect/validate/apply via `tt sync pipelines list`, `tt sync pipelines validate <file>`, and `tt sync pipelines apply <file> [--bind <slug>]` (alias `tt-sync pipelines ...`).
4. **Scenario B handoff (`F-Team` + `tt`)**: follow [`F-Team`'s `docs/GETTING-STARTED.md`](https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md) for Pattern B `AGENTS.md` / `CLAUDE.md`, `f-hooks install --repo <repo>`, the 7-stage model-tier matrix, and 4-runner `ship-review` / `grill-me` launch commands.

### Optional Local Office Character Skins

`tt` ships 100% original recolorable Office characters by default. Users who want a personalized office can ask their AI agent to draw or export original or custom character `.png` sprites into `~/.local/share/tt/office-skins/custom/` (override the root via `TT_OFFICE_SKINS_DIR`, strictly outside Git) alongside a `skins.json` manifest (`{"version": 1, "skins": [{"id": "studio_mascot", "label": "Studio Mascot", "preview": "custom/special/studio_mascot_down_idle.png", "sprites_dir": "custom/special", "chair_actions_dir": "custom/chair_actions"}]}`).
At runtime `GET /api/office/local-skins` auto-discovers up to 64 entries from regular files and serves allowlisted `.png` sprites under `/assets/local-skins/` (default relative paths `custom/special/<id>_<pose>.png` such as `<id>_down_idle.png` and optional `custom/chair_actions/`; symlinks, path traversal, and non-PNG files are blocked).

---

## 5. After the Install

| Need | Read |
|---|---|
| First-project onboarding (`factory.toml`, vertical slicing, `pipeline-builder`, Mode A/B/C) | [`docs/PROJECT-ONBOARDING.md`](docs/PROJECT-ONBOARDING.md) |
| Operate the ledger, sensing, decision memory, mailbox, SRE writeback (commands, states, do-nots) | [`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md) |
| Layers, the four subsystems, dynamic pipelines, directory map, command surface | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| Two-repo layout with `F-Team`: ownership map, stage mapping, full hook snippets, self-hosted Hub | [`docs/PAIRING-WITH-F-TEAM.md`](docs/PAIRING-WITH-F-TEAM.md) |
| Heartbeat hook templates and environment overrides | [`hooks/README.md`](hooks/README.md) |
| Design a custom 3–8 stage pipeline with the human | [`skills/pipeline-builder/SKILL.md`](skills/pipeline-builder/SKILL.md) |
| Change this repository (rules, isolated test commands, red lines) | [`AGENTS.md`](AGENTS.md), then [`docs/CODEMAP.md`](docs/CODEMAP.md) |
