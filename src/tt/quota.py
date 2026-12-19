"""§2.8 quota adapters (Stage C).

Loaded only by `track quota check` (runpy, inside that branch). Each adapter is `check(ctx) -> list[entry]`;
`run(harnesses, ctx)` isolates them. Classification helpers come from the catalog module through
`ctx['catalog']` (this module never loads it itself). CLI output is parsed in memory only (first 64 KiB),
never stored or printed; only contract fields leave this module.
"""
from tt import compat
import datetime as dt
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import tempfile

CAP = 64*1024
CODEX_TAIL = 1024*1024
WEEK = 7*86400
POOLS = {'agy': ('gemini', 'claude-gpt')}
SOURCES = {'claude': 'claude-statusline', 'codex': 'codex-rollout', 'agy': 'agy-usage', 'grok': 'grok-usage'}
WINDOW_NAMES = {'five_hour': '5h', 'seven_day': '7d'}
EMAIL = re.compile(r'[\w.+-]+@[\w-]+(\.[\w-]+)+')
USERS = re.compile(r'/Users/[^/\s]+')
PERCENT = re.compile(r'(\d{1,3}(?:\.\d+)?)%')
GROK_KEY = re.compile(r'(?i)(remaining|used).*(percent|pct|fraction|ratio)')


class AdapterFailure(Exception):
    """Raised by an adapter or by `call()`; `code` becomes the entry's detail_code."""
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def sanitize(text, home=None):
    """§2.8.3 output filter: email → <email>, home → ~, /Users/<name> → /Users/<user>, at most 200 chars."""
    text = EMAIL.sub('<email>', str(text))
    home = str(home or Path.home())
    if home and home != '/':
        text = text.replace(home, '~')
    return USERS.sub('/Users/<user>', text)[:200]


# ---------------------------------------------------------------- entries

def _clamp(value):
    return None if value is None else round(max(0.0, min(1.0, float(value))), 6)


def entry(ctx, pool, windows, source, *, exhausted=False, detail_code=None, observed_at=None):
    """A §2.8.2 entry: summary window = least remaining (catalog.pick_window), state via catalog.classify."""
    cat = ctx['catalog']
    windows = [dict(window=w['window'], remaining_fraction=_clamp(w['remaining_fraction']), resets_at=w['resets_at'])
               for w in windows]
    pick = cat['pick_window'](windows)
    remaining = pick['remaining_fraction'] if pick else None
    state = 'exhausted' if exhausted else cat['classify'](remaining, ctx['cfg'])
    return dict(harness=ctx['harness'], pool=pool, state=state, remaining_fraction=remaining,
                resets_at=pick['resets_at'] if pick else None, window=pick['window'] if pick else None,
                windows=windows, source=source, detail_code=detail_code,
                observed_at=ctx['now'] if observed_at is None else observed_at, checked_at=ctx['now'])


def unknown(ctx, pool, source, code, observed_at=None):
    return entry(ctx, pool, [], source, detail_code=code, observed_at=observed_at)


