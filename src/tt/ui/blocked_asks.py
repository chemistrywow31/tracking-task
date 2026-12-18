"""Blocked asks: questions that wait on the owner, listed and answered from the Office UI.

GET  /api/office/blocked-asks          one normalized list from three sources
POST /api/office/blocked-asks/answer   send the owner's answer back and wake the asker

Sources
  A  runner items in "needs you" state      <cli> bot list / <cli> bot item list --status needs-you
  B  runner orchestration decision gates    <cli> orchestration gate-list
  C  local tasks waiting on the owner       task store (state decision / blocked, owner wait, open card)

The runner CLI is optional and never named here: it is resolved through ``resolve_runner_cli()``
(``TT_RUNNER_CLI`` or factory.toml) and bots are discovered through it at request time. Every child
process is started with an argv list (no shell), a bounded timeout and an environment without the
caller's own runner session variables. Free text never becomes an argv element of its own: the answer
body travels on stdin (``--body-file -``) and the gate resolution inside ``--resolution=<text>``.

Without a runner CLI (or inside ``TT_TEST_SANDBOX=1`` without an explicit ``TT_RUNNER_CLI``) the list
degrades to source C alone with ``runner_available: false``; it never raises to the page.
"""
from concurrent.futures import ThreadPoolExecutor, wait as wait_futures
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import threading
import time
import unicodedata

from . import dbconn, office as office_module, sense as sense_module, store as store_module

KINDS = ('runner_item', 'runner_gate', 'tt_task')
BOT_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
GATE_ID_RE = re.compile(r'^[A-Za-z0-9_.:-]{1,96}$')
REQUEST_ID_RE = re.compile(r'^[A-Za-z0-9_-]{8,64}$')
TASK_ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')
MAX_ANSWER_CHARS = 2000
MAX_OPTION_CHARS = 300
MAX_ITEM_NUMBER = 10 ** 9

CACHE_TTL_SEC = 12.0          # list cache
CMD_TIMEOUT_SEC = 5.0         # one read-only runner query
LIST_BUDGET_SEC = 8.0         # the whole list, whatever the number of bots
SEND_TIMEOUT_SEC = 12.0       # one answer delivery
MAX_WORKERS = 6
MAX_BOTS = 48
MAX_ITEMS_PER_BOT = 20
MAX_GATES = 30
MAX_TASK_ASKS = 40
MAX_OPTIONS = 12
IDEMPOTENCY_TTL_SEC = 300.0
IDEMPOTENCY_WAIT_SEC = 15.0
MAX_IDEMPOTENCY_ROWS = 256
ANSWERED_TTL_SEC = 1800.0     # how long an answered runner ask stays off the list while the asker catches up
MAX_ANSWERED_ROWS = 512
OWNER_ANSWER_KIND = 'owner_answer'

_ANSWER_KEYS = frozenset({
    'kind', 'ask_id', 'bot_name', 'item_number', 'gate_id', 'task_id',
    'selected_option', 'answer_text', 'request_id',
})
_SCRUBBED_ENV = ('ORCA_SESSION_ID', 'ORCA_TERMINAL_HANDLE')
_CLOSED_GATE_STATES = frozenset({'resolved', 'closed', 'cancelled', 'canceled', 'done', 'expired', 'answered'})
_TOKEN_SPLIT_RE = re.compile(r'[^a-z0-9]+')

_lock = threading.Lock()
_refresh_lock = threading.Lock()
_cache = {}        # cache key -> (monotonic time, payload)
_answered = {}     # ask_id -> (monotonic time, fingerprint or None)
_listed = {}       # ask_id -> {'fingerprint', 'bot_name', 'event_id'} as last listed (outlives the cache)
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
    return {k: v for k, v in os.environ.items() if k not in _SCRUBBED_ENV}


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


