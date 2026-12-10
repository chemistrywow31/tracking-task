#!/usr/bin/python3 -I
"""Local task register. All external receipts are supplied by the coordinator."""
import argparse
import datetime as dt
import hashlib
import json
import os
import re
from . import paths, migrate, routing as routing_module, task_parallel as rules, parallel_judge as judges
from . import spec_delivery as specs, milestones
from .ui import store, parallel_api
from .merge import verify_merge, MergeError
import shlex
import stat
import subprocess
import sqlite3
import sys
import time
import unicodedata
import uuid
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = paths.source_root
DEFAULT_DB = paths.database
WATCH = paths.watch
TPE = dt.timezone(dt.timedelta(hours=8))
LIMIT = dict(saved=0, running=7200, card=14400, poll=120, unknown=300, lease=300)
SQL = [s.strip() for s in (HERE/'queries.sql').read_text().split(';') if s.strip()]


ui = vars(store)
migration = vars(migrate)
catalog_module = ui['catalog']
SEGMENTS = ui['SEGMENTS']
routing = vars(routing_module)


def digest(*args):
    return hashlib.sha256(json.dumps(args, ensure_ascii=False).encode()).hexdigest()


def connect(path, readonly=False, migrate=True):
    path = Path(path).expanduser().resolve()
    if not readonly:
        os.umask(0o077)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(path.as_uri()+('?mode=ro' if readonly else '?mode=rwc'),
                         uri=True, timeout=8, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    if not readonly and not db.execute("SELECT 1 FROM sqlite_master WHERE name='task'").fetchone():
        try:
            db.executescript('BEGIN IMMEDIATE;'+(HERE/'schema.sql').read_text()+'COMMIT;')
        except sqlite3.OperationalError:
            db.rollback()
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='task'").fetchone():
                raise
    if not readonly and migrate:
        migration['ensure_migrated'](path)
    return db


@contextmanager
def transaction(db):
    db.execute('BEGIN IMMEDIATE')
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


def cursor(db, name):
    row = db.execute('SELECT position FROM cursor WHERE source=?',(name,)).fetchone()
    return row[0] if row else ''


def advance(db, name, pos):
    db.execute('INSERT OR REPLACE INTO cursor VALUES (?,?)',(name,str(pos)))


def one(db, task):
    row = db.execute('SELECT * FROM task WHERE id=?',(task,)).fetchone()
    if not row:
        raise ValueError('unknown task')
    return row


def update(db, task, rev, **fields):
    fields['rev'] = rev+1
    assignments = ','.join(k+'=?' for k in fields)
    if db.execute('UPDATE task SET '+assignments+' WHERE id=? AND rev=?',
                  (*fields.values(),task,rev)).rowcount != 1:
        raise ValueError('task revision changed')


def record(db, source, key, task, run, kind, at, evidence):
    return db.execute('INSERT OR IGNORE INTO event VALUES (?,?,?,?,?,?,?,?)',
                      (source,key,task,run,kind,at,int(time.time()),evidence)).rowcount


def query(db, n, now, **args):
    return db.execute(SQL[n-1],dict(now=now,running_timeout=LIMIT['running'],**args)).fetchall()


# Shared with the spec hand-off (spec_delivery.plan_milestone); one copy of the unlock rule.
milestone = milestones.milestone


def open_gates(db):
    """Tasks with an open spec gate (query ⑧). Empty unless migration 003 is installed; independent of the
    spec_auto_ready switch, so turning automation off never releases a gate."""
    return {r[0] for r in query(db,8,0)} if migration['task_parallel_supported'](db) else set()


def valid_handoff(ref):
    if not ref:
        return False
    p = Path(ref)
    if p.is_absolute() or '..' in p.parts or not re.fullmatch(r'[\w./-]+',ref):
        return False
    f = ROOT/p
    return (p.parts[:1]==('briefs',) and 'handoff' in p.name.lower() and p.suffix=='.md'
            and f.resolve()==ROOT.resolve()/p and f.is_file() and f.stat().st_size>0)


def handoff_hash(ref):
    return hashlib.sha256((ROOT/ref).read_bytes()).hexdigest() if valid_handoff(ref) else None


def conditions(db, now):
    """Yield current conditions. No polling timestamps enter a wake identity."""
    for r in query(db,1,now):
        yield r['id'],'ready',str(r['rev'])
    for r in query(db,2,now):
        t = one(db,r['id'])
        if t['runner']=='active':
            continue
        if t['runner']=='idle' and t['term_idle'] and t['term'] and valid_handoff(t['handoff_ref']) and t['handoff_hash']==handoff_hash(t['handoff_ref']):
            yield t['id'],'resume',str(t['rev'])
        elif now>=t['last_at']+LIMIT['unknown']:
            yield t['id'],'verify-handoff',str(t['rev'])
    for r in query(db,3,now):
        if one(db,r['id'])['last_action']!='card-timeout':
            yield r['id'],r['state'],str(r['rev'])
    for r in query(db,5,now):
        yield r['task_id'],'card-overdue',r['id']+'/'+str(r['rev'])
    for r in db.execute("SELECT id,state,rev,last_action FROM task WHERE paused=0 AND (state='review' OR last_action='card-reply' OR (state='draft' AND NOT EXISTS (SELECT 1 FROM task_draft d WHERE d.task_id=task.id)))"):
        yield r['id'],('card-reply' if r['last_action']=='card-reply' else r['state']),str(r['rev'])


def refresh(db, now):
    for r in db.execute("""SELECT id,rev FROM task WHERE state='waiting' AND EXISTS
        (SELECT 1 FROM dep WHERE child=task.id) AND NOT EXISTS(SELECT 1 FROM unmet WHERE child=task.id)""").fetchall():
        update(db,r['id'],r['rev'],state='ready',wait_for=None,last_at=now,last_action='前置齊備',check_at=now)
    db.execute("""UPDATE task SET check_at=? WHERE paused=0 AND state='saved' AND runner='active' AND check_at<=?""",
               (now+LIMIT['poll'],now))
    db.execute("""UPDATE task SET state='blocked',rev=rev+1,last_action='card-timeout',
        next_action='暫停該次動作並重提卡片' WHERE project=? AND state='decision'
        AND EXISTS(SELECT 1 FROM card WHERE task_id=task.id AND status='open' AND due_at<=?)""",(paths.profile.get("pause_project"),now))
    live = set(conditions(db,now))
    gates = open_gates(db)
    if gates:
        live = {k for k in live if not (k[1]=='ready' and k[0] in gates)}
    for key in live:
        db.execute("""INSERT INTO wake(task_id,reason,condition_key,delivery,retry_at)
            VALUES (?,?,?,'pending',?) ON CONFLICT(task_id,reason,condition_key) DO UPDATE SET
            delivery='pending',retry_at=excluded.retry_at WHERE delivery='obsolete' AND batch_id IS NULL""",(*key,now))
    for d in query(db,7,now):
        live.add((d['task_id'],'DRAFT_READY','draft:v'+str(d['ready_version'])))
    ui['repair'](db,now)
    for r in db.execute("""SELECT w.task_id,w.reason,w.condition_key FROM wake w JOIN task t ON t.id=w.task_id
        WHERE w.delivery IN ('pending','leased') AND (t.paused=0 OR w.reason='DRAFT_READY')""").fetchall():
        if tuple(r) not in live:
            db.execute('UPDATE wake SET delivery=\'obsolete\' WHERE task_id=? AND reason=? AND condition_key=?',tuple(r))


def claim(db, now, *, readonly=False, route=False, extended=False, catalog=None):
    """Lease due wakes. route adds the §5.5 route object; extended (Stage C, needs route) also evaluates the
    fallback chain and adds route.fallback, route.warnings and a top-level parallel."""
    if extended and not route:
        raise ValueError('extended requires route')
    if not readonly:
        refresh(db,now)
    rows = query(db,6,now,previous=cursor(db,'batch-project'))
    batch = 'batch-'+uuid.uuid4().hex
    out = []
    state = dict(path=catalog)
    for (wid,) in rows:
        r = db.execute('SELECT w.*,t.project,t.rev,t.next_action,t.last_action FROM wake w JOIN task t ON t.id=w.task_id WHERE w.rowid=?',(wid,)).fetchone()
        draft = None
        if r['reason']=='DRAFT_READY':
            draft = ui['read'](db,r['task_id'],'draft')
            if draft['status']!='ready' or draft['ready_hash']!=draft['body_hash'] or r['condition_key']!='draft:v'+str(draft['ready_version']):
                raise ValueError('draft does not match its delivery version')
        delay = LIMIT['lease']
        if not readonly:
            db.execute("""UPDATE wake SET delivery='leased',batch_id=?,leased_at=?,lease_until=?,attempts=attempts+1,
                      retry_at=? WHERE rowid=?""",(batch,now,now+delay,now+delay+min(1800,30*r['attempts']),wid))
        view = None
        if r['reason']=='ready' and not readonly:
            # Snapshot regardless of output flags: old seven-field consumers lock the same rows (§4.2).
            # Only extended claims evaluate the fallback chain (§2.7.2).
            task_row = db.execute('SELECT id,project,segment,run_id FROM task WHERE id=?',(r['task_id'],)).fetchone()
            view = routing['snapshot'](db,catalog_module,r,task_row,batch,now,state,extended=extended)
        elif route and r['reason']=='ready':
            view = routing['preview'](db,catalog_module,r,now,state,extended=extended)
        elif route:
            view = routing['route_for'](db,catalog_module,r,None,now,state,extended=extended)
        next_step = {'verify-handoff':'核對交接檔、term 與 runner','resume':'重查交接與閒置條件後接續原 term',
                     'card-overdue':'在下次實質回報重提卡片','claiming':'核對原請求與接單回執'}.get(r['reason'],r['next_action'])
        out.append(dict(batch=batch,task=r['task_id'],project=r['project'],rev=r['rev'],reason=r['reason'],
                        next=next_step,evidence=r['condition_key'] if 'card' in r['reason'] else r['last_action']))
        if draft:
            out[-1].update(next='track draft show '+r['task_id'],
                           evidence=r['condition_key']+' sha256:'+draft['ready_hash'][:12])
        if route:
            out[-1]['route'] = view
        if extended:
            out[-1]['parallel'] = routing['parallel_for'](db,catalog_module,r['task_id'],view['segment'],state)
    if out and not readonly:
        advance(db,'batch-project',out[-1]['project'])
    return out


TAG = r'[A-Za-z0-9][A-Za-z0-9_.-]{0,100}'
SHA = r'[a-f0-9]{7,40}'
STATUS = re.compile(r'(DONE|SAVED|BLOCKED|READY-LOCAL|PLAN-READY) ('+TAG+r')(.*)')
SUFFIX = {
    'DONE': r'(?: (?:PR#|#)?[0-9]+)?(?: '+SHA+r')?',
    'SAVED': '',
    'READY-LOCAL': ' '+SHA,
    'PLAN-READY': ' '+SHA,
    'BLOCKED': r'(?:: [^\r\n]+)?',
}


def consume(db, data, source, stats=None):
    def matched(task):
        if stats is None:
            return
        if task:
            stats['matched_tasks'].add(task)
        else:
            stats['unmatched_refs'].append(evidence)
    eid = data.get('eid') or ''
    evidence = eid if re.fullmatch(r'h-[0-9a-f]{12}',eid) else source
    if source=='dispatch.jsonl' and 'op' in data:
        op=data['op']
        if op not in ('add','close','update'):
            raise ValueError('unexpected ledger operation')
        key=digest(data['id'])
        t=db.execute("SELECT task_id FROM event WHERE source='ledger' AND run_id=? AND task_id IS NOT NULL LIMIT 1",(key,)).fetchone()
        if op=='add' and re.fullmatch('[a-f0-9]{8}',data.get('term','')):
            tags=[item.strip().split()[-1] for item in data.get('expect','').split(';') if item.strip()]
            hits=[r for tag in tags for r in db.execute('SELECT id FROM task WHERE id=? AND substr(term,6,8)=?',(tag,data['term']))]
            if len({r[0] for r in hits})==1:
                t=hits[0]
        at=int(dt.datetime.fromisoformat(data['ts']).timestamp())
        matched(t[0] if t else None)
        record(db,'ledger',digest(data),t[0] if t else None,key,'ledger-'+op,at,source)
        return
    hook = data.get('hook')
    if data.get('state') in ('stall-20m','stall-60m'):
        rows = db.execute("SELECT * FROM task WHERE term=? AND state='running' AND run_id=?",
                          (data.get('handle'),data.get('run_id'))).fetchall()
        t = rows[0] if len(rows)==1 else None
        at = int(dt.datetime.fromisoformat(data['ts']).timestamp())
        matched(t['id'] if t else None)
        if record(db,'stall',digest(data.get('eid') or data),t['id'] if t else None,
                  t['run_id'] if t else None,'stall',at,evidence) and t and at>=max(t['last_at'],t['baseline']):
            db.execute('UPDATE task SET check_at=min(check_at,?) WHERE id=?',(at,t['id']))
        return
    if hook not in ('Stop','SubagentStop','UserPromptSubmit','SessionEnd','Notification'):
        return
    handle = data.get('handle')
    at = int(dt.datetime.fromisoformat(data['ts']).timestamp())
    session = digest(data.get('session')) if data.get('session') else None
    extra = data.get('extra') or {}
    active = bool(extra.get('bg_cmds')) or extra.get('bg') in (1,'1',True)
    for line in data.get('kw_lines',[]) if hook in ('Stop','SubagentStop') else []:
        m = STATUS.fullmatch(line.strip())
        if not m:
            continue
        kind, tag, suffix = m.groups()
        if not re.fullmatch(SUFFIX[kind],suffix):
            continue
        t = db.execute('SELECT * FROM task WHERE id=? AND term=?',(tag,handle)).fetchone()
        if t and data.get('run_id') and data['run_id']!=t['run_id']:
            t=None
        matched(t['id'] if t else None)
        # Retain history without storing text, private payloads or unregistered tags.
        run = t['run_id'] if t and at>=t['baseline'] else None
        epoch = t['resumed_at'] if t and kind=='SAVED' else 0
        key = digest(handle,session,run,line.strip(),epoch)
        if not record(db,'hook',key,t['id'] if t else None,run,kind,at,evidence):
            continue
        if (not t or not run or at<t['last_at'] or at<t['signal_at'] or (t['session'] and session!=t['session'])
            or t['state'] not in ('running','saved') or at<=max(t['baseline'],t['resumed_at'])):
            continue
        if kind=='READY-LOCAL' and not re.fullmatch(r'[0-9a-f]{7,40}',line.split()[-1]):
            continue
        state = {'DONE':'review','PLAN-READY':'review','READY-LOCAL':'review','SAVED':'saved','BLOCKED':'blocked'}[kind]
        next_step = {'review':'核對本輪產出','blocked':'待核對：執行者回報阻礙','saved':'核對交接後接續原 term'}[state]
        ref=t['handoff_ref'] or ('briefs/'+t['project']+'/handoff-'+tag.removeprefix(t['project']+'-')+'.md')
        ref=ref if valid_handoff(ref) and (ROOT/ref).stat().st_mtime>=t['baseline'] else None
        update(db,tag,t['rev'],handoff_ref=ref,handoff_hash=handoff_hash(ref),state=state,session=session,runner='active' if active else 'unknown',
               term_idle=0,last_at=at,check_at=at+LIMIT['saved'],last_action=kind,next_action=next_step)
        if state=='review':
            milestone(db,tag,kind,run,at,evidence)
    if hook=='Stop' and extra.get('bg') in (0,'0') and not active:
        db.execute("""UPDATE task SET runner='idle',check_at=?,signal_at=?,rev=rev+1 WHERE term=? AND session=?
           AND state='saved' AND last_at<=? AND signal_at<=? AND runner!='idle'""",(at,at,handle,session,at,at))
    if hook=='Notification' and extra.get('notification_type')=='idle_prompt':
        db.execute("""UPDATE task SET term_idle=1,signal_at=?,rev=rev+1 WHERE term=? AND session=?
           AND state='saved' AND term_idle=0 AND last_at<=? AND signal_at<=?""",(at,handle,session,at,at))
    if hook=='UserPromptSubmit':
        # A prompt alone does not prove that the requested continuation was accepted.
        db.execute("""UPDATE task SET term_idle=0,runner='unknown',signal_at=?,rev=rev+1
          WHERE term=? AND session=? AND state='saved' AND signal_at<? AND last_at<?""",(at,handle,session,at,at))
    if active:
        db.execute("""UPDATE task SET runner='active',term_idle=0,signal_at=?,rev=rev+1
          WHERE term=? AND session=? AND state='saved' AND last_at<=? AND signal_at<=? AND runner!='active'""",(at,handle,session,at,at))


def ingest(db, watch, now):
    ledger = watch/'ledger/dispatch.jsonl'
    if not ledger.is_file():
        raise ValueError('dispatch ledger unavailable')
    # List directory entries only in events/. Open only exact dated hook files.
    files = [ledger]+sorted(p for p in (watch/'events').iterdir() if re.fullmatch(r'hook-\d{8}\.jsonl',p.name))
    stats = dict(read=0,matched_tasks=set(),unmatched_refs=[])
    for p in files:
        if p.is_symlink():
            raise ValueError('unexpected ledger symlink')
        with p.open('rb') as stream:
            while True:
                with transaction(db):
                    saved = cursor(db,p.name)
                    st = os.fstat(stream.fileno())
                    inode,offset = map(int,saved.split('/')) if saved else (st.st_ino,0)
                    stream.seek(offset if inode==st.st_ino and offset<=st.st_size else 0)
                    for _ in range(200):
                        pos=stream.tell()
                        line=stream.readline()
                        if not line.endswith(b'\n'):
                            stream.seek(pos)
                            break
                        data=json.loads(line)
                        consume(db,data,p.name,stats)
                        stats['read']+=1
                    advance(db,p.name,str(st.st_ino)+'/'+str(stream.tell()))
                if not line.endswith(b'\n'):
                    break


    stats['matched_tasks']=sorted(stats['matched_tasks'])
    return stats


def recheck_spread(db, args):
    start = dt.datetime.fromisoformat(args.start)
    if start.tzinfo is None or not 1 <= args.batch <= 10 or not re.fullmatch(r'[1-9][0-9]*m', args.every):
        raise ValueError('expected zoned timestamp, batch size 1..10 and positive minutes')
    interval = int(args.every[:-1]) * 60
    rows = db.execute("""WITH ranked AS (
        SELECT id,project,rev,check_at,row_number() OVER (
        PARTITION BY project ORDER BY priority,sort_key,id) AS place
        FROM task WHERE state='blocked' AND next_action LIKE '待核對%')
        SELECT * FROM ranked ORDER BY place,project""").fetchall()
    schedule = []
    for index, row in enumerate(rows):
        due = int(start.timestamp()) + index // args.batch * interval
        if index % args.batch == 0:
            schedule.append(dict(at=dt.datetime.fromtimestamp(due,TPE).isoformat(),tasks=[]))
        schedule[-1]['tasks'].append(row['id'])
        if not args.dry_run and row['check_at'] != due:
            update(db,row['id'],row['rev'],check_at=due)
    return schedule


def project_id(value):
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',value):
        raise argparse.ArgumentTypeError('project code required')
    return value


def identifier(value):
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}',value):
        raise argparse.ArgumentTypeError('short identifier required')
    return value


