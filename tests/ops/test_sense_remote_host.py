"""`tt sense` recognises the remote hub under its configured name and under a `runtime:<id>` label.

Also pins the close bookkeeping `tt sense` shares with `tt sync update <id> done` when it finds a PR
already merged: the `DONE` milestone that dependency edges read, and auto-closing a split parent.
"""

from __future__ import annotations

import argparse
import dataclasses
import importlib
import json
import os
import sqlite3
import sys
import tempfile
import unittest
import uuid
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

RUNTIME_ID = f"runtime:{uuid.UUID(int=0x562)}"  # shaped like a real runtime id, built here so no id is stored
NOW = 1_800_000_000
MERGED = {"state": "MERGED", "mergeCommit": {"oid": "0123456789abcdef0123"}}


def _ps(host: str, scope: str) -> str:
    return (
        f"api-deploy-pr11 · my-api · host={host} · active 1m ago · under bot ApiLead\n"
        "  branch feat/pr11 PR #11\n"
        "  agent codex working, 1m\n"
        "\n"
        f"{scope}\n"
    )


class IsRemoteHostTests(unittest.TestCase):
    def test_configured_name_and_runtime_label_are_both_remote(self) -> None:
        self.assertTrue(sense_cli.is_remote_host("hub-host", "hub-host"))
        self.assertTrue(sense_cli.is_remote_host(RUNTIME_ID, "hub-host"))
        self.assertTrue(sense_cli.is_remote_host(RUNTIME_ID), "a runtime label is remote even with no name configured")
        self.assertTrue(sense_cli.is_remote_host(f"  {RUNTIME_ID}\n", " hub-host "))

    def test_local_blank_and_lookalike_labels_are_not_remote(self) -> None:
        for host in (None, "", "   ", "local", "hub-host-2", "my-runtime:abc", "Runtime:abc", "runtime"):
            with self.subTest(host=host):
                self.assertFalse(sense_cli.is_remote_host(host, "hub-host"))
        self.assertFalse(sense_cli.is_remote_host("hub-host", ""), "no configured name means a bare name proves nothing")
        self.assertFalse(sense_cli.is_remote_host("hub-host", None))


class ParseWorktreePsRemoteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.assertEqual(self.cfg.remote_host, "hub-host")

    def parse(self, text: str, remote_host: str = "") -> tuple[list[dict], bool]:
        return sense_cli.parse_worktree_ps(text, config=self.cfg, remote_host=remote_host)

    def test_remote_worker_is_seen_under_either_host_label(self) -> None:
        for host in ("hub-host", RUNTIME_ID):
            with self.subTest(host=host):
                workers, online = self.parse(_ps(host, "scope: local"))
                self.assertTrue(online, "a block reported from the remote host proves it is online")
                self.assertEqual(len(workers), 1)
                worker = workers[0]
                self.assertEqual((worker["host"], worker["remote"], worker["status"]), (host, True, "working"))
                self.assertEqual((worker["project"], worker["pr_num"], worker["owner_bot"]), ("my-api", 11, "bot:ApiLead"))

    def test_local_worker_is_not_remote(self) -> None:
        workers, online = self.parse(_ps("local", "scope: local"))
        self.assertFalse(online)
        self.assertFalse(workers[0]["remote"])

    def test_scope_line_covered_and_not_covered(self) -> None:
        cases = (
            ("scope: local, hub-host", True),
            (f"scope: local, {RUNTIME_ID}", True),
            ("scope: local", False),
            (f"scope: local — not covered: {RUNTIME_ID} (--environment hub-host)", False),
            ("scope: local — not covered: hub-host", False),
            (f"scope: local, {RUNTIME_ID} — not covered: runtime:other (--environment spare-box)", True),
        )
        for scope, want in cases:
            with self.subTest(scope=scope):
                self.assertEqual(self.parse(scope + "\n")[1], want)

    def test_not_covered_scope_overrules_an_earlier_remote_block(self) -> None:
        text = _ps(RUNTIME_ID, f"scope: local — not covered: {RUNTIME_ID} (--environment hub-host)")
        self.assertFalse(self.parse(text)[1])

    def test_runtime_label_counts_with_no_remote_name_configured(self) -> None:
        bare = dataclasses.replace(self.cfg, remote_host="")
        workers, online = sense_cli.parse_worktree_ps(_ps(RUNTIME_ID, "scope: local"), config=bare)
        self.assertTrue(online)
        self.assertTrue(workers[0]["remote"])
        _, named_only = sense_cli.parse_worktree_ps(_ps("hub-host", "scope: local, hub-host"), config=bare)
        self.assertFalse(named_only, "without a configured name a bare host name is not known to be remote")


