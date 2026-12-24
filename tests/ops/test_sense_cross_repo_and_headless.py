"""Unit tests for cross-repo word-boundary task_id matching and strict headless CLI liveness in `tt sense`."""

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
migrate_mod = importlib.import_module("tt.migrate")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")

NOW = 1_800_000_000


def _worker_block(
    worktree: str,
    repo: str,
    *,
    branch: str | None = None,
    status: str = "working",
    last_asked: str = "",
) -> str:
    br = branch or f"feat/{worktree}"
    lines = [
        f"{worktree} · {repo} · host=local · active 1m ago",
        f"  branch {br}",
        f"  agent codex {status}, 1m",
    ]
    if last_asked:
        lines.append(f"  last asked: {last_asked}")
    return "\n".join(lines) + "\n\n"


class _CrossRepoAndHeadlessSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-headless-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)
        sync_cli.ensure_tasks_db(self.tasks_db)
        migrate_mod.ensure_ai_native(self.tasks_db)

    def add_task(
        self,
        task_id: str,
        state: str = "running",
        ref: str = "",
        *,
        project: str = "my-api",
        last_at: int = NOW - 1800,
        paused: int = 0,
    ) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'next', 'add', ?, ?, ?, 0, 'idle', 2, 1.0, ?, 0)
                """,
                (task_id, project, f"Task {task_id}", state, last_at, last_at + 86400, ref, paused),
            )
            conn.commit()

    def sense(
        self,
        ps_text: str = "",
        *,
        now: int = NOW,
        extra_args: list[str] | None = None,
        cfg: object | None = None,
    ) -> dict:
        ps_file = self.tmp_path / "ps.txt"
        ps_file.write_text(ps_text + "scope: local\n", encoding="utf-8")
        argv = [
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
            "--ps-file",
            str(ps_file),
            "--now",
            str(now),
            "--no-nudge",
            "--no-sync",
            "--no-gh",
            "--lock-file",
            "none",
        ]
        if extra_args:
            argv.extend(extra_args)
        args: argparse.Namespace = sense_cli.build_parser().parse_args(argv)
        return sense_cli.run_sense(args, config=cfg or self.cfg)

    def task_map(self, summary: dict) -> dict[str, dict]:
        return {t["id"]: t for t in summary["tasks"]}


class CrossRepoWordBoundaryTests(_CrossRepoAndHeadlessSandbox):
    def test_word_boundary_matches_and_rejects_partial_tokens(self) -> None:
        self.assertTrue(sense_cli._text_contains_task_id("fix/TT-1-dev", "tt-1"))
        self.assertTrue(sense_cli._text_contains_task_id("worktree tt-1_rev", "tt-1"))
        self.assertTrue(sense_cli._text_contains_task_id("Investigate TT-1 in API repo", "tt-1"))
        self.assertFalse(sense_cli._text_contains_task_id("tt-10", "tt-1"))
        self.assertFalse(sense_cli._text_contains_task_id("fix/tt-10-dev", "tt-1"))
        self.assertFalse(sense_cli._text_contains_task_id("wtT-1", "tt-1"))
        self.assertFalse(sense_cli._text_contains_task_id("fix/wtT-1-dev", "tt-1"))
        self.assertFalse(sense_cli._text_contains_task_id("tt-1z", "tt-1"))
        self.assertFalse(sense_cli._text_contains_task_id("fix/tt-1z-dev", "tt-1"))

    def test_branch_matching_tt1_positive_and_negative_boundaries(self) -> None:
        self.add_task("tt-1", "running", project="ops")

        # Negative cases: tt-10, wtT-1, tt-1z must NEVER match tt-1
        bad_ps = (
            _worker_block("wt-a", "my-api", branch="fix/tt-10-dev", last_asked="Fix tt-10")
            + _worker_block("wt-b", "my-api", branch="fix/wtT-1-dev", last_asked="Check wtT-1")
            + _worker_block("wt-c", "my-api", branch="fix/tt-1z-dev", last_asked="Inspect tt-1z")
        )
        res_bad = self.sense(bad_ps)
        t_bad = self.task_map(res_bad)["tt-1"]
        self.assertEqual(t_bad["live_state"], "stalled")
        self.assertEqual(t_bad["stall_reason"], "no_active_worker")
        self.assertEqual(t_bad["live_worker"], "")

        # Positive case: fix/TT-1-dev in another repo's worktree marks ops task tt-1 live
        good_ps = _worker_block("api-slot-1", "my-api", branch="fix/TT-1-dev")
        res_good = self.sense(good_ps)
        t_good = self.task_map(res_good)["tt-1"]
        self.assertEqual(t_good["live_state"], "live")
        self.assertEqual(t_good["stall_reason"], "none")
        self.assertEqual(t_good["live_worker"], "api-slot-1")
        self.assertEqual(res_good["active_workers"][0]["task_id"], "tt-1")

    def test_cross_repo_ops_task_matches_via_worktree_last_asked_and_explicit_task_id(self) -> None:
        self.add_task("ops-42", "running", project="ops")
        self.add_task("ops-99", "review", project="ops")

        ps_text = (
            _worker_block("api-ops-42-dev", "my-api", branch="feat/misc")
            + _worker_block("web-rev-1", "my-web-app", branch="feat/other", last_asked="Review OPS-99 security diff")
        )
        summary = self.sense(ps_text)
        tasks = self.task_map(summary)
        self.assertEqual(tasks["ops-42"]["live_state"], "live")
        self.assertEqual(tasks["ops-42"]["live_worker"], "api-ops-42-dev")
        self.assertEqual(tasks["ops-99"]["live_state"], "live")
        self.assertEqual(tasks["ops-99"]["live_worker"], "web-rev-1")

        # Direct unit check for worker explicit `task_id` cross-repo matching
        matched, _ = sense_cli._match_workers_to_tasks_all(
            [{"id": "ops-77", "project": "ops", "state": "running", "last_at": NOW - 10, "paused": 0}],
            {"ops-77": {}},
            {"ops-77": []},
            [
                {
                    "worktree": "web-generic",
                    "project": "my-web-app",
                    "branch": "feat/unrelated",
                    "last_asked": "unrelated",
                    "task_id": "OPS-77",
                    "status": "working",
                    "stage": "dev",
                }
            ],
            config=self.cfg,
        )
        self.assertIn("ops-77", matched)
        self.assertEqual(matched["ops-77"]["worktree"], "web-generic")

    def test_idle_worker_with_matching_branch_does_not_mark_live(self) -> None:
        self.add_task("tt-1", "running", project="ops")
        idle_ps = _worker_block("api-slot-1", "my-api", branch="fix/TT-1-dev", status="idle")
        res = self.sense(idle_ps)
        self.assertEqual(self.task_map(res)["tt-1"]["live_state"], "stalled")


class HeadlessLivenessConfigAndRulesTests(_CrossRepoAndHeadlessSandbox):
    def test_headless_ttl_config_defaults_toml_json_and_cli_override(self) -> None:
        self.assertEqual(cfg_mod.SenseConfig().headless_session_ttl_sec, 900)
        self.assertEqual(self.cfg.sense.headless_session_ttl_sec, 900)

        toml_path = self.tmp_path / "custom.toml"
        toml_path.write_text("[sense]\nheadless_session_ttl_sec = 420\n", encoding="utf-8")
        self.assertEqual(cfg_mod.load_config(toml_path).sense.headless_session_ttl_sec, 420)

        json_path = self.tmp_path / "custom.json"
        json_path.write_text(json.dumps({"sense": {"headless_session_ttl_sec": 300}}), encoding="utf-8")
        self.assertEqual(cfg_mod.load_config(json_path).sense.headless_session_ttl_sec, 300)

        # CLI --headless-ttl-sec overrides config TTL
        self.add_task("t-ttl", "running", project="my-api")
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.execute(
                """
                INSERT INTO harness_session (
                  session_key, task_id, harness, state, started_at, last_seen_at, ended_at
                ) VALUES ('claude:ttl-1', 't-ttl', 'claude', 'active', ?, ?, NULL)
                """,
                (NOW - 500, NOW - 400),
            )
            conn.commit()
        res_live = self.sense(extra_args=["--headless-ttl-sec", "600"])
        self.assertEqual(self.task_map(res_live)["t-ttl"]["live_state"], "live")
        res_stale = self.sense(extra_args=["--headless-ttl-sec", "300"])
        self.assertNotEqual(self.task_map(res_stale)["t-ttl"]["live_state"], "live")
        self.assertEqual(self.task_map(res_stale)["t-ttl"]["live_state"], "idle")
        res_stalled = self.sense(extra_args=["--headless-ttl-sec", "300", "--stall-min", "5"])
        self.assertEqual(self.task_map(res_stalled)["t-ttl"]["live_state"], "stalled")

    def test_harness_session_active_stale_ended_lease_and_non_active_states(self) -> None:
        self.add_task("t-live", "running")
        self.add_task("t-stale", "running")
        self.add_task("t-idle", "running")
        self.add_task("t-closed", "running")
        self.add_task("t-ended-ts", "running")
        self.add_task("t-expired-lease", "running")

        with sqlite3.connect(str(self.tasks_db)) as conn:
            rows = [
                # Fresh active session within TTL (900s) and valid lease -> LIVE
                ("claude:live-1", "t-live", "claude", "active", NOW + 120, NOW - 200, NOW - 100, None),
                # Stale active session (> 900s) -> NOT live
                ("claude:stale-1", "t-stale", "claude", "active", None, NOW - 1200, NOW - 901, None),
                # Idle state -> NOT live
                ("claude:idle-1", "t-idle", "claude", "idle", None, NOW - 100, NOW - 10, None),
                # Closed state -> NOT live
                ("claude:closed-1", "t-closed", "claude", "closed", None, NOW - 100, NOW - 10, NOW - 10),
                # state='active' but ended_at IS NOT NULL -> NOT live
                ("claude:ended-1", "t-ended-ts", "claude", "active", None, NOW - 100, NOW - 10, NOW - 5),
                # Expired lease_until -> NOT live
                ("claude:lease-1", "t-expired-lease", "claude", "active", NOW - 1, NOW - 100, NOW - 10, None),
            ]
            conn.executemany(
                """
                INSERT INTO harness_session (
                  session_key, task_id, harness, state, lease_until, started_at, last_seen_at, ended_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                rows,
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        self.assertEqual(tasks["t-live"]["live_state"], "live")
        self.assertEqual(tasks["t-live"]["stall_reason"], "none")
        for dead_id in ("t-stale", "t-idle", "t-closed", "t-ended-ts", "t-expired-lease"):
            with self.subTest(task=dead_id):
                self.assertNotEqual(tasks[dead_id]["live_state"], "live")
                self.assertEqual(tasks[dead_id]["live_state"], "stalled")

    def test_codex_repro_a_stop_and_heartbeat_idle_after_heartbeat_active(self) -> None:
        self.add_task("t-stop-sid", "running")
        self.add_task("t-idle-nosid", "running")
        self.add_task("t-stop-null-tid", "running")
        self.add_task("t-owner-wait", "running")
        self.add_task("t-active-ok", "running")

        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.executemany(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    # Repro (a1): heartbeat_active then stop on same external_session_id -> NOT live
                    ("claude", "d1", "wt", "heartbeat_active", "t-stop-sid", "claude:s1", "applied", "my-api:dev", NOW - 60, NOW - 60),
                    ("claude", "d2", "wt", "stop", "t-stop-sid", "claude:s1", "applied", "my-api:dev", NOW - 30, NOW - 30),
                    # Repro (a2): heartbeat_active then heartbeat_idle with NULL external_session_id -> NOT live
                    ("codex", "d3", "wt", "heartbeat_active", "t-idle-nosid", None, "applied", "my-api:dev", NOW - 60, NOW - 60),
                    ("codex", "d4", "wt", "heartbeat_idle", "t-idle-nosid", None, "applied", "my-api:dev", NOW - 20, NOW - 20),
                    # Repro (a3): stop event has task_id=NULL but same external_session_id -> supersedes active -> NOT live
                    ("claude", "d5", "wt", "heartbeat_active", "t-stop-null-tid", "claude:s3", "applied", "my-api:dev", NOW - 60, NOW - 60),
                    ("claude", "d6", "wt", "heartbeat_idle", None, "claude:s3", "applied", "my-api:dev", NOW - 15, NOW - 15),
                    # Repro (a4): owner_wait.* after heartbeat_active -> NOT live
                    ("claude", "d7", "wt", "heartbeat_active", "t-owner-wait", "claude:s4", "applied", "my-api:dev", NOW - 60, NOW - 60),
                    ("claude", "d8", "wt", "owner_wait.permission", "t-owner-wait", "claude:s4", "applied", "my-api:dev", NOW - 10, NOW - 10),
                    # Control: latest applied event is heartbeat_active within TTL -> LIVE
                    ("claude", "d9", "wt", "heartbeat_active", "t-active-ok", "claude:s5", "applied", "my-api:review", NOW - 25, NOW - 25),
                ],
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        for dead_id in ("t-stop-sid", "t-idle-nosid", "t-stop-null-tid", "t-owner-wait"):
            with self.subTest(task=dead_id):
                self.assertNotEqual(tasks[dead_id]["live_state"], "live")
                self.assertEqual(tasks[dead_id]["live_state"], "stalled")
        self.assertEqual(tasks["t-active-ok"]["live_state"], "live")
        self.assertEqual(tasks["t-active-ok"]["live_stage"], "review")

    def test_codex_repro_b_ended_harness_session_vetoes_earlier_hook_delivery(self) -> None:
        self.add_task("t-veto-sid", "running")
        self.add_task("t-veto-task", "running")

        with sqlite3.connect(str(self.tasks_db)) as conn:
            # Earlier applied heartbeat_active hook_delivery rows
            conn.executemany(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'applied', 'my-api:dev', ?, ?)
                """,
                [
                    ("claude", "v1", "wt", "heartbeat_active", "t-veto-sid", "claude:sess-veto", NOW - 60, NOW - 60),
                    ("codex", "v2", "wt", "tool_use", "t-veto-task", None, NOW - 60, NOW - 60),
                ],
            )
            # Closed/completed harness_session rows ending at or after the hook_delivery
            conn.executemany(
                """
                INSERT INTO harness_session (
                  session_key, task_id, harness, external_session_id, state, started_at, last_seen_at, ended_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    ("claude:sess-veto", "t-veto-sid", "claude", "sess-veto", "completed", NOW - 120, NOW - 30, NOW - 30),
                    ("codex:sess-veto-2", "t-veto-task", "codex", None, "idle", NOW - 120, NOW - 20, NOW - 20),
                ],
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        self.assertNotEqual(tasks["t-veto-sid"]["live_state"], "live")
        self.assertEqual(tasks["t-veto-sid"]["live_state"], "stalled")
        self.assertNotEqual(tasks["t-veto-task"]["live_state"], "live")
        self.assertEqual(tasks["t-veto-task"]["live_state"], "stalled")

    def test_newer_applied_stop_and_heartbeat_idle_veto_active_harness_session(self) -> None:
        self.add_task("t-hs-stop", "running")
        self.add_task("t-hs-idle", "running")
        self.add_task("t-hs-idle-null-tid", "running")
        self.add_task("t-hs-older-stop-still-live", "running")

        with sqlite3.connect(str(self.tasks_db)) as conn:
            # Active harness_session rows that have NOT yet flipped state from 'active'
            conn.executemany(
                """
                INSERT INTO harness_session (
                  session_key, task_id, harness, external_session_id, state, started_at, last_seen_at, ended_at
                ) VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)
                """,
                [
                    ("claude:act-stop", "t-hs-stop", "claude", "act-stop", NOW - 120, NOW - 60),
                    ("codex:act-idle", "t-hs-idle", "codex", "act-idle", NOW - 120, NOW - 60),
                    ("claude:act-null", "t-hs-idle-null-tid", "claude", "act-null", NOW - 120, NOW - 60),
                    # Control: harness_session refreshed AFTER an older stop -> stays LIVE
                    ("claude:act-resumed", "t-hs-older-stop-still-live", "claude", "act-resumed", NOW - 120, NOW - 10),
                ],
            )
            # Newer applied stop / heartbeat_idle hook_delivery events for those sessions
            conn.executemany(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES (?, ?, 'wt', ?, ?, ?, 'applied', 'my-api:dev', ?, ?)
                """,
                [
                    ("claude", "hs-v1", "stop", "t-hs-stop", "claude:act-stop", NOW - 30, NOW - 30),
                    ("codex", "hs-v2", "heartbeat_idle", "t-hs-idle", "act-idle", NOW - 60, NOW - 60),
                    ("claude", "hs-v3", "heartbeat_idle", None, "claude:act-null", NOW - 20, NOW - 20),
                    ("claude", "hs-v4", "stop", "t-hs-older-stop-still-live", "claude:act-resumed", NOW - 50, NOW - 50),
                ],
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        for dead_id in ("t-hs-stop", "t-hs-idle", "t-hs-idle-null-tid"):
            with self.subTest(task=dead_id):
                self.assertNotEqual(tasks[dead_id]["live_state"], "live")
                self.assertEqual(tasks[dead_id]["live_state"], "stalled")
        self.assertEqual(tasks["t-hs-older-stop-still-live"]["live_state"], "live")

    def test_prefixed_and_unprefixed_session_id_normalize_to_same_identity(self) -> None:
        self.assertEqual(sense_cli._norm_session_identity("claude", "s1"), ("claude", "s1"))
        self.assertEqual(sense_cli._norm_session_identity("claude", "claude:s1"), ("claude", "s1"))
        self.assertEqual(sense_cli._norm_session_identity("", "claude:s1"), ("claude", "s1"))

        self.add_task("t-prefix-norm", "running")
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.executemany(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES (?, ?, 'wt', ?, ?, ?, 'applied', 'my-api:dev', ?, ?)
                """,
                [
                    # Active progress uses bare external_session_id="s1"
                    ("claude", "pn-1", "progress", "t-prefix-norm", "s1", NOW - 60, NOW - 60),
                    # Newer idle event uses prefixed external_session_id="claude:s1" -> MUST supersede!
                    ("claude", "pn-2", "heartbeat_idle", "t-prefix-norm", "claude:s1", NOW - 20, NOW - 20),
                ],
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        self.assertNotEqual(tasks["t-prefix-norm"]["live_state"], "live")
        self.assertEqual(tasks["t-prefix-norm"]["live_state"], "stalled")

    def test_stopping_session_b_does_not_veto_independent_active_session_a_on_same_task(self) -> None:
        self.add_task("t-multi-hs-hd", "running")
        self.add_task("t-multi-hd-hs", "running")
        self.add_task("t-multi-hd-hd", "running")

        with sqlite3.connect(str(self.tasks_db)) as conn:
            # Case 1: Active harness_session A1 + newer applied stop hook_delivery for session B1 on same task
            conn.execute(
                """
                INSERT INTO harness_session (
                  session_key, task_id, harness, external_session_id, state, started_at, last_seen_at, ended_at
                ) VALUES ('claude:sess-a1', 't-multi-hs-hd', 'claude', 'sess-a1', 'active', ?, ?, NULL)
                """,
                (NOW - 120, NOW - 60),
            )
            conn.execute(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES ('claude', 'mb-1', 'wt', 'stop', 't-multi-hs-hd', 'claude:sess-b1', 'applied', 'my-api:dev', ?, ?)
                """,
                (NOW - 10, NOW - 10),
            )

            # Case 2: Active hook_delivery for session A2 + newer closed harness_session B2 on same task
            conn.execute(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES ('claude', 'mb-2', 'wt', 'heartbeat_active', 't-multi-hd-hs', 'sess-a2', 'applied', 'my-api:dev', ?, ?)
                """,
                (NOW - 60, NOW - 60),
            )
            conn.execute(
                """
                INSERT INTO harness_session (
                  session_key, task_id, harness, external_session_id, state, started_at, last_seen_at, ended_at
                ) VALUES ('claude:sess-b2', 't-multi-hd-hs', 'claude', 'sess-b2', 'completed', ?, ?, ?)
                """,
                (NOW - 120, NOW - 10, NOW - 10),
            )

            # Case 3: Active hook_delivery for session A3 + newer stop hook_delivery for session B3 on same task
            conn.executemany(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES (?, ?, 'wt', ?, 't-multi-hd-hd', ?, 'applied', 'my-api:dev', ?, ?)
                """,
                [
                    ("claude", "mb-3", "heartbeat_active", "claude:sess-a3", NOW - 50, NOW - 50),
                    ("claude", "mb-4", "stop", "claude:sess-b3", NOW - 10, NOW - 10),
                ],
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        for live_id, expected_sid in (
            ("t-multi-hs-hd", "sess-a1"),
            ("t-multi-hd-hs", "sess-a2"),
            ("t-multi-hd-hd", "sess-a3"),
        ):
            with self.subTest(task=live_id):
                self.assertEqual(tasks[live_id]["live_state"], "live")
                self.assertEqual(tasks[live_id]["stall_reason"], "none")
                self.assertIn(expected_sid, tasks[live_id]["live_worker"])

    def test_codex_repro_c_and_d_rejected_and_ignored_hook_deliveries_never_live(self) -> None:
        self.add_task("t-rejected", "running")
        self.add_task("t-ignored-stale", "running")
        self.add_task("t-noop", "running")

        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.executemany(
                """
                INSERT INTO hook_delivery (
                  harness, dedupe_key, raw_event, canonical_event, task_id,
                  external_session_id, status, detail_code, occurred_at, seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'my-api:dev', ?, ?)
                """,
                [
                    # Repro (c): rejected
                    ("claude", "r1", "wt", "heartbeat_active", "t-rejected", "claude:rej", "rejected", NOW - 10, NOW - 10),
                    # Repro (d): ignored_stale_run
                    ("claude", "r2", "wt", "heartbeat_active", "t-ignored-stale", "claude:ign", "ignored_stale_run", NOW - 10, NOW - 10),
                    # Also noop must never count as live
                    ("claude", "r3", "wt", "heartbeat_active", "t-noop", "claude:noop", "noop", NOW - 10, NOW - 10),
                ],
            )
            conn.commit()

        tasks = self.task_map(self.sense())
        for tid in ("t-rejected", "t-ignored-stale", "t-noop"):
            with self.subTest(task=tid):
                self.assertNotEqual(tasks[tid]["live_state"], "live")
                self.assertEqual(tasks[tid]["live_state"], "stalled")

    def test_graceful_fallback_when_tables_or_columns_missing_and_custom_ignored_status(self) -> None:
        # Case 1: older DB with neither harness_session nor hook_delivery tables
        old_db = self.tmp_path / "old_tasks.sqlite3"
        sync_cli.ensure_tasks_db(old_db)
        with sync_cli.connect_tasks_db(old_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('old-1', 'my-api', 'Old task', 'running', 'harness', 1, 'next', 'add', ?, ?, '', 0, 'idle', 2, 1.0, 0, 0)
                """,
                (NOW - 1800, NOW + 86400),
            )
            conn.commit()

        ps_file = self.tmp_path / "empty_ps.txt"
        ps_file.write_text("scope: local\n", encoding="utf-8")
        args = sense_cli.build_parser().parse_args(
            [
                "--db",
                str(old_db),
                "--hub-db",
                str(self.hub_db),
                "--config",
                str(EXAMPLE_TOML),
                "--ps-file",
                str(ps_file),
                "--now",
                str(NOW),
                "--no-nudge",
                "--no-sync",
                "--no-gh",
                "--lock-file",
                "none",
            ]
        )
        res = sense_cli.run_sense(args, config=self.cfg)
        self.assertEqual(self.task_map(res)["old-1"]["live_state"], "stalled")

        # Case 2: custom fixture hook_delivery schema with explicit `id` column and status='ignored'
        with sqlite3.connect(str(old_db)) as conn:
            conn.execute(
                """
                CREATE TABLE hook_delivery (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  harness TEXT NOT NULL,
                  canonical_event TEXT NOT NULL,
                  task_id TEXT,
                  external_session_id TEXT,
                  status TEXT NOT NULL,
                  occurred_at INTEGER NOT NULL
                )
                """
            )
            conn.execute(
                """
                INSERT INTO hook_delivery (harness, canonical_event, task_id, external_session_id, status, occurred_at)
                VALUES ('claude', 'heartbeat_active', 'old-1', 's-ign', 'ignored', ?)
                """,
                (NOW - 5,),
            )
            conn.commit()
        res_ign = sense_cli.run_sense(args, config=self.cfg)
        self.assertEqual(self.task_map(res_ign)["old-1"]["live_state"], "stalled")


if __name__ == "__main__":
    unittest.main()