def handle_command(db,a,now):
    cmd=a.command
    if cmd=='claim':
        return claim(db,now,route=getattr(a,'route',False),extended=getattr(a,'extended',False),
                     catalog=getattr(a,'catalog',None))
    if cmd=='use-card':
        changed=db.execute("""UPDATE card SET used_at=? WHERE id=? AND task_id=? AND action_scope=?
            AND status='answered' AND answer='approve' AND used_at IS NULL""",
            (now,a.card,a.task,a.scope)).rowcount
        if not changed:
            raise ValueError('unused approval for this task and scope required')
        return
    if cmd=='card-reply':
        c=db.execute('SELECT * FROM card WHERE id=?',(a.card,)).fetchone()
        if not c:
            raise ValueError('unknown card')
        t=one(db,c['task_id'])
        reply_key=digest(a.card,a.reply)
        if db.execute("SELECT 1 FROM event WHERE source='reply' AND task_id=? AND evidence_ref=? AND event_key IN (?,?)",
                      (t['id'],a.card,a.reply,reply_key)).fetchone():
            return
        if not record(db,'reply',reply_key,t['id'],t['run_id'],cmd,now,c['id']):
            return
        if c['status']!='open' or (a.choice!='skip' and a.choice not in json.loads(c['options'])):
            raise ValueError('closed card or invalid option')
        skipped=a.choice=='skip'
        db.execute('UPDATE card SET status=?,answer=?,rev=rev+1 WHERE id=?',
                   ('skipped' if skipped else 'answered',('pause' if t['project']==paths.profile.get('pause_project') else c['fallback']) if skipped else a.choice,c['id']))
        pause=t['project']==paths.profile.get('pause_project') and (skipped or a.choice!='approve')
        update(db,t['id'],t['rev'],state='blocked' if pause else 'review',last_action=cmd,last_at=now,
               check_at=now,next_action='暫停該次動作並回報' if pause else '回報並核對卡片處置')
        return
    t=one(db,a.task)
    if cmd=='show':
        return dict(t)
    if cmd=='ack':
        wakes=db.execute("SELECT rowid,* FROM wake WHERE reason!='DRAFT_READY' AND batch_id=? AND task_id=? AND (? IS NULL OR reason=?)",
                         (a.batch,a.task,a.reason,a.reason)).fetchall()
        if len(wakes)!=1:
            raise ValueError('ambiguous or missing leased item')
        w=wakes[0]
        allowed={'ready':('dispatch',),'claiming':('receipt',),'resume':('receipt',),
                 'running':('progress','merged'),'review':('merged','reviewed'),
                 'blocked':('reviewed',),'draft':('reviewed',),'verify-handoff':('reviewed',),
                 'card-overdue':('reported',),'card-reply':('reported',)}
        events=db.execute("""SELECT event_key,kind FROM event WHERE task_id=? AND happened_at>=?
                            AND source IN ('gg','merge','progress','action')""",(a.task,w['leased_at']))
        if not any(e['kind'] in allowed.get(w['reason'],()) and
                   a.result in (e['event_key'],e['kind']+'-recorded') for e in events):
            raise ValueError('matching recorded action required')
        db.execute("UPDATE wake SET delivery='acked' WHERE rowid=?",(w['rowid'],))
        return
    if cmd=='renew':
        if not db.execute("""UPDATE wake SET lease_until=?,retry_at=? WHERE task_id=? AND batch_id=?
            AND delivery='leased' AND lease_until>?""",(now+LIMIT['lease'],now+LIMIT['lease'],a.task,a.batch,now)).rowcount:
            raise ValueError('lease expired')
        return
    if cmd=='dispatch' and t['run_id']==a.request and t['state'] in ('claiming','running'):
        return dict(task=a.task,request=a.request,state=t['state'],term=t['term'])
    if cmd=='receipt' and t['state']=='running' and t['term']==a.term and t['run_id']==a.request:
        return
    if cmd=='merged':
        previous=db.execute("SELECT evidence FROM milestone WHERE task_id=? AND name='MERGED' AND scope=?",(a.task,a.scope)).fetchone()
        if previous:
            if previous[0]!=a.evidence or a.branch!='main':
                raise ValueError('conflicting merge receipt')
            return
    if t['rev']!=a.expect_rev:
        raise ValueError('task revision changed')
    fields=dict(last_at=now,last_action=cmd,check_at=now)
    if cmd=='note':
        if a.kind not in ('reported','reviewed'):
            raise ValueError('unknown action receipt')
        record(db,'action',a.evidence,a.task,t['run_id'],a.kind,now,'action-receipt')
        return
    if cmd=='progress':
        if t['state']!='running' or t['run_id']!=a.request:
            raise ValueError('progress does not match active run')
        if not record(db,'progress',a.evidence,a.task,a.request,cmd,now,'progress-receipt'):
            return
        fields.update(check_at=now+LIMIT['running'])
    elif cmd=='open-card':
        if t['state'] in ('closed','decision'):
            raise ValueError('card cannot block this task')
        db.execute("""INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
          VALUES (?,?,?,'核對本次動作與版本','["approve","pause"]','pause','等待決定','pause','open',?)""",
          (a.card,a.task,a.scope,now+LIMIT['card']))
        fields.update(state='decision',next_action='等候卡片回覆',check_at=now+LIMIT['card'])
    elif cmd=='dispatch':
        if t['paused'] or t['state']!='ready' or db.execute('SELECT 1 FROM unmet WHERE child=?',(a.task,)).fetchone():
            raise ValueError('task is not ready')
        if a.task in open_gates(db):
            raise Refusal('gate_open','規格關卡等待擁有者確認，不可派工')
        if getattr(a,'require_route',False) and not routing['has_locked'](db,a.task,t['rev']):
            raise Refusal('route_not_locked','本段尚未鎖定模型，不可派工')
        if not record(db,'gg',a.request,a.task,a.request,cmd,now,'dispatch'):
            raise ValueError('request already in use')
        # Only unmet dependencies follow the new run; met ones from an earlier segment stay met (§4.5).
        db.execute("""UPDATE dep SET scope=? WHERE parent=? AND scope=?
            AND NOT EXISTS (SELECT 1 FROM milestone m WHERE m.task_id=dep.parent AND m.name=dep.needs AND m.scope=dep.scope)""",
                   (a.request,a.task,t['run_id']))
        routing['bind_run'](db,a.task,a.expect_rev,a.request)
        specs.bind(db,t,a.request,now)
        fields.update(state='claiming',run_id=a.request,baseline=now,session=None,runner='unknown',term_idle=0,
                      check_at=now+LIMIT['lease'],next_action='核對原派工請求的回執')
    elif cmd=='receipt':
        if t['state'] not in ('claiming','saved') or t['run_id']!=a.request or (t['term'] and t['term']!=a.term):
            raise ValueError('receipt does not match active request')
        fields.update(state='running',term=a.term,session=digest(a.session),runner='unknown',term_idle=0,
                      check_at=now+LIMIT['running'],next_action='核對本輪實質進展',signal_at=now,resumed_at=now)
        record(db,'gg',digest(a.request,a.session,now),a.task,a.request,cmd,now,'receipt')
    elif cmd=='merged':
        if t['run_id']!=a.scope or a.branch!='main' or t['state'] not in ('running','review'):
            raise ValueError('merge scope, target or state mismatch')
        verify_merge(t['project'],a.evidence)
        record(db,'merge',a.evidence,a.task,a.scope,cmd,now,'merge-receipt') or fail('receipt already used')
        milestone(db,a.task,'MERGED',a.scope,now,a.evidence)
        fields.update(state='closed',next_action='已合併')
    elif cmd=='probe':
        if (t['state']!='saved' or not valid_handoff(a.handoff)
            or (ROOT/a.handoff).stat().st_mtime<t['baseline']):

            raise ValueError('valid saved handoff required')
        update(db,a.task,t['rev'],runner=a.runner,term_idle=int(a.term_idle=='yes'),
               handoff_ref=a.handoff,handoff_hash=handoff_hash(a.handoff),check_at=now,signal_at=now)
        return
    update(db,a.task,t['rev'],**fields)


