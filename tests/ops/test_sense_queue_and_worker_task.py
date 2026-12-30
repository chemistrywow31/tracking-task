"""`tt sense` files a dependency-held waiting task as `queued`, and tells which task each worker is on.

Two facts the Web UI reads straight from the sensor:

* A task added with `--after <open parent>` is in state `waiting`. While the parent is open the sensor
  must report it `queued` (the views key the waiting-on-parent mark on that), exactly as the UI layer
  does before the sensor has run. `waiting` stays for a decision, a pause, or a wait on a person.
* Each `active_workers` entry carries the `task_id` the worker was matched to. Workers are told apart
  by (project, worktree): two projects can run workers under the same worktree name.
"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import sqlite3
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

NOW = 1_800_000_000


def _worker(worktree: str, repo: str, *, pr: int | None = None) -> str:
    branch = f"  branch feat/{worktree} PR #{pr}\n" if pr is not None else f"  branch feat/{worktree}\n"
    return f"{worktree} · {repo} · host=local · active 1m ago\n{branch}  agent codex working, 1m\n\n"


class _SenseSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-queue-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)
        sync_cli.ensure_tasks_db(self.tasks_db)

    def add_task(self, task_id: str, state: str, ref: str = "", *, project: str = "my-api", paused: int = 0, after: tuple[str, ...] = ()) -> None:
        last_at = NOW - 600
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'next', 'add', ?, ?, ?, 0, 'idle', 2, 1.0, ?, 0)
                """,
                (task_id, project, f"task {task_id}", state, last_at, last_at + 86400, ref, paused),
            )
            if after:
                sync_cli.insert_deps(conn, task_id, list(after))
            conn.commit()

    def sense(self, ps_text: str = "", *, dry_run: bool = False) -> dict:
        ps_file = self.tmp_path / "ps.txt"
        ps_file.write_text(ps_text + "scope: local\n", encoding="utf-8")
        argv = [
            "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
            "--ps-file", str(ps_file), "--now", str(NOW), "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
        ]  # fmt: skip
        if dry_run:
            argv.append("--dry-run")
        args: argparse.Namespace = sense_cli.build_parser().parse_args(argv)
        return sense_cli.run_sense(args, config=self.cfg)

    def row(self, task_id: str) -> sqlite3.Row:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.row_factory = sqlite3.Row
            return conn.execute("SELECT state, runner, handoff_ref, ui_rev, last_at FROM task WHERE id = ?", (task_id,)).fetchone()

    def sense_state(self, key: str) -> object:
        with hub_store.connect_hub(self.hub_db, config=self.cfg) as hconn:
            return json.loads(hconn.execute("SELECT value FROM sense_state WHERE key = ?", (key,)).fetchone()["value"])


