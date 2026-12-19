"""task-parallel spec delivery (spec §5): completion receipts, gate classification, owner release and the
atomic spec → dev hand-off. Every function runs inside the caller's write transaction (BEGIN IMMEDIATE).

Nothing here acts unless migration 003 is installed and the private profile has a valid
task_parallel.spec_delivery block; automatic hand-off additionally needs task_parallel.spec_auto_ready.

Owner receipt format (v1). The gate is released by an owner decision bound to exactly these fields,
serialised as canonical UTF-8 JSON (sorted keys, no spaces):
  {"v":1,"task":..,"spec_run":..,"version":..,"artifact_hash":..,"gate_codes":[..],"policy_hash":..,
   "challenge":..,"decision":"approve"|"deny"}
Until the owner chooses a signing key and channel, the only release path is `track spec gate resolve`
with the challenge shown by `track spec gate show` and a reference to where the owner said it.
"""
from tt import compat
import hashlib
import json
import os
import re
import secrets
import stat

from . import migrate, milestones, paths
from .ui import store

SOURCE = 'tt-spec'
MAX_BYTES = 1024*1024
RETRY = (5, 30, 120)
TAG = r'[A-Za-z0-9][A-Za-z0-9_.-]{0,100}'
PLAN = re.compile(r'PLAN ('+TAG+r')')
STATUS_LINE = re.compile(r'(DONE|SAVED|BLOCKED|READY-LOCAL|PLAN-READY|PLAN) \S.*')
GATE_CODES = ('production-deploy', 'production-credentials', 'external-publication', 'beyond-subscription',
              'protected-repo-push', 'scope-unknown')
SAFE_ACTIONS = ('code', 'test', 'docs', 'review', 'plan', 'refactor', 'branch', 'local-commit', 'read')
RISK_ACTIONS = {'deploy': 'production-deploy', 'production-deploy': 'production-deploy', 'release': 'production-deploy',
                'credentials': 'production-credentials', 'secrets': 'production-credentials',
                'publish': 'external-publication', 'post': 'external-publication', 'announce': 'external-publication',
                'spend': 'beyond-subscription', 'purchase': 'beyond-subscription', 'subscribe': 'beyond-subscription'}
PUSH_ACTIONS = ('push', 'merge')


class SpecError(store.Error):
    def __init__(self, code, message, status=409, **fields):
        super().__init__(status, code, message, **fields)


