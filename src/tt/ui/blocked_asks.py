"""Blocked asks: everything that waits on the owner, in one list every view reads.

GET  /api/office/blocked-asks           one normalized list from five sources
POST /api/office/blocked-asks/answer    send the owner's answer back and wake the asker
POST /api/office/blocked-asks/dismiss   take a stale coding-tool prompt off the list (approves nothing)
POST /api/office/blocked-asks/locate    ask the runner to show the terminal a worker waits in (approves nothing)

Sources (``kind`` / ``source``)
  A  runner items in "needs you" state      runner_item    <cli> bot list / <cli> bot item list --status needs-you
  B  runner orchestration decision gates    runner_gate    <cli> orchestration gate-list
  C  runner workers parked on a prompt      runner_worker  <cli> worktree ps --agent-wait --json
  D  coding-tool sessions parked on a prompt cli_session   hook_delivery rows written by ``tt hook-ping``
  E  local tasks waiting on the owner       tt_task        task store (state decision / blocked, owner wait, open card)

Only A, B and E can be answered from the page (``can_answer``). C and D are prompts inside a terminal: the page
says where they are and never pretends to press the key. ``approval`` marks the entries that really wait for a
yes or an answer from the owner; ``counts`` adds those up, and every badge on the page shows that one number.

The runner-backed part (A, B, C) is cached for a few seconds because it costs one CLI call per bot. The
database-backed part (D, E) is read on every request, so an answer, a resumed tool or a closed session is gone
from the next response.

The runner CLI is optional and never named here: it is resolved through ``resolve_runner_cli()``
(``TT_RUNNER_CLI`` or factory.toml) and bots are discovered through it at request time. Every child
process is started with an argv list (no shell), a bounded timeout and an environment without the
caller's own runner session variables. Free text never becomes an argv element of its own: the answer
body travels on stdin (``--body-file -``) and the gate resolution inside ``--resolution=<text>``.

Without a runner CLI (or inside ``TT_TEST_SANDBOX=1`` without an explicit ``TT_RUNNER_CLI``) the list
degrades to sources D and E with ``runner_available: false``; it never raises to the page.
"""
import contextlib
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import threading
import time
import unicodedata
import uuid
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import wait as wait_futures
from pathlib import Path

from .. import split_groups
from ..ops import hook_ping
from . import dbconn
from . import office as office_module
from . import sense as sense_module
from . import store as store_module

KINDS = ('runner_item', 'runner_gate', 'runner_worker', 'cli_session', 'tt_task')
ANSWER_KINDS = ('runner_item', 'runner_gate', 'tt_task')
# What the page calls each origin. A task's source says why it waits on the owner.
SOURCES = ('runner_item', 'runner_gate', 'runner_worker', 'cli_session',
           'tt_decision', 'tt_review', 'tt_owner_wait', 'tt_blocked')
BOT_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
SERVER_NAME_RE = BOT_NAME_RE  # a paired runner server is named like a bot: it goes into an argv as one value
TERMINAL_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.:-]{3,127}$')
OPAQUE_ID_RE = re.compile(r'^[0-9a-f]{16}$')
GATE_ID_RE = re.compile(r'^[A-Za-z0-9_.:-]{1,96}$')
REQUEST_ID_RE = re.compile(r'^[A-Za-z0-9_-]{8,64}$')
TASK_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
CARD_ID_RE = TASK_ID_RE
MAX_ANSWER_CHARS = 2000
MAX_OPTION_CHARS = 1200
MAX_CONTEXT_CHARS = 2400
MAX_QUESTION_CHARS = 3200
MAX_FULL_TEXT_CHARS = 4800
MAX_OPTION_DETAIL_CHARS = 800
MAX_ITEM_NUMBER = 10 ** 9

CACHE_TTL_SEC = 12.0          # list cache
CMD_TIMEOUT_SEC = 5.0         # one read-only runner query
LIST_BUDGET_SEC = 10.0        # the whole list, whatever the number of bots
SEND_TIMEOUT_SEC = 12.0       # one answer delivery
MAX_WORKERS = 8
MAX_BOTS = 48
MAX_ITEMS_PER_BOT = 20
MAX_GATES = 30
MAX_TASK_ASKS = 40
MAX_WORKER_ROWS = 200
MAX_WORKER_WAITS = 40
MAX_CLI_WAITS = 40
MAX_SOURCE_ISSUES = 8
MAX_PREVIEW_BYTES = 64 * 1024
MAX_PREVIEW_CHARS = 4000
MAX_SCRUB_LINE_CHARS = 1500
MAX_DETAIL_SECTIONS = 6
ALLOWED_PREVIEW_EXTS = frozenset({'.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml'})
_DIR_PREVIEW_CANDIDATES = (
    'choice-card.md', 'choice_card.md', 'decision-card.md', 'decision_card.md',
    'decision.md', 'decision.json', 'choice-card.json', 'brief.md', 'intake.md', 'README.md',
)
_REF_META_KEYS = ('detail_file', 'choice_card', 'choice-card', 'contract', 'brief', 'spec', 'out')
_NON_CHOICE_REF_KEYS = frozenset({'contract', 'spec', 'brief'})
_KV_TOKEN_RE = re.compile(r'^([A-Za-z][A-Za-z0-9_.-]{0,31})=([^\s]{1,160})$')
_SENSITIVE_DIR_NAMES = frozenset({
    '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.git', '.config', '.secrets',
    'secrets', 'secret', 'private', 'credentials', 'credential', 'keys',
})
_SENSITIVE_FILE_NAMES = frozenset({
    '.env', 'webhook.env', 'local.json', 'auth.json', '.netrc', '.npmrc', '.pypirc',
    'credentials.json', 'secrets.json', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
})
_SENSITIVE_EXTS = frozenset({
    '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.der', '.crt',
    '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm', '.env',
})
_SENSITIVE_NAME_RE = re.compile(
    r'(?:secret|credential|private[_-]?key|id_rsa|id_ed25519|password|passwd|token)',
    re.IGNORECASE,
)
_PEM_MARKER_RE = re.compile(
    r'-----' + r'BEGIN[ \t]+(?:[A-Z0-9]{1,32}[ \t]+){0,6}' + r'PRIVATE[ \t]+KEY(?:[ \t]+[A-Z0-9]{1,32}){0,4}-----',
    re.IGNORECASE,
)
_ASCII_CTRL_TABLE = str.maketrans({c: ' ' for c in (*range(0x00, 0x20), 0x7F)})
_ASCII_PREVIEW_CTRL_TABLE = str.maketrans({c: ' ' for c in (*range(0x00, 0x09), *range(0x0A, 0x20), 0x7F)})
_PROSE_LABEL_PREFIX_RE = re.compile(r'^(?:近期進展|決策背景|背景|前情脈絡)\s*[：:]\s*')
_SPACE_USER_PATH_RE = re.compile(
    r'(?:/' + r'Users/|/' + r'home/|[A-Za-z]:\\' + r'Users\\)[^/\\\r\n\'"]+?(?=/|\\|$)'
)
_ALLOWED_ENV_SUFFIXES = ('.example', '.sample', '.template')
_NON_RUN_GATE_CODES = frozenset({
    'run_required', 'not_in_run', 'no_active_run', 'no_active_sender_terminal', 'sender_required',
})
_CHOICE_FILENAME_RE = re.compile(r'(?:choice|decision|options?|select|vote|poll)', re.IGNORECASE)
_NON_CHOICE_FILENAME_RE = re.compile(r'(?:contract|spec|brief|readme|changelog)', re.IGNORECASE)
_MD_HEADING_RE = re.compile(r'^(?:#{1,6}\s+|【[^】]+】)')
_BG_SECTION_HEADING_RE = re.compile(
    r'^#{1,6}\s*(?:專案與背景|背景|前情脈絡|目前狀況|現況|background|context)(?:\s*[：:]\s*(.*))?$',
    re.IGNORECASE,
)
_Q_SECTION_HEADING_RE = re.compile(
    r'^#{1,6}\s*(?:卡在哪一題|問題|核心問題|決策問題|需要你拍板|待拍板問題|question|decision)(?:\s*[：:]\s*(.*))?$',
    re.IGNORECASE,
)
_REC_PREFIX_RE = re.compile(r'^(?:(?:推薦|建議)\s*[:：]\s*)+')
_CHOICE_SECTION_HEADING_RE = re.compile(
    r'^(?:【\s*(?:推薦|建議|選項|方案|選擇)[^】]{0,40}】|#{1,4}\s*.*(?:選項|方案|選擇題|推薦選項|options?|choices?)\b)',
    re.IGNORECASE,
)
_CHOICE_LINE_RE = re.compile(
    r'^(?:'
    r'(?:[-*+]\s+|\d+[.)]\s+)(?:(?P<rec_b>推薦|建議)\s+)?(?:\*\*)?(?P<label_b>[^：:\n]{1,100}?)(?:\*\*)?'
    r'|'
    r'(?P<rec_p>推薦|建議)\s+(?:選項\s*)?(?:\*\*)?(?P<label_p>[^：:\n]{1,60}?)(?:\*\*)?'
    r'|'
    r'(?:\*\*)?(?P<label_k>(?:選項\s*[A-Za-z0-9]+|方案\s*[A-Za-z0-9]+|Option\s*[A-Za-z0-9]+|[A-F])(?:\s+[^：:\n]{1,40})?)(?:\*\*)?'
    r')'
    r'(?:\s*[（(]\s*(?P<rec_mid>推薦|建議|recommended)\s*[）)])?'
    r'\s*[：:]\s*(?P<detail>.+)$',
    re.IGNORECASE,
)
WORKER_WINDOW = '7d'            # how far back the runner lists workspaces; a prompt can sit open for days
# How long a coding-tool prompt is believed. With its process seen alive it is believed for as long as the hook
# keeps the row (a day); without that proof a shorter window stands in for it.
CLI_WAIT_TTL_SEC = hook_ping.PRUNE_AGE_SEC
CLI_WAIT_UNVERIFIED_TTL_SEC = 7200
MAX_OPTIONS = 12
IDEMPOTENCY_TTL_SEC = 300.0
IDEMPOTENCY_WAIT_SEC = 15.0
MAX_IDEMPOTENCY_ROWS = 256
ANSWERED_TTL_SEC = 1800.0     # how long an answered runner ask stays off the list while the asker catches up
MAX_ANSWERED_ROWS = 512
OWNER_ANSWER_KIND = 'owner_answer'

_ANSWER_KEYS = frozenset({
    'kind', 'ask_id', 'bot_name', 'item_number', 'gate_id', 'task_id', 'server',
    'card_id', 'card_rev', 'selected_option', 'answer_text', 'request_id',
})
_ACTION_KEYS = frozenset({'ask_id', 'request_id'})
_WAITING_STATES = frozenset({'blocked', 'waiting'})
_HARNESS_FAMILY = {'antigravity': 'gemini', 'agy': 'gemini', 'gemini-cli': 'gemini', 'claude-code': 'claude',
                   'grok-cli': 'grok'}
_WAIT_KIND_ZH = {'permission': '等你批准', 'question': '等你回答', 'input': '等你輸入'}
_SCRUBBED_ENV = (
    'ORCA_SESSION_ID',
    'ORCA_TERMINAL_HANDLE',
    'ORCA_AGENT_SESSION_ID',
    'ORCA_AGENT_SESSION_TOOL_TOKEN',
    'ORCA_SHARED_TOOL_PROCESS_PROVIDER',
)
_DEFAULT_RUNNER_SENDER = 'sys:tt'
_UUID_RE = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
_RETRY_REQUEST_NS = uuid.NAMESPACE_URL
_OPT_BULLET_LINE_RE = re.compile(r'^(?:[-*+]\s+|\d+[.)]\s+)')
_OPT_NUM_PREFIX_RE = re.compile(r'^\d+[.)]\s+')
_OPT_REC_TAG_RE = re.compile(r'^(?:\s*[（(]\s*(?:recommended|推薦|建議)\s*[）)])?\s*(?:[：:].*)?$', re.IGNORECASE)
_CLOSED_GATE_STATES = frozenset({'resolved', 'closed', 'cancelled', 'canceled', 'done', 'expired', 'answered'})
_TOKEN_SPLIT_RE = re.compile(r'[^a-z0-9]+')

_lock = threading.Lock()
_refresh_lock = threading.Lock()
_cache = {}        # cache key -> (monotonic time, runner asks, runner info): the runner-backed part only
_answered = {}     # ask_id -> (monotonic time, fingerprint or None)
_listed = {}       # ask_id -> what the last listing said about it (bot, server, terminal...; outlives the cache)
_idempotency = {}  # request_id -> {'sig', 'done': Event, 'result', 'at'}


def reset_state():
    """Forget the list cache, the answered marks and the idempotency table (tests, server restart)."""
    with _lock:
        _cache.clear()
        _answered.clear()
        _listed.clear()
        _idempotency.clear()


def invalidate_cache():
    with _lock:
        _cache.clear()


# ---------------------------------------------------------------- runner adapter

def _child_env():
    """The server's environment minus the variables that would tie the child to one runner session."""
    scrub = set(_SCRUBBED_ENV)
    sandbox = os.environ.get('TT_TEST_SANDBOX') == '1'
    explicit_cfg = bool(os.environ.get('TT_FACTORY_CONFIG', '').strip())
    if not sandbox or explicit_cfg:
        with contextlib.suppress(OSError, ValueError, RuntimeError, TypeError, AttributeError, ImportError):
            from .. import config as cfg_mod
            cfg = cfg_mod.load_config()
            scrub.update(name for name in cfg.runner_identity_env if isinstance(name, str) and name)
    return {k: v for k, v in os.environ.items() if k not in scrub}


def _resolve_runner_sender():
    """System sender handle for headless runner orchestration calls (e.g. under launchd).

    Reuses ``hub.store.runner_system_sender()`` (``TT_RUNNER_SENDER`` or ``factory.toml`` ``runner_sender``),
    falling back to ``sys:tt`` when running without an explicit config or inside a bare test sandbox.
    """
    sandbox = os.environ.get('TT_TEST_SANDBOX') == '1'
    explicit_sender = (os.environ.get('TT_RUNNER_SENDER') or '').strip()
    explicit_cfg = bool(os.environ.get('TT_FACTORY_CONFIG', '').strip())
    if sandbox and not explicit_sender and not explicit_cfg:
        return _DEFAULT_RUNNER_SENDER
    try:
        from ..hub import store as hub_store
        sender = hub_store.runner_system_sender()
        if sender:
            return sender
    except (OSError, ValueError, RuntimeError, TypeError, AttributeError, ImportError):
        pass
    return _DEFAULT_RUNNER_SENDER


def _retry_request_uuid(request_id):
    """Return a canonical RFC 4122 UUID for ``--retry-request``.

    Real runner CLIs require ``--retry-request`` to be a canonical UUID; browser clients using
    ``crypto.randomUUID()`` pass through unchanged, while non-UUID ids are mapped deterministically
    via UUIDv5 so retries stay idempotent without failing CLI argument validation.
    """
    raw = str(request_id or '').strip()
    if _UUID_RE.fullmatch(raw):
        return raw
    return str(uuid.uuid5(_RETRY_REQUEST_NS, f'tt:blocked-ask:{raw}'))


