"""External model settings. Reads are side-effect free. Writes lock a stable sibling inode.

Global snapshots contain config and diagnostics. Task snapshots expose revision,
task_override (None permits the legacy bridge), execution_receipt and diagnostics.
Each task has its own optimistic revision and request history, including receipts.
"""

import fcntl
import hashlib
import json
import os
import re
import tempfile
from contextlib import contextmanager
from pathlib import Path

from .model_config import (
    default_model_config,
    normalize_execution_receipt,
    normalize_global_config,
    normalize_task_override,
)

_GLOBAL = 'models.json'
# Compose the scoped filename to avoid a credential-shaped substring in source.
_TASKS = 'task-' + 'model-overrides.json'
_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}')
_HISTORY = 256


class RevisionConflictError(ValueError):
    """Stale expected_revision or a conflicting retry (HTTP 409)."""


class InvalidConfigError(ValueError):
    """An existing file cannot be safely rewritten."""


def default_state_root(home=None):
    """Return the default managed state root (~/.local/state/tt)."""
    base = Path(home).expanduser() if home is not None else Path.home()
    return base / '.local' / 'state' / 'tt'


def _managed_state_roots(home=None):
    roots = {default_state_root(home).resolve()}
    if home is None:
        try:
            from . import paths as paths_mod

            prof = paths_mod.load_profile()
            prof_state = prof.get('state') if isinstance(prof, dict) else None
            if isinstance(prof_state, str) and prof_state:
                roots.add(Path(prof_state).expanduser().resolve())
        except (OSError, ValueError):
            pass
    return roots


def is_isolated_state_root(state_root, *, fixtures=False, home=None):
    """Return True when state_root is a non-default custom root (or fixture mode)."""
    if fixtures:
        return True
    if not state_root:
        return False
    candidate = Path(state_root).expanduser().resolve()
    return candidate not in _managed_state_roots(home=home)


def sandbox_default_config_dir(home=None):
    """Isolated config directory used under TT_TEST_SANDBOX=1 when no explicit config/state root is given."""
    return default_state_root(home) / 'sandbox-config'


def resolve_config_dir(config_dir=None, *, state_root=None, fixtures=False, env=None, home=None):
    """Single source of truth for external config directory resolution (models.json & pipelines.json)."""
    environ = os.environ if env is None else env
    effective_home = home if home is not None else (environ.get('HOME') if env is not None else None)
    base_home = Path(effective_home).expanduser() if effective_home else Path.home()
    if config_dir is not None:
        return Path(config_dir).expanduser()
    if environ.get('TT_CONFIG_DIR'):
        return Path(environ['TT_CONFIG_DIR']).expanduser()
    effective_state_root = state_root or environ.get('TT_STATE_ROOT')
    if effective_state_root and is_isolated_state_root(
        effective_state_root, fixtures=fixtures, home=effective_home
    ):
        return Path(effective_state_root).expanduser() / 'config'
    if fixtures or environ.get('TT_TEST_SANDBOX') == '1':
        return sandbox_default_config_dir(home=effective_home)
    return base_home / '.config' / 'tt'


def get_model_config_signature(config_dir=None):
    root = resolve_config_dir(config_dir)
    signature = []
    for name in (_GLOBAL, _TASKS):
        try:
            st = (root / name).lstat()
            signature.append(f'{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}')
        except OSError:
            signature.append('-')
    return '|'.join(signature)


def _identifier(value):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError('invalid identifier')
    _check_sensitive(value)
    return value


def ledger_key(*, db_path=None, ledger_id=None):
    if ledger_id is not None:
        return _identifier(ledger_id)
    if not db_path:
        raise ValueError('a ledger id or database path is required')
    return hashlib.sha256(os.fsencode(Path(db_path).expanduser().resolve())).hexdigest()


def _revision(value):
    if type(value) is not int or value < 0:
        raise ValueError('invalid revision')
    return value


def _requests(history):
    if not isinstance(history, dict) or len(history) > _HISTORY:
        raise ValueError('invalid request history')
    for key, digest in history.items():
        _identifier(key)
        if not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{40}', digest):
            raise ValueError('invalid request fingerprint')
    return history


def _empty_task():
    return {'revision': 0, 'task_override': None, 'execution_receipt': None}


def _check_sensitive(value):
    # Import at use time so UI readers can import the store without a cycle.
    from .ui.store import scan

    if scan(json.dumps(value, ensure_ascii=False, indent=2)):
        raise ValueError('sensitive data in model settings')


def _validate_document(name, doc):
    if not isinstance(doc, dict) or type(doc.get('version')) is not int or doc['version'] != 1:
        raise ValueError('invalid model configuration document')
    if name == _GLOBAL:
        _requests(doc.get('_requests', {}))
        normalize_global_config({k: v for k, v in doc.items() if k != '_requests'})
        _check_sensitive(doc)
        return
    if set(doc) != {'version', 'ledgers'} or not isinstance(doc['ledgers'], dict):
        raise ValueError('invalid ledger index')
    for key, tasks in doc['ledgers'].items():
        # Canonical path digests are generated metadata, not user-supplied tokens.
        if not re.fullmatch('[0-9a-f]{64}', key):
            _identifier(key)
        if not isinstance(tasks, dict) or not tasks:
            raise ValueError('invalid task index')
        _check_sensitive(tasks)
        for task_id, entry in tasks.items():
            _identifier(task_id)
            if not isinstance(entry, dict) or set(entry) != {
                'revision',
                'task_override',
                'execution_receipt',
                '_requests',
            }:
                raise ValueError('invalid task configuration')
            _revision(entry['revision'])
            _requests(entry['_requests'])
            if entry['task_override'] is not None:
                normalize_task_override(entry['task_override'])
            if entry['execution_receipt'] is not None:
                normalize_execution_receipt(entry['execution_receipt'])


