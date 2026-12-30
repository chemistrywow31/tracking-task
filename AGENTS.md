# tracking-task (`tt`) — Portable Repository Rules (Pattern B)

> Single portable rulebook for this repository (`CLAUDE.md` references `@AGENTS.md`). Machine-local paths, external bot rosters, and personal pointers live strictly outside Git in user-level rules.

## 1. Architecture, Scope & Frozen Boundaries
- **Code map (`docs/CODEMAP.md`, `<=160` lines)**: Read `docs/CODEMAP.md` before exploring to locate active modules, reusable helpers, and frozen boundaries. With paired `F-Team`, verify freshness with `f-codemap . --check` (or `f-codemap . --doctor` / `tt doctor`) and refresh with `f-codemap . --write` whenever modules or entrypoints change; for legacy or custom maps use `f-codemap . --upgrade --dry-run` / `f-codemap . --upgrade --adopt-manual --dry-run` or `.codemap.json` (`"include"` globs and non-destructive `"mode": "sidecar"` coexistence).
- **Core scope**: Local-first task ledger (`tt sync` / `tt-sync`), 0-token live sensing (`tt sense`, `tt hook-ping`), Shared Decision Brain & Mailbox (`tt mem`, `tt mail`, `tt mcp`, `tt hubd`, `tt hub-sync`), cross-machine SRE writeback (`tt sre`), and loopback Web UI (`127.0.0.1:8764`, Kanban + 8-bit Live Studio + Office World). Pure Python 3.9+ stdlib + local SQLite WAL, zero third-party runtime dependencies.
- **Daily multi-runner CLI**:
  - Inspect open work: `tt-sync board <project>`
  - Register a task: `tt-sync add <project> "<title>" --complexity <C0|C1|C2|C3>`
  - Amend a task that has not started (`waiting`/`ready`/`todo`), in place instead of adding a duplicate: `tt-sync update <id> --append-note "<more requirements>"`
  - Update stage/state: `tt-sync update <id> <spec|dev|test|review|deploy|done|blocked|waiting> --runner <agent>` (use `running` only while an agent/worker is actively executing; use `waiting --wait-for "<reason>"` when waiting on owner trial/review or external reply/schedule so project slots are freed; use `decision` when owner approval is required)
  - Ask a human with a plain-language 5-element decision card (zero bare IDs; full standard in [`docs/LLM-TT-OPERATIONS.md`](docs/LLM-TT-OPERATIONS.md)): `tt-sync update <id> decision --reason "<background & status>" --question "<plain question>" --option "A::tradeoffs" --option "B::tradeoffs" --recommend "A" --fallback "<default>" [--detail-file "<path>"]` (on `tt-sync add`, pass `--state decision`; leaving `decision` for any other state automatically retires unanswered `open` decision cards)
  - Reconcile merged PRs: `tt-sync reconcile`
- **Active core modules**: `bin/` (`tt`, `track`, `serve`, `reconcile`, `import-existing`, `event-source`), `src/tt/` (`cli.py`, `config.py`, `core_ops.py`, `deps.py`, `merge.py`, `paths.py`, `schema.sql`, `migrate.py`, `migrations/`), `src/tt/ops/`, `src/tt/hub/`, `src/tt/ui/` (`server.py`, `store.py`, `dashboard.py`, `projects.py`, `events.py`, `sense.py`, `pipelines.py`, `office.py`, `blocked_asks.py`, `static/`), `deploy/selfhost-hub/`, `scripts/`, `launchd/`, `tests/`.
- **Externalized state (never commit to Git)**: `~/.config/tt/factory.toml`, `~/.config/tt/local.json`, `~/.config/tt/pipelines.json`, `~/.config/tt/webhook.env`, `~/.local/state/tt/tasks.sqlite3`, `~/.local/state/tt/hub.sqlite3` (override via CLI flags, `TT_FACTORY_CONFIG`, `TT_DB_PATH`, `TT_STATE_ROOT`, or `TT_HUB_DB`).
- **Frozen boundaries (keep tests green; do not expand without explicit approval)**: unused legacy model routing (`catalog.py`, `routing.py`, `quota.py`), legacy parallel judge (`live_slots.py`, `task_parallel.py`, `parallel_judge.py`, `spec_delivery.py`), and unused harness adapters (`src/tt/harnesses/`).

