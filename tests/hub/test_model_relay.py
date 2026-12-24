"""Model selection must follow the actual routed task, independently of mail ownership."""

import importlib
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

config = importlib.import_module("tt.config")
model_config_store = importlib.import_module("tt.model_config_store")
store = importlib.import_module("tt.hub.store")
ensure_tasks_db = importlib.import_module("tt.ops.sync_cli").ensure_tasks_db


class RelayTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.db = root / "tasks.sqlite3"
        self.hub = root / "hub.sqlite3"
        env = patch.dict(os.environ, TT_CONFIG_DIR=str(root / "models"), TT_MAIL_SKIP_WAKE="")
        env.start()
        self.addCleanup(env.stop)
        path = root / "factory.toml"
        path.write_text(
            '[projects.alpha]\nowner_bot="bot:Owner"\nconfidential=true\nredline_note="Keep local"\n'
        )
        self.cfg = config.load_config(path)
        ensure_tasks_db(self.db)
        wake = patch.object(store, "deliver_runner_handoff", return_value=("delivered", None, True))
        self.wake = wake.start()
        self.addCleanup(wake.stop)

    def add(self, tid, state, meta):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute(
                """INSERT INTO task(id, project, state, title, driver, next_action, last_action, last_at,
                          check_at, handoff_ref) VALUES(?, 'alpha', ?, 'Work', 'lead', ?, 'new', 1, 2, ?)""",
                (tid, state, "work" * 1200, meta),
            )
            db.commit()
        model_config_store.save_task_override(
            tid,
            {
                "mode": "override",
                "default": {"model": "model-" + tid, "runner": "worker"},
            },
            request_id="set",
            expected_revision=0,
            db_path=self.db,
        )

    def test_normal_and_c3_keep_envelope_and_dedupe(self):
        self.add("ready", "ready", "stage=dev|contract=work.md")
        self.add("gate", "waiting", "complexity=C3|stage=review|pr=2|contract=work.md")
        for tid, reason, recipient in [
            ("ready", "new_ready", "bot:Owner"),
            ("gate", "c3_review_ready", self.cfg.architect_bot),
        ]:
            if tid == "gate":
                with closing(sqlite3.connect(self.db)) as db:
                    db.execute("UPDATE task SET state='review' WHERE id='gate'")
                    db.commit()
            args = {
                "task_id": tid,
                "reason": reason,
                "config": self.cfg,
                "live_worker_projects": set(),
            }
            preview = store.relay_auto_dispatch(self.db, self.hub, dry_run=True, **args)
            self.assertTrue(preview["would_dispatch"])
            sent = store.relay_auto_dispatch(self.db, self.hub, **args)
            self.assertTrue(sent["dispatched"])
            self.assertEqual(sent["recipient"], recipient)
            self.assertEqual(preview["model_block"], sent["model_block"])
            body = self.wake.call_args.kwargs["body"]
            self.assertLessEqual(len(body), 3500)
            for required in (
                "Task ID: " + tid,
                "Contract: work.md",
                "Keep local",
                "Priority: high",
                "Receipt:",
                sent["mail_id"],
                "tt sync models resolve " + tid,
                sent["model_block"],
            ):
                self.assertIn(required, body)
            payload = json.loads(sent["model_block"].split(" ", 1)[1])
            self.assertEqual(payload["primary"]["model"], "model-" + tid)
            self.assertEqual(payload["rev"], sent["effective_model_config"]["config_revision"])
            again = store.relay_auto_dispatch(self.db, self.hub, **args)
            self.assertFalse(again["dispatched"])
        self.assertEqual(self.wake.call_count, 2)

    def test_unlock_recomputes_child_in_dry_run_and_real_mail(self):
        self.add("parent", "closed", "stage=done")
        self.add("child", "waiting", "after=parent|stage=test")
        for dry in (True, False):
            result = store.unlock_and_relay_dependents(
                self.db,
                self.hub,
                completed_task_id="parent",
                dry_run=dry,
                config=self.cfg,
                live_worker_projects=set(),
            )[0]["relay"]
            self.assertIn("model-child", result["model_block"])
            self.assertEqual(result["effective_model_config"]["stage_key"], "test")
            self.assertEqual(result["recipient"], "bot:Owner")
        self.assertEqual(self.wake.call_count, 1)
        self.assertIn("model-child", self.wake.call_args.kwargs["body"])