def default_runner():
    """The runner adapter for this process, or None when no runner CLI may be used.

    Inside ``TT_TEST_SANDBOX=1`` only an explicitly injected ``TT_RUNNER_CLI`` counts, so a test run can
    never reach a real runner through factory.toml.
    """
    explicit = os.environ.get('TT_RUNNER_CLI')
    sandbox = os.environ.get('TT_TEST_SANDBOX') == '1'
    if sandbox and not explicit:
        return None
    try:
        from ..hub import store as hub_store
        cli = hub_store.resolve_runner_cli()
    except Exception:
        return None
    if not cli:
        return None
    if sandbox:
        injected = {str(Path(explicit).expanduser()), shutil.which(explicit) or ''}
        if cli not in injected:
            return None
    return CliRunner(cli)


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
    except (OSError, subprocess.SubprocessError, ValueError):
        return False, None, 'unavailable'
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
    flat = ''.join(' ' if (ch in '\r\n\t' or _is_control(ch)) else ch for ch in str(text or ''))
    return ' '.join(flat.split())


def _clean(value, limit):
    """Runner or task text for display: single line, secrets and user paths scrubbed."""
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return ''
    return sense_module._scrub(_plain_line(value), limit=limit)


def _clean_block(value, limit):
    """Like ``_clean`` but keeps line breaks (questions are often short lists)."""
    if not isinstance(value, str):
        return ''
    lines = [sense_module._scrub(_plain_line(ln), limit=limit) for ln in value.splitlines()]
    out, blank = [], False
    for ln in lines:
        if not ln:
            blank = bool(out)
            continue
        if blank:
            out.append('')
            blank = False
        out.append(ln)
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
            option = dict(label=label, detail=_clean(reply.get('detail'), 400), recommended=reply.get('recommended') is True)
            if multi:
                option.update(group=group, group_index=index)
            options.append(option)
    return options


def _item_ask(item, bot_name, now):
    if not isinstance(item, dict):
        return None
    number = item.get('number')
    if isinstance(number, bool) or not isinstance(number, int) or not (1 <= number <= MAX_ITEM_NUMBER):
        return None
    owner = item.get('owner') if isinstance(item.get('owner'), dict) else {}
    name = owner.get('name') if isinstance(owner.get('name'), str) and BOT_NAME_RE.fullmatch(owner['name']) else bot_name
    question = item.get('question') if isinstance(item.get('question'), dict) else {}
    decisions = question.get('decisions') if isinstance(question.get('decisions'), list) else []
    text = _clean_block(question.get('text'), 1200)
    gist = _clean(question.get('gist'), 300)
    first_q = next((_clean(d.get('question'), 300) for d in decisions if isinstance(d, dict) and d.get('question')), '')
    snoozed_until = _epoch_seconds(item.get('snoozedUntil'))
    event_id = _clean(question.get('eventId'), 64)
    version = item.get('version') if isinstance(item.get('version'), int) and not isinstance(item.get('version'), bool) else None
    return dict(
        ask_id=f'runner_item:{number}', kind='runner_item', bot_name=name, item_number=number,
        gate_id=None, task_id=None, project='',
        title=_clean(item.get('title'), 200) or f'#{number}',
        context=gist or _clean(item.get('description'), 300),
        question=text or first_q or gist or _clean(item.get('title'), 200),
        options=_normalize_options(decisions),
        updated_at=_epoch_seconds(item.get('updatedAt')) or _epoch_seconds(item.get('lastActivityAt')),
        can_answer=True, snoozed=snoozed_until > now, event_id=event_id, item_version=version,
        linked_task_ids=[],
    )


def _fetch_bot_items(runner, bot_name, deadline, now):
    ok, data, _err = _run_json(
        runner, ['bot', 'item', 'list', '--bot', bot_name, '--status', 'needs-you', '--json'], deadline=deadline)
    if not ok:
        return False, []
    body = _result(data)
    items = body.get('items') if isinstance(body, dict) else body
    asks = []
    for item in (items if isinstance(items, list) else [])[:MAX_ITEMS_PER_BOT]:
        ask = _item_ask(item, bot_name, now)
        if ask:
            asks.append(ask)
    return True, asks


# ---------------------------------------------------------------- source B: decision gates

