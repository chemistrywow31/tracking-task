"""Comprehensive unit & integration tests for src/tt/ops/ and deploy/selfhost-hub/."""

from __future__ import annotations

import importlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
BIN_TT = REPO_ROOT / "bin" / "tt"
BIN_TRACK = REPO_ROOT / "bin" / "track"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"
INSTALL_SCRIPT = REPO_ROOT / "deploy" / "selfhost-hub" / "install-hubd.sh"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hub_store = importlib.import_module("tt.hub.store")
gc_cli = importlib.import_module("tt.ops.gc_cli")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")
verify_merge = importlib.import_module("tt.ops.verify_merge")


def _run_tt(*args: str, env_extra: dict[str, str] | None = None, bin_path: Path = BIN_TT) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["TT_MAIL_SKIP_WAKE"] = "1"
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(bin_path), *args],
        capture_output=True,
        text=True,
        timeout=20,
        env=env,
        check=False,
    )


def _git(repo: Path, *args: str) -> str:
    env = dict(
        os.environ,
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_SYSTEM=os.devnull,
        GIT_AUTHOR_NAME="Test Author",
        GIT_AUTHOR_EMAIL="",
        GIT_COMMITTER_NAME="Test Author",
        GIT_COMMITTER_EMAIL="",
    )
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        env=env,
        check=True,
    )
    return proc.stdout.strip()


class SyncAndSenseOpsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-ops-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.alerts_dir = self.tmp_path / "alerts"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)

    def test_sync_add_after_update_unlock_and_board_via_tt_and_track(self) -> None:
        # 1. Register parent task via bin/tt sync add
        p1 = _run_tt(
            "sync",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
            "add",
            "api",  # alias -> my-api
            "Build auth middleware",
            "--id",
            "api-pr1",
            "--complexity",
            "C1",
            "--state",
            "running",
            "--no-wake",
        )
        self.assertEqual(p1.returncode, 0, p1.stderr)
        d1 = json.loads(p1.stdout)
        self.assertTrue(d1["ok"])
        self.assertEqual(d1["project"], "my-api")

        # 2. Register dependent child task via bin/track sync add --after api-pr1
        p2 = _run_tt(
            "sync",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
            "add",
            "my-api",
            "Wire middleware into routes",
            "--id",
            "api-pr2",
            "--state",
            "waiting",
            "--after",
            "api-pr1",
            "--no-wake",
            bin_path=BIN_TRACK,
        )
        self.assertEqual(p2.returncode, 0, p2.stderr)
        d2 = json.loads(p2.stdout)
        self.assertEqual(d2["after"], ["api-pr1"])

        # 3. Board shows both open tasks
        pb = _run_tt(
            "sync",
            "--db",
            str(self.tasks_db),
            "--config",
            str(EXAMPLE_TOML),
            "board",
            "api",
            "--json",
        )
        self.assertEqual(pb.returncode, 0, pb.stderr)
        board_data = json.loads(pb.stdout)
        self.assertEqual(board_data["count"], 2)

        # 4. Close parent -> automatically promotes waiting child to ready and relays to owner bot
        pu = _run_tt(
            "sync",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
            "update",
            "api-pr1",
            "done",
            "--sha",
            "abc1234",
            "--note",
            "Merged PR #10",
        )
        self.assertEqual(pu.returncode, 0, pu.stderr)
        du = json.loads(pu.stdout)
        self.assertEqual(du["state"], "closed")
        self.assertEqual(len(du["unlocked_relays"]), 1)
        self.assertEqual(du["unlocked_relays"][0]["task_id"], "api-pr2")
        self.assertTrue(du["unlocked_relays"][0]["promoted"])
        self.assertTrue(du["unlocked_relays"][0]["relay"]["dispatched"])
        self.assertEqual(du["unlocked_relays"][0]["relay"]["recipient"], "bot:ApiLead")

        # Verify durable mail arrived in hub inbox for bot:ApiLead
        inbox = hub_store.mail_inbox(self.hub_db, to_agent="bot:ApiLead", config=self.cfg)
        self.assertEqual(len(inbox), 1)
        self.assertEqual(inbox[0]["task_id"], "api-pr2")

    def test_sense_dry_run_live_grace_stall_ci_and_flock(self) -> None:
        now = 1_800_000_000
        sync_cli.ensure_tasks_db(self.tasks_db)

        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            # 1. Live running task matched by worker
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'working', 'add', ?, ?, ?, 0, 'active', 1, 1.0, 0, 0)
                """,
                ("api-live", "my-api", "Implement PR #11", "running", now - 600, now + 3600, "pr=11"),
            )
            # 2. Queued dependent task (must NOT be flagged stalled/starved)
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'wait', 'add', ?, ?, ?, 0, 'idle', 2, 2.0, 0, 0)
                """,
                ("api-queued", "my-api", "Follow-up slice", "ready", now - 3600, now + 3600, "after=api-live"),
            )
            # 3. Stalled task (running, no worker, idle > 15m)
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'finish', 'add', ?, ?, ?, 0, 'active', 1, 3.0, 0, 0)
                """,
                ("web-stalled", "my-web-app", "Fix header layout", "running", now - 1800, now + 3600, "pr=22"),
            )
            # 4. Waiting human task (never false-stalled)
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, wait_for, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'human approval', 'wait', 'add', ?, ?, NULL, 0, 'idle', 2, 4.0, 0, 0)
                """,
                ("web-wait", "my-web-app", "Await design signoff", "waiting", now - 7200, now + 3600),
            )
            conn.commit()

        ps_file = self.tmp_path / "runner_ps.txt"
        ps_file.write_text(
            "api-pr11 · my-api · host=hub-host · active 1m ago · under bot ApiLead\n"
            "  branch feat/pr11 PR #11\n"
            "  agent codex working, 1m\n"
            "\n"
            "scope: local, hub-host\n",
            encoding="utf-8",
        )
        gh_file = self.tmp_path / "gh_fixture.json"
        gh_file.write_text(
            json.dumps(
                {
                    "acme-dev/my-api#11": {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}]},
                    "acme-dev/my-web-app#22": {"state": "OPEN", "mergeable": "MERGEABLE", "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "FAILURE"}]},
                }
            ),
            encoding="utf-8",
        )

        # Dry-run with --no-nudge via CLI
        res_proc = _run_tt(
            "sense",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
            "--ps-file",
            str(ps_file),
            "--gh-fixture-file",
            str(gh_file),
            "--now",
            str(now),
            "--dry-run",
            "--no-nudge",
            "--no-sync",
            "--json",
        )
        self.assertEqual(res_proc.returncode, 0, res_proc.stderr)
        summary = json.loads(res_proc.stdout)
        self.assertTrue(summary["ok"])
        self.assertTrue(summary["remote_hub_online"])
        by_id = {t["id"]: t for t in summary["tasks"]}
        self.assertEqual(by_id["api-live"]["live_state"], "live")
        self.assertEqual(by_id["api-live"]["pr_ci"], "pass")
        self.assertEqual(by_id["api-queued"]["live_state"], "queued")
        self.assertEqual(by_id["web-stalled"]["live_state"], "stalled")
        self.assertEqual(by_id["web-stalled"]["stall_reason"], "ci_failed")
        self.assertEqual(by_id["web-wait"]["live_state"], "waiting")

        # Real run with nudging + 2nd nudge after cooldown triggers escalation to bot:Coordinator
        args = sense_cli.build_parser().parse_args(
            [
                "--db",
                str(self.tasks_db),
                "--hub-db",
                str(self.hub_db),
                "--config",
                str(EXAMPLE_TOML),
                "--ps-file",
                str(ps_file),
                "--gh-fixture-file",
                str(gh_file),
                "--alerts-dir",
                str(self.alerts_dir),
                "--lock-file",
                "none",
                "--no-sync",
                "--now",
                str(now),
            ]
        )
        old_skip = os.environ.get("TT_MAIL_SKIP_WAKE")
        os.environ["TT_MAIL_SKIP_WAKE"] = "1"
        try:
            r1 = sense_cli.run_sense(args, config=self.cfg)
            self.assertEqual(len(r1["nudges"]), 1)
            self.assertEqual(r1["nudges"][0]["action"], "nudged")
            self.assertFalse(r1["nudges"][0]["escalated"])

            # Immediate re-run is blocked by 30m cooldown
            args.now = now + 60
            r_cd = sense_cli.run_sense(args, config=self.cfg)
            self.assertEqual(r_cd["nudges"][0]["action"], "cooldown_skipped")

            # After 31m cooldown, 2nd nudge escalates to bot:Coordinator and writes alert JSON
            args.now = now + 1900
            r2 = sense_cli.run_sense(args, config=self.cfg)
            self.assertEqual(r2["nudges"][0]["action"], "nudged")
            self.assertTrue(r2["nudges"][0]["escalated"])
            coord_inbox = hub_store.mail_inbox(self.hub_db, to_agent="bot:Coordinator", config=self.cfg)
            self.assertEqual(len(coord_inbox), 1)
            self.assertTrue((self.alerts_dir / "stall_web-stalled.json").is_file())
        finally:
            if old_skip is None:
                os.environ.pop("TT_MAIL_SKIP_WAKE", None)
            else:
                os.environ["TT_MAIL_SKIP_WAKE"] = old_skip

        # Single-instance flock skip test
        lock_file = self.tmp_path / "sense.lock"
        fd = sense_cli._try_acquire_lock(lock_file)
        self.assertIsNotNone(fd)
        try:
            args.lock_file = str(lock_file)
            r_skip = sense_cli.run_sense(args, config=self.cfg)
            self.assertTrue(r_skip["skipped"])
            self.assertEqual(r_skip["skip_reason"], "already_running")
        finally:
            sense_cli._release_lock(fd)


class GitOpsAndDeployTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-gitops-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)

    def _init_repo(self) -> tuple[Path, str, str]:
        repo = self.tmp_path / "demo-repo"
        repo.mkdir()
        _git(repo, "init", "-b", "main")
        (repo / "README.md").write_text("# Demo\n", encoding="utf-8")
        _git(repo, "add", "README.md")
        _git(repo, "commit", "-m", "initial commit")
        base_sha = _git(repo, "rev-parse", "HEAD")

        # Create a merged feature branch
        _git(repo, "checkout", "-b", "feat/merged-ok")
        (repo / "feature.txt").write_text("hello\n", encoding="utf-8")
        _git(repo, "add", "feature.txt")
        _git(repo, "commit", "-m", "add feature")
        _git(repo, "checkout", "main")
        _git(repo, "merge", "--ff-only", "feat/merged-ok")
        merged_sha = _git(repo, "rev-parse", "HEAD")

        # Create an unmerged side branch
        _git(repo, "checkout", "-b", "feat/unmerged")
        (repo / "wip.txt").write_text("wip\n", encoding="utf-8")
        _git(repo, "add", "wip.txt")
        _git(repo, "commit", "-m", "wip commit")
        unmerged_sha = _git(repo, "rev-parse", "HEAD")

        _git(repo, "checkout", "main")
        self.assertNotEqual(base_sha, merged_sha)
        return repo, merged_sha, unmerged_sha

    def test_verify_merge_true_false_and_unknown(self) -> None:
        repo, merged_sha, unmerged_sha = self._init_repo()

        rc_ok, res_ok = verify_merge.verify_merge_sha(str(repo), merged_sha, ref="main", no_fetch=True)
        self.assertEqual(rc_ok, 0)
        self.assertTrue(res_ok["verified"])
        self.assertTrue(res_ok["on_first_parent"])

        rc_no, res_no = verify_merge.verify_merge_sha(str(repo), unmerged_sha, ref="main", no_fetch=True)
        self.assertEqual(rc_no, 1)
        self.assertFalse(res_no["verified"])

        rc_bad, res_bad = verify_merge.verify_merge_sha(str(repo), "deadbeef999", ref="main", no_fetch=True)
        self.assertEqual(rc_bad, 2)
        self.assertFalse(res_bad["ok"])

        # CLI check via bin/tt verify-merge
        proc = _run_tt("verify-merge", str(repo), merged_sha, "--ref", "main", "--no-fetch")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(json.loads(proc.stdout)["verified"])

    def test_gc_dry_run_and_dirty_protection(self) -> None:
        repo, _merged_sha, _unmerged_sha = self._init_repo()
        wt_clean = self.tmp_path / "wt-clean"
        wt_dirty = self.tmp_path / "wt-dirty"

        _git(repo, "branch", "feat/merged-dirty", "main")
        _git(repo, "worktree", "add", str(wt_clean), "feat/merged-ok")
        _git(repo, "worktree", "add", str(wt_dirty), "feat/merged-dirty")
        (wt_dirty / "untracked.txt").write_text("keep me\n", encoding="utf-8")

        dry_report = gc_cli.run_gc(
            str(repo),
            all_merged=True,
            dry_run=True,
            skip_gh=True,
            skip_runner=True,
            base_ref="main",
        )
        self.assertTrue(dry_report["ok"])
        self.assertTrue(dry_report["dry_run"])
        self.assertEqual(dry_report["worktrees_removed"], 1)
        self.assertEqual(dry_report["worktrees_skipped"], 1)
        self.assertTrue(any(s.startswith("dirty:") for s in dry_report["sample_skipped"]))
        # Dry run leaves both worktrees intact
        self.assertTrue(wt_clean.exists())
        self.assertTrue(wt_dirty.exists())

        # Real GC removes clean merged worktree and preserves dirty + unmerged
        real_report = gc_cli.run_gc(
            str(repo),
            all_merged=True,
            dry_run=False,
            skip_gh=True,
            skip_runner=True,
            base_ref="main",
        )
        self.assertEqual(real_report["worktrees_removed"], 1)
        self.assertFalse(wt_clean.exists())
        self.assertTrue(wt_dirty.exists())
        branches = _git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").splitlines()
        self.assertNotIn("feat/merged-ok", branches)
        self.assertIn("feat/unmerged", branches)

    def test_install_hubd_script_syntax_dry_run_and_wildcard_refusal(self) -> None:
        # 1. bash -n syntax check
        chk = subprocess.run(["bash", "-n", str(INSTALL_SCRIPT)], capture_output=True, text=True, check=False)
        self.assertEqual(chk.returncode, 0, chk.stderr)

        # 2. --dry-run with Tailscale CGNAT address passes and runs plutil -lint on macOS
        dry = subprocess.run(
            [str(INSTALL_SCRIPT), "--dry-run", "--host", "100.64.0.1"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn("[DRY-RUN] tt hubd", dry.stdout)
        if shutil.which("plutil"):
            self.assertIn("OK", dry.stdout)

        # 3. Wildcard 0.0.0.0 is strictly refused
        bad = subprocess.run(
            [str(INSTALL_SCRIPT), "--dry-run", "--host", "0.0.0.0"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn("red-line violation", bad.stderr)


if __name__ == "__main__":
    unittest.main()
