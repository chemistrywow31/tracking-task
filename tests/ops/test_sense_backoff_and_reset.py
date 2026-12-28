"""Deterministic tests for `tt sense` stepped backoff, cap visibility, auto-reset, H1/H2/H5 & legacy DB upgrade."""

from __future__ import annotations

import dataclasses
import importlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hook_ping = importlib.import_module("tt.ops.hook_ping")
hub_store = importlib.import_module("tt.hub.store")
mcp_server = importlib.import_module("tt.hub.mcp_server")
migrate_mod = importlib.import_module("tt.migrate")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")

T0 = 1_800_000_000
BASE_CD = 30 * 60


class SenseBackoffAndResetTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-backoff-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.tasks_db = self.root / "tasks.sqlite3"
        self.hub_db = self.root / "hub.sqlite3"
        self.alerts_dir = self.root / "alerts"
        self.ps_file = self.root / "runner_ps.txt"
        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)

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
                ) VALUES ('api-stall-1', 'my-api', 'Implement cursor paging', 'running', 'harness', 1, 'finish', 'add',
                          ?, ?, 'complexity=C1|stage=dev', 0, 'active', 1, 1.0, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()

    def sense(self, now: int, *, cfg=None, extra_args: list[str] | None = None) -> dict:
        argv = [
            "--db", str(self.tasks_db),
            "--hub-db", str(self.hub_db),
            "--config", str(EXAMPLE_TOML),
            "--ps-file", str(self.ps_file),
            "--alerts-dir", str(self.alerts_dir),
            "--lock-file", "none",
            "--no-sync",
            "--no-gh",
            "--now", str(now),
            *(extra_args or []),
        ]
        args = sense_cli.build_parser().parse_args(argv)
        return sense_cli.run_sense(args, config=cfg or self.cfg)

    def inbox(self, bot: str) -> list[dict]:
        return hub_store.mail_inbox(self.hub_db, to_agent=bot, status="all", limit=100, config=self.cfg)

    def test_backoff_math_doubles_and_caps(self) -> None:
        self.assertEqual(hub_store.nudge_backoff_sec(1800, 0), 0)
        self.assertEqual(
            [hub_store.nudge_backoff_sec(1800, n, multiplier=2.0, max_cooldown_sec=28800) for n in range(1, 7)],
            [1800, 3600, 7200, 14400, 28800, 28800],
        )
        self.assertEqual(
            [hub_store.nudge_backoff_sec(1800, n, multiplier=1.0, max_cooldown_sec=28800) for n in range(1, 4)],
            [1800, 1800, 1800],
        )

    def test_stepped_backoff_cap_final_notice_and_status_visibility(self) -> None:
        cfg = dataclasses.replace(
            self.cfg,
            sense=dataclasses.replace(
                self.cfg.sense,
                max_nudges=4,
                stop_after_escalation=False,
                nudge_backoff_multiplier=2.0,
                nudge_max_cooldown_min=480.0,
            ),
        )
        r1 = self.sense(T0, cfg=cfg)
        n1 = r1["nudges"][0]
        self.assertEqual((n1["action"], n1["nudge_count"], n1["capped"], n1["next_backoff_sec"]), ("nudged", 1, False, 1800))
        self.assertEqual(r1["tasks"][0]["nudge_state"]["status"], "backoff")
        self.assertEqual(r1["tasks"][0]["nudge_state"]["backoff_sec"], 1800)

        r1_wait = self.sense(T0 + 1799, cfg=cfg)
        self.assertEqual(r1_wait["nudges"][0]["action"], "cooldown_skipped")
        self.assertEqual(r1_wait["nudges"][0]["backoff_sec"], 1800)
        self.assertEqual(r1_wait["nudges"][0]["remaining_sec"], 1)

        t2 = T0 + BASE_CD
        r2 = self.sense(t2, cfg=cfg)
        self.assertEqual((r2["nudges"][0]["action"], r2["nudges"][0]["nudge_count"], r2["nudges"][0]["next_backoff_sec"]), ("nudged", 2, 3600))

        r2_wait = self.sense(t2 + BASE_CD, cfg=cfg)
        self.assertEqual(r2_wait["nudges"][0]["action"], "cooldown_skipped")
        self.assertEqual(r2_wait["nudges"][0]["backoff_sec"], 3600)
        self.assertEqual(r2_wait["nudges"][0]["remaining_sec"], 1800)

        t3 = t2 + 2 * BASE_CD
        r3 = self.sense(t3, cfg=cfg)
        self.assertEqual((r3["nudges"][0]["action"], r3["nudges"][0]["nudge_count"], r3["nudges"][0]["next_backoff_sec"]), ("nudged", 3, 7200))

        r3_wait = self.sense(t3 + 2 * BASE_CD, cfg=cfg)
        self.assertEqual(r3_wait["nudges"][0]["action"], "cooldown_skipped")
        self.assertEqual(r3_wait["nudges"][0]["backoff_sec"], 7200)

        t4 = t3 + 4 * BASE_CD
        r4 = self.sense(t4, cfg=cfg)
        n4 = r4["nudges"][0]
        self.assertEqual((n4["action"], n4["nudge_count"], n4["capped"], n4["next_backoff_sec"]), ("nudged", 4, True, 0))
        self.assertIsNone(n4["next_nudge_at"])
        self.assertEqual(r4["tasks"][0]["nudge_state"]["status"], "capped")
        self.assertTrue(r4["tasks"][0]["nudge_state"]["capped"])
        msgs = self.inbox("bot:ApiLead")
        self.assertEqual(len(msgs), 4)
        self.assertIn("reached automated nudge limit (4)", msgs[0]["body"])

        r5 = self.sense(t4 + 86400, cfg=cfg)
        self.assertEqual(r5["nudges"][0]["action"], "escalated_capped")
        self.assertTrue(r5["nudges"][0]["capped"])
        self.assertEqual(len(self.inbox("bot:ApiLead")), 4)

        r_no_nudge = self.sense(t4 + 86400, cfg=cfg, extra_args=["--no-nudge"])
        self.assertEqual(r_no_nudge["nudges"], [])
        self.assertEqual(r_no_nudge["tasks"][0]["nudge_state"]["status"], "capped")
        self.assertEqual(len(self.inbox("bot:ApiLead")), 4)

        snap = mcp_server.sense_status_snapshot(str(self.hub_db), str(self.tasks_db), config=cfg)
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["tasks"][0]["nudge_state"]["status"], "capped")
        self.assertEqual(snap["tasks"][0]["nudge_state"]["nudge_count"], 4)

        out = io.StringIO()
        with redirect_stdout(out):
            rc = sense_cli.main(
                [
                    "--db", str(self.tasks_db),
                    "--hub-db", str(self.hub_db),
                    "--config", str(EXAMPLE_TOML),
                    "--ps-file", str(self.ps_file),
                    "--alerts-dir", str(self.alerts_dir),
                    "--lock-file", "none",
                    "--no-sync",
                    "--no-gh",
                    "--no-nudge",
                    "--now", str(t4 + 86400),
                ]
            )
        self.assertEqual(rc, 0)
        self.assertIn("(capped)", out.getvalue())

    def test_h1_no_false_reset_on_owner_at_home_inferred_heartbeat_or_pending_ci(self) -> None:
        migrate_mod.ensure_ai_native(self.tasks_db)
        # Configure a coordinator-owned ops task to test owner_at_home stall_hold directly, plus api-stall-1.
        cfg = dataclasses.replace(
            self.cfg,
            coordinator_bots=("bot:Architect",),
            projects={
                **self.cfg.projects,
                "ops": cfg_mod.ProjectConfig(slug="ops", owner_bot="bot:Architect"),
            },
        )
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('ops-1', 'ops', 'Review ops checklist', 'running', 'harness', 1, 'review', 'add',
                          ?, ?, 'complexity=C1|stage=dev', 0, 'active', 1, 2.0, 0, 0)
                """,
                (T0 - 1800, T0 + 86400),
            )
            conn.commit()

        # Reach cap (2 nudges) on both tasks
        self.sense(T0, cfg=cfg)
        self.sense(T0 + BASE_CD, cfg=cfg)
        capped = self.sense(T0 + 2 * BASE_CD, cfg=cfg)
        self.assertEqual({n["task_id"]: n["action"] for n in capped["nudges"]}, {"api-stall-1": "escalated_capped", "ops-1": "escalated_capped"})

        # (a) Coordinator reads mail in home folder -> stall_hold='owner_at_home' writes live_seen=now,
        #     then goes idle. Must NOT clear ops-1 cap!
        self.ps_file.write_text(
            "Architect · Bots (folder) · host=local · active 1m · home of bot Architect\n"
            "  agent claude working, 1m\n"
            "scope: local\n",
            encoding="utf-8",
        )
        t_hold = T0 + 2 * BASE_CD + 60
        r_hold = self.sense(t_hold, cfg=cfg)
        by_id = {t["id"]: t for t in r_hold["tasks"]}
        self.assertEqual(by_id["ops-1"]["stall_hold"], "owner_at_home")
        self.assertEqual(by_id["ops-1"]["live_seen"], t_hold)

        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        r_after_hold = self.sense(t_hold + 3600, cfg=cfg)
        ops_nudges = [n for n in r_after_hold["nudges"] if n["task_id"] == "ops-1"]
        self.assertEqual([(n["action"], n["nudge_count"]) for n in ops_nudges], [("escalated_capped", 2)])

        # (b1) Project-level inferred hook_ping heartbeat WITHOUT task_id must NOT clear api-stall-1 cap
        t_inf = t_hold + 3700
        res_ping = hook_ping.record_heartbeat(
            db_path=str(self.tasks_db),
            cwd=str(self.root),
            runtime="claude",
            event="tool_use",
            session_id="unrelated-sess-1",
            project="my-api",
            task_id=None,
            now=t_inf,
        )
        self.assertEqual(res_ping["action"], "written")
        self.sense(t_inf + 30, cfg=cfg)  # seen while inferred session active
        # Once inferred session expires past TTL, api-stall-1 MUST remain capped at 2 (never restart at #1)
        r_after_inf = self.sense(t_inf + 3600, cfg=cfg)
        api_nudges = [n for n in r_after_inf["nudges"] if n["task_id"] == "api-stall-1"]
        self.assertEqual([(n["action"], n["nudge_count"]) for n in api_nudges], [("escalated_capped", 2)])

        # (b2) Plain pr_ci == "pending" (no bound worker) must NOT clear api-stall-1 cap
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                "UPDATE task SET handoff_ref = 'complexity=C1|stage=dev|pr=42' WHERE id = 'api-stall-1'"
            )
            conn.commit()
        gh_file = self.root / "gh_fixture.json"
        gh_file.write_text(
            json.dumps({"acme-dev/my-api#42": {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [{"status": "IN_PROGRESS"}]}}),
            encoding="utf-8",
        )
        t_ci = t_inf + 7200
        args_ci = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
                "--ps-file", str(self.ps_file), "--gh-fixture-file", str(gh_file),
                "--alerts-dir", str(self.alerts_dir), "--lock-file", "none", "--no-sync", "--now", str(t_ci),
            ]
        )
        r_ci = sense_cli.run_sense(args_ci, config=cfg)
        self.assertEqual({t["id"]: t["live_state"] for t in r_ci["tasks"]}["api-stall-1"], "live")
        # CI finishes (pass) with still no worker -> task returns to stalled and MUST still be capped at 2
        gh_file.write_text(
            json.dumps({"acme-dev/my-api#42": {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}]}}),
            encoding="utf-8",
        )
        args_ci.now = t_ci + 3600
        r_after_ci = sense_cli.run_sense(args_ci, config=cfg)
        api_after_ci = [n for n in r_after_ci["nudges"] if n["task_id"] == "api-stall-1"]
        self.assertEqual([(n["action"], n["nudge_count"]) for n in api_after_ci], [("escalated_capped", 2)])
        self.assertEqual(len(self.inbox("bot:ApiLead")), 2)

        # (c) Explicit task-bound hook_ping heartbeat (WITH task_id='api-stall-1') DOES reset cap
        t_exp = t_ci + 7200
        hook_ping.record_heartbeat(
            db_path=str(self.tasks_db),
            cwd=str(self.root),
            runtime="claude",
            event="tool_use",
            session_id="explicit-sess-2",
            project="my-api",
            task_id="api-stall-1",
            now=t_exp,
        )
        self.sense(t_exp + 30, cfg=cfg)
        r_after_exp = self.sense(t_exp + 3600, cfg=cfg)
        api_after_exp = [n for n in r_after_exp["nudges"] if n["task_id"] == "api-stall-1"]
        self.assertEqual([(n["action"], n["nudge_count"]) for n in api_after_exp], [("nudged", 1)])

    def test_r2_no_false_reset_on_merge_conflict_pending_project_worker_dispatcher_and_zero_last_at(self) -> None:
        # 1) merge_conflict capped task seeing pr_ci == "pending" must stay capped (never reset to #1)
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                "UPDATE task SET handoff_ref = 'complexity=C1|stage=dev|pr=77' WHERE id = 'api-stall-1'"
            )
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('disp-1', 'my-web-app', 'Dispatch triage item', 'running', 'harness', 1, 'triage', 'add',
                          ?, ?, 'complexity=C1|stage=dispatch', 0, 'active', 1, 2.0, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()

        gh_file = self.root / "gh_mc.json"
        gh_file.write_text(
            json.dumps({"acme-dev/my-api#77": {"state": "OPEN", "mergeable": "CONFLICTING", "statusCheckRollup": []}}),
            encoding="utf-8",
        )

        def sense_with_gh(now: int) -> dict:
            args = sense_cli.build_parser().parse_args(
                [
                    "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
                    "--ps-file", str(self.ps_file), "--gh-fixture-file", str(gh_file),
                    "--alerts-dir", str(self.alerts_dir), "--lock-file", "none", "--no-sync", "--now", str(now),
                ]
            )
            return sense_cli.run_sense(args, config=self.cfg)

        sense_with_gh(T0)
        sense_with_gh(T0 + BASE_CD)
        r_cap = sense_with_gh(T0 + 2 * BASE_CD)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["stall_reason"]) for n in r_cap["nudges"]},
            {
                "api-stall-1": ("escalated_capped", "merge_conflict"),
                "disp-1": ("escalated_capped", "no_active_worker"),
            },
        )

        # Transient pr_ci == "pending" on api-stall-1 must NOT clear merge_conflict cap
        gh_file.write_text(
            json.dumps({"acme-dev/my-api#77": {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [{"status": "IN_PROGRESS"}]}}),
            encoding="utf-8",
        )
        sense_with_gh(T0 + 2 * BASE_CD + 60)
        gh_file.write_text(
            json.dumps({"acme-dev/my-api#77": {"state": "OPEN", "mergeable": "CONFLICTING", "statusCheckRollup": []}}),
            encoding="utf-8",
        )
        r_after_pend = sense_with_gh(T0 + 4 * BASE_CD)
        api_n = [n for n in r_after_pend["nudges"] if n["task_id"] == "api-stall-1"]
        self.assertEqual([(n["action"], n["nudge_count"]) for n in api_n], [("escalated_capped", 2)])

        # 2) Same-project-only worker (no task_id/PR/item binding) AND unbound dispatcher working in home folder
        #    must NOT clear caps on api-stall-1 or disp-1
        self.ps_file.write_text(
            "unrelated-wt · my-api · host=local · active 1m\n"
            "  branch feat/unrelated-work\n"
            "  agent claude working, 1m\n"
            "Coordinator · Bots (folder) · host=local · active 1m · home of bot Coordinator\n"
            "  agent claude working, 1m\n"
            "scope: local\n",
            encoding="utf-8",
        )
        r_proj_only = sense_with_gh(T0 + 4 * BASE_CD + 60)
        by_id = {t["id"]: t for t in r_proj_only["tasks"]}
        self.assertEqual(by_id["api-stall-1"]["live_state"], "live")
        self.assertEqual(by_id["disp-1"]["live_state"], "live")

        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        r_after_unbound = sense_with_gh(T0 + 7 * BASE_CD)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_after_unbound["nudges"]},
            {
                "api-stall-1": ("escalated_capped", 2),
                "disp-1": ("escalated_capped", 2),
            },
        )

        # 3) Baselined row with task_last_at == 0 advancing to last_at > 0 MUST trigger progress_advanced reset
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET last_at = 0 WHERE id = 'disp-1'")
            conn.commit()
        with hub_store.connect_hub(self.hub_db, config=self.cfg) as hconn:
            hconn.execute(
                "UPDATE nudge_cooldown SET task_state = 'running', task_stage = 'dispatch', task_last_at = 0 "
                "WHERE nudge_key = 'disp-1:no_active_worker'"
            )
            hconn.commit()
        t_zero_prog = T0 + 8 * BASE_CD
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET last_at = ? WHERE id = 'disp-1'", (t_zero_prog,))
            conn.commit()
        r_zero_reset = sense_with_gh(t_zero_prog + 3600)
        disp_n = [n for n in r_zero_reset["nudges"] if n["task_id"] == "disp-1"]
        self.assertEqual([(n["action"], n["nudge_count"]) for n in disp_n], [("nudged", 1)])

    def test_r3_shared_review_unbound_preserves_cap_and_explicit_headless_not_shadowed(self) -> None:
        migrate_mod.ensure_ai_native(self.tasks_db)

        # Test A: two same-project review tasks sharing item=42, both capped.
        # An unrelated same-project review worker with no task_id/PR/item binding must NOT clear either cap.
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                "UPDATE task SET state = 'review', handoff_ref = 'complexity=C1|stage=review|item=42' "
                "WHERE id = 'api-stall-1'"
            )
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('api-rev-2', 'my-api', 'Second review slice', 'review', 'harness', 1, 'review', 'add',
                          ?, ?, 'complexity=C1|stage=review|item=42', 0, 'active', 2, 2.0, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()

        self.sense(T0)
        self.sense(T0 + BASE_CD)
        r_capped = self.sense(T0 + 2 * BASE_CD)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_capped["nudges"]},
            {
                "api-stall-1": ("escalated_capped", 2),
                "api-rev-2": ("escalated_capped", 2),
            },
        )

        # Unbound same-project review worker (matches task 1 by project fallback & triggers shared_review_worker on task 2)
        self.ps_file.write_text(
            "unrelated-review · my-api · host=local · active 1m\n"
            "  branch feat/other-pr\n"
            "  agent claude working, 1m\n"
            "scope: local\n",
            encoding="utf-8",
        )
        t_rev = T0 + 2 * BASE_CD + 60
        r_with_rev = self.sense(t_rev)
        by_id = {t["id"]: t for t in r_with_rev["tasks"]}
        self.assertEqual(by_id["api-stall-1"]["live_state"], "live")
        self.assertEqual(by_id["api-rev-2"]["live_state"], "live")

        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        r_after_rev = self.sense(t_rev + 3600)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_after_rev["nudges"]},
            {
                "api-stall-1": ("escalated_capped", 2),
                "api-rev-2": ("escalated_capped", 2),
            },
        )

        # Test B: capped task with BOTH an unbound same-project worker AND an explicit task_id headless_signal
        # must NOT let the unbound matched_worker shadow the explicit headless_signal -> resets cooldown cleanly.
        t_both = t_rev + 3700
        self.ps_file.write_text(
            "unrelated-review · my-api · host=local · active 1m\n"
            "  branch feat/other-pr\n"
            "  agent claude working, 1m\n"
            "scope: local\n",
            encoding="utf-8",
        )
        res_hb = hook_ping.record_heartbeat(
            db_path=str(self.tasks_db),
            cwd=str(self.root),
            runtime="claude",
            event="tool_use",
            session_id="explicit-rev-sess",
            project="my-api",
            task_id="api-stall-1",
            now=t_both,
        )
        self.assertEqual(res_hb["action"], "written")
        self.sense(t_both + 30)

        # Once worker leaves and heartbeat TTL expires, api-stall-1 starts fresh at nudge #1 while api-rev-2 stays capped
        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        r_after_both = self.sense(t_both + 3600)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_after_both["nudges"]},
            {
                "api-stall-1": ("nudged", 1),
                "api-rev-2": ("escalated_capped", 2),
            },
        )

    def test_r4_cross_project_pr_num_does_not_clear_capped_sibling(self) -> None:
        # Test A: Cross-project shared item=42 (API PR #11 capped + unbound dev, Web PR #99 +
        # project-fallback reviewer running Web PR #11) must NOT clear API PR #11 cap via pr_num collision.
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                "UPDATE task SET state = 'review', handoff_ref = 'complexity=C1|stage=review|item=42|pr=11' "
                "WHERE id = 'api-stall-1'"
            )
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('web-rev-1', 'my-web-app', 'Web PR 99', 'review', 'harness', 1, 'review', 'add',
                          ?, ?, 'complexity=C1|stage=review|item=42|pr=99', 0, 'active', 2, 2.0, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()

        # Direct normalized-project pr_num check on helper (including project alias normalization)
        self.assertFalse(
            sense_cli._worker_explicitly_bound_to_task(
                {"worktree": "web-rev-pr11", "project": "my-web-app", "pr_num": 11, "last_asked": ""},
                {"id": "api-stall-1", "project": "my-api"},
                {"item": "42", "pr": "11"},
                config=self.cfg,
            )
        )
        self.assertTrue(
            sense_cli._worker_explicitly_bound_to_task(
                {"worktree": "api-rev-pr11", "project": "api", "pr_num": 11, "last_asked": ""},
                {"id": "api-stall-1", "project": "my-api"},
                {"item": "42", "pr": "11"},
                config=self.cfg,
            )
        )

        # Cap both tasks (nudge #1 at T0, #2 + escalation at T0 + BASE_CD, capped at T0 + 2 * BASE_CD)
        self.sense(T0)
        self.sense(T0 + BASE_CD)
        r_cap = self.sense(T0 + 2 * BASE_CD)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_cap["nudges"]},
            {
                "api-stall-1": ("escalated_capped", 2),
                "web-rev-1": ("escalated_capped", 2),
            },
        )

        # API has an unbound dev worker; Web has a project-fallback reviewer on Web PR #11 (no item:42).
        # Web PR #11 joins review_item_workers['42'] via web-rev-1, but must NOT clear API PR #11 cap.
        t_cross = T0 + 2 * BASE_CD + 60
        self.ps_file.write_text(
            "unrelated-dev · my-api · host=local · active 1m\n"
            "  branch feat/other-work\n"
            "  agent claude working, 1m\n"
            "web-rev-pr11 · my-web-app · host=local · active 1m\n"
            "  branch feat/web-pr-11\n"
            "  agent codex working, 1m\n"
            "scope: local\n",
            encoding="utf-8",
        )
        r_cross = self.sense(t_cross)
        by_id = {t["id"]: t for t in r_cross["tasks"]}
        self.assertEqual(by_id["api-stall-1"]["live_worker"], "web-rev-pr11")

        self.ps_file.write_text("scope: local\n", encoding="utf-8")
        r_after = self.sense(t_cross + 3600)
        self.assertEqual(
            {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_after["nudges"]},
            {
                "api-stall-1": ("escalated_capped", 2),
                "web-rev-1": ("escalated_capped", 2),
            },
        )

    def test_r4_shared_review_candidates_binding_order_independent(self) -> None:
        # Test B: Two shared reviewers on item=42 (PR #11 without item:42, PR #22 explicitly mentioning item:42).
        # Forward and reverse input orders must yield the exact same reset result on sibling PR #33.
        rev_pr11 = (
            "api-rev-pr11 · my-api · host=local · active 1m\n"
            "  branch feat/pr-11\n"
            "  agent codex working, 1m\n"
            "  last asked: review pr 11 diff\n"
        )
        rev_pr22 = (
            "api-rev-pr22 · my-api · host=local · active 1m\n"
            "  branch feat/pr-22\n"
            "  agent codex working, 1m\n"
            "  last asked: review item:42 changes\n"
        )

        outcomes: list[tuple[str, int]] = []
        for idx, ps_body in enumerate(
            (rev_pr11 + rev_pr22 + "scope: local\n", rev_pr22 + rev_pr11 + "scope: local\n")
        ):
            case_dir = self.root / f"order-case-{idx}"
            case_dir.mkdir(parents=True, exist_ok=True)
            tdb = case_dir / "tasks.sqlite3"
            hdb = case_dir / "hub.sqlite3"
            adir = case_dir / "alerts"
            psf = case_dir / "runner_ps.txt"
            psf.write_text("scope: local\n", encoding="utf-8")
            sync_cli.ensure_tasks_db(tdb)
            with sync_cli.connect_tasks_db(tdb) as conn:
                for tid, pr_num, prio in (("api-pr11", 11, 1), ("api-pr22", 22, 2), ("api-pr33", 33, 3)):
                    conn.execute(
                        """
                        INSERT INTO task (
                          id, project, title, state, driver, rev, next_action, last_action,
                          last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                        ) VALUES (?, 'my-api', ?, 'review', 'harness', 1, 'review', 'add',
                                  ?, ?, ?, 0, 'active', ?, ?, 0, 0)
                        """,
                        (
                            tid,
                            f"Review PR {pr_num}",
                            T0 - 3600,
                            T0 + 86400,
                            f"complexity=C1|stage=review|item=42|pr={pr_num}",
                            prio,
                            float(prio),
                        ),
                    )
                conn.commit()

            def _run(now_ts: int, *, _tdb=tdb, _hdb=hdb, _adir=adir, _psf=psf) -> dict:
                argv = [
                    "--db", str(_tdb),
                    "--hub-db", str(_hdb),
                    "--config", str(EXAMPLE_TOML),
                    "--ps-file", str(_psf),
                    "--alerts-dir", str(_adir),
                    "--lock-file", "none",
                    "--no-sync",
                    "--no-gh",
                    "--now", str(now_ts),
                ]
                return sense_cli.run_sense(sense_cli.build_parser().parse_args(argv), config=self.cfg)

            # Cap all 3 sibling review tasks
            _run(T0)
            _run(T0 + BASE_CD)
            r_cap = _run(T0 + 2 * BASE_CD)
            self.assertEqual(
                {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_cap["nudges"]},
                {
                    "api-pr11": ("escalated_capped", 2),
                    "api-pr22": ("escalated_capped", 2),
                    "api-pr33": ("escalated_capped", 2),
                },
            )

            # Both reviewers appear in forward or reverse order -> api-pr33 must reset in both orders
            t_active = T0 + 2 * BASE_CD + 60
            psf.write_text(ps_body, encoding="utf-8")
            _run(t_active)

            psf.write_text("scope: local\n", encoding="utf-8")
            r_after = _run(t_active + 3600)
            by_tid = {n["task_id"]: (n["action"], n["nudge_count"]) for n in r_after["nudges"]}
            outcomes.append(by_tid["api-pr33"])

        self.assertEqual(outcomes[0], outcomes[1])
        self.assertEqual(outcomes[0], ("nudged", 1))

    def test_auto_reset_on_stage_empty_to_value_progress_state_and_manual_close(self) -> None:
        # Start with empty stage ('complexity=C1') so we also verify "" -> "test" stage transition resets cap
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET handoff_ref = 'complexity=C1' WHERE id = 'api-stall-1'")
            conn.commit()

        self.sense(T0)
        self.sense(T0 + BASE_CD)
        self.assertEqual(self.sense(T0 + 2 * BASE_CD)["nudges"][0]["action"], "escalated_capped")
        self.assertEqual(self.sense(T0 + 3 * BASE_CD)["nudges"][0]["action"], "escalated_capped")

        # 1) Empty stage -> 'test' resets count to #1
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET handoff_ref = 'complexity=C1|stage=test' WHERE id = 'api-stall-1'")
            conn.commit()
        r_stage = self.sense(T0 + 4 * BASE_CD)
        self.assertEqual((r_stage["nudges"][0]["action"], r_stage["nudges"][0]["nudge_count"]), ("nudged", 1))

        self.sense(T0 + 5 * BASE_CD)
        self.assertEqual(self.sense(T0 + 6 * BASE_CD)["nudges"][0]["action"], "escalated_capped")

        # 2) Substantive progress (last_at advances) resets count once task stalls again
        t_prog = T0 + 7 * BASE_CD
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET last_at = ? WHERE id = 'api-stall-1'", (t_prog,))
            conn.commit()
        r_prog = self.sense(t_prog + 3600)
        self.assertEqual((r_prog["nudges"][0]["action"], r_prog["nudges"][0]["nudge_count"]), ("nudged", 1))

        t_cap2 = t_prog + 3600 + BASE_CD
        self.sense(t_cap2)
        self.assertEqual(self.sense(t_cap2 + BASE_CD)["nudges"][0]["action"], "escalated_capped")

        # 3) State change (running -> review) resets count to #1
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET state = 'review' WHERE id = 'api-stall-1'")
            conn.commit()
        r_state = self.sense(t_cap2 + 2 * BASE_CD)
        self.assertEqual((r_state["nudges"][0]["action"], r_state["nudges"][0]["nudge_count"]), ("nudged", 1))

        # 4) Manual close (state='closed') cleans up stale nudge_cooldown row on next sense
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET state = 'closed' WHERE id = 'api-stall-1'")
            conn.commit()
        self.sense(t_cap2 + 3 * BASE_CD)
        with sqlite3.connect(str(self.hub_db)) as hconn:
            rows = hconn.execute("SELECT nudge_key FROM nudge_cooldown").fetchall()
        self.assertEqual(rows, [])

    def test_h2_readonly_0444_legacy_4col_hub_db_and_writable_upgrade_backfill(self) -> None:
        # Start with empty stage so we also verify baseline backfill enables "" -> "test" reset
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET handoff_ref = 'complexity=C1' WHERE id = 'api-stall-1'")
            conn.commit()

        conn = sqlite3.connect(str(self.hub_db))
        conn.executescript(
            """
            CREATE TABLE decisions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, topic TEXT NOT NULL,
              decision TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
              status TEXT NOT NULL DEFAULT 'active', supersedes_id TEXT, cloud_sync INTEGER NOT NULL DEFAULT 0,
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE mailbox (id TEXT PRIMARY KEY, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL,
              subject TEXT NOT NULL, body TEXT NOT NULL, thread_ref TEXT, task_id TEXT, contract_path TEXT,
              scope TEXT NOT NULL DEFAULT 'global', priority TEXT NOT NULL DEFAULT 'normal',
              status TEXT NOT NULL DEFAULT 'pending', delivery_state TEXT NOT NULL DEFAULT 'queued',
              delivery_attempts INTEGER NOT NULL DEFAULT 0, last_delivery_error TEXT, claimed_by TEXT,
              receipt_note TEXT, dedupe_key TEXT, created_at INTEGER NOT NULL, claimed_at INTEGER, acked_at INTEGER);
            CREATE TABLE sense_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE nudge_cooldown (
              nudge_key TEXT PRIMARY KEY,
              last_nudged_at INTEGER NOT NULL,
              nudge_count INTEGER NOT NULL DEFAULT 1,
              escalated_gg INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE auto_dispatch_log (id INTEGER PRIMARY KEY AUTOINCREMENT, dispatched_at INTEGER NOT NULL,
              project TEXT NOT NULL, task_id TEXT NOT NULL, reason TEXT NOT NULL);
            CREATE TABLE dispatch_skip_log (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
              project TEXT NOT NULL, reason TEXT NOT NULL, blockers TEXT NOT NULL DEFAULT '',
              blocker_kind TEXT NOT NULL DEFAULT '', is_head INTEGER NOT NULL DEFAULT 0,
              source TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER);
            """
        )
        conn.execute(
            "INSERT INTO nudge_cooldown (nudge_key, last_nudged_at, nudge_count, escalated_gg) VALUES (?, ?, 2, 1)",
            ("api-stall-1:no_active_worker", T0 - 300),
        )
        conn.commit()
        conn.close()

        # Make legacy DB strictly read-only (0444): neither MCP nor --dry-run may run DDL or raise OperationalError
        os.chmod(self.hub_db, 0o444)
        self.addCleanup(lambda: os.chmod(self.hub_db, 0o600) if self.hub_db.exists() else None)

        snap_ro = mcp_server.sense_status_snapshot(str(self.hub_db), str(self.tasks_db), config=self.cfg)
        self.assertTrue(snap_ro["ok"])
        dry_ro = self.sense(T0 + 3600, extra_args=["--dry-run"])
        self.assertTrue(dry_ro["ok"])
        self.assertEqual(dry_ro["tasks"][0]["nudge_state"]["status"], "capped")

        with sqlite3.connect(f"file:{self.hub_db}?mode=ro", uri=True) as ro_conn:
            cols_ro = {r[1] for r in ro_conn.execute("PRAGMA table_info(nudge_cooldown)").fetchall()}
        self.assertEqual(cols_ro, {"nudge_key", "last_nudged_at", "nudge_count", "escalated_gg"})

        # Restore write permissions: tt-sense upgrades seamlessly (no dead next_nudge_at column),
        # preserves capped state, backfills baseline, and resets on subsequent stage change.
        os.chmod(self.hub_db, 0o600)
        res = self.sense(T0 + 3600)
        self.assertEqual(res["nudges"][0]["action"], "escalated_capped")
        self.assertEqual(res["tasks"][0]["nudge_state"]["status"], "capped")

        with sqlite3.connect(str(self.hub_db)) as vconn:
            cols = {r[1] for r in vconn.execute("PRAGMA table_info(nudge_cooldown)").fetchall()}
            row = vconn.execute(
                "SELECT task_state, task_stage, task_last_at FROM nudge_cooldown WHERE nudge_key = ?",
                ("api-stall-1:no_active_worker",),
            ).fetchone()
        self.assertEqual(cols, {"nudge_key", "last_nudged_at", "nudge_count", "escalated_gg", "task_state", "task_stage", "task_last_at"})
        self.assertEqual(tuple(row), ("running", "", T0 - 3600))

        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET handoff_ref = 'complexity=C1|stage=test' WHERE id = 'api-stall-1'")
            conn.commit()
        r_reset = self.sense(T0 + 7200)
        self.assertEqual((r_reset["nudges"][0]["action"], r_reset["nudges"][0]["nudge_count"]), ("nudged", 1))

    def test_h5_invalid_escalation_bot_isolated_and_does_not_abort_other_projects(self) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('web-stall-1', 'my-web-app', 'Fix header nav', 'running', 'harness', 1, 'finish', 'add',
                          ?, ?, 'complexity=C1', 0, 'active', 2, 2.0, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()

        bad_esc_cfg = dataclasses.replace(self.cfg, escalation_bot="bot:Lead")
        # Nudge #1 on api-stall-1 (priority 1) and web-stall-1 (priority 2)
        self.sense(T0, cfg=bad_esc_cfg)
        # Nudge #2 triggers escalation on api-stall-1 with invalid escalation_bot='bot:Lead':
        # must NOT crash, must NOT set escalated_gg=1, and must STILL process web-stall-1!
        r2 = self.sense(T0 + BASE_CD, cfg=bad_esc_cfg)
        actions = [(n["task_id"], n["action"]) for n in r2["nudges"]]
        self.assertIn(("api-stall-1", "nudged"), actions)
        self.assertIn(("api-stall-1", "invalid_escalation_recipient"), actions)
        self.assertIn(("web-stall-1", "nudged"), actions)
        api_nudged = next(n for n in r2["nudges"] if n["task_id"] == "api-stall-1" and n["action"] == "nudged")
        self.assertFalse(api_nudged["escalated"])
        self.assertIn("invalid recipient", api_nudged["escalation_error"].lower())
        with sqlite3.connect(str(self.hub_db)) as hconn:
            esc_flag = hconn.execute(
                "SELECT escalated_gg FROM nudge_cooldown WHERE nudge_key = 'api-stall-1:no_active_worker'"
            ).fetchone()[0]
        self.assertEqual(esc_flag, 0)

    def test_sense_skips_invalid_placeholder_owner_without_crashing_other_projects(self) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('unmapped-1', 'orphan-proj', 'Unmapped task', 'running', 'harness', 1, 'finish', 'add',
                          ?, ?, 'complexity=C1', 0, 'active', 0, 0.5, 0, 0)
                """,
                (T0 - 3600, T0 + 86400),
            )
            conn.commit()
        cfg = dataclasses.replace(self.cfg, default_owner_bot="bot:Lead")
        res = self.sense(T0, cfg=cfg)
        by_tid = {n["task_id"]: n for n in res["nudges"]}
        self.assertEqual(by_tid["unmapped-1"]["action"], "invalid_recipient_skipped")
        self.assertEqual(by_tid["api-stall-1"]["action"], "nudged")

    def test_legacy_hub_nudge_cols_migration_creates_single_0600_backup_idempotently(self) -> None:
        """Existing v0.4.0 Hub DB creates exactly one 0600 pre-nudge-cols backup on first upgrade."""
        hub_dir = self.root / "hub_upgrade_case"
        hub_dir.mkdir()
        legacy_hub = hub_dir / "legacy_hub.sqlite3"
        conn = sqlite3.connect(str(legacy_hub))
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(
            """
            CREATE TABLE decisions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, topic TEXT NOT NULL,
              decision TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
              status TEXT NOT NULL DEFAULT 'active', supersedes_id TEXT, cloud_sync INTEGER NOT NULL DEFAULT 0,
              created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE mailbox (id TEXT PRIMARY KEY, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL,
              subject TEXT NOT NULL, body TEXT NOT NULL, thread_ref TEXT, task_id TEXT, contract_path TEXT,
              scope TEXT NOT NULL DEFAULT 'global', priority TEXT NOT NULL DEFAULT 'normal',
              status TEXT NOT NULL DEFAULT 'pending', delivery_state TEXT NOT NULL DEFAULT 'queued',
              delivery_attempts INTEGER NOT NULL DEFAULT 0, last_delivery_error TEXT, claimed_by TEXT,
              receipt_note TEXT, dedupe_key TEXT, created_at INTEGER NOT NULL, claimed_at INTEGER, acked_at INTEGER);
            CREATE TABLE sense_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
            CREATE TABLE nudge_cooldown (
              nudge_key TEXT PRIMARY KEY,
              last_nudged_at INTEGER NOT NULL,
              nudge_count INTEGER NOT NULL DEFAULT 1,
              escalated_gg INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE auto_dispatch_log (id INTEGER PRIMARY KEY AUTOINCREMENT, dispatched_at INTEGER NOT NULL,
              project TEXT NOT NULL, task_id TEXT NOT NULL, reason TEXT NOT NULL);
            CREATE TABLE dispatch_skip_log (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
              project TEXT NOT NULL, reason TEXT NOT NULL, blockers TEXT NOT NULL DEFAULT '',
              blocker_kind TEXT NOT NULL DEFAULT '', is_head INTEGER NOT NULL DEFAULT 0,
              source TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER);
            """
        )
        conn.execute(
            "INSERT INTO nudge_cooldown (nudge_key, last_nudged_at, nudge_count, escalated_gg) VALUES (?, ?, 2, 1)",
            ("api-stall-1:no_active_worker", T0 - 300),
        )
        conn.commit()
        conn.close()

        backup_dir = hub_dir / "backup"
        self.assertFalse(backup_dir.exists())

        # First open via connect_hub upgrades schema and creates exactly one 0600 backup
        with hub_store.connect_hub(legacy_hub, config=self.cfg) as upgraded:
            cols = {r[1] for r in upgraded.execute("PRAGMA table_info(nudge_cooldown)").fetchall()}
            row = upgraded.execute(
                "SELECT nudge_key, last_nudged_at, nudge_count, escalated_gg, task_state, task_stage, task_last_at "
                "FROM nudge_cooldown WHERE nudge_key = ?",
                ("api-stall-1:no_active_worker",),
            ).fetchone()
        self.assertEqual(
            cols,
            {"nudge_key", "last_nudged_at", "nudge_count", "escalated_gg", "task_state", "task_stage", "task_last_at"},
        )
        self.assertEqual(tuple(row), ("api-stall-1:no_active_worker", T0 - 300, 2, 1, "", "", 0))

        backups = sorted(backup_dir.glob("legacy_hub.pre-nudge-cols-*.sqlite3"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].stat().st_mode & 0o777, 0o600)
        self.assertEqual(backup_dir.stat().st_mode & 0o777, 0o700)
        with sqlite3.connect(str(backups[0])) as bconn:
            bcols = {r[1] for r in bconn.execute("PRAGMA table_info(nudge_cooldown)").fetchall()}
            brow = bconn.execute(
                "SELECT nudge_key, last_nudged_at, nudge_count, escalated_gg FROM nudge_cooldown"
            ).fetchone()
        self.assertEqual(bcols, {"nudge_key", "last_nudged_at", "nudge_count", "escalated_gg"})
        self.assertEqual(tuple(brow), ("api-stall-1:no_active_worker", T0 - 300, 2, 1))

        # Second open is idempotent: zero additional backups
        with hub_store.connect_hub(legacy_hub, config=self.cfg):
            pass
        self.assertEqual(len(list(backup_dir.glob("legacy_hub.pre-nudge-cols-*.sqlite3"))), 1)

        # Fresh Hub DB created directly on v0.4.1 must never create a pre-nudge-cols backup
        fresh_hub = hub_dir / "fresh_hub.sqlite3"
        with hub_store.connect_hub(fresh_hub, config=self.cfg):
            pass
        with hub_store.connect_hub(fresh_hub, config=self.cfg):
            pass
        self.assertEqual(list(backup_dir.glob("fresh_hub.pre-nudge-cols-*.sqlite3")), [])


if __name__ == "__main__":
    unittest.main()
