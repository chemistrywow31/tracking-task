---
name: forge-debug
description: >-
  Diagnoses runtime errors, test regressions, and unexpected behavior in
  tracking-task using evidence-first reproduction and at most three ranked hypotheses.
---

# Forge Debugging Runbook

## Procedure
1. **Reproduce deterministically**:
   - Capture the smallest failing unittest or CLI command in an isolated temporary `HOME` / `GG_TRACKING_STATE_ROOT` / `--db` (with `TT_TEST_SANDBOX=1` or `bin/serve --fixtures`).
   - Never reproduce against the production UI service (default `127.0.0.1:8764`) or the real state root.
2. **Gather evidence before editing**:
   - Inspect the exact traceback, SQLite row state (`task`, `event`, `wake`, `schema_migration`), CLI JSON output and exit code, or UI HTTP response / browser console error.
   - Verify assumptions directly in `src/tt/` rather than guessing.
3. **Test <=3 ranked hypotheses**:
   - Write down at most **3 distinct, falsifiable hypotheses** ranked by likelihood.
   - Probe one hypothesis at a time; revert any disproven diagnostic edits immediately.
   - **2-failure premise check**: if 2 consecutive fix attempts under the same premise fail the same check, stop tweaking in that direction.
     Question the premise and your observation method first (inspect actual command output instead of trusting bare exit codes), then switch to a different root-cause hypothesis (still `<=3` total).
4. **Minimal fix + regression test**:
   - Apply the smallest root-cause fix without unrelated refactors.
   - Add a focused regression test in `tests/core/` or `tests/ui/` covering the failure mode and run the scoped verification command.

## Hard Stop Rule
- If **3 distinct hypotheses** fail to fix or explain the bug, **STOP** making speculative edits.
- Report: (1) reproduction command and observed output, (2) the 3 tested hypotheses and why each was eliminated, and (3) concrete next options or missing evidence needed.