class CliRunner:
    """Runs ``<cli> <args...>`` with an argv list, optional stdin text and a hard timeout."""

    def __init__(self, cli_path):
        self.cli_path = str(cli_path)

    def __call__(self, args, input_text=None, timeout=CMD_TIMEOUT_SEC):
        proc = subprocess.run(
            [self.cli_path, *args],
            input=input_text,
            stdin=None if input_text is not None else subprocess.DEVNULL,
            capture_output=True, text=True, shell=False, timeout=timeout, env=_child_env(),
        )
        return proc.returncode, proc.stdout or '', proc.stderr or ''


def _resolve_default_runner():
    """Return ``(runner_or_None, configured, error_reason)`` for this process.

    Distinguishes "no runner configured" (``configured=False``) from "configured but missing,
    unreadable, or config failed to load" (``configured=True, runner=None, error_reason!= ''``)
    so a broken runner configuration never degrades silently without a warning.

    Inside ``TT_TEST_SANDBOX=1`` only an explicitly injected ``TT_RUNNER_CLI`` counts.
    """
    explicit = (os.environ.get('TT_RUNNER_CLI') or '').strip()
    sandbox = os.environ.get('TT_TEST_SANDBOX') == '1'
    if sandbox and not explicit:
        return None, False, ''
    configured = bool(explicit)
    if not configured:
        try:
            from .. import config as cfg_mod
            cfg = cfg_mod.load_config()
            configured = bool(cfg.runner_cli)
        except (OSError, ValueError, RuntimeError, TypeError, AttributeError, ImportError):
            return None, True, 'config_error'
    if not configured:
        return None, False, ''
    try:
        from ..hub import store as hub_store
        cli = hub_store.resolve_runner_cli()
    except (OSError, ValueError, RuntimeError, TypeError, AttributeError, ImportError):
        return None, True, 'resolve_failed'
    if not cli:
        return None, True, 'runner_not_found'
    if sandbox:
        injected = {str(Path(explicit).expanduser()), shutil.which(explicit) or ''}
        if cli not in injected:
            return None, True, 'runner_not_found'
    return CliRunner(cli), True, ''


def default_runner():
    """The runner adapter for this process, or None when no runner CLI may be used."""
    return _resolve_default_runner()[0]


