"""Studio, nudge, Office and owner replies select the real target without changing delivery semantics."""

import json
import os
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import ui_synth

from tt import model_config_store
from tt.ui import blocked_asks, office, sense


class UiRelayTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = ui_synth.new_db(self.root)
        self.hub = self.root / "hub.sqlite3"
        self.hub.touch()
        self.route = self.root / "relay.json"
        self.factory_cfg = self.root / "factory.toml"
        self.factory_cfg.write_text('[projects.alpha]\nowner_bot = "bot:AlphaLead"\n', encoding="utf-8")
        env = patch.dict(
            os.environ,
            TT_CONFIG_DIR=str(self.root / "config"),
            TT_FACTORY_CONFIG=str(self.factory_cfg),
            CW_MAIL_BIN="/bin/echo",
        )
        env.start()
        self.addCleanup(env.stop)
        with closing(sqlite3.connect(self.db)) as db:
            for tid, state in [("old", "closed"), ("next", "ready")]:
                ui_synth.add_task(db, tid, "alpha", state, int(time.time()), segment="dev")
                model_config_store.save_task_override(
                    tid,
                    {
                        "mode": "override",
                        "default": {"runner": "worker", "model": "model-" + tid},
                    },
                    request_id="set",
                    expected_revision=0,
                    db_path=self.db,
                )
            db.commit()

    def test_nudge_and_close_to_next(self):
        sent = threading.Event()

        def send(argv, **kwargs):
            self.assertFalse(kwargs["shell"])
            self.assertEqual(argv[argv.index("--task-id") + 1], "next")
            body = argv[argv.index("--body") + 1]
            self.assertIn("TT_MODEL_V1 ", body)
            self.assertIn("model-next", body)
            self.assertNotIn("model-old", body)
            sent.set()
            return subprocess.CompletedProcess(argv, 0, "{}", "")

        with patch.object(sense.subprocess, "run", side_effect=send):
            self.assertEqual(sense.nudge_task(self.db, "next", hub_path=self.hub)[0], 200)
            self.assertTrue(sent.is_set())
            sent.clear()
            relay = sense.trigger_instant_relay(self.db, self.hub, "old")
            self.assertEqual(relay["relay_status"], "dispatched")
            self.assertTrue(sent.wait(2))

    def test_route_model_and_reply_replay(self):
        self.route.write_text(
            json.dumps(
                {
                    "default": {
                        "mode": "api",
                        "model": "route-model",
                        "base_url": "https://example.invalid",
                    }
                }
            )
        )
        with patch.object(office, "_start_relay_thread") as launch:
            result = office._run_agent_relay(
                self.db, "next", "alpha", "dev", "Work", relay_config_path=self.route
            )
            self.assertEqual(result["status"], "queued")
            body = json.loads(launch.call_args.args[-3])
            self.assertEqual(body["model"], "route-model")
            self.assertIn("model-next", body["messages"][-1]["content"])
        self.route.write_text(
            json.dumps({"default": {"mode": "cli", "command": ["fake", "--", "{message}"]}})
        )
        req = {
            "ask_id": "ask",
            "request_id": str(uuid.uuid4()),
            "selected_option": "A",
            "answer_text": "proceed",
        }
        row = {"id": "next", "project": "alpha", "segment": "dev"}
        with (
            patch.object(office, "_start_relay_thread") as launch,
            patch.object(
                blocked_asks,
                "_record_task_answer",
                side_effect=[(row, False), (row, True)],
            ),
        ):
            for replayed in (False, True):
                status, result = blocked_asks._answer_task(self.db, req, self.hub, self.route, None)
                self.assertEqual((status, result["replayed"]), (200, replayed))
            launch.assert_called_once()
            argv, _, env = launch.call_args.args[-3:]
            self.assertEqual(argv, ["fake", "--", "老闆回覆：A — proceed"])
            self.assertIn("model-next", env["TT_MODEL_CONTEXT"])
