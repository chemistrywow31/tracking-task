"""Poll an isolated SQLite snapshot and journal each simulated delivery once."""
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import tempfile

from . import paths


def poll(module, path, watch, now):
    core = module['core']
    path = Path(path).resolve()
    directory = path.parent/'shadow'
    os.umask(0o077)
    directory.mkdir(mode=0o700,exist_ok=True)
    with (directory/'poll.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        # Fresh snapshot includes operator actions during the comparison window.
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            snapshot = Path(tmp)/'shadow.sqlite3'
            src = core['connect'](path,readonly=True)
            dst = sqlite3.connect(snapshot)
            try:
                src.backup(dst)
            finally:
                src.close()
                dst.close()
            db = core['connect'](snapshot)
            try:
                module['reconcile'](db,watch,now)
                if 'drain' in module:
                    module['drain']()  # bounded; the snapshot is removed after this block
                journal = directory/'batches.jsonl'
                with journal.open('a+') as log:
                    log.seek(0)
                    seen = {k for line in log for k in json.loads(line)['keys']}
                    with core['transaction'](db):
                        for task,reason,condition in db.execute("SELECT task_id,reason,condition_key FROM wake WHERE delivery IN ('pending','leased')").fetchall():
                            if core['digest'](task,reason,condition) in seen:
                                db.execute("UPDATE wake SET delivery='acked' WHERE task_id=? AND reason=? AND condition_key=?",(task,reason,condition))
                        batch = core['claim'](db,now)
                        if batch:
                            keys = [core['digest'](*r) for r in db.execute('SELECT task_id,reason,condition_key FROM wake WHERE batch_id=?',(batch[0]['batch'],))]
                            items = [dict(task=r['task'],reason=r['reason'],rev=r['rev']) for r in batch]
                            log.write(json.dumps(dict(at=now,batch=batch[0]['batch'],items=items,keys=keys))+'\n')
                            log.flush()
                            os.fsync(log.fileno())
            finally:
                if 'abandon' in module:
                    module['abandon']()  # a judgment past the drain must not use the snapshot removed below
                db.close()


def compare(directory, day):
    """Compare sanitized dispatcher delivery receipts with simulated notifications."""
    import collections
    import datetime as dt
    zone = dt.timezone(dt.timedelta(hours=8))
    start = dt.datetime.combine(dt.date.fromisoformat(day),dt.time(),zone).timestamp()
    def load(name):
        with (directory/name).open() as stream:
            return [json.loads(line) for line in stream]
    groups = collections.defaultdict(lambda: [[],[]])
    for index, records in enumerate((load('batches.jsonl'),load('legacy.jsonl'))):
        for row in records:
            for item in row['items']:
                groups[(item['task'],item['reason'])][index].append(row['at'])
    results = []
    for (task,reason), (new,old) in sorted(groups.items()):
        # One-to-one nearest match in a five-minute window, including adjacent days.
        old.sort()
        for at in sorted(new):
            nearest=min(old,key=lambda stamp:abs(at-stamp),default=None)
            if nearest is not None and abs(at-nearest)<=300:
                old.remove(nearest)
                results.append((nearest,task,reason,'matched',at-nearest))
            else:
                results.append((at,task,reason,'new-only',None))
        results.extend((at,task,reason,'legacy-only',None) for at in old)
    return [dict(at=at,task=task,reason=reason,result=result,delay_s=delay)
            for at,task,reason,result,delay in sorted(results) if start<=at<start+86400]


def main(argv=None):
    import argparse
    p=argparse.ArgumentParser()
    p.add_argument('day')
    p.add_argument('--directory',type=Path,default=paths.shadow)
    a=p.parse_args(argv)
    for row in compare(a.directory,a.day):
        print(json.dumps(row))


if __name__=='__main__':
    main()