class DependencyHeldWaitingTaskIsQueuedTests(_SenseSandbox):
    def test_waiting_task_behind_an_open_parent_is_queued_and_stays_waiting_in_the_ledger(self) -> None:
        self.add_task("q-parent", "running")
        self.add_task("q-child", "waiting", "after=q-parent", after=("q-parent",))

        summary = self.sense()

        child = {t["id"]: t for t in summary["tasks"]}["q-child"]
        self.assertEqual((child["live_state"], child["stall_reason"], child["runner"]), ("queued", "none", "idle"))
        self.assertEqual(child["unmet_deps"], ["q-parent"])
        self.assertEqual((summary["counts"]["queued"], summary["counts"]["waiting"]), (1, 0))
        row = self.row("q-child")
        self.assertEqual((row["state"], row["runner"]), ("waiting", "idle"), "the sensor reports; it does not move the task")
        self.assertEqual(hub_store.parse_meta(row["handoff_ref"])["live_state"], "queued")
        self.assertEqual(row["last_at"], NOW - 600, "queue order and stall clocks are untouched")

    def test_either_dependency_record_alone_is_enough(self) -> None:
        self.add_task("q-parent", "ready")
        self.add_task("q-by-dep-row", "waiting", after=("q-parent",))
        self.add_task("q-by-after-meta", "waiting", "after=q-parent")

        by_id = {t["id"]: t for t in self.sense()["tasks"]}

        self.assertEqual(by_id["q-by-dep-row"]["live_state"], "queued")
        self.assertEqual(by_id["q-by-after-meta"]["live_state"], "queued")

    def test_a_stored_waiting_mark_is_corrected_and_open_pages_are_told(self) -> None:
        self.add_task("q-parent", "running")
        self.add_task("q-child", "waiting", "after=q-parent|live_state=waiting|stall_reason=none|pr_ci=unknown", after=("q-parent",))

        self.sense()
        first = self.row("q-child")
        self.sense()
        second = self.row("q-child")

        self.assertEqual(hub_store.parse_meta(first["handoff_ref"])["live_state"], "queued")
        self.assertEqual(first["ui_rev"], 1, "the change from waiting to queued refreshes open pages once")
        self.assertEqual((second["ui_rev"], second["handoff_ref"]), (1, first["handoff_ref"]), "a second pass changes nothing")

    def test_waiting_without_an_open_parent_stays_waiting(self) -> None:
        self.add_task("w-done-parent", "closed")
        self.add_task("w-on-a-person", "waiting")
        self.add_task("w-parent-closed", "waiting", "after=w-done-parent", after=("w-done-parent",))

        summary = self.sense()

        by_id = {t["id"]: t for t in summary["tasks"]}
        self.assertEqual(by_id["w-on-a-person"]["live_state"], "waiting")
        self.assertEqual((by_id["w-parent-closed"]["live_state"], by_id["w-parent-closed"]["unmet_deps"]), ("waiting", []))
        self.assertEqual((summary["counts"]["queued"], summary["counts"]["waiting"]), (0, 2))

    def test_decision_and_paused_tasks_stay_waiting_even_behind_an_open_parent(self) -> None:
        self.add_task("d-parent", "running")
        self.add_task("d-decision", "decision", "after=d-parent", after=("d-parent",))
        self.add_task("d-paused-waiting", "waiting", "after=d-parent", paused=1, after=("d-parent",))
        self.add_task("d-paused-ready", "ready", "after=d-parent", paused=1, after=("d-parent",))

        by_id = {t["id"]: t for t in self.sense()["tasks"]}

        for tid in ("d-decision", "d-paused-waiting", "d-paused-ready"):
            with self.subTest(task=tid):
                self.assertEqual(by_id[tid]["live_state"], "waiting")
                self.assertEqual(by_id[tid]["unmet_deps"], ["d-parent"])

    def test_a_worker_naming_a_dependency_held_task_does_not_make_it_live(self) -> None:
        self.add_task("h-parent", "running", "pr=11")
        self.add_task("h-child", "waiting", "after=h-parent", after=("h-parent",))

        summary = self.sense(_worker("h-child-wt", "my-api"))

        by_id = {t["id"]: t for t in summary["tasks"]}
        self.assertEqual((by_id["h-child"]["live_state"], by_id["h-child"]["live_worker"], by_id["h-child"]["runner"]), ("queued", "", "idle"))
        self.assertNotEqual(summary["active_workers"][0]["task_id"], "h-child", "a held task has no worker")

    def test_dry_run_reports_queued_and_writes_nothing(self) -> None:
        self.add_task("q-parent", "running")
        self.add_task("q-child", "waiting", "after=q-parent", after=("q-parent",))

        summary = self.sense(dry_run=True)

        self.assertEqual({t["id"]: t for t in summary["tasks"]}["q-child"]["live_state"], "queued")
        self.assertEqual((self.row("q-child")["handoff_ref"], self.row("q-child")["ui_rev"]), ("after=q-parent", 0))

    def test_closing_the_parent_still_promotes_a_child_the_sensor_marked_queued(self) -> None:
        self.add_task("u-parent", "running")
        self.add_task("u-child", "waiting", "after=u-parent", after=("u-parent",))
        self.sense()
        self.assertEqual(hub_store.parse_meta(self.row("u-child")["handoff_ref"])["live_state"], "queued")

        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET state = 'closed' WHERE id = 'u-parent'")
            sync_cli.record_done_milestones(conn, "u-parent", "test", NOW)
            conn.commit()
        hub_store.unlock_and_relay_dependents(
            self.tasks_db, self.hub_db, completed_task_id="u-parent", from_agent="sys:test", now=NOW, wake=False, config=self.cfg
        )

        row = self.row("u-child")
        self.assertEqual(row["state"], "ready")
        self.assertEqual(hub_store.parse_meta(row["handoff_ref"])["live_state"], "idle", "the queued mark is cleared on unlock")


