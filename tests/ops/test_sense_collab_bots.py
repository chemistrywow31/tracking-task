"""Tests for passive 0-token collab bot sensing, dual-role attribution, and stall protection."""

from __future__ import annotations

import argparse
import importlib
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hub_store = importlib.import_module("tt.hub.store")
migrate_mod = importlib.import_module("tt.migrate")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")

NOW = 1_800_100_000

STUDIO_TOML = """
[defaults]
owner_bot = "bot:ProjectLead"
escalation_bot = "bot:Coordinator"
ops_project = "ops"

[projects.video-studio]
owner_bot = "bot:studio-lead"
aliases = ["vstudio", "vid"]

[projects.video-studio.collab_bots]
"bot:researcher" = "brief"
"bot:lookdev-artist" = "lookdev"
"bot:storyboard-director" = { stage = "storyboard", label = "Board" }
"bot:qc-reviewer" = { stage = "gate", label = "QC" }
"bot:audio-specialist" = { stage = "audio", label = "Audio" }

[projects.music-studio]
owner_bot = "bot:audio-specialist"
aliases = ["music"]

[projects.game-studio]
owner_bot = "bot:game-lead"
aliases = ["game"]

[projects.game-studio.collab_bots]
"bot:researcher" = { stage = "spec", label = "Lore" }
"""


def _bot_block(bot_name: str, agents: list[dict[str, str]]) -> str:
    lines = [f"{bot_name} · Bots (folder) · host=local · active 0m ago · home of bot {bot_name}"]
    for ag in agents:
        age = ag.get("age", "1m ago")
        status = ag.get("status", "working")
        runtime = ag.get("agent", "codex")
        term = ag.get("terminal_id", "")
        term_part = f" (--terminal {term})" if term else ""
        lines.append(f"  agent {runtime} {status}, {age}{term_part}")
        if ag.get("last_asked"):
            lines.append(f"    last asked: {ag['last_asked']}")
    return "\n".join(lines) + "\n\n"