def _epoch(value):
    """Epoch seconds from a number or an ISO-8601 string (trailing Z allowed); None when absent or invalid."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    if isinstance(value, str):
        try:
            parsed = dt.datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            return None
        return int(parsed.timestamp())
    return None


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


# ---------------------------------------------------------------- subprocess (§2.8.3)

def search_path(ctx):
    dirs = []
    for d in os.environ.get('PATH', '').split(os.pathsep) + list(ctx.get('search_dirs') or []):
        if d and d not in dirs:
            dirs.append(d)
    return os.pathsep.join(dirs)


def resolve_cli(ctx):
    """cli_paths[harness] only (regular executable file), else shutil.which over PATH + search_dirs."""
    configured = ctx.get('cli_path')
    if configured:
        try:
            info = os.stat(configured)
        except OSError:
            raise AdapterFailure('adapter_not_installed')
        if not stat.S_ISREG(info.st_mode) or not os.access(configured, os.X_OK):
            raise AdapterFailure('adapter_not_installed')
        return configured
    found = shutil.which(ctx['cli'], path=search_path(ctx))
    if not found:
        raise AdapterFailure('adapter_not_installed')
    return found


def call(ctx, args):
    """Run the CLI in its own process group with the minimal ENV; returns (exit code, stdout, stderr) as text."""
    exe = resolve_cli(ctx)
    env = dict(PATH='/usr/bin:/bin:'+str(Path(exe).parent), HOME=str(ctx['home']), LANG='en_US.UTF-8',
               TERM='dumb', NO_COLOR='1')
    with tempfile.TemporaryDirectory(prefix='quota-') as cwd:
        proc = subprocess.Popen([exe, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, env=env, cwd=cwd, start_new_session=True)
        try:
            out, err = proc.communicate(timeout=ctx['timeout'])
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.communicate()
            raise AdapterFailure('adapter_timeout')
    return (proc.returncode, out[:CAP].decode('utf-8', 'replace'), err[:CAP].decode('utf-8', 'replace'))


# ---------------------------------------------------------------- adapters (§2.8.4)

def check_claude(ctx):
    """Statusline sink file only; never runs `claude`."""
    source = SOURCES['claude']
    sink = Path(ctx.get('state_root', Path(ctx['home'])/'.local/state/tt'))/'quota/claude-statusline.json'
    try:
        info = sink.lstat()
    except OSError:
        return [unknown(ctx, 'default', source, 'no_source')]
    if (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_size > CAP):
        return [unknown(ctx, 'default', source, 'no_source')]
    fd = os.open(sink, os.O_RDONLY | compat.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        raw = stream.read(CAP+1)
    try:
        data = json.loads(raw)
    except ValueError:
        raise AdapterFailure('adapter_bad_output')
    if not isinstance(data, dict) or not isinstance(data.get('rate_limits'), dict):
        raise AdapterFailure('adapter_bad_output')
    captured = _epoch(data.get('captured_at'))
    if captured is None:
        raise AdapterFailure('adapter_bad_output')
    if captured < ctx['now'] - 6*3600:
        return [unknown(ctx, 'default', source, 'stale_source', observed_at=captured)]
    windows = []
    for name, value in data['rate_limits'].items():
        if not isinstance(value, dict) or 'used_percentage' not in value:
            continue
        used = _number(value['used_percentage'])
        if used is None:
            raise AdapterFailure('adapter_bad_output')
        windows.append(dict(window=WINDOW_NAMES.get(name, name), remaining_fraction=1-used/100,
                            resets_at=_epoch(value.get('resets_at'))))
    if not windows:
        raise AdapterFailure('adapter_bad_output')
    return [entry(ctx, 'default', windows, source, observed_at=captured)]


def _first_rate_limits(value):
    if isinstance(value, dict):
        if isinstance(value.get('rate_limits'), dict):
            return value['rate_limits']
        children = value.values()
    elif isinstance(value, list):
        children = value
    else:
        return None
    for child in children:
        found = _first_rate_limits(child)
        if found is not None:
            return found
    return None


def _codex_window(item):
    if not isinstance(item, dict):
        return None
    used, minutes = _number(item.get('used_percent')), _number(item.get('window_minutes'))
    if used is None:
        return None
    name = {300: '5h', 10080: '7d'}.get(minutes, f'{int(minutes)}m' if minutes is not None else None)
    return dict(window=name, remaining_fraction=1-used/100, resets_at=_epoch(item.get('resets_at')))


def check_codex(ctx):
    """Passive: the newest rollout files (≤ 5, modified within 7 days); only the `rate_limits` key is read."""
    source = SOURCES['codex']
    files = []
    for path in (Path(ctx['home'])/'.codex/sessions').glob('*/*/*/rollout-*.jsonl'):
        try:
            info = path.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and ctx['now'] - info.st_mtime <= WEEK:
            files.append((info.st_mtime, path))
    files.sort(key=lambda f: f[0], reverse=True)
    for _, path in files[:5]:
        with open(path, 'rb') as stream:
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell()-CODEX_TAIL))
            tail = stream.read()
        last = None
        for line in tail.splitlines():
            if b'"rate_limits"' not in line:
                continue
            try:
                parsed = json.loads(line)
            except ValueError:
                continue
            limits = _first_rate_limits(parsed)
            if limits is not None:
                last = (limits, parsed.get('timestamp') if isinstance(parsed, dict) else None)
        if last is None:
            continue
        limits, stamp = last
        windows = [w for w in (_codex_window(limits.get('primary')), _codex_window(limits.get('secondary'))) if w]
        spend = limits.get('spend_control_reached')
        exhausted = limits.get('rate_limit_reached_type') is not None or (spend is not None and spend is not False)
        if not windows and not exhausted:
            raise AdapterFailure('adapter_bad_output')
        return [entry(ctx, 'default', windows, source, exhausted=exhausted, observed_at=_epoch(stamp))]
    return [unknown(ctx, 'default', source, 'no_source')]


def parse_agy(ctx, text):
    """`agy -p /usage`: tab-separated four-column lines; anything else is skipped (§2.8.4)."""
    pools = {p: dict(windows={}, bad=False, unverified=False) for p in POOLS['agy']}
    for line in text.splitlines():
        cols = [c.strip() for c in line.split('\t')]
        if len(cols) != 4:
            continue
        group, kind = cols[0].lower(), cols[1].lower()
        if 'gemini' in group:
            pool = pools['gemini']
        elif 'claude' in group or 'gpt' in group:
            pool = pools['claude-gpt']
        else:
            continue
        if 'weekly' in kind:
            window = '7d'
        elif 'five hour' in kind:
            window = '5h'
        else:
            continue
        match = PERCENT.fullmatch(cols[2])
        if not match or float(match.group(1)) > 100:
            pool['bad'] = True
            continue
        p = float(match.group(1))/100
        remaining = 1-p if 'used' in kind else p
        try:
            reset = dt.datetime.fromisoformat(cols[3].replace('Z', '+00:00') if cols[3].endswith('Z') else cols[3])
        except ValueError:
            pool['bad'] = True
            continue
        if reset.tzinfo is None:
            pool['bad'] = True
            continue
        resets_at = int(reset.timestamp())
        if reset.year == 1970:
            resets_at = None
            pool['unverified'] = True
        pool['windows'][window] = dict(window=window, remaining_fraction=remaining, resets_at=resets_at)
    out = []
    for name, pool in pools.items():
        if pool['bad'] or not pool['windows']:
            out.append(unknown(ctx, name, SOURCES['agy'], 'adapter_bad_output'))
        else:
            out.append(entry(ctx, name, list(pool['windows'].values()), SOURCES['agy'],
                             detail_code='reset_unverified' if pool['unverified'] else None))
    return out


def check_agy(ctx):
    code, out, _ = call(ctx, ['-p', '/usage'])
    if code != 0:
        raise AdapterFailure('adapter_error')
    return parse_agy(ctx, out)


def _grok_windows(value, name, found):
    if isinstance(value, dict):
        remaining, reset = None, None
        for key, item in value.items():
            match = GROK_KEY.search(key)
            if remaining is None and match and _number(item) is not None:
                fraction = float(item)/100 if item > 1 else float(item)
                remaining = 1-fraction if match.group(1).lower() == 'used' else fraction
            elif reset is None and 'reset' in key.lower():
                reset = _epoch(item)
        if remaining is not None:
            found.append(dict(window=WINDOW_NAMES.get(name, name or 'default'), remaining_fraction=remaining,
                              resets_at=reset))
        for key, item in value.items():
            _grok_windows(item, key, found)
    elif isinstance(value, list):
        for item in value:
            _grok_windows(item, name, found)
    return found


def check_grok(ctx):
    """Only with a running leader (socket present); otherwise the CLI is not called at all."""
    source = SOURCES['grok']
    if not os.path.lexists(Path(ctx['home'])/'.grok/leader.sock'):
        return [unknown(ctx, 'default', source, 'leader_not_running')]
    code, out, err = call(ctx, ['usage', '--json'])
    if code == 1:
        low = err.lower()
        for needle, detail in (("not signed in", 'not_signed_in'), ("can't show your plan's usage here", 'shell_route'),
                               ("can't report usage", 'leader_too_old')):
            if needle in low:
                return [unknown(ctx, 'default', source, detail)]
        raise AdapterFailure('adapter_error')
    if code != 0:
        raise AdapterFailure('adapter_error')
    if out.strip() == 'Usage limits are managed by your team.':
        return [unknown(ctx, 'default', source, 'team_managed')]
    try:
        data = json.loads(out)
    except ValueError:
        raise AdapterFailure('adapter_bad_output')
    windows = _grok_windows(data, None, [])
    if not windows:
        raise AdapterFailure('adapter_bad_output')
    return [entry(ctx, 'default', windows, source)]


ADAPTERS = {'claude': check_claude, 'codex': check_codex, 'agy': check_agy, 'grok': check_grok}


# ---------------------------------------------------------------- wrapper

def default_search_dirs(home):
    env = os.environ.get('TT_QUOTA_SEARCH_DIRS')
    if env is None:
        env = os.environ.get('GG_TRACKING_QUOTA_SEARCH_DIRS')
    if env is not None:
        return [d for d in env.split(':') if d]
    return ['/opt/homebrew/bin', '/usr/local/bin', str(Path(home)/'.local/bin'), str(Path(home)/'.grok/bin')]


def run(harnesses, ctx):
    """Run each harness's adapter in turn, isolated: one failing never affects the others.

    `harnesses` is a list of harness ids; `ctx` carries now, timeout, home, search_dirs, cfg (resolved
    routing.quota), catalog (the catalog module dict) and cli (harness id → CLI name). Harnesses whose
    adapter is null are skipped.
    """
    cfg = ctx['cfg']
    out = []
    for harness in harnesses:
        name = (cfg.get('adapters') or {}).get(harness)
        if name is None:
            continue
        local = dict(ctx, harness=harness, adapter=name, cli=(ctx.get('cli') or {}).get(harness) or name,
                     cli_path=(cfg.get('cli_paths') or {}).get(harness))
        source = SOURCES.get(name, name)
        try:
            out.extend(ADAPTERS[name](local))
        except KeyboardInterrupt:
            raise
        except BaseException as exc:
            code = exc.code if isinstance(exc, AdapterFailure) else 'adapter_error'
            out.extend(unknown(local, pool, source, code) for pool in POOLS.get(name, ('default',)))
    return out
