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
    """Refusal with an actionable message that carries no path or task data; code names a CLI refusal."""
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def _git(root, *args):
    try:
        return subprocess.run(['git', '--no-optional-locks', '-C', str(root), *args],
                              capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        raise MergeError('git unavailable') from None


def merge_ref(project, merge_refs=None):
    """Ref a project's merges are checked against: profile ``merge_refs`` (a local ref such as
    refs/heads/main, for repositories that are never pushed), else the default origin/main."""
    refs = paths.profile.get('merge_refs', {}) if merge_refs is None else merge_refs
    ref = refs.get(project) if isinstance(refs, dict) else None
    if ref is None:
        return REF
    if not isinstance(ref, str) or not re.fullmatch(r'refs/(heads|remotes)/[A-Za-z0-9._/-]+', ref) or '..' in ref:
        raise MergeError('configured merge ref is not a local branch ref')
    return ref


def target_ref(project, entry, merge_refs=None):
    """Ref of a structured entry: local refs/heads/<branch> (merge_refs wins when set for the project),
    remote refs/remotes/<remote>/<branch>."""
    refs = paths.profile.get('merge_refs', {}) if merge_refs is None else merge_refs
    if entry['target_kind'] == 'local':
        has = isinstance(refs, dict) and refs.get(project) is not None
        return merge_ref(project, refs) if has else 'refs/heads/' + entry['target_branch']
    return 'refs/remotes/%s/%s' % (entry['remote'], entry['target_branch'])


def verify_merge(project, sha, repositories=None, merge_refs=None):
    """Raise ValueError unless ``sha`` names exactly one first-parent commit of the project's merge ref
    (local origin/main unless the profile sets ``merge_refs`` or a structured target for the project).
    Artifact projects have no git merge and are refused before any git call."""
    repos = paths.profile.get('repositories', {}) if repositories is None else repositories
    root = repos.get(project) if isinstance(repos, dict) else None
    entry = None
    if isinstance(root, dict):
        refs = paths.profile.get('merge_refs', {}) if merge_refs is None else merge_refs
        try:
            entry = paths.repository(project, dict(repositories=repos, merge_refs=refs))
        except ValueError:
            raise MergeError('configured repository entry is invalid') from None
        if entry['target_kind'] == 'artifact':
            raise MergeError('artifact project has no git merge to verify', 'artifact_project_no_git_merge')
        root = entry['path']
    if not isinstance(sha, str) or not re.fullmatch('[a-f0-9]{7,40}', sha):
        raise MergeError('merge evidence must be 7-40 lowercase hex characters')
    if not isinstance(root, str) or not Path(root).is_absolute():
        raise MergeError('no local repository configured for this project')
    if not Path(root).is_dir():
        raise MergeError('configured local repository is missing')
    ref = merge_ref(project, merge_refs) if entry is None else target_ref(project, entry, merge_refs)
    label = 'origin/main' if ref == REF else 'configured merge ref'
    if _git(root, 'rev-parse', '--verify', '--quiet', ref + '^{commit}').returncode:
        raise MergeError('local ' + label + ' ref unavailable; update the local repository first')
    result = _git(root, 'rev-list', '--first-parent', ref)
    if result.returncode:
        raise MergeError('local ' + label + ' history unreadable')
    hits = sum(commit.startswith(sha) for commit in result.stdout.splitlines())
    if hits > 1:
        raise MergeError('merge evidence prefix is ambiguous')
    if hits != 1:
        raise MergeError('merge evidence not on ' + label + ' first-parent history')
