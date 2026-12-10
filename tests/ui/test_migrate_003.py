"""Migration 003 (task-parallel side tables): explicit install, single backup, idempotence, bare migrate unchanged."""
import importlib
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

import ui_synth
from ttenv import BIN, load

migrate = load('migrate')
events = importlib.import_module('tt.ui.events')
NOW = 1_800_000_000
TABLES = ['parallel_judgment', 'parallel_request', 'spec_delivery', 'spec_receipt', 'task_work_scope']
INDEXES = ['parallel_judgment_request', 'parallel_judgment_task', 'parallel_request_status',
           'spec_delivery_status', 'spec_receipt_retry', 'spec_receipt_task']
CORE = ['001_ui_controls', '002_model_routing']


def backups(path):
    folder = Path(path).parent / 'backup'
    return sorted(p.name for p in folder.iterdir()) if folder.exists() else []


def track(path, *args):
    out = subprocess.run([str(BIN / 'track'), '--db', str(path), 'migrate', *args], capture_output=True)
    if out.returncode:
        raise AssertionError(out.stderr.decode())
    return json.loads(out.stdout)


class Migration003Tests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name

    def check_installed(self, path, before):
        objects, rows = ui_synth.dump(path)
        added = {(t, n) for t, n, _, _ in objects} - {(t, n) for t, n, _, _ in before[0]}
        self.assertEqual(sorted(n for t, n in added if t == 'table'), TABLES)
        self.assertEqual(sorted(n for t, n in added if t == 'index' and not n.startswith('sqlite_')), INDEXES)
        self.assertEqual({o for o in before[0]} - set(objects), set())
        for table, old in before[1].items():
            if table != 'schema_migration':
                self.assertEqual(rows[table], old, table)
        for table in TABLES:
            self.assertEqual(rows[table], [], table)
        self.assertIn('003_task_parallel', [r[0] for r in rows['schema_migration']])
        db = sqlite3.connect(path)
        try:
            self.assertTrue(migrate['task_parallel_supported'](db))
            self.assertTrue(events.gates_supported(db))
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
        finally:
            db.close()

    def test_m01_install_on_migrated_database_and_rerun(self):
        path = ui_synth.new_db(self.dir)
        db = sqlite3.connect(path)
        ui_synth.add_task(db, 'old-1', 'alpha', 'ready', NOW)
        db.commit()
        self.assertFalse(migrate['task_parallel_supported'](db))
        db.close()
        before = ui_synth.dump(path)
        prior = backups(path)
        self.assertEqual(migrate['ensure_task_parallel'](path), 'applied')
        self.check_installed(path, before)
        new = [b for b in backups(path) if b not in prior]
        self.assertEqual(len(new), 1)
        self.assertTrue(new[0].startswith('tasks.pre-003-'))
        # Old task has no scope row: all three fields unknown.
        db = sqlite3.connect(path)
        self.assertEqual(db.execute("SELECT count(*) FROM task_work_scope WHERE task_id='old-1'").fetchone(), (0,))
        db.close()
        # M02 re-run: no change, no second backup.
        after = ui_synth.dump(path)
        self.assertEqual(migrate['ensure_task_parallel'](path), 'already_applied')
        self.assertEqual(ui_synth.dump(path), after)
        self.assertEqual(len(backups(path)), len(prior) + 1)

    def test_m01_install_on_blank_phase_one_database(self):
        path = ui_synth.new_db(self.dir, migrated=False)
        # Reference shape: the same database with only 001/002 installed.
        before = ui_synth.dump(ui_synth.new_db(tempfile.mkdtemp(dir=self.dir)))
        self.assertEqual(migrate['ensure_task_parallel'](path), 'applied')
        self.assertEqual(len(backups(path)), 1)
        self.assertTrue(backups(path)[0].startswith('tasks.pre-001-'))
        self.check_installed(path, before)
        db = sqlite3.connect(path)
        names = [r[0] for r in db.execute('SELECT name FROM schema_migration ORDER BY name')]
        db.close()
        self.assertEqual(names, CORE + ['003_task_parallel'])

    def test_c01_bare_migrate_unchanged(self):
        path = ui_synth.new_db(self.dir)
        bare = {'name': '002_model_routing', 'status': 'already_applied', 'applied': CORE}
        self.assertEqual(track(path), bare)
        self.assertEqual(track(path, '--task-parallel'),
                         {'name': '003_task_parallel', 'status': 'applied', 'applied': CORE + ['003_task_parallel']})
        self.assertEqual(track(path), bare)
        self.assertEqual(track(path, '--task-parallel')['status'], 'already_applied')


if __name__ == '__main__':
    unittest.main()