def sha(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def active(db, config=None):
    config = config or paths.spec_config()
    return config['enabled'] and migrate.task_parallel_supported(db)


def require_active(db, config):
    if not migrate.task_parallel_supported(db):
        raise SpecError('task_parallel_unavailable', store.UNAVAILABLE)
    if not config['enabled']:
        raise SpecError('final_source_unavailable', '本機設定沒有規格交接（task_parallel.spec_delivery）')


def fingerprint(term, session, run):
    # spec_delivery has no term column: the term enters the fingerprint instead (PR-1 note 3).
    return sha(canonical(['spec-final/v1', term, session, run]))


def policy_hash(config):
    return sha(canonical(dict(v=1, safe=SAFE_ACTIONS, risk=RISK_ACTIONS, push=PUSH_ACTIONS,
                              protected=config['protected'])))


def artifact(config, root, rel):
    """Open root/rel without following any symlink; return (sha256, bytes) or raise SpecError."""
    base = config['roots'].get(root)
    parts = rel.split('/')
    if not base or rel.startswith('/') or any(p in ('', '.', '..') for p in parts):
        raise SpecError('artifact_outside', '規格檔不在設定的工作根內')
    flags = os.O_RDONLY | compat.O_NOFOLLOW
    fds = []
    try:
        fds.append(os.open(base, flags | compat.O_DIRECTORY))
        for part in parts[:-1]:
            fds.append(os.open(part, flags | compat.O_DIRECTORY, dir_fd=fds[-1]))
        fd = os.open(parts[-1], flags, dir_fd=fds[-1])
    except FileNotFoundError:
        raise SpecError('artifact_missing', '規格檔不存在') from None
    except OSError:
        raise SpecError('artifact_unsafe', '規格檔路徑含 symlink 或無法安全開啟') from None
    finally:
        for f in fds:
            os.close(f)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_BYTES:
            raise SpecError('artifact_invalid', '規格檔須為 1 MiB 以內的非空一般檔')
        data = stream.read(MAX_BYTES+1)
    if not 0 < len(data) <= MAX_BYTES:
        raise SpecError('artifact_invalid', '規格檔須為 1 MiB 以內的非空一般檔')
    return sha(data), data


def final_line(text, slug):
    """§5.1: the last non-empty line of the main session's final reply must be exactly `PLAN <slug>`."""
    lines = text.replace('\r\n', '\n').split('\n')
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines:
        return 'no_plan'
    fence = sum(1 for line in lines[:-1] if line.lstrip().startswith('```')) % 2
    m = PLAN.fullmatch(lines[-1])
    if fence or not m:
        return 'no_plan'
    if m.group(1) != slug:
        return 'slug_mismatch'
    others = [line.strip() for line in lines[:-1] if STATUS_LINE.fullmatch(line.strip())]
    if any(line != lines[-1] for line in others):
        return 'contradictory'
    return None


def classify(text, config):
    """§5.2 against a minimal declaration in the spec (outside code fences):
         next-actions: code, test, local-commit      (or: none-restricted)
         targets: <repo or branch names>
    Missing, repeated or unparsable declarations, unknown actions and missing local policy are scope-unknown."""
    found, fence = {}, False
    for line in text.decode('utf-8', 'replace').splitlines():
        if line.lstrip().startswith('```'):
            fence = not fence
            continue
        m = None if fence else re.fullmatch(r'(next-actions|targets):(.*)', line.strip())
        if m:
            found.setdefault(m.group(1), []).append([x.strip().lower() for x in m.group(2).split(',') if x.strip()])
    codes = set()
    actions = found.get('next-actions', [])
    targets = found.get('targets', [[]])
    if len(actions) != 1 or len(targets) != 1 or not actions[0]:
        codes.add('scope-unknown')
    acts, tgts = (actions[0] if len(actions) == 1 else []), (targets[0] if len(targets) == 1 else [])
    if acts != ['none-restricted']:
        for act in acts:
            if act in RISK_ACTIONS:
                codes.add(RISK_ACTIONS[act])
            elif act in PUSH_ACTIONS:
                if config['protected'] is None or not tgts:
                    codes.add('scope-unknown')
                elif set(tgts) & set(x.lower() for x in config['protected']):
                    codes.add('protected-repo-push')
            elif act not in SAFE_ACTIONS:
                codes.add('scope-unknown')
    return sorted(codes), dict(actions=acts, targets=tgts)


def bind(db, t, run, now, config=None):
    """At spec dispatch: bind task, run, slug, work root and expected path; remember the current file hash."""
    config = config or paths.spec_config()
    if t['segment'] != 'spec' or not active(db, config):
        return
    rel = config['template'].replace('{slug}', t['id'])
    if len(rel) > 1024 or len(t['id']) > 128 or len(config['root']) > 64:
        return  # would break the 003 CHECKs: treat as not configured, never break dispatch
    try:
        baseline = artifact(config, config['root'], rel)[0]
    except SpecError:
        baseline = None
    db.execute("""INSERT OR IGNORE INTO spec_delivery(task_id,spec_run_id,version,slug,spec_path,work_root,input_rev,
        baseline_hash,status,created_at,updated_at) VALUES (?,?,1,?,?,?,?,?,'bound',?,?)""",
               (t['id'], run, t['id'], rel, config['root'], t['rev'], baseline, now, now))


def pending(db, task_id, run):
    """A spec run that entered this flow (a verified completion or an open gate) and is not handed off yet;
    blocks the old review → advance path. A run that is only bound keeps the old PLAN-READY path (§5.1)."""
    if not migrate.task_parallel_supported(db):
        return False
    return bool(db.execute("""SELECT 1 FROM spec_delivery WHERE task_id=? AND spec_run_id=?
        AND status IN ('verified','gated')""", (task_id, run)).fetchall())


def receipt(db, rid, task_id, run, fprint, status, now, version=None, failure=None, retry_at=None):
    db.execute("""INSERT INTO spec_receipt(source,receipt_id,task_id,spec_run_id,version,fingerprint,status,failure_code,
        retry_at,first_seen_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source,receipt_id) DO UPDATE SET version=excluded.version,status=excluded.status,
        failure_code=excluded.failure_code,retry_at=excluded.retry_at,last_seen_at=excluded.last_seen_at""",
               (SOURCE, rid, task_id, run, version, fprint, status, failure, retry_at, now, now))
    return dict(task=task_id, run=run, receipt=rid, status=status, version=version, failure=failure)


def event(db, key, task_id, run, kind, now, evidence):
    return db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                      (SOURCE, sha(canonical(key)), task_id, run, kind, now, now, evidence)).rowcount