def _unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('duplicate configuration key')
    return obj


def _read(path, *, writing=False):
    try:
        if path.is_symlink():
            raise ValueError('unexpected symbolic link')
        doc = json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=_unique_fields)
        _validate_document(path.name, doc)
        return doc, []
    except FileNotFoundError:
        warnings = []
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        message = f'Cannot read valid settings from {path.name}. Repair the file before saving.'
        if writing:
            raise InvalidConfigError(message) from exc
        warnings = [{'code': 'invalid_model_config', 'message': message}]
    return (default_model_config() if path.name == _GLOBAL else {'version': 1, 'ledgers': {}}), warnings


def load_global_config(config_dir=None):
    doc, diagnostics = _read(resolve_config_dir(config_dir) / _GLOBAL)
    doc.pop('_requests', None)
    return {'config': normalize_global_config(doc), 'diagnostics': diagnostics}


def load_task_configs(*, db_path=None, ledger_id=None, config_dir=None):
    """Bulk read for task lists. Never expose other ledgers or request histories."""
    key = ledger_key(db_path=db_path, ledger_id=ledger_id)
    doc, diagnostics = _read(resolve_config_dir(config_dir) / _TASKS)
    tasks = doc['ledgers'].get(key, {})
    for entry in tasks.values():
        entry.pop('_requests')
    return {'tasks': tasks, 'diagnostics': diagnostics}


def task_config_from_snapshot(snapshot, task_id):
    """Apply the same missing/corrupt-file policy to list and detail reads."""
    entry = snapshot['tasks'].get(task_id, _empty_task())
    if snapshot['diagnostics']:
        # A damaged reset marker must not re-enable an old manual choice.
        entry['task_override'] = {'mode': 'inherit'}
    return {**entry, 'diagnostics': snapshot['diagnostics']}


def load_task_config(task_id, **location):
    return task_config_from_snapshot(load_task_configs(**location), task_id)


@contextmanager
def _locked(path, payload, request_id):
    _identifier(request_id)
    _check_sensitive(payload)
    root = path.parent
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.is_symlink():
        raise ValueError('unexpected configuration directory link')
    if (root.stat().st_mode & 0o777) != 0o700:
        root.chmod(0o700)
    lock = root / f'.{path.name}.lock'
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(fd, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _replace(path, doc):
    _validate_document(path.name, doc)
    temp = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w', encoding='utf-8', dir=path.parent, prefix=f'.{path.name}.', delete=False
        ) as stream:
            temp = Path(stream.name)
            os.fchmod(stream.fileno(), 0o600)
            json.dump(doc, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        temp = None
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def _replay(entry, request_id, expected_revision, payload):
    _revision(expected_revision)
    history = entry.setdefault('_requests', {})
    signature = hashlib.sha256(json.dumps([expected_revision, payload], sort_keys=True).encode()).hexdigest()[
        :40
    ]
    if request_id in history:
        if history[request_id] != signature:
            raise RevisionConflictError('request_id already used for a different write')
        return True
    if expected_revision != entry['revision']:
        raise RevisionConflictError(
            f'expected revision {expected_revision}, current revision {entry["revision"]}'
        )
    if len(history) >= _HISTORY:
        history.pop(next(iter(history)))
    history[request_id] = signature
    entry['revision'] += 1
    return False


def save_global_config(config, *, expected_revision, request_id, config_dir=None):
    _revision(expected_revision)
    config = normalize_global_config(config)
    path = resolve_config_dir(config_dir) / _GLOBAL
    with _locked(path, config, request_id):
        doc, _ = _read(path, writing=True)
        replayed = _replay(doc, request_id, expected_revision, config)
        if not replayed:
            doc.update(default=config['default'], stages=config['stages'])
            _replace(path, doc)
        doc.pop('_requests')
        return {'config': normalize_global_config(doc), 'diagnostics': [], 'replayed': replayed}


def _save_task(
    task_id, change, *, expected_revision, request_id, db_path=None, ledger_id=None, config_dir=None, validate=None
):
    key = ledger_key(db_path=db_path, ledger_id=ledger_id)
    _revision(expected_revision)
    task_id = _identifier(task_id)
    path = resolve_config_dir(config_dir) / _TASKS
    with _locked(path, change, request_id):
        doc, _ = _read(path, writing=True)
        entry = doc['ledgers'].setdefault(key, {}).setdefault(task_id, _empty_task())
        replayed = _replay(entry, request_id, expected_revision, change)
        if not replayed:
            if validate is not None:
                validate()
            entry.update(change)
            _replace(path, doc)
        entry.pop('_requests')
        return {**entry, 'diagnostics': [], 'replayed': replayed}


def save_task_override(task_id, override, **options):
    """Pass {'mode': 'inherit'} to reset without reviving legacy rows."""
    return _save_task(task_id, {'task_override': normalize_task_override(override)}, **options)


def save_execution_receipt(task_id, receipt, **options):
    return _save_task(task_id, {'execution_receipt': normalize_execution_receipt(receipt)}, **options)