def fail(message):
    raise ValueError(message)


def parser():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--db',default=DEFAULT_DB)
    p.add_argument('--watch',type=Path,default=WATCH)
    p.add_argument('--catalog')
    sub=p.add_subparsers(dest='command',required=True)
    for name,keys in {'dispatch':'task expect-rev request','receipt':'task expect-rev request term session',
            'merged':'task expect-rev scope branch evidence','probe':'task expect-rev handoff term-idle runner',
            'note':'task expect-rev kind evidence','progress':'task expect-rev request evidence','open-card':'task expect-rev card scope','use-card':'task card scope','card-reply':'card reply choice','show':'task','ack':'batch task result','renew':'batch task',
            'claim':'','ingest-ledger':''}.items():
        c=sub.add_parser(name)
        if name=='ack':
            c.add_argument('--reason',type=identifier)
        for k in keys.split():
            opts={}
            if k=='runner':
                opts['choices']=['active','idle','unknown']
            if k=='term-idle':
                opts['choices']=['yes','no']
            c.add_argument('--'+k,required=True,type=int if k=='expect-rev' else str if k=='handoff' else identifier,**opts)
    sub.choices['show'].add_argument('--task-parallel',action='store_true',
                                     help='add a task_parallel block (needs migration 003; null without it)')
    sub.choices['claim'].add_argument('--route',action='store_true')
    sub.choices['claim'].add_argument('--extended',action='store_true')
    sub.choices['dispatch'].add_argument('--require-route',action='store_true')
    spread = sub.add_parser('recheck-spread')
    spread.add_argument('--start', required=True)
    spread.add_argument('--every', default='30m')
    spread.add_argument('--batch', type=int, default=10)
    spread.add_argument('--dry-run', action='store_true')
    mig=sub.add_parser('migrate');mig.add_argument('--task-parallel', action='store_true');mig.add_argument('--projects-ui', action='store_true')
    for name in ('pause','resume','priority'):
        control = sub.add_parser(name)
        control.add_argument('id',type=identifier)
        control.add_argument('--expect-ui-rev',type=int)
        if name=='priority':
            control.add_argument('priority',type=int,choices=range(4))
    drafts = sub.add_parser('draft').add_subparsers(dest='draft_command',required=True)
    drafts.add_parser('list')
    drafts.add_parser('show').add_argument('id',type=identifier)
    ack = drafts.add_parser('ack')
    ack.add_argument('id',type=identifier)
    ack.add_argument('--version',type=int,required=True)
    ack.add_argument('--expect-ui-rev',type=int)
    register = drafts.add_parser('register')
    register.add_argument('id',type=identifier)
    register.add_argument('--version',type=int,required=True)
    register.add_argument('--expect-ui-rev',type=int)
    register.add_argument('--request-id',type=request_id)
    add = sub.add_parser('add')
    add.add_argument('--task',required=True,type=identifier)
    add.add_argument('--project',required=True,type=project_id)
    add.add_argument('--title',required=True)
    add.add_argument('--state',required=True,choices=['ready','waiting','blocked'])
    add.add_argument('--next-action',required=True)
    add.add_argument('--term',type=identifier)
    add.add_argument('--parent',action='append',default=[],type=identifier)
    add.add_argument('--new-project',action='store_true')
    model_parser(sub)
    quota_parser(sub)
    parallel_parser(sub)
    spec_parser(sub)
    return p


def request_id(value):
    try:
        if str(uuid.UUID(value))==value:
            return value
    except ValueError:
        pass
    raise argparse.ArgumentTypeError('UUID required')


def model_parser(sub):
    models = sub.add_parser('model').add_subparsers(dest='model_command',required=True)
    models.add_parser('init-catalog')
    catalog_cmd = models.add_parser('catalog')
    catalog_cmd.add_argument('--project',type=project_id)
    catalog_parser(catalog_cmd)
    models.add_parser('show').add_argument('id',type=identifier)
    for name in ('set','reset'):
        c = models.add_parser(name)
        c.add_argument('id',type=identifier)
        c.add_argument('segment',choices=SEGMENTS)
        if name=='set':
            for k in ('harness','model','effort'):
                c.add_argument('--'+k,required=True)
        c.add_argument('--expect-ui-rev',type=int)
        c.add_argument('--request-id',type=request_id)
    defaults = models.add_parser('defaults').add_subparsers(dest='defaults_command',required=True)
    apply = defaults.add_parser('apply')
    apply.add_argument('id',nargs='?',type=identifier)
    apply.add_argument('--force',action='store_true')
    apply.add_argument('--missing',action='store_true')
    apply.add_argument('--project',type=project_id)
    apply.add_argument('--expect-ui-rev',type=int)
    apply.add_argument('--request-id',type=request_id)
    advance_cmd = models.add_parser('advance')
    advance_cmd.add_argument('id',type=identifier)
    advance_cmd.add_argument('--expect-rev',type=int,required=True)
    advance_cmd.add_argument('--to',required=True,choices=('dev','ship'))
    models.add_parser('history').add_argument('id',type=identifier)
    models.add_parser('batch').add_argument('batch_id',type=identifier)
    chain = models.add_parser('chain').add_subparsers(dest='chain_command',required=True)
    chain.add_parser('show').add_argument('id',type=identifier)
    for name in ('set','reset'):
        c = chain.add_parser(name)
        c.add_argument('id',type=identifier)
        c.add_argument('segment',choices=SEGMENTS)
        if name=='set':
            c.add_argument('--links',required=True)
        c.add_argument('--expect-ui-rev',type=int)
        c.add_argument('--request-id',type=request_id)
    retarget = models.add_parser('retarget')
    retarget.add_argument('harness')
    retarget.add_argument('old_model')
    retarget.add_argument('--to',required=True)
    retarget.add_argument('--project',type=project_id)
    retarget.add_argument('--dry-run',action='store_true')


