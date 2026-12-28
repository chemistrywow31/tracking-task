"""`tt sense` stops re-nudging a stalled task once its episode is capped, and starts over after recovery."""

from __future__ import annotations

import dataclasses
import importlib
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hub_store = importlib.import_module("tt.hub.store")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")

T0 = 1_800_000_000
COOLDOWN = 31 * 60


class SenseNudgeCapTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-cap-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.alerts_dir = self.tmp_path / "alerts"
        self.ps_file = self.tmp_path / "runner_ps.txt"
        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        # No runner CLI and no wake-up delivery: these tests only watch the ledger and the mailbox
        patcher = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("TT_RUNNER_CLI", None)

        sync_cli.ensure_tasks_db(self.tasks_db)
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('api-stalled', 'my-api', 'Paginate list endpoint', 'running', 'harness', 1, 'finish', 'add',
                          ?, ?, 'complexity=C1', 0, 'active', 1, 1.0, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()

    def sense(self, now: int, cfg=None) -> dict:
        args = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
                "--ps-file", str(self.ps_file), "--alerts-dir", str(self.alerts_dir),
                "--lock-file", "none", "--no-sync", "--no-gh", "--now", str(now),
            ]
        )
        return sense_cli.run_sense(args, config=cfg or self.cfg)

    def inbox(self, bot: str) -> list[dict]:
        return hub_store.mail_inbox(self.hub_db, to_agent=bot, status="all", limit=100, config=self.cfg)

    def set_state(self, state: str, last_at: int) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET state = ?, last_at = ? WHERE id = 'api-stalled'", (state, last_at))
            conn.commit()

    def test_default_cap_two_nudges_one_escalation_then_silence_until_recovery(self) -> None:
        r1 = self.sense(T0)
        self.assertEqual([(n["action"], n["nudge_count"], n["escalated"]) for n in r1["nudges"]], [("nudged", 1, False)])
        r2 = self.sense(T0 + COOLDOWN)
        self.assertEqual([(n["action"], n["nudge_count"], n["escalated"]) for n in r2["nudges"]], [("nudged", 2, True)])
        self.assertEqual((len(self.inbox("bot:ApiLead")), len(self.inbox("bot:Coordinator"))), (2, 1))

        # A whole day of cooldown windows: reported as capped every time, nobody is mailed again
        for i in range(2, 48):
            res = self.sense(T0 + i * COOLDOWN)
            self.assertEqual(
                [(n["task_id"], n["action"], n["nudge_count"], n["escalated"]) for n in res["nudges"]],
                [("api-stalled", "escalated_capped", 2, True)],
                i,
            )
        self.assertEqual((len(self.inbox("bot:ApiLead")), len(self.inbox("bot:Coordinator"))), (2, 1))

        # The task moves on (waiting for a person), then stalls again later: that is a new episode
        later = T0 + 50 * COOLDOWN
        self.set_state("waiting", later)
        self.assertEqual(self.sense(later)["nudges"], [])
        self.set_state("running", later)
        r_new = self.sense(later + 3600)
        self.assertEqual([(n["action"], n["nudge_count"], n["escalated"]) for n in r_new["nudges"]], [("nudged", 1, False)])
        self.assertEqual(len(self.inbox("bot:ApiLead")), 3)

    def test_cap_of_one_escalates_on_the_only_nudge(self) -> None:
        cfg = dataclasses.replace(self.cfg, sense=dataclasses.replace(self.cfg.sense, max_nudges=1))
        r1 = self.sense(T0, cfg)
        self.assertEqual([(n["action"], n["nudge_count"], n["escalated"]) for n in r1["nudges"]], [("nudged", 1, True)])
        r2 = self.sense(T0 + COOLDOWN, cfg)
        self.assertEqual([n["action"] for n in r2["nudges"]], ["escalated_capped"])
        self.assertEqual((len(self.inbox("bot:ApiLead")), len(self.inbox("bot:Coordinator"))), (1, 1))

    def test_cap_switched_off_keeps_nudging_every_cooldown(self) -> None:
        cfg = dataclasses.replace(
            self.cfg,
            sense=dataclasses.replace(
                self.cfg.sense, max_nudges=0, stop_after_escalation=False, nudge_backoff_multiplier=1.0
            ),
        )
        counts = [self.sense(T0 + i * COOLDOWN, cfg)["nudges"][0]["nudge_count"] for i in range(5)]
        self.assertEqual(counts, [1, 2, 3, 4, 5])
        # Still exactly one escalation: the second nudge
        self.assertEqual((len(self.inbox("bot:ApiLead")), len(self.inbox("bot:Coordinator"))), (5, 1))


if __name__ == "__main__":
    unittest.main()
