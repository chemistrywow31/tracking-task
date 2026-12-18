---
name: forge-git
description: >-
  Guides safe staging, atomic commits, public-audit hygiene, and non-destructive
  reverts in tracking-task while keeping secrets and local state out of git history.
---

# Forge Git Hygiene

## Pre-Commit Checklist
1. Run `git status -sb` and `git diff --cached` before committing.
2. Run `scripts/audit-public --tree --index` and confirm zero findings on all added or modified files.
3. Verify no forbidden files are staged or untracked in the commit:
   - `.env`, `.env.*` (except safe templates like `.env.example`), `webhook.env`, `*.pem`, `*.key`, `*.p12`, or credentials.
   - `local.json`, `model-catalog.json`, `*.sqlite*`, `*.db*`, `*.bak*`, `exports/`, `backups/`, `logs/`, `state/`, `ui-instance.json`, `ui-control.sock`, `ui.lock`, `__pycache__/`, or `.DS_Store`.
4. Keep commits atomic and scoped to one logical change with a concise conventional/imperative subject line.

## History & Remote Safety
1. Never run `git push` (or any force-push) without explicit human approval; `.agents/hooks/safety-guard.sh` gates pushes and destructive git operations.
2. Never rewrite shared branch history (`git rebase`, `git reset --hard`, `git push --force`) on `main` or published branches.
3. Do not merge feature branches into `main` unless explicitly instructed.

## Safe Undo
- Undo unstaged file edits: `git restore <path>`.
- Unstage without losing edits: `git restore --staged <path>`.
- Undo a shared commit safely: `git revert <sha>` instead of `git reset --hard`.
- Clean up stray files selectively with single-file `rm <file>` rather than `git clean` or recursive `rm -rf`.
