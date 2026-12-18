---
name: forge-review
description: >-
  Reviews code diffs and branch changes in tracking-task for high-risk defects,
  data-integrity or security regressions, and test honesty before commit or merge.
---

# Forge High-Risk Diff Review

## Scope
1. Inspect `git status` and `git diff` (or target commit range) plus directly referenced callers, SQLite queries/migrations (`src/tt/schema.sql`, `src/tt/migrations/`), or UI/API contracts (`src/tt/ui/`).
2. Do not expand into unrelated repo-wide cleanup or style rewrites.

## Severity Rubric
- **`high` (Blocking — `NEEDS_WORK` / `BLOCKED`)**:
  - Breaks a main flow (CLI `track`/`event-source`/`reconcile`/`serve`, task state/receipt/dependency transitions, merge proofs, additive migrations, loopback UI/API endpoints).
  - Data corruption or loss (non-additive migration, missing pre-migration backup, bypassing `--expect-rev` optimistic locking, tests writing to real state root or production DB).
  - Security, privacy, or public-audit regression (secret/PII leak bypassing `store.py` scanner or `scripts/audit-public --tree --index`, weakening `127.0.0.1` loopback binding, `Host`/`Origin`/CSRF/CSP/XSS protections, unsafe `0600` profile checks, or LaunchAgent/service safety).
  - Breaks `main` or violates CLI exit-code / JSON / HTTP API contracts.
- **`med` / `low` (Non-blocking — `ADVISORY`)**:
  - Maintainability, minor duplication, non-critical edge cases, or formatting suggestions. Never block on these.

## Test Honesty Audit
1. Confirm every claimed check ran in-session with real output; flag unrun checks as `NOT_RUN` with the reason.
2. Reject weakened assertions, skipped tests, or prose contradicting a failed command.

## Report Format
1. **Verdict**: `PASS`, `PASS WITH ADVISORIES`, or `NEEDS_WORK`.
2. **Findings**: Grouped by `[high]`, `[med]`, `[low]` with `file:line`, concrete risk, and minimal fix.
3. **Verification**: Exact commands observed passing, failing, or `NOT_RUN`.
