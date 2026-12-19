"""Tests for F-Team <-> tracking-task (tt) seamless pairing bridges, CLIs, and config templates."""

from __future__ import annotations

import importlib
import importlib.machinery
import importlib.util
import json
import os
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
BIN_TT = REPO_ROOT / "bin" / "tt"
INSTALL_CLI = REPO_ROOT / "scripts" / "install-cli"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"
EXAMPLE_LOCAL_JSON = REPO_ROOT / "examples" / "local.json.example"
EXAMPLE_PIPELINES_JSON = REPO_ROOT / "examples" / "pipelines.json.example"
EXAMPLE_HUB_MCP_JSON = REPO_ROOT / "examples" / "hub-mcp-client-configs.json"
PUSHER_SCRIPT = REPO_ROOT / "deploy" / "selfhost-hub" / "hub-webhook-pusher"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hub_store = importlib.import_module("tt.hub.store")
hubd = importlib.import_module("tt.hub.hubd")
sync_cli = importlib.import_module("tt.ops.sync_cli")
sre_cli = importlib.import_module("tt.ops.sre_cli")
pipelines_mod = importlib.import_module("tt.ui.pipelines")


def _fake_api_secret() -> str:
    """Construct a synthetic high-confidence secret token dynamically (zero static literals)."""
    return f"{chr(115)}{chr(107)}-test-{secrets.token_hex(12)}"


def _fake_gh_pat() -> str:
    """Construct a synthetic GitHub classic PAT dynamically (zero static literals)."""
    return f"{chr(103)}{chr(104)}{chr(112)}_{secrets.token_hex(12)}"