def _gate_option(raw):
    if isinstance(raw, str):
        label = _clean(raw, 160)
        return dict(label=label, detail='', recommended=False) if label else None
    if isinstance(raw, dict):
        label = _clean(raw.get('label') or raw.get('value') or raw.get('id') or raw.get('title'), 160)
        if not label:
            return None
        return dict(label=label, detail=_clean(raw.get('detail') or raw.get('description'), 400),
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
    prompt = _clean_block(gate.get('prompt') if isinstance(gate.get('prompt'), str) else gate.get('question'), 1200)
    owner = gate.get('owner')
    owner_name = owner.get('name') if isinstance(owner, dict) else owner
    bot = owner_name if isinstance(owner_name, str) and BOT_NAME_RE.fullmatch(owner_name) else ''
    task_ref = _clean(gate.get('taskId') or gate.get('task_id'), 96)
    options = [o for o in (_gate_option(x) for x in (gate.get('options') if isinstance(gate.get('options'), list) else []))
               if o][:MAX_OPTIONS]
    return dict(
        ask_id=f'runner_gate:{gate_id}', kind='runner_gate', bot_name=bot, item_number=None,
        gate_id=gate_id, task_id=None, project='',
        title=_clean(gate.get('title') or gate.get('subject'), 200) or (f'決策關卡 {task_ref}' if task_ref else '決策關卡'),
        context=_clean(gate.get('context') or gate.get('reason'), 300) or (f'任務 {task_ref}' if task_ref else ''),
        question=prompt or '等待裁決',
        options=options,
        updated_at=_epoch_seconds(gate.get('updatedAt') or gate.get('createdAt')),
        can_answer=True, snoozed=False, event_id='', item_version=None, runner_task_id=task_ref,
        linked_task_ids=[],
    )


def _fetch_gates(runner, deadline):
    """Pending gates, or (False, []) when the runner has none to offer here (e.g. not inside a run)."""
    ok, data, _err = _run_json(runner, ['orchestration', 'gate-list', '--json'], deadline=deadline)
    if not ok:
        return False, []
    body = _result(data)
    gates = body.get('gates') if isinstance(body, dict) else body
    asks = [a for a in (_gate_ask(g) for g in (gates if isinstance(gates, list) else [])[:MAX_GATES]) if a]
    return True, asks


def _fetch_runner_asks(runner, now):
    """Sources A + B under one deadline. ``runner_available`` follows the bot list alone."""
    deadline = time.monotonic() + LIST_BUDGET_SEC
    info = dict(runner_available=False, gates_available=False, partial=False, bots_queried=0)
    pool = ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix='tt-blocked-asks')
    try:
        gate_future = pool.submit(_fetch_gates, runner, deadline)
        ok, data, _err = _run_json(runner, ['bot', 'list', '--json'], deadline=deadline)
        names = []
        if ok:
            info['runner_available'] = True
            body = _result(data)
            bots = body.get('bots') if isinstance(body, dict) else body
            seen = set()
            for bot in bots if isinstance(bots, list) else []:
                if not isinstance(bot, dict) or bot.get('paused') is True:
                    continue
                name = bot.get('name')
                if not isinstance(name, str) or not BOT_NAME_RE.fullmatch(name) or name in seen:
                    continue  # a name that fails the whitelist never reaches an argv
                seen.add(name)
                names.append(name)
            if len(names) > MAX_BOTS:
                names, info['partial'] = names[:MAX_BOTS], True
        item_futures = [pool.submit(_fetch_bot_items, runner, name, deadline, now) for name in names]
        info['bots_queried'] = len(item_futures)
        wait_futures([gate_future, *item_futures], timeout=max(0.0, deadline - time.monotonic()) + 0.25)
        asks, seen_ids = [], set()
        for future in item_futures:
            if not future.done():
                info['partial'] = True
                continue
            try:
                fine, rows = future.result()
            except Exception:
                fine, rows = False, []
            if not fine:
                info['partial'] = True
            for ask in rows:
                if ask['ask_id'] not in seen_ids:
                    seen_ids.add(ask['ask_id'])
                    asks.append(ask)
        if gate_future.done():
            try:
                fine, rows = gate_future.result()
            except Exception:
                fine, rows = False, []
            info['gates_available'] = bool(fine)
            asks.extend(rows)
        return asks, info
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


# ---------------------------------------------------------------- source C: local tasks