class _CollabSenseSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-collab-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.cfg_path = self.root / "factory.toml"
        self.cfg_path.write_text(STUDIO_TOML, encoding="utf-8")
        self.cfg = cfg_mod.load_config(self.cfg_path)
        self.tasks_db = self.root / "tasks.sqlite3"
        self.hub_db = self.root / "hub.sqlite3"
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)
        sync_cli.ensure_tasks_db(self.tasks_db)

    def add_task(
        self,
        task_id: str,
        project: str,
        state: str = "running",
        ref: str = "",
        *,
        last_at: int | None = None,
        paused: int = 0,
    ) -> None:
        ts = NOW - 1200 if last_at is None else last_at
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'next', 'add', ?, ?, ?, 0, 'idle', 2, 1.0, ?, 0)
                """,
                (task_id, project, f"Task {task_id}", state, ts, ts + 86400, ref, paused),
            )
            conn.commit()

    def run_sense(self, ps_text: str, *, extra_args: list[str] | None = None) -> dict:
        ps_file = self.root / "ps.txt"
        ps_file.write_text(ps_text + "scope: local\n", encoding="utf-8")
        argv = [
            "--db", str(self.tasks_db),
            "--hub-db", str(self.hub_db),
            "--config", str(self.cfg_path),
            "--ps-file", str(ps_file),
            "--now", str(NOW),
            "--no-nudge",
            "--no-sync",
            "--no-gh",
            "--lock-file", "none",
        ]
        if extra_args:
            argv.extend(extra_args)
        args: argparse.Namespace = sense_cli.build_parser().parse_args(argv)
        return sense_cli.run_sense(args, config=self.cfg)


class CollabBotsSensingTests(_CollabSenseSandbox):
    def test_parse_worktree_ps_full_preserves_bot_home_agent_metadata(self) -> None:
        term_id = "orca_session_id:sess-board-c714"
        ps = _bot_block(
            "storyboard-director",
            [
                {
                    "agent": "codex",
                    "age": "2m ago",
                    "terminal_id": term_id,
                    "last_asked": "Work on item:1305 storyboard shots",
                }
            ],
        )
        _workers, bots, _remote = sense_cli.parse_worktree_ps_full(ps + "scope: local\n", config=self.cfg)
        self.assertEqual(len(bots), 1)
        b = bots[0]
        self.assertEqual(b["name"], "storyboard-director")
        self.assertEqual(b["agent"], "codex")
        self.assertEqual(b["age_text"], "2m ago")
        self.assertEqual(b["age_sec"], 120)
        self.assertEqual(b["terminal_id"], term_id)
        self.assertEqual(b["last_asked"], "Work on item:1305 storyboard shots")

    def test_exclusive_collab_single_and_multi_chat_1to1_matching(self) -> None:
        self.add_task("vid-film-a", "video-studio", "running", "stage=storyboard|item=1304")
        self.add_task("vid-film-b", "video-studio", "running", "stage=storyboard|item=1305")
        self.add_task("vid-film-c", "video-studio", "running", "stage=lookdev|item=1306")

        ps = _bot_block(
            "storyboard-director",
            [
                {
                    "agent": "codex",
                    "age": "1m ago",
                    "terminal_id": "orca_session_id:aaaa-bbbb-c714",
                    "last_asked": "Handle vid-film-a opening cut",
                },
                {
                    "agent": "codex",
                    "age": "0m ago",
                    "terminal_id": "orca_session_id:cccc-dddd-a902",
                    "last_asked": "重製分鏡item:1305 鏡頭拆解",
                },
            ],
        ) + _bot_block(
            "lookdev-artist",
            [
                {
                    "agent": "codex",
                    "age": "2m ago",
                    "terminal_id": "orca_session_id:eeee-ffff-1234",
                    "last_asked": "Clean character turnaround",
                }
            ],
        )

        summary = self.run_sense(ps)
        tasks = {t["id"]: t for t in summary["tasks"]}

        self.assertEqual(tasks["vid-film-a"]["live_state"], "live")
        self.assertEqual(tasks["vid-film-a"]["live_stage"], "storyboard")
        self.assertEqual(tasks["vid-film-a"]["live_worker"], "Board·storyboard-director#c714")

        self.assertEqual(tasks["vid-film-b"]["live_state"], "live")
        self.assertEqual(tasks["vid-film-b"]["live_stage"], "storyboard")
        self.assertEqual(tasks["vid-film-b"]["live_worker"], "Board·storyboard-director#a902")

        self.assertEqual(tasks["vid-film-c"]["live_state"], "live")
        self.assertEqual(tasks["vid-film-c"]["live_stage"], "lookdev")
        self.assertEqual(tasks["vid-film-c"]["live_worker"], "lookdev-artist")

        # Worker summary carries role="collab_bot" and optional label, with unique (project, worktree) keys
        worker_keys = [(w["project"], w["worktree"]) for w in summary["active_workers"]]
        self.assertEqual(len(worker_keys), len(set(worker_keys)))
        by_wt = {w["worktree"]: w for w in summary["active_workers"]}
        self.assertEqual(by_wt["Board·storyboard-director#c714"]["role"], "collab_bot")
        self.assertEqual(by_wt["Board·storyboard-director#c714"]["label"], "Board")
        self.assertEqual(by_wt["Board·storyboard-director#c714"]["task_id"], "vid-film-a")
        self.assertEqual(by_wt["Board·storyboard-director#a902"]["task_id"], "vid-film-b")
        self.assertEqual(by_wt["lookdev-artist"]["role"], "collab_bot")
        self.assertNotIn("label", by_wt["lookdev-artist"])

        # Public active_bots strips internal prompt/terminal fields while exposing role/stage/label
        self.assertEqual(len(summary["active_bots"]), 3)
        for bot in summary["active_bots"]:
            self.assertEqual(bot["project"], "video-studio")
            self.assertEqual(bot["role"], "collab_bot")
            self.assertNotIn("last_asked", bot)
            self.assertNotIn("terminal_id", bot)

    def test_multi_chat_without_terminal_id_gets_stable_numeric_suffixes(self) -> None:
        self.add_task("vid-1", "video-studio", "running", "stage=gate")
        self.add_task("vid-2", "video-studio", "running", "stage=gate")
        ps = _bot_block(
            "qc-reviewer",
            [
                {"agent": "codex", "age": "1m ago", "last_asked": "QC vid-1"},
                {"agent": "codex", "age": "2m ago", "last_asked": "QC vid-2"},
            ],
        )
        summary = self.run_sense(ps)
        wts = [w["worktree"] for w in summary["active_workers"]]
        self.assertEqual(wts, ["QC·qc-reviewer#1", "QC·qc-reviewer#2"])

    def test_priority3_prefers_same_stage_task_over_newer_other_stage(self) -> None:
        # Newer task is in brief, older task is in lookdev; untagged lookdev-artist must pick lookdev.
        self.add_task("vid-brief-new", "video-studio", "running", "stage=brief", last_at=NOW - 60)
        self.add_task("vid-lookdev-old", "video-studio", "running", "stage=lookdev", last_at=NOW - 600)
        ps = _bot_block("lookdev-artist", [{"agent": "codex", "age": "1m ago", "last_asked": "Polishing sheet"}])
        summary = self.run_sense(ps)
        tasks = {t["id"]: t for t in summary["tasks"]}
        self.assertEqual(tasks["vid-lookdev-old"]["live_state"], "live")
        self.assertEqual(tasks["vid-lookdev-old"]["live_stage"], "lookdev")
        self.assertNotEqual(tasks["vid-brief-new"]["live_state"], "live")

    def test_multi_project_exclusive_collab_single_attribution(self) -> None:
        # researcher is declared in video-studio (brief) and game-studio (spec).
        self.add_task("game-1", "game-studio", "running", "stage=spec")
        ps = _bot_block(
            "researcher",
            [
                {"agent": "antigravity", "age": "1m ago", "last_asked": "Investigating lore notes"},
            ],
        )
        summary = self.run_sense(ps)
        # Single attribution to game-studio (active same-stage task), never duplicated into video-studio.
        self.assertEqual(len(summary["active_bots"]), 1)
        self.assertEqual(summary["active_bots"][0]["project"], "game-studio")
        self.assertEqual(summary["active_bots"][0]["role"], "collab_bot")
        self.assertEqual(len(summary["active_workers"]), 1)
        self.assertEqual(summary["active_workers"][0]["project"], "game-studio")

    def test_dual_role_bot_four_tier_precedence_and_zero_double_count(self) -> None:
        # Static ownership of music-studio is never overridden.
        self.assertEqual(sense_cli._bot_to_project(self.cfg)["audio-specialist"], "music-studio")
        self.assertEqual(self.cfg.owner_bot_for("music-studio"), "bot:audio-specialist")

        # Tier 4: neither A nor B has active tasks, no explicit B signal -> stays in A (project_bot).
        ps_idle_chat = _bot_block("audio-specialist", [{"agent": "codex", "age": "1m ago", "last_asked": "Make 4 songs"}])
        s4 = self.run_sense(ps_idle_chat)
        self.assertEqual(len(s4["active_bots"]), 1)
        self.assertEqual((s4["active_bots"][0]["project"], s4["active_bots"][0]["role"]), ("music-studio", "project_bot"))
        self.assertEqual(s4["active_workers"], [])

        # Tier 3: A has no open running/review, B has running task at collab.stage ("audio") -> goes to B.
        self.add_task("vid-audio-1", "video-studio", "running", "stage=audio|item=1401")
        s3 = self.run_sense(ps_idle_chat)
        self.assertEqual(len(s3["active_bots"]), 1)
        self.assertEqual((s3["active_bots"][0]["project"], s3["active_bots"][0]["role"]), ("video-studio", "collab_bot"))
        self.assertEqual(len(s3["active_workers"]), 1)
        self.assertEqual(s3["active_workers"][0]["task_id"], "vid-audio-1")

        # Tier 2: A also has an open running task, chat has no explicit B signal -> stays in A.
        self.add_task("mus-1", "music-studio", "running", "stage=dev")
        s2 = self.run_sense(ps_idle_chat)
        self.assertEqual(len(s2["active_bots"]), 1)
        self.assertEqual((s2["active_bots"][0]["project"], s2["active_bots"][0]["role"]), ("music-studio", "project_bot"))
        self.assertEqual(s2["active_workers"], [])

        # Tier 1 + per-chat isolation: 1 chat explicitly hits B (via item/slug/owner), 1 chat stays in A -> 1 each, zero double-count.
        ps_dual = _bot_block(
            "audio-specialist",
            [
                {
                    "agent": "codex",
                    "age": "0m ago",
                    "terminal_id": "orca_session_id:aaaa-0001",
                    "last_asked": "From bot:studio-lead: mix BGM for item:1401",
                },
                {
                    "agent": "codex",
                    "age": "1m ago",
                    "terminal_id": "orca_session_id:aaaa-0002",
                    "last_asked": "Mastering album track 2",
                },
            ],
        )
        s1 = self.run_sense(ps_dual)
        self.assertEqual(len(s1["active_bots"]), 2)
        pairs = sorted((b["project"], b["role"]) for b in s1["active_bots"])
        self.assertEqual(pairs, [("music-studio", "project_bot"), ("video-studio", "collab_bot")])
        self.assertEqual(len(s1["active_workers"]), 1)
        self.assertEqual(s1["active_workers"][0]["project"], "video-studio")
        self.assertEqual(s1["active_workers"][0]["task_id"], "vid-audio-1")

    def test_best_stage_preserves_task_meta_stage_or_picks_freshest_custom(self) -> None:
        w_brief = {"worktree": "researcher", "stage": "brief", "age_text": "0m ago", "age_sec": 0}
        w_board = {"worktree": "Board·storyboard-director", "stage": "storyboard", "age_text": "3m ago", "age_sec": 180}
        # Matching meta['stage'] wins even when another worker is fresher.
        self.assertEqual(
            sense_cli._best_stage_for_workers([w_brief, w_board], task_stage="storyboard"),
            "storyboard",
        )
        # When neither matches meta['stage'], freshest custom stage wins.
        self.assertEqual(
            sense_cli._best_stage_for_workers([w_board, w_brief], task_stage="render"),
            "brief",
        )
        # Invalid meta['stage'] never crashes.
        self.assertEqual(
            sense_cli._best_stage_for_workers([w_board, w_brief], task_stage="none"),
            "brief",
        )

    def test_project_bot_owner_at_home_prevents_false_stall(self) -> None:
        # Task idle for 25m (> default 15m stall_min) with no collab worker, but studio-lead is working at home.
        self.add_task("vid-edit-1", "video-studio", "running", "stage=finish", last_at=NOW - 25 * 60)
        ps = _bot_block("studio-lead", [{"agent": "codex", "age": "1m ago", "last_asked": "Final edit pass"}])
        summary = self.run_sense(ps)
        t = {x["id"]: x for x in summary["tasks"]}["vid-edit-1"]
        self.assertNotEqual(t["live_state"], "stalled")
        self.assertEqual(t["stall_reason"], "none")
        self.assertEqual(t["stall_hold"], "owner_at_home")

    def test_collab_bot_does_not_falsely_hold_owned_project_a(self) -> None:
        # audio-specialist is working explicitly on video-studio (collab_bot), NOT on music-studio (project_bot).
        self.add_task("vid-aud", "video-studio", "running", "stage=audio|item=1500", last_at=NOW - 60)
        self.add_task("mus-old", "music-studio", "running", "stage=dev", last_at=NOW - 25 * 60)
        ps = _bot_block(
            "audio-specialist",
            [{"agent": "codex", "age": "0m ago", "last_asked": "Sync audio for item:1500"}],
        )
        summary = self.run_sense(ps)
        tasks = {x["id"]: x for x in summary["tasks"]}
        self.assertEqual(tasks["vid-aud"]["live_state"], "live")
        self.assertEqual(tasks["mus-old"]["live_state"], "stalled")
        self.assertEqual(tasks["mus-old"]["stall_reason"], "no_active_worker")

    def test_h1_two_collab_workers_targeting_same_task_never_spill_to_idle_sibling(self) -> None:
        # Both collab workers explicitly target vid-a (one by task_id, one by CJK-adjacent item:123).
        # Unattended vid-b in the same project/stage must remain idle and untouched.
        self.add_task("vid-a", "video-studio", "running", "stage=storyboard|item=123", last_at=NOW - 60)
        self.add_task("vid-b", "video-studio", "running", "stage=storyboard|item=456", last_at=NOW - 60)
        ps = _bot_block(
            "researcher",
            [{"agent": "antigravity", "age": "1m ago", "last_asked": "Review vid-a historical notes"}],
        ) + _bot_block(
            "storyboard-director",
            [{"agent": "codex", "age": "0m ago", "last_asked": "重製分鏡item:123 鏡頭清單"}],
        )
        summary = self.run_sense(ps)
        tasks = {x["id"]: x for x in summary["tasks"]}
        self.assertEqual(tasks["vid-a"]["live_state"], "live")
        self.assertEqual(tasks["vid-a"]["live_stage"], "storyboard")
        self.assertEqual(tasks["vid-b"]["live_state"], "idle")
        self.assertIsNone(tasks["vid-b"]["live_stage"])
        self.assertEqual({w["task_id"] for w in summary["active_workers"]}, {"vid-a"})
        self.assertEqual(len(summary["active_workers"]), 2)

    def test_h2_dual_role_collab_chat_never_cross_project_matches_other_project_task(self) -> None:
        # Chat explicitly hits video-studio (attributed as collab_bot for video-studio) but also mentions mus-abc.
        # It must NEVER bind cross-project to mus-abc in music-studio.
        self.add_task("mus-abc", "music-studio", "running", "stage=dev", last_at=NOW - 25 * 60)
        ps = _bot_block(
            "audio-specialist",
            [{"agent": "codex", "age": "0m ago", "last_asked": "For video-studio: reuse stem from mus-abc"}],
        )
        summary = self.run_sense(ps)
        tasks = {x["id"]: x for x in summary["tasks"]}
        self.assertEqual(tasks["mus-abc"]["live_state"], "stalled")
        self.assertEqual(tasks["mus-abc"]["stall_reason"], "no_active_worker")
        self.assertEqual(len(summary["active_workers"]), 1)
        self.assertEqual(summary["active_workers"][0]["project"], "video-studio")
        self.assertEqual(summary["active_workers"][0]["task_id"], "")

    def test_h3_shared_project_owner_at_home_only_holds_attributed_project(self) -> None:
        shared_toml = """
