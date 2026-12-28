"""Durable event order on a core ledger with positional, eight-column writers."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from ttenv import SRC, load

migrate = load("migrate")
SCHEMA = (SRC / "tt" / "schema.sql").read_text()


class TaskEventCursorTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "tasks.sqlite3"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        migrate["ensure_migrated"](self.path)
        with self.db:
            self.db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at)
                               VALUES ('T1','demo','Example','closed','agent','run1','done','done',2,2)""")
            self.db.executemany("INSERT INTO event VALUES (?,?,?,'run1',?,?,2,NULL)", [
                ("merge", "abcdef1", "T1", "merged", 2),
                ("system", "external", None, "tick", 1),
                ("ui", "abcdef1", "T1", "pause", 1),
            ])

    def test_upgrade_backup_and_legacy_writers(self):
        old = self.db.execute("SELECT * FROM event ORDER BY rowid").fetchall()
        self.assertEqual(migrate["ensure_task_sync"](self.path), "applied")
        self.assertEqual(self.db.execute("SELECT * FROM event ORDER BY rowid").fetchall(), old)
        # A reserved writer lock still allows the entire already-applied path.
        self.db.execute("BEGIN IMMEDIATE")
        self.assertEqual(migrate["ensure_task_sync"](self.path), "already_applied")
        self.db.rollback()
        backup, = (self.path.parent / "backup").glob("tasks.pre-007-*.sqlite3")
        with closing(sqlite3.connect(backup.as_uri() + "?mode=ro", uri=True)) as copy:
            self.assertFalse(migrate["task_sync_supported"](copy))
            self.assertEqual(copy.execute("SELECT * FROM event ORDER BY rowid").fetchall(), old)
        self.assertEqual(migrate["core_names"](self.db), ["001_ui_controls", "002_model_routing"])

        core = load("track")
        with closing(core["connect"](self.path)) as db, core["transaction"](db):
            db.execute("INSERT INTO milestone VALUES ('T1','MERGED','run1','abcdef1',2)")
            args = SimpleNamespace(command="fix-receipt", task="T1", expect_rev=1, evidence="abcdef2", reason="correction")
            with mock.patch.dict(core, verify_merge=mock.Mock()):
                core["handle_command"](db, args, 3)
            db.execute("INSERT INTO event VALUES ('merge','abcdef1','T1',NULL,'merged',4,4,NULL)")
            db.execute("INSERT OR IGNORE INTO event VALUES ('merge','abcdef1','T1',NULL,'merged',4,4,NULL)")
            db.execute("INSERT INTO event VALUES ('system','tick',NULL,NULL,'tick',4,4,NULL)")
        self.db.execute("VACUUM")
        rows = self.db.execute("SELECT cursor,source,kind,rev FROM task_event_cursor ORDER BY cursor").fetchall()
        self.assertEqual(rows, [(1, "merge", "merged", None), (2, "ui", "pause", None),
                                (3, "merge", "merged", None), (4, "action", "fix-receipt", None),
                                (5, "merge", "merged", None)])

    def test_orphan_rolls_back_all_ddl(self):
        with self.db:
            self.db.execute("INSERT INTO event VALUES ('ui','bad','missing',NULL,'pause',3,3,NULL)")
        with self.assertRaisesRegex(ValueError, "backfill"):
            migrate["ensure_task_sync"](self.path)
        self.assertFalse(migrate["task_sync_supported"](self.db))
        self.assertNotIn(migrate["NAME_007"], migrate["names"](self.db))

    def test_partial_install_or_trigger_drift_is_never_repaired_silently(self):
        with self.db:
            self.db.execute(migrate["DDL_007"][0])
        with self.assertRaises(ValueError):
            migrate["ensure_task_sync"](self.path)
        self.db.execute("DROP TABLE task_event_cursor")
        migrate["ensure_task_sync"](self.path)
        self.db.execute("DROP TRIGGER task_event_cursor_after_insert")
        self.db.execute("CREATE TRIGGER task_event_cursor_after_insert AFTER INSERT ON event BEGIN SELECT 1; END")
        with self.assertRaises(ValueError):
            migrate["ensure_task_sync"](self.path)
