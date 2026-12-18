"""Migration 006_req_groups: strictly additive, 934 legacy rows byte-identical, 0600 backup, rollback."""
import importlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import tempfile
import unittest

from ttenv import BIN, SRC, load  # noqa: E402

migrate = load('migrate')
groups = importlib.import_module('tt.groups')
SCHEMA = (SRC / 'tt' / 'schema.sql').read_text()
NOW = 1_800_000_000
PROJECTS = tuple(f'proj-{i}' for i in range(10))
NEW_TABLES = ['req_group', 'req_group_task', 'task_metrics']
NEW_INDEXES = ['req_group_order', 'req_group_project', 'req_group_task_group',
               'task_metrics_closed', 'task_metrics_started']
CORE = ['001_ui_controls', '002_model_routing']


def new_db(directory, name='tasks.sqlite3', migrated=True):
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


def dump(path):
    db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True)
    try:
        objects = sorted(db.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema'))
        tables = [r[1] for r in objects if r[0] == 'table' and not r[1].startswith('sqlite_')]
        rows = {t: sorted(map(tuple, db.execute(f'SELECT * FROM "{t}"')), key=repr) for t in tables}
        return objects, rows
    finally:
        db.close()


def seed_934(path):
    """Seed 934 synthetic legacy tasks across 10 projects (657 closed, 277 open) plus deps, milestones, events."""
    db = sqlite3.connect(path)
    try:
        for i in range(934):
            tid = f'legacy-{i:04d}'
            proj = PROJECTS[i % 10]
            state = 'closed' if i < 657 else ('ready', 'running', 'waiting', 'blocked', 'review')[i % 5]
            db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,next_action,last_action,
                last_at,check_at,baseline,priority) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (tid, proj, f'合成舊任務 {i}', state, 'dispatcher', None, f'{tid}-r1',
                 '已結案' if state == 'closed' else '繼續處理', 'seed', NOW - i * 60, NOW + 3600, NOW - i * 60, i % 4))
            db.execute("INSERT INTO event VALUES ('seed',?,?,?,'add',?,?,NULL)",
                       (f'ev-{i:04d}', tid, f'{tid}-r1', NOW - 86400 - i, NOW - 86400 - i))
            if i < 331:
                db.execute("INSERT INTO milestone VALUES (?,'MERGED',?,?,?)",
                           (tid, f'{tid}-r1', f'{i + 1:07x}', NOW - i * 30))
        for j in range(657, 700):
            db.execute("INSERT INTO dep VALUES (?,?,'MERGED',?)",
                       (f'legacy-{j:04d}', f'legacy-{j - 100:04d}', f'legacy-{j - 100:04d}-r1'))
        db.commit()
    finally:
        db.close()


def backups_006(path):
    folder = Path(path).parent / 'backup'
    return sorted(folder.glob('tasks.pre-006-*')) if folder.exists() else []


def run_migrate(path, *args):
    return subprocess.run([str(BIN / 'track'), '--db', str(path), 'migrate', *args], capture_output=True, text=True)


