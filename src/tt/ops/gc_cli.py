"""Squash-merge-aware safe post-merge worktree, branch & ref garbage collector (`tt gc`).

Safety invariants (NEVER violated):
1. NEVER runs ``git worktree prune``, ``git gc --prune``, or ``git reflog expire``.
2. NEVER touches the primary checkout, active runner worktrees, or any dirty worktree.
3. Supports ``--pr <N>`` (single merged PR) and ``--all-merged`` (batch cleanup).
4. Always supports ``--dry-run`` first.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any

from .. import config as cfg_mod
from ..hub import store as hub_store


def _run(cmd: list[str], *, cwd: str | None = None, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, check=False)


def get_live_runner_worktrees(config: cfg_mod.FactoryConfig | None = None) -> set[str]:
    """Query runner CLI worktree status to protect any worktree with a working or recent active agent."""
    runner_bin = hub_store.resolve_runner_cli(config)
    protected: set[str] = set()
    if not runner_bin:
        return protected
    proc = _run([runner_bin, "worktree", "ps", "--since", "2h"], timeout=15)
    if proc.returncode != 0:
        return protected
    for blk in proc.stdout.split("\n\n"):
        m = re.search(r"--worktree\s+\S+::(/[^\s]+)", blk)
        if not m:
            continue
        wt_path = os.path.normpath(m.group(1))
        if " working," in blk or re.search(r"active\s+(\d+m|0m)\s+ago", blk):
            protected.add(wt_path)
    return protected


def list_worktrees(repo: str) -> list[dict[str, Any]]:
    proc = _run(["git", "-C", repo, "worktree", "list", "--porcelain"])
    if proc.returncode != 0:
        return []
    entries: list[dict[str, Any]] = []
    cur: dict[str, Any] = {}
    for line in proc.stdout.splitlines():
        if not line.strip():
            if cur:
                entries.append(cur)
                cur = {}
            continue
        if line.startswith("worktree "):
            cur["path"] = os.path.normpath(line[len("worktree ") :].strip())
        elif line.startswith("HEAD "):
            cur["head"] = line[len("HEAD ") :].strip()
        elif line.startswith("branch "):
            ref = line[len("branch ") :].strip()
            cur["branch"] = ref.replace("refs/heads/", "", 1)
        elif line == "detached":
            cur["detached"] = True
        elif line.startswith("prunable"):
            cur["prunable"] = True
    if cur:
        entries.append(cur)
    return entries


def is_worktree_clean(wt_path: str) -> bool:
    if not Path(wt_path).exists():
        return False
    proc = _run(["git", "-C", wt_path, "status", "--porcelain"])
    return proc.returncode == 0 and proc.stdout.strip() == ""


def get_gh_repo(repo: str) -> str | None:
    proc = _run(["git", "-C", repo, "remote", "get-url", "origin"])
    if proc.returncode != 0:
        return None
    url = proc.stdout.strip()
    m = re.search(r"github\.com[:/]([^/]+/[^/.]+?)(?:\.git)?$", url)
    return m.group(1) if m else None


def get_merged_pr_branches(gh_repo: str | None, pr_num: int | None = None) -> tuple[set[str], set[str]]:
    """Return ``(merged_head_branches, closed_head_branches)`` via ``gh`` CLI."""
    if not gh_repo:
        return set(), set()
    if pr_num is not None:
        proc = _run(["gh", "pr", "view", str(pr_num), "-R", gh_repo, "--json", "state,headRefName"])
        if proc.returncode != 0 or not proc.stdout.strip():
            return set(), set()
        d = json.loads(proc.stdout)
        st = d.get("state", "")
        br = d.get("headRefName", "")
        if st == "MERGED" and br:
            return {br}, set()
        if st == "CLOSED" and br:
            return set(), {br}
        return set(), set()

    merged: set[str] = set()
    closed: set[str] = set()
    for state, target in (("merged", merged), ("closed", closed)):
        proc = _run(
            ["gh", "pr", "list", "-R", gh_repo, "--state", state, "--limit", "1000", "--json", "headRefName"],
            timeout=45,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            for item in json.loads(proc.stdout):
                br = item.get("headRefName")
                if br and br not in ("main", "master"):
                    target.add(br)
    return merged, closed


def get_open_pr_branches(gh_repo: str | None) -> set[str]:
    if not gh_repo:
        return set()
    proc = _run(
        ["gh", "pr", "list", "-R", gh_repo, "--state", "open", "--limit", "200", "--json", "headRefName"],
        timeout=30,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return set()
    return {item["headRefName"] for item in json.loads(proc.stdout) if item.get("headRefName")}


def run_gc(
    repo_path: str,
    *,
    pr_num: int | None = None,
    all_merged: bool = False,
    delete_remote: bool = False,
    clean_detached_hours: float = 6.0,
    clean_orphan_refs: bool = False,
    dry_run: bool = False,
    skip_gh: bool = False,
    skip_runner: bool = False,
    base_ref: str = "origin/main",
    config: cfg_mod.FactoryConfig | None = None,
) -> dict[str, Any]:
    repo = os.path.normpath(os.path.abspath(repo_path))
    gh_repo = None if skip_gh else get_gh_repo(repo)
    live_protected = set() if skip_runner else get_live_runner_worktrees(config)
    live_protected.add(repo)

    merged_prs, closed_prs = get_merged_pr_branches(gh_repo, pr_num)
    open_prs = get_open_pr_branches(gh_repo)
    target_branches = (merged_prs | closed_prs) - open_prs - {"main", "master"}

    if all_merged:
        ref_to_check = base_ref
        chk = _run(["git", "-C", repo, "rev-parse", "--verify", f"{ref_to_check}^{{commit}}"])
        if chk.returncode != 0:
            ref_to_check = "main"
        pm = _run(["git", "-C", repo, "branch", "--merged", ref_to_check, "--format=%(refname:short)"])
        if pm.returncode == 0:
            for b in pm.stdout.splitlines():
                b = b.strip()
                if b and b not in ("main", "master") and b not in open_prs:
                    target_branches.add(b)

    worktrees = list_worktrees(repo)
    removed_wt: list[str] = []
    skipped_wt: list[str] = []
    removed_local_br: list[str] = []
    removed_remote_br: list[str] = []
    removed_orphan_refs: list[str] = []
    now = time.time()

    # 1. Remove safe secondary worktrees first (unlocking their branches)
    for wt in worktrees:
        wt_path = wt.get("path", "")
        if not wt_path or wt_path == repo:
            continue
        if wt_path in live_protected:
            skipped_wt.append(f"live:{wt_path}")
            continue
        if wt.get("prunable") or not Path(wt_path).exists():
            skipped_wt.append(f"missing_skip_prune:{wt_path}")
            continue

        br = wt.get("branch")
        should_remove = False
        if br and br in target_branches:
            should_remove = True
        elif all_merged and wt.get("detached"):
            try:
                age_h = (now - os.path.getmtime(wt_path)) / 3600.0
                if age_h >= clean_detached_hours:
                    should_remove = True
            except OSError:
                pass

        if not should_remove:
            continue

        if not is_worktree_clean(wt_path):
            skipped_wt.append(f"dirty:{wt_path}")
            continue

        if dry_run:
            removed_wt.append(wt_path)
        else:
            r = _run(["git", "-C", repo, "worktree", "remove", wt_path])
            if r.returncode == 0:
                removed_wt.append(wt_path)
            else:
                skipped_wt.append(f"err:{wt_path}:{r.stderr.strip()[:80]}")

    active_wt_branches = {wt.get("branch") for wt in list_worktrees(repo) if wt.get("branch")}

    # 2. Delete local target branches that are not checked out anywhere
    pl = _run(["git", "-C", repo, "for-each-ref", "--format=%(refname:short)", "refs/heads"])
    local_branches = set(pl.stdout.splitlines()) if pl.returncode == 0 else set()
    for br in sorted(target_branches & local_branches):
        if br in active_wt_branches and not dry_run:
            continue
        if dry_run:
            removed_local_br.append(br)
        else:
            r = _run(["git", "-C", repo, "branch", "-D", br])
            if r.returncode == 0:
                removed_local_br.append(br)

    # 3. Optionally delete merged remote branches on origin
    if delete_remote and gh_repo:
        if not dry_run:
            _run(["git", "-C", repo, "fetch", "--prune", "origin", "--quiet"], timeout=30)
        pr_rem = _run(["git", "-C", repo, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"])
        remote_branches = (
            {
                line[len("origin/") :]
                for line in pr_rem.stdout.splitlines()
                if line.startswith("origin/") and line != "origin/HEAD"
            }
            if pr_rem.returncode == 0
            else set()
        )
        rem_targets = sorted(((merged_prs | closed_prs) - open_prs - {"main", "master"}) & remote_branches)
        if dry_run:
            removed_remote_br.extend(rem_targets)
        else:
            for i in range(0, len(rem_targets), 40):
                chunk = rem_targets[i : i + 40]
                r = _run(["git", "-C", repo, "push", "origin", "--delete", *chunk], timeout=60)
                if r.returncode == 0:
                    removed_remote_br.extend(chunk)
                else:
                    for b in chunk:
                        r1 = _run(["git", "-C", repo, "push", "origin", "--delete", b], timeout=20)
                        if r1.returncode == 0:
                            removed_remote_br.append(b)
                        else:
                            _run(["git", "-C", repo, "update-ref", "-d", f"refs/remotes/origin/{b}"])

    # 4. Optionally clean orphan non-origin remote tracking refs
    if clean_orphan_refs:
        po = _run(["git", "-C", repo, "for-each-ref", "--format=%(refname)", "refs/remotes"])
        for ref in po.stdout.splitlines():
            if ref.startswith("refs/remotes/origin/"):
                continue
            if dry_run:
                removed_orphan_refs.append(ref)
            else:
                r = _run(["git", "-C", repo, "update-ref", "-d", ref])
                if r.returncode == 0:
                    removed_orphan_refs.append(ref)

    return {
        "ok": True,
        "dry_run": dry_run,
        "repo": repo,
        "gh_repo": gh_repo,
        "live_protected_count": len(live_protected),
        "worktrees_removed": len(removed_wt),
        "worktrees_skipped": len(skipped_wt),
        "local_branches_removed": len(removed_local_br),
        "remote_branches_removed": len(removed_remote_br),
        "orphan_refs_removed": len(removed_orphan_refs),
        "sample_worktrees_removed": removed_wt[:10],
        "sample_skipped": skipped_wt[:10],
    }


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt gc"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog=PROG,
        description="Safe squash-aware post-merge GC (never runs git worktree prune)",
    )
    ap.add_argument("repo", help="Path to primary git repository")
    ap.add_argument("--pr", type=int, help="Clean up a specific merged PR number")
    ap.add_argument("--all-merged", action="store_true", help="Batch clean all merged PR branches & clean worktrees")
    ap.add_argument("--delete-remote", action="store_true", help="Also delete merged origin/<branch> refs on GitHub")
    ap.add_argument(
        "--clean-detached-hours",
        type=float,
        default=6.0,
        help="Remove clean detached worktrees older than N hours (with --all-merged, default 6)",
    )
    ap.add_argument(
        "--clean-orphan-refs",
        action="store_true",
        help="Delete non-origin remote tracking refs",
    )
    ap.add_argument("--dry-run", action="store_true", help="Show actions without modifying anything")
    ap.add_argument("--no-gh", action="store_true", help="Skip GitHub CLI queries (local git-merged check only)")
    ap.add_argument("--config", default=None, help="Path to factory.toml")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    if not args.pr and not args.all_merged:
        ap.error("Specify --pr <N> or --all-merged")
    cfg = cfg_mod.load_config(args.config)
    report = run_gc(
        args.repo,
        pr_num=args.pr,
        all_merged=bool(args.all_merged),
        delete_remote=bool(args.delete_remote),
        clean_detached_hours=args.clean_detached_hours,
        clean_orphan_refs=bool(args.clean_orphan_refs),
        dry_run=bool(args.dry_run),
        skip_gh=bool(args.no_gh),
        config=cfg,
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