def _run_json(runner, args, deadline=None, timeout=CMD_TIMEOUT_SEC, input_text=None):
    """One runner call -> (ok, parsed JSON or None, short error text). Never raises."""
    if deadline is not None:
        left = deadline - time.monotonic()
        if left <= 0.05:
            return False, None, 'timeout'
        timeout = min(timeout, left)
    try:
        code, out, err = runner(list(args), input_text=input_text, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, None, 'timeout'
    except OSError as exc:
        reason = sense_module._scrub(_plain_line(exc.strerror or type(exc).__name__), limit=160)
        return False, None, f'exec_error: {reason}' if reason else 'exec_error'
    except (subprocess.SubprocessError, ValueError) as exc:
        reason = sense_module._scrub(_plain_line(type(exc).__name__), limit=120)
        return False, None, reason or 'unavailable'
    data = sense_module._parse_json_output(out)
    if code != 0 or (isinstance(data, dict) and data.get('ok') is False):
        return False, data if isinstance(data, dict) else None, _error_text(data, err or out, code)
    if not isinstance(data, (dict, list)):
        return False, None, 'invalid_output'
    return True, data, ''


def _error_text(data, raw, code):
    """A short, scrubbed reason from a failed runner call (no local paths, no secrets)."""
    text = ''
    if isinstance(data, dict) and isinstance(data.get('error'), dict):
        err = data['error']
        text = ': '.join(str(err.get(k)) for k in ('code', 'message') if err.get(k))
    if not text:
        lines = [ln.strip() for ln in str(raw or '').splitlines() if ln.strip()]
        text = lines[-1] if lines else ''
    return sense_module._scrub(_plain_line(text), limit=200) or f'exit={code}'


def _result(data):
    if isinstance(data, dict) and isinstance(data.get('result'), (dict, list)):
        return data['result']
    return data


# ---------------------------------------------------------------- text helpers

def _is_control(ch, keep=''):
    return ch not in keep and unicodedata.category(ch) in ('Cc', 'Cf', 'Cs', 'Zl', 'Zp')


def _plain_line(text):
    """One line, no control characters."""
    s = str(text or '')
    if not s:
        return ''
    if s.isascii():
        return ' '.join(s.translate(_ASCII_CTRL_TABLE).split())
    flat = ''.join(' ' if (ch in '\r\n\t' or _is_control(ch)) else ch for ch in s)
    return ' '.join(flat.split())


def _has_scan_issues(text, chunk=640, overlap=256):
    """Run ``store_module.scan`` in fixed sliding windows so long single lines stay strictly O(N)."""
    n = len(text)
    if n <= chunk:
        return bool(store_module.scan(text))
    step = chunk - overlap
    pos = 0
    while pos < n:
        if store_module.scan(text[pos:pos + chunk]):
            return True
        if pos + chunk >= n:
            break
        pos += step
    return False


def _scrub_tech_kv(key, value):
    """Scrub a machine key/value pair for ``tech_details``, redacting values of sensitive keys."""
    ck = _clean(key, 40)
    if not ck:
        return '', ''
    if sense_module.is_sensitive_key_name(ck):
        return ck, '[REDACTED]'
    return ck, _clean(value, 160)


def _norm_prose_unit(text):
    stripped = _PROSE_LABEL_PREFIX_RE.sub('', str(text or '').strip())
    return ' '.join(stripped.split()).lower()


def _prose_units_set(block):
    """Normalized set of exact paragraphs and exact lines in ``block`` (never arbitrary substrings)."""
    units = set()
    if not isinstance(block, str) or not block.strip():
        return units
    whole = _norm_prose_unit(block)
    if whole:
        units.add(whole)
    for para in re.split(r'\n\s*\n', block.strip()):
        np = _norm_prose_unit(para)
        if np:
            units.add(np)
        for ln in para.splitlines():
            nl = _norm_prose_unit(ln)
            if nl:
                units.add(nl)
    return units


def _clean(value, limit):
    """Runner or task text for display: single line, full-line O(N) scrub before truncation."""
    if not isinstance(value, (str, int, float)) or isinstance(value, bool) or limit <= 0:
        return ''
    plain = _plain_line(value)
    if not plain:
        return ''
    clean = _scrub_line_secrets(plain)
    bounded = clean[:limit + 256] if len(clean) > limit + 256 else clean
    if bounded and _has_scan_issues(bounded):
        return '[redacted]'
    return clean[:limit]


def _clean_block(value, limit):
    """Like ``_clean`` but keeps line breaks; scrubs each full line in O(N) before length truncation."""
    if not isinstance(value, str) or limit <= 0:
        return ''
    out, total, blank = [], 0, False
    for raw_ln in value.splitlines():
        sep = (2 if blank else 1) if out else 0
        rem = limit - total - sep
        if rem <= 0:
            break
        plain = _plain_line(raw_ln)
        if not plain:
            blank = bool(out)
            continue
        ln = _scrub_line_secrets(plain)
        bounded = ln[:rem + 256] if len(ln) > rem + 256 else ln
        if bounded and _has_scan_issues(bounded):
            ln = '[redacted]'
        if not ln:
            blank = bool(out)
            continue
        if blank:
            out.append('')
            total += 1
            blank = False
        if out:
            total += 1
        if len(ln) > rem:
            out.append(ln[:rem].rstrip())
            total = limit
            break
        out.append(ln)
        total += len(ln)
    return '\n'.join(out)[:limit].rstrip()


def _epoch_seconds(value):
    """Runner timestamps come in milliseconds; task timestamps in seconds. 0 when missing."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    num = int(value)
    if num <= 0:
        return 0
    return num // 1000 if num > 10 ** 11 else num


def _tokens(text):
    return [t for t in _TOKEN_SPLIT_RE.split(str(text or '').lower()) if t]


# ---------------------------------------------------------------- machine k=v & safe detail preview

def _split_machine_kv(text):
    """Separate machine ``key=value`` status strings from human-readable prose.

    Returns ``(prose, kv_pairs, ref_map)`` where ``kv_pairs`` is a list of ``(key, value)`` tuples
    when the text is predominantly machine-formatted ``key=value`` tokens, and ``ref_map`` collects
    any file/path-like reference keys (``contract``, ``detail_file``, ``out``, etc.) even inside mixed text.
    """
    raw = str(text or '').strip()
    if not raw:
        return '', [], {}
    tokens = raw.split()
    kv_pairs = []
    ref_map = {}
    for tok in tokens:
        m = _KV_TOKEN_RE.fullmatch(tok)
        if not m:
            continue
        k, v = m.group(1), m.group(2)
        kv_pairs.append((k, v))
        kl = k.lower()
        if kl in _REF_META_KEYS and kl not in ref_map:
            ref_map[kl] = v
    is_machine = len(kv_pairs) >= 3 and (len(kv_pairs) / max(1, len(tokens))) >= 0.6
    if is_machine:
        non_kv = [tok for tok in tokens if not _KV_TOKEN_RE.fullmatch(tok)]
        prose = ' '.join(non_kv).strip()
        return prose, kv_pairs, ref_map
    return raw, [], ref_map


def _normalize_card_options(raw_options, advice=''):
    """Parse ``card.options`` JSON (list of strings or dicts) into normalized ask options."""
    if not raw_options:
        return []
    if isinstance(raw_options, str):
        try:
            parsed = json.loads(raw_options)
        except ValueError:
            return []
    else:
        parsed = raw_options
    if not isinstance(parsed, list):
        return []
    advice_clean = _clean(advice, 160)
    out = []
    for item in parsed:
        if len(out) >= MAX_OPTIONS:
            break
        if isinstance(item, str):
            label = _clean(item, 160)
            if not label:
                continue
            out.append({'label': label, 'detail': '', 'recommended': bool(advice_clean and label == advice_clean)})
        elif isinstance(item, dict):
            label = _clean(item.get('label') or item.get('value') or item.get('id') or item.get('title'), 160)
            if not label:
                continue
            detail = _clean_block(item.get('detail') or item.get('description') or item.get('summary'), MAX_OPTION_DETAIL_CHARS)
            rec = item.get('recommended') is True or bool(advice_clean and label == advice_clean)
            opt = {'label': label, 'detail': detail, 'recommended': rec}
            if isinstance(item.get('group'), str) and item.get('group').strip():
                opt['group'] = _clean(item.get('group'), 240)
            if isinstance(item.get('group_index'), int) and not isinstance(item.get('group_index'), bool):
                opt['group_index'] = item['group_index']
            out.append(opt)
    return out


def _is_sensitive_rel_parts(parts):
    """True when any path segment or filename looks like credentials, keys, env, hidden files/dirs, or DB state."""
    for idx, part in enumerate(parts):
        norm = unicodedata.normalize('NFKC', str(part or '')).strip().casefold()
        if not norm:
            continue
        if norm.startswith('.'):
            return True
        is_last = idx == len(parts) - 1
        if not is_last and norm in _SENSITIVE_DIR_NAMES:
            return True
        if norm in _SENSITIVE_FILE_NAMES:
            return True
        if is_last:
            suffix = Path(norm).suffix
            if suffix in _SENSITIVE_EXTS:
                return True
            if _SENSITIVE_NAME_RE.search(norm) and not any(norm.endswith(sfx) for sfx in _ALLOWED_ENV_SUFFIXES):
                return True
    return False


def _containing_root(real_path, allowed_roots):
    """Return the deepest directory in ``allowed_roots`` containing ``real_path``, or ``None``."""
    best = None
    for root in allowed_roots:
        try:
            if os.path.commonpath([root, real_path]) == root and (best is None or len(root) > len(best)):
                best = root
        except ValueError:
            continue
    return best


def _allowed_detail_roots(project='', explicit_roots=None):
    """Return ``(allowed_roots, anchor_roots)`` of realpath-normalized existing directories.

    When an explicit allowlist is configured (``explicit_roots``, ``TT_DETAIL_ROOTS``, or
    ``[paths] detail_roots`` in ``factory.toml``), it is the sole strict allowlist for preview
    reads; a project's ``local_path`` / bound repository is returned only in ``anchor_roots`` as
    a relative-path resolution anchor whose resolved ``realpath`` must still land inside one of
    ``allowed_roots``. When no allowlist is configured, project roots remain allowed for
    backward compatibility.
    """
    raw_allow = []
    raw_proj = []
    has_explicit_allowlist = False
    if explicit_roots is not None:
        has_explicit_allowlist = True
        raw_allow.extend(explicit_roots)
    env_roots = os.environ.get('TT_DETAIL_ROOTS', '').strip()
    if env_roots:
        has_explicit_allowlist = True
        raw_allow.extend(p.strip() for p in env_roots.split(os.pathsep) if p.strip())

    sandbox = os.environ.get('TT_TEST_SANDBOX') == '1'
    explicit_cfg = bool(os.environ.get('TT_FACTORY_CONFIG', '').strip())
    if explicit_roots is None and (not sandbox or explicit_cfg):
        with contextlib.suppress(OSError, ValueError, RuntimeError, TypeError, AttributeError, ImportError):
            from .. import config as cfg_mod
            cfg = cfg_mod.load_config()
            if cfg.detail_roots:
                has_explicit_allowlist = True
                raw_allow.extend(cfg.detail_roots)
            if project:
                p_cfg = cfg.project_config(project)
                if p_cfg and p_cfg.local_path:
                    raw_proj.append(Path(p_cfg.local_path).expanduser())
    if explicit_roots is None and not sandbox and project:
        with contextlib.suppress(OSError, ValueError, RuntimeError, TypeError, AttributeError, ImportError):
            from . import projects as projects_mod
            repos = projects_mod.repositories()
            bound = repos.get(project)
            if isinstance(bound, dict):
                bound = bound.get('path')
            if isinstance(bound, str) and bound.strip():
                raw_proj.append(Path(bound).expanduser())

    def _norm_dirs(items):
        out, seen = [], set()
        for item in items:
            try:
                p = Path(item).expanduser()
                rp = os.path.realpath(str(p))
            except (OSError, TypeError, ValueError):
                continue
            if not rp or rp == os.sep or rp in seen:
                continue
            if os.path.isdir(rp):
                seen.add(rp)
                out.append(rp)
        return out

    proj_norm = _norm_dirs(raw_proj)
    if has_explicit_allowlist:
        return _norm_dirs(raw_allow), proj_norm
    return proj_norm, proj_norm


def _scrub_line_secrets(line):
    """Delegate to the shared single-pass O(N) scrubber in ``sense.scrub_line``."""
    return sense_module.scrub_line(line)


def _scrub_short_field(value, limit):
    """Scrub secrets and home paths on a bounded short string (JSON metadata/options)."""
    return _clean_block(value, limit)


def _scrub_preview_text(text, limit=MAX_PREVIEW_CHARS):
    """Scrub secrets, sensitive tokens, control chars and user home paths from file preview text in one pass.

    Full-line O(N) scrubbing runs before line length bounding so cross-boundary URIs or signed URLs are never
    sliced in half before redaction.
    """
    if not isinstance(text, str):
        return '', False
    out = []
    total = 0
    truncated = False
    for raw_line in text.replace('\r\n', '\n').replace('\r', '\n').splitlines():
        if raw_line.isascii():
            clean_full = raw_line.translate(_ASCII_PREVIEW_CTRL_TABLE)
        else:
            clean_full = ''.join(' ' if (_is_control(ch, '\t')) else ch for ch in raw_line)
        clean_full = _scrub_line_secrets(clean_full)
        line_long = len(clean_full) > MAX_SCRUB_LINE_CHARS
        clean_line = clean_full[:MAX_SCRUB_LINE_CHARS] if line_long else clean_full
        if _has_scan_issues(clean_line):
            clean_line = '[redacted sensitive line]'
        elif line_long:
            clean_line = clean_line.rstrip() + ' …[long line omitted]'
            truncated = True
        if total + len(clean_line) + 1 > limit:
            remaining = max(0, limit - total)
            if remaining > 0:
                out.append(clean_line[:remaining].rstrip())
            truncated = True
            break
        out.append(clean_line)
        total += len(clean_line) + 1
    return '\n'.join(out).strip(), truncated


def _parse_detail_json(raw_text):
    """Parse bounded JSON decision file directly and scrub each extracted field without quadratic full-line scanning."""
    try:
        data = json.loads(raw_text)
    except ValueError:
        return {'background': '', 'question': '', 'options': []}
    if not isinstance(data, dict):
        return {'background': '', 'question': '', 'options': []}
    background = _scrub_short_field(data.get('background') or data.get('context') or data.get('summary'), MAX_CONTEXT_CHARS)
    question = _scrub_short_field(data.get('question') or data.get('prompt'), MAX_QUESTION_CHARS)
    advice = _scrub_short_field(data.get('recommended') or data.get('advice'), 160)
    raw_opts = _normalize_card_options(data.get('options') or data.get('choices'), advice=advice)
    options = []
    for opt in raw_opts:
        label = _scrub_short_field(opt.get('label'), 160)
        if not label:
            continue
        detail = _scrub_short_field(opt.get('detail'), MAX_OPTION_DETAIL_CHARS)
        clean_opt = {'label': label, 'detail': detail, 'recommended': bool(opt.get('recommended'))}
        if opt.get('group'):
            clean_opt['group'] = _scrub_short_field(opt['group'], 240)
        if 'group_index' in opt:
            clean_opt['group_index'] = opt['group_index']
        options.append(clean_opt)
    return {'background': background, 'question': question, 'options': options}


def _parse_detail_content(text, suffix, filename='', source_key=''):
    """Extract optional plain-language background, question and choices from a whitelisted preview file."""
    # Contract/spec/brief documents are informational references, not clickable choice cards.
    is_non_choice_source = (
        str(source_key or '').strip().lower() in _NON_CHOICE_REF_KEYS
        or (bool(_NON_CHOICE_FILENAME_RE.search(filename or '')) and not bool(_CHOICE_FILENAME_RE.search(filename or '')))
    )
    if suffix == '.json':
        parsed = _parse_detail_json(text)
        if is_non_choice_source:
            parsed['options'] = []
        return parsed

    bg_lines = []
    q_lines = []
    options = []
    allow_options = not is_non_choice_source
    active_section = None
    in_options_section = False
    options_section_closed = False
    candidate_opts = []
    _bg_prefixes = ('【專案與背景】', '【背景】', '【目前狀況】', '【前情脈絡】')
    _q_prefixes = ('【卡在哪一題】', '【問題】', '【需要你拍板】')
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            if active_section == 'background' and bg_lines and bg_lines[-1] != '':
                bg_lines.append('')
            elif active_section == 'question' and q_lines and q_lines[-1] != '':
                q_lines.append('')
            continue
        if line.startswith(_bg_prefixes):
            if in_options_section:
                in_options_section = False
                options_section_closed = True
            active_section = 'background'
            val = line.split('】', 1)[1].strip()
            if val:
                bg_lines.append(val)
            continue
        if line.startswith(_q_prefixes):
            if in_options_section:
                in_options_section = False
                options_section_closed = True
            active_section = 'question'
            val = line.split('】', 1)[1].strip()
            if val:
                q_lines.append(val)
            continue
        if _MD_HEADING_RE.match(line):
            active_section = None
            if in_options_section:
                in_options_section = False
                options_section_closed = True
            bg_m = _BG_SECTION_HEADING_RE.match(line)
            if bg_m:
                active_section = 'background'
                val = (bg_m.group(1) or '').strip()
                if val:
                    bg_lines.append(val)
                continue
            q_m = _Q_SECTION_HEADING_RE.match(line)
            if q_m:
                active_section = 'question'
                val = (q_m.group(1) or '').strip()
                if val:
                    q_lines.append(val)
                continue
            if allow_options and not options_section_closed and _CHOICE_SECTION_HEADING_RE.match(line):
                in_options_section = True
                active_section = 'options'
            continue
        if active_section == 'background':
            bg_lines.append(line)
            continue
        if active_section == 'question':
            q_lines.append(line)
            continue
        if not in_options_section:
            continue
        m = _CHOICE_LINE_RE.match(line)
        if m:
            raw_label = m.group('label_b') or m.group('label_p') or m.group('label_k') or ''
            label = _clean(raw_label, 120)
            detail = _clean_block(m.group('detail'), MAX_OPTION_DETAIL_CHARS)
            rec = bool(m.group('rec_b') or m.group('rec_p') or m.group('rec_mid'))
            if (
                label
                and not label.startswith('【')
                and not label.lower().startswith(('http', 'https'))
                and len(label) <= 48
                and len(candidate_opts) < MAX_OPTIONS
            ):
                candidate_opts.append({'label': label, 'detail': detail, 'recommended': rec})
    # Only promote parsed markdown options when there are at least 2 distinct choices inside the options section
    if len(candidate_opts) >= 2:
        options = candidate_opts
    background = _clean_block('\n'.join(bg_lines), MAX_CONTEXT_CHARS)
    question = _clean_block('\n'.join(q_lines), MAX_QUESTION_CHARS)
    return {'background': background, 'question': question, 'options': options}


def _safe_ref_label(raw_ref):
    """Display-safe reference string with secrets, home paths and control characters scrubbed."""
    cleaned = _plain_line(raw_ref)
    cleaned = _scrub_line_secrets(cleaned)
    return cleaned[:160]


def _resolve_and_read_detail_file(raw_ref, project='', explicit_roots=None, source_key=''):
    """Safely resolve and read a whitelisted reference file or directory.

    Enforces ``realpath`` containment within configured allowed roots, rejects ``..``,
    symlink escapes, sensitive filenames, non-regular files, unsupported extensions,
    and oversized files, and scrubs secrets/home paths before returning.
    Returns ``(preview_dict_or_None, ref_info_dict)``.
    """
    ref_str = str(raw_ref or '').strip()
    safe_label = _safe_ref_label(ref_str)
    if not ref_str or '\x00' in ref_str or any(_is_control(ch) for ch in ref_str):
        return None, {'ref': safe_label, 'status': 'blocked'}
    if '..' in ref_str.replace('\\', '/').split('/') or '\\' in ref_str:
        return None, {'ref': safe_label, 'status': 'blocked'}

    allowed_roots, anchor_roots = _allowed_detail_roots(project, explicit_roots=explicit_roots)
    if not allowed_roots:
        return None, {'ref': safe_label, 'status': 'unconfigured_root'}

    is_abs = os.path.isabs(os.path.expanduser(ref_str))
    matched_root = None
    real_target = None
    saw_outside = False
    if is_abs:
        exp = os.path.expanduser(ref_str)
        try:
            rp = os.path.realpath(exp)
        except (OSError, ValueError):
            rp = ''
        root = _containing_root(rp, allowed_roots) if rp else None
        if root is None:
            return None, {'ref': safe_label, 'status': 'blocked'}
        if os.path.exists(rp):
            matched_root = root
            real_target = rp
    else:
        search_bases = anchor_roots if anchor_roots else allowed_roots
        for base in search_bases:
            cand = os.path.join(base, ref_str)
            try:
                rp = os.path.realpath(cand)
            except (OSError, ValueError):
                continue
            root = _containing_root(rp, allowed_roots)
            if root is None:
                saw_outside = True
                continue
            if os.path.exists(rp):
                matched_root = root
                real_target = rp
                break

    if real_target is None:
        return None, {'ref': safe_label, 'status': 'blocked' if saw_outside else 'not_found'}

    rel_from_root = os.path.relpath(real_target, matched_root)
    rel_parts = tuple(p for p in Path(rel_from_root).parts if p not in ('.', ''))
    if _is_sensitive_rel_parts(rel_parts):
        return None, {'ref': safe_label, 'status': 'blocked'}

    chosen_file = None
    chosen_rel = safe_label
    if os.path.isdir(real_target):
        try:
            entries = sorted(os.listdir(real_target))
        except OSError:
            return None, {'ref': safe_label, 'status': 'not_found'}
        if not entries:
            return None, {'ref': safe_label, 'status': 'empty_dir'}
        preferred = [name for name in _DIR_PREVIEW_CANDIDATES if name in entries]
        others = [name for name in entries if name not in preferred]
        for name in (preferred + others)[:20]:
            cand_path = os.path.join(real_target, name)
            try:
                rp_child = os.path.realpath(cand_path)
                if os.path.commonpath([matched_root, rp_child]) != matched_root:
                    continue
                st = os.stat(rp_child)
            except (OSError, ValueError):
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            child_rel = os.path.relpath(rp_child, matched_root)
            child_parts = tuple(p for p in Path(child_rel).parts if p not in ('.', ''))
            if _is_sensitive_rel_parts(child_parts):
                continue
            if Path(rp_child).suffix.lower() not in ALLOWED_PREVIEW_EXTS:
                continue
            chosen_file = rp_child
            chosen_rel = f'{safe_label.rstrip("/")}/{name}' if not is_abs else child_rel
            break
        if chosen_file is None:
            return None, {'ref': safe_label, 'status': 'empty_dir'}
    else:
        chosen_file = real_target
        chosen_rel = rel_from_root if is_abs else safe_label

    try:
        st = os.stat(chosen_file)
    except OSError:
        return None, {'ref': safe_label, 'status': 'not_found'}
    if not stat.S_ISREG(st.st_mode):
        return None, {'ref': safe_label, 'status': 'blocked'}
    suffix = Path(chosen_file).suffix.lower()
    if suffix not in ALLOWED_PREVIEW_EXTS:
        return None, {'ref': safe_label, 'status': 'blocked'}
    if st.st_size > MAX_PREVIEW_BYTES:
        return None, {'ref': _safe_ref_label(chosen_rel), 'status': 'too_large'}

    try:
        with open(chosen_file, 'r', encoding='utf-8', errors='replace') as fh:
            raw_content = fh.read(MAX_PREVIEW_BYTES + 1)
    except OSError:
        return None, {'ref': safe_label, 'status': 'not_found'}
    if len(raw_content.encode('utf-8', errors='ignore')) > MAX_PREVIEW_BYTES:
        return None, {'ref': _safe_ref_label(chosen_rel), 'status': 'too_large'}
    if _PEM_MARKER_RE.search(raw_content):
        return None, {'ref': _safe_ref_label(chosen_rel), 'status': 'blocked'}

    if suffix == '.json':
        parsed = _parse_detail_content(raw_content, suffix, filename=Path(chosen_file).name, source_key=source_key)
        content, truncated = _scrub_preview_text(raw_content, limit=MAX_PREVIEW_CHARS)
    else:
        # Single-pass scrub (long lines bounded before regex scanning), then slice for display
        full_scrubbed, was_long = _scrub_preview_text(raw_content, limit=MAX_PREVIEW_BYTES)
        parsed = _parse_detail_content(full_scrubbed, suffix, filename=Path(chosen_file).name, source_key=source_key)
        if len(full_scrubbed) > MAX_PREVIEW_CHARS:
            content = full_scrubbed[:MAX_PREVIEW_CHARS].rstrip()
            truncated = True
        else:
            content = full_scrubbed
            truncated = was_long
    preview = {
        'ref': _safe_ref_label(chosen_rel),
        'title': Path(chosen_file).name,
        'content': content,
        'truncated': truncated,
        'parsed_background': parsed['background'],
        'parsed_question': parsed['question'],
        'parsed_options': parsed['options'],
    }
    return preview, {'ref': preview['ref'], 'status': 'ok'}


# ---------------------------------------------------------------- source A: runner items

def _normalize_options(decisions):
    """Flatten ``question.decisions[].replies[]`` to one option list; ``group`` names the sub-question."""
    options = []
    if not isinstance(decisions, list):
        return options
    multi = sum(1 for d in decisions if isinstance(d, dict) and isinstance(d.get('replies'), list) and d['replies']) > 1
    for index, decision in enumerate(decisions):
        if not isinstance(decision, dict) or not isinstance(decision.get('replies'), list):
            continue
        group = _clean(decision.get('question'), 240) if multi else ''
        for reply in decision['replies']:
            if not isinstance(reply, dict):
                continue
            label = _clean(reply.get('label'), 160)
            if not label or len(options) >= MAX_OPTIONS:
                continue
            option = dict(label=label, detail=_clean_block(reply.get('detail'), MAX_OPTION_DETAIL_CHARS), recommended=reply.get('recommended') is True)
            if multi:
                option.update(group=group, group_index=index)
            options.append(option)
    return options


def item_ask_id(number, server=''):
    """``runner_item:<n>`` on this machine's runner; ``runner_item:<n>@<server>`` on a paired one, whose items
    are numbered on their own and would otherwise collide with the local ones."""
    return f'runner_item:{number}@{server}' if server else f'runner_item:{number}'


def _strip_trailing_options_block(text, options):
    """Trim trailing option-list paragraphs from question prose ONLY when every line strictly matches ``options``.

    Never strips when ``len(options) >= MAX_OPTIONS`` (some options may have been truncated at the cap),
    and preserves any paragraph containing even a single non-option line (such as risk warnings or notes).
    """
    if not text or not options or len(options) >= MAX_OPTIONS:
        return text
    labels = sorted(
        {str(o.get('label') or '').strip() for o in options if isinstance(o, dict) and str(o.get('label') or '').strip()},
        key=len,
        reverse=True,
    )
    groups = {str(o.get('group') or '').strip() for o in options if isinstance(o, dict) and str(o.get('group') or '').strip()}
    if not labels:
        return text
    lines = text.splitlines()
    paras = []
    cur = []
    for ln in lines:
        if ln.strip():
            cur.append(ln)
        elif cur:
            paras.append(cur)
            cur = []
    if cur:
        paras.append(cur)
    if len(paras) <= 1:
        return text

    def _matches_option_bullet(stripped):
        m = _OPT_BULLET_LINE_RE.match(stripped)
        if not m:
            return False
        body = stripped[m.end():].strip()
        if body.startswith('**'):
            end_bold = body.find('**', 2)
            if end_bold > 2:
                body = body[2:end_bold].strip() + body[end_bold + 2:]
        for lbl in labels:
            if body.startswith(lbl):
                tail = body[len(lbl):]
                if not tail or _OPT_REC_TAG_RE.match(tail):
                    return True
        return False

    def _matches_group_heading(stripped):
        if not groups:
            return False
        cand = _OPT_NUM_PREFIX_RE.sub('', stripped).strip()
        if cand.startswith('**') and cand.endswith('**') and len(cand) > 4:
            cand = cand[2:-2].strip()
        return cand in groups

    def _is_dup_option_para(para):
        saw_opt_bullet = False
        for raw_ln in para:
            stripped = raw_ln.strip()
            if _matches_option_bullet(stripped):
                saw_opt_bullet = True
                continue
            if _matches_group_heading(stripped):
                continue
            return False
        return saw_opt_bullet

    while len(paras) > 1 and _is_dup_option_para(paras[-1]):
        paras.pop()
    return '\n\n'.join('\n'.join(p) for p in paras).strip()


def _extract_recommendation_from_prose(text, options=None):
    """Extract plain-language recommendation prose from structured ``【推薦...】`` / ``【建議...】`` sections."""
    if not isinstance(text, str) or not text:
        return ''
    lines = []
    collecting = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            if collecting and lines and lines[-1] != '':
                lines.append('')
            continue
        if line.startswith(('【推薦', '【建議')):
            collecting = True
            body = line.split('】', 1)[1].strip() if '】' in line else line
            if body:
                lines.append(body)
            continue
        if collecting:
            if line.startswith('【') or _MD_HEADING_RE.match(line):
                collecting = False
                continue
            lines.append(line)
    if not lines:
        return ''
    joined = '\n'.join(lines).strip()
    if options:
        joined = _strip_trailing_options_block(joined, options)
    return _clean_block(joined, 1200)


def _item_ask(item, bot, now):
    bot_name, server = bot['name'], bot.get('server') or ''
    if not isinstance(item, dict):
        return None
    number = item.get('number')
    if isinstance(number, bool) or not isinstance(number, int) or not (1 <= number <= MAX_ITEM_NUMBER):
        return None
    owner = item.get('owner') if isinstance(item.get('owner'), dict) else {}
    name = owner.get('name') if isinstance(owner.get('name'), str) and BOT_NAME_RE.fullmatch(owner['name']) else bot_name
    question = item.get('question') if isinstance(item.get('question'), dict) else {}
    decisions = question.get('decisions') if isinstance(question.get('decisions'), list) else []
    text = _clean_block(question.get('text'), MAX_QUESTION_CHARS)
    full_text = _clean_block(question.get('text'), MAX_FULL_TEXT_CHARS)
    gist = _clean_block(question.get('gist'), MAX_CONTEXT_CHARS)
    desc = _clean_block(item.get('description'), MAX_CONTEXT_CHARS)
    done_means = _clean_block(item.get('doneMeans'), MAX_CONTEXT_CHARS)
    first_q = next((_clean_block(d.get('question'), MAX_CONTEXT_CHARS) for d in decisions if isinstance(d, dict) and d.get('question')), '')
    snoozed_until = _epoch_seconds(item.get('snoozedUntil'))
    event_id = _clean(question.get('eventId'), 64)
    version = item.get('version') if isinstance(item.get('version'), int) and not isinstance(item.get('version'), bool) else None
    updated_at = _epoch_seconds(item.get('updatedAt')) or _epoch_seconds(item.get('lastActivityAt'))
    options = _normalize_options(decisions)
    context = gist or _clean_block(item.get('description'), MAX_CONTEXT_CHARS)
    q_text = text or first_q or gist or _clean(item.get('title'), 200)
    bg_parts = []
    if gist:
        bg_parts.append(gist)
    if desc and desc not in bg_parts and (not gist or desc not in gist):
        bg_parts.append(desc)
    if done_means and done_means not in bg_parts:
        bg_parts.append(f'完成條件：{done_means}')
    background = _clean_block('\n\n'.join(bg_parts), MAX_CONTEXT_CHARS)
    rec_reason = (
        _clean_block(question.get('recommendation_reason') or question.get('recommendationReason'), 1200)
        or _extract_recommendation_from_prose(full_text, options=options)
    )
    detail_q_text = _strip_trailing_options_block(full_text, options) if full_text else ''
    detail_sections = []
    if desc and desc != context and desc != q_text:
        detail_sections.append({'label': '項目背景', 'text': desc})
    if done_means:
        detail_sections.append({'label': '完成條件', 'text': done_means})
    if detail_q_text and (len(full_text) > 260 or '\n' in full_text):
        detail_sections.append({'label': '完整提問內容', 'text': detail_q_text})
    tech_details = [{'key': 'bot', 'value': name}, {'key': 'item', 'value': f'#{number}'}]
    if server:
        tech_details.append({'key': 'server', 'value': server})
    if event_id:
        tech_details.append({'key': 'event_id', 'value': event_id})
    if version is not None:
        tech_details.append({'key': 'version', 'value': str(version)})
    bot_paused = bot.get('paused') is True
    return dict(
        ask_id=item_ask_id(number, server), kind='runner_item', source='runner_item', bot_name=name,
        item_number=number, gate_id=None, task_id=None, project='',
        project_label='', task_title='', original_demand=None,
        title=_clean(item.get('title'), 200) or f'#{number}',
        context=context,
        background=background,
        question=q_text,
        recommendation_reason=rec_reason,
        options=options,
        detail_sections=detail_sections[:MAX_DETAIL_SECTIONS],
        detail_preview=None,
        detail_ref=None,
        tech_details=tech_details,
        updated_at=updated_at, waiting_since=updated_at,
        can_answer=not bot_paused, snoozed=snoozed_until > now, event_id=event_id, item_version=version,
        server=server, bot_paused=bot_paused,
        linked_task_ids=[],
    )


def _environment_args(server):
    """``--environment <server>`` for a bot that lives on a paired runner server; nothing for a local one."""
    return ['--environment', server] if server else []


def _fetch_bot_items(runner, bot, deadline, now):
    ok, data, err = _run_json(
        runner,
        ['bot', 'item', 'list', '--bot', bot['name'], '--status', 'needs-you',
         *_environment_args(bot.get('server')), '--json'],
        deadline=deadline)
    if not ok:
        return False, [], err or 'unavailable'
    body = _result(data)
    items = body.get('items') if isinstance(body, dict) else body
    asks = []
    for item in (items if isinstance(items, list) else [])[:MAX_ITEMS_PER_BOT]:
        ask = _item_ask(item, bot, now)
        if ask:
            asks.append(ask)
    return True, asks, ''


def _listable_bots(bots):
    """Bots worth one item query each, as ``{name, paused, server}``.

    A paused bot stays in: what it asked before it was paused still waits on the owner (its asks are marked
    ``bot_paused`` and kept out of the count). A bot on a paired server is queried through that server. A name
    that fails the whitelist never reaches an argv.
    """
    out, seen = [], set()
    for bot in bots if isinstance(bots, list) else []:
        if not isinstance(bot, dict):
            continue
        name = bot.get('name')
        if not isinstance(name, str) or not BOT_NAME_RE.fullmatch(name):
            continue
        server = bot.get('server')
        server = server.get('name') if isinstance(server, dict) else None
        if server is not None and (not isinstance(server, str) or not SERVER_NAME_RE.fullmatch(server)):
            continue
        if (name, server) in seen:
            continue
        seen.add((name, server))
        out.append({'name': name, 'paused': bot.get('paused') is True, 'server': server or ''})
    return out


# ---------------------------------------------------------------- source C: runner workers parked on a prompt

def harness_family(name):
    """One spelling per coding tool, so a runner's ``antigravity`` and a hook's ``gemini`` compare equal."""
    key = str(name or '').strip().lower()
    return _HARNESS_FAMILY.get(key, key)


def _worker_waits(rows, now):
    """(waiting-worker asks, pane refs the runner looked at and found working) from one ``worktree ps`` page.

    An agent waits when the runner says so: its state is ``blocked`` / ``waiting`` in a session the runner still
    holds (a live terminal, or a chat the runner hosts itself), or its ``agentWait`` verdict names a prompt.
    ``agentWait: null`` means the runner looked and found none; a missing ``agentWait`` means it never looked,
    which proves nothing either way. A last state left behind by a terminal that is gone is not a wait.
    """
    asks, cleared, seen = [], {}, set()
    for row in (rows if isinstance(rows, list) else [])[:MAX_WORKER_ROWS]:
        if not isinstance(row, dict) or row.get('isArchived') is True:
            continue
        path = row.get('path') if isinstance(row.get('path'), str) else ''
        worktree = _clean(row.get('displayName'), 128) or _clean(Path(path).name if path else '', 128)
        repo = _clean(row.get('repo'), 64)
        bot = row.get('bot') if isinstance(row.get('bot'), str) and BOT_NAME_RE.fullmatch(row['bot']) else ''
        for agent in row.get('agents') if isinstance(row.get('agents'), list) else []:
            if not isinstance(agent, dict):
                continue
            pane = hook_ping.pane_ref(agent.get('paneKey') if isinstance(agent.get('paneKey'), str) else '')
            observation = agent.get('observation')
            nested = observation.get('agentWait', False) if isinstance(observation, dict) else False
            verdict = agent.get('agentWait', nested)  # False: never evaluated
            terminal = agent.get('address') if isinstance(agent.get('address'), str) else ''
            state = str(agent.get('state') or '').lower()
            live = agent.get('hasLivePty') is True
            held = live or agent.get('structuredHostOwned') is True
            explicit = (isinstance(verdict, dict) and bool(verdict)
                        and (held or agent.get('hasLivePty') is not False))
            if not (explicit or (state in _WAITING_STATES and held)):
                if verdict is None and held:
                    for ref in (pane, hook_ping.pane_ref(terminal)):
                        if ref:
                            cleared[ref] = now
                continue
            if not pane or pane in seen or len(asks) >= MAX_WORKER_WAITS:
                continue
            seen.add(pane)
            reason = _clean(verdict.get('reason'), 64) if isinstance(verdict, dict) else ''
            evidence = _clean(verdict.get('source'), 24) if isinstance(verdict, dict) else 'state'
            harness = _clean(agent.get('agentType'), 32)
            tool = hook_ping._clean_tool_name(agent.get('toolName') if isinstance(agent.get('toolName'), str) else '')
            since = _epoch_seconds(verdict.get('since')) if isinstance(verdict, dict) else 0
            since = since or _epoch_seconds(agent.get('stateStartedAt')) or _epoch_seconds(agent.get('updatedAt'))
            question = hook_ping.is_question_tool(tool) or 'question' in reason.lower() or (state == 'waiting' and not reason)
            wait_kind = 'question' if question else 'permission'
            asks.append({
                'ask_id': f'runner_worker:{hashlib.sha256(pane.encode()).hexdigest()[:16]}', 'kind': 'runner_worker',
                'source': 'runner_worker', 'bot_name': bot, 'item_number': None, 'gate_id': None, 'task_id': None, 'project': '',
                'project_label': '', 'task_title': '', 'original_demand': None,
                'title': _clean(agent.get('taskTitle') or agent.get('conversationName'), 200) or worktree or harness,
                'context': ' · '.join(b for b in (_WAIT_KIND_ZH[wait_kind], f'工具 {tool}' if tool else '', reason) if b),
                'background': '', 'recommendation_reason': '',
                'question': _clean_block(agent.get('lastAssistantMessage'), MAX_QUESTION_CHARS),
                'options': [], 'updated_at': _epoch_seconds(agent.get('updatedAt')) or since, 'waiting_since': since,
                'can_answer': False, 'snoozed': False, 'event_id': '', 'item_version': None,
                'harness': harness, 'worktree': worktree, 'repo': repo, 'wait_kind': wait_kind, 'tool': tool, 'evidence': evidence,
                'terminal': terminal if TERMINAL_RE.fullmatch(terminal) else '',
                'host': _clean(row.get('hostId'), 64), 'pane': pane,
                'linked_task_ids': [],
            })
    return asks, cleared


def _fetch_worker_waits(runner, deadline, now):
    """Source C, or (False, [], {}, err) when the runner cannot list its workers as JSON."""
    ok, data, err = _run_json(
        runner, ['worktree', 'ps', '--agent-wait', '--since', WORKER_WINDOW, '--limit', str(MAX_WORKER_ROWS), '--json'],
        deadline=deadline)
    if not ok:
        return False, [], {}, err or 'unavailable'
    body = _result(data)
    rows = body.get('worktrees') if isinstance(body, dict) else body
    if not isinstance(rows, list):
        return False, [], {}, 'invalid_output'
    asks, cleared = _worker_waits(rows, now)
    return True, asks, cleared, ''


# ---------------------------------------------------------------- source B: decision gates

def _gate_option(raw):
    if isinstance(raw, str):
        label = _clean(raw, 160)
        return dict(label=label, detail='', recommended=False) if label else None
    if isinstance(raw, dict):
        label = _clean(raw.get('label') or raw.get('value') or raw.get('id') or raw.get('title'), 160)
        if not label:
            return None
        return dict(label=label, detail=_clean_block(raw.get('detail') or raw.get('description'), MAX_OPTION_DETAIL_CHARS),
                    recommended=raw.get('recommended') is True)
    return None


def _gate_ask(gate):
    if not isinstance(gate, dict):
        return None
    gate_id = gate.get('id') if isinstance(gate.get('id'), str) else gate.get('gateId')
    if not isinstance(gate_id, str) or not GATE_ID_RE.fullmatch(gate_id) or gate_id.startswith('-'):
        return None
    status = str(gate.get('status') or 'pending').strip().lower()
    if status in _CLOSED_GATE_STATES or gate.get('resolution') or gate.get('resolvedAt'):
        return None
    prompt = _clean_block(gate.get('prompt') if isinstance(gate.get('prompt'), str) else gate.get('question'), MAX_QUESTION_CHARS)
    owner = gate.get('owner')
    owner_name = owner.get('name') if isinstance(owner, dict) else owner
    bot = owner_name if isinstance(owner_name, str) and BOT_NAME_RE.fullmatch(owner_name) else ''
    task_ref = _clean(gate.get('taskId') or gate.get('task_id'), 96)
    options = [o for o in (_gate_option(x) for x in (gate.get('options') if isinstance(gate.get('options'), list) else []))
               if o][:MAX_OPTIONS]
    gate_at = _epoch_seconds(gate.get('updatedAt') or gate.get('createdAt'))
    gate_ctx = _clean_block(gate.get('context') or gate.get('reason'), MAX_CONTEXT_CHARS)
    rec_reason = (
        _clean_block(gate.get('recommendation_reason') or gate.get('recommendationReason') or gate.get('advice'), 1200)
        or _extract_recommendation_from_prose(prompt, options=options)
    )
    tech_details = [{'key': 'gate_id', 'value': gate_id}]
    if task_ref:
        tech_details.append({'key': 'task', 'value': task_ref})
    if bot:
        tech_details.append({'key': 'bot', 'value': bot})
    detail_sections = []
    if prompt and (len(prompt) > 260 or '\n' in prompt):
        detail_sections.append({'label': '完整關卡說明', 'text': prompt})
    return dict(
        ask_id=f'runner_gate:{gate_id}', kind='runner_gate', source='runner_gate', bot_name=bot, item_number=None,
        gate_id=gate_id, task_id=None, project='',
        project_label='', task_title='', original_demand=None,
        title=_clean(gate.get('title') or gate.get('subject'), 200) or (f'決策關卡 {task_ref}' if task_ref else '決策關卡'),
        context=gate_ctx or (f'任務 {task_ref}' if task_ref else ''),
        background=gate_ctx,
        question=prompt or '等待裁決',
        recommendation_reason=rec_reason,
        options=options,
        detail_sections=detail_sections,
        detail_preview=None,
        detail_ref=None,
        tech_details=tech_details,
        updated_at=gate_at, waiting_since=_epoch_seconds(gate.get('createdAt')) or gate_at,
        can_answer=True, snoozed=False, event_id='', item_version=None, runner_task_id=task_ref,
        linked_task_ids=[],
    )


def _fetch_gates(runner, deadline):
    """Pending gates -> (available, asks, status, err).

    ``status`` is ``'ok'``, ``'not_applicable'`` (e.g. ``run_required`` outside an active run),
    or ``'unavailable'`` when the command actually failed or timed out.
    """
    ok, data, err = _run_json(runner, ['orchestration', 'gate-list', '--json'], deadline=deadline)
    if not ok:
        err_code = ''
        if isinstance(data, dict) and isinstance(data.get('error'), dict):
            err_code = str(data['error'].get('code') or '').strip().lower()
        if err_code in _NON_RUN_GATE_CODES or any(code in err.lower() for code in _NON_RUN_GATE_CODES):
            return False, [], 'not_applicable', ''
        return False, [], 'unavailable', err or 'unavailable'
    body = _result(data)
    gates = body.get('gates') if isinstance(body, dict) else body
    asks = [a for a in (_gate_ask(g) for g in (gates if isinstance(gates, list) else [])[:MAX_GATES]) if a]
    return True, asks, 'ok', ''


def _fetch_runner_asks(runner, now):
    """Sources A + B + C under one deadline. ``runner_available`` follows the bot list alone."""
    deadline = time.monotonic() + LIST_BUDGET_SEC
    info = {
        'runner_configured': True,
        'runner_available': False, 'gates_available': False, 'gates_status': 'unavailable',
        'workers_available': False, 'partial': False,
        'bots_queried': 0, 'cleared_panes': {}, 'source_issues': [],
    }

    def add_issue(source, label, reason):
        if len(info['source_issues']) < MAX_SOURCE_ISSUES:
            info['source_issues'].append({
                'source': source,
                'label': _clean(label, 80),
                'reason': _clean(reason or 'unavailable', 140),
            })

    pool = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix='tt-blocked-asks')
    try:
        gate_future = pool.submit(_fetch_gates, runner, deadline)
        worker_future = pool.submit(_fetch_worker_waits, runner, deadline, now)
        ok, data, bot_err = _run_json(runner, ['bot', 'list', '--json'], deadline=deadline)
        bots = []
        if ok:
            info['runner_available'] = True
            body = _result(data)
            # Active (non-paused) bots first so they never starve behind paused bots
            bots = sorted(_listable_bots(body.get('bots') if isinstance(body, dict) else body), key=lambda b: b['paused'])
            if len(bots) > MAX_BOTS:
                bots, info['partial'] = bots[:MAX_BOTS], True
                add_issue('runner_items', '執行器 Bot 清單', f'僅查詢前 {MAX_BOTS} 個 Bot')
        else:
            add_issue('runner_items', '執行器 Bot 清單', bot_err or 'unavailable')
        item_futures = [(bot, pool.submit(_fetch_bot_items, runner, bot, deadline, now)) for bot in bots]
        info['bots_queried'] = len(item_futures)
        wait_futures([gate_future, worker_future, *(f for _, f in item_futures)],
                     timeout=max(0.0, deadline - time.monotonic()) + 0.25)
        asks, seen_ids = [], set()
        for bot, future in item_futures:
            bot_label = f"{bot['name']}@{bot['server']}" if bot.get('server') else bot['name']
            if not future.done():
                info['partial'] = True
                add_issue('runner_items', f'Bot 提問 ({bot_label})', 'timeout')
                continue
            try:
                fine, rows, err = future.result()
            except Exception:
                fine, rows, err = False, [], 'unavailable'
            if not fine:
                info['partial'] = True
                add_issue('runner_items', f'Bot 提問 ({bot_label})', err)
            for ask in rows:
                if ask['ask_id'] not in seen_ids:
                    seen_ids.add(ask['ask_id'])
                    asks.append(ask)
        if gate_future.done():
            try:
                fine, rows, g_status, g_err = gate_future.result()
            except Exception:
                fine, rows, g_status, g_err = False, [], 'unavailable', 'unavailable'
            info['gates_available'] = bool(fine)
            info['gates_status'] = g_status
            if g_status == 'unavailable':
                add_issue('runner_gates', '執行器決策關卡', g_err)
            asks.extend(rows)
        else:
            info['gates_status'] = 'unavailable'
            add_issue('runner_gates', '執行器決策關卡', 'timeout')
        if worker_future.done() and not worker_future.cancelled() and worker_future.exception() is None:
            fine, rows, cleared, w_err = worker_future.result()
            info['workers_available'] = bool(fine)
            info['cleared_panes'] = cleared
            if not fine and info['runner_available']:
                add_issue('runner_workers', '執行器工作區', w_err)
            asks.extend(rows)
        elif info['runner_available']:
            add_issue('runner_workers', '執行器工作區', 'timeout')
        return asks, info
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


# ---------------------------------------------------------------- source E: local tasks

def _build_original_demand_map(db, rows, opt_tables):
    """Batch-load requirement / split-group context for ``rows`` in at most 2-3 bounded queries (zero N+1)."""
    if not rows:
        return {}
    task_ids = [r['id'] for r in rows]
    seed_rows = {r['id']: dict(r) for r in rows}
    cand_parents = set()
    cand_gids = set()
    split_projects = set()
    for r in rows:
        smeta = split_groups.parse_meta(r['handoff_ref'])
        pid = split_groups.clean_parent_id(smeta.get('parent'))
        gid = (smeta.get('group_id') or '').strip()
        if pid:
            cand_parents.add(pid)
            if r['project']:
                split_projects.add(r['project'])
        if gid:
            cand_gids.add(gid)
            if r['project']:
                split_projects.add(r['project'])
    if split_projects:
        sorted_projs = sorted(split_projects)
        ph = ','.join('?' * len(sorted_projs))
        for srow in db.execute(
            f"""SELECT id, project, title, state, sort_key, last_at, handoff_ref
                FROM task
                WHERE project IN ({ph}) AND handoff_ref IS NOT NULL
                  AND (handoff_ref LIKE '%parent=%' OR handoff_ref LIKE '%group_id=%')
                LIMIT 1000""",
            tuple(sorted_projs),
        ).fetchall():
            seed_rows.setdefault(srow['id'], dict(srow))
            smeta = split_groups.parse_meta(srow['handoff_ref'])
            sp = split_groups.clean_parent_id(smeta.get('parent'))
            if sp:
                cand_parents.add(sp)
            sgid = (smeta.get('group_id') or '').strip()
            if sgid:
                cand_gids.add(sgid)
    # Load ancestor rows BEFORE querying req_group_task so parent-bound formal groups propagate to split children.
    queried_missing = set()
    for _ in range(5):
        missing_ancestors = sorted((cand_parents | cand_gids) - set(seed_rows.keys()) - queried_missing)
        if not missing_ancestors:
            break
        queried_missing.update(missing_ancestors)
        for i in range(0, len(missing_ancestors), 500):
            chunk = missing_ancestors[i:i + 500]
            ph = ','.join('?' * len(chunk))
            for mrow in db.execute(
                f'SELECT id, project, title, state, sort_key, last_at, handoff_ref FROM task WHERE id IN ({ph})',
                tuple(chunk),
            ).fetchall():
                seed_rows.setdefault(mrow['id'], dict(mrow))
                ameta = split_groups.parse_meta(mrow['handoff_ref'])
                ap = split_groups.clean_parent_id(ameta.get('parent'))
                if ap:
                    cand_parents.add(ap)
                agid = (ameta.get('group_id') or '').strip()
                if agid:
                    cand_gids.add(agid)
    has_groups = {'req_group', 'req_group_task'} <= opt_tables
    if has_groups:
        gmap, formal_groups = store_module._load_formal_groups_for_ids(
            db, task_ids=sorted(seed_rows.keys()), group_ids=cand_gids,
        )
    else:
        gmap, formal_groups = {}, {}
    missing_ids = sorted(set(gmap.keys()) - set(seed_rows.keys()) - queried_missing)
    if missing_ids:
        for i in range(0, len(missing_ids), 500):
            chunk = missing_ids[i:i + 500]
            ph = ','.join('?' * len(chunk))
            for mrow in db.execute(
                f'SELECT id, project, title, state, sort_key, last_at, handoff_ref FROM task WHERE id IN ({ph})',
                tuple(chunk),
            ).fetchall():
                seed_rows.setdefault(mrow['id'], dict(mrow))
    req_index = split_groups.build_requirement_index(
        list(seed_rows.values()),
        formal_group_map=gmap,
        formal_groups=formal_groups,
        detail_ids=task_ids,
    )
    out = {}
    for tid in task_ids:
        req = req_index['detail_by_id'].get(tid)
        if not req:
            continue
        root_tid = _clean(req.get('root_task_id') or '', 128) or None
        out[tid] = {
            'id': _clean(req.get('id'), 96),
            'title': _clean(req.get('title'), 200),
            'source': _clean(req.get('source'), 24),
            'order_label': _clean(req.get('order_label'), 32),
            'completed_count': int(req.get('completed_count') or 0),
            'order_total': int(req.get('order_total') or 0),
            'original_quote': _scrub_short_field(req.get('original_quote') or '', 1200),
            'split_rationale': _scrub_short_field(req.get('split_rationale') or '', 600),
            'root_task_id': root_tid,
            'root_exists': bool(root_tid and root_tid in seed_rows),
        }
    return out


def _fetch_task_asks(db_path, owner_aliases, detail_roots=None):
    """Open, unpaused tasks that wait on the owner. Returns (asks, known project codes, answered, project_labels); never raises."""
    aliases = tuple(str(a).lower() for a in (owner_aliases or ()) if isinstance(a, str) and a) + ('needs-you', 'needs_you')
    marks = ','.join('?' * len(aliases))
    owner_wait = f"lower(coalesce(t.wait_for,'')) IN ({marks})" if aliases else '0'
    sql = f"""SELECT t.id, t.project, t.title, t.state, t.priority, t.sort_key, t.wait_for, t.next_action, t.last_action,
                     t.last_at, t.handoff_ref, t.segment, {owner_wait} AS owner_wait,
                     (SELECT count(*) FROM card c
                       WHERE c.task_id=t.id AND c.status='open'
                         AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you'))) AS open_cards,
                     (SELECT max(e.happened_at) FROM event e
                       WHERE e.task_id=t.id AND e.source='ui' AND e.kind=?) AS answered_at
              FROM task t
              WHERE t.state!='closed' AND t.paused=0
                AND (t.state IN ('decision','needs-you','needs_you','blocked') OR {owner_wait}
                     OR EXISTS (SELECT 1 FROM card c
                                 WHERE c.task_id=t.id AND c.status='open'
                                   AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you'))))
              ORDER BY t.priority, t.last_at DESC, t.id LIMIT ?"""
    args = (*aliases, OWNER_ANSWER_KIND, *aliases, MAX_TASK_ASKS)
    open_cards_by_task = {}
    project_labels = {}
    original_demand_by_task = {}
    try:
        with contextlib.closing(store_module.connection(db_path, True)) as db:
            db.execute('BEGIN')
            rows = db.execute(sql, args).fetchall()
            projects = [r[0] for r in db.execute(
                "SELECT DISTINCT project FROM task WHERE state!='closed' AND project!='' LIMIT 400").fetchall()]
            opt_tables = {r[0] for r in db.execute(
                "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('project','req_group','req_group_task')"
            ).fetchall()}
            if 'project' in opt_tables:
                for pr in db.execute('SELECT id, label FROM project LIMIT 500').fetchall():
                    if pr['id'] and pr['label']:
                        lbl = _clean(pr['label'], 80)
                        if lbl:
                            project_labels[str(pr['id'])] = lbl
            task_ids = [r['id'] for r in rows if r['open_cards']]
            if task_ids:
                ph = ','.join('?' * len(task_ids))
                card_rows = db.execute(
                    f"""SELECT c.id, c.task_id, c.action_scope, c.question, c.options, c.advice, c.reason, c.fallback, c.due_at, c.rev
                        FROM card c
                        JOIN task t ON t.id = c.task_id
                        WHERE c.status='open' AND c.task_id IN ({ph})
                          AND (c.action_scope!='decision' OR t.state IN ('decision','needs-you','needs_you'))
                        ORDER BY c.due_at ASC, c.id ASC""",
                    tuple(task_ids),
                ).fetchall()
                for c in card_rows:
                    open_cards_by_task.setdefault(c['task_id'], []).append(dict(c))
            original_demand_by_task = _build_original_demand_map(db, rows, opt_tables)
    except (sqlite3.Error, OSError):
        return [], [], 0, {}
    asks, answered = [], 0
    for r in rows:
        cards = open_cards_by_task.get(r['id'], [])
        if r['answered_at'] is not None and int(r['answered_at']) >= int(r['last_at'] or 0) and not cards:
            answered += 1  # the owner already replied to this state of the task and no open card remains
            continue
        meta = sense_module.parse_handoff_ref(r['handoff_ref'])
        item_ref = meta.get('item', '')
        item_number = int(item_ref) if item_ref.isdigit() and 1 <= int(item_ref) <= MAX_ITEM_NUMBER else None
        state = r['state']
        # The same rule as the overview's "等你決定": a decision, a wait on the owner, an open confirmation card.
        # A task that is only blocked can still be answered here, but it is not an approval and is not counted.
        if state in ('decision', 'needs-you', 'needs_you'):
            why, source = '等你拍板', 'tt_decision'
        elif r['owner_wait']:
            why, source = '等你回覆', 'tt_owner_wait'
        elif r['open_cards']:
            why, source = '有確認卡等你回覆', 'tt_owner_wait'
        else:
            why, source = '流程卡住', 'tt_blocked'
        if state == 'review' and source != 'tt_blocked':
            why, source = '審查完成，等你核准', 'tt_review'

        project = _clean(r['project'], 64)
        project_label = project_labels.get(project) or project
        task_title = _clean(r['title'], 200) or r['id']
        wait_for = _clean(r['wait_for'], 200)
        next_action = _clean_block(r['next_action'], MAX_CONTEXT_CHARS)
        prose_last, kv_last, last_refs = _split_machine_kv(r['last_action'])
        clean_prose_last = _clean_block(prose_last, MAX_CONTEXT_CHARS)

        # Collect open card details (options, question, background, recommendation, fallback)
        primary_card = next((c for c in cards if c.get('action_scope') == 'decision'), cards[0] if cards else None)
        options = []
        card_question = ''
        card_reason = ''
        card_advice = ''
        card_fallback = ''
        if primary_card:
            card_question = _clean_block(primary_card.get('question'), MAX_QUESTION_CHARS)
            card_reason = _clean_block(primary_card.get('reason'), MAX_CONTEXT_CHARS)
            card_advice = _clean_block(primary_card.get('advice'), 400)
            card_fallback = _clean_block(primary_card.get('fallback'), 400)
            options = _normalize_card_options(primary_card.get('options'), advice=_clean(primary_card.get('advice'), 160))

        # Resolve safe reference file preview from handoff_ref or machine key=value tokens
        ref_candidates = []
        seen_refs = set()
        for k in _REF_META_KEYS:
            val = meta.get(k) or last_refs.get(k)
            if val and val not in seen_refs:
                seen_refs.add(val)
                ref_candidates.append((k, val))
        detail_preview = None
        detail_ref = None
        for ref_key, raw_ref in ref_candidates[:2]:
            preview, ref_info = _resolve_and_read_detail_file(
                raw_ref, project=project, explicit_roots=detail_roots, source_key=ref_key,
            )
            if preview is not None:
                detail_preview = {
                    'ref': preview['ref'],
                    'title': preview['title'],
                    'content': preview['content'],
                    'truncated': preview['truncated'],
                }
                detail_ref = ref_info
                if not options and preview['parsed_options']:
                    options = preview['parsed_options']
                if not card_reason and preview['parsed_background']:
                    card_reason = preview['parsed_background']
                if not card_question and preview['parsed_question']:
                    card_question = preview['parsed_question']
                break
            if detail_ref is None:
                detail_ref = ref_info

        question = card_question or next_action or wait_for or why
        # Main context stays plain-language: never dump raw machine key=value strings onto the primary surface
        reason_units = _prose_units_set(card_reason)
        norm_prose_last = _norm_prose_unit(clean_prose_last)
        norm_question = _norm_prose_unit(question)
        include_prose_last = bool(
            clean_prose_last
            and norm_prose_last != norm_question
            and norm_prose_last not in reason_units
        )
        context_bits = [why]
        if card_reason:
            context_bits.append(_clean(card_reason, 400))
        if include_prose_last:
            context_bits.append(_clean(clean_prose_last, 300))

        bg_parts = []
        if card_reason:
            bg_parts.append(card_reason)
        if include_prose_last:
            bg_parts.append(f'近期進展：{clean_prose_last}' if card_reason else clean_prose_last)
        background = _clean_block('\n\n'.join(bg_parts), MAX_CONTEXT_CHARS)
        prose_last_overflowed = bool(
            include_prose_last
            and _norm_prose_unit(clean_prose_last) not in _prose_units_set(background)
        )

        clean_advice = _REC_PREFIX_RE.sub('', card_advice).strip() or card_advice if card_advice else ''
        if clean_advice and card_fallback and card_fallback != clean_advice:
            recommendation_reason = f'推薦：{clean_advice}（未回覆預設：{card_fallback}）'
        elif clean_advice:
            recommendation_reason = f'推薦：{clean_advice}'
        elif card_fallback:
            recommendation_reason = f'未回覆預設：{card_fallback}'
        else:
            recommendation_reason = _extract_recommendation_from_prose(card_question, options=options)

        detail_sections = []
        if card_reason and len(card_reason) > 120:
            detail_sections.append({'label': '決策背景', 'text': card_reason})
        if prose_last_overflowed:
            detail_sections.append({'label': '近期進展', 'text': clean_prose_last})
        if card_advice:
            detail_sections.append({'label': '建議方向', 'text': card_advice})
        if card_fallback and card_fallback != card_advice:
            detail_sections.append({'label': '未回覆預設', 'text': card_fallback})
        if next_action and card_question and next_action != card_question:
            detail_sections.append({'label': '下一步摘要', 'text': next_action})
        if len(cards) > 1:
            extra_qs = '; '.join(_clean(c.get('question'), 120) for c in cards[1:] if c.get('question'))
            if extra_qs:
                detail_sections.append({'label': f'其他開啟確認卡（共 {len(cards)} 張）', 'text': extra_qs})

        tech_details = []
        seen_tech = set()
        for k, v in kv_last:
            ck, cv = _scrub_tech_kv(k, v)
            if ck and cv and (ck, cv) not in seen_tech:
                seen_tech.add((ck, cv))
                tech_details.append({'key': ck, 'value': cv})
        for k, v in meta.items():
            ck, cv = _scrub_tech_kv(k, v)
            if ck and cv and (ck, cv) not in seen_tech:
                seen_tech.add((ck, cv))
                tech_details.append({'key': ck, 'value': cv})
        if state:
            tech_details.append({'key': 'state', 'value': state})
        if r['segment']:
            tech_details.append({'key': 'segment', 'value': _clean(r['segment'], 32)})
        if primary_card and primary_card.get('id'):
            tech_details.append({'key': 'card_id', 'value': _clean(primary_card['id'], 64)})

        asks.append({
            'ask_id': f"tt_task:{r['id']}", 'kind': 'tt_task', 'source': source, 'bot_name': '', 'item_number': item_number,
            'gate_id': None, 'task_id': r['id'], 'project': project,
            'project_label': project_label,
            'task_title': task_title,
            'original_demand': original_demand_by_task.get(r['id']),
            'card_id': primary_card['id'] if primary_card else None,
            'card_rev': int(primary_card['rev']) if primary_card and primary_card.get('rev') is not None else None,
            'title': task_title,
            'context': ' · '.join(b for b in context_bits if b),
            'background': background,
            'question': question,
            'recommendation_reason': recommendation_reason,
            'options': options,
            'detail_sections': detail_sections[:MAX_DETAIL_SECTIONS],
            'detail_preview': detail_preview,
            'detail_ref': detail_ref,
            'tech_details': tech_details,
            'updated_at': int(r['last_at'] or 0), 'waiting_since': int(r['last_at'] or 0),
            'can_answer': True, 'snoozed': False, 'event_id': '', 'item_version': None, 'state': state,
            'linked_task_ids': [],
        })
    return asks, [str(p) for p in projects if p], answered, project_labels


# ---------------------------------------------------------------- source D: coding-tool sessions parked on a prompt

def _pid_alive(pid):
    """Whether a process id still names a process on this machine. An id we may not signal is still alive."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, ValueError, OverflowError):
        return False
    return True


def _pending_cli_rows(db):
    """Sessions whose newest heartbeat-or-wait row is an owner wait, oldest wait first."""
    return db.execute(
        """SELECT delivery_id, harness, raw_event, canonical_event, external_session_id, detail_code, run_id, occurred_at, seen_at
           FROM (
             SELECT rowid AS delivery_id, harness, raw_event, canonical_event, external_session_id, detail_code, run_id, occurred_at,
                    seen_at, row_number() OVER (
                      PARTITION BY external_session_id ORDER BY seen_at DESC, rowid DESC
                    ) AS _rn
             FROM hook_delivery
             WHERE (canonical_event IN ('heartbeat_active', 'heartbeat_idle') OR canonical_event LIKE 'owner_wait.%')
               AND external_session_id IS NOT NULL AND external_session_id != ''
           )
           WHERE _rn = 1 AND canonical_event LIKE 'owner_wait.%'
           ORDER BY occurred_at, external_session_id LIMIT ?""",
        (MAX_CLI_WAITS * 4,),
    ).fetchall()


def _wait_token(row):
    # A late click must not dismiss the next prompt of the same session, even within one second.
    raw = f"{row['delivery_id']}:{row['external_session_id']}:{row['occurred_at']}:{row['canonical_event']}"
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def cli_ask_id(session_key):
    return 'cli_session:' + hashlib.sha256(str(session_key).encode()).hexdigest()[:16]


def _fetch_cli_waits(db_path, now, pid_alive=_pid_alive):
    """Source D -> (asks, available, status). ``status`` is 'ok', 'not_configured', or 'unavailable'.

    Read fresh on every request. A wait is dropped, without touching the row, when the process that asked is
    gone (the terminal was closed, the tool crashed) or when it is older than the window it may be believed for.
    """
    try:
        with contextlib.closing(store_module.connection(db_path, True)) as db:
            if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hook_delivery'").fetchone() is None:
                return [], False, 'not_configured'
            rows = _pending_cli_rows(db)
    except (sqlite3.Error, OSError):
        return [], False, 'unavailable'
    asks = []
    for r in rows:
        kind = str(r['canonical_event'])[len(hook_ping.WAIT_EVENT_PREFIX):]
        if kind not in hook_ping.WAIT_KINDS:
            continue
        meta = hook_ping.decode_wait_meta(r['run_id'])
        pid = meta.get('pid')
        seen_at, since = int(r['seen_at'] or 0), int(r['occurred_at'] or 0)
        if pid is not None and not pid_alive(pid):
            continue
        if now - seen_at > (CLI_WAIT_TTL_SEC if pid is not None else CLI_WAIT_UNVERIFIED_TTL_SEC):
            continue
        detail = str(r['detail_code'] or '')
        project, _, stage = detail.rpartition(':') if ':' in detail else (detail, '', '')
        tool = meta.get('tool') or ''
        harness = _clean(r['harness'], 32)
        worktree = _clean(r['raw_event'], 128)
        asks.append({
            'ask_id': cli_ask_id(r['external_session_id']), 'kind': 'cli_session', 'source': 'cli_session', 'bot_name': '',
            'item_number': None, 'gate_id': None, 'task_id': None, 'project': _clean(project, 64),
            'project_label': '', 'task_title': '', 'original_demand': None,
            'title': worktree or harness,
            'context': ' · '.join(b for b in (_WAIT_KIND_ZH[kind], f'工具 {tool}' if tool else '') if b),
            'background': '', 'recommendation_reason': '',
            'question': '', 'options': [], 'updated_at': seen_at, 'waiting_since': since or seen_at,
            'can_answer': False, 'snoozed': False, 'event_id': '', 'item_version': None,
            'harness': harness, 'worktree': worktree, 'stage': _clean(stage, 25), 'wait_kind': kind, 'tool': tool, 'wait_token': _wait_token(r),
            'liveness': 'process' if pid is not None else 'window', 'pane': meta.get('pane') or '',
            'linked_task_ids': [],
        })
        if len(asks) >= MAX_CLI_WAITS:
            break
    return asks, True, 'ok'


# ---------------------------------------------------------------- merge + cache

def _guess_project(bot_name, projects):
    """A bot named after exactly one open project (whole name or one of its name parts) belongs to it."""
    if not bot_name or not projects:
        return ''
    bot_parts = _tokens(bot_name)

    def inside(project):
        parts = _tokens(project)
        if not parts or len(''.join(parts)) < 2:
            return False
        return any(bot_parts[i:i + len(parts)] == parts for i in range(len(bot_parts) - len(parts) + 1))

    hits = [p for p in projects if _tokens(p) == bot_parts] or [p for p in projects if inside(p)]
    return hits[0] if len(hits) == 1 else ''


def _fold_cli_waits(runner_asks, cli_asks, cleared_panes):
    """One session, one entry. A coding-tool session inside a runner pane reports twice: through its own hook
    and through the runner. The runner's row wins (it names the terminal); the hook's wait folds into it.

    Paired by pane when the hook knew its pane, which is exact. A wait whose pane the runner looked at and found
    working is dropped: the prompt was answered and the tool is still running. Without a pane, a wait folds
    into a waiting worker of the same coding tool in the same worktree; with two such sessions in one
    worktree, one of them outside the runner, the outside one folds into the inside one's entry.
    """
    workers = [a for a in runner_asks if a['kind'] == 'runner_worker']
    by_pane = {a['pane']: a for a in workers if a.get('pane')}
    free = {}
    for ask in workers:
        if ask.get('terminal'):
            by_pane[hook_ping.pane_ref(ask['terminal'])] = ask
        free.setdefault((ask.get('worktree') or '', harness_family(ask.get('harness'))), []).append(ask)
    kept = []
    for cli in cli_asks:
        pane = cli.get('pane') or ''
        target = by_pane.get(pane) if pane else None
        if target is None and pane and pane in cleared_panes and cli['updated_at'] < cleared_panes[pane]:
            continue
        if target is None and not pane:
            pool = free.get((cli.get('worktree') or '', harness_family(cli.get('harness'))), [])
            target = next((w for w in pool if not w.get('cli_linked') and
                           (not w.get('repo') or not cli['project'] or w['repo'].lower() == cli['project'].lower())), None)
        if target is None:
            kept.append(cli)
            continue
        target['cli_linked'] = True
        if not target.get('tool') and cli.get('tool'):
            target['tool'] = cli['tool']
            target['context'] = ' · '.join(b for b in (target['context'], f"工具 {cli['tool']}") if b)
        if cli['waiting_since'] and (not target['waiting_since'] or cli['waiting_since'] < target['waiting_since']):
            target['waiting_since'] = cli['waiting_since']
        if not target['project']:
            target['project'] = cli['project']
    return kept


def _merge_background_blocks(primary, secondary, limit=MAX_CONTEXT_CHARS):
    """Merge secondary task background/progress paragraphs into primary via exact paragraph/line dedup.

    Returns ``(merged_background, overflow_secondary)`` so any secondary context that does not fit
    within ``limit`` (for example, when ``primary`` is already a 2400-char gist) is preserved intact
    instead of being silently truncated away.
    """
    seen_units = _prose_units_set(primary)
    kept_primary = _clean_block(primary, limit) if isinstance(primary, str) and primary.strip() else ''

    sec_paras = []
    if isinstance(secondary, str) and secondary.strip():
        for para in re.split(r'\n\s*\n', secondary.strip()):
            clean_p = _clean_block(para, limit)
            if not clean_p:
                continue
            norm = _norm_prose_unit(clean_p)
            if not norm or norm in seen_units:
                continue
            seen_units.add(norm)
            for ln in clean_p.splitlines():
                nl = _norm_prose_unit(ln)
                if nl:
                    seen_units.add(nl)
            sec_paras.append(clean_p)

    if not sec_paras:
        return kept_primary, ''

    merged_parts = [kept_primary] if kept_primary else []
    used = len(kept_primary)
    overflow_parts = []
    for para in sec_paras:
        sep = 2 if merged_parts else 0
        if used + sep + len(para) <= limit:
            merged_parts.append(para)
            used += sep + len(para)
        else:
            overflow_parts.append(para)

    merged_bg = '\n\n'.join(merged_parts)
    overflow_bg = _clean_block('\n\n'.join(overflow_parts), MAX_CONTEXT_CHARS) if overflow_parts else ''
    return merged_bg, overflow_bg


def _merge(runner_asks, cli_asks, task_asks, projects, cleared_panes=None, project_labels=None):
    """One list, nothing twice: a local task that links a listed runner item folds into that item, and a
    coding-tool wait the runner also reports folds into the runner's entry."""
    labels_map = project_labels or {}
    # A task links an item by its bare number, which names an item of this machine's runner only
    by_item = {a['item_number']: a for a in runner_asks if a['kind'] == 'runner_item' and not a.get('server')}
    merged = list(runner_asks) + _fold_cli_waits(runner_asks, cli_asks, cleared_panes or {})
    folded_by_item = {}
    for task in task_asks:
        item_num = task['item_number']
        target = by_item.get(item_num) if item_num is not None else None
        if target is None:
            merged.append(task)
            continue
        folded_by_item.setdefault(item_num, []).append(task)
    for item_num, group_tasks in folded_by_item.items():
        target = by_item[item_num]
        overflow_bg_parts = []
        overflow_bg_units = set()
        progress_parts = []
        progress_units = set()
        extra_normal_secs = []
        for task in group_tasks:
            target['linked_task_ids'].append(task['task_id'])
            if not target['task_id']:
                target['task_id'] = task['task_id']
            if not target['project']:
                target['project'] = task['project']
            if not target.get('project_label') and task.get('project_label'):
                target['project_label'] = task['project_label']
            if not target.get('task_title') and task.get('task_title'):
                target['task_title'] = task['task_title']
            if not target.get('original_demand') and task.get('original_demand'):
                target['original_demand'] = task['original_demand']
            if not target.get('detail_preview') and task.get('detail_preview'):
                target['detail_preview'] = task['detail_preview']
            if not target.get('detail_ref') and task.get('detail_ref'):
                target['detail_ref'] = task['detail_ref']
            if task.get('background'):
                merged_bg, overflow_bg = _merge_background_blocks(target.get('background') or '', task['background'])
                target['background'] = merged_bg
                if overflow_bg:
                    for para in re.split(r'\n\s*\n', overflow_bg.strip()):
                        p = para.strip()
                        np = _norm_prose_unit(p)
                        if p and np and np not in overflow_bg_units:
                            overflow_bg_units.add(np)
                            overflow_bg_parts.append(p)
            if not target.get('recommendation_reason') and task.get('recommendation_reason'):
                target['recommendation_reason'] = task['recommendation_reason']
            for sec in (task.get('detail_sections') or []):
                if not isinstance(sec, dict):
                    continue
                if sec.get('label') == '近期進展':
                    txt = str(sec.get('text') or '').strip()
                    nt = _norm_prose_unit(txt)
                    if txt and nt and nt not in progress_units:
                        progress_units.add(nt)
                        progress_parts.append(txt)
                else:
                    extra_normal_secs.append(sec)

        if overflow_bg_parts or progress_parts or extra_normal_secs:
            priority_secs = []
            if overflow_bg_parts:
                ov_text = _clean_block('\n\n'.join(overflow_bg_parts), MAX_FULL_TEXT_CHARS)
                if ov_text:
                    priority_secs.append({'label': '關聯任務前情', 'text': ov_text})
            if progress_parts:
                prog_text = _clean_block('\n'.join(progress_parts), MAX_CONTEXT_CHARS)
                if prog_text:
                    priority_secs.append({'label': '近期進展', 'text': prog_text})
            keep_budget = max(0, MAX_DETAIL_SECTIONS - len(priority_secs))
            kept_secs = []
            seen_sec = {(s['label'], s['text']) for s in priority_secs}
            seen_norms = set()
            for s in priority_secs:
                seen_norms.update(_prose_units_set(s['text']))
            for sec in list(target.get('detail_sections') or []) + extra_normal_secs:
                if len(kept_secs) >= keep_budget:
                    break
                if not isinstance(sec, dict):
                    continue
                key_sec = (sec.get('label', ''), sec.get('text', ''))
                norm_txt = _norm_prose_unit(sec.get('text', ''))
                if key_sec in seen_sec or (norm_txt and norm_txt in seen_norms):
                    continue
                seen_sec.add(key_sec)
                if norm_txt:
                    seen_norms.add(norm_txt)
                kept_secs.append(sec)
            target['detail_sections'] = kept_secs + priority_secs
    for ask in merged:
        if ask['kind'] != 'tt_task' and not ask['project']:
            ask['project'] = (_guess_project(ask['bot_name'], projects)
                              or _guess_project(ask.get('repo') or '', projects))
        if not ask.get('project_label'):
            proj = ask.get('project') or ''
            ask['project_label'] = labels_map.get(proj) or proj
        ask.setdefault('task_title', '')
        ask.setdefault('original_demand', None)
        ask.setdefault('background', '')
        ask.setdefault('recommendation_reason', '')
        ask.pop('pane', None)  # pairing key only; the page has no use for it
        # What really waits for a yes or an answer right now: not a snoozed item, not one a paused bot left
        # behind, not a task that is merely stuck
        ask['approval'] = not (ask['snoozed'] or ask.get('bot_paused') or ask['source'] == 'tt_blocked')
    order = {kind: i for i, kind in enumerate(KINDS)}
    merged.sort(key=lambda a: (bool(a['snoozed']), bool(a.get('bot_paused')), order[a['kind']],
                               -int(a['updated_at'] or 0), a['ask_id']))
    return merged


def _counts(asks):
    """The one number every badge shows, and how it splits by source."""
    by_source = {}
    oldest = 0
    for ask in asks:
        if not ask['approval']:
            continue
        by_source[ask['source']] = by_source.get(ask['source'], 0) + 1
        since = int(ask.get('waiting_since') or 0)
        if since and (not oldest or since < oldest):
            oldest = since
    return {'total': sum(by_source.values()), 'by_source': by_source, 'oldest_since': oldest or None,
            'listed': len(asks)}


def _fingerprint(ask):
    return ask.get('event_id') or (str(ask.get('updated_at')) if ask.get('updated_at') else None)


def _drop_answered(asks):
    """Hide runner asks the owner answered a moment ago while the asker has not moved on yet."""
    now = time.monotonic()
    kept, hidden = [], 0
    with _lock:
        for key in [k for k, (at, _fp) in _answered.items() if now - at > ANSWERED_TTL_SEC]:
            _answered.pop(key, None)
        for ask in asks:
            mark = _answered.get(ask['ask_id'])
            if mark and mark[1] is None:
                # Answered before it was ever listed here: what is listed now is the question that got the answer
                mark = _answered[ask['ask_id']] = (mark[0], _fingerprint(ask))
            if mark and mark[1] == _fingerprint(ask):
                hidden += 1
                continue
            kept.append(ask)
    return kept, hidden


def _runner_part(key, refresh, runner, now):
    """(runner asks, info, cached) for sources A, B and C. One refresh at a time; whoever waited behind it
    reuses what it fetched. Callers get their own copies: merging mutates the asks."""
    def _clone_ask(a):
        c = dict(a, linked_task_ids=[])
        if 'detail_sections' in a and isinstance(a['detail_sections'], list):
            c['detail_sections'] = list(a['detail_sections'])
        if 'tech_details' in a and isinstance(a['tech_details'], list):
            c['tech_details'] = list(a['tech_details'])
        return c

    def hit_of(entry):
        return [_clone_ask(a) for a in entry[1]], dict(entry[2]), True

    if not refresh:
        with _lock:
            entry = _cache.get(key)
        if entry and time.monotonic() - entry[0] < CACHE_TTL_SEC:
            return hit_of(entry)
    asked_at = time.monotonic()
    with _refresh_lock:
        with _lock:
            entry = _cache.get(key)
        if entry and (entry[0] >= asked_at or (not refresh and time.monotonic() - entry[0] < CACHE_TTL_SEC)):
            return hit_of(entry)
        if runner is not None:
            active, configured, runner_err = runner, True, ''
        else:
            active, configured, runner_err = _resolve_default_runner()
        info = {
            'runner_configured': configured,
            'runner_available': False, 'gates_available': False,
            'gates_status': 'not_applicable' if not configured else 'unavailable',
            'workers_available': False, 'partial': bool(configured and active is None),
            'bots_queried': 0, 'cleared_panes': {}, 'source_issues': [],
        }
        asks = []
        if active is not None:
            try:
                asks, info = _fetch_runner_asks(active, now)
            except Exception:
                asks = []
                info['partial'] = True
                info['source_issues'] = [{'source': 'runner_items', 'label': '執行器來源', 'reason': 'unavailable'}]
        elif configured:
            info['source_issues'] = [{
                'source': 'runner_items',
                'label': '執行器來源',
                'reason': _clean(runner_err or 'runner_not_found', 140),
            }]
        with _lock:
            _cache.clear()
            _cache[key] = (time.monotonic(), asks, info)
        return [_clone_ask(a) for a in asks], dict(info), False


def list_blocked_asks(db_path, refresh=False, owner_aliases=('owner',), runner=None, pid_alive=_pid_alive, detail_roots=None):
    """Normalized asks from the five sources. Always a 200-shaped dict; runner trouble only degrades it.

    ``refresh`` re-asks the runner. The task and coding-tool rows never come from a cache.
    """
    key = (str(db_path), id(runner) if runner is not None else (os.environ.get('TT_RUNNER_CLI') or ''))
    now = int(time.time())
    runner_asks, info, cached = _runner_part(key, refresh, runner, now)
    now = int(time.time())  # runner discovery can take several seconds
    cli_asks, cli_available, cli_status = _fetch_cli_waits(db_path, now, pid_alive=pid_alive)
    task_asks, projects, task_answered, project_labels = _fetch_task_asks(db_path, owner_aliases, detail_roots=detail_roots)
    merged = _merge(runner_asks, cli_asks, task_asks, projects, info.get('cleared_panes') or {}, project_labels=project_labels)
    asks, hidden = _drop_answered(merged)
    task_versions = {a['task_id']: _fingerprint(a) for a in task_asks}
    with _lock:
        _listed.clear()
        for ask in asks:
            _listed[ask['ask_id']] = {
                'fingerprint': _fingerprint(ask), 'bot_name': ask['bot_name'], 'event_id': ask.get('event_id') or '',
                'linked': {f'tt_task:{tid}': task_versions[tid] for tid in ask['linked_task_ids']},
                'server': ask.get('server') or '', 'terminal': ask.get('terminal') or '', 'kind': ask['kind'],
                'bot_paused': bool(ask.get('bot_paused'))}
    source_issues = list(info.get('source_issues') or [])
    if cli_status == 'unavailable':
        source_issues.append({'source': 'cli_session', 'label': 'CLI 終端等待紀錄', 'reason': 'database_unavailable'})
    return {
        'ok': True, 'updated_at': now, 'now': now,
        'runner_configured': bool(info.get('runner_configured')),
        'runner_available': info['runner_available'],
        'gates_available': info['gates_available'],
        'gates_status': info.get('gates_status', 'ok' if info['gates_available'] else 'unavailable'),
        'workers_available': info['workers_available'],
        'cli_available': cli_available,
        'cli_status': cli_status,
        'partial': bool(info['partial'] or cli_status == 'unavailable'),
        'source_issues': source_issues,
        'answered_recent': hidden + task_answered, 'counts': _counts(asks), 'asks': asks, 'cached': cached,
    }


def _known_ask(ask_id):
    """What the last listing said about this ask (its bot and question fingerprint), if it was listed."""
    with _lock:
        known = _listed.get(ask_id)
        return dict(known) if known else None


# ---------------------------------------------------------------- answer

def _text_field(data, name, limit, multiline):
    raw = data.get(name)
    if raw is None:
        return ''
    store_module.require(isinstance(raw, str), 400, 'invalid', f'{name} 格式錯誤')
    if multiline:
        # Line breaks and tabs stay; every other control or invisible format character is dropped
        text = raw.replace('\r\n', '\n').replace('\r', '\n').replace('\u2028', '\n').replace('\u2029', '\n')
        text = ''.join(ch for ch in text if not _is_control(ch, '\n\t')).strip()
    else:
        text = _plain_line(raw)
    store_module.require(len(text) <= limit, 400, 'invalid_answer', f'回覆內容請控制在 {limit} 字以內')
    return text


def _validate_answer(data):
    store_module.require(isinstance(data, dict), 400, 'invalid', '請求格式錯誤')
    extra = sorted(set(data) - _ANSWER_KEYS)
    store_module.require(not extra, 400, 'invalid', f'包含不支援的欄位：{", ".join(extra)}')

    kind = data.get('kind')
    store_module.require(isinstance(kind, str) and kind in ANSWER_KINDS, 400, 'invalid_kind', '不支援的提問類型')

    request_id = data.get('request_id')
    store_module.require(
        isinstance(request_id, str) and bool(REQUEST_ID_RE.fullmatch(request_id)) and not request_id.startswith('-'),
        400, 'invalid_request_id', '缺少或不合法的 request_id',
    )

    answer_text = _text_field(data, 'answer_text', MAX_ANSWER_CHARS, multiline=True)
    selected = _text_field(data, 'selected_option', MAX_OPTION_CHARS, multiline=False)
    store_module.require(bool(answer_text or selected), 400, 'invalid_answer', '請先選擇選項或輸入回覆')
    for text in (answer_text, selected):
        if text and sense_module._SECRET_RE.search(text):
            raise store_module.Error(400, 'sensitive', '回覆內容包含敏感資料，請移除後再送出')

    out = {
        'kind': kind, 'request_id': request_id, 'answer_text': answer_text, 'selected_option': selected,
        'bot_name': None, 'item_number': None, 'gate_id': None, 'task_id': None, 'server': '',
        'card_id': None, 'card_rev': None,
    }
    raw_card_id = data.get('card_id')
    raw_card_rev = data.get('card_rev')
    if kind != 'tt_task':
        store_module.require(raw_card_id is None and raw_card_rev is None, 400, 'invalid_card', '此提問類型不支援 card_id / card_rev')
    if kind == 'runner_item':
        bot = data.get('bot_name')
        store_module.require(isinstance(bot, str) and bool(BOT_NAME_RE.fullmatch(bot)), 400, 'invalid_bot', 'bot_name 格式錯誤')
        number = data.get('item_number')
        store_module.require(
            isinstance(number, int) and not isinstance(number, bool) and 1 <= number <= MAX_ITEM_NUMBER,
            400, 'invalid_item', 'item_number 須為正整數',
        )
        server = data.get('server')
        store_module.require(
            server in (None, '') or (isinstance(server, str) and bool(SERVER_NAME_RE.fullmatch(server))),
            400, 'invalid_server', 'server 格式錯誤',
        )
        out.update(bot_name=bot, item_number=number, server=server or '', ask_id=item_ask_id(number, server or ''))
    elif kind == 'runner_gate':
        gate = data.get('gate_id')
        store_module.require(
            isinstance(gate, str) and bool(GATE_ID_RE.fullmatch(gate)) and not gate.startswith('-'),
            400, 'invalid_gate', 'gate_id 格式錯誤',
        )
        out.update(gate_id=gate, ask_id=f'runner_gate:{gate}')
    else:
        task = data.get('task_id')
        store_module.require(isinstance(task, str) and bool(TASK_ID_RE.fullmatch(task)), 400, 'invalid_task', 'task_id 格式錯誤')
        if raw_card_id is not None or raw_card_rev is not None:
            store_module.require(
                isinstance(raw_card_id, str) and bool(CARD_ID_RE.fullmatch(raw_card_id)) and not raw_card_id.startswith('-'),
                400, 'invalid_card', 'card_id 格式錯誤',
            )
            store_module.require(
                isinstance(raw_card_rev, int) and not isinstance(raw_card_rev, bool) and raw_card_rev >= 0,
                400, 'invalid_card', 'card_rev 須為非負整數',
            )
            out.update(card_id=raw_card_id, card_rev=raw_card_rev)
        if answer_text and store_module.scan(answer_text):
            raise store_module.Error(400, 'sensitive', '回覆內容包含敏感資料，請移除後再送出')
        out.update(task_id=task, ask_id=f'tt_task:{task}')
    ask_id = data.get('ask_id')
    store_module.require(isinstance(ask_id, str) and ask_id == out['ask_id'], 400, 'invalid_ask', 'ask_id 與提問不符')
    return out


def _answer_line(req):
    """The whole answer on one line (gate resolution, event note)."""
    parts = [p for p in (req['selected_option'], _plain_line(req['answer_text'])) if p]
    return ' — '.join(parts)[:MAX_ANSWER_CHARS]


def _item_body(req, known):
    lines = [f"Owner decision on item #{req['item_number']} (answered in the tt office)."]
    if known and known.get('event_id'):
        lines.append(f"Question ref: {known['event_id']}")
    lines.append('')
    if req['selected_option']:
        lines.append(f"Selected option: {req['selected_option']}")
    if req['answer_text']:
        lines.extend(['Owner answer:', req['answer_text']])
    lines.extend(['', 'Please continue from this decision.'])
    return '\n'.join(lines) + '\n'


def _message_id(data):
    """The id of the message the runner created, when its receipt names one."""
    body = _result(data)
    if not isinstance(body, dict):
        return None
    nested = body.get('message') if isinstance(body.get('message'), dict) else {}
    own_id = body.get('id') if body is not data else None  # a bare top-level id is the call's, not the message's
    for value in (body.get('messageId'), body.get('message_id'), nested.get('id'), nested.get('messageId'), own_id):
        if isinstance(value, (str, int)) and not isinstance(value, bool) and str(value):
            return _clean(str(value), 96)
    return None


def _send_to_runner(runner, req):
    """runner_item / runner_gate -> (status, payload)."""
    if runner is None:
        return 503, dict(ok=False, code='runner_unavailable', message='找不到可用的執行器，無法送出回覆')
    known = _known_ask(req['ask_id'])
    if req['kind'] == 'runner_item' and known and known.get('bot_paused'):
        return 409, dict(ok=False, code='bot_paused', message='Bot 已暫停，請回 Orca 解除暫停後再處理')
    if req['kind'] == 'runner_item' and known and known.get('bot_name') and known['bot_name'] != req['bot_name']:
        # The listing names another asker for this item: never route an answer to a bot the page did not show
        return 409, dict(ok=False, code='ask_changed', message='這則提問的對象已變更，請重新整理後再回覆')
    if req['kind'] == 'runner_item' and req['server'] and (not known or known.get('server') != req['server']):
        # A paired server is reached only for an item the listing itself placed there
        return 409, {'ok': False, 'code': 'ask_changed', 'message': '這則提問已不在清單上，請重新整理後再回覆'}
    sender = _resolve_runner_sender()
    retry_id = _retry_request_uuid(req['request_id'])
    if req['kind'] == 'runner_item':
        argv = [
            'orchestration', 'send',
            '--to', f"bot:{req['bot_name']}",
            '--item', str(req['item_number']),
            '--type', 'handoff',
            '--subject', f"Owner decision on item #{req['item_number']}",
            '--body-file', '-',
            '--retry-request', retry_id,
            '--from', sender,
            *_environment_args(req['server']),
            '--json',
        ]
        stdin_text = _item_body(req, known)
    else:
        argv = [
            'orchestration', 'gate-resolve',
            '--id', req['gate_id'],
            f'--resolution={_answer_line(req)}',
            '--retry-request', retry_id,
            '--from', sender,
            '--json',
        ]
        stdin_text = None
    ok, data, err = _run_json(runner, argv, timeout=SEND_TIMEOUT_SEC, input_text=stdin_text)
    if not ok:
        code = 'runner_timeout' if err == 'timeout' else 'runner_failed'
        message = '執行器回覆逾時，請稍後再試' if err == 'timeout' else '執行器未能送出回覆'
        return 502, dict(ok=False, code=code, message=message, detail=err)
    with _lock:
        if len(_answered) >= MAX_ANSWERED_ROWS:
            _answered.pop(next(iter(_answered)), None)
        # When the runner stops listing the item its linked ledger row may still be
        # waiting for reconciliation. Keep only that exact task revision out of the inbox.
        for key, version in (known or {}).get('linked', {}).items():
            _answered[key] = (time.monotonic(), version)
        _answered[req['ask_id']] = (time.monotonic(), known['fingerprint'] if known else None)
    return 200, dict(
        ok=True, ask_id=req['ask_id'], kind=req['kind'], delivery='dispatched',
        bot_name=req['bot_name'] or (known or {}).get('bot_name') or '',
        message_id=_message_id(data), answered_at=int(time.time()),
    )


def _record_task_answer(db_path, req, now):
    """Write the owner's reply into the task's event log. Returns (task row, replayed)."""
    note = sense_module._scrub(f'老闆回覆：{_answer_line(req)}', limit=600)
    event_key = f"{OWNER_ANSWER_KIND}:{req['request_id']}"
    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store_module.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT id, project, state, segment FROM task WHERE id=?', (req['task_id'],)).fetchone()
            if row is None:
                db.rollback()
                raise store_module.Error(404, 'missing', '找不到任務')
            if row['state'] == 'closed':
                db.rollback()
                raise store_module.Error(409, 'task_closed', '任務已結案，不需回覆')
            seen = db.execute("SELECT task_id FROM event WHERE source='ui' AND event_key=?", (event_key,)).fetchone()
            if seen is not None:
                db.rollback()
                store_module.require(seen['task_id'] == row['id'], 409, 'request_conflict', 'request_id 已用於其他回覆')
                return dict(row), True
            has_open_card = db.execute(
                """SELECT 1 FROM card
                   WHERE task_id = ? AND status = 'open'
                     AND (action_scope != 'decision' OR ? IN ('decision', 'needs-you', 'needs_you'))
                   LIMIT 1""",
                (row['id'], row['state']),
            ).fetchone() is not None
            if has_open_card or req['card_id'] is not None:
                if req['card_id'] is None or req['card_rev'] is None:
                    db.rollback()
                    raise store_module.Error(409, 'ask_changed', '題目已更新，請重新載入最新內容')
                answer_val = sense_module._scrub(_answer_line(req), limit=600)
                cur = db.execute(
                    """UPDATE card
                       SET status = 'answered', answer = ?, rev = rev + 1
                       WHERE id = ? AND task_id = ? AND rev = ? AND status = 'open'
                         AND (action_scope != 'decision' OR ? IN ('decision', 'needs-you', 'needs_you'))""",
                    (answer_val, req['card_id'], row['id'], req['card_rev'], row['state']),
                )
                if cur.rowcount != 1:
                    db.rollback()
                    raise store_module.Error(409, 'ask_changed', '題目已更新或已處理，請重新載入最新內容')
            db.execute('UPDATE task SET ui_rev = ui_rev + 1 WHERE id = ?', (row['id'],))
            db.execute(
                """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                   VALUES ('ui', ?, ?, NULL, ?, ?, ?, ?)""",
                (event_key, row['id'], OWNER_ANSWER_KIND, now, now, note),
            )
            db.commit()
            return dict(row), False
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store_module.Error(503, 'busy', '資料庫忙碌，請重試')


def _answer_task(db_path, req, hub_path, relay_config_path, model_options):
    now = int(time.time())
    row, replayed = _record_task_answer(db_path, req, now)
    relay = dict(mode='none', status='replayed', target='')
    if not replayed:
        # Fixed prefix: whatever the owner typed, the relayed text never starts with "-" (a relay route may
        # place it in an argv of its own).
        message = f'老闆回覆：{_answer_line(req)}'
        relay = office_module._run_agent_relay(
            db_path, task_id=row['id'], project=str(row['project'] or ''),
            target_role='spec' if row['segment'] == 'spec' else 'dev',
            message=message, hub_path=hub_path, relay_config_path=relay_config_path, model_options=model_options,
        )
    # 'queued': the relay thread has the answer and writes its real result into the task's event log
    woke = relay.get('status') in ('dispatched', 'queued')
    return 200, dict(
        ok=True, ask_id=req['ask_id'], kind='tt_task', task_id=row['id'], project=str(row['project'] or ''),
        delivery='dispatched' if woke else 'recorded', bot_name=str(relay.get('target') or '') if woke else '',
        message_id=None, answered_at=now, relay=relay, replayed=replayed,
    )


def _prune_idempotency(now):
    for key in [k for k, v in _idempotency.items() if now - v['at'] > IDEMPOTENCY_TTL_SEC and v['done'].is_set()]:
        _idempotency.pop(key, None)
    while len(_idempotency) >= MAX_IDEMPOTENCY_ROWS:
        victim = next((k for k, v in _idempotency.items() if v['done'].is_set()), None)
        if victim is None:
            break
        _idempotency.pop(victim, None)


def answer_blocked_ask(db_path, data, hub_path=None, relay_config_path=None, runner=None, *, model_options=None):
    """Validate, deliver once per ``request_id`` and drop the list cache. Returns (http status, payload)."""
    req = _validate_answer(data)
    signature = json.dumps({k: req[k] for k in sorted(req) if k != 'request_id'}, ensure_ascii=False, sort_keys=True)
    now = time.monotonic()
    with _lock:
        _prune_idempotency(now)
        entry = _idempotency.get(req['request_id'])
        owner = entry is None
        if owner:
            entry = dict(sig=signature, done=threading.Event(), result=None, at=now)
            _idempotency[req['request_id']] = entry
    if not owner:
        # A repeat of a request already taken: same body -> the first result, without sending again
        store_module.require(entry['sig'] == signature, 409, 'request_conflict', 'request_id 已用於不同的回覆內容')
        finished = entry['done'].wait(IDEMPOTENCY_WAIT_SEC)
        store_module.require(
            entry['result'] is not None, 409, 'request_in_progress',
            '前一次送出沒有成功，請再送一次' if finished else '同一筆回覆仍在送出中，請稍候',
        )
        status, payload = entry['result']
        return status, dict(payload, replayed=True)

    result = None
    try:
        if req['kind'] == 'tt_task':
            result = _answer_task(db_path, req, hub_path, relay_config_path, model_options)
        else:
            result = _send_to_runner(runner if runner is not None else default_runner(), req)
        return result
    finally:
        delivered = result is not None and result[0] == 200
        with _lock:
            if delivered:
                entry['result'] = result
                entry['at'] = time.monotonic()
                _cache.clear()
            else:
                _idempotency.pop(req['request_id'], None)  # a failed attempt may be retried with the same id
        entry['done'].set()


# ---------------------------------------------------------------- actions on a prompt the page cannot answer

def _validate_action(data, kind):
    """``{ask_id, request_id}`` for an action on one listed entry of ``kind`` -> its opaque id."""
    store_module.require(isinstance(data, dict), 400, 'invalid', '請求格式錯誤')
    allowed = _ACTION_KEYS
    if kind == 'cli_session' and 'wait_token' in data:
        token = data['wait_token']
        store_module.require(isinstance(token, str) and OPAQUE_ID_RE.fullmatch(token), 400, 'invalid', '等待識別碼錯誤')
        allowed = allowed | {'wait_token'}
    extra = sorted(set(data) - allowed)
    store_module.require(not extra, 400, 'invalid', f'包含不支援的欄位：{", ".join(extra)}')
    request_id = data.get('request_id')
    store_module.require(
        isinstance(request_id, str) and bool(REQUEST_ID_RE.fullmatch(request_id)) and not request_id.startswith('-'),
        400, 'invalid_request_id', '缺少或不合法的 request_id',
    )
    ask_id = data.get('ask_id')
    prefix = kind + ':'
    store_module.require(
        isinstance(ask_id, str) and ask_id.startswith(prefix) and bool(OPAQUE_ID_RE.fullmatch(ask_id[len(prefix):])),
        400, 'invalid_ask', 'ask_id 格式錯誤',
    )
    return ask_id


def dismiss_cli_wait(db_path, data):
    """Take one coding-tool prompt off the list because the owner says it is stale. Returns (status, payload).

    It approves nothing and sends nothing to the session. The wait row is relabelled as the idle heartbeat it
    turned out to be (nothing is deleted; its ``run_id`` still says it was a wait), so the session reads as idle
    rather than as waiting or working. A session that is in fact alive lists itself again with its next event.
    """
    ask_id = _validate_action(data, 'cli_session')
    for delay in (0, 0.05, 0.1, 0.2, 0.4):
        time.sleep(delay)
        db = store_module.connection(db_path)
        try:
            db.execute('BEGIN IMMEDIATE')
            if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hook_delivery'").fetchone() is None:
                db.rollback()
                raise store_module.Error(404, 'missing', '找不到這則等待')
            row = next((r for r in _pending_cli_rows(db) if cli_ask_id(r['external_session_id']) == ask_id), None)
            if row is None or ('wait_token' in data and data['wait_token'] != _wait_token(row)):
                db.rollback()
                return 200, {'ok': True, 'ask_id': ask_id, 'dismissed': False, 'message': '這則等待已經不在清單上'}
            session = row['external_session_id']
            db.execute("UPDATE hook_delivery SET canonical_event = 'heartbeat_idle' WHERE rowid = ?",
                       (row['delivery_id'],))
            if db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='harness_session'").fetchone():
                db.execute(
                    """UPDATE harness_session SET state = 'idle', ended_at = coalesce(ended_at, ?)
                       WHERE session_key = ? AND state = 'blocked'""",
                    (int(time.time()), session),
                )
            db.commit()
            return 200, {'ok': True, 'ask_id': ask_id, 'dismissed': True}
        except sqlite3.OperationalError as exc:
            if not dbconn.busy(exc):
                raise
        finally:
            db.close()
    raise store_module.Error(503, 'busy', '資料庫忙碌，請重試')


def locate_worker_wait(data, runner=None):
    """Ask the runner to bring a waiting worker's terminal to the front. Returns (status, payload).

    The terminal handle comes from the last listing, never from the request, and nothing is typed into it.
    """
    ask_id = _validate_action(data, 'runner_worker')
    known = _known_ask(ask_id)
    terminal = (known or {}).get('terminal') or ''
    if not known or not TERMINAL_RE.fullmatch(terminal) or terminal.startswith('-'):
        return 409, {'ok': False, 'code': 'ask_changed', 'message': '這則等待已不在清單上，請重新整理'}
    active = runner if runner is not None else default_runner()
    if active is None:
        return 503, {'ok': False, 'code': 'runner_unavailable', 'message': '找不到可用的執行器，無法切換終端機'}
    ok, _data, err = _run_json(active, ['terminal', 'switch', '--terminal', terminal, '--json'], timeout=CMD_TIMEOUT_SEC)
    if not ok:
        return 502, {'ok': False, 'code': 'runner_timeout' if err == 'timeout' else 'runner_failed',
                         'message': '執行器未能切換到該終端機', 'detail': err}
    return 200, {'ok': True, 'ask_id': ask_id, 'located': True}
