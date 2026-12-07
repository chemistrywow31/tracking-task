import concurrent.futures
import importlib.util
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

ROOT = SRC/'tt'
spec = importlib.util.spec_from_file_location('migrate', ROOT / 'migrate.py')
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)


class MigrationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / 'fixture.sqlite3'
        with sqlite3.connect(self.path) as db:
            db.executescript((ROOT / 'schema.sql').read_text())
            for key in ('paper', 'clay'):
                db.execute("""INSERT INTO task(id, project,title,state,driver,next_action,
                    last_action,last_at,check_at) VALUES (?, 'paper','紙船','ready','dispatcher','試航','折紙',1,2)""", (key,))
            db.execute("INSERT INTO dep VALUES ('clay','paper','fold','boat')")
            db.execute("INSERT INTO event VALUES ('fixture','fold','paper',NULL,'fold',1,1,NULL)")
            db.execute("INSERT INTO wake(task_id,reason,condition_key,delivery,retry_at) VALUES ('paper','fold','v1','pending',1)")
        db.close()

    def test_backup_and_repeat(self):
        with self.assertRaisesRegex(ValueError, 'track migrate'):
            migration.ensure_migrated(self.path, readonly=True)
        self.assertEqual(migration.ensure_migrated(self.path), 'applied')
        directory = self.path.parent / 'backup'
        copy, = directory.iterdir()
        self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        with sqlite3.connect(copy) as db:
            self.assertEqual(db.execute('pragma quick_check').fetchone(), ('ok',))
            self.assertNotIn('paused', [r[1] for r in db.execute('pragma table_info(task)')])
            for table, count in [('task', 2), ('dep', 1), ('event', 1), ('wake', 1)]:
                self.assertEqual(db.execute(f'SELECT count(*) FROM {table}').fetchone(), (count,))
        db.close()
        with sqlite3.connect(self.path) as db:
            original = list(db.iterdump())
            version = db.execute('PRAGMA schema_version').fetchone()
            self.assertEqual(db.execute('SELECT DISTINCT priority,paused,ui_rev FROM task').fetchall(), [(2,0,0)])
            for ro in (True, False):
                self.assertEqual(migration.ensure_migrated(self.path, ro), 'already_applied')
            self.assertEqual(original, list(db.iterdump()))
            self.assertEqual(version, db.execute('PRAGMA schema_version').fetchone())
        db.close()
        self.assertEqual(list(directory.iterdir()), [copy])

    def test_two_starters(self):
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            values = list(pool.map(migration.ensure_migrated, [self.path]*2))
        self.assertCountEqual(values, ['applied','already_applied'])
        self.assertEqual(len(list((self.path.parent / 'backup').iterdir())), 1)

    def test_failure_and_retry(self):
        with patch.object(migration, 'backup', side_effect=OSError), self.assertRaises(OSError):
            migration.ensure_migrated(self.path)
        with patch.object(migration, 'DDL', migration.DDL + ['CREATE INDEX bad ON absent(col)']), self.assertRaises(sqlite3.OperationalError):
            migration.ensure_migrated(self.path)
        with sqlite3.connect(self.path) as db:
            self.assertNotIn('paused', [r[1] for r in db.execute('pragma table_info(task)')])
        db.close()
        self.assertEqual(migration.ensure_migrated(self.path), 'applied')

    def test_incompatible_partial(self):
        with sqlite3.connect(self.path) as db:
            db.execute('ALTER TABLE task ADD COLUMN priority TEXT')
        db.close()
        with self.assertRaisesRegex(ValueError, 'priority'):
            migration.ensure_migrated(self.path)
        self.assertFalse((self.path.parent / 'backup').exists())
