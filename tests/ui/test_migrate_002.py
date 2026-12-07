"""§8 M series: 002 migration, single backup, idempotence and rollback."""
import concurrent.futures
from contextlib import closing
import importlib.util
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

ROOT = SRC/'tt'
spec = importlib.util.spec_from_file_location('migrate_002', ROOT / 'migrate.py')
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)


def columns(path):
    with closing(sqlite3.connect(path)) as db:
        return [r[1] for r in db.execute('PRAGMA table_info(task)')]


def tables(path):
    with closing(sqlite3.connect(path)) as db:
        return {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}


class Migration002Tests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / 'tasks.sqlite3'
        self.backups = self.path.parent / 'backup'
        db = sqlite3.connect(self.path)
        db.executescript((ROOT / 'schema.sql').read_text())
        db.commit()
        db.close()

    def with_001(self):
        db = sqlite3.connect(self.path)
        for statement in migration.DDL:
            db.execute(statement)
        db.execute('INSERT INTO schema_migration VALUES (?,1)', (migration.NAME,))
        for key in ('paper', 'clay'):
            db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
                VALUES (?,'paper','紙船','ready','dispatcher','試航','折紙',1,2)""", (key,))
        db.execute("INSERT INTO wake(task_id,reason,condition_key,delivery,retry_at) VALUES ('paper','ready','1','pending',1)")
        db.commit()
        db.close()

    def test_m1_fresh_database(self):
        self.assertEqual(migration.ensure_migrated(self.path), 'applied')
        self.assertEqual(len(list(self.backups.iterdir())), 1)
        with closing(sqlite3.connect(self.path)) as db:
            names = [r[0] for r in db.execute('SELECT name FROM schema_migration ORDER BY name')]
        self.assertEqual(names, ['001_ui_controls', '002_model_routing'])

    def test_m2_after_001_and_repeat(self):
        self.with_001()
        self.assertEqual(migration.ensure_migrated(self.path), 'applied')
        copy, = self.backups.iterdir()
        self.assertTrue(copy.name.startswith('tasks.pre-002-'))
        self.assertNotIn('task_model', tables(copy))
        self.assertIn('task_model', tables(self.path))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM task').fetchone(), (2,))
            self.assertEqual(db.execute('SELECT count(*) FROM wake').fetchone(), (1,))
            dump = list(db.iterdump())
        self.assertEqual(migration.ensure_migrated(self.path), 'already_applied')
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(dump, list(db.iterdump()))
        self.assertEqual(list(self.backups.iterdir()), [copy])

    def test_m3_two_starters(self):
        self.with_001()
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            values = list(pool.map(migration.ensure_migrated, [self.path] * 2))
        self.assertCountEqual(values, ['applied', 'already_applied'])
        self.assertEqual(len(list(self.backups.iterdir())), 1)

    def test_m4_failure_and_retry(self):
        self.with_001()
        with patch.object(migration, 'DDL_002', migration.DDL_002 + ['CREATE INDEX bad ON absent(col)']), \
                self.assertRaises(sqlite3.OperationalError):
            migration.ensure_migrated(self.path)
        self.assertNotIn('task_model', tables(self.path))
        self.assertNotIn('segment', columns(self.path))
        self.assertEqual(migration.ensure_migrated(self.path), 'applied')

    def test_m5_incompatible_column(self):
        self.with_001()
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('ALTER TABLE task ADD COLUMN segment INTEGER')
        with self.assertRaisesRegex(ValueError, 'segment'):
            migration.ensure_migrated(self.path)
        self.assertFalse(self.backups.exists())

    def test_m6_readonly(self):
        self.with_001()
        with self.assertRaisesRegex(ValueError, '請先執行 track migrate'):
            migration.ensure_migrated(self.path, readonly=True)


if __name__ == '__main__':
    unittest.main()