class _SenseSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-remote-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)
        sync_cli.ensure_tasks_db(self.tasks_db)

    def add_task(self, task_id: str, state: str, ref: str, *, title: str = "task", last_at: int = NOW - 600) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, 'my-api', ?, ?, 'harness', 1, 'next', 'add', ?, ?, ?, 0, 'idle', 2, 1.0, 0, 0)
                """,
                (task_id, title, state, last_at, last_at + 86400, ref),
            )
            conn.commit()

    def sense(self, ps_text: str, *, gh: dict | None = None, dry_run: bool = False) -> dict:
        ps_file = self.tmp_path / "ps.txt"
        ps_file.write_text(ps_text, encoding="utf-8")
        argv = [
            "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
            "--ps-file", str(ps_file), "--now", str(NOW), "--no-nudge", "--no-sync", "--lock-file", "none",
        ]  # fmt: skip
        if gh is None:
            argv.append("--no-gh")
        else:
            gh_file = self.tmp_path / "gh.json"
            gh_file.write_text(json.dumps(gh), encoding="utf-8")
            argv.extend(["--gh-fixture-file", str(gh_file)])
        if dry_run:
            argv.append("--dry-run")
        args: argparse.Namespace = sense_cli.build_parser().parse_args(argv)
        return sense_cli.run_sense(args, config=self.cfg)

    def state_of(self, task_id: str) -> str:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            return conn.execute("SELECT state FROM task WHERE id = ?", (task_id,)).fetchone()[0]


class SenseRemoteWorkerEndToEndTests(_SenseSandbox):
    def test_remote_deploy_worker_is_matched_and_hub_reported_online_for_both_labels(self) -> None:
        for host in ("hub-host", RUNTIME_ID):
            with self.subTest(host=host):
                tid = f"deploy-{'named' if host == 'hub-host' else 'runtime'}"
                self.add_task(tid, "running", "pr=11|stage=deploy", title="Deploy PR #11")
                summary = self.sense(_ps(host, "scope: local"))
                self.assertTrue(summary["remote_hub_online"])
                self.assertEqual(summary["active_workers_count"], 1)
                by_id = {t["id"]: t for t in summary["tasks"]}
                self.assertEqual((by_id[tid]["live_state"], by_id[tid]["live_worker"]), ("live", "api-deploy-pr11"))
                with hub_store.connect_hub(self.hub_db, config=self.cfg) as hconn:
                    stored = hconn.execute("SELECT value FROM sense_state WHERE key = 'remote_hub_online'").fetchone()
                self.assertEqual(stored["value"], "true")
                with sqlite3.connect(str(self.tasks_db)) as conn:
                    conn.execute("UPDATE task SET state = 'closed' WHERE id = ?", (tid,))
                    conn.commit()


class SenseMergedCloseBookkeepingTests(_SenseSandbox):
    def unmet_dep_edges(self, child: str) -> list[str]:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            return [
                r[0]
                for r in conn.execute(
                    """SELECT d.parent FROM dep d WHERE d.child = ? AND NOT EXISTS (
                         SELECT 1 FROM milestone m WHERE m.task_id = d.parent AND m.name = d.needs AND m.scope = d.scope)""",
                    (child,),
                )
            ]

    def test_merged_pr_close_writes_the_milestone_its_dependents_read(self) -> None:
        self.add_task("mg-parent", "review", "pr=31", title="Parent PR #31")
        self.add_task("mg-child", "waiting", "after=mg-parent")
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            sync_cli.insert_deps(conn, "mg-child", ["mg-parent"])
            conn.commit()
        self.assertEqual(self.unmet_dep_edges("mg-child"), ["mg-parent"])

        dry = self.sense("scope: local\n", gh={"acme-dev/my-api#31": MERGED}, dry_run=True)
        self.assertEqual([a["id"] for a in dry["auto_closed"]], ["mg-parent"])
        self.assertEqual(self.unmet_dep_edges("mg-child"), ["mg-parent"], "a dry run writes nothing")

        summary = self.sense("scope: local\n", gh={"acme-dev/my-api#31": MERGED})

        self.assertEqual([a["id"] for a in summary["auto_closed"]], ["mg-parent"])
        self.assertEqual(self.state_of("mg-parent"), "closed")
        self.assertEqual(self.unmet_dep_edges("mg-child"), [])
        self.assertEqual(self.state_of("mg-child"), "ready")

    def test_last_merged_child_closes_its_split_parent_and_unlocks_what_waited_on_it(self) -> None:
        self.add_task("sp-parent", "waiting", "stage=spec", title="Feature")
        self.add_task("sp-a", "closed", "parent=sp-parent|pr=40", title="Slice A")
        self.add_task("sp-b", "review", "parent=sp-parent|pr=41", title="Slice B PR #41")
        self.add_task("sp-next", "waiting", "after=sp-parent", title="Next feature")
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            sync_cli.insert_deps(conn, "sp-next", ["sp-parent"])
            conn.commit()

        summary = self.sense("scope: local\n", gh={"acme-dev/my-api#41": MERGED})

        closed = {a["id"]: a for a in summary["auto_closed"]}
        self.assertEqual(set(closed), {"sp-b", "sp-parent"})
        self.assertEqual(closed["sp-parent"]["auto_closed_parent_of"], "sp-b")
        self.assertEqual(self.state_of("sp-parent"), "closed")
        self.assertEqual(self.state_of("sp-next"), "ready")
        self.assertEqual(self.unmet_dep_edges("sp-next"), [])
        self.assertNotIn("sp-parent", {t["id"] for t in summary["tasks"]}, "a parent closed this pass is not classified as open")


if __name__ == "__main__":
    unittest.main()