def task(db, task_id):
    row = db.execute('SELECT * FROM task WHERE id=?', (task_id,)).fetchone()
    if not row:
        raise SpecError('missing', '找不到任務', 404)
    return row


def change(db, t, **fields):
    fields['rev'] = t['rev']+1
    if db.execute('UPDATE task SET '+','.join(k+'=?' for k in fields)+',ui_rev=ui_rev+1 WHERE id=? AND rev=?',
                  (*fields.values(), t['id'], t['rev'])).rowcount != 1:
        raise SpecError('task revision changed', '任務版本已變更')
    return t['rev']+1


def bound(db, t, run, fprint, rid, now):
    """Task still in this spec run and the reporting session is the one dispatched for it."""
    if t['segment'] != 'spec' or t['state'] not in ('running', 'saved') or t['run_id'] != run:
        return 'run_mismatch'
    if not t['term'] or fingerprint(t['term'], t['session'], run) != fprint:
        return 'session_mismatch'
    return None


def report(db, task_id, run, term, session, rid, text, now, *, role='main', background=False,
           expect_hash=None, reuse=False, config=None):
    """track spec report: one completion receipt from the main session's full final reply (stdin)."""
    config = config or paths.spec_config()
    require_active(db, config)
    old = db.execute('SELECT * FROM spec_receipt WHERE source=? AND receipt_id=?', (SOURCE, rid)).fetchone()
    if old and (old['task_id'], old['spec_run_id']) != (task_id, run):
        raise SpecError('receipt_reused', '同一個完成事件 ID 已用於其他任務或輪次')
    if old and old['status'] not in ('pending', 'needs_retry'):
        return dict(task=old['task_id'], run=old['spec_run_id'], receipt=rid, status=old['status'],
                    version=old['version'], failure=old['failure_code'], replay=True)
    t = task(db, task_id)
    fprint = fingerprint(term, session, run)
    d = db.execute('SELECT * FROM spec_delivery WHERE task_id=? AND spec_run_id=? ORDER BY version DESC LIMIT 1',
                   (task_id, run)).fetchone()
    failure = ('not_main' if role != 'main' else 'background_active' if background else
               'unbound' if not d else bound(db, t, run, fprint, rid, now) or final_line(text, d['slug']))
    if failure:
        return receipt(db, rid, task_id, run, fprint, 'rejected', now, failure=failure)
    return accept(db, t, run, rid, fprint, now, expect_hash, reuse, config)


