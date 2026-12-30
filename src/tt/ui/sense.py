"""Real-time sensing reader, task enrichment, manual sense trigger, and owner-bot nudge.

Strictly read-only against the optional CW Hub DB (cw_factory.sqlite3), with graceful
fallback when the DB file or any table does not exist yet. Never hardcodes home paths.
"""
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import unicodedata
import uuid

from .. import model_dispatch
from . import dbconn

_SECRET_TOKEN_RE = re.compile(
    r'(?:sk-|gh[pousr]_|github_pat_|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}|'
    r'(?<![A-Za-z0-9_])(?i:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}|'
    r'-----BEGIN [A-Z ]*PRIVATE KEY-----'
)
_SECRET_RE = re.compile(
    r'(?:sk-|gh[pousr]_|github_pat_|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}|'
    r'(?<![A-Za-z0-9_])(?i:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}|'
    r'(?i:(?<![A-Za-z0-9_])(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|aws_secret_access_key|aws_session_token)\s*[:=]\s*\S+)|'
    r'-----BEGIN [A-Z ]*PRIVATE KEY-----'
)
_URI_CRED_RE = re.compile(
    r'(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,15}://[^/\s:@]*:[^/\s@]+@',
    re.IGNORECASE,
)
_SENSITIVE_KEY_SEGMENTS = frozenset({
    'pwd', 'passwd', 'password', 'secret', 'secrets', 'token',
    'apikey', 'credential', 'credentials', 'dsn', 'cookie', 'cookies', 'pass',
})
_SENSITIVE_KEY_EXACT = frozenset({'auth', 'authorization'})
_SENSITIVE_KEY_PAIRS = frozenset({
    ('api', 'key'),
    ('private', 'key'),
    ('access', 'key'),
    ('secret', 'key'),
    ('signing', 'key'),
    ('auth', 'token'),
    ('auth', 'key'),
    ('session', 'key'),
    ('master', 'key'),
    ('client', 'secret'),
})
_KEY_SEG_SPLIT_RE = re.compile(r'[_-]+')
_INLINE_KV_KEY_RE = re.compile(
    r'(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{1,63})(?=\s*[:=]\s*\S)'
)
_INLINE_KV_TAIL_RE = re.compile(r'(\s*[:=]\s*)(\S+)')
_STORE_KEY_TRIGGER_RE = re.compile(
    r'(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_-]){0,3}(?:token|secret|password|passwd|api[_-]?key)$',
    re.IGNORECASE,
)
_URL_RE = re.compile(r'https?://[^\s<>"\'）)》」】，。！？]+', re.IGNORECASE)
_URL_PARAM_RE = re.compile(r'([?&#])([^=&#\s]{1,128})=([^&#\s]*)')
_URL_EXTRA_SENSITIVE_KEYS = frozenset({'sig', 'signature', 'key', 'sas'})
_SPACE_USER_PATH_RE = re.compile(
    r'(?:/' + r'Users/|/' + r'home/|[A-Za-z]:\\' + r'Users\\)[^/\\\r\n\'"]+?(?=/|\\|$)'
)
_USER_PATH_RE = re.compile(
    r'(?:/' + r'Users/|/' + r'home/|[A-Za-z]:\\' + r'Users\\)[^/\\\s\'"]+'
)
_PROJECT_RE = re.compile(r'[A-Za-z0-9_-]{1,64}')
_STUDIO_SLUG_RE = re.compile(r'[a-z0-9][a-z0-9_-]{0,39}')
_STUDIO_DISPATCH_KEYS = frozenset({'request_id', 'project', 'title', 'priority', 'stage', 'next_action', 'wake'})
_STUDIO_REGISTER_TRACK_KEYS = frozenset({'request_id', 'project', 'title', 'priority', 'stage', 'session_key', 'worktree', 'agent'})
_STUDIO_TASK_STATE_KEYS = frozenset({'task_id', 'state', 'request_id', 'note', 'wait_for', 'stage'})
_STUDIO_TASK_STATES = frozenset({'ready', 'waiting', 'running', 'review', 'closed'})
_STUDIO_PROJECT_UPDATE_KEYS = frozenset({'id', 'create', 'label', 'description', 'archived', 'request_id'})
_STUDIO_STAGES = ('dispatch', 'spec', 'dev')
_STUDIO_STATE_ZH = {
    'draft': '草稿',
    'waiting': '待命',
    'ready': '貨架',
    'claiming': '接單',
    'running': '開發',
    'saved': '交接',
    'review': '審查',
    'decision': '待決',
    'blocked': '受阻',
    'closed': '交付',
}
_TRANSIENT_SENSE_KEYS = frozenset({'live_state', 'stall_reason', 'live_worker', 'live_seen', 'live_stage'})
VALID_STAGES = frozenset({'dispatch', 'spec', 'dev', 'test', 'review', 'deploy'})
VALID_STAGE_SLUG_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,24}$')
_STAGE_ALIASES = {
    'triage': 'dispatch',
    'assign': 'dispatch',
    'sre': 'deploy',
    'ship': 'deploy',
}
_STAGE_SEGMENT_SPEC = frozenset({'dispatch', 'triage', 'assign', 'spec', 'plan', 'intake', 'research', 'brief'})
_STAGE_SEGMENT_SHIP = frozenset({'review', 'approve', 'audit', 'deploy', 'sre', 'ship'})
_STAGE_PLACEHOLDERS = frozenset({'none', 'null'})
VALID_COMPLEXITIES = frozenset({'C0', 'C1', 'C2', 'C3'})
_OFFICE_STAGE_ORDER = {
    'boss': 0,
    'dispatch': 1,
    'triage': 1,
    'assign': 1,
    'intake': 2,
    'spec': 2,
    'research': 2,
    'dev': 3,
    'draft': 3,
    'execute': 3,
    'produce': 4,
    'test': 4,
    'review': 5,
    'approve': 5,
    'deploy': 6,
    'sre': 6,
    'done': 7,
    'publish': 7,
}


def _derive_office_stage(handoff_ref, segment, state, explicit_stage=None):
    norm_explicit = normalize_stage_slug(explicit_stage)
    if norm_explicit:
        return norm_explicit
    if state == 'closed':
        return 'done'
    kv_stage = normalize_stage_slug(parse_handoff_ref(handoff_ref).get('stage') or '')
    if kv_stage:
        return kv_stage
    seg = str(segment or '').strip().lower()
    if state == 'review' or seg == 'ship':
        return 'review'
    if seg == 'spec':
        return 'spec'
    return 'dev'


def _derive_office_direction(from_stage, to_stage, from_state, to_state):
    if to_state == 'closed' or to_stage == 'done':
        return 'ship'
    if from_state == 'closed' and to_state != 'closed':
        return 'rework'
    if to_state in ('waiting', 'blocked') and from_state in ('running', 'review', 'claiming'):
        return 'rework'
    if from_stage in _OFFICE_STAGE_ORDER and to_stage in _OFFICE_STAGE_ORDER:
        if _OFFICE_STAGE_ORDER[to_stage] > _OFFICE_STAGE_ORDER[from_stage]:
            return 'advance'
        if _OFFICE_STAGE_ORDER[to_stage] < _OFFICE_STAGE_ORDER[from_stage]:
            return 'rework'
    if from_state == 'review' and to_state in ('ready', 'running', 'waiting', 'blocked'):
        return 'rework'
    if from_state in ('', 'draft', 'waiting') and to_state == 'ready':
        return 'dispatch'
    return 'advance'


def _format_office_handoff_ref(from_stage, to_stage, from_state, to_state, direction, note=''):
    parts = [
        'office=1',
        f'from_stage={from_stage or ""}',
        f'to_stage={to_stage or ""}',
        f'from_state={from_state or ""}',
        f'to_state={to_state or ""}',
        f'dir={direction or "advance"}',
    ]
    if note:
        clean_note = _scrub(note, limit=120).replace('|', '/')
        if clean_note:
            parts.append(f'note={clean_note}')
    return '|'.join(parts)


def is_valid_stage_slug(value):
    return isinstance(value, str) and value not in _STAGE_PLACEHOLDERS and bool(VALID_STAGE_SLUG_RE.fullmatch(value))


def normalize_stage_slug(value):
    """Normalize a stage slug and map built-in aliases ('triage'/'assign' -> 'dispatch', 'sre'/'ship' -> 'deploy')."""
    if not isinstance(value, str):
        return ''
    st = value.strip().lower()
    if not is_valid_stage_slug(st):
        return ''
    return _STAGE_ALIASES.get(st, st)


def stage_to_segment(stage, state=None):
    """Map any custom stage slug safely onto task.segment CHECK ('spec' | 'dev' | 'ship')."""
    st = normalize_stage_slug(stage) or str(stage or '').strip().lower()
    if st in _STAGE_SEGMENT_SHIP or state == 'review':
        return 'ship'
    if st in _STAGE_SEGMENT_SPEC:
        return 'spec'
    return 'dev'


def is_sensitive_key_name(key):
    """True when a key name split on ``_``/``-`` denotes a credential/secret without false-matching benign keys."""
    norm = str(key or '').strip().lower()
    if not norm:
        return False
    if norm in _SENSITIVE_KEY_EXACT:
        return True
    segs = [s for s in _KEY_SEG_SPLIT_RE.split(norm) if s]
    if not segs:
        return False
    if any(s in _SENSITIVE_KEY_SEGMENTS for s in segs):
        return True
    if any((segs[i], segs[i + 1]) in _SENSITIVE_KEY_PAIRS for i in range(len(segs) - 1)):
        return True
    return False


def _scrub_url_param(m):
    sep, param_name, param_val = m.group(1), m.group(2), m.group(3)
    if not param_val:
        return m.group(0)
    norm = param_name.strip().lower()
    if norm in _URL_EXTRA_SENSITIVE_KEYS or is_sensitive_key_name(norm):
        return f'{sep}{param_name}=[REDACTED]'
    segs = [s for s in _KEY_SEG_SPLIT_RE.split(norm) if s]
    if any(s in ('sig', 'signature') for s in segs):
        return f'{sep}{param_name}=[REDACTED]'
    return m.group(0)


def _scrub_url_match(m):
    url = m.group(0)
    if '?' not in url and '#' not in url:
        return url
    return _URL_PARAM_RE.sub(_scrub_url_param, url)


def _scrub_inline_kv(text):
    """Single-pass O(N) key=value / key: value scrubber that never eats sensitive keys after benign labels."""
    out = []
    pos = 0
    for m in _INLINE_KV_KEY_RE.finditer(text):
        if m.start() < pos:
            continue
        key = m.group(1)
        if not is_sensitive_key_name(key):
            continue
        tail = _INLINE_KV_TAIL_RE.match(text, m.end())
        if not tail:
            continue
        out.append(text[pos:m.start()])
        sep = tail.group(1)
        if _STORE_KEY_TRIGGER_RE.search(key):
            out.append('[redacted]')
        else:
            out.append(f'{key}{sep}[REDACTED]')
        pos = tail.end()
    if pos == 0:
        return text
    out.append(text[pos:])
    return ''.join(out)


def scrub_line(line):
    """Shared single-pass O(N) scrubber for signed URLs, URI creds, compound secret keys, tokens, PEM, and paths."""
    clean = str(line or '')
    if not clean:
        return ''
    if '://' in clean:
        clean = _URL_RE.sub(_scrub_url_match, clean)
        clean = _URI_CRED_RE.sub('[redacted]@', clean)
    if ':' in clean or '=' in clean:
        clean = _scrub_inline_kv(clean)
    clean = _SECRET_TOKEN_RE.sub('[redacted]', clean)
    if '/Users/' in clean or '/home/' in clean or ':\\Users\\' in clean:
        clean = _SPACE_USER_PATH_RE.sub('~', clean)
        clean = _USER_PATH_RE.sub('~', clean)
    return clean


def _scrub(text, limit=240):
    clean = scrub_line(text)
    clean = ' '.join(clean.splitlines()).strip()
    return clean[:limit]

VALID_LIVE_STATES = frozenset({'live', 'stalled', 'starved', 'queued', 'waiting', 'idle'})
VALID_STALL_REASONS = frozenset({
    'none', 'no_active_worker', 'ci_failed', 'merge_conflict',
    'starved_project_idle', 'backlog_aging',
})
VALID_PR_CI = frozenset({'pass', 'fail', 'pending', 'conflict', 'merged', 'unknown'})

STALL_REASON_ZH = {
    'no_active_worker': '無活躍 Worker',
    'ci_failed': 'CI 失敗',
    'merge_conflict': '合併衝突',
    'starved_project_idle': '專案閒置待開工',
    'backlog_aging': '排隊已久',
}

PROJECT_OWNER_BOTS = {}
DEFAULT_OWNER_BOT = ''
STALE_SENSOR_SEC = 180
# A direct hook session stays visible in the live worker list and eligible for register-track binding for 120s.
DIRECT_SESSION_TTL_SEC = 120
# A task's live claim (live_state=live in handoff_ref, or an agent session left 'active') is trusted for as long
# as a sensor counts as fresh. Past that, whoever made the claim has stopped reporting and nothing takes it back.
LIVE_CLAIM_TTL_SEC = STALE_SENSOR_SEC
SUBPROCESS_TIMEOUT = 15


def _load_factory_config():
    """Load FactoryConfig once, returning None if config cannot be parsed."""
    try:
        from .. import config as factory_config
        return factory_config.load_config()
    except (OSError, ValueError, KeyError):
        return None


def owner_bot_for(project, *, cfg=None):
    """Resolve canonical owner bot recipient for a project code via external config (no placeholder fallback)."""
    key = str(project or '').strip()
    if key and key in PROJECT_OWNER_BOTS:
        return PROJECT_OWNER_BOTS[key]
    loaded = cfg if cfg is not None else _load_factory_config()
    return loaded.owner_bot_for(key) if loaded is not None else DEFAULT_OWNER_BOT


def _default_spec_bot(*, cfg=None):
    """Resolve dispatcher/coordinator bot for dispatch/spec quick dispatch (never falls back to placeholder)."""
    loaded = cfg if cfg is not None else _load_factory_config()
    if loaded is None:
        return DEFAULT_OWNER_BOT
    return loaded.effective_dispatcher_bot() or loaded.default_owner_bot or DEFAULT_OWNER_BOT