## 2. Isolated Verification Commands
Always test inside temporary `HOME` / DB sandboxes (`TT_TEST_SANDBOX=1` or temporary `TT_STATE_ROOT`); **never** touch live state databases or restart a live `127.0.0.1:8764` service:
- **Hub + Ops suites (pytest; includes the docs <-> CLI alignment lock `tests/ops/test_docs_alignment.py`)**: `pytest -p no:cacheprovider -q tests/hub tests/ops` (the Core + UI suites share module names and need the sandbox below, so they run through `scripts/test`, not through a bare root-level `pytest`)
- **Sandboxed Core + UI suite**: `scripts/test --core-python /usr/bin/python3 --ui-python "$(which python3)"`
- **Frontend JS module tests**: `node --test tests/ui/js/test_*.mjs`
- **All-view browser walk (headless Chromium, own sandbox on port `0`, zero console/HTTP errors)**: `node tests/ui/js/all_views_e2e.mjs` (`TT_E2E_CHROME=<browser binary>` when Chrome is not at its default path)
- **Syntax, lint & hook check**: `python3 -B -m py_compile src/tt/*.py src/tt/ui/*.py`, `ruff check --no-cache src/ tests/`, `python3 -m json.tool .agents/hooks.json`
- **Isolated DB / UI smoke (never bind port `8764`)**: `TT_STATE_ROOT="$(mktemp -d)" bin/track migrate`, `bin/serve --fixtures --state-root "$(mktemp -d)" --port 0`
- **Public hygiene audit**: `./scripts/audit-public --tree --index` and `gitleaks detect --no-git --source . --redact`

## 3. Complexity Tiers (C0–C3) & Review Discipline
Keep every change minimal, clean, and free of speculative abstractions:
- **C0 (Trivial)** (docs/comments/style, <=30 LOC & <=2 files, no logic/interface changes): checks green + self-verify.
- **C1 (Small)** (bug fix / small module change, <=200 LOC & <=5 files, no schema/auth/cross-service): checks + affected smoke + >=1 regression test for bugs + lightweight independent review (block only on `HIGH`).
- **C2 (Medium)** (>200 LOC or >5 files, new UI page / API / cross-module flow): checks + main & error-path tests (real browser console 0 errors for major UI) + standard independent review (plus UI review for major visual changes).
- **C3 (High-risk / Core)** (SQLite schema/migration, receipt/merge invariants, secret-scan, loopback/CSRF/CSP/XSS, LaunchAgent, CI/hooks/deploy): full core/security/idempotency suite + independent review + architect final gate; escalate red-line items to the owner.
- **Honest verification**: Verdicts are `SHIP | NEEDS_WORK | BLOCKED`; only `HIGH` blocks merge (`med`/`low` are `ADVISORY`). Mark anything unexecuted honestly as `NOT_RUN` + reason. Never weaken assertions or skip tests to force green. Stop after at most 3 distinct debugging hypotheses and report evidence.

## 4. Safety Red Lines & Post-Merge Hygiene
- **L2 repo safety hook**: `.agents/hooks.json` runs the portable project guard `.agents/hooks/safety-guard.sh` on `PreToolUse` (`run_command`). Never bypass hooks or disable safety checks.
- **Live service & state boundary**: Never stop, restart, or modify a live `127.0.0.1:8764` service, live LaunchAgents (`local.tracking-task.*`), or production state under `~/.local/state/tt/`.
- **Git & remote red lines**: Never run `git push` without explicit owner approval (public releases must pass `scripts/audit-public` and `gitleaks`). Never run `git push --force`, push directly to `main`/`master`, `git worktree prune`, `git gc --prune`, `git reflog expire`, or `curl|sh`.
- **Secrets & additive migrations**: Never read, print, or commit `.env`/`.env.*` (except `.example`/`.sample`), `webhook.env`, `*.pem`, `*.key`, `local.json`, `secrets/`, `auth.json`, or SQLite DB/backup files. All schema migrations must be strictly additive with automatic backup via `bin/track migrate`.
- **Post-merge cleanup**: After merge, prove landing with `tt-verify-merge <repo> <sha>`, clean merged branches/worktrees safely with `tt-gc <repo> --pr <N>` (or `git worktree remove`), and update tracking via `tt-sync update <id> done --sha <merge_sha>`.
- **Skills**: Load `.agents/skills/` (`forge-review`, `forge-debug`, `forge-git`) and `skills/pipeline-builder/` on demand.