def parallel_parser(sub):
    par = sub.add_parser('parallel').add_subparsers(dest='parallel_command',required=True)
    pset = par.add_parser('set')
    pset.add_argument('id',type=identifier)
    pset.add_argument('--segment',choices=SEGMENTS)
    pset.add_argument('mode',choices=ui['PARALLEL_SET_MODES'])
    pset.add_argument('--expect-ui-rev',type=int)
    pset.add_argument('--request-id',type=request_id)
    par.add_parser('show').add_argument('id',type=identifier)
    par.add_parser('inputs').add_argument('id',type=identifier)
    pedit = par.add_parser('edit')
    pedit.add_argument('id',type=identifier)
    pedit.add_argument('--file',required=True,type=Path)
    pedit.add_argument('--expect-ui-rev',type=int)
    pedit.add_argument('--request-id',type=request_id)
    groups = par.add_parser('groups')
    groups.add_argument('--dry-run',action='store_true')
    groups.add_argument('--overlay',type=Path)
    groups.add_argument('--as-of')
    # §4 external judgment: queue a request, run one queued request, retry a failed one, read status.
    pj = par.add_parser('judge')
    pj.add_argument('--by',required=True)
    pj.add_argument('--unknown',action='store_true')
    pj.add_argument('--task',action='append',type=identifier,default=[])
    pj.add_argument('--peer',action='append',type=identifier,default=[])
    pj.add_argument('--verdict',choices=judges.VERDICTS)
    pj.add_argument('--reason',action='append',choices=judges.CODES,default=[])
    par.add_parser('judge-work').add_argument('--once',action='store_true',required=True)
    par.add_parser('retry').add_argument('request_id',type=request_id)
    par.add_parser('requests').add_argument('request_id',type=request_id,nargs='?')


def spec_parser(sub):
    spec = sub.add_parser('spec').add_subparsers(dest='spec_command',required=True)
    rep = spec.add_parser('report')
    rep.add_argument('--task',required=True,type=identifier)
    rep.add_argument('--run',required=True)
    rep.add_argument('--term',required=True)
    rep.add_argument('--session',required=True)
    rep.add_argument('--event-id',required=True)
    rep.add_argument('--role',default='main')
    rep.add_argument('--background',choices=('yes','no'),default='no')
    rep.add_argument('--hash')
    rep.add_argument('--reuse-hash',action='store_true')
    ready = spec.add_parser('ready')
    ready.add_argument('id',type=identifier)
    ready.add_argument('--expect-rev',type=int,required=True)
    ready.add_argument('--run')
    reopen = spec.add_parser('reopen')
    reopen.add_argument('id',type=identifier)
    reopen.add_argument('--expect-rev',type=int,required=True)
    gate = spec.add_parser('gate').add_subparsers(dest='gate_command',required=True)
    gate.add_parser('show').add_argument('id',type=identifier)
    res = gate.add_parser('resolve')
    res.add_argument('id',type=identifier)
    res.add_argument('--challenge',required=True)
    res.add_argument('--decision',choices=('approve','deny'),required=True)
    res.add_argument('--owner-ref',required=True)
    res.add_argument('--expect-rev',type=int)


def spec_main(a):
    """track spec (spec §5): completion report, manual hand-off and the owner gate. Needs migration 003 and a
    task_parallel.spec_delivery profile block; never installs 003."""
    now = int(time.time())
    try:
        if a.spec_command=='gate' and a.gate_command=='show':
            db = reader(a.db)
            try:
                if not migration['task_parallel_supported'](db):
                    raise Refusal('task_parallel_unavailable',ui['UNAVAILABLE'])
                result = specs.gate_view(db,a.id)
            finally:
                db.close()
        else:
            text = sys.stdin.read(specs.MAX_BYTES+1) if a.spec_command=='report' else None
            db = connect(a.db)
            try:
                with transaction(db):
                    if a.spec_command=='report':
                        result = specs.report(db,a.task,a.run,a.term,digest(a.session),a.event_id,text,now,
                                              role=a.role,background=a.background=='yes',expect_hash=a.hash,
                                              reuse=a.reuse_hash)
                    elif a.spec_command=='ready':
                        result = specs.handoff(db,a.id,'manual',now,'manual-'+uuid.uuid4().hex,run=a.run,
                                               expect_rev=a.expect_rev)
                    elif a.spec_command=='reopen':
                        result = specs.reopen(db,a.id,now,expect_rev=a.expect_rev)
                    else:
                        result = specs.gate_resolve(db,a.id,a.challenge,a.decision,a.owner_ref,now,
                                                    expect_rev=a.expect_rev)
            finally:
                db.close()
        print(json.dumps(result,ensure_ascii=False))
    except (Refusal,ui['Error'],OSError,sqlite3.Error,ValueError,KeyError) as exc:
        emit_refusal(exc)


def catalog_parser(c):
    """§5.4 Stage C `track model catalog <sub>`; catalog_command None keeps the original output."""
    subs = c.add_subparsers(dest='catalog_command')
    subs.add_parser('validate').add_argument('file',nargs='?')
    imp = subs.add_parser('import')
    imp.add_argument('file')
    imp.add_argument('--force',action='store_true')
    subs.add_parser('edit').add_argument('--force',action='store_true')
    sm = subs.add_parser('set-model')
    sm.add_argument('harness')
    sm.add_argument('model')
    sm.add_argument('--label')
    sm.add_argument('--verified',choices=('true','false'))
    sm.add_argument('--source')
    sm.add_argument('--unavailable-until')
    sm.add_argument('--unavailable-reason')
    add = subs.add_parser('add-model')
    add.add_argument('harness')
    add.add_argument('model')
    add.add_argument('--efforts',required=True)
    add.add_argument('--source',required=True)
    add.add_argument('--label')
    add.add_argument('--cli-model-pattern',default='{model}')
    add.add_argument('--before')
    dep = subs.add_parser('deprecate')
    dep.add_argument('harness')
    dep.add_argument('model')
    dep.add_argument('--replaced-by')
    dep.add_argument('--since',type=iso_date)
    dep.add_argument('--remove-after',type=iso_date)
    for name in ('undeprecate','remove-model'):
        x = subs.add_parser(name)
        x.add_argument('harness')
        x.add_argument('model')
        if name=='remove-model':
            x.add_argument('--force',action='store_true')
    rr = subs.add_parser('replace-refs')
    for k in ('harness','old','new'):
        rr.add_argument(k)


def iso_date(value):
    try:
        if dt.date.fromisoformat(value).isoformat()==value:
            return value
    except ValueError:
        pass
    raise argparse.ArgumentTypeError('YYYY-MM-DD required')


EXIT = dict.fromkeys(('catalog_missing','catalog_permission','catalog_invalid','catalog_exists'),3)
EXIT.update(dict.fromkeys(('harness_unknown','model_unknown','effort_unknown','unverified','unavailable',
    'harness_not_allowed','no_valid_default','advance_invalid','route_not_locked','register_invalid',
    'not_consumed','unmet_dependency','parallel_invalid','chain_invalid','catalog_version_not_newer',
    'remove_too_early','model_referenced','model_in_use','not_deprecated','model_exists','quota_invalid',
    'add_invalid','parent_missing','parent_not_ready','scope_invalid','task_parallel_unavailable','overlay_invalid',
    'judge_invalid','input_limit','retry_invalid','final_source_unavailable','pending_completion','run_mismatch',
    'gate_open','gate_invalid','challenge_used','evidence_changed','receipt_reused'),4))
EXIT.update(dict.fromkeys(('scope_revision','scope_active','revision','request_reused','task revision changed','version','task_exists'),5))


class Refusal(Exception):
    """A §5.4 error: stdout stays empty, stderr gets one JSON line."""
    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code, self.message, self.detail = code, message, detail or {}


def refusal(exc):
    if isinstance(exc, Refusal):
        return exc
    if isinstance(exc, ui['Error']):
        payload = dict(exc.payload)
        code, message = payload.pop('code'), payload.pop('message')
        return Refusal(code, message, payload)
    if isinstance(exc, catalog_module['CatalogError']):
        return Refusal(exc.code, exc.message, exc.detail)
    if str(exc)=='task revision changed':
        return Refusal('task revision changed', '任務版本已變更')
    if str(exc)=='unknown task':
        return Refusal('missing', '找不到任務')
    if str(exc)=='請先執行 track migrate':
        return Refusal('migrate_required', '請先執行 track migrate')
    return Refusal('error', type(exc).__name__+' (check input, revision and source availability)')


def emit_refusal(exc):
    r = refusal(exc)
    sys.stderr.write(json.dumps(dict(error=r.code,message=r.message,detail=r.detail),ensure_ascii=False)+'\n')
    sys.exit(EXIT.get(r.code,1))


def reader(path):
    migration['ensure_migrated'](path,readonly=True)
    return connect(path,True)


def model_write(a, action, data, source='track-ui'):
    connect(a.db).close()
    data = dict(data, request_id=getattr(a,'request_id',None) or str(uuid.uuid4()))
    if getattr(a,'expect_ui_rev',None) is not None:
        data['expected_ui_rev'] = a.expect_ui_rev
    result = ui['write'](a.db,a.id,action,data,source,catalog_path=a.catalog)
    db = connect(a.db,True)
    try:
        aliases = paths.source_aliases(source)
        changed = bool(db.execute(f"SELECT 1 FROM event WHERE source IN ({','.join('?'*len(aliases))}) AND event_key=?",
                                  (*aliases,data['request_id'])).fetchone())
    finally:
        db.close()
    return result, changed


def task_models(path, key):
    db = connect(path,True)
    try:
        return {r['segment']:dict(r) for r in db.execute('SELECT * FROM task_model WHERE task_id=?',(key,))}
    finally:
        db.close()


def apply_defaults(a, key, force, cat):
    before = task_models(a.db,key)
    a.id = key
    result, _ = model_write(a,'model/defaults',dict(force=force),'tt-default')
    after = task_models(a.db,key)
    applied = {}
    for seg in SEGMENTS:
        r = after.get(seg)
        if r and (seg not in before or before[seg]!=r):
            applied[seg] = dict(harness=r['harness'],model=r['model'],effort=r['effort'],
                                label=catalog_module['label'](cat,r['harness'],r['model'],r['effort']),rule=r['default_rule'])
    skipped = [seg for seg in SEGMENTS if seg in before and not force]
    return dict(id=key,ui_rev=result['ui_rev'],applied=applied,skipped=skipped)


def history(db, key, cat):
    out, index = [], {}
    for r in db.execute("""SELECT c.*, b.batch_id, b.status AS batch_status, b.delivered_at
        FROM model_claim c LEFT JOIN model_claim_batch b USING (task_id, reason, condition_key)
        WHERE c.task_id=? ORDER BY c.claimed_at, c.rowid, b.delivered_at""",(key,)):
        k = (r['reason'],r['condition_key'])
        if k not in index:
            index[k] = dict(reason=r['reason'],condition_key=r['condition_key'],segment=r['segment'],status=r['status'],
                harness=r['harness'],model=r['model'],effort=r['effort'],
                label=catalog_module['label'](cat,r['harness'],r['model'],r['effort']) if r['harness'] else None,
                resolved_model=r['resolved_model'],cli_model=r['cli_model'],
                launch_args=json.loads(r['launch_args']) if r['launch_args'] else None,origin=r['origin'],
                catalog_version=r['catalog_version'],catalog_sha256=r['catalog_sha256'],error_code=r['error_code'],
                claimed_at=r['claimed_at'],locked_at=r['locked_at'],run_id=r['run_id'],batches=[],
                fallback=history_fallback(r,cat),warnings=routing['warnings_for'](catalog_module,cat,r))
            out.append(index[k])
        if r['batch_id']:
            index[k]['batches'].append(dict(batch_id=r['batch_id'],status=r['batch_status'],delivered_at=r['delivered_at']))
    return out