def accept(db, t, run, rid, fprint, now, expect_hash, reuse, config):
    rows = db.execute('SELECT * FROM spec_delivery WHERE task_id=? AND spec_run_id=? ORDER BY version',
                      (t['id'], run)).fetchall()
    last = rows[-1]
    try:
        h, data = artifact(config, last['work_root'], last['spec_path'])
    except SpecError as exc:
        if exc.payload['code'] != 'artifact_missing':
            return receipt(db, rid, t['id'], run, fprint, 'rejected', now, failure=exc.payload['code'])
        old = db.execute('SELECT failure_code FROM spec_receipt WHERE source=? AND receipt_id=?', (SOURCE, rid)).fetchone()
        tries = int(old[0].rsplit('/', 1)[1]) if old and old[0] and old[0].startswith('artifact_missing/') else 0
        if tries >= len(RETRY):
            return receipt(db, rid, t['id'], run, fprint, 'needs_retry', now, failure='artifact_missing/'+str(tries))
        return receipt(db, rid, t['id'], run, fprint, 'pending', now, failure='artifact_missing/'+str(tries+1),
                       retry_at=now+RETRY[tries])
    if expect_hash and expect_hash != h:
        return receipt(db, rid, t['id'], run, fprint, 'rejected', now, failure='hash_mismatch')
    if h == last['baseline_hash'] and not reuse:
        return receipt(db, rid, t['id'], run, fprint, 'rejected', now, failure='stale_artifact')
    done = [r for r in rows if r['status'] in ('ready', 'gated', 'deferred')]
    if done:
        same = done[-1]['artifact_hash'] == h
        return receipt(db, rid, t['id'], run, fprint, 'noop' if same else 'rejected', now, version=done[-1]['version'],
                       failure=None if same else 'needs_new_run')
    codes, scope = classify(data, config)
    fields = dict(status='verified', artifact_hash=h, session_fingerprint=fprint, signal_id=rid, signal_at=now,
                  gate_input=canonical(scope), policy_hash=policy_hash(config), gate_codes=canonical(codes),
                  result_class='gated' if codes else 'clear', updated_at=now)
    same = [r for r in rows if r['artifact_hash'] == h and r['status'] == 'verified']
    if same or last['status'] == 'bound':
        version = (same[-1] if same else last)['version']
    else:
        version = last['version']+1
        db.execute("UPDATE spec_delivery SET status='superseded',updated_at=? WHERE task_id=? AND spec_run_id=?",
                   (now, t['id'], run))
        db.execute("""INSERT INTO spec_delivery(task_id,spec_run_id,version,slug,spec_path,work_root,input_rev,
            baseline_hash,status,created_at,updated_at) SELECT task_id,spec_run_id,?,slug,spec_path,work_root,?,
            baseline_hash,'bound',?,? FROM spec_delivery WHERE task_id=? AND spec_run_id=? AND version=?""",
                   (version, t['rev'], now, now, t['id'], run, last['version']))
    db.execute('UPDATE spec_delivery SET '+','.join(k+'=?' for k in fields)+' WHERE task_id=? AND spec_run_id=? AND version=?',
               (*fields.values(), t['id'], run, version))
    result = receipt(db, rid, t['id'], run, fprint, 'verified', now, version=version)
    if config['auto_ready']:
        result['handoff'] = handoff(db, t['id'], 'auto', now, rid, run=run, config=config)
    return result


def retry_due(db, now, config=None):
    """reconcile: re-check receipts that were waiting for their artifact (5, 30, 120 s)."""
    config = config or paths.spec_config()
    if not active(db, config):
        return []
    out = []
    for r in db.execute("""SELECT * FROM spec_receipt WHERE source=? AND status='pending' AND retry_at<=?""",
                        (SOURCE, now)).fetchall():
        t = task(db, r['task_id'])
        failure = bound(db, t, r['spec_run_id'], r['fingerprint'], r['receipt_id'], now)
        out.append(receipt(db, r['receipt_id'], t['id'], r['spec_run_id'], r['fingerprint'], 'rejected', now,
                           failure=failure) if failure else
                   accept(db, t, r['spec_run_id'], r['receipt_id'], r['fingerprint'], now, None, False, config))
    return out


def current(db, task_id, run=None):
    t = task(db, task_id)
    d = db.execute("""SELECT * FROM spec_delivery WHERE task_id=? AND spec_run_id=? AND status!='superseded'
        ORDER BY version DESC LIMIT 1""", (task_id, run or t['run_id'])).fetchone()
    return t, d


def evidence_ok(db, d, config):
    try:
        h = artifact(config, d['work_root'], d['spec_path'])[0]
    except SpecError:
        h = None
    if h != d['artifact_hash'] or d['policy_hash'] != policy_hash(config):
        raise SpecError('evidence_changed', '規格檔或本機政策已變更，需重新回報')