def _validate_ui_mail_recipient(target_bot, *, cfg=None):
    """Validate a resolved UI mail recipient through the shared hub store validator."""
    from ..hub import store as hub_store
    loaded = cfg if cfg is not None else _load_factory_config()
    return hub_store.validate_mail_recipient(target_bot, config=loaded)


def hub_db_path(explicit=None):
    """Resolve optional Hub SQLite path (explicit -> TT_HUB_DB -> CW_HUB_DB -> factory.toml -> default home path)."""
    if explicit:
        return Path(explicit).expanduser()
    for env_name in ('TT_HUB_DB', 'CW_HUB_DB'):
        env_val = os.environ.get(env_name)
        if env_val:
            return Path(env_val).expanduser()
    try:
        from .. import config as factory_config
        cfg = factory_config.load_config()
        if cfg.hub_db_configured:
            return cfg.hub_db
    except Exception:
        pass
    return Path.home() / '.local' / 'state' / 'tt' / 'hub.sqlite3'


def parse_handoff_ref(raw):
    """Parse pipe-separated k=v pairs from task.handoff_ref safely."""
    out = {}
    if not raw or not isinstance(raw, str):
        return out
    for part in raw.split('|'):
        seg = part.strip()
        if not seg or '=' not in seg:
            continue
        k, v = seg.split('=', 1)
        k, v = k.strip(), v.strip()
        if k and v:
            out[k] = v
    return out


def parse_after(kv):
    """Parse comma-separated parent task IDs from handoff_ref 'after=' key."""
    raw = kv.get('after', '')
    if not raw:
        return []
    out, seen = [], set()
    for token in raw.split(','):
        tid = token.strip()
        if tid and tid not in seen:
            seen.add(tid)
            out.append(tid)
    return out


def _int_or_none(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    text = str(value).strip()
    if text.isdigit():
        return int(text)
    try:
        num = int(float(text))
        return num if num >= 0 else None
    except ValueError:
        return None


def _int_default(value, default=0):
    parsed = _int_or_none(value)
    return default if parsed is None else parsed


def _bool_default(value, default=False):
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    text = str(value).strip().lower()
    if text in ('1', 'true', 'yes', 'on'):
        return True
    if text in ('0', 'false', 'no', 'off', ''):
        return False
    return default


def preload_sense_context(db, key=None, *, has_harness_session=None):
    """Batch-load unmet dep parents and latest harness_session rows in O(1) SQL queries."""
    args = (key,) if key else ()
    dep_unmet = {}
    for child, parent in db.execute(
        """SELECT DISTINCT d.child, d.parent
           FROM dep d
           JOIN task p ON p.id = d.parent
           WHERE p.state != 'closed'
             AND NOT EXISTS (
               SELECT 1 FROM milestone m
               WHERE m.task_id = d.parent AND m.name = d.needs AND m.scope = d.scope
             )""" + (' AND d.child = ?' if key else '') + ' ORDER BY d.child, d.parent',
        args,
    ):
        dep_unmet.setdefault(child, []).append(parent)

    if has_harness_session is None:
        has_harness_session = db.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='harness_session'"
        ).fetchone() is not None

    sessions = {}
    if has_harness_session:
        for row in db.execute(
            """SELECT task_id, harness, handle, worktree_path, state, last_seen_at
               FROM (
                 SELECT task_id, harness, handle, worktree_path, state, last_seen_at,
                        row_number() OVER (
                          PARTITION BY task_id
                          ORDER BY CASE WHEN state='active' THEN 0 ELSE 1 END, last_seen_at DESC, rowid DESC
                        ) AS _rn
                 FROM harness_session""" + (' WHERE task_id = ?' if key else '') + """
               ) WHERE _rn = 1""",
            args,
        ):
            sessions[row['task_id']] = dict(row)

    return dict(dep_unmet=dep_unmet, sessions=sessions)


def _session_worker(session):
    if not session:
        return None
    handle = session.get('handle')
    if handle:
        return str(handle)
    wt = session.get('worktree_path')
    if wt:
        name = Path(str(wt)).name
        if name:
            return name
    harness = session.get('harness')
    return str(harness) if harness else None


