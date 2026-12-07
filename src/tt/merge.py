"""Verify a receipt against the locally available first-parent history.

The repository for a project comes only from the local profile (``repositories``),
never from task input or a guessed worktree. Nothing here contacts a remote.
"""
from pathlib import Path
import re
import subprocess

from . import paths

REF = 'refs/remotes/origin/main'


class MergeError(ValueError):
    """Refusal with an actionable message that carries no path or task data."""


def _git(root, *args):
    try:
        return subprocess.run(['git', '--no-optional-locks', '-C', str(root), *args],
                              capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        raise MergeError('git unavailable') from None


def verify_merge(project, sha, repositories=None):
    """Raise ValueError unless ``sha`` names exactly one first-parent commit of local origin/main."""
    repos = paths.profile.get('repositories', {}) if repositories is None else repositories
    if not isinstance(sha, str) or not re.fullmatch('[a-f0-9]{7,40}', sha):
        raise MergeError('merge evidence must be 7-40 lowercase hex characters')
    root = repos.get(project) if isinstance(repos, dict) else None
    if not isinstance(root, str) or not Path(root).is_absolute():
        raise MergeError('no local repository configured for this project')
    if not Path(root).is_dir():
        raise MergeError('configured local repository is missing')
    if _git(root, 'rev-parse', '--verify', '--quiet', REF + '^{commit}').returncode:
        raise MergeError('local origin/main ref unavailable; update the local repository first')
    result = _git(root, 'rev-list', '--first-parent', REF)
    if result.returncode:
        raise MergeError('local origin/main history unreadable')
    hits = sum(commit.startswith(sha) for commit in result.stdout.splitlines())
    if hits > 1:
        raise MergeError('merge evidence prefix is ambiguous')
    if hits != 1:
        raise MergeError('merge evidence not on origin/main first-parent history')