def _fetch_task_asks(db_path, owner_aliases):
    """Open, unpaused tasks that wait on the owner. Returns (asks, known project codes); never raises."""
    aliases = tuple(str(a).lower() for a in (owner_aliases or ()) if isinstance(a, str) and a)
    marks = ','.join('?' * len(aliases))
    owner_wait = f"lower(coalesce(t.wait_for,'')) IN ({marks})" if aliases else '0'
    sql = f"""SELECT t.id, t.project, t.title, t.state, t.priority, t.wait_for, t.next_action, t.last_action,
                     t.last_at, t.handoff_ref, t.segment, {owner_wait} AS owner_wait,
                     (SELECT count(*) FROM card c WHERE c.task_id=t.id AND c.status='open') AS open_cards,
                     (SELECT max(e.happened_at) FROM event e
                       WHERE e.task_id=t.id AND e.source='ui' AND e.kind=?) AS answered_at
              FROM task t
              WHERE t.state!='closed' AND t.paused=0
                AND (t.state IN ('decision','blocked') OR {owner_wait}
                     OR EXISTS (SELECT 1 FROM card c WHERE c.task_id=t.id AND c.status='open'))
              ORDER BY t.priority, t.last_at DESC, t.id LIMIT ?"""
    args = (*aliases, OWNER_ANSWER_KIND, *aliases, MAX_TASK_ASKS)
    try:
        with contextlib.closing(store_module.connection(db_path, True)) as db:
            db.execute('BEGIN')
            rows = db.execute(sql, args).fetchall()
            projects = [r[0] for r in db.execute(
                "SELECT DISTINCT project FROM task WHERE state!='closed' AND project!='' LIMIT 400").fetchall()]
    except (sqlite3.Error, OSError):
        return [], [], 0
    asks, answered = [], 0
    for r in rows:
        if r['answered_at'] is not None and int(r['answered_at']) >= int(r['last_at'] or 0):
            answered += 1  # the owner already replied to this state of the task; it returns when the task moves on
            continue
        meta = sense_module.parse_handoff_ref(r['handoff_ref'])
        item_ref = meta.get('item', '')
        item_number = int(item_ref) if item_ref.isdigit() and 1 <= int(item_ref) <= MAX_ITEM_NUMBER else None
        state = r['state']
        if state == 'decision':
            why = '等你拍板'
        elif r['owner_wait']:
            why = '等你回覆'
        elif state == 'blocked':
            why = '流程卡住'
        else:
            why = '有確認卡等你回覆'
        wait_for = _clean(r['wait_for'], 200)
        next_action = _clean(r['next_action'], 300)
        question = next_action or wait_for or why
        context_bits = [why, _clean(r['last_action'], 200)]
        if r['open_cards']:
            context_bits.append('另有確認卡，請到任務詳情回覆')
        asks.append(dict(
            ask_id=f"tt_task:{r['id']}", kind='tt_task', bot_name='', item_number=item_number,
            gate_id=None, task_id=r['id'], project=_clean(r['project'], 64),
            title=_clean(r['title'], 200) or r['id'],
            context=' · '.join(b for b in context_bits if b),
            question=question, options=[],
            updated_at=int(r['last_at'] or 0),
            can_answer=True, snoozed=False, event_id='', item_version=None, state=state,
            linked_task_ids=[],
        ))
    return asks, [str(p) for p in projects if p], answered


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


def _merge(runner_asks, task_asks, projects):
    """One list: a local task that links a listed runner item folds into that item (never shown twice)."""
    by_item = {a['item_number']: a for a in runner_asks if a['kind'] == 'runner_item'}
    merged = list(runner_asks)
    for task in task_asks:
        target = by_item.get(task['item_number']) if task['item_number'] is not None else None
        if target is None:
            merged.append(task)
            continue
        target['linked_task_ids'].append(task['task_id'])
        if not target['task_id']:
            target['task_id'] = task['task_id']
        if not target['project']:
            target['project'] = task['project']
    for ask in merged:
        if ask['kind'] != 'tt_task' and not ask['project']:
            ask['project'] = _guess_project(ask['bot_name'], projects)
    order = {kind: i for i, kind in enumerate(KINDS)}
    merged.sort(key=lambda a: (bool(a['snoozed']), order[a['kind']], -int(a['updated_at'] or 0), a['ask_id']))
    return merged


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