def handoff(db, task_id, source, now, rid, *, run=None, expect_rev=None, config=None):
    """§5.3 hand-off key (task, run, version, hash). The first commit wins; later inputs record a no-op."""
    config = config or paths.spec_config()
    require_active(db, config)
    t, d = current(db, task_id, run)
    if not d or d['status'] == 'bound':
        raise SpecError('pending_completion', '尚未收到可驗證的完成回報')
    key = dict(task=task_id, run=d['spec_run_id'], version=d['version'], hash=d['artifact_hash'])
    if d['status'] in ('ready', 'gated', 'deferred'):
        event(db, ['noop', key, source, rid], task_id, d['spec_run_id'], 'spec_ready_noop', now,
              'v%d %s' % (d['version'], d['status']))
        return dict(id=task_id, rev=t['rev'], status=d['status'], version=d['version'], changed=False)
    if expect_rev is not None and t['rev'] != expect_rev:
        raise SpecError('task revision changed', '任務版本已變更')
    if t['segment'] != 'spec' or t['state'] not in ('running', 'saved', 'review') or t['run_id'] != d['spec_run_id']:
        raise SpecError('run_mismatch', '任務已不在這一輪規格段')
    evidence_ok(db, d, config)
    event(db, ['completed', key], task_id, d['spec_run_id'], 'spec_completed', now, 'v%d sha256:%s' % (d['version'], d['artifact_hash'][:12]))
    codes = json.loads(d['gate_codes'])
    if codes:
        rev = change(db, t, state='decision', segment='spec', wait_for='owner', next_action='等待擁有者確認規格關卡',
                     last_action='spec-gate', last_at=now, check_at=now, term=None, session=None,
                     handoff_ref=None, handoff_hash=None, runner='unknown', term_idle=0)
        db.execute("""UPDATE spec_delivery SET status='gated',gate_challenge=?,updated_at=?
            WHERE task_id=? AND spec_run_id=? AND version=?""", (secrets.token_hex(16), now, task_id, d['spec_run_id'], d['version']))
        event(db, ['gate', key], task_id, d['spec_run_id'], 'gate_opened', now, ','.join(codes))
        return dict(id=task_id, rev=rev, status='gated', version=d['version'], gate_codes=codes, changed=True)
    return to_dev(db, t, d, source, now, key)


def plan_milestone(db, t, run, now, evidence):
    """Record the PLAN-READY milestone of this spec run, as the old PLAN-READY → review path does; the
    unlock rule is the shared milestones.milestone (query ④), the same code track consume uses."""
    milestones.milestone(db, t['id'], 'PLAN-READY', run, now, evidence)


def to_dev(db, t, d, source, now, key):
    plan_milestone(db, t, d['spec_run_id'], now, 'spec v%d sha256:%s' % (d['version'], d['artifact_hash'][:12]))
    unmet = db.execute('SELECT 1 FROM unmet WHERE child=?', (t['id'],)).fetchone()
    clear = dict(segment='dev', next_action='派工開發段', last_action='spec-ready', last_at=now, check_at=now,
                 term=None, session=None, handoff_ref=None, handoff_hash=None, runner='unknown', term_idle=0)
    if unmet:
        rev = change(db, t, state='waiting', wait_for='dependency', **clear)
        status = 'deferred'
    else:
        rev = change(db, t, state='ready', wait_for=None, **clear)
        status = 'ready'
        if not t['paused']:
            store.enqueue_wake(db, t['id'], 'ready', str(rev), now)
    db.execute("""UPDATE spec_delivery SET status=?,ready_rev=?,updated_at=? WHERE task_id=? AND spec_run_id=? AND version=?""",
               (status, rev if status == 'ready' else None, now, t['id'], d['spec_run_id'], d['version']))
    event(db, ['ready', key], t['id'], d['spec_run_id'], 'spec_ready', now, 'v%d %s' % (d['version'], source))
    return dict(id=t['id'], rev=rev, status=status, version=d['version'], changed=True)


def gate_view(db, task_id):
    t = task(db, task_id)
    d = db.execute("""SELECT * FROM spec_delivery WHERE task_id=? AND status IN ('gated','deferred','ready')
        ORDER BY updated_at DESC, version DESC LIMIT 1""", (task_id,)).fetchone()
    if not d or d['status'] != 'gated':
        return dict(id=task_id, rev=t['rev'], gate=None)
    return dict(id=task_id, rev=t['rev'], gate=dict(
        spec_run=d['spec_run_id'], version=d['version'], hash=d['artifact_hash'][:12], codes=json.loads(d['gate_codes']),
        scope=json.loads(d['gate_input']), next='dev', challenge=d['gate_challenge'], wait_for='owner',
        receipt_fields=['v', 'task', 'spec_run', 'version', 'artifact_hash', 'gate_codes', 'policy_hash', 'challenge', 'decision']))