def history_fallback(r, cat):
    """§5.4 Stage C `fallback` of one history row: null without fallback columns (chain empty or no --extended)."""
    if r['requested_harness'] is None:
        return None
    index = r['fallback_index'] if r['status']=='locked' else None
    return dict(requested=dict(harness=r['requested_harness'],model=r['requested_model'],effort=r['requested_effort'],
                               label=catalog_module['label'](cat,r['requested_harness'],r['requested_model'],r['requested_effort'])),
                index=index,reason=r['fallback_reason'],needs_manual=bool(r['needs_manual']),on_unknown=r['on_unknown'],
                quota=dict(state=r['quota_state'],source=r['quota_source'],checked_at=r['quota_checked_at']),
                eval=json.loads(r['fallback_eval']),handoff_first=routing['handoff_first'](r['status'],index))


NEXT_SEGMENT = {'spec':'dev','dev':'ship'}


def segment_advance(db, key, expect_rev, to, now):
    """§4.4: review → ready in the next segment, clearing the previous segment's session binding."""
    t = one(db,key)
    marker = digest(key,expect_rev,to)
    if (t['segment']==to and t['state'] in ('ready','claiming','running') and
            db.execute("SELECT 1 FROM event WHERE source='gg' AND event_key=?",(marker,)).fetchone()):
        return dict(id=key,rev=t['rev'],segment=t['segment'],state='ready')
    if t['state']!='review' or NEXT_SEGMENT.get(t['segment'] or 'dev')!=to:
        raise Refusal('advance_invalid','只有待審查的任務能推進到下一段',dict(state=t['state'],segment=t['segment']))
    if key in open_gates(db) or (t['segment']=='spec' and specs.pending(db,key,t['run_id'])):
        raise Refusal('gate_open','規格交接尚未完成或關卡待擁有者確認，請用 track spec ready／gate resolve',dict(state=t['state']))
    if t['rev']!=expect_rev:
        raise ValueError('task revision changed')
    update(db,key,t['rev'],segment=to,state='ready',wait_for=None,next_action='派工'+catalog_module['SEGMENT_NAMES'][to]+'段',
           last_action='segment-advance',last_at=now,check_at=now,term=None,session=None,handoff_ref=None,
           handoff_hash=None,runner='unknown',term_idle=0)
    record(db,'gg',marker,key,t['run_id'],'segment-advance',now,'advance')
    return dict(id=key,rev=t['rev']+1,segment=to,state='ready')


def draft_register(a):
    connect(a.db).close()
    data = dict(request_id=a.request_id or str(uuid.uuid4()),version=a.version)
    if a.expect_ui_rev is not None:
        data['expected_ui_rev'] = a.expect_ui_rev
    try:
        ui['write'](a.db,a.id,'draft/register',data,'track-ui',catalog_path=a.catalog)
        db = connect(a.db,True)
        try:
            t = one(db,a.id)
            version = db.execute('SELECT ready_version FROM task_draft WHERE task_id=?',(a.id,)).fetchone()[0]
            changed = bool(db.execute("SELECT 1 FROM event WHERE source='track-ui' AND event_key=?",(data['request_id'],)).fetchone())
        finally:
            db.close()
    except (Refusal,ui['Error'],OSError,sqlite3.Error,ValueError,KeyError) as exc:
        emit_refusal(exc)
    print(json.dumps(dict(id=a.id,rev=t['rev'],ui_rev=t['ui_rev'],state=t['state'],segment=t['segment'],
                          ready_version=version,changed=changed),ensure_ascii=False))


def catalog_audit(a, result, op, now):
    """§2.9.3 step 7: one ui_catalog_import event after the lock is released; never creates or migrates the DB."""
    path = Path(a.db).expanduser()
    if not path.exists():
        return 'skipped:no_db'
    try:
        migration['ensure_migrated'](path,readonly=True)
    except (ValueError,sqlite3.Error):
        return 'skipped:not_migrated'
    db = connect(path,migrate=False)
    try:
        with transaction(db):
            record(db,'track-ui',str(uuid.uuid4()),None,None,'ui_catalog_import',now,
                   f"{result['from_version'] or '∅'} → {result['to_version']} sha={result['sha256'][:8]} op={op}")
    finally:
        db.close()
    return 'recorded'


def catalog_output(a, result, op, status, now, **extra):
    out = dict(path=result['path'],status=status,from_version=result['from_version'],to_version=result['to_version'],
               sha256=result['sha256'],backup=result['backup'],**extra)
    if result['status']=='unchanged':
        out.update(status='unchanged',audit='skipped:unchanged')
    else:
        out['audit'] = catalog_audit(a,result,op,now)
    if result.get('warnings'):
        out['warnings'] = result['warnings']
    return out


def catalog_find(data, harness_id, model=None):
    h = next((x for x in data['harnesses'] if x['id']==harness_id),None)
    if h is None:
        raise Refusal('harness_unknown',f'目錄沒有此廠牌：{harness_id}')
    if model is None:
        return h, None
    m = next((x for x in h['models'] if x['id']==model),None)
    if m is None:
        raise Refusal('model_unknown',f'目錄沒有此模型：{model}')
    return h, m


def catalog_edit_with(a, now, change):
    """Run `change(data)` on the current catalog under the write lock; bumps catalog_version (§2.9.1)."""
    def apply(current):
        if current['data'] is None:
            if current['raw'] is None:
                raise catalog_module['CatalogError']('catalog_missing')
            catalog_module['parse'](current['raw'],catalog_module['locate'](a.catalog))
        data = current['data']
        if change(data) is False:
            return None
        data['catalog_version'] = catalog_module['bump_version'](current['version'],now)
        return data
    return catalog_module['write_catalog'](a.catalog,apply,a.catalog_command,False,now)


def model_in_use(a, harness_id, model):
    db = reader(a.db)
    try:
        rows = db.execute("""SELECT t.id FROM task t WHERE t.state!='closed' AND (
              EXISTS (SELECT 1 FROM task_model m WHERE m.task_id=t.id AND m.harness=? AND m.model=?)
           OR EXISTS (SELECT 1 FROM task_fallback f, json_each(f.links) j WHERE f.task_id=t.id
                      AND json_extract(j.value,'$.harness')=? AND json_extract(j.value,'$.model')=?))
            ORDER BY t.id""",(harness_id,model,harness_id,model)).fetchall()
    finally:
        db.close()
    return [r[0] for r in rows]


def catalog_main(a, loaded, now):
    """§5.4 Stage C catalog maintenance subcommands (§2.9.2–§2.9.4)."""
    sub = a.catalog_command
    cm = catalog_module
    if sub=='validate':
        cat = cm['load'](a.file) if a.file else loaded
        if not isinstance(cat,dict):
            raise cat
        return dict(path=cat['path'],status='ok',catalog_version=cat['catalog_version'],sha256=cat['sha256'],
                    warnings=cat['warnings'])
    if sub=='import':
        source = Path(a.file).expanduser()
        info = source.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise cm['CatalogError']('catalog_invalid','匯入來源須為一般檔',dict(path=''))
        if info.st_size>cm['MAX_BYTES']:
            raise cm['CatalogError']('catalog_invalid','模型目錄超過 256 KiB',dict(path=''))
        result = cm['write_catalog'](a.catalog,source.read_bytes(),'import',a.force,now)
        return catalog_output(a,result,'import','imported',now)
    if sub=='edit':
        target = cm['locate'](a.catalog)
        current = cm['_read_current'](target)
        if current is None:
            raise cm['CatalogError']('catalog_missing')
        draft = target.parent/f'.model-catalog.edit-{uuid.uuid4().hex}.json'
        cm['_write_new'](draft,current)
        editor = os.environ.get('VISUAL') or os.environ.get('EDITOR') or 'vi'
        try:
            done = subprocess.run([*shlex.split(editor),str(draft)])
            if done.returncode!=0:
                raise Refusal('editor_failed','編輯器結束代碼非 0',dict(draft=str(draft)))
            result = cm['write_catalog'](a.catalog,draft.read_bytes(),'edit',a.force,now)
        except cm['CatalogError'] as exc:
            raise cm['CatalogError'](exc.code,exc.message,dict(exc.detail,draft=str(draft)))
        draft.unlink()
        return catalog_output(a,result,'edit','edited',now)
    extra = {}
    if sub=='set-model':
        def change(data):
            h, m = catalog_find(data,a.harness,a.model)
            if a.label is not None:
                m['label'] = a.label
            if a.verified is not None:
                m['verified'] = a.verified=='true'
            if a.source is not None:
                m['source'] = a.source
            if a.unavailable_until is not None:
                m['unavailable_until'] = None if a.unavailable_until=='none' else a.unavailable_until
            if a.unavailable_reason is not None:
                m['unavailable_reason'] = a.unavailable_reason
    elif sub=='add-model':
        def change(data):
            h, _ = catalog_find(data,a.harness)
            if any(m['id']==a.model for m in h['models']):
                raise Refusal('model_exists',f'模型已存在：{a.model}')
            efforts = [e for e in a.efforts.split(',') if e]
            if not efforts:
                raise Refusal('effort_unknown','至少需要一個強度')
            model = dict(id=a.model,label=a.label or a.model,resolves_to=None,verified=True,source=a.source,
                         unavailable_until=None,unavailable_reason=None,
                         efforts=[dict(id=e,cli_model=a.cli_model_pattern.replace('{model}',a.model).replace('{effort}',e),
                                       cli_effort=e if h['launch']['effort'] else None,verified=True,source=a.source)
                                  for e in efforts])
            if a.before is not None:
                catalog_find(data,a.harness,a.before)
                h['models'].insert(next(i for i,m in enumerate(h['models']) if m['id']==a.before),model)
            else:
                h['models'].append(model)
    elif sub=='deprecate':
        def change(data):
            h, m = catalog_find(data,a.harness,a.model)
            if a.replaced_by is not None:
                catalog_find(data,a.harness,a.replaced_by)
            since = a.since or cm['taipei_date'](now).isoformat()
            after = a.remove_after or (dt.date.fromisoformat(since)+dt.timedelta(days=30)).isoformat()
            m.update(deprecated=True,replaced_by=a.replaced_by,deprecated_since=since,remove_after=after)
    elif sub=='undeprecate':
        def change(data):
            h, m = catalog_find(data,a.harness,a.model)
            for k in ('deprecated','replaced_by','deprecated_since','remove_after'):
                m.pop(k,None)
    elif sub=='remove-model':
        def change(data):
            h, m = catalog_find(data,a.harness,a.model)
            refs = [p for _,p,_ in cm['model_refs'](data,a.harness,a.model)]
            refs += [cm['_ptr']('harnesses',data['harnesses'].index(h),'models',i,'replaced_by')
                     for i,x in enumerate(h['models']) if x.get('replaced_by')==a.model]
            if refs:
                raise Refusal('model_referenced','仍被目錄引用，請先 replace-refs',dict(paths=refs))
            if m.get('deprecated') is not True:
                raise Refusal('not_deprecated','只能移除已棄用的模型，請先 deprecate')
            if not a.force:
                after = m.get('remove_after')
                if after and cm['taipei_date'](now)<dt.date.fromisoformat(after):
                    raise Refusal('remove_too_early',f'{after} 前不可移除（加 --force 可略過）',dict(remove_after=after))
                tasks = model_in_use(a,a.harness,a.model)
                if tasks:
                    raise Refusal('model_in_use','仍被未結案任務使用（加 --force 可略過）',dict(tasks=tasks))
            h['models'].remove(m)
            pools = data.get('routing',{}).get('quota',{}).get('pools',{}).get(a.harness)
            if pools:
                pools.pop(a.model,None)
    elif sub=='replace-refs':
        extra['replaced'] = []
        def change(data):
            h, new = catalog_find(data,a.harness,a.new)
            efforts = {e['id'] for e in new['efforts']}
            refs = cm['model_refs'](data,a.harness,a.old)
            for kind, pointer, obj in refs:
                if obj.get('effort') is not None and obj['effort'] not in efforts:
                    raise Refusal('effort_unknown',f"{a.new} 沒有強度 {obj['effort']}",dict(path=pointer))
            for kind, pointer, obj in refs:
                obj['model'] = a.new
            extra['replaced'] = [p for _,p,_ in refs]
            return bool(refs) or False
    result = catalog_edit_with(a,now,change)
    return catalog_output(a,result,sub,'updated',now,**extra)


