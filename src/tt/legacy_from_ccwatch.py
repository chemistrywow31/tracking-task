"""Import confirmed cc-watch HTTP deliveries for one Taipei calendar day."""
import argparse
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from tt import compat
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import tempfile

from . import paths

TPE = timezone(timedelta(hours=8))
STATE = paths.state
WATCH = paths.watch
REASONS = {'done':'review','ready-local':'review','plan-ready':'review','local-done':'review',
           'saved':'resume','stall-20m':'running','stall-60m':'running','blocked':'blocked'}


class ReceiptUnavailable(ValueError):
    pass


def deliveries(lines, day, db):
    rows = []
    for line in lines:
        if not line.endswith('\n') or not line.startswith(day.isoformat()+' '):
            continue
        match = re.fullmatch(r'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.+) http=2[0-9]{2}\n',line)
        if not match:
            continue
        label = match[2].split()
        # v4 sends one HTTP request for the entire P0/P1 batch.
        if label[:1]==['v4']:
            if len(label)!=6 or label[1] not in ('P0','P1') or not (
                re.fullmatch(r'n0=\d+',label[4]) and re.fullmatch(r'n1=\d+',label[5])):
                continue
            terminal,kind = label[2:4]
            combined = int(label[4][3:])+int(label[5][3:])!=1
        else:
            if len(label)<2:
                continue
            terminal,kind = label[:2]
            combined = False
        at = int(datetime.strptime(match[1],'%Y-%m-%d %H:%M:%S').replace(tzinfo=TPE).timestamp())
        eid = sha256(line.encode()).hexdigest()[:24]
        reason = REASONS.get(kind.lower(),'legacy-other')
        term = terminal
        if re.fullmatch('[a-f0-9]{8}',term):
            tasks = db.execute("SELECT id,run_id,baseline FROM task WHERE substr(term,1,13)=?",('term_'+term,)).fetchall()
        else:
            tasks = db.execute('SELECT id,run_id,baseline FROM task WHERE term=?',(term,)).fetchall()
        # A shared term needs an explicit task/run in the label. Never attach an
        # older receipt to the current run solely because the term was reused.
        hits = [task for task in tasks if task[2]<=at]
        if len(tasks)>1:
            hits = [task for task in hits if task[0] in label[2:] or task[1] in label[2:]]
        task = hits[0][0] if len(hits)==1 and not combined else 'unmapped:'+eid
        rows.append(dict(at=at,items=[dict(task=task,reason='legacy-batch' if combined else reason)]))
    return rows


def keys(row):
    return {(row['at'],item['task'],item['reason']) for item in row['items']}


def run(watch, state, day, dry):
    receipt = watch/'cc-watch.log'
    try:
        fd = os.open(receipt, os.O_RDONLY | compat.O_NOFOLLOW | compat.O_NONBLOCK)
    except OSError:
        raise ReceiptUnavailable from None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ReceiptUnavailable
        with open(fd, encoding='utf-8', errors='replace', closefd=False) as stream:
            db = sqlite3.connect((state/'tasks.sqlite3').as_uri()+'?mode=ro',uri=True)
            try:
                rows = deliveries(stream,day,db)
            finally:
                db.close()
    finally:
        os.close(fd)
    out = state/'shadow/legacy.jsonl'
    def collect():
        old = out.read_bytes() if out.exists() else b''
        seen = {k for line in old.splitlines() for k in keys(json.loads(line))}
        new = []
        for row in rows:
            if not seen.intersection(keys(row)):
                new.append(row)
                seen.update(keys(row))
        return old,new
    def summary(new):
        counts = Counter(item['reason'] for row in new for item in row['items'])
        return dict(day=day.isoformat(),dry_run=dry,added=len(new),by_reason=dict(sorted(counts.items())))
    if dry:
        return summary(collect()[1])
    out.parent.mkdir(mode=0o700,exist_ok=True)
    with (out.parent/'legacy.lock').open('a') as lock:
        compat.flock(lock)
        old,new = collect()
        if new or not out.exists():
            with tempfile.NamedTemporaryFile(dir=out.parent,delete=False) as tmp:
                name = Path(tmp.name)
                try:
                    tmp.write(old)
                    if old and not old.endswith(b'\n'):
                        tmp.write(b'\n')
                    for row in new:
                        tmp.write(json.dumps(row).encode()+b'\n')
                    tmp.flush()
                    os.fsync(tmp.fileno())
                    os.replace(name,out)
                finally:
                    name.unlink(missing_ok=True)
        return summary(new)


def main(argv=None):
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--day',type=date.fromisoformat,default=datetime.now(TPE).date()-timedelta(days=1))
    p.add_argument('--dry-run',action='store_true')
    a=p.parse_args(argv)
    os.umask(0o077)
    try:
        print(json.dumps(run(WATCH,STATE,a.day,a.dry_run)))
    except ReceiptUnavailable:
        sys.exit('收據來源無法使用')
    except (OSError,sqlite3.Error,ValueError,KeyError):
        sys.exit('legacy-from-ccwatch: 讀取或核對失敗')


if __name__=='__main__':
    main()