def enrich_task(task_row, now, *, dep_unmet=(), session=None, task_states=None, db=None):
    """Compute live sensing fields for one task row with zero N+1 queries in batch mode."""
    tid = task_row['id']
    state = task_row['state']
    paused = bool(task_row['paused']) if 'paused' in task_row.keys() else False
    runner = task_row['runner'] if 'runner' in task_row.keys() else 'unknown'
    last_at = task_row['last_at'] if 'last_at' in task_row.keys() else None
    term = task_row['term'] if 'term' in task_row.keys() else None
    handoff_ref = task_row['handoff_ref'] if 'handoff_ref' in task_row.keys() else None

    kv = parse_handoff_ref(handoff_ref)
    idle_mins = max(0, int((now - last_at) // 60)) if last_at is not None else 0

    pr_ci_raw = kv.get('pr_ci')
    pr_ci = pr_ci_raw if pr_ci_raw in VALID_PR_CI else None

    stage = normalize_stage_slug(kv.get('stage') or '')

    live_stage = normalize_stage_slug(kv.get('live_stage') or '')

    parent_raw = (kv.get('parent') or '').strip()
    parent = '' if not parent_raw or parent_raw.lower() in ('none', 'null', '-') else parent_raw

    complexity_raw = (kv.get('complexity') or '').strip().upper()
    complexity = complexity_raw if complexity_raw in VALID_COMPLEXITIES else ''

    if state == 'closed':
        return dict(
            live_state='idle',
            live_worker=None,
            live_seen_at=_int_or_none(kv.get('live_seen')),
            stall_reason='none',
            pr_ci=pr_ci,
            idle_mins=idle_mins,
            unmet_deps=[],
            stage=stage,
            live_stage='',
            parent=parent,
            complexity=complexity,
        )

    # Unmet dependencies: union of dep table unmet parents + handoff_ref after= unmet parents.
    unmet_deps = []
    seen = set()
    for p in dep_unmet or ():
        if p and p != tid and p not in seen:
            seen.add(p)
            unmet_deps.append(p)

    after_ids = [p for p in parse_after(kv) if p != tid and p not in seen]
    if after_ids:
        states = task_states
        if states is None and db is not None:
            ph = ','.join('?' * len(after_ids))
            states = {r[0]: r[1] for r in db.execute(f'SELECT id, state FROM task WHERE id IN ({ph})', tuple(after_ids))}
        if states is not None:
            for p in after_ids:
                p_state = states.get(p)
                if p_state is not None and p_state != 'closed':
                    seen.add(p)
                    unmet_deps.append(p)

    # Determine live_state (explicit tt-sense value wins; otherwise clean deterministic fallback).
    raw_live_state = kv.get('live_state')
    if raw_live_state in VALID_LIVE_STATES:
        live_state = raw_live_state
        # The sensor files every waiting task as 'waiting'. Which of them a dependency still holds back is known
        # here, from the dependency table as it is now, so that one is 'queued' (the same answer as the fallback
        # below): the "waits for <parent>" mark must not vanish once the sensor has passed.
        if live_state == 'waiting' and unmet_deps and not paused and state in ('waiting', 'ready', 'draft'):
            live_state = 'queued'
    elif paused or state == 'decision':
        live_state = 'waiting'
    elif unmet_deps and state in ('waiting', 'ready', 'draft'):
        live_state = 'queued'
    elif state == 'waiting':
        live_state = 'waiting'
    elif state in ('running', 'claiming', 'review', 'saved') and (
        runner == 'active' or (session and session.get('state') == 'active')
    ):
        live_state = 'live'
    else:
        live_state = 'idle'

    raw_worker = kv.get('live_worker')
    if raw_worker and raw_worker.lower() not in ('none', 'null', '-'):
        live_worker = raw_worker
    elif session and session.get('state') == 'active':
        live_worker = _session_worker(session)
    elif live_state == 'live' and term:
        live_worker = str(term)
    else:
        live_worker = None

    live_seen_at = _int_or_none(kv.get('live_seen'))
    if live_seen_at is None and session and session.get('last_seen_at') is not None:
        live_seen_at = _int_or_none(session.get('last_seen_at'))

    raw_reason = kv.get('stall_reason')
    stall_reason = raw_reason if raw_reason in VALID_STALL_REASONS else 'none'

    # The task was last sighted at the newer of the sensor's note and its own active session's heartbeat. With
    # only the former, a sensor that went quiet took a task off LIVE while the agent on it was still reporting.
    if session and session.get('state') == 'active':
        session_seen = _int_or_none(session.get('last_seen_at'))
        if session_seen is not None and (live_seen_at is None or session_seen > live_seen_at):
            live_seen_at = session_seen

    # Expire a live claim nobody has renewed. Without this a sensor that stopped, or an agent that went away
    # without closing its session, leaves the task reporting LIVE with its worker for good.
    if live_state == 'live' and live_seen_at is not None and now - live_seen_at > LIVE_CLAIM_TTL_SEC:
        live_state = 'idle'
        live_worker = None
        live_stage = ''

    return dict(
        live_state=live_state,
        live_worker=live_worker,
        live_seen_at=live_seen_at,
        stall_reason=stall_reason,
        pr_ci=pr_ci,
        idle_mins=idle_mins,
        unmet_deps=unmet_deps,
        stage=stage,
        live_stage=live_stage,
        parent=parent,
        complexity=complexity,
    )


def _open_hub_ro(path):
    """Open an existing Hub DB read-only (supporting WAL mode when -shm is absent).

    Checks existence first so a missing DB file is never created. Opens with mode=rw
    plus immediate PRAGMA query_only=ON so SQLite can attach/create WAL -shm without
    mutating DB contents; falls back to mode=ro&immutable=1 only if OS permissions deny
    rw and no -wal file exists.
    """
    p = Path(path).expanduser()
    if not p.is_file():
        return None
    resolved = p.resolve()
    uri = resolved.as_uri()
    try:
        db = sqlite3.connect(uri + '?mode=rw', uri=True, timeout=0.25)
        try:
            db.execute('PRAGMA query_only = ON')
            db.execute('PRAGMA busy_timeout = 250')
        except BaseException:
            db.close()
            raise
        db.row_factory = sqlite3.Row
        return db
    except sqlite3.OperationalError:
        wal = Path(str(resolved) + '-wal')
        if wal.exists():
            raise
        db = sqlite3.connect(uri + '?mode=ro&immutable=1', uri=True, timeout=0.25)
        try:
            db.execute('PRAGMA query_only = ON')
            db.execute('PRAGMA busy_timeout = 250')
        except BaseException:
            db.close()
            raise
        db.row_factory = sqlite3.Row
        return db


def _format_age_text(age_s):
    age = max(0, int(age_s))
    if age < 60:
        return f'{age}s'
    if age < 3600:
        return f'{age // 60}m'
    return f'{age // 3600}h'


def _read_direct_sessions_meta(tt_db_path, now=None, ttl_sec=DIRECT_SESSION_TTL_SEC):
    """Read live direct-hook sessions from tasks.sqlite3 (read-only).

    Returns ``(workers, latest_seen_at, worker_paths, last_heartbeat_at)`` where ``workers`` are
    normalized ``active_workers`` entries without raw filesystem paths. ``last_heartbeat_at`` is when an agent
    heartbeat (active or a stop) last arrived, however long ago: the worker list forgets an agent after
    ``ttl_sec``, but "it reported once and has been quiet since" is not the same as "nothing ever reported".
    """
    if not tt_db_path:
        return [], None, [], None
    now = int(time.time()) if now is None else int(now)
    cutoff = now - max(0, int(ttl_sec))
    try:
        db = _open_hub_ro(tt_db_path)
    except (OSError, sqlite3.Error):
        return [], None, [], None
    if db is None:
        return [], None, [], None

    workers = []
    worker_paths = []
    seen_session_keys = set()
    latest_seen = None
    last_heartbeat = None

    try:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        has_task = 'task' in tables

        # When an agent heartbeat last arrived, however long ago and whatever it said (active, idle, a stop).
        # Only the rows `tt hook-ping` writes count: its sessions (substrate 'hook') and its heartbeat
        # deliveries. A lease session written by a plain claim is not a heartbeat: counting it would leave an
        # install with no sensing at all reading as "went quiet" for good, and its ledger would never drive
        # the office again. The sensor's own orca sessions stay out too; a future timestamp is not believed.
        heartbeat_times = []
        if 'harness_session' in tables:
            hs_cols = {r[1] for r in db.execute('PRAGMA table_info(harness_session)')}
            if 'substrate' in hs_cols:
                heartbeat_times.append(db.execute(
                    """SELECT max(last_seen_at) FROM harness_session
                       WHERE substrate IN ('hook', 'hook_inferred') AND session_key NOT LIKE 'orca:%' AND last_seen_at <= ?""",
                    (now,),
                ).fetchone()[0])
        if 'hook_delivery' in tables:
            heartbeat_times.append(db.execute(
                """SELECT max(seen_at) FROM hook_delivery
                   WHERE (canonical_event IN ('heartbeat_active', 'heartbeat_idle') OR canonical_event LIKE 'owner_wait.%')
                     AND seen_at <= ?""",
                (now,),
            ).fetchone()[0])
        for raw_seen in heartbeat_times:
            seen = _int_or_none(raw_seen)
            if seen is not None and (last_heartbeat is None or seen > last_heartbeat):
                last_heartbeat = seen

        if 'harness_session' in tables:
            hs_cols = {r[1] for r in db.execute('PRAGMA table_info(harness_session)')}
            join_task = 'LEFT JOIN task t ON t.id = hs.task_id' if has_task else ''
            proj_col = "coalesce(t.project, '') AS project" if has_task else "'' AS project"
            open_task_clause = "AND (t.id IS NULL OR t.state != 'closed')" if has_task else ''
            sensor_prefixes = {'orca', 'runner'}
            cfg_loaded = _load_factory_config()
            if cfg_loaded is not None and cfg_loaded.runner_name.strip():
                rn_low = cfg_loaded.runner_name.strip().lower()
                sensor_prefixes.add(rn_low)
                sensor_prefixes.add(rn_low[:16])
            prefix_conds = ' AND '.join("lower(hs.session_key) NOT LIKE ?" for _ in sensor_prefixes)
            prefix_params = tuple(f'{p}:%' for p in sorted(sensor_prefixes))
            if 'substrate' in hs_cols:
                # Explicit non-'sense' substrate (e.g. 'hook') is always kept; prefix inference applies only to legacy NULL/empty substrate.
                sensor_filter = (
                    f"((coalesce(hs.substrate, '') != '' AND lower(coalesce(hs.substrate, '')) != 'sense') "
                    f"OR (coalesce(hs.substrate, '') = '' AND {prefix_conds}))"
                )
            else:
                sensor_filter = prefix_conds
            for row in db.execute(
                f"""SELECT hs.session_key, hs.task_id, hs.harness, hs.role, hs.handle,
                           hs.worktree_path, hs.last_seen_at, {proj_col}
                    FROM harness_session hs
                    {join_task}
                    WHERE hs.state = 'active'
                      AND hs.last_seen_at >= ?
                      AND {sensor_filter}
                      {open_task_clause}
                    ORDER BY hs.last_seen_at DESC, hs.rowid DESC""",
                (cutoff, *prefix_params),
            ):
                skey = str(row['session_key'] or '').strip()
                if not skey:
                    continue
                seen_session_keys.add(skey)
                last_seen = _int_default(row['last_seen_at'], now)
                if latest_seen is None or last_seen > latest_seen:
                    latest_seen = last_seen

                wt_path = str(row['worktree_path'] or '').strip()
                worktree = str(row['handle'] or '').strip()
                if not worktree and wt_path:
                    worktree = Path(wt_path).name
                if not worktree:
                    worktree = skey
                stage = normalize_stage_slug(str(row['role'] or ''))
                task_id = str(row['task_id'] or '').strip() or None
                workers.append(dict(
                    worktree=_scrub(worktree, limit=128),
                    project=_scrub(row['project'] or '', limit=64),
                    agent=_scrub(row['harness'] or '', limit=64),
                    stage=stage,
                    task_id=task_id,
                    session_key=_scrub(skey, limit=128),
                    source='hook',
                    age_text=_format_age_text(now - last_seen),
                    seen_at=last_seen,  # the page keeps a task's "last sensed" time current from this
                ))
                worker_paths.append(wt_path)

        if 'hook_delivery' in tables:
            proj_col = "coalesce(t.project, '') AS task_project, coalesce(t.state, '') AS task_state" if has_task else "'' AS task_project, '' AS task_state"
            for row in db.execute(
                f"""SELECT latest.harness, latest.raw_event, latest.canonical_event,
                           latest.task_id, latest.external_session_id,
                           latest.detail_code, latest.seen_at, {proj_col}
                    FROM (
                      SELECT harness, raw_event, canonical_event, task_id,
                             external_session_id, detail_code, seen_at,
                             row_number() OVER (
                               PARTITION BY external_session_id
                               ORDER BY seen_at DESC, rowid DESC
                             ) AS _rn
                      FROM hook_delivery
                      WHERE (canonical_event IN ('heartbeat_active', 'heartbeat_idle')
                             OR canonical_event LIKE 'owner_wait.%')
                        AND external_session_id IS NOT NULL
                        AND external_session_id != ''
                        AND seen_at >= ?
                    ) latest
                    LEFT JOIN (SELECT id, project, state FROM task) t ON t.id = latest.task_id
                    WHERE latest._rn = 1
                    ORDER BY latest.seen_at DESC""" if has_task else
                """SELECT harness, raw_event, canonical_event, task_id,
                          external_session_id, detail_code, seen_at, '' AS task_project, '' AS task_state
                   FROM (
                     SELECT harness, raw_event, canonical_event, task_id,
                            external_session_id, detail_code, seen_at,
                            row_number() OVER (
                              PARTITION BY external_session_id
                              ORDER BY seen_at DESC, rowid DESC
                            ) AS _rn
                     FROM hook_delivery
                     WHERE (canonical_event IN ('heartbeat_active', 'heartbeat_idle')
                            OR canonical_event LIKE 'owner_wait.%')
                       AND external_session_id IS NOT NULL
                       AND external_session_id != ''
                       AND seen_at >= ?
                   )
                   WHERE _rn = 1
                   ORDER BY seen_at DESC""",
                (cutoff,),
            ):
                ext_sid = str(row['external_session_id'] or '').strip()
                if not ext_sid or ext_sid in seen_session_keys:
                    continue
                # Newest row wins: a stop, or a session parked on its owner (owner_wait.*), is not a worker at work
                if row['canonical_event'] != 'heartbeat_active':
                    continue
                seen_at = _int_default(row['seen_at'], now)
                if latest_seen is None or seen_at > latest_seen:
                    latest_seen = seen_at

                detail = str(row['detail_code'] or '').strip()
                if ':' in detail:
                    d_proj, _, d_stage = detail.rpartition(':')
                else:
                    d_proj, d_stage = detail, ''
                project = (d_proj or str(row['task_project'] or '')).strip()
                stage = normalize_stage_slug(d_stage)
                worktree = str(row['raw_event'] or '').strip() or ext_sid
                task_id = None if str(row['task_state'] or '') == 'closed' else (str(row['task_id'] or '').strip() or None)
                if task_id is None and str(row['task_state'] or '') == 'closed' and stage == 'dev':
                    stage = ''
                workers.append(dict(
                    worktree=_scrub(worktree, limit=128),
                    project=_scrub(project, limit=64),
                    agent=_scrub(row['harness'] or '', limit=64),
                    stage=stage,
                    task_id=task_id,
                    session_key=_scrub(ext_sid, limit=128),
                    source='hook',
                    age_text=_format_age_text(now - seen_at),
                    seen_at=seen_at,
                ))
                worker_paths.append('')
    except sqlite3.Error:
        return workers, latest_seen, worker_paths, last_heartbeat
    finally:
        db.close()

    return workers, latest_seen, worker_paths, last_heartbeat


def read_direct_sessions(tt_db_path, now=None, ttl_sec=DIRECT_SESSION_TTL_SEC):
    """Read active direct-hook sessions from tasks.sqlite3 as standard active_workers entries."""
    workers = _read_direct_sessions_meta(tt_db_path, now=now, ttl_sec=ttl_sec)[0]
    return workers


def _norm_worker_path(raw_path):
    text = str(raw_path or '').strip()
    if not text:
        return ''
    return os.path.normpath(text)


def _worker_identity(item, raw_path=''):
    if isinstance(item, dict):
        w_wt = str(
            item.get('worktree') or item.get('worker') or item.get('name') or item.get('handle') or ''
        ).strip().lower()
        w_path = _norm_worker_path(raw_path or item.get('worktree_path'))
        if not w_wt and w_path:
            w_wt = Path(w_path).name.strip().lower()
        w_proj = str(item.get('project') or '').strip().lower()
        w_agent = str(item.get('agent') or item.get('harness') or '').strip().lower()
        return w_proj, w_wt, w_path, w_agent
    if isinstance(item, str) and item.strip():
        return '', item.strip().lower(), '', ''
    return '', '', '', ''


def _merge_direct_workers(hub_workers, direct_workers, direct_paths):
    """Merge direct hook workers into Hub summary workers without dropping unique session_key / task_id bindings.

    Preserves Hub metadata and existing worktree/path deduplication, while enriching a matching Hub dict
    entry ONLY when there is a unique same-project (never cross-project), same-worktree, compatible-agent
    (or exact worktree_path) match.
    """
    hub_meta = []
    seen_wts = set()
    seen_paths = set()
    for item in hub_workers:
        proj, wt, path, agent = _worker_identity(item)
        if wt:
            seen_wts.add(wt)
        if path:
            seen_paths.add(path)
        if isinstance(item, dict):
            hub_meta.append((item, proj, wt, path, agent))

    direct_entries = []
    direct_key_counts = {}
    for dw, d_raw_path in zip(direct_workers, direct_paths):
        d_proj, d_wt, d_path, d_agent = _worker_identity(dw, d_raw_path)
        key = (d_proj, d_wt, d_agent)
        direct_key_counts[key] = direct_key_counts.get(key, 0) + 1
        direct_entries.append((dw, d_proj, d_wt, d_path, d_agent, key))

    for dw, d_proj, d_wt, d_path, d_agent, d_key in direct_entries:
        # 1) Try unique safe enrichment against Hub dict entries (never cross-project by bare name).
        target = None
        if d_path:
            path_hits = [
                item for item, w_proj, _w_wt, w_path, w_agent in hub_meta
                if w_path == d_path
                and (not w_proj or not d_proj or w_proj == d_proj)
                and (not w_agent or not d_agent or w_agent == d_agent)
            ]
            if len(path_hits) == 1:
                target = path_hits[0]
        if target is None and d_wt and direct_key_counts.get(d_key, 0) == 1:
            wt_hits = [
                item for item, w_proj, w_wt, _w_path, w_agent in hub_meta
                if w_wt == d_wt
                and (not w_proj or not d_proj or w_proj == d_proj)
                and (not w_agent or not d_agent or w_agent == d_agent)
            ]
            if len(wt_hits) == 1:
                target = wt_hits[0]

        if target is not None:
            # Reconcile live identity and binding directly from the active direct hook entry
            # so stale Hub snapshot values (stopped session_key, closed task_id, old stage) never linger,
            # while keeping Hub metadata such as host, runner, owner_bot, and pr_num.
            if dw.get('session_key'):
                target['session_key'] = dw['session_key']
            target['task_id'] = dw.get('task_id') or ''
            target['stage'] = dw.get('stage') or ''
            if dw.get('source'):
                target['source'] = dw['source']
            if dw.get('seen_at') is not None:
                target['seen_at'] = dw['seen_at']
            continue

        # 2) Preserve existing worktree/path deduplication (including project-alias dedup).
        if (d_path and d_path in seen_paths) or (d_wt and d_wt in seen_wts):
            continue
        hub_workers.append(dw)
        if d_wt:
            seen_wts.add(d_wt)
        if d_path:
            seen_paths.add(d_path)


def _reconcile_hub_workers_with_db(hub_workers, tt_db_path, active_direct_skeys):
    """Clear closed task_id or locally stopped/expired session_key on standalone Hub workers."""
    if not hub_workers or not tt_db_path:
        return
    tids = {
        str(w.get('task_id') or '').strip()
        for w in hub_workers
        if isinstance(w, dict) and str(w.get('task_id') or '').strip()
    }
    skeys = {
        str(w.get('session_key') or '').strip()
        for w in hub_workers
        if isinstance(w, dict)
        and str(w.get('session_key') or '').strip()
        and str(w.get('session_key') or '').strip() not in active_direct_skeys
    }
    if not tids and not skeys:
        return
    try:
        db = _open_hub_ro(tt_db_path)
    except (OSError, sqlite3.Error):
        return
    if db is None:
        return
    try:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        closed_tids = set()
        if tids and 'task' in tables:
            ph = ','.join('?' * len(tids))
            closed_tids = {
                str(r[0])
                for r in db.execute(
                    f"SELECT id FROM task WHERE state = 'closed' AND id IN ({ph})",
                    tuple(tids),
                )
            }
        known_inactive_skeys = set()
        if skeys:
            ph = ','.join('?' * len(skeys))
            if 'harness_session' in tables:
                known_inactive_skeys.update(
                    str(r[0])
                    for r in db.execute(
                        f"SELECT session_key FROM harness_session WHERE session_key IN ({ph})",
                        tuple(skeys),
                    )
                )
            if 'hook_delivery' in tables:
                known_inactive_skeys.update(
                    str(r[0])
                    for r in db.execute(
                        f"SELECT DISTINCT external_session_id FROM hook_delivery WHERE external_session_id IN ({ph})",
                        tuple(skeys),
                    )
                )
    except sqlite3.Error:
        return
    finally:
        db.close()

    for w in hub_workers:
        if not isinstance(w, dict):
            continue
        tid = str(w.get('task_id') or '').strip()
        if tid and tid in closed_tids:
            w['task_id'] = ''
            if w.get('stage') == 'dev':
                w['stage'] = ''
        sk = str(w.get('session_key') or '').strip()
        if sk and sk in known_inactive_skeys:
            w.pop('session_key', None)


def _empty_dispatcher_status():
    return dict(
        active=False,
        bot_working=False,
        bot_name='',
        active_dispatch_tasks=[],
        recent_dispatches=[],
    )


def _normalize_dispatcher_status(raw):
    """Normalize persisted dispatcher_status metadata safely, scrubbing strings and dropping unknown fields."""
    if not isinstance(raw, dict):
        return _empty_dispatcher_status()
    bot_working = _bool_default(raw.get('bot_working'), False)
    bot_name = _scrub(raw.get('bot_name') or '', limit=80)

    tasks_out = []
    raw_tasks = raw.get('active_dispatch_tasks')
    if isinstance(raw_tasks, list):
        for item in raw_tasks[:20]:
            if not isinstance(item, dict):
                continue
            tid = _scrub(item.get('id') or '', limit=80)
            if not tid:
                continue
            tasks_out.append(dict(
                id=tid,
                project=_scrub(item.get('project') or '', limit=64),
                title=_scrub(item.get('title') or '', limit=120),
                state=_scrub(item.get('state') or '', limit=32),
            ))

    recent_out = []
    raw_recent = raw.get('recent_dispatches')
    if isinstance(raw_recent, list):
        for item in raw_recent[:20]:
            if not isinstance(item, dict):
                continue
            rid = _scrub(item.get('id') or '', limit=80)
            to_agent = _scrub(item.get('to_agent') or '', limit=80)
            if not rid and not to_agent:
                continue
            entry = dict(
                id=rid,
                from_agent=_scrub(item.get('from_agent') or '', limit=80),
                to_agent=to_agent,
                project=_scrub(item.get('project') or '', limit=64),
                status=_scrub(item.get('status') or '', limit=32),
                created_at=_int_default(item.get('created_at'), 0),
            )
            # Present only when the task is known (named by the sensor here, or by the mail's mailbox row in
            # `_name_dispatch_tasks`): lets the Office tell this mail from the same hand-over in the task event feed.
            task_id = _scrub(item.get('task_id') or '', limit=128)
            if task_id:
                entry['task_id'] = task_id
            recent_out.append(entry)

    active = _bool_default(raw.get('active'), False) or bot_working or bool(tasks_out)
    return dict(
        active=bool(active),
        bot_working=bool(bot_working),
        bot_name=bot_name,
        active_dispatch_tasks=tasks_out,
        recent_dispatches=recent_out,
    )


def _name_dispatch_tasks(db, dispatches):
    """Fill in `task_id` on mail signals the sensor reported without one, from the mail's own mailbox row."""
    unnamed = {d['id']: d for d in dispatches if isinstance(d, dict) and d.get('id') and not d.get('task_id')}
    if not unnamed:
        return
    try:
        marks = ','.join('?' * len(unnamed))
        found = db.execute(
            f"SELECT id, task_id FROM mailbox WHERE id IN ({marks}) AND coalesce(task_id, '') != ''",
            list(unnamed),
        ).fetchall()
    except sqlite3.Error:
        return  # a mailbox without the column: the signals stay as the sensor sent them
    for mail_id, raw_task_id in found:
        task_id = _scrub(raw_task_id, limit=128)
        if task_id and mail_id in unnamed:
            unnamed[mail_id]['task_id'] = task_id


def _attach_models(out, path, model_options):
    dispatcher = out['dispatcher_status']
    matches = {}
    for items, key in ((out['active_workers'], 'task_id'), (out['active_bots'], 'task_id'),
                       (dispatcher['active_dispatch_tasks'], 'id'), (dispatcher['recent_dispatches'], 'task_id')):
        for item in items:
            if isinstance(item, dict):
                # Do not trust adoption claims copied from old sensor telemetry.
                item.pop('effective_model_config', None)
                if isinstance(item.get(key), str) and item[key]:
                    matches.setdefault(item[key], []).append(item)
    if not matches:
        return
    try:
        with contextlib.closing(dbconn.reader(path)) as db:
            db.row_factory = sqlite3.Row
            db.execute('BEGIN')
            snapshot = model_dispatch.ModelSnapshot(db, **(model_options or {}))
            for tid, effective in snapshot.summaries(db, list(matches)).items():
                for item in matches[tid]:
                    item['effective_model_config'] = effective
    except sqlite3.Error:
        # The optional ledger can be absent or busy during a heartbeat read.
        return


def read_hub_sense(hub_path=None, now=None, tt_db_path=None, *, model_options=None):
    """Read real-time sensing state, mailbox pending count, and active decisions read-only."""
    from . import pipelines as pipelines_module

    now = int(time.time()) if now is None else int(now)
    path = hub_db_path(hub_path)
    dispatcher_name, dispatcher_label = pipelines_module.resolve_dispatcher_identity()
    out = dict(
        ok=True,
        last_sense_at=None,
        sensor_age_s=None,
        stale_sensor=True,
        active_workers_count=0,
        active_workers=[],
        active_bots_count=0,
        active_bots=[],
        stalled_count=0,
        starved_count=0,
        mail_pending_count=0,
        mem_count=0,
        mac_mini_online=False,
        mac_mini_reported=False,
        dispatcher_status=_empty_dispatcher_status(),
        dispatcher_name=dispatcher_name,
        dispatcher_label=dispatcher_label,
    )
    db = None
    try:
        db = _open_hub_ro(path)
    except (OSError, sqlite3.Error):
        db = None
    if db is not None:
        try:
            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
            if 'sense_state' in tables:
                kv = {}
                max_upd = None
                for row in db.execute('SELECT key, value, updated_at FROM sense_state'):
                    kv[row['key']] = row['value']
                    upd = _int_or_none(row['updated_at'])
                    if upd is not None and (max_upd is None or upd > max_upd):
                        max_upd = upd
                summary = {}
                if 'summary_json' in kv and kv['summary_json']:
                    try:
                        parsed_sum = json.loads(kv['summary_json'])
                        if isinstance(parsed_sum, dict):
                            summary = parsed_sum
                    except ValueError:
                        summary = {}

                last_run = _int_or_none(kv.get('last_run_at'))
                if last_run is None:
                    last_run = _int_or_none(summary.get('last_run_at'))
                if last_run is None and kv:
                    last_run = max_upd
                if last_run is not None:
                    age = max(0, int(now - last_run))
                    out['last_sense_at'] = last_run
                    out['sensor_age_s'] = age
                    out['stale_sensor'] = age > STALE_SENSOR_SEC

                workers = []
                if 'active_workers_json' in kv and kv['active_workers_json']:
                    try:
                        parsed = json.loads(kv['active_workers_json'])
                        if isinstance(parsed, list):
                            workers = parsed
                    except ValueError:
                        workers = []
                elif isinstance(summary.get('active_workers'), list):
                    workers = summary['active_workers']
                normalized_workers = []
                for item in workers:
                    if isinstance(item, dict):
                        w = dict(item)
                        w.pop('last_asked', None)
                        w.pop('terminal_id', None)
                        if 'stage' in w:
                            w['stage'] = normalize_stage_slug(str(w.get('stage') or ''))
                        if 'worktree' in w and w['worktree'] is not None:
                            w['worktree'] = _scrub(w['worktree'], limit=128)
                        for meta_key in ('runner', 'host', 'role', 'label'):
                            if meta_key in w and w[meta_key] is not None:
                                w[meta_key] = _scrub(w[meta_key], limit=64)
                        normalized_workers.append(w)
                    else:
                        normalized_workers.append(item)
                out['active_workers'] = normalized_workers
                out['active_workers_count'] = len(normalized_workers)

                bots = None
                if 'active_bots_json' in kv and kv['active_bots_json']:
                    try:
                        parsed_bots = json.loads(kv['active_bots_json'])
                        if isinstance(parsed_bots, list):
                            bots = parsed_bots
                    except ValueError:
                        bots = None
                if bots is None and isinstance(summary.get('active_bots'), list):
                    bots = summary['active_bots']
                normalized_bots = []
                for item in (bots or []):
                    if isinstance(item, dict):
                        b_name = _scrub(
                            item.get('name') or item.get('bot') or item.get('bot_name')
                            or item.get('worktree') or item.get('id') or '',
                            limit=80,
                        )
                        if not b_name:
                            continue
                        bot_out = {
                            'name': b_name,
                            'project': _scrub(item.get('project') or '', limit=64),
                            'agent': _scrub(item.get('agent') or item.get('harness') or item.get('runner') or '', limit=64),
                            'role': _scrub(item.get('role') or '', limit=64),
                            'age_text': _scrub(item.get('age_text') or item.get('age') or '', limit=40),
                        }
                        b_stage = normalize_stage_slug(str(item.get('stage') or ''))
                        if b_stage:
                            bot_out['stage'] = b_stage
                        b_label = _scrub(item.get('label') or '', limit=64)
                        if b_label:
                            bot_out['label'] = b_label
                        normalized_bots.append(bot_out)
                    elif isinstance(item, str):
                        b_name = _scrub(item, limit=80)
                        if b_name:
                            normalized_bots.append(dict(
                                name=b_name,
                                project='',
                                agent='',
                                role='',
                                age_text='',
                            ))
                out['active_bots'] = normalized_bots
                out['active_bots_count'] = len(normalized_bots)

                out['stalled_count'] = _int_default(
                    kv.get('stalled_count', summary.get('stalled_count')), 0
                )
                out['starved_count'] = _int_default(
                    kv.get('starved_count', summary.get('starved_count')), 0
                )
                remote_online_val = kv.get(
                    'mac_mini_online',
                    kv.get('remote_hub_online', summary.get('mac_mini_online', summary.get('remote_hub_online'))),
                )
                out['mac_mini_online'] = _bool_default(remote_online_val, False)
                # False above is also what a sensor that never looks at the remote host yields; this tells them apart
                out['mac_mini_reported'] = remote_online_val is not None

                raw_dispatcher = None
                if 'dispatcher_status_json' in kv and kv['dispatcher_status_json']:
                    try:
                        parsed_disp = json.loads(kv['dispatcher_status_json'])
                        if isinstance(parsed_disp, dict):
                            raw_dispatcher = parsed_disp
                    except ValueError:
                        raw_dispatcher = None
                if raw_dispatcher is None and isinstance(summary.get('dispatcher_status'), dict):
                    raw_dispatcher = summary['dispatcher_status']
                out['dispatcher_status'] = _normalize_dispatcher_status(raw_dispatcher)

            if 'mailbox' in tables:
                row = db.execute("SELECT count(*) FROM mailbox WHERE status='pending'").fetchone()
                out['mail_pending_count'] = int(row[0]) if row else 0
                _name_dispatch_tasks(db, out['dispatcher_status'].get('recent_dispatches') or [])

            if 'decisions' in tables:
                row = db.execute("SELECT count(*) FROM decisions WHERE status='active'").fetchone()
                out['mem_count'] = int(row[0]) if row else 0
        except sqlite3.Error:
            pass
        finally:
            db.close()

    if tt_db_path:
        direct_workers, direct_latest, direct_paths, last_heartbeat = _read_direct_sessions_meta(tt_db_path, now=now)
        # When the agents themselves were last heard from: a worker still in the list, a hook heartbeat past the
        # list window, or a stop. Reporting it keeps a hook install whose agents all stopped on "went quiet"
        # instead of sliding back to "never sensed", where the page follows the ledger and animates every
        # running task.
        heartbeat_at = max((t for t in (direct_latest, last_heartbeat) if t is not None), default=None)
        heartbeat_fresh = heartbeat_at is not None and now - heartbeat_at <= STALE_SENSOR_SEC
        # A fresh heartbeat makes the snapshot fresh below. If the sensor's own reading is stale, what it wrote
        # must not ride along as fresh: drop its workers, bots, dispatcher status and remote-host flag here,
        # before the agents' own entries are merged in (a reporting agent in a worktree the stopped sensor also
        # listed then gets its own entry instead of being deduplicated against the dead one).
        if heartbeat_fresh and out['last_sense_at'] is not None and out['stale_sensor']:
            out['active_workers'] = []
            out['active_workers_count'] = 0
            out['active_bots'] = []
            out['active_bots_count'] = 0
            out['dispatcher_status'] = _empty_dispatcher_status()
            out['mac_mini_online'] = False
            out['mac_mini_reported'] = False
        if direct_workers:
            _merge_direct_workers(out['active_workers'], direct_workers, direct_paths)
            out['active_workers_count'] = len(out['active_workers'])
        active_direct_skeys = {
            str(w.get('session_key') or '').strip()
            for w in direct_workers
            if isinstance(w, dict) and str(w.get('session_key') or '').strip()
        }
        _reconcile_hub_workers_with_db(out['active_workers'], tt_db_path, active_direct_skeys)
        if heartbeat_at is not None and (out['last_sense_at'] is None or heartbeat_at > out['last_sense_at']):
            age = max(0, int(now - heartbeat_at))
            out['last_sense_at'] = heartbeat_at
            out['sensor_age_s'] = age
            out['stale_sensor'] = age > STALE_SENSOR_SEC

        _attach_models(out, tt_db_path, model_options)
    return out


def hub_stat_sig(hub_path=None):
    """Cheap stat signature for cw_factory.sqlite3 + its WAL file (None if absent)."""
    path = hub_db_path(hub_path)
    try:
        st = path.stat()
    except OSError:
        return None
    wal = Path(str(path) + '-wal')
    try:
        wst = wal.stat()
        return (st.st_mtime_ns, st.st_size, wst.st_mtime_ns, wst.st_size)
    except OSError:
        return (st.st_mtime_ns, st.st_size, 0, 0)


def hub_content_rev(hub_path=None):
    """Read-only compact content revision for cw_factory.sqlite3 ('' when absent)."""
    path = hub_db_path(hub_path)
    try:
        db = _open_hub_ro(path)
    except (OSError, sqlite3.Error):
        return ''
    if db is None:
        return ''
    try:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        parts = []
        if 'sense_state' in tables:
            r = db.execute('SELECT count(*), coalesce(max(updated_at),0), coalesce(sum(length(coalesce(value,""))),0) FROM sense_state').fetchone()
            parts.append(f'ss:{r[0]}:{r[1]}:{r[2]}')
        if 'mailbox' in tables:
            r = db.execute("SELECT count(*), coalesce(sum(status='pending'),0), coalesce(max(created_at),0) FROM mailbox").fetchone()
            parts.append(f'mb:{r[0]}:{r[1]}:{r[2]}')
        if 'decisions' in tables:
            r = db.execute("SELECT count(*), coalesce(sum(status='active'),0), coalesce(max(updated_at),0) FROM decisions").fetchone()
            parts.append(f'dc:{r[0]}:{r[1]}:{r[2]}')
        return ','.join(parts)
    except sqlite3.Error:
        return ''
    finally:
        db.close()


_REPO_TT_BIN = Path(__file__).resolve().parents[3] / 'bin' / 'tt'
_REPO_TT_SUBCOMMANDS = frozenset({'tt', 'tt-sense'})


def _is_executable_file(path):
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


def _repo_tt_fallback(name):
    """Return the checkout's own ``bin/tt`` for repo-bundled ``tt`` / ``tt-*`` commands."""
    if name in _REPO_TT_SUBCOMMANDS and _is_executable_file(_REPO_TT_BIN):
        return _REPO_TT_BIN
    return None


def resolve_binary(env_var, name):
    """Resolve helper binary via env var -> PATH -> ~/.orca/shared-hooks -> ~/.local/bin -> repo bin/tt."""
    env_val = (os.environ.get(env_var) or '').strip()
    if env_val:
        cand = Path(env_val).expanduser()
        return cand if _is_executable_file(cand) else None
    candidates = []
    which_val = shutil.which(name)
    if which_val:
        candidates.append(Path(which_val))
    home = Path.home()
    candidates.append(home / '.orca' / 'shared-hooks' / name)
    candidates.append(home / '.local' / 'bin' / name)
    for cand in candidates:
        if _is_executable_file(cand):
            return cand
    return _repo_tt_fallback(name)


def _parse_json_output(stdout):
    text = (stdout or '').strip()
    if not text:
        return {}
    try:
        return json.loads(text)
    except ValueError:
        for line in reversed(text.splitlines()):
            line = line.strip()
            if line.startswith('{') or line.startswith('['):
                try:
                    return json.loads(line)
                except ValueError:
                    continue
    return None


def run_sense(db_path, hub_path=None, timeout=SUBPROCESS_TIMEOUT, *, model_options=None):
    """Run tt-sense synchronously with shell=False and return (http_status, payload)."""
    sense_bin = resolve_binary('TT_SENSE_BIN', 'tt-sense')
    if sense_bin is None:
        return 503, dict(ok=False, code='sense_unavailable', message='找不到即時感測程式 tt-sense')
    resolved_hub = hub_db_path(hub_path)
    is_repo_tt = False
    if sense_bin.name == 'tt':
        try:
            is_repo_tt = sense_bin == _REPO_TT_BIN or sense_bin.resolve() == _REPO_TT_BIN.resolve()
        except OSError:
            is_repo_tt = sense_bin == _REPO_TT_BIN
    argv = [sys.executable, str(sense_bin), 'sense'] if is_repo_tt else [str(sense_bin)]
    argv.extend([
        '--db', str(db_path),
        '--hub-db', str(resolved_hub),
        '--no-nudge',
        '--json',
    ])
    env = dict(os.environ)
    if model_options:
        if model_options.get('config_dir'):
            env['TT_CONFIG_DIR'] = str(model_options['config_dir'])
        if model_options.get('pipelines_path'):
            env['TT_PIPELINES_PATH'] = str(model_options['pipelines_path'])
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, shell=False, timeout=timeout, env=env, check=False)
    except subprocess.TimeoutExpired:
        return 503, dict(ok=False, code='sense_timeout', message='即時感測逾時，請稍後再試')
    except OSError as exc:
        detail = _scrub(str(exc), limit=200)
        return 503, dict(ok=False, code='sense_failed', message='無法啟動即時感測程式', detail=detail)

    if proc.returncode != 0:
        err_text = _scrub((proc.stderr or proc.stdout or '').strip(), limit=240)
        return 503, dict(
            ok=False,
            code='sense_failed',
            message='即時感測執行失敗',
            detail=err_text or f'exit={proc.returncode}',
        )

    raw = _parse_json_output(proc.stdout)
    if raw is None:
        return 503, dict(ok=False, code='sense_invalid_output', message='即時感測回傳格式錯誤')
    fresh = read_hub_sense(resolved_hub, tt_db_path=db_path, model_options=model_options)
    return 200, dict(ok=True, sense=fresh, raw=raw)


def _record_nudge_event(db_path, task_id, target_bot, event_key, now):
    from . import store
    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            cur = db.execute('UPDATE task SET ui_rev = ui_rev + 1 WHERE id = ?', (task_id,))
            if cur.rowcount != 1:
                db.rollback()
                raise store.Error(404, 'missing', '找不到任務')
            db.execute(
                """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                   VALUES ('ui', ?, ?, NULL, 'nudge', ?, ?, ?)""",
                (event_key, task_id, now, now, f'催辦 → {target_bot}'),
            )
            db.commit()
            return
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store.Error(503, 'busy', '資料庫忙碌，請重試')


def nudge_task(db_path, task_id, data=None, hub_path=None, timeout=SUBPROCESS_TIMEOUT, *, model_options=None):
    """Validate task, send owner-bot wake mail via cw-mail, log nudge event and bump ui_rev."""
    from . import store
    data = data if isinstance(data, dict) else {}
    note = data.get('note', '')
    if note is not None:
        store.require(isinstance(note, str) and len(note) <= 500, 400, 'invalid', '備註格式錯誤')
        note = note.strip()
    now = int(time.time())
    with contextlib.closing(store.connection(db_path, True)) as db:
        db.execute('BEGIN')
        row = db.execute(
            'SELECT id, project, title, state, paused, runner, term, last_at, next_action, handoff_ref, ui_rev '
            'FROM task WHERE id = ?',
            (task_id,),
        ).fetchone()
        store.require(row is not None, 404, 'missing', '找不到任務')
        store.require(row['state'] != 'closed', 409, 'task_closed', '已結案任務不需催辦')
        sctx = preload_sense_context(db, key=task_id)
        enriched = enrich_task(
            row, now,
            dep_unmet=sctx['dep_unmet'].get(task_id, ()),
            session=sctx['sessions'].get(task_id),
            db=db,
        )

    cfg = _load_factory_config()
    target_bot = owner_bot_for(row['project'], cfg=cfg)
    try:
        target_bot = _validate_ui_mail_recipient(target_bot, cfg=cfg)
    except ValueError as exc:
        return 422, {
            'ok': False,
            'code': 'invalid_recipient',
            'message': '專案收件機器人未設定或格式無效，請先於 factory.toml 設定有效的 owner_bot',
            'detail': str(exc),
            'target_bot': str(target_bot or ''),
        }

    mail_bin = resolve_binary('CW_MAIL_BIN', 'cw-mail')
    if mail_bin is None:
        return 503, dict(ok=False, code='mail_unavailable', message='找不到催辦派信程式 cw-mail')

    reason_code = enriched['stall_reason']
    reason_zh = STALL_REASON_ZH.get(reason_code, '')
    subject = f"[tt 催辦] {task_id} ({row['project']}): {row['title'][:60]}"
    body_lines = [
        f"任務：{task_id}（{row['project']}）— {row['title']}",
        f"狀態：{row['state']}｜即時感知：{enriched['live_state']}｜已靜置：{enriched['idle_mins']} 分鐘",
    ]
    if reason_zh:
        body_lines.append(f"卡住原因：{reason_zh}（{reason_code}）")
    if enriched['pr_ci'] in ('fail', 'conflict'):
        body_lines.append(f"PR CI：{enriched['pr_ci']}")
    if row['next_action']:
        body_lines.append(f"下一步：{row['next_action']}")
    if note:
        body_lines.append(f"人工備註：{note}")
    resolved = model_dispatch.resolve_task_effective_model(db_path, task_id, **(model_options or {}))
    body = model_dispatch.inject_model_context_into_body('\n'.join(body_lines), resolved)

    project = str(row['project'] or '').strip().lower()
    argv = [
        str(mail_bin), 'send',
        '--from', 'ui:tt',
        '--to', target_bot,
        '--task-id', task_id,
        '--subject', subject,
        '--body', body,
    ]
    if project:
        argv.extend(['--scope', f'project:{project}'])
    argv.extend(['--wake', '--json'])
    env = dict(os.environ)
    if hub_path is not None:
        env['CW_HUB_DB'] = str(hub_db_path(hub_path))

    try:
        proc = subprocess.run(argv, capture_output=True, text=True, shell=False, timeout=timeout, env=env)
    except subprocess.TimeoutExpired:
        return 503, dict(ok=False, code='mail_timeout', message='催辦派信逾時，請稍後再試')
    except OSError as exc:
        detail = _scrub(str(exc), limit=200)
        return 503, dict(ok=False, code='mail_failed', message='無法啟動催辦派信程式', detail=detail)

    if proc.returncode != 0:
        err_text = _scrub((proc.stderr or proc.stdout or '').strip(), limit=240)
        return 503, dict(
            ok=False,
            code='mail_failed',
            message='催辦派信失敗',
            detail=err_text or f'exit={proc.returncode}',
        )

    mail_parsed = _parse_json_output(proc.stdout)
    if mail_parsed is None:
        mail_parsed = dict(raw=_scrub((proc.stdout or '').strip(), limit=240))

    event_key = f'nudge:{uuid.uuid4()}'
    _record_nudge_event(db_path, task_id, target_bot, event_key, int(time.time()))
    return 200, dict(ok=True, task_id=task_id, target_bot=target_bot, mail=mail_parsed)


def _validate_common_studio_task_fields(data, allowed_keys, store):
    store.require(isinstance(data, dict), 400, 'invalid', '請求格式錯誤')
    store.require(set(data) <= allowed_keys, 400, 'invalid', '包含不支援的欄位')

    req_id = data.get('request_id')
    try:
        store.require(isinstance(req_id, str) and str(uuid.UUID(req_id)) == req_id, 400, 'invalid', '請求識別碼格式錯誤')
    except ValueError:
        raise store.Error(400, 'invalid', '請求識別碼格式錯誤')

    project = data.get('project')
    store.require(
        isinstance(project, str) and bool(_PROJECT_RE.fullmatch(project)),
        422, 'invalid_project', '專案代號須為 1–64 字英數字、底線或連字號',
    )
    store.require(not store.scan(project), 422, 'sensitive', '專案代號含敏感資料')

    title = data.get('title')
    store.require(isinstance(title, str), 422, 'invalid_title', '任務標題格式錯誤')
    title = title.strip()
    store.require(
        1 <= len(title) <= 120 and not any(unicodedata.category(c) == 'Cc' for c in title),
        422, 'invalid_title', '任務標題須為 1–120 字且不含控制字元',
    )
    store.require(not store.scan(title), 422, 'sensitive', '任務標題含敏感資料')

    priority = data.get('priority', 2)
    store.require(type(priority) is int and 0 <= priority <= 3, 422, 'invalid_priority', '優先度須為 P0–P3')

    return req_id, project, title, priority


def _validate_dispatch_payload(data):
    from . import store
    req_id, project, title, priority = _validate_common_studio_task_fields(data, _STUDIO_DISPATCH_KEYS, store)

    raw_stage = data.get('stage', 'dev')
    stage = normalize_stage_slug(raw_stage) if isinstance(raw_stage, str) else ''
    store.require(stage in _STUDIO_STAGES, 422, 'invalid_stage', '起始階段須為 dispatch、spec 或 dev')

    raw_next = data.get('next_action')
    if raw_next is None:
        next_action = ''
    else:
        store.require(isinstance(raw_next, str), 422, 'invalid_next_action', '下一步說明格式錯誤')
        next_action = raw_next.strip()
        store.require(
            len(next_action) <= 240 and not any(unicodedata.category(c) == 'Cc' for c in next_action),
            422, 'invalid_next_action', '下一步說明過長或含控制字元',
        )
        store.require(not store.scan(next_action), 422, 'sensitive', '下一步說明含敏感資料')
    if not next_action:
        if stage == 'dispatch':
            next_action = '待總指揮受理分派'
        elif stage == 'spec':
            next_action = '待指揮官拆解規劃'
        else:
            next_action = '待專案機器人接手開發'

    wake = data.get('wake', True)
    store.require(type(wake) is bool, 400, 'invalid', 'wake 參數須為布林值')

    return dict(
        request_id=req_id,
        project=project,
        title=title,
        priority=priority,
        stage=stage,
        next_action=next_action,
        wake=wake,
    )


def dispatch_studio_task(db_path, data, source='ui', now=None):
    """Atomically insert a ready task from Studio Quick Dispatch, idempotent on request_id."""
    from .. import metrics, paths
    from . import store

    fields = _validate_dispatch_payload(data)
    fingerprint = {k: fields[k] for k in ('project', 'title', 'priority', 'stage', 'next_action')}
    signature = store.digest(json.dumps(['studio/dispatch', fingerprint], sort_keys=True, ensure_ascii=False))
    req_id = fields['request_id']
    project = fields['project']
    title = fields['title']
    priority = fields['priority']
    stage = fields['stage']
    next_action = fields['next_action']

    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            try:
                ts = int(time.time()) if now is None else int(now)
                previous = db.execute(
                    'SELECT task_id, run_id FROM event WHERE source=? AND event_key=?',
                    (source, req_id),
                ).fetchone()
                if previous:
                    store.require(previous['run_id'] == signature, 409, 'request_reused', '操作識別碼已使用')
                    row = db.execute(
                        'SELECT id, project, title, state, priority, segment, handoff_ref, next_action FROM task WHERE id=?',
                        (previous['task_id'],),
                    ).fetchone()
                    store.require(row is not None, 409, 'request_reused', '操作識別碼已使用')
                    db.rollback()
                    replayed_stage = normalize_stage_slug(parse_handoff_ref(row['handoff_ref']).get('stage') or '') or row['segment'] or stage
                    return 200, dict(
                        ok=True,
                        id=row['id'],
                        project=row['project'],
                        title=row['title'],
                        priority=row['priority'],
                        state=row['state'],
                        stage=replayed_stage,
                        next_action=row['next_action'],
                        replayed=True,
                        relay=dict(relay_status='skipped', reason='replayed'),
                    )

                suffix = req_id.replace('-', '')
                task_id = f'{project}-{suffix[:8]}'
                if db.execute('SELECT 1 FROM task WHERE id=?', (task_id,)).fetchone():
                    task_id = f'{project}-{suffix[:12]}'
                if db.execute('SELECT 1 FROM task WHERE id=?', (task_id,)).fetchone():
                    task_id = f'{project}-{suffix}'

                max_row = db.execute('SELECT max(sort_key) FROM task WHERE priority=?', (priority,)).fetchone()
                sort_key = 0.0 if (max_row is None or max_row[0] is None) else float(max_row[0]) + 1024.0

                segment = stage_to_segment(stage, 'ready')
                base_handoff = 'complexity=C1|harness=orca'
                handoff_ref = _upsert_handoff_key(base_handoff, 'stage', 'dispatch') if stage == 'dispatch' else base_handoff
                db.execute(
                    """INSERT INTO task(
                         id, project, title, state, priority, sort_key, driver,
                         next_action, last_action, last_at, check_at, handoff_ref, segment, ui_rev
                       ) VALUES (?, ?, ?, 'ready', ?, ?, ?, ?, '工坊快速派單', ?, ?, ?, ?, 1)""",
                    (task_id, project, title, priority, sort_key, paths.driver, next_action, ts, ts, handoff_ref, segment),
                )
                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES (?, ?, ?, ?, 'task_add', ?, ?, ?)""",
                    (source, req_id, task_id, signature, ts, ts, f'P{priority} {stage} 工坊快速派單'),
                )
                office_ref = _format_office_handoff_ref(
                    from_stage='boss',
                    to_stage=stage,
                    from_state='',
                    to_state='ready',
                    direction='dispatch',
                )
                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES (?, ?, ?, ?, 'office_handoff', ?, ?, ?)""",
                    (source, f'{req_id}:office-handoff', task_id, signature, ts, ts, office_ref),
                )
                metrics.on_transition(
                    db, task_id,
                    event_kind='add', prev_state=None, new_state='ready',
                    prev_paused=0, new_paused=0, now=ts,
                )
                db.commit()
                return 201, dict(
                    ok=True,
                    id=task_id,
                    project=project,
                    title=title,
                    priority=priority,
                    state='ready',
                    stage=stage,
                    next_action=next_action,
                    _wake=fields['wake'],
                )
            except BaseException:
                if db.in_transaction:
                    db.rollback()
                raise
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store.Error(503, 'busy', '資料庫忙碌，請重試')


