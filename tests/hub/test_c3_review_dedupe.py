"""Unit tests for atomic stable `auto-relay:c3_review_ready` deduplication in `tt.hub.store`."""

from __future__ import annotations

import importlib
import os
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
store = importlib.import_module("tt.hub.store")
sync_cli = importlib.import_module("tt.ops.sync_cli")

NOW = 1_800_000_000


class C3ReviewRelayDedupeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-c3-dedupe-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        sync_cli.ensure_tasks_db(self.tasks_db)
        # Initialize hub DB schema up front
        with store.connect_hub(self.hub_db, config=self.cfg):
            pass

    def _upsert_task(
        self,
        task_id: str,
        *,
        project: str = "my-api",
        state: str = "review",
        handoff_ref: str = "complexity=C3|pr=42|sha=aaa1111",
        last_at: int = NOW - 60,
    ) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'C3 review', 'review', ?, ?, ?, 0, 'idle', 2, 1.0, 0, 0)
                ON CONFLICT(id) DO UPDATE SET
                  state = excluded.state,
                  handoff_ref = excluded.handoff_ref,
                  last_at = excluded.last_at
                """,
                (task_id, project, f"C3 task {task_id}", state, last_at, last_at + 86400, handoff_ref),
            )
            conn.commit()

    def _mailbox_rows(self, task_id: str | None = None) -> list[dict]:
        with sqlite3.connect(str(self.hub_db)) as conn:
            conn.row_factory = sqlite3.Row
            if task_id:
                rows = conn.execute("SELECT * FROM mailbox WHERE task_id = ? ORDER BY created_at ASC, rowid ASC", (task_id,)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM mailbox ORDER BY created_at ASC, rowid ASC").fetchall()
            return [dict(r) for r in rows]

    def test_repeated_c3_review_ready_after_ack_and_zero_cooldown_sends_once(self) -> None:
        self._upsert_task("api-c3-1", handoff_ref="complexity=C3|pr=42|sha=aaa1111")
        wake_calls: list[dict] = []

        def fake_deliver(**kwargs):
            wake_calls.append(kwargs)
            return "delivered", None, True

        with mock.patch.object(store, "deliver_runner_handoff", side_effect=fake_deliver):
            r1 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-1",
                reason="c3_review_ready",
                now=NOW,
                cooldown_sec=0,
                burst_limit=10,
                config=self.cfg,
            )
            self.assertTrue(r1["dispatched"])
            self.assertFalse(r1["deduped"])
            self.assertEqual(len(wake_calls), 1)

            rows = self._mailbox_rows("api-c3-1")
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["dedupe_key"], "auto-relay:api-c3-1:c3_review_ready:pr:42:sha:aaa1111")

            # Ack the first mail completely, then re-invoke with cooldown_sec=0 -> MUST still dedupe!
            store.mail_ack(self.hub_db, mail_id=rows[0]["id"], by="bot:Architect", note="reviewed", now=NOW + 10, config=self.cfg)

            r2 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-1",
                reason="c3_review_ready",
                now=NOW + 20,
                cooldown_sec=0,
                burst_limit=10,
                config=self.cfg,
            )
            self.assertFalse(r2["dispatched"])
            self.assertTrue(r2["deduped"])
            self.assertEqual(r2["skip_reason"], "deduped")
            self.assertEqual(r2["mail_id"], rows[0]["id"])
            self.assertEqual(len(self._mailbox_rows("api-c3-1")), 1)
            self.assertEqual(len(wake_calls), 1)

    def test_new_pr_sha_review_round_or_force_triggers_new_review_mail(self) -> None:
        self._upsert_task("api-c3-2", handoff_ref="complexity=C3|pr=10|sha=111aaaa")
        wake_calls: list[dict] = []

        def fake_deliver(**kwargs):
            wake_calls.append(kwargs)
            return "delivered", None, True

        with mock.patch.object(store, "deliver_runner_handoff", side_effect=fake_deliver):
            # 1. Initial review mail (pr=10, sha=111aaaa)
            r1 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-2",
                reason="c3_review_ready",
                now=NOW,
                cooldown_sec=1800,
                burst_limit=10,
                config=self.cfg,
            )
            self.assertTrue(r1["dispatched"])

            # 2. Push new commit SHA on same PR -> MUST trigger new review mail even within cooldown
            self._upsert_task("api-c3-2", handoff_ref="complexity=C3|pr=10|sha=222bbbb")
            r2 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-2",
                reason="c3_review_ready",
                now=NOW + 5,
                cooldown_sec=1800,
                burst_limit=10,
                config=self.cfg,
            )
            self.assertTrue(r2["dispatched"])
            self.assertFalse(r2["deduped"])
            self.assertNotEqual(r2["mail_id"], r1["mail_id"])

            # 3. Change PR number -> MUST trigger new review mail
            self._upsert_task("api-c3-2", handoff_ref="complexity=C3|pr=11|sha=222bbbb")
            r3 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-2",
                reason="c3_review_ready",
                now=NOW + 10,
                cooldown_sec=1800,
                burst_limit=10,
                config=self.cfg,
            )
            self.assertTrue(r3["dispatched"])

            # 4. Change review_round -> MUST trigger new review mail
            self._upsert_task("api-c3-2", handoff_ref="complexity=C3|pr=11|sha=222bbbb|review_round=2")
            r4 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-2",
                reason="c3_review_ready",
                now=NOW + 15,
                cooldown_sec=1800,
                burst_limit=10,
                config=self.cfg,
            )
            self.assertTrue(r4["dispatched"])

            # 5. Same metadata with force=True -> MUST trigger new review mail
            r5 = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-2",
                reason="c3_review_ready",
                now=NOW + 20,
                cooldown_sec=1800,
                burst_limit=10,
                force=True,
                config=self.cfg,
            )
            self.assertTrue(r5["dispatched"])
            self.assertFalse(r5["deduped"])

        self.assertEqual(len(wake_calls), 5)
        rows = self._mailbox_rows("api-c3-2")
        self.assertEqual(len(rows), 5)
        self.assertEqual(rows[0]["dedupe_key"], "auto-relay:api-c3-2:c3_review_ready:pr:10:sha:111aaaa")
        self.assertEqual(rows[1]["dedupe_key"], "auto-relay:api-c3-2:c3_review_ready:pr:10:sha:222bbbb")
        self.assertEqual(rows[2]["dedupe_key"], "auto-relay:api-c3-2:c3_review_ready:pr:11:sha:222bbbb")
        self.assertEqual(rows[3]["dedupe_key"], "auto-relay:api-c3-2:c3_review_ready:pr:11:sha:222bbbb:round:2")
        self.assertTrue(rows[4]["dedupe_key"].startswith("auto-relay:api-c3-2:c3_review_ready:pr:11:sha:222bbbb:round:2:force:"))

    def test_concurrent_multithreaded_c3_review_calls_produce_one_mail_and_one_wake(self) -> None:
        self._upsert_task("api-c3-race", handoff_ref="complexity=C3|pr=77|head_sha=deadbeef01")
        n_threads = 8
        barrier = threading.Barrier(n_threads)
        wake_lock = threading.Lock()
        wake_count = 0
        results: list[dict] = []
        errors: list[BaseException] = []

        def slow_deliver(**_kwargs):
            nonlocal wake_count
            # Hold outside the DB transaction to prove reservation already excluded other callers
            time.sleep(0.05)
            with wake_lock:
                wake_count += 1
            return "delivered", None, True

        def worker() -> None:
            try:
                barrier.wait(timeout=5)
                res = store.relay_auto_dispatch(
                    self.tasks_db,
                    self.hub_db,
                    task_id="api-c3-race",
                    reason="c3_review_ready",
                    now=NOW,
                    cooldown_sec=0,
                    burst_limit=50,
                    config=self.cfg,
                )
                with wake_lock:
                    results.append(res)
            except BaseException as exc:  # noqa: BLE001
                with wake_lock:
                    errors.append(exc)

        with mock.patch.object(store, "deliver_runner_handoff", side_effect=slow_deliver):
            threads = [threading.Thread(target=worker) for _ in range(n_threads)]
            for th in threads:
                th.start()
            for th in threads:
                th.join(timeout=15)

        self.assertEqual(errors, [])
        self.assertEqual(len(results), n_threads)
        winners = [r for r in results if r.get("dispatched")]
        losers = [r for r in results if not r.get("dispatched")]
        self.assertEqual(len(winners), 1)
        self.assertEqual(len(losers), n_threads - 1)
        self.assertFalse(winners[0]["deduped"])
        for loser in losers:
            self.assertTrue(loser["deduped"])
            self.assertEqual(loser["skip_reason"], "deduped")
            self.assertEqual(loser["mail_id"], winners[0]["mail_id"])

        rows = self._mailbox_rows("api-c3-race")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["delivery_state"], "delivered")
        self.assertEqual(wake_count, 1)

    def test_concurrent_c3_review_losers_do_not_burn_burst_slots(self) -> None:
        self._upsert_task("api-c3-burst", handoff_ref="complexity=C3|pr=88|head_sha=1111aaaa")
        n_threads = 8
        barrier = threading.Barrier(n_threads)
        wake_lock = threading.Lock()
        wake_count = 0
        results: list[dict] = []
        errors: list[BaseException] = []

        def slow_deliver(**_kwargs):
            nonlocal wake_count
            time.sleep(0.03)
            with wake_lock:
                wake_count += 1
            return "delivered", None, True

        def worker() -> None:
            try:
                barrier.wait(timeout=5)
                res = store.relay_auto_dispatch(
                    self.tasks_db,
                    self.hub_db,
                    task_id="api-c3-burst",
                    reason="c3_review_ready",
                    now=NOW,
                    cooldown_sec=0,
                    burst_limit=3,
                    config=self.cfg,
                )
                with wake_lock:
                    results.append(res)
            except BaseException as exc:  # noqa: BLE001
                with wake_lock:
                    errors.append(exc)

        with mock.patch.object(store, "deliver_runner_handoff", side_effect=slow_deliver):
            threads = [threading.Thread(target=worker) for _ in range(n_threads)]
            for th in threads:
                th.start()
            for th in threads:
                th.join(timeout=15)

            self.assertEqual(errors, [])
            self.assertEqual(sum(1 for r in results if r.get("dispatched")), 1)
            self.assertEqual(sum(1 for r in results if r.get("deduped")), n_threads - 1)
            self.assertEqual(wake_count, 1)
            self.assertEqual(len(self._mailbox_rows("api-c3-burst")), 1)

            # Exactly 1 auto_dispatch_log burst slot consumed by the single winner (NOT 3 or 8!)
            with sqlite3.connect(str(self.hub_db)) as conn:
                burst_rows = conn.execute("SELECT COUNT(*) FROM auto_dispatch_log").fetchone()[0]
            self.assertEqual(burst_rows, 1)

            # Immediate subsequent call with a new SHA MUST succeed (slot 2 of 3)
            self._upsert_task("api-c3-burst", handoff_ref="complexity=C3|pr=88|head_sha=2222bbbb")
            res_new_sha = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-burst",
                reason="c3_review_ready",
                now=NOW + 1,
                cooldown_sec=0,
                burst_limit=3,
                config=self.cfg,
            )
            self.assertTrue(res_new_sha["dispatched"], res_new_sha)
            self.assertFalse(res_new_sha["deduped"])

            # Immediate subsequent call with force=True MUST also succeed (slot 3 of 3)
            res_forced = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-c3-burst",
                reason="c3_review_ready",
                now=NOW + 2,
                cooldown_sec=0,
                burst_limit=3,
                force=True,
                config=self.cfg,
            )
            self.assertTrue(res_forced["dispatched"], res_forced)
            self.assertFalse(res_forced["deduped"])

        self.assertEqual(wake_count, 3)
        self.assertEqual(len(self._mailbox_rows("api-c3-burst")), 3)
        with sqlite3.connect(str(self.hub_db)) as conn:
            burst_rows_after = conn.execute("SELECT COUNT(*) FROM auto_dispatch_log").fetchone()[0]
        self.assertEqual(burst_rows_after, 3)

    def test_existing_new_ready_and_dep_unlocked_relays_unchanged(self) -> None:
        self._upsert_task("api-ready-1", state="ready", handoff_ref="complexity=C1")
        with mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"}):
            res = store.relay_auto_dispatch(
                self.tasks_db,
                self.hub_db,
                task_id="api-ready-1",
                reason="new_ready",
                now=NOW,
                config=self.cfg,
            )
        self.assertTrue(res["dispatched"])
        self.assertFalse(res["deduped"])
        rows = self._mailbox_rows("api-ready-1")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["dedupe_key"], "auto-relay:api-ready-1:new_ready:1")


if __name__ == "__main__":
    unittest.main()