def gate_resolve(db, task_id, challenge, decision, owner_ref, now, *, expect_rev=None, config=None):
    """Owner decision through the CLI until a signing channel exists (plan §6-5). Consumes the challenge."""
    config = config or paths.spec_config()
    require_active(db, config)
    if decision not in ('approve', 'deny') or not owner_ref or len(owner_ref) > 200:
        raise SpecError('gate_invalid', '需要 approve/deny 與擁有者原話位置', 400)
    d = db.execute('SELECT * FROM spec_delivery WHERE task_id=? AND gate_challenge=?', (task_id, challenge)).fetchone()
    if not d:
        raise SpecError('gate_invalid', 'challenge 不符或已失效')
    body = canonical(dict(v=1, task=task_id, spec_run=d['spec_run_id'], version=d['version'], artifact_hash=d['artifact_hash'],
                          gate_codes=json.loads(d['gate_codes']), policy_hash=d['policy_hash'], challenge=challenge,
                          decision=decision))
    digest = canonical(dict(receipt=sha(body), channel='cli-owner-ref', ref=owner_ref))
    key = dict(task=task_id, run=d['spec_run_id'], version=d['version'], hash=d['artifact_hash'])
    t = task(db, task_id)
    if d['challenge_used_at'] is not None:
        if d['approval_digest'] != digest:
            raise SpecError('challenge_used', 'challenge 已使用')
        return dict(id=task_id, rev=t['rev'], status=d['status'], decision=decision, changed=False)
    if d['status'] != 'gated':
        raise SpecError('gate_invalid', '這個版本沒有開放的關卡')
    if decision == 'deny':
        event(db, ['denied', key, body], task_id, d['spec_run_id'], 'gate_denied', now, 'v%d' % d['version'])
        return dict(id=task_id, rev=t['rev'], status='gated', decision='deny', changed=False)
    if expect_rev is not None and t['rev'] != expect_rev:
        raise SpecError('task revision changed', '任務版本已變更')
    if t['state'] != 'decision' or t['segment'] != 'spec':
        raise SpecError('gate_invalid', '任務不在等待擁有者的狀態')
    evidence_ok(db, d, config)
    db.execute("""UPDATE spec_delivery SET challenge_used_at=?,approval_digest=?,updated_at=?
        WHERE task_id=? AND spec_run_id=? AND version=?""", (now, digest, now, task_id, d['spec_run_id'], d['version']))
    event(db, ['released', key, body], task_id, d['spec_run_id'], 'gate_released', now,
          'v%d %s' % (d['version'], ','.join(json.loads(d['gate_codes']))))
    result = to_dev(db, t, d, 'owner', now, key)
    result['decision'] = 'approve'
    return result


def reopen(db, task_id, now, *, expect_rev, config=None):
    """After a denied (or abandoned) gate: supersede the gated version, which voids its challenge, and put the
    task back to ready/spec for a new spec run. Grants nothing: the next run goes through the gate again."""
    config = config or paths.spec_config()
    require_active(db, config)
    t = task(db, task_id)
    d = db.execute('SELECT * FROM spec_delivery WHERE task_id=? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
                   (task_id,)).fetchone()
    if not d or d['status'] != 'gated':
        raise SpecError('gate_invalid', '這個任務最新一版沒有開放的關卡')
    if t['rev'] != expect_rev:
        raise SpecError('task revision changed', '任務版本已變更')
    db.execute("""UPDATE spec_delivery SET status='superseded',updated_at=? WHERE task_id=? AND spec_run_id=? AND version=?""",
               (now, task_id, d['spec_run_id'], d['version']))
    rev = change(db, t, state='ready', segment='spec', wait_for=None, next_action='派工規格段（重開）',
                 last_action='spec-reopen', last_at=now, check_at=now)
    event(db, ['reopened', task_id, d['spec_run_id'], d['version']], task_id, d['spec_run_id'], 'spec_reopened', now,
          'v%d' % d['version'])
    return dict(id=task_id, rev=rev, state='ready', segment='spec', superseded=d['version'], changed=True)
