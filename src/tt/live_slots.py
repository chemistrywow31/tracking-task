"""track slots (spec tt-slot-count-live-runner, PR-S1): free slots per role from live Orca state, read-only.

A session counts when its Orca agent is `working` or a saved task on its handle has runner='active'. read_orca() is
the only Orca access (`agent list`, `terminal list`); compute() is pure over (db, snapshot, caps, now) so the panel can
replay a saved snapshot and get the same numbers. Nothing here writes the DB."""
from tt import compat
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time

ACTIVE = ('claiming', 'running', 'saved')
ACTIVE_SQL = '(%s)' % ','.join("'%s'" % s for s in ACTIVE)
ROLES = ('dev', 'spec', 'review')
POOLS = dict(dev='cc-dev', spec='agy-spec', review='review')
DEFAULT_CAPS = {'cc-dev': 4, 'agy-spec': 3, 'review': 4, 'global_max': 12}
REVIEW_ID = re.compile(r'-review(-\d+)?$')
SPEC_ID = re.compile(r'-(spec|plan)(-v\d+)?$|-(spec|plan)-')


class SlotsError(Exception):
    """orca_unavailable / slots_config_invalid; the CLI turns it into a Refusal (exit 3)."""
    def __init__(self, code, message, detail):
        super().__init__(message)
        self.code, self.message, self.detail = code, message, detail


# ---------------------------------------------------------------- config

def caps(profile):
    """Caps from profile mechanism_v2.slots (the post-005 key); missing keys take the defaults 4/3/4/12."""
    block = profile.get('mechanism_v2') if isinstance(profile, dict) else None
    raw = block.get('slots') if isinstance(block, dict) else None
    if raw is not None and not isinstance(raw, dict) or block is not None and not isinstance(block, dict):
        raise SlotsError('slots_config_invalid', 'mechanism_v2.slots 必須是物件', dict(key='mechanism_v2.slots'))  # gitleaks:allow
    raw = raw or {}
    out = {}
    for key, default in DEFAULT_CAPS.items():
        value = raw.get(key, default)
        if type(value) is not int or not 0 <= value <= 64:
            raise SlotsError('slots_config_invalid', '空位上限必須是 0..64 的整數', dict(key=key))
        out[key] = value
    ignore = raw.get('ignore_handles', [])
    if not isinstance(ignore, list) or not all(isinstance(h, str) and h for h in ignore):
        raise SlotsError('slots_config_invalid', 'ignore_handles 必須是字串陣列', dict(key='ignore_handles'))
    return dict(dev=out['cc-dev'], spec=out['agy-spec'], review=out['review'], global_max=out['global_max'],
                source='profile' if 'slots' in (block or {}) else 'default', ignore_handles=ignore)


def orca_timeout(value):
    """Orca call timeout in seconds from $TT_ORCA_TIMEOUT (default 10); anything but a positive number is refused."""
    try:
        seconds = float(value or 10)
    except ValueError:
        seconds = -1
    if not (math.isfinite(seconds) and seconds > 0):
        raise SlotsError('slots_config_invalid', 'TT_ORCA_TIMEOUT 必須是正數（秒）', dict(key='TT_ORCA_TIMEOUT'))
    return seconds


# ---------------------------------------------------------------- Orca (read-only)

def _down(stage, cause):
    return SlotsError('orca_unavailable', 'Orca 讀不到，本輪不派 (orca unavailable)', dict(stage=stage, cause=cause))