def _validate_register_track_payload(data):
    from . import store
    req_id, project, title, priority = _validate_common_studio_task_fields(data, _STUDIO_REGISTER_TRACK_KEYS, store)

    raw_stage = data.get('stage', '')
    if raw_stage is None:
        stage = ''
    else:
        store.require(isinstance(raw_stage, str), 422, 'invalid_stage', '階段代號格式錯誤')
        norm_raw = raw_stage.strip().lower()
        if norm_raw == '':
            stage = ''
        else:
            store.require(
                is_valid_stage_slug(norm_raw),
                422, 'invalid_stage', '階段代號須以小寫英數字開頭，僅限小寫英文、數字、底線與連字號（最多 25 字）',
            )
            store.require(not store.scan(norm_raw), 422, 'sensitive', '階段代號含敏感資料')
            stage = normalize_stage_slug(norm_raw)

    if 'session_key' not in data:
        session_key = ''
    else:
        raw_session_key = data['session_key']
        store.require(isinstance(raw_session_key, str), 400, 'invalid_session_key', '工作階段識別碼格式錯誤')
        session_key = raw_session_key.strip()
        store.require(
            1 <= len(session_key) <= 128 and not any(unicodedata.category(c) == 'Cc' for c in session_key),
            400, 'invalid_session_key', '工作階段識別碼不可為空白，且須為 1–128 字不含控制字元',
        )
        store.require(not store.scan(session_key), 422, 'sensitive', '工作階段識別碼含敏感資料')

    raw_worktree = data.get('worktree')
    if raw_worktree is None:
        worktree = ''
    else:
        store.require(isinstance(raw_worktree, str), 422, 'invalid_worktree', '執行器名稱格式錯誤')
        worktree = raw_worktree.strip()
        store.require(
            len(worktree) <= 128 and not any(unicodedata.category(c) == 'Cc' for c in worktree),
            422, 'invalid_worktree', '執行器名稱過長或含控制字元',
        )
        store.require(not store.scan(worktree), 422, 'sensitive', '執行器名稱含敏感資料')

    raw_agent = data.get('agent')
    if raw_agent is None:
        agent = ''
    else:
        store.require(isinstance(raw_agent, str), 422, 'invalid_agent', '執行環境名稱格式錯誤')
        agent = raw_agent.strip()
        store.require(
            len(agent) <= 64 and not any(unicodedata.category(c) == 'Cc' for c in agent),
            422, 'invalid_agent', '執行環境名稱過長或含控制字元',
        )
        store.require(not store.scan(agent), 422, 'sensitive', '執行環境名稱含敏感資料')

    return {
        'request_id': req_id,
        'project': project,
        'title': title,
        'priority': priority,
        'stage': stage,
        'session_key': session_key,
        'worktree': worktree,
        'agent': agent,
    }