def list_blocked_asks(db_path, refresh=False, owner_aliases=('owner',), runner=None):
    """Normalized asks from the three sources. Always a 200-shaped dict; runner trouble only degrades it."""
    key = (str(db_path), tuple(owner_aliases or ()), id(runner) if runner is not None else 0)

    def cached():
        with _lock:
            hit = _cache.get(key)
        return hit[1] if hit and time.monotonic() - hit[0] < CACHE_TTL_SEC else None

    if not refresh:
        hit = cached()
        if hit is not None:
            return dict(hit, cached=True)
    asked_at = time.monotonic()
    with _refresh_lock:  # one refresh at a time; whoever waited behind it reuses what it fetched
        with _lock:
            hit = _cache.get(key)
        if hit and (hit[0] >= asked_at or (not refresh and time.monotonic() - hit[0] < CACHE_TTL_SEC)):
            return dict(hit[1], cached=True)
        now = int(time.time())
        active = runner if runner is not None else default_runner()
        info = dict(runner_available=False, gates_available=False, partial=False, bots_queried=0)
        runner_asks = []
        if active is not None:
            try:
                runner_asks, info = _fetch_runner_asks(active, now)
            except Exception:
                runner_asks = []
        task_asks, projects, task_answered = _fetch_task_asks(db_path, owner_aliases)
        asks, hidden = _drop_answered(_merge(runner_asks, task_asks, projects))
        payload = dict(
            ok=True, updated_at=now, runner_available=info['runner_available'],
            gates_available=info['gates_available'], partial=info['partial'],
            answered_recent=hidden + task_answered, asks=asks,
        )
        with _lock:
            _cache.clear()
            _cache[key] = (time.monotonic(), payload)
            _listed.clear()
            for ask in asks:
                _listed[ask['ask_id']] = dict(
                    fingerprint=_fingerprint(ask), bot_name=ask['bot_name'], event_id=ask.get('event_id') or '')
        return dict(payload, cached=False)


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
    store_module.require(isinstance(kind, str) and kind in KINDS, 400, 'invalid_kind', '不支援的提問類型')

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

    out = dict(kind=kind, request_id=request_id, answer_text=answer_text, selected_option=selected,
               bot_name=None, item_number=None, gate_id=None, task_id=None)
    if kind == 'runner_item':
        bot = data.get('bot_name')
        store_module.require(isinstance(bot, str) and bool(BOT_NAME_RE.fullmatch(bot)), 400, 'invalid_bot', 'bot_name 格式錯誤')
        number = data.get('item_number')
        store_module.require(
            isinstance(number, int) and not isinstance(number, bool) and 1 <= number <= MAX_ITEM_NUMBER,
            400, 'invalid_item', 'item_number 須為正整數',
        )
        out.update(bot_name=bot, item_number=number, ask_id=f'runner_item:{number}')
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
    if req['kind'] == 'runner_item' and known and known.get('bot_name') and known['bot_name'] != req['bot_name']:
        # The listing names another asker for this item: never route an answer to a bot the page did not show
        return 409, dict(ok=False, code='ask_changed', message='這則提問的對象已變更，請重新整理後再回覆')
    if req['kind'] == 'runner_item':
        argv = [
            'orchestration', 'send',
            '--to', f"bot:{req['bot_name']}",
            '--item', str(req['item_number']),
            '--type', 'handoff',
            '--subject', f"Owner decision on item #{req['item_number']}",
            '--body-file', '-',
            '--retry-request', req['request_id'],
            '--json',
        ]
        stdin_text = _item_body(req, known)
    else:
        argv = [
            'orchestration', 'gate-resolve',
            '--id', req['gate_id'],
            f'--resolution={_answer_line(req)}',
            '--retry-request', req['request_id'],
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


def _answer_task(db_path, req, hub_path, relay_config_path):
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
            message=message, hub_path=hub_path, relay_config_path=relay_config_path,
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


def answer_blocked_ask(db_path, data, hub_path=None, relay_config_path=None, runner=None):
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
            result = _answer_task(db_path, req, hub_path, relay_config_path)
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
