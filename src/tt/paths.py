"""Resolve local storage and integration settings without a shell environment."""
import json
import os
from pathlib import Path
import stat


def load_profile():
    explicit = os.environ.get('GG_TRACKING_PROFILE')
    path = Path(explicit or Path.home()/'.config/tt/local.json').expanduser()
    try:
        info = path.lstat()
    except FileNotFoundError:
        if explicit:
            raise
        return {}
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('unsafe profile permissions')
    with path.open(encoding='utf-8') as stream:
        return json.load(stream)


profile = load_profile()


def location(key, default, env=None):
    value = (os.environ.get(env) if env else None) or profile.get(key) or default
    result = Path(value).expanduser()
    if not result.is_absolute():
        raise ValueError('absolute path required')
    return result


state = location('state', Path.home()/'.local/state/tt', 'GG_TRACKING_STATE_ROOT')
database = location('database', state/'tasks.sqlite3', 'GG_TRACKING_DB')
watch = location('watch', state/'watch', 'GG_TRACKING_WATCH')
catalog = location('catalog', Path.home()/'.config/tt/model-catalog.json', 'GG_TRACKING_MODEL_CATALOG')
source_root = location('source_root', state/'sources')
shadow = state/'shadow'
driver = profile.get('driver', 'dispatcher')
signature_header = profile.get('signature_header', 'X-Tracker-Signature')
batch_event = profile.get('batch_event', 'tracking-task.batch')
# Earlier deployments may have stored event sources under other names. The profile maps each current
# name to its former names ({"tt-default": ["..."]}); readers accept them, writers use the current name.
legacy_sources = profile.get('legacy_sources', {})


def source_aliases(name):
    """The current event source name followed by any former names configured in the profile."""
    old = legacy_sources.get(name, ()) if isinstance(legacy_sources, dict) else ()
    return (name, *[s for s in old if isinstance(s, str) and s and s != name])