def register_studio_track(db_path, data, source='ui', now=None):
    """Atomically register an in-progress tracking task without waking/dispatching any worker.

    When ``session_key`` is supplied, validates that the session is currently active, unlinked,
    and matches ``project``, then binds it in ``harness_session`` inside the same transaction
    (zero schema migration). Never wakes bots or queues a ``ready`` dispatch.
    """
    from .. import metrics, paths
    from . import store

    fields = _validate_register_track_payload(data)
    fingerprint = {
        k: fields[k]
        for k in ('project', 'title', 'priority', 'stage', 'session_key', 'worktree', 'agent')
    }
    signature = store.digest(json.dumps(['studio/register-track', fingerprint], sort_keys=True, ensure_ascii=False))
    req_id = fields['request_id']
    project = fields['project']
    title = fields['title']
    priority = fields['priority']
    req_stage = fields['stage']
    session_key = fields['session_key']
    worktree = fields['worktree']
    agent = fields['agent']

    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            try:
                ts = int(time.time()) if now is None else int(now)
                previous = db.execute(
                    'SELECT task_id, run_id FROM event WHERE source=? AND event_key=?',
                    (source, req_id),
                ).fetchone()
                if previous:
                    store.require(previous['run_id'] == signature, 409, 'request_reused', '操作識別碼已使用')
                    row = db.execute(
                        'SELECT id, project, title, state, priority, segment, handoff_ref, next_action FROM task WHERE id=?',
                        (previous['task_id'],),
                    ).fetchone()
                    store.require(row is not None, 409, 'request_reused', '操作識別碼已使用')
                    bound = False
                    if session_key:
                        has_hs = db.execute(
                            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='harness_session'"
                        ).fetchone() is not None
                        if has_hs:
                            hs_row = db.execute(
                                'SELECT task_id FROM harness_session WHERE session_key=?',
                                (session_key,),
                            ).fetchone()
                            bound = hs_row is not None and hs_row['task_id'] == row['id']
                    db.rollback()
                    replayed_stage = normalize_stage_slug(parse_handoff_ref(row['handoff_ref']).get('stage') or '')
                    return 200, {
                        'ok': True,
                        'id': row['id'],
                        'project': row['project'],
                        'title': row['title'],
                        'priority': row['priority'],
                        'state': row['state'],
                        'stage': replayed_stage,
                        'next_action': row['next_action'],
                        'bound': bound,
                        'session_key': session_key or None,
                        'replayed': True,
                        'relay': {'relay_status': 'skipped', 'reason': 'register_only'},
                    }

                hd_stage = ''
                bound_harness = ''
                bound_handle = ''
                bound_started_at = ts
                bound_seen_at = ts

                if session_key:
                    tables = {
                        r[0] for r in db.execute(
                            "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('harness_session', 'hook_delivery')"
                        )
                    }
                    store.require('harness_session' in tables, 409, 'needs_migration', '資料庫尚未升級至工作階段綁定格式')
                    existing_hs = db.execute(
                        """SELECT hs.task_id, hs.state, t.state AS task_state
                           FROM harness_session hs
                           LEFT JOIN task t ON t.id = hs.task_id
                           WHERE hs.session_key = ?""",
                        (session_key,),
                    ).fetchone()
                    if existing_hs is not None and existing_hs['task_state'] != 'closed':
                        if existing_hs['state'] == 'active':
                            raise store.Error(
                                409, 'session_already_linked',
                                f"此工作階段已綁定至追蹤單 {existing_hs['task_id']}，不覆蓋既有綁定",
                            )
                        raise store.Error(409, 'session_not_active', '此工作階段已結束，無法綁定')

                    store.require('hook_delivery' in tables, 404, 'session_not_found', '找不到對應的活躍工作階段，可能已過期或不存在')
                    hd = db.execute(
                        """SELECT hd.harness, hd.raw_event, hd.canonical_event, hd.task_id,
                                  hd.detail_code, hd.seen_at, coalesce(t.state, '') AS task_state
                           FROM hook_delivery hd
                           LEFT JOIN task t ON t.id = hd.task_id
                           WHERE hd.external_session_id = ?
                             AND (hd.canonical_event IN ('heartbeat_active', 'heartbeat_idle')
                                  OR hd.canonical_event LIKE 'owner_wait.%')
                           ORDER BY hd.seen_at DESC, hd.rowid DESC
                           LIMIT 1""",
                        (session_key,),
                    ).fetchone()
                    store.require(hd is not None, 404, 'session_not_found', '找不到對應的活躍工作階段，可能已過期或不存在')
                    if hd['task_id'] is not None and str(hd['task_id']).strip() and hd['task_state'] != 'closed':
                        raise store.Error(
                            409, 'session_already_linked',
                            f"此工作階段已綁定至追蹤單 {hd['task_id']}，不覆蓋既有綁定",
                        )
                    if hd['canonical_event'] != 'heartbeat_active':
                        raise store.Error(409, 'session_not_active', '此工作階段已結束或暫停，無法綁定')
                    hd_seen_at = _int_default(hd['seen_at'], 0)
                    if ts - hd_seen_at > DIRECT_SESSION_TTL_SEC:
                        raise store.Error(409, 'session_not_active', '此工作階段已逾時離線，無法綁定')

                    detail = str(hd['detail_code'] or '').strip()
                    if ':' in detail:
                        d_proj, _, d_stage = detail.rpartition(':')
                    else:
                        d_proj, d_stage = detail, ''
                    d_proj = d_proj.strip()
                    if d_proj and d_proj.lower() != project.lower():
                        raise store.Error(
                            422, 'session_project_mismatch',
                            f'工作階段所屬專案（{d_proj}）與補建追蹤單專案（{project}）不符',
                        )
                    hd_stage = normalize_stage_slug(d_stage)
                    bound_harness = _scrub(hd['harness'] or agent or 'custom', limit=64) or 'custom'
                    bound_handle = _scrub(hd['raw_event'] or worktree or session_key, limit=128)
                    bound_seen_at = hd_seen_at if hd_seen_at > 0 else ts
                    bound_started_at = min(ts, bound_seen_at)

                eff_stage = req_stage or hd_stage
                target_state = 'review' if eff_stage == 'review' else 'running'
                segment = stage_to_segment(eff_stage or 'dev', target_state)

                suffix = req_id.replace('-', '')
                task_id = f'{project}-{suffix[:8]}'
                if db.execute('SELECT 1 FROM task WHERE id=?', (task_id,)).fetchone():
                    task_id = f'{project}-{suffix[:12]}'
                if db.execute('SELECT 1 FROM task WHERE id=?', (task_id,)).fetchone():
                    task_id = f'{project}-{suffix}'

                max_row = db.execute('SELECT max(sort_key) FROM task WHERE priority=?', (priority,)).fetchone()
                sort_key = 0.0 if (max_row is None or max_row[0] is None) else float(max_row[0]) + 1024.0

                eff_worker = bound_handle if session_key else _scrub(worktree, limit=128)
                safe_live_worker = eff_worker.replace('|', '-').replace('=', '-').strip() if eff_worker else ''
                runner = 'active' if (session_key or eff_worker) else 'unknown'
                term = eff_worker or None
                handoff_ref = 'complexity=C1'
                if eff_stage:
                    handoff_ref = _upsert_handoff_key(handoff_ref, 'stage', eff_stage)
                if safe_live_worker:
                    handoff_ref = _upsert_handoff_key(handoff_ref, 'live_state', 'live')
                    handoff_ref = _upsert_handoff_key(handoff_ref, 'live_worker', safe_live_worker)
                    handoff_ref = _upsert_handoff_key(handoff_ref, 'live_seen', str(bound_seen_at if session_key else ts))
                    if eff_stage:
                        handoff_ref = _upsert_handoff_key(handoff_ref, 'live_stage', eff_stage)

                next_action = '已登記並綁定執行中工作階段' if session_key else '已登記追蹤（純補建，未派工）'
                db.execute(
                    """INSERT INTO task(
                         id, project, title, state, priority, sort_key, driver,
                         runner, term, next_action, last_action, last_at, check_at,
                         handoff_ref, segment, ui_rev
                       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '補建追蹤單（純登記）', ?, ?, ?, ?, 1)""",
                    (
                        task_id, project, title, target_state, priority, sort_key, paths.driver,
                        runner, term, next_action, ts, ts, handoff_ref, segment,
                    ),
                )

                if session_key:
                    db.execute(
                        """INSERT INTO harness_session (
                             session_key, task_id, harness, role, substrate,
                             external_session_id, handle, worktree_path,
                             state, started_at, last_seen_at, ended_at
                           ) VALUES (?, ?, ?, ?, 'hook', ?, ?, NULL, 'active', ?, ?, NULL)
                           ON CONFLICT(session_key) DO UPDATE SET
                             task_id = excluded.task_id,
                             harness = excluded.harness,
                             role = excluded.role,
                             substrate = 'hook',
                             external_session_id = excluded.external_session_id,
                             handle = excluded.handle,
                             worktree_path = COALESCE(excluded.worktree_path, harness_session.worktree_path),
                             state = 'active',
                             started_at = excluded.started_at,
                             last_seen_at = excluded.last_seen_at,
                             ended_at = NULL""",
                        (
                            session_key,
                            task_id,
                            bound_harness,
                            (eff_stage or 'dev')[:64],
                            session_key,
                            bound_handle or None,
                            bound_started_at,
                            bound_seen_at,
                        ),
                    )

                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES (?, ?, ?, ?, 'register_track', ?, ?, ?)""",
                    (source, req_id, task_id, signature, ts, ts, f'P{priority} {eff_stage or "active"} 補建追蹤單（純登記）'),
                )
                metrics.on_transition(
                    db, task_id,
                    event_kind='add', prev_state=None, new_state=target_state,
                    prev_paused=0, new_paused=0, now=ts,
                )
                db.commit()
                return 201, {
                    'ok': True,
                    'id': task_id,
                    'project': project,
                    'title': title,
                    'priority': priority,
                    'state': target_state,
                    'stage': eff_stage,
                    'next_action': next_action,
                    'bound': bool(session_key),
                    'session_key': session_key or None,
                    'relay': {'relay_status': 'skipped', 'reason': 'register_only'},
                }
            except BaseException:
                if db.in_transaction:
                    db.rollback()
                raise
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store.Error(503, 'busy', '資料庫忙碌，請重試')


def trigger_instant_relay(db_path, hub_path=None, task_id=None, *, model_options=None):
    """Non-blocking 0-token relay wake after quick dispatch; never raises or fails HTTP 201."""
    try:
        if not task_id:
            return dict(relay_status='skipped', reason='missing_task_id')
        if os.environ.get('TT_TEST_SANDBOX') == '1' and not os.environ.get('CW_MAIL_BIN'):
            return dict(relay_status='skipped', reason='sandbox')

        resolved_hub = hub_db_path(hub_path)
        if not resolved_hub.is_file():
            return dict(relay_status='skipped', reason='hub_missing')

        mail_bin = resolve_binary('CW_MAIL_BIN', 'cw-mail')
        if mail_bin is None:
            return dict(relay_status='skipped', reason='mail_unavailable')

        from . import store
        with contextlib.closing(store.connection(db_path, True)) as db:
            db.execute('BEGIN')
            row = db.execute(
                'SELECT id, project, title, state, priority, segment, handoff_ref, paused, next_action FROM task WHERE id=?',
                (task_id,),
            ).fetchone()
            if row is None:
                return dict(relay_status='skipped', reason='not_ready')
            if row['state'] == 'closed':
                project = str(row['project'] or '').strip()
                if not project:
                    return dict(relay_status='skipped', reason='not_ready')
                next_row = db.execute(
                    """SELECT id, project, title, state, priority, segment, handoff_ref, paused, next_action
                       FROM task
                       WHERE project=? AND state='ready' AND paused=0
                       ORDER BY priority, sort_key, id
                       LIMIT 1""",
                    (project,),
                ).fetchone()
                if next_row is None:
                    return dict(relay_status='skipped', reason='not_ready')
                row = next_row
                task_id = row['id']
            elif row['state'] != 'ready' or row['paused']:
                return dict(relay_status='skipped', reason='not_ready')
            project = str(row['project'] or '').strip()
            stage = normalize_stage_slug(parse_handoff_ref(row['handoff_ref']).get('stage') or '') or str(row['segment'] or 'dev').strip()
            cfg = _load_factory_config()
            target_bot = _default_spec_bot(cfg=cfg) if stage in ('dispatch', 'spec') else owner_bot_for(project, cfg=cfg)
            try:
                target_bot = _validate_ui_mail_recipient(target_bot, cfg=cfg)
            except ValueError as exc:
                return {
                    'relay_status': 'skipped',
                    'reason': 'invalid_recipient',
                    'target_bot': str(target_bot or ''),
                    'detail': str(exc),
                }
            # Single-concurrency anti-waste guardrail: skip auto-wake if project already has an active run.
            if stage not in ('dispatch', 'spec') and project:
                busy = db.execute(
                    """SELECT 1 FROM task
                       WHERE project=? AND id!=? AND paused=0
                         AND state IN ('running','claiming','saved')
                       LIMIT 1""",
                    (project, task_id),
                ).fetchone()
                if busy:
                    return dict(relay_status='skipped', reason='project_busy', target_bot=target_bot)

        subject = f"[tt 派單] {task_id} ({project}): {_scrub(row['title'], limit=60)}"
        stage_zh = '總指揮派工' if stage == 'dispatch' else ('規劃／切分' if stage == 'spec' else '專案開發線')
        body = '\n'.join([
            f"任務：{task_id}（{project}）— {_scrub(row['title'], limit=120)}",
            f"優先度：P{row['priority']}｜階段：{stage_zh}",
            f"下一步：{_scrub(row['next_action'], limit=180)}",
            '來源：工坊快速派單（請依專案規範檢視並接手，勿自動 push／merge／封包）。',
        ])
        resolved = model_dispatch.resolve_task_effective_model(db_path, task_id, **(model_options or {}))
        body = model_dispatch.inject_model_context_into_body(body, resolved)
        argv = [
            str(mail_bin), 'send',
            '--from', 'ui:tt',
            '--to', target_bot,
            '--task-id', str(task_id),
            '--subject', subject,
            '--body', body,
        ]
        if project:
            argv.extend(['--scope', f'project:{project.lower()}'])
        argv.extend(['--wake', '--json'])
        env = dict(os.environ)
        env['CW_HUB_DB'] = str(resolved_hub)

        def _send():
            try:
                subprocess.run(argv, capture_output=True, text=True, shell=False, timeout=SUBPROCESS_TIMEOUT, env=env)
            except (OSError, subprocess.SubprocessError):
                pass

        threading.Thread(target=_send, name='tt-ui-instant-relay', daemon=True).start()
        return dict(relay_status='dispatched', target_bot=target_bot)
    except Exception:
        return dict(relay_status='skipped', reason='error')


def list_studio_events(db_path, limit=15):
    """Read-only latest factory events joined with task metadata, scrubbed for public-safe UI ticker."""
    from . import store
    cap = max(1, min(50, int(limit)))
    with contextlib.closing(store.connection(db_path, True)) as db:
        db.execute('BEGIN')
        rows_ = db.execute(
            """SELECT e.rowid, e.task_id, e.source, e.kind, e.happened_at, e.evidence_ref,
                      t.project, t.title, t.state
               FROM event e
               LEFT JOIN task t ON t.id = e.task_id
               WHERE e.kind != 'office_handoff'
               ORDER BY e.happened_at DESC, e.rowid DESC
               LIMIT ?""",
            (cap,),
        ).fetchall()
    out = []
    for r in rows_:
        out.append(dict(
            id=int(r['rowid']),
            task_id=r['task_id'],
            project=_scrub(r['project'], limit=64) if r['project'] else '',
            title=_scrub(r['title'], limit=120) if r['title'] else '',
            state=str(r['state'] or ''),
            source=_scrub(r['source'], limit=40),
            kind=_scrub(r['kind'], limit=48),
            happened_at=int(r['happened_at'] or 0),
            summary=_scrub(r['evidence_ref'], limit=140) if r['evidence_ref'] else '',
        ))
    return dict(ok=True, events=out)


def _optional_request_id(data, store):
    raw = data.get('request_id')
    if raw is None:
        return str(uuid.uuid4())
    try:
        store.require(isinstance(raw, str) and str(uuid.UUID(raw)) == raw, 400, 'invalid', '請求識別碼格式錯誤')
    except ValueError:
        raise store.Error(400, 'invalid', '請求識別碼格式錯誤')
    return raw


def _strip_transient_handoff(raw):
    if not raw or not isinstance(raw, str):
        return raw
    kept = []
    for part in raw.split('|'):
        seg = part.strip()
        if not seg:
            continue
        if '=' in seg:
            k = seg.split('=', 1)[0].strip()
            if k in _TRANSIENT_SENSE_KEYS:
                continue
        kept.append(seg)
    return '|'.join(kept) if kept else None


def _upsert_handoff_key(raw, key, value):
    kept = []
    replaced = False
    if raw and isinstance(raw, str):
        for part in raw.split('|'):
            seg = part.strip()
            if not seg:
                continue
            if '=' in seg and seg.split('=', 1)[0].strip() == key:
                if not replaced and value:
                    kept.append(f'{key}={value}')
                    replaced = True
                continue
            kept.append(seg)
    if not replaced and value:
        kept.append(f'{key}={value}')
    return '|'.join(kept) if kept else None


def _validate_task_state_payload(data):
    from . import store
    store.require(isinstance(data, dict), 400, 'invalid', '請求格式錯誤')
    store.require(set(data) <= _STUDIO_TASK_STATE_KEYS, 400, 'invalid', '包含不支援的欄位')

    req_id = _optional_request_id(data, store)

    task_id = data.get('task_id')
    store.require(isinstance(task_id, str), 400, 'invalid', '任務識別碼格式錯誤')
    task_id = task_id.strip()
    store.require(
        1 <= len(task_id) <= 128 and not any(unicodedata.category(c) == 'Cc' for c in task_id),
        400, 'invalid', '任務識別碼格式錯誤',
    )

    state = data.get('state')
    store.require(isinstance(state, str) and state in _STUDIO_TASK_STATES, 400, 'invalid_state', '不支援的目標狀態')

    raw_note = data.get('note')
    if raw_note is None:
        note = ''
    else:
        store.require(isinstance(raw_note, str), 400, 'invalid', '備註格式錯誤')
        store.require(not store.scan(raw_note), 422, 'sensitive', '備註含敏感資料')
        note = _scrub(raw_note, limit=240)

    has_wait_for = 'wait_for' in data
    raw_wait = data.get('wait_for')
    if raw_wait is None:
        wait_for = None
    else:
        store.require(isinstance(raw_wait, str), 400, 'invalid', '等待條件格式錯誤')
        store.require(not store.scan(raw_wait), 422, 'sensitive', '等待條件含敏感資料')
        wait_for = _scrub(raw_wait, limit=160) or None

    stage = None
    if 'stage' in data and data['stage'] is not None:
        raw_stage = data['stage']
        store.require(isinstance(raw_stage, str), 400, 'invalid_stage', '階段代號格式錯誤')
        norm_stage = raw_stage.strip().lower()
        if norm_stage != '':
            store.require(
                is_valid_stage_slug(norm_stage),
                400, 'invalid_stage', '階段代號須以小寫英數字開頭，僅限小寫英文、數字、底線與連字號（最多 25 字）',
            )
            store.require(not store.scan(norm_stage), 422, 'sensitive', '階段代號含敏感資料')
            stage = normalize_stage_slug(norm_stage)

    return dict(
        request_id=req_id,
        task_id=task_id,
        state=state,
        note=note,
        has_wait_for=has_wait_for,
        wait_for=wait_for,
        stage=stage,
    )


def update_studio_task_state(db_path, data, source='ui', now=None):
    """Atomically transition task state from Studio interactive console, idempotent on request_id."""
    from .. import metrics, milestones
    from . import store

    fields = _validate_task_state_payload(data)
    fingerprint = dict(
        task_id=fields['task_id'],
        state=fields['state'],
        note=fields['note'],
        wait_for=fields['wait_for'],
        stage=fields['stage'],
    )
    signature = store.digest(json.dumps(['studio/task-state', fingerprint], sort_keys=True, ensure_ascii=False))
    req_id = fields['request_id']
    task_id = fields['task_id']
    new_state = fields['state']
    note = fields['note']

    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            try:
                ts = int(time.time()) if now is None else int(now)
                previous = db.execute(
                    'SELECT task_id, run_id, happened_at, evidence_ref FROM event WHERE source=? AND event_key=?',
                    (source, req_id),
                ).fetchone()
                if previous:
                    store.require(previous['run_id'] == signature, 409, 'request_reused', '操作識別碼已使用')
                    ev_ref = str(previous['evidence_ref'] or '')
                    prev_st = ev_ref.split('->', 1)[0].strip() if '->' in ev_ref else new_state
                    auto_closed_row = db.execute(
                        "SELECT task_id FROM event WHERE source=? AND kind='auto_close_parent' AND event_key LIKE ? LIMIT 1",
                        (source, f'{req_id}:auto-close-parent:%'),
                    ).fetchone()
                    db.rollback()
                    replay_payload = dict(
                        ok=True,
                        task_id=task_id,
                        prev_state=prev_st,
                        state=new_state,
                        updated_at=int(previous['happened_at'] or ts),
                        replayed=True,
                    )
                    if fields['stage']:
                        replay_payload['stage'] = fields['stage']
                        replay_payload['segment'] = stage_to_segment(fields['stage'], new_state)
                    if auto_closed_row and auto_closed_row['task_id']:
                        replay_payload['auto_closed_parent'] = auto_closed_row['task_id']
                    return 200, replay_payload

                task = db.execute('SELECT * FROM task WHERE id=?', (task_id,)).fetchone()
                store.require(task is not None, 404, 'missing', '找不到任務')

                prev_state = task['state']
                prev_stage = _derive_office_stage(task['handoff_ref'], task['segment'], prev_state)
                prev_paused = int(task['paused'] or 0)
                new_paused = 0 if new_state in ('ready', 'running', 'review', 'closed') else prev_paused
                new_paused_at = None if new_paused == 0 else task['paused_at']

                if new_state == 'waiting':
                    new_wait_for = fields['wait_for'] if fields['has_wait_for'] else task['wait_for']
                else:
                    new_wait_for = None

                if new_state in ('ready', 'waiting', 'review', 'closed'):
                    new_term = None
                    new_term_idle = 0
                    new_runner = 'idle' if new_state == 'closed' else 'unknown'
                else:
                    new_term = task['term'] if prev_state in ('claiming', 'running', 'saved') else None
                    new_term_idle = 0
                    new_runner = task['runner'] if prev_state in ('claiming', 'running', 'saved') else 'unknown'

                new_handoff = _strip_transient_handoff(task['handoff_ref'])
                new_segment = task['segment']
                explicit_stage = fields['stage']
                if explicit_stage:
                    new_segment = stage_to_segment(explicit_stage, new_state)
                    new_handoff = _upsert_handoff_key(new_handoff, 'stage', explicit_stage)
                elif new_state == 'review':
                    new_segment = 'ship'
                    new_handoff = _upsert_handoff_key(new_handoff, 'stage', 'review')
                elif prev_state == 'review' and new_state == 'ready':
                    new_segment = 'dev'
                    new_handoff = _upsert_handoff_key(new_handoff, 'stage', 'dev')
                elif new_state == 'running' and (prev_state == 'review' or (new_segment == 'ship' and prev_stage != 'deploy')):
                    new_segment = 'dev'
                    new_handoff = _upsert_handoff_key(new_handoff, 'stage', 'dev')

                new_next = task['next_action'] or ''
                if note:
                    new_next = note
                elif new_state == 'closed':
                    new_next = ''
                elif explicit_stage == 'dispatch' and new_state == 'running' and prev_stage != 'dispatch':
                    new_next = '總指揮分流派工中'
                elif explicit_stage == 'dispatch' and new_state == 'ready' and prev_stage != 'dispatch':
                    new_next = '待總指揮受理分派'
                elif explicit_stage == 'deploy' and new_state == 'running' and prev_stage != 'deploy':
                    new_next = '執行 SRE 部署與上線驗證'
                elif explicit_stage == 'deploy' and new_state == 'ready' and prev_stage != 'deploy':
                    new_next = '待 SRE 接手部署上線'
                elif prev_stage == 'deploy' and explicit_stage == 'dev' and new_state in ('ready', 'running'):
                    new_next = '自 SRE 部署退回開發修正'
                elif prev_state == 'review' and new_state == 'ready':
                    new_next = '退回開發貨架，待重新派工'
                elif new_state == 'ready' and not new_next.strip():
                    new_next = '待專案機器人接手開發'
                elif new_state == 'running' and not new_next.strip():
                    new_next = '繼續開發實作'

                prev_zh = _STUDIO_STATE_ZH.get(prev_state, prev_state)
                new_zh = _STUDIO_STATE_ZH.get(new_state, new_state)
                new_last_action = f'工坊切換：{prev_zh} → {new_zh}'
                if note:
                    new_last_action = f'{new_last_action}（{note[:80]}）'

                db.execute(
                    """UPDATE task
                       SET state=?, wait_for=?, term=?, term_idle=?, runner=?,
                           paused=?, paused_at=?, segment=?,
                           next_action=?, last_action=?, last_at=?, check_at=?,
                           handoff_ref=?, rev=rev+1, ui_rev=ui_rev+1
                       WHERE id=?""",
                    (
                        new_state, new_wait_for, new_term, new_term_idle, new_runner,
                        new_paused, new_paused_at, new_segment,
                        new_next, new_last_action, ts, ts,
                        new_handoff, task_id,
                    ),
                )
                milestones.retire_open_cards(db, task_id, prev_state=prev_state, new_state=new_state, now=ts)
                ev_ref = f'{prev_state}->{new_state}' + (f' {note}' if note else '')
                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES (?, ?, ?, ?, 'set-state', ?, ?, ?)""",
                    (source, req_id, task_id, signature, ts, ts, ev_ref),
                )
                to_stage = 'done' if new_state == 'closed' else _derive_office_stage(
                    new_handoff, new_segment, new_state, explicit_stage=explicit_stage,
                )
                office_dir = _derive_office_direction(prev_stage, to_stage, prev_state, new_state)
                office_ref = _format_office_handoff_ref(
                    from_stage=prev_stage,
                    to_stage=to_stage,
                    from_state=prev_state,
                    to_state=new_state,
                    direction=office_dir,
                    note=note,
                )
                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES (?, ?, ?, ?, 'office_handoff', ?, ?, ?)""",
                    (source, f'{req_id}:office-handoff', task_id, signature, ts, ts, office_ref),
                )
                metrics.on_transition(
                    db, task_id,
                    event_kind='closed' if new_state == 'closed' else 'set-state',
                    prev_state=prev_state,
                    new_state=new_state,
                    prev_paused=prev_paused,
                    new_paused=new_paused,
                    now=ts,
                )
                if prev_state == 'closed' and new_state != 'closed' and metrics.supported(db):
                    db.execute(
                        'UPDATE task_metrics SET closed_at=NULL, updated_at=? WHERE task_id=?',
                        (ts, task_id),
                    )
                ms_tables = {
                    r[0] for r in db.execute(
                        "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('milestone', 'dep')"
                    )
                }
                if 'milestone' in ms_tables:
                    if new_state == 'closed':
                        ms_evidence = f'{source}:{ev_ref}'
                        db.execute(
                            """INSERT OR REPLACE INTO milestone (task_id, name, scope, evidence, at)
                               VALUES (?, 'DONE', 'tt-sync', ?, ?)""",
                            (task_id, ms_evidence, ts),
                        )
                        if 'dep' in ms_tables:
                            for (dep_scope,) in db.execute(
                                "SELECT DISTINCT scope FROM dep WHERE parent=? AND needs='DONE' AND scope!='tt-sync'",
                                (task_id,),
                            ):
                                db.execute(
                                    """INSERT OR IGNORE INTO milestone (task_id, name, scope, evidence, at)
                                       VALUES (?, 'DONE', ?, ?, ?)""",
                                    (task_id, dep_scope, ms_evidence, ts),
                                )
                    elif prev_state == 'closed':
                        db.execute(
                            "DELETE FROM milestone WHERE task_id = ? AND name = 'DONE' AND scope = 'tt-sync'",
                            (task_id,),
                        )

                auto_closed_parent = None
                if new_state == 'closed':
                    parent_raw = (parse_handoff_ref(new_handoff).get('parent') or '').strip()
                    parent_id = '' if not parent_raw or parent_raw.lower() in ('none', 'null', '-') else parent_raw
                    if parent_id and parent_id != task_id:
                        parent_row = db.execute('SELECT * FROM task WHERE id=?', (parent_id,)).fetchone()
                        if parent_row is not None and parent_row['state'] != 'closed':
                            child_rows = db.execute(
                                "SELECT id, state, handoff_ref FROM task WHERE handoff_ref IS NOT NULL AND handoff_ref LIKE '%parent=%'"
                            ).fetchall()
                            siblings = [
                                r for r in child_rows
                                if r['id'] != parent_id
                                and (parse_handoff_ref(r['handoff_ref']).get('parent') or '').strip() == parent_id
                            ]
                            if siblings and all(r['state'] == 'closed' for r in siblings):
                                parent_prev_state = parent_row['state']
                                parent_prev_paused = int(parent_row['paused'] or 0)
                                parent_handoff = _strip_transient_handoff(parent_row['handoff_ref'])
                                parent_last_action = f'子任務全數交付自動結案（最後完成：{task_id}）'
                                db.execute(
                                    """UPDATE task
                                       SET state='closed', wait_for=NULL, term=NULL, term_idle=0, runner='idle',
                                           paused=0, paused_at=NULL,
                                           next_action='子任務已全數交付', last_action=?, last_at=?, check_at=?,
                                           handoff_ref=?, rev=rev+1, ui_rev=ui_rev+1
                                       WHERE id=?""",
                                    (parent_last_action, ts, ts, parent_handoff, parent_id),
                                )
                                milestones.retire_open_cards(
                                    db, parent_id, prev_state=parent_prev_state, new_state='closed', now=ts
                                )
                                parent_ev_ref = f'{parent_prev_state}->closed 子任務已全數交付（{task_id}）'
                                db.execute(
                                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                                       VALUES (?, ?, ?, ?, 'auto_close_parent', ?, ?, ?)""",
                                    (source, f'{req_id}:auto-close-parent:{parent_id}', parent_id, signature, ts, ts, parent_ev_ref),
                                )
                                parent_from_stage = _derive_office_stage(
                                    parent_row['handoff_ref'], parent_row['segment'], parent_prev_state,
                                )
                                parent_office_ref = _format_office_handoff_ref(
                                    from_stage=parent_from_stage,
                                    to_stage='done',
                                    from_state=parent_prev_state,
                                    to_state='closed',
                                    direction='ship',
                                    note=f'子任務已全數交付（{task_id}）',
                                )
                                db.execute(
                                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                                       VALUES (?, ?, ?, ?, 'office_handoff', ?, ?, ?)""",
                                    (
                                        source,
                                        f'{req_id}:auto-close-parent:{parent_id}:office-handoff',
                                        parent_id,
                                        signature,
                                        ts,
                                        ts,
                                        parent_office_ref,
                                    ),
                                )
                                metrics.on_transition(
                                    db, parent_id,
                                    event_kind='closed',
                                    prev_state=parent_prev_state,
                                    new_state='closed',
                                    prev_paused=parent_prev_paused,
                                    new_paused=0,
                                    now=ts,
                                )
                                if 'milestone' in ms_tables:
                                    parent_ms_ev = f'{source}:auto_close_parent:{task_id}'
                                    db.execute(
                                        """INSERT OR REPLACE INTO milestone (task_id, name, scope, evidence, at)
                                           VALUES (?, 'DONE', 'tt-sync', ?, ?)""",
                                        (parent_id, parent_ms_ev, ts),
                                    )
                                    if 'dep' in ms_tables:
                                        for (dep_scope,) in db.execute(
                                            "SELECT DISTINCT scope FROM dep WHERE parent=? AND needs='DONE' AND scope!='tt-sync'",
                                            (parent_id,),
                                        ):
                                            db.execute(
                                                """INSERT OR IGNORE INTO milestone (task_id, name, scope, evidence, at)
                                                   VALUES (?, 'DONE', ?, ?, ?)""",
                                                (parent_id, dep_scope, parent_ms_ev, ts),
                                            )
                                auto_closed_parent = parent_id

                db.commit()
                out_payload = dict(
                    ok=True,
                    task_id=task_id,
                    prev_state=prev_state,
                    state=new_state,
                    updated_at=ts,
                )
                if explicit_stage:
                    out_payload['stage'] = explicit_stage
                    out_payload['segment'] = new_segment
                if auto_closed_parent:
                    out_payload['auto_closed_parent'] = auto_closed_parent
                return 200, out_payload
            except BaseException:
                if db.in_transaction:
                    db.rollback()
                raise
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store.Error(503, 'busy', '資料庫忙碌，請重試')


def _validate_studio_project_payload(data):
    from . import projects, store
    store.require(isinstance(data, dict), 400, 'invalid', '請求格式錯誤')
    store.require(set(data) <= _STUDIO_PROJECT_UPDATE_KEYS, 400, 'invalid', '包含不支援的欄位')

    req_id = _optional_request_id(data, store)

    pid = data.get('id')
    store.require(
        isinstance(pid, str) and bool(_STUDIO_SLUG_RE.fullmatch(pid)),
        400, 'invalid_id', '專案代號須為小寫英數字開頭，僅限小寫英文、數字、底線與連字號（最多 40 字）',
    )
    store.require(pid not in projects.RESERVED, 400, 'reserved_id', '這個代號是系統保留字，請換一個')
    store.require(not store.scan(pid), 422, 'sensitive', '專案代號含敏感資料，請換一個')

    create = data.get('create', False)
    store.require(type(create) is bool, 400, 'invalid', 'create 參數須為布林值')

    out = dict(request_id=req_id, id=pid, create=create)

    if 'label' in data and data['label'] is not None:
        raw_lbl = data['label']
        store.require(isinstance(raw_lbl, str), 400, 'invalid_label', '顯示名稱格式錯誤')
        lbl = raw_lbl.strip()
        store.require(len(lbl) <= 40, 400, 'invalid_label', '顯示名稱最多 40 字')
        store.require(
            not any(unicodedata.category(c) in ('Cc', 'Cf', 'Zl', 'Zp') for c in lbl),
            400, 'invalid_label', '顯示名稱不可包含換行或控制字元',
        )
        store.require(not projects.PATHLIKE.search(lbl), 400, 'invalid_label', '顯示名稱不可填寫電腦資料夾路徑')
        store.require(not store.scan(lbl), 422, 'sensitive', '顯示名稱含敏感資料，請移除後再送出')
        out['label'] = lbl

    if 'description' in data and data['description'] is not None:
        raw_desc = data['description']
        store.require(isinstance(raw_desc, str), 400, 'invalid_description', '專案簡介格式錯誤')
        desc = raw_desc.strip()
        store.require(len(desc) <= 160, 400, 'invalid_description', '專案簡介最多 160 字')
        store.require(
            not any(unicodedata.category(c) in ('Cc', 'Cf', 'Zl', 'Zp') for c in desc),
            400, 'invalid_description', '專案簡介不可包含換行或控制字元',
        )
        store.require(not projects.PATHLIKE.search(desc), 400, 'invalid_description', '專案簡介不可填寫電腦資料夾路徑')
        store.require(not store.scan(desc), 422, 'sensitive', '專案簡介含敏感資料，請移除後再送出')
        out['description'] = desc

    if 'archived' in data and data['archived'] is not None:
        store.require(type(data['archived']) is bool, 400, 'invalid_archived', 'archived 參數須為布林值')
        out['archived'] = data['archived']

    return out


def _project_dto(row):
    pid = row['id']
    lbl = (row['label'] or '').strip()
    return dict(
        id=pid,
        label=lbl or pid,
        description=row['description'] or '',
        archived=bool(row['archived']),
    )


def update_studio_project(db_path, data, source='ui', now=None):
    """Atomically create or update a project employee record, idempotent on request_id."""
    from . import projects, store

    fields = _validate_studio_project_payload(data)
    fingerprint = {k: v for k, v in fields.items() if k != 'request_id'}
    signature = store.digest(json.dumps(['studio/project-update', fingerprint], sort_keys=True, ensure_ascii=False))
    req_id = fields['request_id']
    pid = fields['id']
    create = fields['create']

    probe = dbconn.reader(db_path)
    try:
        store.require(projects.projects_table(probe), 409, 'needs_migration', projects.NEEDS_MIGRATION)
    finally:
        probe.close()

    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            try:
                store.require(projects.projects_table(db), 409, 'needs_migration', projects.NEEDS_MIGRATION)
                ts = int(time.time()) if now is None else int(now)
                previous = db.execute(
                    'SELECT run_id, evidence_ref FROM event WHERE source=? AND event_key=?',
                    (source, req_id),
                ).fetchone()
                if previous:
                    store.require(previous['run_id'] == signature, 409, 'request_reused', '操作識別碼已使用')
                    row = db.execute('SELECT * FROM project WHERE id=?', (previous['evidence_ref'],)).fetchone()
                    store.require(row is not None, 409, 'request_reused', '操作識別碼已使用')
                    db.rollback()
                    return 200, dict(ok=True, project=_project_dto(row), replayed=True)

                existing = db.execute('SELECT * FROM project WHERE id=?', (pid,)).fetchone()
                event_kind = 'ui_project_update'

                if create:
                    if existing is None:
                        lbl = fields.get('label', '')
                        desc = fields.get('description', '')
                        arch = int(fields.get('archived', False))
                        db.execute(
                            """INSERT INTO project(id, label, description, workspace_alias, archived, created_at, updated_at)
                               VALUES (?, ?, ?, NULL, ?, ?, ?)""",
                            (pid, lbl, desc, arch, ts, ts),
                        )
                        event_kind = 'ui_project_create'
                    elif int(existing['archived'] or 0) == 1:
                        lbl = fields['label'] if 'label' in fields else existing['label']
                        desc = fields['description'] if 'description' in fields else existing['description']
                        arch = int(fields['archived']) if 'archived' in fields else 0
                        db.execute(
                            'UPDATE project SET label=?, description=?, archived=?, updated_at=? WHERE id=?',
                            (lbl, desc, arch, ts, pid),
                        )
                        event_kind = 'ui_project_update'
                    else:
                        raise store.Error(409, 'exists', '這個專案代號已經在執勤名冊中')
                else:
                    if existing is not None:
                        lbl = fields['label'] if 'label' in fields else existing['label']
                        desc = fields['description'] if 'description' in fields else existing['description']
                        arch = int(fields['archived']) if 'archived' in fields else int(existing['archived'] or 0)
                        db.execute(
                            'UPDATE project SET label=?, description=?, archived=?, updated_at=? WHERE id=?',
                            (lbl, desc, arch, ts, pid),
                        )
                    else:
                        has_task = db.execute('SELECT 1 FROM task WHERE project=? LIMIT 1', (pid,)).fetchone()
                        store.require(has_task is not None, 404, 'missing', '找不到此專案')
                        lbl = fields.get('label', '')
                        desc = fields.get('description', '')
                        arch = int(fields.get('archived', False))
                        db.execute(
                            """INSERT INTO project(id, label, description, workspace_alias, archived, created_at, updated_at)
                               VALUES (?, ?, ?, NULL, ?, ?, ?)""",
                            (pid, lbl, desc, arch, ts, ts),
                        )
                        event_kind = 'ui_project_create'

                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES (?, ?, NULL, ?, ?, ?, ?, ?)""",
                    (source, req_id, signature, event_kind, ts, ts, pid),
                )
                row = db.execute('SELECT * FROM project WHERE id=?', (pid,)).fetchone()
                db.commit()
                return 200, dict(ok=True, project=_project_dto(row))
            except BaseException:
                if db.in_transaction:
                    db.rollback()
                raise
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store.Error(503, 'busy', '資料庫忙碌，請重試')