[defaults]
owner_bot = "bot:ProjectLead"
escalation_bot = "bot:Coordinator"
ops_project = "ops"

[projects.proj-a]
owner_bot = "bot:shared-lead"

[projects.proj-b]
owner_bot = "bot:shared-lead"
"""
        cfg_path = self.root / "shared-owner.toml"
        cfg_path.write_text(shared_toml, encoding="utf-8")
        shared_cfg = cfg_mod.load_config(cfg_path)
        self.add_task("a-task", "proj-a", "running", "stage=dev", last_at=NOW - 25 * 60)
        self.add_task("b-task", "proj-b", "running", "stage=dev", last_at=NOW - 25 * 60)

        # In _bot_to_project, last declared owner mapping wins (proj-b); working at home only holds that project.
        owned_proj = sense_cli._bot_to_project(shared_cfg)["shared-lead"]
        other_proj = "proj-a" if owned_proj == "proj-b" else "proj-b"
        ps_file = self.root / "shared-ps.txt"
        ps_file.write_text(
            _bot_block("shared-lead", [{"agent": "codex", "age": "1m ago", "last_asked": "Planning"}]) + "scope: local\n",
            encoding="utf-8",
        )
        args = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db),
                "--hub-db", str(self.hub_db),
                "--config", str(cfg_path),
                "--ps-file", str(ps_file),
                "--now", str(NOW),
                "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
            ]
        )
        summary = sense_cli.run_sense(args, config=shared_cfg)
        by_proj = {t["project"]: t for t in summary["tasks"]}
        self.assertEqual(by_proj[owned_proj]["stall_hold"], "owner_at_home")
        self.assertNotEqual(by_proj[owned_proj]["live_state"], "stalled")
        self.assertEqual(by_proj[other_proj]["live_state"], "stalled")
        self.assertEqual(by_proj[other_proj]["stall_reason"], "no_active_worker")

    def test_h4_unlabeled_collab_bot_in_two_projects_keeps_distinct_harness_sessions(self) -> None:
        # Both projects list researcher without a label; harness_session must keep two distinct rows.
        dual_unlabeled = """
