"""Synthetic databases for the dashboard, project and live-update tests (temporary directories only)."""
import hashlib
import os
from pathlib import Path
import sqlite3

from ttenv import SRC, load  # noqa: F401

migrate = load('migrate')
SCHEMA = (SRC / 'tt' / 'schema.sql').read_text()
PROJECTS = ('alpha', 'beta', 'gamma', 'delta', 'epsilon')


def new_db(directory, name='synth.sqlite3', migrated=True):
    """A phase-one database with 001/002 applied (unless migrated=False) and no tasks."""
    path = Path(directory) / name
    os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    db = sqlite3.connect(path)
    try:
        db.executescript(SCHEMA)
        db.commit()
    finally:
        db.close()
    if migrated:
        migrate['ensure_migrated'](path)
    return path


def add_task(db, key, project, state, now, **values):
    row = dict(id=key, project=project, title='合成任務 ' + key, state=state, driver='dispatcher',
               next_action='繼續處理', last_action='已更新', last_at=now - 600, check_at=now + 86400)
    row.update(values)
    columns = ','.join(row)
    db.execute(f'INSERT INTO task({columns}) VALUES ({",".join("?" * len(row))})', tuple(row.values()))


def add_card(db, key, task_id, status, due_at):
    db.execute("""INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
        VALUES (?,?,'scope','要採用哪個方案？','[]','建議甲案','合成','維持現狀',?,?)""", (key, task_id, status, due_at))


def seed_legacy(path, now, count=195):
    """Mostly closed historical tasks spread over the synthetic projects."""
    db = sqlite3.connect(path)
    try:
        for i in range(count):
            state = 'closed' if i % 13 else ('running', 'review', 'ready')[i % 3]
            add_task(db, f'old-{i:03}', PROJECTS[i % 5], state, now, last_at=now - 86400 * (i % 40) - i,
                     priority=i % 4, term=None)
            db.execute("INSERT INTO event VALUES ('legacy',?,?,NULL,'sample',?,?,NULL)",
                       (f'old-{i:03}', f'old-{i:03}', now - 86400 * 50, now - 86400 * 50))
        db.commit()
    finally:
        db.close()


def dump(path):
    """Every table's rows plus all schema SQL, for before/after comparison."""
    db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True)
    try:
        objects = sorted(db.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema'))
        tables = [r[1] for r in objects if r[0] == 'table' and not r[1].startswith('sqlite_')]
        rows = {t: sorted(map(tuple, db.execute(f'SELECT * FROM "{t}"')), key=repr) for t in tables}
        return objects, rows
    finally:
        db.close()


def file_hash(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class Observer:
    """A separate read-only connection: PRAGMA data_version changes only when another connection commits."""
    def __init__(self, path):
        self.path = path
        self.db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True)
        self.version = self.current()
        self.digest = file_hash(path)

    def current(self):
        return self.db.execute('PRAGMA data_version').fetchone()[0]

    def unchanged(self):
        return self.current() == self.version and file_hash(self.path) == self.digest

    def close(self):
        self.db.close()