class Migration006Tests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def test_sql_has_zero_alter_table_task(self):
        sql = groups.SOURCE.read_text()
        self.assertNotIn('ALTER TABLE', sql.upper())
        self.assertNotIn('TRIGGER', sql.upper())
        self.assertEqual(len(groups.DDL), 8)  # 3 tables + 5 indexes

    def test_934_legacy_tasks_byte_identical_backup_and_idempotent(self):
        path = new_db(self.dir)
        seed_934(path)
        db = sqlite3.connect(path)
        self.assertFalse(groups.supported(db))
        db.close()

        before_objects, before_rows = dump(path)
        task_ddl_before = [o for o in before_objects if o[0] == 'table' and o[1] == 'task']
        self.assertEqual(len(before_rows['task']), 934)

        r = run_migrate(path, '--req-groups')
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out, dict(name='006_req_groups', status='applied', applied=CORE + ['006_req_groups']))

        after_objects, after_rows = dump(path)
        added = {(t, n) for t, n, _, _ in after_objects} - {(t, n) for t, n, _, _ in before_objects}
        self.assertEqual(sorted(n for t, n in added if t == 'table'), NEW_TABLES)
        self.assertEqual(sorted(n for t, n in added if t == 'index' and not n.startswith('sqlite_')), NEW_INDEXES)
        self.assertEqual(set(before_objects) - set(after_objects), set())
        self.assertEqual([o for o in after_objects if o[0] == 'table' and o[1] == 'task'], task_ddl_before)

        # Every existing table except schema_migration is byte-for-byte identical.
        for table, old in before_rows.items():
            if table != 'schema_migration':
                self.assertEqual(after_rows[table], old, table)
        for table in NEW_TABLES:
            self.assertEqual(after_rows[table], [], table)
        self.assertIn('006_req_groups', [row[0] for row in after_rows['schema_migration']])

        # Single 0600 backup in 0700 dir with PRAGMA quick_check == ok.
        copies = backups_006(path)
        self.assertEqual(len(copies), 1)
        copy = copies[0]
        self.assertEqual(stat.S_IMODE(copy.parent.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(copy.stat().st_mode), 0o600)
        bdb = sqlite3.connect(copy)
        try:
            self.assertEqual(bdb.execute('PRAGMA quick_check').fetchall(), [('ok',)])
            self.assertEqual(bdb.execute('SELECT count(*) FROM task').fetchone()[0], 934)
            self.assertIsNone(bdb.execute("SELECT 1 FROM sqlite_schema WHERE name='req_group'").fetchone())
        finally:
            bdb.close()

        # Re-run: already_applied, zero DB change, no second backup.
        db = sqlite3.connect(path)
        try:
            self.assertTrue(groups.supported(db))
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
            ver_before = db.execute('PRAGMA schema_version').fetchone()
        finally:
            db.close()

        r2 = run_migrate(path, '--req-groups')
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertEqual(json.loads(r2.stdout)['status'], 'already_applied')
        self.assertEqual(dump(path), (after_objects, after_rows))
        self.assertEqual(len(backups_006(path)), 1)
        db = sqlite3.connect(path)
        try:
            self.assertEqual(db.execute('PRAGMA schema_version').fetchone(), ver_before)
        finally:
            db.close()

        # Bare `track migrate` stays unchanged (core 001/002 only).
        bare = run_migrate(path)
        self.assertEqual(bare.returncode, 0, bare.stderr)
        self.assertEqual(json.loads(bare.stdout), dict(name='002_model_routing', status='already_applied', applied=CORE))

    def test_bad_ddl_rolls_back_whole_transaction(self):
        path = new_db(self.dir)
        seed_934(path)
        before = dump(path)
        broken = [groups.DDL[0], 'CREATE INDEX bad_idx ON req_group(no_such_col)']
        with self.assertRaises(sqlite3.OperationalError):
            groups.apply_006(path, ddl=broken)
        self.assertEqual(dump(path), before)
        # Valid apply succeeds afterwards.
        self.assertEqual(groups.apply_006(path), 'applied')
        db = sqlite3.connect(path)
        self.assertTrue(groups.supported(db))
        db.close()

    def test_incompatible_or_unprepared_db_refused_without_backup(self):
        path = new_db(self.dir)
        db = sqlite3.connect(path)
        db.execute('CREATE TABLE req_group (id TEXT PRIMARY KEY, wrong_col TEXT)')
        db.commit()
        db.close()
        before = dump(path)
        with self.assertRaises(ValueError):
            groups.apply_006(path)
        self.assertEqual(dump(path), before)
        self.assertEqual(backups_006(path), [])

        # Recorded in schema_migration but missing tables -> refused without backup.
        path2 = new_db(self.dir, 'incomplete.sqlite3')
        db = sqlite3.connect(path2)
        db.execute("INSERT INTO schema_migration VALUES ('006_req_groups', ?)", (NOW,))
        db.commit()
        db.close()
        with self.assertRaises(ValueError):
            groups.apply_006(path2)
        self.assertEqual(backups_006(path2), [])

        # Bare phase-1 DB without 001/002: direct apply_006 refuses, CLI `--req-groups` installs 001/002 then 006.
        bare = new_db(self.dir, 'bare.sqlite3', migrated=False)
        with self.assertRaises(ValueError):
            groups.apply_006(bare)
        r = run_migrate(bare, '--req-groups')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout), dict(name='006_req_groups', status='applied', applied=CORE + ['006_req_groups']))

    def test_schema_check_and_fk_constraints(self):
        path = new_db(self.dir)
        groups.apply_006(path)
        db = sqlite3.connect(path)
        db.execute('PRAGMA foreign_keys=ON')
        try:
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO req_group(id,project,title,status,created_at,updated_at) VALUES ('g','p','t','bad',1,1)")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO req_group(id,project,title,priority,created_at,updated_at) VALUES ('g','p','t',9,1,1)")
            db.execute("INSERT INTO req_group(id,project,title,created_at,updated_at) VALUES ('g','p','t',1,1)")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO req_group_task(task_id,group_id,attached_at,updated_at) VALUES ('missing','g',1,1)")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO task_metrics(task_id,updated_at) VALUES ('missing',1)")
        finally:
            db.close()


if __name__ == '__main__':
    unittest.main()