def model_main(a):
    now = int(time.time())
    cmd = a.model_command
    try:
        loaded = ui['load_catalog'](a.catalog)
        cat = loaded if isinstance(loaded,dict) else None
        if cmd=='init-catalog':
            target = catalog_module['locate'](a.catalog)
            if os.path.lexists(target):
                raise Refusal('catalog_exists','模型目錄已存在，不覆寫',dict(path=str(target)))
            target.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            os.chmod(target.parent,0o700)
            fd = os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
            with os.fdopen(fd,'wb') as stream:
                stream.write(catalog_module['EXAMPLE'].read_bytes())
            result = dict(path=str(target),status='created')
        elif cmd=='catalog' and a.catalog_command is not None:
            result = catalog_main(a,loaded,now)
        elif cmd=='catalog':
            if cat is None:
                raise loaded
            result = dict(catalog_module['payload'](cat,a.project,now),path=cat['path'])
        elif cmd in ('show','history','batch'):
            db = reader(a.db)
            try:
                if cmd=='show':
                    d = ui['read'](db,a.id,catalog_path=a.catalog,now=now)
                    result = dict(id=d['id'],project=d['project'],segment=d['segment'],state=d['state'],ui_rev=d['ui_rev'],
                                  catalog_status=d['catalog_status'],routes=d['routes'],defaults=d['route_defaults'])
                elif cmd=='history':
                    one(db,a.id)
                    result = history(db,a.id,cat)
                else:
                    result = [dict(task=r['task_id'],reason=r['reason'],condition_key=r['condition_key'],
                                   route=routing['claim_view'](catalog_module,cat,r,'new' if r['status']=='locked' else 'blocked',
                                                              extended=True))
                              for r in db.execute("""SELECT b.batch_id, b.delivered_at, b.status AS batch_status, c.*
                                  FROM model_claim_batch b JOIN model_claim c USING (task_id, reason, condition_key)
                                  WHERE b.batch_id=? ORDER BY b.task_id""",(a.batch_id,))]
            finally:
                db.close()
        elif cmd=='chain':
            result = chain_main(a,loaded,now)
        elif cmd=='retarget':
            if cat is None:
                raise loaded
            result, failed = retarget(a,cat,now)
            print(json.dumps(result,ensure_ascii=False))
            if failed:
                sys.exit(4)
            return
        elif cmd=='advance':
            db = connect(a.db)
            try:
                with transaction(db):
                    result = segment_advance(db,a.id,a.expect_rev,a.to,now)
            finally:
                db.close()
        elif cmd in ('set','reset'):
            data = dict(segment=a.segment)
            if cmd=='set':
                data.update(harness=a.harness,model=a.model,effort=a.effort)
            d, changed = model_write(a,'model/'+cmd,data)
            result = dict(id=d['id'],ui_rev=d['ui_rev'],segment=a.segment,route=d['routes'][a.segment],changed=changed)
        elif cmd=='defaults':
            if a.missing == bool(a.id) or (a.id and a.project):
                raise Refusal('invalid','指定任務或 --missing 其中之一')
            if a.missing:
                if cat is None:
                    raise loaded
                db = reader(a.db)
                try:
                    keys = [r[0] for r in db.execute("""SELECT id FROM task t WHERE state!='closed' AND (? IS NULL OR project=?)
                        AND (SELECT count(*) FROM task_model m WHERE m.task_id=t.id)<3 ORDER BY priority,sort_key,id""",
                        (a.project,a.project))]
                finally:
                    db.close()
                result, failed = [], False
                for key in keys:
                    a.request_id = None
                    try:
                        result.append(apply_defaults(a,key,a.force,cat))
                    except (ui['Error'],catalog_module['CatalogError'],ValueError) as exc:
                        r = refusal(exc)
                        failed = True
                        result.append(dict(id=key,error=r.code,message=r.message))
                print(json.dumps(result,ensure_ascii=False))
                if failed:
                    sys.exit(4)
                return
            result = apply_defaults(a,a.id,a.force,cat)
        print(json.dumps(result,ensure_ascii=False))
    except (Refusal,ui['Error'],catalog_module['CatalogError'],OSError,sqlite3.Error,ValueError,KeyError) as exc:
        emit_refusal(exc)


def parse_links(spec):
    """`codex,agy:claude-opus-5-5:high,grok` → links; '' → [] (explicitly no fallback)."""
    if spec=='':
        return []
    links = []
    for i, part in enumerate(spec.split(',')):
        fields = part.split(':')
        if len(fields)>3 or any(f=='' for f in fields):
            raise Refusal('chain_invalid','環節格式為 harness[:model[:effort]]',dict(index=i))
        fields += [None]*(3-len(fields))
        links.append(dict(harness=fields[0],model=fields[1],effort=fields[2]))
    return links


def chain_main(a, loaded, now):
    cat = loaded if isinstance(loaded,dict) else None
    if a.chain_command=='show':
        db = reader(a.db)
        try:
            t = one(db,a.id)
            chains = ui['fallback_detail'](db,t,loaded,now)
        finally:
            db.close()
        on_unknown = catalog_module['routing_config'](cat)['quota']['on_unknown'] if cat else None
        return dict(id=t['id'],project=t['project'],on_unknown=on_unknown,chains=chains)
    if a.chain_command=='set':
        d, changed = model_write(a,'model/chain_set',dict(segment=a.segment,links=parse_links(a.links)))
    else:
        d, changed = model_write(a,'model/chain_reset',dict(segment=a.segment))
    db = connect(a.db,True)
    try:
        t = one(db,a.id)
        chain = catalog_module['chain_for'](db,cat,a.id,t['project'],a.segment)
    finally:
        db.close()
    out = dict(id=a.id,ui_rev=d['ui_rev'],segment=a.segment,links=chain['links'],changed=changed)
    if a.chain_command=='reset':
        out['chain_source'] = chain['chain_source']
    return out


def retarget(a, cat, now):
    """§5.4 Stage C: move open tasks' task_model / task_fallback refs from (harness, old) to (harness, new).

    One transaction per task, one ui_model_set event (src=cli, event_key uuid4) and ui_rev+1 per changed task.
    """
    h = catalog_module['harness'](cat,a.harness)
    if h is None:
        raise Refusal('harness_unknown','目錄沒有這個 harness',dict(harness=a.harness))
    target = next((m for m in h['models'] if m['id']==a.to),None)
    if target is None:
        raise Refusal('model_unknown','目錄沒有這個模型',dict(harness=a.harness,model=a.to))
    efforts = {e['id'] for e in target['efforts']}
    db = connect(a.db)
    out, failed = [], False
    try:
        keys = [r[0] for r in db.execute("""SELECT id FROM task WHERE state!='closed' AND (? IS NULL OR project=?)
            ORDER BY priority,sort_key,id""",(a.project,a.project))]
        for key in keys:
            with transaction(db):
                rows, changes = [], []
                for r in db.execute('SELECT * FROM task_model WHERE task_id=? AND harness=? AND model=? ORDER BY segment',
                                    (key,a.harness,a.old_model)).fetchall():
                    item = dict(id=key,segment=r['segment'],table='task_model',
                                **{'from':dict(harness=a.harness,model=a.old_model,effort=r['effort'])},
                                to=dict(harness=a.harness,model=a.to,effort=r['effort']),status=None,error=None)
                    if r['effort'] not in efforts:
                        item.update(status='error',error='effort_unknown')
                    else:
                        item['status'] = 'would_change' if a.dry_run else 'changed'
                        if not a.dry_run:
                            db.execute("""UPDATE task_model SET model=?,origin='cli',default_rule=NULL,catalog_version=?,updated_at=?
                                WHERE task_id=? AND segment=?""",(a.to,cat['catalog_version'],now,key,r['segment']))
                            changes.append((r['segment'],catalog_module['label'](cat,a.harness,a.old_model,r['effort']),
                                            catalog_module['label'](cat,a.harness,a.to,r['effort']),None))
                    rows.append(item)
                for r in db.execute('SELECT * FROM task_fallback WHERE task_id=? ORDER BY segment',(key,)).fetchall():
                    links = json.loads(r['links'])
                    hits = [i for i,l in enumerate(links) if l.get('harness')==a.harness and l.get('model')==a.old_model]
                    if not hits:
                        continue
                    bad = [i for i in hits if links[i].get('effort') is not None and links[i]['effort'] not in efforts]
                    new = [dict(l,model=a.to) if i in hits else l for i,l in enumerate(links)]
                    item = dict(id=key,segment=r['segment'],table='task_fallback',
                                **{'from':[links[i] for i in hits]},to=[new[i] for i in hits],status=None,error=None)
                    if bad:
                        item.update(status='error',error='effort_unknown')
                    else:
                        item['status'] = 'would_change' if a.dry_run else 'changed'
                        if not a.dry_run:
                            db.execute('UPDATE task_fallback SET links=?,origin=?,catalog_version=?,updated_at=? WHERE task_id=? AND segment=?',
                                       (json.dumps(new,ensure_ascii=False),'cli',cat['catalog_version'],now,key,r['segment']))
                            changes.append((r['segment'],ui['chain_text'](cat,links),ui['chain_text'](cat,new),None))
                    rows.append(item)
                if changes:
                    db.execute('UPDATE task SET ui_rev=ui_rev+1 WHERE id=?',(key,))
                    record(db,'track-ui',str(uuid.uuid4()),key,digest(key,'model/retarget',a.harness,a.old_model,a.to),
                           'ui_model_set',now,ui['change_text'](changes,'cli'))
            failed = failed or any(r['status']=='error' for r in rows)
            out += rows
    finally:
        db.close()
    return out, failed