def _orca(binary, args, stage, timeout):
    """One `orca <args> --json` call in its own process group; the reply's result object, or SlotsError."""
    def down(cause):
        return _down(stage, cause)
    try:
        proc = subprocess.Popen([binary, *args, '--json'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        raise down('not_found')
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate()
        raise down('timeout')
    if proc.returncode != 0:
        raise down('exit:%d' % proc.returncode)
    try:
        reply = json.loads(out.decode('utf-8'))
    except ValueError:
        raise down('bad_json')
    result = reply.get('result') if isinstance(reply, dict) else None
    if not isinstance(reply, dict) or reply.get('ok') is not True or not isinstance(result, dict):
        raise down('not_ok')
    if result.get('truncated') is not False:
        raise down('truncated')
    return result


def read_orca(binary, timeout, self_handle, ignore_handles, now):
    """Normalized snapshot: local agents only, each with its terminal handle (paneKey = recordedPaneKey, else
    tabId:leafId) or join 'unmatched'; no titles, messages or previews. The handles not to count (the caller's own
    terminal, then the profile's ignore_handles) are stored with it, so a replay excludes the same sessions."""
    if not binary:
        raise _down('agent_list', 'not_found')
    agents = _orca(binary, ('agent', 'list'), 'agent_list', timeout)
    terms = _orca(binary, ('terminal', 'list'), 'terminal_list', timeout)
    # A reply of another shape must never read as "nothing is working" (every slot free): fail closed instead.
    scope = agents.get('hostScope') if isinstance(agents.get('hostScope'), dict) else {}
    hosts = [h for h in scope.get('hostIds') or () if isinstance(h, str)]
    if not isinstance(agents.get('agents'), list) or not hosts:
        raise _down('agent_list', 'bad_shape')
    if not isinstance(terms.get('terminals'), list):
        raise _down('terminal_list', 'bad_shape')
    # Agents listed but none on a local host. The local host always runs the local coordinator agent, so this reading is not
    # trustworthy (host ids may have changed shape): when it cannot be read accurately, nothing is dispatched.
    if agents['agents'] and not any(isinstance(a, dict) and a.get('hostId') in hosts for a in agents['agents']):
        raise _down('agent_list', 'no_local_agent')
    omitted = sorted({h for s in (scope, terms.get('hostScope') or {}) if isinstance(s, dict)
                      for h in s.get('omittedHostIds') or () if isinstance(h, str)})
    recorded, leaf = {}, {}
    for t in terms['terminals']:
        if not isinstance(t, dict) or not isinstance(t.get('handle'), str):
            continue
        if isinstance(t.get('recordedPaneKey'), str):
            recorded[t['recordedPaneKey']] = t['handle']
        if isinstance(t.get('tabId'), str) and isinstance(t.get('leafId'), str):
            leaf['%s:%s' % (t['tabId'], t['leafId'])] = t['handle']
    rows = []
    for a in agents['agents']:
        if not isinstance(a, dict) or a.get('hostId') not in hosts:
            continue
        pane = a.get('paneKey')
        handle = (recorded.get(pane) or leaf.get(pane)) if a.get('kind') == 'terminal' and isinstance(pane, str) else None
        join = 'recorded' if handle and pane in recorded else 'tableaf' if handle else 'unmatched'
        rows.append(dict(orca_session=a.get('orcaSessionId'), kind=a.get('kind'), agent=a.get('agent'),
                         state=a.get('state'), updated_at=a.get('updatedAt'), handle=handle, join=join))
    excluded = list(dict.fromkeys(h for h in (self_handle, *ignore_handles) if h))
    return dict(taken_at=now, host_ids=hosts, omitted_hosts=omitted, agents=rows, self_handle=self_handle or None,
                excluded_handles=excluded)


def save(snapshot, folder):
    """Atomic write of <folder>/orca-snapshot.json (dir 0700, file 0600); the only write of track slots."""
    folder = Path(folder)
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(folder, 0o700)
    fd, tmp = tempfile.mkstemp(prefix='.orca-snapshot.', dir=folder)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            compat.fchmod(stream.fileno(), 0o600)
            json.dump(snapshot, stream, ensure_ascii=False)
        os.replace(tmp, folder/'orca-snapshot.json')
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise
    return folder/'orca-snapshot.json'


# ---------------------------------------------------------------- compute (pure)

def _has_table(db, name):
    return db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def role_of(db, t, delivery):
    """N-f role (mechanism-v2 :884-886) cut to dev / spec / review, plus 'ship' (global only)."""
    if t['segment'] == 'ship':
        return 'ship'
    if t['segment'] == 'spec':
        return 'spec'
    if t['segment'] is None and (t['id'] in delivery or SPEC_ID.search(t['id']) or db.execute(
            "SELECT 1 FROM task_model WHERE task_id=? AND segment='spec'", (t['id'],)).fetchone()):
        return 'spec'
    return 'review' if REVIEW_ID.search(t['id']) else 'dev'


def _bound(db, handle):
    rank = "CASE WHEN state IN " + ACTIVE_SQL + " THEN 0 WHEN state IN ('review','blocked','decision') THEN 1 ELSE 2 END"
    return db.execute('SELECT * FROM task WHERE term=? AND state!=? ORDER BY %s, last_at DESC, id LIMIT 1' % rank,
                      (handle, 'closed')).fetchone()


def _why_not(db, t, gates, busy):
    """First exclusion tag (mechanism-v2 :708 plus term_busy), None when dispatchable."""
    if t['paused']:
        return 'paused'
    parent = db.execute('SELECT parent FROM unmet WHERE child=? ORDER BY parent LIMIT 1', (t['id'],)).fetchone()
    if parent:
        return 'unmet_dep:%s' % parent[0]
    if t['id'] in gates:
        return 'gate_open:%s' % t['id']
    if t['wait_for'] is not None:
        return 'owner_gate:%s' % t['wait_for']
    if db.execute("SELECT 1 FROM card WHERE task_id=? AND status='open'", (t['id'],)).fetchone():
        return 'owner_gate:card'
    if t['term'] and t['term'] in busy:
        return 'term_busy'
    return None


def _limit(free, cap, used):
    return None if free > 0 else 'pool' if cap - used <= 0 else 'global_max'


def compute(db, snapshot, cfg, now, limit=3, explain=False):
    """tt.slots.v1 from a normalized Orca snapshot (read_orca or a saved file) and a read-only DB connection."""
    excluded_handles = set(snapshot.get('excluded_handles') or ())
    delivery = {r[0] for r in db.execute('SELECT DISTINCT task_id FROM spec_delivery')} \
        if _has_table(db, 'spec_delivery') else set()
    gates = {r[0] for r in db.execute("SELECT DISTINCT task_id FROM spec_delivery WHERE status='gated'")} \
        if delivery else set()
    agents = snapshot.get('agents') or []
    orca_state = {}
    sessions = {}  # key -> dict(handle, reason, agent row)
    for index, a in enumerate(agents):
        if a.get('handle'):
            orca_state.setdefault(a['handle'], a.get('state'))
            if a.get('state') == 'working':
                orca_state[a['handle']] = 'working'
        if a.get('state') != 'working':
            continue
        key = a['handle'] or 'agent:%d' % index  # no handle: one session per agent row, never merged
        sessions.setdefault(key, dict(handle=a['handle'], reason='orca_working', agent=a))
    for (handle,) in db.execute("SELECT DISTINCT term FROM task WHERE state='saved' AND runner='active' AND term IS NOT NULL"):
        sessions.setdefault(handle, dict(handle=handle, reason='runner_active', agent=None))
    excluded = []
    roles = {r: dict(pool=POOLS[r], cap=cfg[r], used=0, sessions=[]) for r in ROLES}
    other = []
    counted = set()
    for key in sorted(sessions):
        s = sessions[key]
        handle, agent = s['handle'], s['agent'] or {}
        if handle in excluded_handles:
            excluded.append(dict(handle=handle, why='self' if handle == snapshot.get('self_handle') else 'ignored'))
            continue
        t = _bound(db, handle) if handle else None
        if t is None:
            other.append(dict(handle=handle, orca_session=agent.get('orca_session'), bucket='unbound',
                              kind=agent.get('kind'), agent=agent.get('agent'), join=agent.get('join')))
            continue
        counted.add(handle)
        role = role_of(db, t, delivery)
        row = dict(handle=handle, task=t['id'], tt_state=t['state'], reason=s['reason'], agent=agent.get('agent'),
                   tt_state_mismatch=s['reason'] == 'orca_working' and t['state'] not in ACTIVE)
        if role == 'ship':
            other.append(dict(row, bucket='ship', orca_session=agent.get('orca_session'), kind=agent.get('kind')))
        else:
            roles[role]['sessions'].append(row)
    for r in ROLES:
        roles[r]['used'] = len(roles[r]['sessions'])
    used_other = len(other)
    global_used = sum(roles[r]['used'] for r in ROLES) + used_other
    gmax = cfg['global_max']
    reserve = max(0, cfg['review'] - roles['review']['used'])
    free_non_review = max(0, gmax - reserve - global_used)
    free_review_global = max(0, gmax - global_used)
    for r in ROLES:
        x = roles[r]
        room = free_review_global if r == 'review' else free_non_review
        x['free'] = 0 if x['used'] > x['cap'] else max(0, min(x['cap'] - x['used'], room))
        x['limit'] = _limit(x['free'], x['cap'], x['used'])
        x['over_cap'] = x['used'] > x['cap']
    # Ready lists.
    busy = {r[0] for r in db.execute('SELECT term FROM task WHERE state IN %s AND term IS NOT NULL' % ACTIVE_SQL)}
    lists = {r: [] for r in ROLES}
    skipped = {r: [] for r in ROLES}
    for t in db.execute("SELECT * FROM task WHERE state='ready' ORDER BY priority, sort_key, id"):
        role = role_of(db, t, delivery)
        if role == 'ship':
            continue
        why = _why_not(db, t, gates, busy)
        if why:
            skipped[role].append(dict(task=t['id'], why=why))
        else:
            lists[role].append(dict(task=t['id'], project=t['project'], priority=t['priority'], sort_key=t['sort_key'],
                                    rev=t['rev'], pick=False, **({'kind': 'ready'} if role == 'review' else {})))
    for t in db.execute("SELECT * FROM task WHERE state='review' AND paused=0 ORDER BY priority, sort_key, id"):
        lists['review'].append(dict(task=t['id'], project=t['project'], priority=t['priority'], sort_key=t['sort_key'],
                                    rev=t['rev'], pick=False, kind='awaiting_review'))
    # Pickable review rows first: tasks only waiting for a reviewer must never push one out of the shown rows.
    lists['review'].sort(key=lambda x: (x['kind'] != 'ready', x['priority'], x['sort_key'], x['task']))
    shown = {r: lists[r][:limit] for r in ROLES}
    # Joint pick over the shown rows: dev and spec share free_non_review; review uses what global space is left.
    left = {r: roles[r]['free'] for r in ROLES}
    shared = free_non_review
    picked = 0
    for x in sorted(((r, x) for r in ('dev', 'spec') for x in shown[r]),
                    key=lambda p: (p[1]['priority'], p[1]['sort_key'], p[1]['task'])):
        r, row = x
        if left[r] > 0 and shared > 0:
            row['pick'] = True
            left[r] -= 1
            shared -= 1
            picked += 1
    room = min(roles['review']['free'], free_review_global - picked)
    for row in shown['review']:
        if row['kind'] == 'ready' and room > 0:
            row['pick'] = True
            room -= 1
    for r in ROLES:
        counts = {}
        for e in skipped[r]:
            tag = e['why'].split(':', 1)[0]
            counts[tag] = counts.get(tag, 0) + 1
        roles[r].update(ready_total=len(lists[r]), ready=shown[r], excluded_counts=counts)
        if explain:
            roles[r]['excluded'] = skipped[r]
    roles['review']['awaiting_total'] = sum(1 for x in lists['review'] if x['kind'] == 'awaiting_review')
    # Tasks tt shows as live whose session is not counted (cleanup hints only).
    idle = []
    for t in db.execute('SELECT * FROM task WHERE state IN %s ORDER BY id' % ACTIVE_SQL):
        if t['term'] in excluded_handles or t['term'] in counted:
            continue
        role = role_of(db, t, delivery)
        idle.append(dict(task=t['id'], tt_state=t['state'], term=t['term'], role='other' if role == 'ship' else role,
                         orca_state=(orca_state.get(t['term'], 'absent') if t['term'] else None)))
    working = sum(1 for a in agents if a.get('state') == 'working')
    return {'schema': 'tt.slots.v1', 'generated_at': now,
            'orca': dict(ok=True, source='live', taken_at=snapshot.get('taken_at'), agents=len(agents), working=working,
                         omitted_hosts=list(snapshot.get('omitted_hosts') or [])),
            'caps': {k: cfg[k] for k in ('dev', 'spec', 'review', 'global_max', 'source')},
            'global': dict(used=global_used, free=max(0, gmax - global_used), reserved_for_review=reserve,
                           free_non_review=free_non_review),
            'roles': roles, 'other': dict(used=used_other, sessions=other), 'tt_active_not_working': idle,
            'excluded': excluded}


# ---------------------------------------------------------------- text

def clock(ts):
    return time.strftime('%H:%M:%S', time.localtime(ts)) if isinstance(ts, (int, float)) else '?'


def text(out):
    """Plain-Chinese lines for people; no field names or codes."""
    lines = ['空位（Orca 讀取 %s，本機）' % clock(out['orca']['taken_at'])]
    for r in ROLES:
        x = out['roles'][r]
        picks = [row['task'] for row in x['ready'] if row['pick']]
        waiting = x.get('awaiting_total', 0)
        rest = x['ready_total'] - len(picks) - waiting
        tail = '、'.join(picks) if picks else '無'
        if rest > 0:
            tail += '（再 %d 筆候補）' % rest
        if waiting:
            tail += '；待審 %d 筆' % waiting
        lines.append('%-7s %d/%d 在跑，可派 %d  → %s' % (r, x['used'], x['cap'], x['free'], tail))
    g = out['global']
    lines.append('全部    %d/%d（審查保留 %d 席）；未綁 tt %d；tt 顯示執行中但 Orca 閒置 %d' % (
        g['used'], out['caps']['global_max'], g['reserved_for_review'],
        sum(1 for s in out['other']['sessions'] if s['bucket'] == 'unbound'), len(out['tt_active_not_working'])))
    return '\n'.join(lines)