[defaults]
owner_bot = "bot:ProjectLead"
escalation_bot = "bot:Coordinator"

[projects.video-studio]
owner_bot = "bot:studio-lead"
[projects.video-studio.collab_bots]
"bot:researcher" = "brief"

[projects.game-studio]
owner_bot = "bot:game-lead"
[projects.game-studio.collab_bots]
"bot:researcher" = "spec"
"""
        cfg_path = self.root / "unlabeled.toml"
        cfg_path.write_text(dual_unlabeled, encoding="utf-8")
        cfg = cfg_mod.load_config(cfg_path)
        migrate_mod.ensure_ai_native(self.tasks_db)
        self.add_task("vid-r1", "video-studio", "running", "stage=brief")
        self.add_task("game-r1", "game-studio", "running", "stage=spec")
        ps_file = self.root / "h4-ps.txt"
        ps_file.write_text(
            _bot_block(
                "researcher",
                [
                    {"agent": "antigravity", "age": "1m ago", "terminal_id": "orca_session_id:sess-v1", "last_asked": "Research vid-r1"},
                    {"agent": "antigravity", "age": "1m ago", "terminal_id": "orca_session_id:sess-g1", "last_asked": "Research game-r1"},
                ],
            ) + "scope: local\n",
            encoding="utf-8",
        )
        args = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db),
                "--hub-db", str(self.hub_db),
                "--config", str(cfg_path),
                "--ps-file", str(ps_file),
                "--now", str(NOW),
                "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
            ]
        )
        sense_cli.run_sense(args, config=cfg)
        with sqlite3.connect(str(self.tasks_db)) as conn:
            rows = conn.execute(
                "SELECT session_key, task_id, substrate, state FROM harness_session WHERE state = 'active' ORDER BY task_id"
            ).fetchall()
        self.assertEqual(len(rows), 2)
        self.assertEqual({r[1] for r in rows}, {"game-r1", "vid-r1"})
        self.assertEqual(len({r[0] for r in rows}), 2)
        self.assertTrue(all(r[2] == "sense" for r in rows))

    def test_h6_sanitizes_label_paths_and_pipes_before_worktree_and_handoff_ref(self) -> None:
        fake_path = "/" + "Users/" + "alice/work"
        dirty_toml = (
            '[defaults]\nowner_bot = "bot:ProjectLead"\n\n'
            '[projects.video-studio]\nowner_bot = "bot:studio-lead"\n\n'
            '[projects.video-studio.collab_bots]\n'
            f'"bot:qc-reviewer" = {{ stage = "gate", label = "QA | Audio {fake_path}" }}\n'
        )
        cfg_path = self.root / "h6.toml"
        cfg_path.write_text(dirty_toml, encoding="utf-8")
        cfg = cfg_mod.load_config(cfg_path)
        self.add_task("vid-h6", "video-studio", "running", "stage=gate")
        ps_file = self.root / "h6-ps.txt"
        ps_file.write_text(
            _bot_block("qc-reviewer", [{"agent": "codex", "age": "1m ago", "last_asked": "Check vid-h6"}])
            + "scope: local\n",
            encoding="utf-8",
        )
        args = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db),
                "--hub-db", str(self.hub_db),
                "--config", str(cfg_path),
                "--ps-file", str(ps_file),
                "--now", str(NOW),
                "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
            ]
        )
        summary = sense_cli.run_sense(args, config=cfg)
        w = summary["active_workers"][0]
        b = summary["active_bots"][0]
        for val in (w["worktree"], w["label"], b["label"]):
            self.assertNotIn(fake_path, val)
            self.assertNotIn("|", val)
            self.assertIn("Audio", val)
        with sqlite3.connect(str(self.tasks_db)) as conn:
            href = conn.execute("SELECT handoff_ref FROM task WHERE id = 'vid-h6'").fetchone()[0]
        parsed = hub_store.parse_meta(href)
        self.assertEqual(parsed["live_worker"], w["worktree"])
        self.assertIn("Audio", parsed["live_worker"])
        self.assertNotIn(fake_path, parsed["live_worker"])

    def test_m1_colliding_terminal_id_suffixes_are_order_independent(self) -> None:
        chat_a = {
            "agent": "codex",
            "age": "1m ago",
            "terminal_id": "orca_session_id:sess-0001-af02",
            "last_asked": "Handle vid-1",
        }
        chat_b = {
            "agent": "codex",
            "age": "1m ago",
            "terminal_id": "orca_session_id:sess-0002-af02",
            "last_asked": "Handle vid-2",
        }
        self.add_task("vid-1", "video-studio", "running", "stage=storyboard")
        self.add_task("vid-2", "video-studio", "running", "stage=storyboard")

        s_fwd = self.run_sense(_bot_block("storyboard-director", [chat_a, chat_b]))
        s_rev = self.run_sense(_bot_block("storyboard-director", [chat_b, chat_a]))

        map_fwd = {w["task_id"]: w["worktree"] for w in s_fwd["active_workers"]}
        map_rev = {w["task_id"]: w["worktree"] for w in s_rev["active_workers"]}
        self.assertEqual(map_fwd, map_rev)
        self.assertEqual(map_fwd["vid-1"], "Board·storyboard-director#af02")
        self.assertEqual(map_fwd["vid-2"], "Board·storyboard-director#af02-2")

    def test_h2_residual_collab_review_bot_never_leaks_via_shared_item_batch_review(self) -> None:
        # Two projects share item=123 in state=review; review-stage collab_bot for video-studio targets only vid-a.
        review_toml = """
