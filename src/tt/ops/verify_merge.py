"""Deterministic offline git merge verification (`tt verify-merge`).

Proves that ``<sha>`` is an ancestor of ``<ref>`` (default ``origin/main``) and reports
whether it appears on the ref's first-parent history. Zero LLM tokens.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from typing import Any


def _git(repo: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", repo, *args],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def verify_merge_sha(
    repo: str,
    sha: str,
    *,
    ref: str = "origin/main",
    no_fetch: bool = False,
) -> tuple[int, dict[str, Any]]:
    if not no_fetch and ref.startswith("origin/"):
        branch = ref.split("/", 1)[1]
        _git(repo, "fetch", "origin", branch, "--quiet")

    rev = _git(repo, "rev-parse", "--verify", f"{sha}^{{commit}}")
    if rev.returncode != 0:
        return 2, {"ok": False, "verified": False, "error": f"unknown commit: {sha}"}
    full_sha = rev.stdout.strip()

    ref_rev = _git(repo, "rev-parse", "--verify", f"{ref}^{{commit}}")
    if ref_rev.returncode != 0:
        return 2, {"ok": False, "verified": False, "error": f"unknown ref: {ref}"}
    ref_sha = ref_rev.stdout.strip()

    anc = _git(repo, "merge-base", "--is-ancestor", full_sha, ref_sha)
    if anc.returncode != 0:
        return 1, {"ok": False, "verified": False, "sha": full_sha, "ref": ref, "ref_sha": ref_sha}

    first_parent = _git(repo, "rev-list", "--first-parent", "--max-count=500", ref_sha)
    on_first_parent = full_sha in set(first_parent.stdout.splitlines())
    return 0, {
        "ok": True,
        "verified": True,
        "on_first_parent": on_first_parent,
        "sha": full_sha,
        "ref": ref,
        "ref_sha": ref_sha,
    }


# Program name shown in usage and error text; a wrapper installed under another name sets it before main()
PROG = "tt verify-merge"


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog=PROG, description="Deterministic git merge verification")
    ap.add_argument("repo", help="Path to git repository")
    ap.add_argument("sha", help="Commit SHA to verify on target ref")
    ap.add_argument("--ref", default="origin/main", help="Target main ref (default: origin/main)")
    ap.add_argument("--no-fetch", action="store_true", help="Skip git fetch origin <branch>")
    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    rc, payload = verify_merge_sha(args.repo, args.sha, ref=args.ref, no_fetch=bool(args.no_fetch))
    print(json.dumps(payload, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
