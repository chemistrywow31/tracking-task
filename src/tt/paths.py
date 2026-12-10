"""Resolve local storage and integration settings without a shell environment."""
import json
import os
import re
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


# task-parallel work scope (spec §2): logical domains, named areas, shared resources and the global cap.
# Rules only, never secrets. A missing or malformed entry falls back to the conservative default:
# nothing registered (later stages treat unregistered keys as unknown), the two default resources
# below when no resources table is given at all, and max_parallel 2.
_KEY = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
# Used only when the profile gives no resources table at all (spec §8 default: each capacity 1).
DEFAULT_RESOURCES = {'full-suite-queue': 1, 'single-cc-worker': 1}


def task_parallel_config(source=None):
    raw = (profile if source is None else source).get('task_parallel')
    raw = raw if isinstance(raw, dict) else {}

    def table(name):
        value = raw.get(name)
        return {k: v for k, v in value.items() if isinstance(k, str) and _KEY.fullmatch(k)} if isinstance(value, dict) else {}

    domains = sorted(table('domains'))
    areas = {k: v for k, v in table('areas').items() if isinstance(v, dict) and v.get('domain') in domains}
    resources = {k: v['capacity'] for k, v in table('resources').items()
                 if isinstance(v, dict) and type(v.get('capacity')) is int and v['capacity'] >= 1}
    if 'resources' not in raw:
        resources = dict(DEFAULT_RESOURCES)
    # Different domains count as disjoint only when both are declared isolated (spec §2).
    isolated = sorted(k for k, v in table('domains').items() if isinstance(v, dict) and v.get('isolated') is True)
    limit = raw.get('max_parallel')
    return dict(domains=domains, areas=areas, resources=resources, isolated=isolated,
                max_parallel=limit if type(limit) is int and limit >= 1 else 2)


# task-parallel external judges (spec §4). Only commands the owner registers in the private profile run;
# nothing is registered by default and automatic sending of unknown tasks is off. "rule" and "manual"
# are reserved source names. argv[0] must be an absolute path; tt never adds arguments or a shell.
RESERVED_JUDGES = ('rule', 'manual')
DEFAULT_JUDGE_TIMEOUT = 30


def judge_config(source=None):
    raw = (profile if source is None else source).get('task_parallel')
    raw = raw if isinstance(raw, dict) else {}
    table = raw.get('adapters')
    adapters = {}
    for name, entry in (table.items() if isinstance(table, dict) else ()):
        if not (isinstance(name, str) and _KEY.fullmatch(name) and name not in RESERVED_JUDGES and isinstance(entry, dict)):
            continue
        argv, cwd, timeout = entry.get('argv'), entry.get('cwd'), entry.get('timeout', DEFAULT_JUDGE_TIMEOUT)
        if not (isinstance(argv, list) and argv and all(isinstance(x, str) and x and '\0' not in x for x in argv)
                and Path(argv[0]).is_absolute()):
            continue
        if cwd is not None and not (isinstance(cwd, str) and Path(cwd).is_absolute()):
            continue
        if not (type(timeout) is int and 1 <= timeout <= 600):
            continue
        adapters[name] = dict(argv=list(argv), cwd=cwd, timeout=timeout)
    auto = raw.get('auto_unknown_harness')
    return dict(adapters=adapters, auto_unknown=raw.get('auto_unknown') is True,
                auto_unknown_harness=auto if isinstance(auto, str) and auto in adapters else None)


# task-parallel spec delivery (spec §5). Paths and rules only, never key material.
# Without a valid "spec_delivery" block nothing binds and nothing changes. spec_auto_ready (off unless
# exactly true) lets a verified PLAN hand off on its own; while off a verified receipt waits for
# `track spec ready`.
def spec_config(source=None):
    raw = (profile if source is None else source).get('task_parallel')
    raw = raw if isinstance(raw, dict) else {}
    block = raw.get('spec_delivery')
    block = block if isinstance(block, dict) else {}
    roots = block.get('work_roots')
    # Keys longer than 64 characters (the 003 work_root CHECK) count as not configured.
    roots = {k: v for k, v in roots.items() if isinstance(k, str) and len(k) <= 64 and _KEY.fullmatch(k)
             and isinstance(v, str) and Path(v).is_absolute()} if isinstance(roots, dict) else {}
    template = block.get('path_template')
    template = (template if isinstance(template, str) and '{slug}' in template and not template.startswith('/')
                and len(template) <= 1024 else None)
    root = block.get('default_root')
    root = root if root in roots else (next(iter(sorted(roots))) if len(roots) == 1 else None)
    protected = block.get('protected_targets')
    protected = sorted({x for x in protected if isinstance(x, str) and x}) if isinstance(protected, list) else None
    return dict(enabled=bool(roots and template and root), roots=roots, template=template, root=root,
                protected=protected, auto_ready=raw.get('spec_auto_ready') is True)