[defaults]
owner_bot = "bot:ProjectLead"
escalation_bot = "bot:Coordinator"

[projects.video-studio]
owner_bot = "bot:studio-lead"
[projects.video-studio.collab_bots]
"bot:qc-reviewer" = { stage = "review", label = "QC" }

[projects.game-studio]
owner_bot = "bot:game-lead"
"""
        cfg_path = self.root / "h2-review.toml"
        cfg_path.write_text(review_toml, encoding="utf-8")
        cfg = cfg_mod.load_config(cfg_path)
        self.add_task("vid-a", "video-studio", "review", "stage=review|item=123", last_at=NOW - 60)
        self.add_task("game-b", "game-studio", "review", "stage=review|item=123", last_at=NOW - 60)
        ps_file = self.root / "h2-review-ps.txt"
        ps_file.write_text(
            _bot_block("qc-reviewer", [{"agent": "codex", "age": "0m ago", "last_asked": "Review vid-a"}])
            + "scope: local\n",
            encoding="utf-8",
        )
        args = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db),
                "--hub-db", str(self.hub_db),
                "--config", str(cfg_path),
                "--ps-file", str(ps_file),
                "--now", str(NOW),
                "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
            ]
        )
        summary = sense_cli.run_sense(args, config=cfg)
        tasks = {x["id"]: x for x in summary["tasks"]}
        self.assertEqual(tasks["vid-a"]["live_state"], "live")
        self.assertEqual(tasks["vid-a"]["live_worker"], "QC·qc-reviewer")
        self.assertNotEqual(tasks["game-b"]["live_state"], "live")
        self.assertFalse(tasks["game-b"].get("live_worker"))

    def test_h4_residual_long_project_and_bot_names_preserve_distinct_harness_sessions(self) -> None:
        long_proj = "p" * 64
        long_bot = "b" * 48
        migrate_mod.ensure_ai_native(self.tasks_db)
        self.add_task("vid-a", long_proj, "running", "stage=storyboard")
        self.add_task("vid-b", long_proj, "running", "stage=storyboard")
        ps_active = self.root / "h4-long-ps.txt"
        ps_active.write_text(
            _bot_block(
                long_bot,
                [
                    {"agent": "codex", "age": "1m ago", "terminal_id": "orca_session_id:long-term-0001", "last_asked": "Work vid-a"},
                    {"agent": "codex", "age": "1m ago", "terminal_id": "orca_session_id:long-term-0002", "last_asked": "Work vid-b"},
                ],
            ) + "scope: local\n",
            encoding="utf-8",
        )
        ps_empty = self.root / "h4-empty-ps.txt"
        ps_empty.write_text("scope: local\n", encoding="utf-8")

        for runner_name in ("runner", "studio-runner", "example-runner-long"):
            with self.subTest(runner_name=runner_name):
                long_toml = (
                    '[defaults]\nowner_bot = "bot:ProjectLead"\n'
                    f'runner_name = "{runner_name}"\n\n'
                    f"[projects.{long_proj}]\n"
                    'owner_bot = "bot:studio-lead"\n\n'
                    f"[projects.{long_proj}.collab_bots]\n"
                    f'"bot:{long_bot}" = "storyboard"\n'
                )
                cfg_path = self.root / f"h4-{runner_name}.toml"
                cfg_path.write_text(long_toml, encoding="utf-8")
                cfg = cfg_mod.load_config(cfg_path)

                args_on = sense_cli.build_parser().parse_args(
                    [
                        "--db", str(self.tasks_db),
                        "--hub-db", str(self.hub_db),
                        "--config", str(cfg_path),
                        "--ps-file", str(ps_active),
                        "--now", str(NOW),
                        "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
                    ]
                )
                sum_on = sense_cli.run_sense(args_on, config=cfg)
                by_id_on = {t["id"]: t for t in sum_on["tasks"]}
                self.assertEqual((by_id_on["vid-a"]["live_state"], by_id_on["vid-b"]["live_state"]), ("live", "live"))

                with sqlite3.connect(str(self.tasks_db)) as conn:
                    rows = conn.execute(
                        "SELECT session_key, task_id, substrate FROM harness_session WHERE state = 'active' ORDER BY task_id"
                    ).fetchall()
                self.assertEqual(len(rows), 2)
                self.assertEqual({r[1] for r in rows}, {"vid-a", "vid-b"})
                self.assertEqual(len({r[0] for r in rows}), 2)
                self.assertTrue(all(len(r[0]) <= 80 for r in rows), [len(r[0]) for r in rows])
                self.assertTrue(all(r[2] == "sense" for r in rows))

                # 10s later with an empty snapshot: both tasks turn idle and 0 active sense sessions remain.
                args_off = sense_cli.build_parser().parse_args(
                    [
                        "--db", str(self.tasks_db),
                        "--hub-db", str(self.hub_db),
                        "--config", str(cfg_path),
                        "--ps-file", str(ps_empty),
                        "--now", str(NOW + 10),
                        "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
                    ]
                )
                sum_off = sense_cli.run_sense(args_off, config=cfg)
                by_id_off = {t["id"]: t for t in sum_off["tasks"]}
                self.assertEqual((by_id_off["vid-a"]["live_state"], by_id_off["vid-b"]["live_state"]), ("idle", "idle"))
                with sqlite3.connect(str(self.tasks_db)) as conn:
                    rem = conn.execute(
                        "SELECT session_key FROM harness_session WHERE state = 'active' AND substrate = 'sense'"
                    ).fetchall()
                self.assertEqual(rem, [])

    def test_m3_empty_sense_snapshot_preserves_fresh_hook_substrate_runner_session(self) -> None:
        migrate_mod.ensure_ai_native(self.tasks_db)
        self.add_task("vid-hook", "video-studio", "running", "stage=storyboard", last_at=NOW - 60)
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.execute(
                """INSERT INTO harness_session (
                     session_key, task_id, harness, role, substrate, handle, state, started_at, last_seen_at
                   ) VALUES ('runner:test', 'vid-hook', 'codex', 'dev', 'hook', 'hook-wt', 'active', ?, ?)""",
                (NOW - 5, NOW - 5),
            )
            conn.commit()
        summary = self.run_sense("")
        t = {x["id"]: x for x in summary["tasks"]}["vid-hook"]
        self.assertEqual(t["live_state"], "live")
        with sqlite3.connect(str(self.tasks_db)) as conn:
            row = conn.execute(
                "SELECT state, ended_at FROM harness_session WHERE session_key = 'runner:test'"
            ).fetchone()
        self.assertEqual(row, ("active", None))

    def test_h6_residual_compound_secret_keys_scrubbed_before_assembly_and_preserve_bot_suffix(self) -> None:
        from tt.ui import sense as ui_sense

        k_tok = "access_" + "token=DEMO_ONLY"
        k_aws = "aws_secret_" + "access_key=DEMO_KEY"
        h6_toml = (
            '[defaults]\nowner_bot = "bot:ProjectLead"\n\n'
            '[projects.video-studio]\nowner_bot = "bot:studio-lead"\n\n'
            '[projects.video-studio.collab_bots]\n'
            f'"bot:qc-reviewer" = {{ stage = "gate", label = "QC | {k_tok}" }}\n'
            f'"bot:audio-specialist" = {{ stage = "audio", label = "{k_aws}" }}\n'
        )
        cfg_path = self.root / "h6-compound.toml"
        cfg_path.write_text(h6_toml, encoding="utf-8")
        cfg = cfg_mod.load_config(cfg_path)
        self.add_task("vid-qc", "video-studio", "running", "stage=gate")
        self.add_task("vid-au", "video-studio", "running", "stage=audio")
        ps_file = self.root / "h6-compound-ps.txt"
        ps_file.write_text(
            _bot_block("qc-reviewer", [{"agent": "codex", "age": "0m ago", "last_asked": "Check vid-qc"}])
            + _bot_block("audio-specialist", [{"agent": "codex", "age": "0m ago", "last_asked": "Mix vid-au"}])
            + "scope: local\n",
            encoding="utf-8",
        )
        args = sense_cli.build_parser().parse_args(
            [
                "--db", str(self.tasks_db),
                "--hub-db", str(self.hub_db),
                "--config", str(cfg_path),
                "--ps-file", str(ps_file),
                "--now", str(NOW),
                "--no-nudge", "--no-sync", "--no-gh", "--lock-file", "none",
            ]
        )
        summary = sense_cli.run_sense(args, config=cfg)
        ui_snap = ui_sense.read_hub_sense(self.hub_db, now=NOW)
        w_by_tid = {w["task_id"]: w for w in summary["active_workers"]}
        ui_w_by_tid = {w["task_id"]: w for w in ui_snap["active_workers"]}
        b_by_name = {b["name"]: b for b in summary["active_bots"]}

        for tid, bot_name, raw_secret in (
            ("vid-qc", "qc-reviewer", "DEMO_ONLY"),
            ("vid-au", "audio-specialist", "DEMO_KEY"),
        ):
            w = w_by_tid[tid]
            ui_w = ui_w_by_tid[tid]
            b = b_by_name[bot_name]
            with sqlite3.connect(str(self.tasks_db)) as conn:
                href = conn.execute("SELECT handoff_ref FROM task WHERE id = ?", (tid,)).fetchone()[0]
            href_worker = hub_store.parse_meta(href)["live_worker"]
            # Identical across sense output, handoff_ref round-trip, and /api/sense read_hub_sense
            self.assertEqual(w["worktree"], href_worker)
            self.assertEqual(w["worktree"], ui_w["worktree"])
            self.assertEqual(w["label"], b["label"])
            self.assertTrue(w["worktree"].endswith(f"·{bot_name}"), w["worktree"])
            for field in (w["worktree"], w["label"], b["label"], ui_w["worktree"]):
                self.assertNotIn(raw_secret, field)
                self.assertNotIn("|", field)


if __name__ == "__main__":
    unittest.main()
