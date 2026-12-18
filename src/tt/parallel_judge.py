"""task-parallel external judgment (spec §4): anonymous v1 JSON contract, request queue, isolated
offline adapter process, strict validation and the strict merge with the rule baseline.

Only adapters the owner registered in the private profile run (paths.judge_config). The request carries
aliases and enums only: no titles, paths, area/resource names, task or repo IDs. The alias map stays in
parallel_request.alias_map. Nothing here changes task state, rev or wakes.
"""
import hashlib
import json
import os
import secrets
import signal
import subprocess
import tempfile
import uuid

from . import task_parallel as rules

SOURCE = 'track-parallel'
VERDICTS = ('can_parallel', 'must_serial', 'unknown')
CODES = ('independent', 'dependency', 'overlap', 'resource', 'capacity', 'missing', 'insufficient_context',
         'serial_policy')
ROLES = ('target', 'peer', 'active', 'ancestor')
WIRE_LIMIT = 256 * 1024
MAX_TARGETS, MAX_TASKS = 128, 256
REAP_GRACE = 0.5  # seconds to collect the killed process group before giving up on its pipes


class JudgeError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def digest(value):
    return hashlib.sha256(rules.canonical(value).encode('utf-8')).hexdigest()


# --- request ------------------------------------------------------------------------------------------

def build_request(snap, result, targets):
    """Aliased body (without request_id/context) and the private alias map, for the chosen targets."""
    tasks = {t['id']: t for t in snap['tasks']}
    policy = snap['policy']
    actives = sorted(t['id'] for t in snap['tasks'] if t['state'] in rules.ACTIVE)
    parents = sorted({e['parent'] for e in snap['edges'] if e['child'] in targets and e['parent'] in tasks})
    peers = sorted(tid for tid in result['tasks'] if tid not in targets)
    order, role = [], {}
    for group, name in ((sorted(targets), 'target'), (peers, 'peer'), (actives, 'active'), (parents, 'ancestor')):
        for tid in group:
            if tid not in role:
                role[tid] = name
                order.append(tid)
    if len(targets) > MAX_TARGETS or len(order) > MAX_TASKS:
        raise JudgeError('input_limit', '送審的任務數超過上限')
    alias = {tid: 'T%d' % (i + 1) for i, tid in enumerate(order)}
    ranges, locks = {}, {}
    for tid in order:
        scope = tasks[tid]['scope'] or {}
        for item in scope.get('touches') or ():
            ranges.setdefault(rules.canonical(item), None)
        for item in scope.get('resources') or ():
            locks.setdefault(item['key'], None)
    ranges = {k: 'R%d' % (i + 1) for i, k in enumerate(sorted(ranges))}
    locks = {k: 'L%d' % (i + 1) for i, k in enumerate(sorted(locks))}
    occupied, held = {}, set()
    for tid in actives:
        scope = tasks[tid]['scope']
        if scope and scope.get('resources') is not None and not rules.missing_fields(tasks[tid]):
            for k, n in (rules.need(tasks[tid], policy) or {}).items():
                occupied[k] = occupied.get(k, 0) + n
            held |= {r['key'] for r in scope['resources'] if r['mode'] == 'exclusive'}
    body_tasks = []
    for tid in order:
        t, scope = tasks[tid], tasks[tid]['scope']
        known = scope is not None and scope['depends_known'] and not scope['pending_parents']
        deps = sorted({alias[e['parent']] for e in snap['edges'] if e['child'] == tid and e['parent'] in alias})
        entry = result['tasks'].get(tid)
        body_tasks.append(dict(
            id=alias[tid], role=role[tid], depends_on=deps if known else None,
            touches=None if not scope or scope['touches'] is None else sorted(ranges[rules.canonical(i)] for i in scope['touches']),
            resources=None if not scope or scope['resources'] is None else [
                dict(lock=locks[r['key']], mode=r['mode'], units=r['units']) for r in scope['resources']],
            missing_fields=rules.missing_fields(t), eligible=bool(entry and entry['eligible'])))
    relations = []
    for e in snap['edges']:
        if e['child'] in alias and e['parent'] in alias:
            relations.append(dict(**{'from': alias[e['parent']], 'to': alias[e['child']],
                                     'kind': 'met' if e['met'] else 'unmet'}))
    for i, x in enumerate(order):
        for y in order[i + 1:]:
            a, b = tasks[x], tasks[y]
            if a['scope'] and b['scope'] and a['scope']['touches'] is not None and b['scope']['touches'] is not None:
                o = rules.overlap(a['scope']['touches'], b['scope']['touches'], policy)
                if o:
                    relations.append({'from': alias[x], 'to': alias[y], 'kind': 'overlap' if o[0] == 'overlap' else 'uncertain'})
            if a['project'] == b['project'] and 'serial' in (a['parallel'], b['parallel']):
                relations.append({'from': alias[x], 'to': alias[y], 'kind': 'segment_serial'})
    relations.sort(key=lambda r: (r['from'], r['to'], r['kind']))
    body = dict(schema_version=1, targets=[alias[t] for t in sorted(targets)], tasks=body_tasks, relations=relations,
                locks=[dict(id=locks[k], capacity=policy['resources'].get(k, 0), occupied=occupied.get(k, 0),
                            exclusive_held=k in held, known=k in policy['resources']) for k in sorted(locks)],
                max_parallel=policy['max_parallel'], active_count=len(actives))
    private = dict(tasks={a: t for t, a in alias.items()}, ranges={a: k for k, a in ranges.items()},
                   locks={a: k for k, a in locks.items()})
    return body, private