def scope_file(path):
    """Local JSON edit file: at most 256 KiB, one object, no duplicate keys."""
    def pairs(items):
        keys = [k for k, _ in items]
        if len(keys) != len(set(keys)):
            raise Refusal('scope_invalid', 'JSON 有重複的鍵', dict(field='request'))
        return dict(items)
    with open(path, 'rb') as stream:
        raw = stream.read(262145)
    if len(raw) > 262144:
        raise Refusal('scope_invalid', '檔案超過 256 KiB', dict(field='request'))
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=pairs)
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise Refusal('scope_invalid', '檔案不是合法的 UTF-8 JSON', dict(field='request'))


def scope_main(a, now):
    """track parallel inputs/edit (spec §6): read or edit one task's work scope; needs migration 003."""
    if a.parallel_command=='edit':
        data = dict(scope=scope_file(a.file), request_id=a.request_id or str(uuid.uuid4()))
        if a.expect_ui_rev is not None:
            data['expected_ui_rev'] = a.expect_ui_rev
        db = connect(a.db)
        try:
            with transaction(db):
                ui['mutate'](db,a.id,'parallel/scope',data,'track-ui',now)
                refresh(db,now)
        finally:
            db.close()
    db = reader(a.db)
    try:
        result = ui['scope_read'](db,a.id)
        result['ui_rev'] = one(db,a.id)['ui_rev']
    finally:
        db.close()
    print(json.dumps(result,ensure_ascii=False))


def groups_main(a, now):
    """track parallel groups [--dry-run --overlay F --as-of T] (spec §3, §7): read-only grouping advice.
    The dry run reads only the overlay file: no database, migration, event, wake or lease is touched."""
    if a.dry_run or a.overlay or a.as_of:
        if not (a.dry_run and a.overlay and a.as_of):
            raise Refusal('overlay_invalid', '--dry-run、--overlay、--as-of 三者須一起使用')
        try:
            as_of = rules.as_of_seconds(a.as_of)
            snap = rules.snapshot_from_overlay(scope_file(a.overlay), as_of,
                                               lambda raw: paths.task_parallel_config(dict(task_parallel=raw)))
        except rules.ScopeError as exc:
            raise Refusal('overlay_invalid', exc.message, dict(field=exc.field))
        except Refusal as exc:
            raise Refusal('overlay_invalid', exc.message, exc.detail)
        result = rules.judge(snap, as_of)
        result['dry_run'] = True
    else:
        loaded = ui['load_catalog'](a.catalog)
        cat = loaded if isinstance(loaded, dict) else None
        db = reader(a.db)
        try:
            ui['scope_supported'](db)
            result = parallel_api.live_groups(db, now, cat)  # carries external_occupancy (not tracked)
        finally:
            db.close()
        result['dry_run'] = False
    print(json.dumps(result,ensure_ascii=False))


live_snapshot = parallel_api.live_snapshot


def judge_main(a, now):
    """track parallel judge/judge-work/retry/requests (spec §4). Needs migration 003; only adapters registered
    in the private profile run, and only judge-work starts one. The task itself is never changed."""
    loaded = ui['load_catalog'](a.catalog)
    cat = loaded if isinstance(loaded, dict) else None
    config = paths.judge_config()
    db = connect(a.db) if a.parallel_command!='requests' else reader(a.db)
    try:
        ui['scope_supported'](db)
        if a.parallel_command=='requests':
            if a.request_id:
                out = judges.request_row(db, a.request_id)
            else:
                out = [judges.request_row(db, r[0]) for r in db.execute(
                    'SELECT request_id FROM parallel_request ORDER BY queued_at DESC,request_id LIMIT 50')]
        elif a.parallel_command=='judge-work':
            def current():
                snap = live_snapshot(db, cat)
                return rules.snapshot_hash(snap)
            done = judges.work_once(db, transaction, current, config['adapters'], now, lambda: int(time.time()))
            out = None if done is None else judges.request_row(db, done)
        elif a.parallel_command=='retry':
            with transaction(db):
                out = judges.retry(db, a.request_id, now, config['adapters'])
        else:
            with transaction(db):
                snap = live_snapshot(db, cat)
                result = rules.judge(snap, now)  # rule baseline: same request key as the reconcile hook
                if a.by=='manual':
                    if not (a.verdict and a.reason and len(a.task)==1) or a.unknown:
                        raise Refusal('judge_invalid', '--by manual 需要一個 --task、--verdict 與 --reason')
                    out = dict(assessment_id=judges.manual(db, result, a.task[0], a.peer, a.verdict, a.reason, now),
                               snapshot_hash=result['snapshot_hash'])
                else:
                    if a.by in paths.RESERVED_JUDGES or not paths._KEY.fullmatch(a.by) or a.verdict or a.reason or a.peer:
                        raise Refusal('judge_invalid', '外部判斷只接受已登錄的 harness ID 與 --unknown／--task')
                    if a.unknown == bool(a.task):
                        raise Refusal('judge_invalid', '請擇一使用 --unknown 或 --task')
                    targets = [u['task_id'] for u in result['unknown']] if a.unknown else a.task
                    row, created = judges.enqueue(db, snap, result, targets, a.by, 'cli', now, config['adapters'])
                    out = dict(row, created=created)
    except judges.JudgeError as exc:
        raise Refusal(exc.code, exc.message)
    finally:
        db.close()
    print(json.dumps(out,ensure_ascii=False))


def parallel_main(a):
    now = int(time.time())
    try:
        if a.parallel_command in ('judge','judge-work','retry','requests'):
            return judge_main(a, now)
        if a.parallel_command in ('inputs','edit'):
            return scope_main(a, now)
        if a.parallel_command=='groups':
            return groups_main(a, now)
        loaded = ui['load_catalog'](a.catalog)
        if a.parallel_command=='set':
            d, changed = model_write(a,'parallel/set',dict(segment=a.segment,mode=a.mode))
        db = reader(a.db)
        try:
            t = one(db,a.id)
            effective = ui['parallel_effective'](db,a.id,loaded)
            settings = ui['parallel_settings'](db,a.id)
        finally:
            db.close()
        if a.parallel_command=='set':
            result = dict(id=a.id,ui_rev=d['ui_rev'],target=a.segment or 'task',mode=a.mode,effective=effective,changed=changed)
        else:
            result = dict(id=t['id'],project=t['project'],segment=t['segment'],settings=settings,effective=effective)
        print(json.dumps(result,ensure_ascii=False))
    except (Refusal,ui['Error'],catalog_module['CatalogError'],OSError,sqlite3.Error,ValueError,KeyError) as exc:
        emit_refusal(exc)


def quota_parser(sub):
    quotas = sub.add_parser('quota').add_subparsers(dest='quota_command',required=True)
    check = quotas.add_parser('check')
    check.add_argument('--harness')
    check.add_argument('--if-stale',action='store_true')
    quotas.add_parser('show').add_argument('--harness')
    qset = quotas.add_parser('set')
    qset.add_argument('harness')
    qset.add_argument('--pool',default='default')
    qset.add_argument('--state',required=True,choices=('ok','low','exhausted','unknown'))
    qset.add_argument('--until',required=True)
    qset.add_argument('--note')
    clear = quotas.add_parser('clear')
    clear.add_argument('harness')
    clear.add_argument('--pool',default='default')


QUOTA_COLUMNS = ('harness','pool','origin','state','remaining_fraction','resets_at','window_label','windows','source',
                 'detail_code','observed_at','checked_at','expires_at','note')


def quota_event(db, harness_id, pool, origin, checked_at, old, new, source, detail, now):
    evidence = f"{harness_id}/{pool} {old or '∅'} → {new or '∅'} src={source}"+(f' detail={detail}' if detail else '')
    key = f'{harness_id}:{pool}:{origin}:{checked_at}'
    aliases = paths.source_aliases('tt-quota')
    if db.execute(f"SELECT 1 FROM event WHERE source IN ({','.join('?'*len(aliases))}) AND event_key=?",(*aliases,key)).fetchone():
        return
    record(db,'tt-quota',key,None,None,'quota_state',now,evidence)


def quota_upsert(db, entry, origin, now, *, expires_at):
    """§2.8.5: upsert one quota_snapshot row inside the caller's BEGIN IMMEDIATE; True when a quota_state event was written."""
    if not db.in_transaction:
        raise RuntimeError('quota_upsert needs an open BEGIN IMMEDIATE transaction')
    old = db.execute('SELECT state FROM quota_snapshot WHERE harness=? AND pool=? AND origin=?',
                     (entry['harness'],entry['pool'],origin)).fetchone()
    checked = entry.get('checked_at')
    checked = now if checked is None else checked
    values = dict(harness=entry['harness'],pool=entry['pool'],origin=origin,state=entry['state'],
                  remaining_fraction=entry.get('remaining_fraction'),resets_at=entry.get('resets_at'),
                  window_label=entry.get('window'),windows=json.dumps(entry.get('windows') or [],ensure_ascii=False),
                  source=entry.get('source'),detail_code=entry.get('detail_code'),observed_at=entry.get('observed_at'),
                  checked_at=checked,expires_at=expires_at,note=entry.get('note'))
    db.execute('INSERT INTO quota_snapshot ('+','.join(QUOTA_COLUMNS)+') VALUES ('+','.join('?'*len(QUOTA_COLUMNS))+')'
               ' ON CONFLICT(harness, pool, origin) DO UPDATE SET '
               +','.join(f'{c}=excluded.{c}' for c in QUOTA_COLUMNS[3:]),tuple(values[c] for c in QUOTA_COLUMNS))
    if old is not None and old[0]==entry['state']:
        return False
    quota_event(db,entry['harness'],entry['pool'],origin,checked,old[0] if old else None,entry['state'],
                values['source'],values['detail_code'],now)
    return True


QUOTA_OUTPUT = ('harness','pool','state','remaining_fraction','resets_at','window','windows','source','detail_code',
                'observed_at','checked_at')


def quota_check(a, cat, now):
    """Run the enabled adapters (all of them first), then write every entry in one BEGIN IMMEDIATE."""
    cfg = catalog_module['routing_config'](cat)['quota']
    adapters = cfg['adapters']
    harnesses = [h for h,name in adapters.items() if name is not None]
    if a.harness is not None:
        harnesses = [h for h in harnesses if h==a.harness]
    db = connect(a.db)
    try:
        if a.if_stale:
            harnesses = [h for h in harnesses if not db.execute(
                "SELECT 1 FROM quota_snapshot WHERE harness=? AND origin='adapter' AND expires_at>?",(h,now)).fetchone()]
        if not harnesses:
            return []
        from . import quota as quota_module
        quota = vars(quota_module)
        home = Path.home()
        cli = {h['id']:h.get('cli') for h in cat['data']['harnesses']}
        ctx = dict(now=now,state_root=str(paths.state),timeout=cfg['timeout_seconds'],home=home,search_dirs=quota['default_search_dirs'](home),
                   cfg=cfg,catalog=catalog_module,cli=cli)
        entries = quota['run'](harnesses,ctx)
        if entries:
            with transaction(db):
                for e in entries:
                    quota_upsert(db,e,'adapter',now,expires_at=e['checked_at']+cfg['ttl_seconds'])
    finally:
        db.close()
    return [dict({k:e.get(k) for k in QUOTA_OUTPUT},origin='adapter') for e in entries]