class ActiveWorkersCarryTaskIdTests(_SenseSandbox):
    def workers(self, summary: dict) -> dict[tuple[str, str], dict]:
        return {(w["project"], w["worktree"]): w for w in summary["active_workers"]}

    def test_matched_worker_names_its_task_and_an_unmatched_one_names_none(self) -> None:
        self.add_task("api-t", "running", "pr=11")

        summary = self.sense(_worker("api-pr11", "my-api", pr=11) + _worker("spare", "my-web-app"))

        workers = self.workers(summary)
        self.assertEqual(workers[("my-api", "api-pr11")]["task_id"], "api-t")
        self.assertEqual(workers[("my-web-app", "spare")]["task_id"], "", "always present, empty when no task was matched")
        self.assertEqual({t["id"]: t for t in summary["tasks"]}["api-t"]["live_worker"], "api-pr11")

    def test_task_id_is_stored_for_the_web_ui(self) -> None:
        self.add_task("api-t", "running", "pr=11")

        summary = self.sense(_worker("api-pr11", "my-api", pr=11))

        self.assertEqual(self.sense_state("active_workers_json"), summary["active_workers"])
        self.assertEqual([w["task_id"] for w in self.sense_state("active_workers_json")], ["api-t"])
        self.assertEqual([w["task_id"] for w in self.sense_state("summary_json")["active_workers"]], ["api-t"])

    def test_two_projects_sharing_a_worktree_name_each_get_their_own_task(self) -> None:
        self.add_task("api-t", "running", "pr=11", project="my-api")
        self.add_task("web-t", "running", "pr=22", project="my-web-app")

        for order in ("api first", "web first"):
            with self.subTest(order=order):
                blocks = [_worker("shared-wt", "my-api", pr=11), _worker("shared-wt", "my-web-app", pr=22)]
                summary = self.sense("".join(blocks if order == "api first" else reversed(blocks)))
                workers = self.workers(summary)
                self.assertEqual(len(summary["active_workers"]), 2)
                self.assertEqual(workers[("my-api", "shared-wt")]["task_id"], "api-t")
                self.assertEqual(workers[("my-web-app", "shared-wt")]["task_id"], "web-t")

    def test_a_same_named_worker_of_another_project_does_not_inherit_the_task(self) -> None:
        self.add_task("api-t", "running", "pr=11", project="my-api")

        for order in ("matched first", "unmatched first"):
            with self.subTest(order=order):
                blocks = [_worker("shared-wt", "my-api", pr=11), _worker("shared-wt", "my-web-app")]
                summary = self.sense("".join(blocks if order == "matched first" else reversed(blocks)))
                workers = self.workers(summary)
                self.assertEqual(workers[("my-api", "shared-wt")]["task_id"], "api-t")
                self.assertEqual(workers[("my-web-app", "shared-wt")]["task_id"], "", "the bare worktree name is not an identity")

    def test_no_workers_and_no_tasks_still_reports_an_empty_list(self) -> None:
        summary = self.sense()

        self.assertEqual((summary["active_workers"], summary["active_workers_count"]), ([], 0))

    def test_issue11_unlinked_worker_omits_dev_default_while_tracked_and_keyword_keep_stage(self) -> None:
        self.add_task("api-t", "running", "pr=11")

        summary = self.sense(
            _worker("api-pr11", "my-api", pr=11)
            + _worker("spare-notes", "my-web-app")
            + _worker("web-rev-pr7", "my-web-app")
        )

        workers = self.workers(summary)
        self.assertEqual(workers[("my-api", "api-pr11")]["task_id"], "api-t")
        self.assertEqual(workers[("my-api", "api-pr11")]["stage"], "dev")
        self.assertEqual(workers[("my-web-app", "spare-notes")]["task_id"], "")
        self.assertEqual(workers[("my-web-app", "spare-notes")]["stage"], "")
        self.assertEqual(workers[("my-web-app", "web-rev-pr7")]["task_id"], "")
        self.assertEqual(workers[("my-web-app", "web-rev-pr7")]["stage"], "review")

    def test_issue11_h1_hub_summary_attaches_unique_direct_session_key_and_binding(self) -> None:
        from tt import migrate
        migrate.ensure_ai_native(self.tasks_db)
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """INSERT INTO hook_delivery(
                     harness, dedupe_key, raw_event, canonical_event, task_id,
                     external_session_id, status, detail_code, occurred_at, seen_at
                   ) VALUES ('codex', 'k1', 'spare-notes', 'heartbeat_active', NULL,
                             'codex:s-spare', 'applied', 'my-web-app:', ?, ?)""",
                (NOW - 5, NOW - 5),
            )
            conn.commit()
        summary = self.sense(_worker("spare-notes", "my-web-app"))
        w = self.workers(summary)[("my-web-app", "spare-notes")]
        self.assertEqual(w.get("session_key"), "codex:s-spare")
        self.assertEqual(w.get("stage"), "")
        self.assertEqual(w.get("task_id"), "")


if __name__ == "__main__":
    unittest.main()