def event(db, request_id, kind, task_id, now, evidence):
    db.execute('INSERT OR IGNORE INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref) '
               'VALUES (?,?,?,?,?,?,?,?)', (SOURCE, '%s:%s:%s' % (request_id, kind, task_id or '-'), task_id,
                                            request_id, kind, now, now, rules.canonical(evidence)))


def enqueue(db, snap, result, targets, harness, trigger, now, adapters, attempt=1):
    """Inside the caller's write transaction: record the request, the rule baseline and parallel_requested.
    Same operation key with the same payload returns the existing row; a different payload is a conflict."""
    targets = sorted(set(targets))
    if not targets or any(t not in result['tasks'] for t in targets):
        raise JudgeError('judge_invalid', '送審對象必須是目前列表中的 ready／waiting 任務')
    body, private = build_request(snap, result, targets)
    selection, payload = digest(targets), digest(dict(body=body, private=private))
    if len(rules.canonical(body)) > WIRE_LIMIT - 1024:
        raise JudgeError('input_limit', '送審內容超過 256 KiB')
    key = (result['snapshot_hash'], harness, selection, attempt)
    old = db.execute('SELECT * FROM parallel_request WHERE snapshot_hash=? AND harness=? AND selection_hash=? AND attempt=?',
                     key).fetchone()
    if old:
        if old['payload_hash'] != payload:
            raise JudgeError('request_reused', '同一請求鍵的內容不同')
        return dict(old), False
    request_id = str(uuid.uuid4())
    adapter = adapters.get(harness)
    status, error = ('queued', None) if adapter else ('unavailable', 'harness_unregistered')
    db.execute('''INSERT INTO parallel_request(request_id,snapshot_hash,selection_hash,payload_hash,context_token,harness,
                  trigger_source,attempt,status,queued_at,deadline,completed_at,error_code,alias_map,compared_set)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
               (request_id, key[0], selection, payload, secrets.token_hex(16), harness, trigger, attempt, status, now,
                now + (adapter['timeout'] if adapter else 0), None if adapter else now, error,
                rules.canonical(private), rules.canonical(body)))
    for tid in targets:
        rule = result['tasks'][tid]['rule']
        db.execute('INSERT INTO parallel_judgment VALUES (?,?,?,?,?,?,?,?,?)',
                   (request_id, tid, 'all', 'rule', key[0], rule['verdict'], rules.canonical(rule['reason']), now, request_id))
        event(db, request_id, 'parallel_requested', tid, now, dict(harness=harness, attempt=attempt, status=status,
                                                                   rule=rule['verdict'], snapshot_hash=key[0]))
    return request_row(db, request_id), True


def retry(db, request_id, now, adapters):
    """A new attempt in the same series (same snapshot and selection); refuses while one is still open."""
    old = db.execute('SELECT * FROM parallel_request WHERE request_id=?', (request_id,)).fetchone()
    if old is None:
        raise JudgeError('missing', '找不到請求')
    series = db.execute('SELECT * FROM parallel_request WHERE snapshot_hash=? AND harness=? AND selection_hash=? '
                        'ORDER BY attempt DESC', (old['snapshot_hash'], old['harness'], old['selection_hash'])).fetchall()
    if series[0]['status'] in ('queued', 'running', 'succeeded'):
        raise JudgeError('retry_invalid', '最新一次請求尚未失敗，不能重試')
    adapter = adapters.get(old['harness'])
    new_id = str(uuid.uuid4())
    status, error = ('queued', None) if adapter else ('unavailable', 'harness_unregistered')
    db.execute('''INSERT INTO parallel_request(request_id,snapshot_hash,selection_hash,payload_hash,context_token,harness,
                  trigger_source,attempt,status,queued_at,deadline,completed_at,error_code,alias_map,compared_set)
                  SELECT ?,snapshot_hash,selection_hash,payload_hash,?,harness,trigger_source,?,?,?,?,?,?,alias_map,compared_set
                  FROM parallel_request WHERE request_id=?''',
               (new_id, secrets.token_hex(16), series[0]['attempt'] + 1, status, now,
                now + (adapter['timeout'] if adapter else 0), None if adapter else now, error, request_id))
    for tid in targets_of(old):
        event(db, new_id, 'parallel_requested', tid, now, dict(harness=old['harness'], attempt=series[0]['attempt'] + 1,
                                                               status=status, retry_of=request_id))
    return request_row(db, new_id)


def targets_of(row):
    private, body = json.loads(row['alias_map']), json.loads(row['compared_set'])
    return [private['tasks'][a] for a in body['targets']]


def request_row(db, request_id):
    r = db.execute('SELECT * FROM parallel_request WHERE request_id=?', (request_id,)).fetchone()
    if r is None:
        raise JudgeError('missing', '找不到請求')
    out = {k: r[k] for k in ('request_id', 'harness', 'trigger_source', 'attempt', 'status', 'queued_at', 'deadline',
                             'completed_at', 'error_code', 'snapshot_hash')}
    out['targets'] = targets_of(r)
    out['judgments'] = [dict(task_id=j['task_id'], judged_by=j['judged_by'], verdict=j['verdict'],
                             reason=json.loads(j['reason'])) for j in db.execute(
        'SELECT * FROM parallel_judgment WHERE request_id=? ORDER BY task_id,judged_by', (request_id,))]
    return out


# --- adapter process ------------------------------------------------------------------------------------

def run_adapter(adapter, stdin_bytes):
    """Run the registered command with a clean environment and a throwaway HOME/cwd.
    Returns (stdout bytes or None, error_code or None). stderr is discarded."""
    with tempfile.TemporaryDirectory(prefix='tt-judge-') as home:
        env = {'PATH': '/usr/bin:/bin', 'HOME': home, 'TMPDIR': home, 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8'}
        try:
            proc = subprocess.Popen(adapter['argv'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, cwd=adapter['cwd'] or home, env=env,
                                    close_fds=True, start_new_session=True)
        except OSError:
            return None, 'spawn_failed'
        try:
            out, _ = proc.communicate(stdin_bytes, timeout=adapter['timeout'])
        except subprocess.TimeoutExpired:
            kill_group(proc)
            return None, 'timeout'
        if proc.returncode != 0:
            return None, 'exit_nonzero'
        if len(out) > WIRE_LIMIT:
            return None, 'output_limit'
        return out, None


def kill_group(proc):
    """Kill the process group this call started (start_new_session=True), then reap within REAP_GRACE.
    A process that left the group and still holds stdout cannot stall us: close the pipes and give up."""
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.communicate(timeout=REAP_GRACE)
    except subprocess.TimeoutExpired:
        for pipe in (proc.stdin, proc.stdout):
            try:
                if pipe:
                    pipe.close()
            except OSError:
                pass
        try:
            proc.wait(timeout=REAP_GRACE)
        except subprocess.TimeoutExpired:
            pass


def strict_json(raw):
    def pairs(items):
        keys = [k for k, _ in items]
        if len(keys) != len(set(keys)):
            raise ValueError('duplicate key')
        return dict(items)
    return json.loads(raw.decode('utf-8'), object_pairs_hook=pairs)


def validate(raw, body, request_id, context):
    """The whole response or nothing (§4 v1 contract). Returns {alias: result}."""
    try:
        data = strict_json(raw)
    except (UnicodeDecodeError, ValueError):
        raise JudgeError('response_invalid', '回應不是合法 JSON')

    def need(cond):
        if not cond:
            raise JudgeError('response_invalid', '回應不符合 v1 契約')
    need(isinstance(data, dict) and set(data) == {'schema_version', 'request_id', 'context', 'results'})
    need(data['schema_version'] == 1 and type(data['schema_version']) is int)
    need(data['request_id'] == request_id and data['context'] == context and isinstance(data['results'], list))
    aliases = {t['id'] for t in body['tasks']}
    out = {}
    for r in data['results']:
        need(isinstance(r, dict) and set(r) == {'task', 'peers', 'verdict', 'reason_codes', 'needs_fields'})
        need(r['task'] in body['targets'] and r['task'] not in out)
        need(isinstance(r['peers'], list) and all(isinstance(p, str) and p in aliases and p != r['task'] for p in r['peers'])
             and len(set(r['peers'])) == len(r['peers']))
        need(r['verdict'] in VERDICTS)
        need(isinstance(r['reason_codes'], list) and r['reason_codes'] and len(set(r['reason_codes'])) == len(r['reason_codes'])
             and all(c in CODES for c in r['reason_codes']))
        need(isinstance(r['needs_fields'], list) and len(set(r['needs_fields'])) == len(r['needs_fields'])
             and all(f in rules.FIELDS for f in r['needs_fields']))
        if r['verdict'] == 'can_parallel':
            need(r['peers'] and not r['needs_fields'])
        out[r['task']] = r
    need(set(out) == set(body['targets']))
    return out


def fail(db, row, code, now):
    db.execute("UPDATE parallel_request SET status='failed',error_code=?,completed_at=?,lease_holder=NULL,lease_token=NULL,"
               "lease_expires_at=NULL WHERE request_id=?", (code, now, row['request_id']))
    for tid in targets_of(row):
        event(db, row['request_id'], 'parallel_failed', tid, now, dict(error_code=code, attempt=row['attempt']))


def work_once(db, transaction, current_hash, adapters, now, clock, holder='track'):
    """Expire dead leases, lease the oldest queued request, run it outside any transaction, then write back.
    current_hash() -> snapshot hash of the live facts, checked again before accepting the answer."""
    with transaction(db):
        for row in db.execute("SELECT * FROM parallel_request WHERE status='running' AND lease_expires_at<?", (now,)).fetchall():
            fail(db, row, 'lease_expired', now)
        row = db.execute("SELECT * FROM parallel_request WHERE status='queued' ORDER BY queued_at,request_id LIMIT 1").fetchone()
        if row is None:
            return None
        adapter = adapters.get(row['harness'])
        if adapter is None:
            db.execute("UPDATE parallel_request SET status='unavailable',error_code='harness_unregistered',completed_at=? "
                       "WHERE request_id=?", (now, row['request_id']))
            return row['request_id']
        token = secrets.token_hex(16)
        db.execute("UPDATE parallel_request SET status='running',lease_holder=?,lease_token=?,lease_expires_at=?,deadline=? "
                   "WHERE request_id=?", (holder, token, now + adapter['timeout'] + 5, now + adapter['timeout'],
                                          row['request_id']))
    body = json.loads(row['compared_set'])
    wire = rules.canonical(dict(body, request_id=row['request_id'], context=row['context_token'])).encode('utf-8')
    out, error = run_adapter(adapter, wire)
    done = clock()
    with transaction(db):
        live = db.execute('SELECT * FROM parallel_request WHERE request_id=?', (row['request_id'],)).fetchone()
        if live['status'] != 'running' or live['lease_token'] != token:
            for tid in targets_of(row):  # late answer: keep the current value
                event(db, row['request_id'], 'parallel_stale', tid, done, dict(reason='lease_lost'))
            return row['request_id']
        if error is None:
            try:
                results = validate(out, body, row['request_id'], row['context_token'])
            except JudgeError as exc:
                error = exc.code
        if error:
            fail(db, live, error, done)
            return row['request_id']
        if current_hash() != row['snapshot_hash']:
            db.execute("UPDATE parallel_request SET status='stale',completed_at=?,lease_holder=NULL,lease_token=NULL,"
                       "lease_expires_at=NULL WHERE request_id=?", (done, row['request_id']))
            for tid in targets_of(row):
                event(db, row['request_id'], 'parallel_stale', tid, done, dict(reason='snapshot_changed'))
            return row['request_id']
        names = json.loads(row['alias_map'])['tasks']
        for alias_id, r in sorted(results.items()):
            tid, peers = names[alias_id], sorted(names[p] for p in r['peers'])
            write_judgment(db, row['request_id'], tid, peers, row['harness'], row['snapshot_hash'], r['verdict'],
                           r['reason_codes'], r['needs_fields'], done, row['request_id'])
            event(db, row['request_id'], 'parallel_returned', tid, done, dict(verdict=r['verdict'], codes=r['reason_codes']))
        db.execute("UPDATE parallel_request SET status='succeeded',completed_at=?,error_code=NULL,lease_holder=NULL,"
                   "lease_token=NULL,lease_expires_at=NULL WHERE request_id=?", (done, row['request_id']))
    return row['request_id']


def write_judgment(db, assessment, tid, peers, judged_by, snapshot, verdict, codes, needs, now, request_id):
    subject = 'all' if not peers else 'peers:' + digest(peers)[:32]
    reason = [dict(code=c, peers=peers, needs_fields=needs) for c in codes]
    db.execute('INSERT INTO parallel_judgment VALUES (?,?,?,?,?,?,?,?,?)',
               (assessment, tid, subject, judged_by, snapshot, verdict, rules.canonical(reason), now, request_id))


def manual(db, result, tid, peers, verdict, codes, now):
    """A local manual limit bound to this snapshot; never starts a process."""
    if tid not in result['tasks'] or any(p not in result['tasks'] and p not in result['active'] or p == tid for p in peers):
        raise JudgeError('judge_invalid', '人工判斷的任務或同伴不在目前快照')
    if verdict not in VERDICTS or not codes or any(c not in CODES for c in codes) or (verdict == 'can_parallel' and not peers):
        raise JudgeError('judge_invalid', '人工判斷的 verdict 或原因不合法')
    assessment = str(uuid.uuid4())
    write_judgment(db, assessment, tid, sorted(set(peers)), 'manual', result['snapshot_hash'], verdict, sorted(set(codes)),
                   [], now, None)
    event(db, assessment, 'parallel_manual', tid, now, dict(verdict=verdict, codes=sorted(set(codes))))
    return assessment


# --- strict merge -----------------------------------------------------------------------------------------

def latest(db, snapshot_hash):
    """Newest manual/external judgment per (task, source, subject) for this exact snapshot."""
    rows = db.execute("""SELECT * FROM parallel_judgment WHERE snapshot_hash=? AND judged_by!='rule'
                         ORDER BY judged_at,rowid""", (snapshot_hash,)).fetchall()
    out = {}
    for r in rows:
        out[(r['task_id'], r['judged_by'], r['subject_key'])] = dict(
            task_id=r['task_id'], judged_by=r['judged_by'], verdict=r['verdict'], reason=json.loads(r['reason']),
            judged_at=r['judged_at'], request_id=r['request_id'])
    return sorted(out.values(), key=lambda j: (j['task_id'], j['judged_by'], j['judged_at']))


def evaluate(snap, observed_at, judgments):
    """Rule baseline plus manual/external limits (§4 priority). Extra sources can only add limits:
    unknown keeps a task in 待補, must_serial splits it off, can_parallel never lifts a rule limit."""
    base = rules.judge(snap, observed_at)
    if not judgments:
        return base
    restrict = dict(unknown={}, solo={}, pairs={})
    for j in judgments:
        tid, peers = j['task_id'], j['reason'][0].get('peers') or []
        if tid not in base['tasks']:
            continue
        if j['verdict'] == 'unknown':
            restrict['unknown'].setdefault(tid, []).append(j['judged_by'])
        elif j['verdict'] == 'must_serial' and not peers:
            restrict['solo'].setdefault(tid, []).append(j['judged_by'])
        elif j['verdict'] == 'must_serial':
            for p in peers:
                restrict['pairs'].setdefault(frozenset((tid, p)), []).append(j['judged_by'])
    for k in restrict:
        restrict[k] = {key: sorted(set(v)) for key, v in restrict[k].items()}
    eff = rules.judge(snap, observed_at, restrict)
    out = dict(eff, tasks={})
    disagreements = []
    for tid, entry in base['tasks'].items():
        mine = [j for j in judgments if j['task_id'] == tid]
        ext = [j for j in mine if j['judged_by'] != 'manual']
        man = [j for j in mine if j['judged_by'] == 'manual']
        effective = dict(eff['tasks'][tid]['rule'], judged_by='effective')
        out['tasks'][tid] = dict(entry, external=ext[-1] if ext else None, manual=man[-1] if man else None,
                                 effective=effective, eligible=eff['tasks'][tid]['eligible'])
        rule_peers = set(next((r.get('peers', []) for r in entry['rule']['reason'] if r['code'] == 'independent'), []))
        for j in mine:
            peers = set(j['reason'][0].get('peers') or []) if j['reason'] else set()
            unproven = j['verdict'] == 'can_parallel' and (entry['rule']['verdict'] != 'can_parallel' or not peers <= rule_peers)
            if j['verdict'] != entry['rule']['verdict'] or unproven:
                disagreements.append(dict(task_id=tid, source=j['judged_by'], verdict=j['verdict'],
                                          rule=entry['rule']['verdict'], effective=effective['verdict'],
                                          warning='external_unproven' if unproven else None))
    out['disagreements'] = disagreements
    return out