def _load_pusher_module():
    loader = importlib.machinery.SourceFileLoader("tt_test_hub_webhook_pusher", str(PUSHER_SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[loader.name] = mod
    loader.exec_module(mod)
    return mod


def _run_cmd(
    cmd: list[str],
    *,
    env_extra: dict[str, str] | None = None,
    timeout: int = 20,
) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["TT_MAIL_SKIP_WAKE"] = "1"
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
        check=False,
    )


class SyncSevenStageAndPipelinesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-fteam-sync-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"

    def test_seven_stage_lifecycle_and_aliases(self) -> None:
        base = [
            sys.executable,
            str(BIN_TT),
            "sync",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
        ]

        # 1. Dispatch stage via alias `triage` -> ready + stage=dispatch
        p_add = _run_cmd(
            [
                *base,
                "add",
                "my-api",
                "Ship webhook handler",
                "--id",
                "api-7stage",
                "--complexity",
                "C2",
                "--state",
                "triage",
                "--no-wake",
            ]
        )
        self.assertEqual(p_add.returncode, 0, p_add.stderr)
        d_add = json.loads(p_add.stdout)
        self.assertEqual(d_add["state"], "ready")
        self.assertEqual(d_add["stage"], "dispatch")
        self.assertEqual(d_add["meta"]["stage"], "dispatch")

        # 2. Walk spec -> dev -> test -> review -> deploy (via alias `sre`) -> done
        transitions = [
            (["update", "api-7stage", "spec", "--no-wake"], "running", "spec", "spec"),
            (["update", "api-7stage", "dev", "--runner", "codex", "--no-wake"], "running", "dev", "dev"),
            (["update", "api-7stage", "running", "--stage", "test", "--no-wake"], "running", "test", "dev"),
            (["update", "api-7stage", "review", "--pr", "42", "--no-wake"], "review", "review", "ship"),
            (["update", "api-7stage", "sre", "--no-wake"], "running", "deploy", "ship"),
            (["update", "api-7stage", "done", "--sha", "deadbeef1234", "--no-wake"], "closed", "done", "ship"),
        ]
        for args, exp_state, exp_stage, exp_seg in transitions:
            proc = _run_cmd([*base, *args])
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["state"], exp_state)
            self.assertEqual(out["stage"], exp_stage)
            self.assertEqual(out["meta"]["stage"], exp_stage)
            with sync_cli.connect_tasks_db(self.tasks_db, init_if_missing=False) as conn:
                row = conn.execute("SELECT state, segment, handoff_ref FROM task WHERE id = ?", ("api-7stage",)).fetchone()
                self.assertEqual(row["state"], exp_state)
                self.assertEqual(row["segment"], exp_seg)

        # 3. Board text output includes stage tag when --all is used
        p_board = _run_cmd([*base, "board", "my-api", "--all"])
        self.assertEqual(p_board.returncode, 0, p_board.stderr)
        self.assertIn("stage:done", p_board.stdout)

    def test_invalid_stage_rejected(self) -> None:
        proc = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sync",
                "--db",
                str(self.tasks_db),
                "add",
                "my-api",
                "Bad stage task",
                "--stage",
                "../escape",
                "--no-wake",
            ]
        )
        self.assertEqual(proc.returncode, 2)
        err = json.loads(proc.stderr)
        self.assertFalse(err["ok"])
        self.assertIn("invalid stage", err["error"])

    def test_sync_pipelines_subcommand(self) -> None:
        pipe_path = self.tmp_path / "pipelines.json"
        shutil.copyfile(EXAMPLE_PIPELINES_JSON, pipe_path)
        proc = _run_cmd(
            [sys.executable, str(BIN_TT), "sync", "pipelines", "list", "--path", str(pipe_path)]
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"])
        ids = [p["id"] for p in data["pipelines"]]
        self.assertIn("software-factory", ids)
        self.assertIn("software-lite", ids)

        # Bare `tt sync pipelines` defaults to `list`
        proc_default = _run_cmd(
            [sys.executable, str(BIN_TT), "sync", "pipelines"],
            env_extra={"TT_PIPELINES_PATH": str(pipe_path)},
        )
        self.assertEqual(proc_default.returncode, 0, proc_default.stderr)
        data_default = json.loads(proc_default.stdout)
        self.assertIn("software-lite", [p["id"] for p in data_default["pipelines"]])


class SreCliAndWebhookInteropTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-fteam-sre-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)

    def test_sre_local_lifecycle_and_webhook_pusher_interop(self) -> None:
        pusher = _load_pusher_module()
        base = [
            sys.executable,
            str(BIN_TT),
            "sre",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
        ]

        # 1. Dispatch SRE deploy task (creates local task + eligible Hub mail)
        p_disp = _run_cmd(
            [
                *base,
                "dispatch",
                "my-api",
                "Deploy verified release v1.2",
                "--task-id",
                "api-rel-1",
                "--sha",
                "8f3c21a9e4d1",
                "--priority",
                "P1",
                "--create-task",
            ]
        )
        self.assertEqual(p_disp.returncode, 0, p_disp.stderr)
        d_disp = json.loads(p_disp.stdout)
        self.assertTrue(d_disp["ok"])
        self.assertEqual(d_disp["stage"], "deploy")
        self.assertTrue(d_disp["task"]["updated"])
        dispatch_mail = d_disp["mail"]["mail"]

        # Verify hub-webhook-pusher accepts this dispatch row as eligible!
        ok, parsed_task, reason = pusher.parse_and_filter_mail(
            dispatch_mail,
            recipients=("sre:worker",),
        )
        self.assertTrue(ok, f"expected eligible dispatch mail, got reason={reason}")
        assert parsed_task is not None
        self.assertEqual(parsed_task["task_id"], "api-rel-1")
        self.assertEqual(parsed_task["project"], "my-api")
        self.assertEqual(parsed_task["commit_sha"], "8f3c21a9e4d1")
        self.assertEqual(parsed_task["priority"], "P1")
        pushed_at = int(dispatch_mail["created_at"])

        # 2. Progress writeback: start -> update -> block -> done
        p_start = _run_cmd([*base, "start", "api-rel-1", "--host", "deploy-host", "--sha", "8f3c21a9e4d1", "--summary", "Preflight started"])
        self.assertEqual(p_start.returncode, 0, p_start.stderr)
        start_mail = json.loads(p_start.stdout)["mail"]["mail"]

        # Activity messages MUST NOT be re-pushed AND MUST satisfy _row_represents_activity!
        elig, _, excl_reason = pusher.parse_and_filter_mail(start_mail, recipients=("sre:worker", "bot:apilead"))
        self.assertFalse(elig)
        self.assertTrue(excl_reason.startswith("excluded_op:"), excl_reason)
        self.assertTrue(
            pusher._row_represents_activity(
                start_mail,
                task_id="api-rel-1",
                original_mail_id=dispatch_mail["id"],
                pushed_at=pushed_at,
            )
        )

        p_upd = _run_cmd([*base, "update", "api-rel-1", "--summary", "Backup verified, disk 68% free"])
        self.assertEqual(p_upd.returncode, 0, p_upd.stderr)

        p_blk = _run_cmd(
            [
                *base,
                "block",
                "api-rel-1",
                "--reason",
                "Await Owner approval for live reload",
                "--preflight",
                "commit_ok backup_ok rollback_ready",
            ]
        )
        self.assertEqual(p_blk.returncode, 0, p_blk.stderr)
        d_blk = json.loads(p_blk.stdout)
        self.assertEqual(d_blk["state"], "decision")
        with sync_cli.connect_tasks_db(self.tasks_db, init_if_missing=False) as conn:
            row = conn.execute("SELECT state, wait_for FROM task WHERE id = ?", ("api-rel-1",)).fetchone()
            self.assertEqual(row["state"], "decision")
            self.assertIn("Owner approval", row["wait_for"])

        p_done = _run_cmd(
            [
                *base,
                "done",
                "api-rel-1",
                "--sha",
                "8f3c21a9e4d1",
                "--healthcheck",
                "HTTP 200 /health, 0.0% errors",
                "--summary",
                "Deployment verified live",
            ]
        )
        self.assertEqual(p_done.returncode, 0, p_done.stderr)
        d_done = json.loads(p_done.stdout)
        self.assertEqual(d_done["state"], "closed")
        self.assertEqual(d_done["stage"], "done")
        with sync_cli.connect_tasks_db(self.tasks_db, init_if_missing=False) as conn:
            row = conn.execute("SELECT state, handoff_ref FROM task WHERE id = ?", ("api-rel-1",)).fetchone()
            self.assertEqual(row["state"], "closed")
            meta = hub_store.parse_meta(row["handoff_ref"])
            self.assertEqual(meta["deployed_sha"], "8f3c21a9e4d1")
            self.assertEqual(meta["stage"], "done")

    def test_sre_blocks_confidential_and_secret_leaks(self) -> None:
        base = [
            sys.executable,
            str(BIN_TT),
            "sre",
            "--db",
            str(self.tasks_db),
            "--hub-db",
            str(self.hub_db),
            "--config",
            str(EXAMPLE_TOML),
        ]
        # Confidential project blocked from SRE dispatch
        p_conf = _run_cmd([*base, "dispatch", "private-finance-app", "Deploy confidential app"])
        self.assertEqual(p_conf.returncode, 2)
        self.assertIn("red-line blocked", p_conf.stderr)

        # High-confidence secret blocked from progress writeback
        p_sec = _run_cmd([*base, "update", "api-rel-1", "--summary", f"Used key {_fake_api_secret()}"])
        self.assertEqual(p_sec.returncode, 2)
        self.assertIn("secret leak blocked", p_sec.stderr)

        # Newline-prefixed GitHub PAT in --sha, --host, and --dedupe-key MUST be blocked before JSON escaping
        gh_tok = _fake_gh_pat()
        p_sha_nl = _run_cmd([*base, "update", "api-rel-1", "--project", "my-api", "--sha", f"abc123\n{gh_tok}"])
        self.assertEqual(p_sha_nl.returncode, 2)
        self.assertIn("secret leak blocked", p_sha_nl.stderr)

        p_host_nl = _run_cmd([*base, "start", "api-rel-1", "--project", "my-api", "--host", f"deploy-host\n{gh_tok}"])
        self.assertEqual(p_host_nl.returncode, 2)
        self.assertIn("secret leak blocked", p_host_nl.stderr)

        p_dk_nl = _run_cmd(
            [*base, "dispatch", "my-api", "Deploy v2", "--dedupe-key", f"k1\n{gh_tok}"]
        )
        self.assertEqual(p_dk_nl.returncode, 2)
        self.assertIn("secret leak blocked", p_dk_nl.stderr)

        # .env-style secret assignment line after newline MUST also be blocked
        env_line = f"preflight ok\n{chr(65)}PI_KEY={secrets.token_hex(10)}"
        p_env_nl = _run_cmd([*base, "update", "api-rel-1", "--project", "my-api", "--summary", env_line])
        self.assertEqual(p_env_nl.returncode, 2)
        self.assertIn("secret leak blocked", p_env_nl.stderr)

    def test_sre_remote_writeback_to_hubd(self) -> None:
        secret_val = secrets.token_hex(24)
        token_file = self.tmp_path / "hub_token"
        token_file.write_text(secret_val + "\n", encoding="utf-8")
        os.chmod(token_file, 0o600)

        remote_hub_db = self.tmp_path / "remote_hub.sqlite3"
        server = hubd.build_server(
            host="127.0.0.1",
            port=0,
            db_path=remote_hub_db,
            bearer_secret=secret_val,
            config=self.cfg,
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))

        hub_url = f"http://127.0.0.1:{port}"
        p_rem = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sre",
                "--config",
                str(EXAMPLE_TOML),
                "done",
                "api-rel-9",
                "--project",
                "my-api",
                "--sha",
                "1234567890ab",
                "--host",
                "deploy-host",
                "--healthcheck",
                "GET /health 200",
                "--summary",
                "Remote deploy verified",
                "--remote",
                "--hub-url",
                hub_url,
                "--token-file",
                str(token_file),
                "--no-local-task",
            ]
        )
        self.assertEqual(p_rem.returncode, 0, p_rem.stderr)
        out = json.loads(p_rem.stdout)
        self.assertTrue(out["ok"])
        self.assertEqual(out["mail"]["mode"], "remote")
        self.assertTrue(out["mail"]["remote"]["ok"])

        inbox = hub_store.mail_inbox(remote_hub_db, to_agent="bot:ApiLead", config=self.cfg)
        self.assertEqual(len(inbox), 1)
        self.assertEqual(inbox[0]["task_id"], "api-rel-9")
        body = json.loads(inbox[0]["body"])
        self.assertEqual(body["op"], "done")
        self.assertEqual(body["deployed_sha"], "1234567890ab")

        # Remote confidential writeback MUST be blocked locally before hitting hubd
        p_rem_conf = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sre",
                "--config",
                str(EXAMPLE_TOML),
                "start",
                "fin-1",
                "--project",
                "private-finance-app",
                "--summary",
                "Confidential check",
                "--remote",
                "--hub-url",
                hub_url,
                "--token-file",
                str(token_file),
                "--no-local-task",
            ]
        )
        self.assertEqual(p_rem_conf.returncode, 2)
        self.assertIn("red-line blocked", p_rem_conf.stderr)

        # Remote writeback with --no-local-task and NO --project on an unknown task MUST be refused (no global fallback)
        p_rem_unknown = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sre",
                "--db",
                str(self.tasks_db),
                "--config",
                str(EXAMPLE_TOML),
                "start",
                "unknown-task-999",
                "--summary",
                "Attempt without project",
                "--remote",
                "--hub-url",
                hub_url,
                "--token-file",
                str(token_file),
                "--no-local-task",
            ]
        )
        self.assertEqual(p_rem_unknown.returncode, 2)
        self.assertIn("requires --project", p_rem_unknown.stderr)

        # Seed a confidential task in local tasks.sqlite3; remote writeback with --no-local-task
        # and NO --project (or even a spoofed public --project) MUST still look up local DB read-only and block!
        p_seed = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sync",
                "--db",
                str(self.tasks_db),
                "--config",
                str(EXAMPLE_TOML),
                "add",
                "private-finance-app",
                "Confidential local ledger fix",
                "--id",
                "fin-local-9",
                "--no-wake",
            ]
        )
        self.assertEqual(p_seed.returncode, 0, p_seed.stderr)

        p_rem_local_conf = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sre",
                "--db",
                str(self.tasks_db),
                "--config",
                str(EXAMPLE_TOML),
                "start",
                "fin-local-9",
                "--summary",
                "Try sending confidential local task remotely without --project",
                "--remote",
                "--hub-url",
                hub_url,
                "--token-file",
                str(token_file),
                "--no-local-task",
            ]
        )
        self.assertEqual(p_rem_local_conf.returncode, 2)
        self.assertIn("red-line blocked", p_rem_local_conf.stderr)

        p_rem_spoofed = _run_cmd(
            [
                sys.executable,
                str(BIN_TT),
                "sre",
                "--db",
                str(self.tasks_db),
                "--config",
                str(EXAMPLE_TOML),
                "start",
                "fin-local-9",
                "--project",
                "my-api",
                "--summary",
                "Try spoofing public project for confidential local task",
                "--remote",
                "--hub-url",
                hub_url,
                "--token-file",
                str(token_file),
                "--no-local-task",
            ]
        )
        self.assertEqual(p_rem_spoofed.returncode, 2)
        self.assertIn("red-line blocked", p_rem_spoofed.stderr)

        # Confirm zero additional messages leaked to remote hubd
        inbox_after = hub_store.mail_inbox(remote_hub_db, status="all", config=self.cfg)
        self.assertEqual(len(inbox_after), 1)


class InstallCliAndConfigExamplesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-install-cli-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.fake_home = self.tmp_path / "home"
        self.fake_home.mkdir()
        self.prefix = self.tmp_path / "prefix"

    def test_install_cli_dry_run_and_idempotent_install(self) -> None:
        env = {
            "HOME": str(self.fake_home),
            "XDG_CONFIG_HOME": str(self.fake_home / ".config"),
            "XDG_STATE_HOME": str(self.fake_home / ".local" / "state"),
        }

        # 1. Dry-run modifies zero files
        p_dry = _run_cmd(
            [
                str(INSTALL_CLI),
                "--dry-run",
                "--prefix",
                str(self.prefix),
                "--init-config",
                "--with-skills",
                "--with-claude",
                "--with-codex",
                "--with-grok",
            ],
            env_extra=env,
        )
        self.assertEqual(p_dry.returncode, 0, p_dry.stderr)
        self.assertFalse((self.prefix / "bin").exists())
        self.assertFalse((self.fake_home / ".config" / "tt").exists())

        # 2. Real install creates all symlinks, 0600 configs, and skill links
        p_apply = _run_cmd(
            [
                str(INSTALL_CLI),
                "--prefix",
                str(self.prefix),
                "--init-config",
                "--with-skills",
                "--with-claude",
                "--with-codex",
                "--with-grok",
            ],
            env_extra=env,
        )
        self.assertEqual(p_apply.returncode, 0, p_apply.stderr)

        bin_dir = self.prefix / "bin"
        expected_bins = [
            "tt",
            "tt-sync",
            "tt-sense",
            "tt-sre",
            "tt-verify-merge",
            "tt-gc",
            "tt-mem",
            "tt-mail",
            "tt-mcp",
            "tt-hub-mcp",
            "tt-hubd",
            "tt-hub-sync",
            "tt-serve",
            "tt-track",
            "tt-onboard",
            "tt-doctor",
            "tt-hook-ping",
            "tt-hook-ping.sh",
            "tt-hub-webhook-pusher",
        ]
        for name in expected_bins:
            link = bin_dir / name
            self.assertTrue(link.is_symlink(), f"missing symlink: {name}")
            self.assertTrue(os.access(link, os.X_OK), f"not executable: {name}")

        # Verify hyphenated symlink dispatch actually routes to each subcommand (including tt-serve & tt-track!)
        for alias, expected_snippet in (
            ("tt-sync", "tt sync"),
            ("tt-sre", "tt sre"),
            ("tt-verify-merge", "tt verify-merge"),
            ("tt-mail", "tt mail"),
            ("tt-hub-sync", "tt hub-sync"),
            ("tt-onboard", "tt onboard"),
            ("tt-doctor", "--no-selftest"),
            ("tt-serve", "--fixtures"),
            ("tt-track", "Local task register"),
        ):
            p_help = _run_cmd([str(bin_dir / alias), "--help"], env_extra=env)
            self.assertEqual(p_help.returncode, 0, f"{alias} --help failed: {p_help.stderr}")
            self.assertIn(expected_snippet, p_help.stdout)

        # Verify all tt-sre subcommand --help outputs render cleanly (including escaped % in `done --help`)
        for subcmd in ("dispatch", "start", "update", "block", "done"):
            p_sub_help = _run_cmd([str(bin_dir / "tt-sre"), subcmd, "--help"], env_extra=env)
            self.assertEqual(p_sub_help.returncode, 0, f"tt-sre {subcmd} --help failed: {p_sub_help.stderr}")
            self.assertIn(f"tt sre {subcmd}", p_sub_help.stdout)
            if subcmd == "done":
                self.assertIn("0% errors", p_sub_help.stdout)

        # Also verify a direct symlink to bin/serve works cleanly (symlink resolution in bin/serve)
        direct_serve_link = self.tmp_path / "direct-serve"
        direct_serve_link.symlink_to(REPO_ROOT / "bin" / "serve")
        p_direct_serve = _run_cmd([str(direct_serve_link), "--help"], env_extra=env)
        self.assertEqual(p_direct_serve.returncode, 0, p_direct_serve.stderr)
        self.assertIn("--fixtures", p_direct_serve.stdout)

        # Verify tt-hook-ping symlink executes cleanly and exits 0
        p_hp = _run_cmd(
            [str(bin_dir / "tt-hook-ping"), "--runtime", "claude", "--event", "session_start", "--cwd", str(self.tmp_path)],
            env_extra=env,
        )
        self.assertEqual(p_hp.returncode, 0, p_hp.stderr)

        # Verify 0600 configs created and preserved on idempotent re-run
        cfg_dir = self.fake_home / ".config" / "tt"
        for fname in ("factory.toml", "local.json", "pipelines.json"):
            fpath = cfg_dir / fname
            self.assertTrue(fpath.is_file(), f"missing initialized config: {fname}")
            self.assertEqual(stat.S_IMODE(fpath.stat().st_mode), 0o600, f"{fname} must be 0600")

        sentinel = "# custom user line\n"
        (cfg_dir / "factory.toml").write_text(sentinel, encoding="utf-8")
        p_rerun = _run_cmd(
            [str(INSTALL_CLI), "--prefix", str(self.prefix), "--init-config", "--with-skills"],
            env_extra=env,
        )
        self.assertEqual(p_rerun.returncode, 0, p_rerun.stderr)
        self.assertEqual((cfg_dir / "factory.toml").read_text(encoding="utf-8"), sentinel)

        # Verify skills/pipeline-builder linked for all 4 runtimes
        for runtime_dir in (".agents", ".claude", ".codex", ".grok"):
            skill_link = self.fake_home / runtime_dir / "skills" / "pipeline-builder"
            self.assertTrue(skill_link.is_symlink(), f"missing skill symlink in {runtime_dir}")
            self.assertTrue((skill_link / "SKILL.md").is_file())

    def test_install_cli_preserves_foreign_symlinks_unless_force(self) -> None:
        env = {
            "HOME": str(self.fake_home),
            "XDG_CONFIG_HOME": str(self.fake_home / ".config"),
            "XDG_STATE_HOME": str(self.fake_home / ".local" / "state"),
        }
        bin_dir = self.prefix / "bin"
        bin_dir.mkdir(parents=True)
        skills_dir = self.fake_home / ".agents" / "skills"
        skills_dir.mkdir(parents=True)

        # Seed foreign symlinks and a regular file
        foreign_bin_target = self.tmp_path / "foreign-sync-bin"
        foreign_bin_target.write_text("#!/bin/sh\necho foreign\n", encoding="utf-8")
        os.chmod(foreign_bin_target, 0o755)
        (bin_dir / "tt-sync").symlink_to(foreign_bin_target)

        foreign_skill_dir = self.tmp_path / "foreign-pipeline-builder"
        foreign_skill_dir.mkdir()
        (skills_dir / "pipeline-builder").symlink_to(foreign_skill_dir)

        regular_gc = bin_dir / "tt-gc"
        regular_gc.write_text("#!/bin/sh\necho custom-gc\n", encoding="utf-8")

        # 1. Default install MUST skip both foreign symlinks and warn with previous targets
        p_safe = _run_cmd(
            [str(INSTALL_CLI), "--prefix", str(self.prefix), "--with-skills"],
            env_extra=env,
        )
        self.assertEqual(p_safe.returncode, 0, p_safe.stderr)
        self.assertEqual(os.readlink(bin_dir / "tt-sync"), str(foreign_bin_target))
        self.assertEqual(os.readlink(skills_dir / "pipeline-builder"), str(foreign_skill_dir))
        self.assertIn(str(foreign_bin_target), p_safe.stderr)
        self.assertIn(str(foreign_skill_dir), p_safe.stderr)
        self.assertIn("--force", p_safe.stderr)
        self.assertFalse(regular_gc.is_symlink())

        # 2. --dry-run --force previews replacement (with previous target) without modifying symlinks
        p_dry_force = _run_cmd(
            [str(INSTALL_CLI), "--dry-run", "--force", "--prefix", str(self.prefix), "--with-skills"],
            env_extra=env,
        )
        self.assertEqual(p_dry_force.returncode, 0, p_dry_force.stderr)
        self.assertEqual(os.readlink(bin_dir / "tt-sync"), str(foreign_bin_target))
        self.assertEqual(os.readlink(skills_dir / "pipeline-builder"), str(foreign_skill_dir))
        self.assertIn(f"was -> {foreign_bin_target}", p_dry_force.stdout)

        # 3. --force replaces foreign symlinks (printing previous targets), while STILL preserving regular files!
        p_force = _run_cmd(
            [str(INSTALL_CLI), "--force", "--prefix", str(self.prefix), "--with-skills"],
            env_extra=env,
        )
        self.assertEqual(p_force.returncode, 0, p_force.stderr)
        self.assertEqual(os.readlink(bin_dir / "tt-sync"), str(BIN_TT))
        self.assertEqual(os.readlink(skills_dir / "pipeline-builder"), str(REPO_ROOT / "skills" / "pipeline-builder"))
        self.assertIn(f"was -> {foreign_bin_target}", p_force.stdout)
        self.assertIn(f"was -> {foreign_skill_dir}", p_force.stdout)
        self.assertFalse(regular_gc.is_symlink())
        self.assertIn("custom-gc", regular_gc.read_text(encoding="utf-8"))

    def test_install_cli_auto_upgrades_fteam_pipeline_builder_without_force(self) -> None:
        env = {
            "HOME": str(self.fake_home),
            "XDG_CONFIG_HOME": str(self.fake_home / ".config"),
            "XDG_STATE_HOME": str(self.fake_home / ".local" / "state"),
        }
        bin_dir = self.prefix / "bin"
        bin_dir.mkdir(parents=True)
        agents_skills = self.fake_home / ".agents" / "skills"
        claude_skills = self.fake_home / ".claude" / "skills"
        agents_skills.mkdir(parents=True)
        claude_skills.mkdir(parents=True)

        # Seed an F-Team-owned pipeline-builder symlink in ~/.agents/skills,
        # an arbitrary non-F-Team pipeline-builder symlink in ~/.claude/skills,
        # and a foreign CLI symlink in <prefix>/bin.
        fteam_pb = self.tmp_path / "F-Team" / "skills" / "pipeline-builder"
        fteam_pb.mkdir(parents=True)
        (agents_skills / "pipeline-builder").symlink_to(fteam_pb)

        other_pb = self.tmp_path / "other-tool" / "skills" / "pipeline-builder"
        other_pb.mkdir(parents=True)
        (claude_skills / "pipeline-builder").symlink_to(other_pb)

        foreign_cli = self.tmp_path / "custom-tt-sync"
        foreign_cli.write_text("#!/bin/sh\necho custom\n", encoding="utf-8")
        os.chmod(foreign_cli, 0o755)
        (bin_dir / "tt-sync").symlink_to(foreign_cli)

        # 1. Dry-run previews F-Team upgrade without modifying anything
        p_dry = _run_cmd(
            [str(INSTALL_CLI), "--dry-run", "--prefix", str(self.prefix), "--with-skills", "--with-claude"],
            env_extra=env,
        )
        self.assertEqual(p_dry.returncode, 0, p_dry.stderr)
        self.assertEqual(os.readlink(agents_skills / "pipeline-builder"), str(fteam_pb))
        self.assertIn("upgrade F-Team skill symlink", p_dry.stdout)

        # 2. Apply WITHOUT --force: upgrades F-Team pipeline-builder, preserves other-tool skill & foreign CLI!
        p_apply = _run_cmd(
            [str(INSTALL_CLI), "--prefix", str(self.prefix), "--with-skills", "--with-claude"],
            env_extra=env,
        )
        self.assertEqual(p_apply.returncode, 0, p_apply.stderr)
        self.assertEqual(os.readlink(agents_skills / "pipeline-builder"), str(REPO_ROOT / "skills" / "pipeline-builder"))
        self.assertIn("[upgrade]", p_apply.stdout)
        self.assertIn(f"was -> {fteam_pb}", p_apply.stdout)
        self.assertEqual(os.readlink(claude_skills / "pipeline-builder"), str(other_pb))
        self.assertEqual(os.readlink(bin_dir / "tt-sync"), str(foreign_cli))
        self.assertIn(str(other_pb), p_apply.stderr)
        self.assertIn(str(foreign_cli), p_apply.stderr)

    def test_config_examples_valid_and_loadable(self) -> None:
        # 1. local.json.example parses and loads with tt.paths.load_profile() at 0600
        local_data = json.loads(EXAMPLE_LOCAL_JSON.read_text(encoding="utf-8"))
        self.assertIsInstance(local_data, dict)
        self.assertIn("state", local_data)
        self.assertIn("database", local_data)
        self.assertIsInstance(local_data["repositories"], dict)

        tmp_local = self.tmp_path / "local.json"
        shutil.copyfile(EXAMPLE_LOCAL_JSON, tmp_local)
        os.chmod(tmp_local, 0o600)
        p_prof = _run_cmd(
            [
                sys.executable,
                "-c",
                "import sys; sys.path.insert(0, sys.argv[1]); from tt import paths; print(paths.state)",
                str(SRC_DIR),
            ],
            env_extra={"TT_PROFILE": str(tmp_local)},
        )
        self.assertEqual(p_prof.returncode, 0, p_prof.stderr)

        # 2. pipelines.json.example loads cleanly via tt.ui.pipelines
        pipe_data = json.loads(EXAMPLE_PIPELINES_JSON.read_text(encoding="utf-8"))
        self.assertEqual(pipe_data["version"], 1)
        for bp in pipe_data["pipelines"]:
            ok, errs = pipelines_mod.validate_blueprint(bp)
            self.assertTrue(ok, f"blueprint invalid: {errs}")
        loaded = pipelines_mod.load_pipelines(EXAMPLE_PIPELINES_JSON)
        self.assertTrue(loaded["ok"])
        self.assertIn("software-lite", [p["id"] for p in loaded["pipelines"]])

        # 3. hub-mcp-client-configs.json covers all 9 Hub MCP tools and target clients
        mcp_data = json.loads(EXAMPLE_HUB_MCP_JSON.read_text(encoding="utf-8"))
        self.assertEqual(mcp_data["schema"], "tracking-task.hub-mcp-client-configs/1")
        self.assertEqual(len(mcp_data["tools"]), 9)
        for client in ("claude-code", "codex", "antigravity", "gemini-cli", "grok"):
            self.assertIn(client, mcp_data["clients"])


if __name__ == "__main__":
    unittest.main()