def quota_until(value, now):
    if not catalog_module['ZONED'].fullmatch(value or ''):
        raise Refusal('quota_invalid','--until 須為帶時區位移的 ISO 時間',dict(field='until'))
    until = int(dt.datetime.fromisoformat(value.replace('Z','+00:00')).timestamp())
    if until<=now or until>now+7*86400:
        raise Refusal('quota_invalid','--until 須晚於現在且不晚於 7 天後',dict(field='until'))
    return until


def quota_target(a, cat):
    if not catalog_module['HARNESS_ID'].fullmatch(a.harness):
        raise Refusal('quota_invalid','harness 格式錯誤',dict(field='harness'))
    if not catalog_module['POOL_ID'].fullmatch(a.pool):
        raise Refusal('quota_invalid','pool 格式錯誤',dict(field='pool'))
    if catalog_module['harness'](cat,a.harness) is None:
        raise Refusal('harness_unknown','目錄沒有這個 harness',dict(harness=a.harness))


def quota_main(a):
    now = int(time.time())
    cmd = a.quota_command
    try:
        if cmd=='show':
            loaded = ui['load_catalog'](a.catalog)
            cfg = catalog_module['routing_config'](loaded)['quota'] if isinstance(loaded,dict) else None
            db = reader(a.db)
            try:
                rows = db.execute('SELECT * FROM quota_snapshot WHERE ? IS NULL OR harness=? ORDER BY harness, pool, origin',
                                  (a.harness,a.harness)).fetchall()
            finally:
                db.close()
            result = dict(ttl_seconds=catalog_module['_quota_cfg'](cfg)['ttl_seconds'],now=now,
                          entries=[catalog_module['quota_view'](r,now,cfg) for r in rows])
        else:
            loaded = ui['load_catalog'](a.catalog)
            if not isinstance(loaded,dict):
                raise loaded
            if cmd=='check':
                result = quota_check(a,loaded,now)
            elif cmd=='set':
                quota_target(a,loaded)
                until = quota_until(a.until,now)
                note = a.note[:200] if a.note else None
                db = connect(a.db)
                try:
                    with transaction(db):
                        quota_upsert(db,dict(harness=a.harness,pool=a.pool,state=a.state,windows=[],source='manual',
                                             checked_at=now,observed_at=now,note=note),'manual',now,expires_at=until)
                    row = db.execute("SELECT * FROM quota_snapshot WHERE harness=? AND pool=? AND origin='manual'",
                                     (a.harness,a.pool)).fetchone()
                finally:
                    db.close()
                result = catalog_module['quota_view'](row,now,catalog_module['routing_config'](loaded)['quota'])
            else:
                quota_target(a,loaded)
                cfg = catalog_module['routing_config'](loaded)['quota']
                db = connect(a.db)
                try:
                    with transaction(db):
                        old = db.execute("SELECT state FROM quota_snapshot WHERE harness=? AND pool=? AND origin='manual'",
                                         (a.harness,a.pool)).fetchone()
                        if old is not None:
                            db.execute("DELETE FROM quota_snapshot WHERE harness=? AND pool=? AND origin='manual'",
                                       (a.harness,a.pool))
                            quota_event(db,a.harness,a.pool,'manual',now,old[0],None,'manual',None,now)
                finally:
                    db.close()
                result = dict(harness=a.harness,pool=a.pool,deleted=old is not None)
        print(json.dumps(result,ensure_ascii=False))
    except (Refusal,ui['Error'],catalog_module['CatalogError'],OSError,sqlite3.Error,ValueError,KeyError) as exc:
        emit_refusal(exc)


def next_nine(now):
    """Next 09:00 Taipei, same rule as import_existing.load() for blocked tasks."""
    nine = dt.datetime.fromtimestamp(now, TPE).replace(hour=9, minute=0, second=0, microsecond=0)
    if nine.timestamp() <= now:
        nine += dt.timedelta(days=1)
    return int(nine.timestamp())


def add_text(value, limit, field):
    value = value.strip()
    if not (1 <= len(value) <= limit) or any(unicodedata.category(c)=='Cc' for c in value) or store.scan(value):
        raise Refusal('add_invalid', field+' 需為 1–'+str(limit)+' 字、不含控制字元或敏感資料', dict(field=field))
    return value


def add_check(a):
    """§3 step 2: argument checks before any transaction."""
    title = add_text(a.title, 120, 'title')
    step = add_text(a.next_action, 200, 'next_action')
    if a.task in a.parent:
        raise Refusal('add_invalid', '--parent 不可等於 --task', dict(parent=a.task))
    if a.state=='waiting' and not a.parent:
        raise Refusal('add_invalid', 'waiting 需要至少一個還沒滿足的 --parent；沒有前置就用 ready 或 blocked')
    return title, step


def add_task(db, a, now, title, step):
    """track add: INSERT only (task, event, dep); never touches existing rows. Run inside transaction()."""
    old = db.execute('SELECT project,title,state,rev,last_action FROM task WHERE id=?',(a.task,)).fetchone()
    if old:
        raise Refusal('task_exists', '任務已存在，請改用既有指令並帶 --expect-rev', dict(id=a.task, **dict(old)))
    if not a.new_project and not db.execute('SELECT 1 FROM task WHERE project=? LIMIT 1',(a.project,)).fetchone():
        raise Refusal('add_invalid', '專案 '+a.project+' 還沒有任何任務；確定要建新專案請加 --new-project',
                      dict(project=a.project))
    parents = []
    for parent in dict.fromkeys(a.parent):
        row = db.execute('SELECT id,run_id FROM task WHERE id=?',(parent,)).fetchone()
        if not row:
            raise Refusal('parent_missing', '前置任務不存在', dict(parent=parent))
        if row['run_id'] is None:
            raise Refusal('parent_not_ready', '前置任務還沒登錄（沒有 run_id）', dict(parent=parent))
        parents.append((parent, row['run_id']))
    run = a.task+'-r1'
    db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,
        last_action,last_at,check_at,baseline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (a.task, a.project, title, a.state, paths.driver, a.term, run, step, 'track-add', now,
         next_nine(now) if a.state=='blocked' else now, now))
    if record(db,'track-add',a.task,a.task,run,'add',now,'track-add') != 1:
        raise ValueError('event already recorded')
    for parent, scope in parents:
        db.execute('INSERT INTO dep VALUES (?,?,?,?)',(a.task,parent,'MERGED',scope))
    if a.state=='waiting' and not db.execute('SELECT 1 FROM unmet WHERE child=?',(a.task,)).fetchone():
        raise Refusal('add_invalid', 'waiting 需要至少一個還沒滿足的 --parent；沒有前置就用 ready 或 blocked')
    return dict(id=a.task, project=a.project, state=a.state, rev=1, run_id=run, parents=[p for p, _ in parents])


def add_main(a):
    try:
        title, step = add_check(a)
        db = connect(a.db)
        try:
            with transaction(db):
                result = add_task(db, a, int(time.time()), title, step)
        finally:
            db.close()
    except Exception as exc:
        emit_refusal(exc)
    print(json.dumps(result, ensure_ascii=False))


def main():
    p=parser()
    a=p.parse_args()
    if a.command=='claim' and a.extended and not a.route:
        p.error('--extended requires --route')
    if a.command=='migrate':
        connect(a.db,migrate=False).close()
        if a.task_parallel:
            status=migration['ensure_task_parallel'](a.db)
        else:
            status=migration['ensure_migrated'](a.db)
        if a.projects_ui:  # may be combined with --task-parallel; the last opt-in names the output
            status=migration['ensure_projects_ui'](a.db)
        db=connect(a.db,True)
        try:
            names=migration['names' if a.task_parallel or a.projects_ui else 'core_names'](db)
        finally:
            db.close()
        name=migration['NAME_004' if a.projects_ui else 'NAME_003' if a.task_parallel else 'NAME_002']
        print(json.dumps(dict(name=name,status=status,applied=names)))
        return
    if a.command=='model':
        model_main(a)
        return
    if a.command=='quota':
        quota_main(a)
        return
    if a.command=='parallel':
        parallel_main(a)
        return
    if a.command=='spec':
        spec_main(a)
        return
    if a.command=='draft' and a.draft_command=='register':
        draft_register(a)
        return
    if a.command=='add':
        add_main(a)
        return
    if a.command in ('pause','resume','priority','draft'):
        reading = a.command=='draft' and a.draft_command in ('list','show')
        if reading:
            migration['ensure_migrated'](a.db,readonly=True)
            db = connect(a.db,True)
            try:
                result = ui['read'](db,getattr(a,'id',None),'drafts' if a.draft_command=='list' else 'draft')
            finally:
                db.close()
        else:
            connect(a.db).close()
            data = dict(request_id=str(uuid.uuid4()))
            for field in ('priority','version'):
                if hasattr(a,field):
                    data[field] = getattr(a,field)
            if getattr(a,'expect_ui_rev',None) is not None:
                data['expected_ui_rev'] = a.expect_ui_rev
            action = {'ack':'draft/ack','register':'draft/register'}.get(getattr(a,'draft_command',None),a.command)
            result = ui['write'](a.db,a.id,action,data,'track-ui')
            result = {k:result[k] for k in ('id','ui_rev','paused','priority','ready_version','status') if k in result}
        print(json.dumps(result,ensure_ascii=False))
        return
    if a.command=='recheck-spread':
        db=connect(a.db,readonly=a.dry_run)
        if a.dry_run:
            result=recheck_spread(db,a)
        else:
            with transaction(db):
                result=recheck_spread(db,a)
        print(json.dumps(result))
        return
    db=connect(a.db,a.command=='show')
    now=int(time.time())
    if a.command=='ingest-ledger':
        stats=ingest(db,a.watch,now)
        with transaction(db):
            refresh(db,now)
        print(json.dumps(stats))
        return
    if a.command=='show':
        result=handle_command(db,a,now)
        if a.task_parallel:
            loaded=ui['load_catalog'](a.catalog)
            db.execute('BEGIN')
            try:
                result['task_parallel']=parallel_api.summaries(db,now,loaded if isinstance(loaded,dict) else None,
                                                               [a.task])[a.task]
            finally:
                db.rollback()
    else:
        try:
            with transaction(db):
                result=handle_command(db,a,now)
        except Refusal as exc:
            emit_refusal(exc)
    if result:
        print(json.dumps(result,ensure_ascii=False))


if __name__=='__main__':
    try:
        main()
    except ui['Error'] as exc:
        sys.exit('track: '+str(exc))
    except MergeError as exc:
        sys.exit('track: merged refused: '+str(exc))
    except (OSError,sqlite3.Error,ValueError,KeyError) as exc:
        if str(exc)=='請先執行 track migrate':
            sys.exit(str(exc))
        sys.exit('track: '+type(exc).__name__+' (check input, revision and source availability)')
