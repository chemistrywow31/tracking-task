"""Tests for unified mailbox recipient guard across core, CLI, MCP, hubd, offline flush, and tt-sre."""

from __future__ import annotations

import dataclasses
import importlib
import io
import json
import os
import sqlite3
import stat
import sys
import tempfile
import time
import unittest
import uuid
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hubd = importlib.import_module("tt.hub.hubd")
mail_cli = importlib.import_module("tt.hub.mail_cli")
mcp_server = importlib.import_module("tt.hub.mcp_server")
sre_cli = importlib.import_module("tt.ops.sre_cli")
store = importlib.import_module("tt.hub.store")
sync_cli = importlib.import_module("tt.ops.sync_cli")
sync_client = importlib.import_module("tt.hub.sync_client")


class MailRecipientGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-mail-guard-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.hub_db = self.root / "hub.sqlite3"
        self.tasks_db = self.root / "tasks.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        patcher = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_all_valid_recipient_formats_including_cmo_grok_and_mail_reply_pass(self) -> None:
        cfg = dataclasses.replace(self.cfg, remote_host="hub-host")
        sample_uuid = str(uuid.UUID(int=0x11111111222243338444555555555555))
        valid_targets = [
            "bot:ApiLead",
            "bot:Sec-Audit-Lead",
            "bot:project_alpha.1",
            "ui:tt",
            "sys:tt-sense",
            "sys:tt-sre",
            "sys:tt-cmo",
            "cli:worker",
            "sre:worker",
            "cmo:worker",
            "grok:Ops",
            "claude:worker-1",
            "codex:reviewer",
            "notify:cron",
            "dispatch:task_sample_01",
            "session:sess-01",
            f"orca_session_id:{sample_uuid}",
            "claude_session_id:abc_123-xyz",
            "remote:hub-host:OpsLead",
            "remote:hub-host:bot:OpsLead",
            "hub-host:Deployer",
            "hub-host:bot:Deployer",
            "ext:Operator",
            "agent:runner-1",
            "worker:w1",
        ]
        for idx, target in enumerate(valid_targets):
            res = store.mail_send(
                self.hub_db,
                from_agent="bot:Coordinator",
                to_agent=target,
                subject=f"valid-{idx}",
                body="hello",
                now=1_800_000_000 + idx,
                config=cfg,
            )
            self.assertTrue(res["ok"], target)
            self.assertEqual(res["mail"]["to_agent"], target)

        # H3: mail_reply() back to cmo:worker and grok:Ops senders works cleanly
        for sender in ("cmo:worker", "grok:Ops"):
            orig = store.mail_send(
                self.hub_db,
                from_agent=sender,
                to_agent="bot:Coordinator",
                subject=f"from {sender}",
                body="status report",
                now=1_800_000_500,
                config=cfg,
            )["mail"]
            rep = store.mail_reply(
                self.hub_db,
                mail_id=orig["id"],
                from_agent="bot:Coordinator",
                body="acknowledged",
                now=1_800_000_510,
                config=cfg,
            )["mail"]
            self.assertEqual(rep["to_agent"], sender)

    def test_bare_names_whitespace_bad_prefixes_remote_case_and_placeholders_rejected(self) -> None:
        cfg = dataclasses.replace(self.cfg, remote_host="hub-host")
        bad_targets = [
            "",
            "   ",
            " bot:ApiLead",
            "bot:ApiLead ",
            "bot:ApiLead\n",
            "bot:ApiLead\t",
            "Ops",
            "ApiLead",
            "Lead",
            "bot:",
            "bot:Lead",
            "bot:lead",
            "bot:LEAD",
            "BOT:Lead",
            "BOT:Ops",
            "BadPrefix:worker",
            "123:worker",
            "1_session_id:abc",
            "_session_id:abc",
            "bot:TBD",
            "bot:tbd",
            "bot:TODO",
            "bot:Placeholder",
            "bot:Example",
            "bot:Unknown",
            "bot:<name>",
            "bot:<...>",
            "bot:{owner}",
            "remote:hub-host:Lead",
            "remote:hub-host:bot:TBD",
            "remote:hub-host:Bot:Ops",
            "remote:hub-host:BOT:Ops",
            "remote:hub-host:foo:bar",
            "hub-host:Lead",
            "hub-host:Bot:Ops",
            "bot:Api Lead",
        ]
        service = hubd.HubService(self.hub_db, config=cfg)

        for target in bad_targets:
            with self.assertRaises(ValueError, msg=f"core accepted {target!r}") as cm:
                store.mail_send(
                    self.hub_db,
                    from_agent="bot:Coordinator",
                    to_agent=target,
                    subject="s",
                    body="b",
                    config=cfg,
                )
            self.assertIn("invalid recipient", str(cm.exception).lower())

            err_buf = io.StringIO()
            with redirect_stderr(err_buf):
                rc = mail_cli.main(
                    [
                        "--db", str(self.hub_db),
                        "--config", str(EXAMPLE_TOML),
                        "send",
                        "--from", "bot:Coordinator",
                        "--to", target,
                        "--subject", "s",
                        "--body", "b",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 2, f"CLI accepted {target!r}")
            cli_payload = json.loads(err_buf.getvalue())
            self.assertFalse(cli_payload["ok"])
            self.assertIn("invalid recipient", cli_payload["error"].lower())

            mcp_payload, is_err = mcp_server.call_tool(
                "mail_send",
                {"from_agent": "bot:Coordinator", "to_agent": target, "subject": "s", "body": "b"},
                str(self.hub_db),
                str(self.tasks_db),
                config=cfg,
            )
            self.assertTrue(is_err, f"MCP accepted {target!r}")
            self.assertFalse(mcp_payload["ok"])
            self.assertIn("invalid recipient", mcp_payload["error"].lower())

            status, http_body = service.mail_send(
                {"from_agent": "bot:Coordinator", "to_agent": target, "subject": "s", "body": "b"}
            )
            self.assertEqual(status, 400, f"hubd accepted {target!r}")
            self.assertFalse(http_body["ok"])

        with sqlite3.connect(str(self.hub_db)) as conn:
            count = conn.execute("SELECT COUNT(*) FROM mailbox").fetchone()[0]
        self.assertEqual(count, 0)

    def test_bare_name_error_includes_actionable_prefix_hint(self) -> None:
        with self.assertRaises(ValueError) as cm:
            store.validate_mail_recipient("Ops", config=self.cfg)
        msg = str(cm.exception)
        self.assertIn("bot:Ops", msg)
        self.assertIn("prefix", msg.lower())
        # Digit-leading session_id prefix is neither valid nor routable to runner
        self.assertEqual(store.runner_route("1_session_id:abc", config=self.cfg), (None, None))

    def test_h4_offline_flush_revalidates_synced_invalid_mail_without_calling_runner(self) -> None:
        # Simulate legacy offline_queued mails imported via HubService.sync_push:
        # both placeholder 'bot:Lead' and padded ' bot:Ops ' (must NOT be stripped by sync_push)
        service = hubd.HubService(self.hub_db, config=self.cfg)
        now = int(time.time())
        status, body = service.sync_push(
            {
                "mailbox": [
                    {
                        "id": "mail_legacy_bad",
                        "from_agent": "ui:tt",
                        "to_agent": "bot:Lead",
                        "subject": "legacy stall",
                        "body": "old message",
                        "status": "pending",
                        "delivery_state": "offline_queued",
                        "created_at": now - 60,
                    },
                    {
                        "id": "mail_legacy_ws",
                        "from_agent": "ui:tt",
                        "to_agent": " bot:Ops ",
                        "subject": "legacy padded",
                        "body": "padded recipient",
                        "status": "pending",
                        "delivery_state": "offline_queued",
                        "created_at": now - 50,
                    },
                ]
            }
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["accepted_mailbox"], 2)

        runner_log = self.root / "runner.log"
        fake_runner = self.root / "fake-runner"
        fake_runner.write_text(f"#!/bin/sh\necho called >> {runner_log}\nexit 0\n", encoding="utf-8")
        os.chmod(fake_runner, stat.S_IRWXU)

        with mock.patch.dict(os.environ, {"TT_RUNNER_CLI": str(fake_runner), "TT_MAIL_SKIP_WAKE": ""}):
            dry = store.mail_flush_offline(self.hub_db, dry_run=True, now=now, config=self.cfg)
            self.assertEqual((dry["queued_count"], dry["invalid_recipient"], dry["would_retry"]), (2, 2, 0))
            self.assertFalse(runner_log.exists())

            flushed = store.mail_flush_offline(self.hub_db, dry_run=False, now=now, config=self.cfg)
            self.assertEqual((flushed["delivered"], flushed["invalid_recipient"], flushed["still_offline"]), (0, 2, 0))
            self.assertFalse(runner_log.exists(), "runner CLI must never be called for invalid offline recipient")

            # Subsequent flush sees zero queued items (terminal failed state, no infinite retries)
            again = store.mail_flush_offline(self.hub_db, dry_run=False, now=now + 3600, config=self.cfg)
            self.assertEqual(again["queued_count"], 0)

        with sqlite3.connect(str(self.hub_db)) as conn:
            rows = {
                r[0]: (r[1], r[2], r[3])
                for r in conn.execute(
                    "SELECT id, to_agent, delivery_state, last_delivery_error FROM mailbox"
                ).fetchall()
            }
        self.assertEqual(rows["mail_legacy_bad"][1], "failed")
        self.assertIn("invalid_recipient:", rows["mail_legacy_bad"][2])
        self.assertEqual(rows["mail_legacy_ws"][0], " bot:Ops ")
        self.assertEqual(rows["mail_legacy_ws"][1], "failed")
        self.assertIn("invalid_recipient:", rows["mail_legacy_ws"][2])

    def test_h6_sre_cli_with_empty_config_writes_valid_sender_and_supports_local_progress(self) -> None:
        empty_cfg_path = self.root / "empty-factory.toml"
        empty_cfg_path.write_text("", encoding="utf-8")
        empty_cfg = cfg_mod.load_config(empty_cfg_path)
        sync_cli.ensure_tasks_db(self.tasks_db)

        # 1) tt sre dispatch on empty config falls back to valid non-empty sender and sync_push returns 200
        out_disp = io.StringIO()
        with redirect_stdout(out_disp):
            rc_disp = sre_cli.main(
                [
                    "--db", str(self.tasks_db),
                    "--hub-db", str(self.hub_db),
                    "--config", str(empty_cfg_path),
                    "dispatch",
                    "my-app",
                    "deploy build 42",
                    "--task-id", "app-sre-1",
                    "--create-task",
                ]
            )
        self.assertEqual(rc_disp, 0)
        disp_payload = json.loads(out_disp.getvalue())
        self.assertEqual(disp_payload["mail"]["mail"]["from_agent"], "sys:tt")

        decisions, mailbox, _ = sync_client.collect_push_payload(self.hub_db, config=empty_cfg)
        remote_db = self.root / "remote-hub.sqlite3"
        remote_service = hubd.HubService(remote_db, config=empty_cfg)
        st_push, body_push = remote_service.sync_push({"decisions": decisions, "mailbox": mailbox})
        self.assertEqual(st_push, 200, body_push)
        self.assertEqual(body_push["accepted_mailbox"], 1)

        # 2) tt sre start without --to / --no-mail on empty config skips mail cleanly & updates local task
        out_start = io.StringIO()
        with redirect_stdout(out_start):
            rc_start = sre_cli.main(
                [
                    "--db", str(self.tasks_db),
                    "--hub-db", str(self.hub_db),
                    "--config", str(empty_cfg_path),
                    "start",
                    "app-sre-1",
                    "--summary", "starting deploy",
                ]
            )
        self.assertEqual(rc_start, 0)
        start_payload = json.loads(out_start.getvalue())
        self.assertTrue(start_payload["mail"]["skipped"])
        self.assertEqual(start_payload["mail"]["reason"], "no_owner_bot_configured")
        self.assertTrue(start_payload["task"]["updated"])

        # 3) Explicit invalid --to values (placeholder, padded whitespace, empty) MUST fail with rc=2
        #    and write zero rows on both `dispatch` and `start` (never strip, fallback, or silently skip).
        with sqlite3.connect(str(self.hub_db)) as conn:
            before_count = conn.execute("SELECT COUNT(*) FROM mailbox").fetchone()[0]
        for bad_to in ("bot:Lead", " bot:Ops ", "   ", ""):
            for sub_argv in (
                ["dispatch", "my-app", "bad deploy", "--to", bad_to],
                ["start", "app-sre-1", "--to", bad_to, "--summary", "bad recipient"],
            ):
                err_bad = io.StringIO()
                with redirect_stderr(err_bad):
                    rc_bad = sre_cli.main(
                        [
                            "--db", str(self.tasks_db),
                            "--hub-db", str(self.hub_db),
                            "--config", str(empty_cfg_path),
                            *sub_argv,
                        ]
                    )
                self.assertEqual(rc_bad, 2, f"accepted {sub_argv!r}")
                self.assertIn("invalid recipient", err_bad.getvalue().lower(), f"missing error for {sub_argv!r}")
        with sqlite3.connect(str(self.hub_db)) as conn:
            after_count = conn.execute("SELECT COUNT(*) FROM mailbox").fetchone()[0]
        self.assertEqual(after_count, before_count)

    def test_relay_auto_dispatch_skips_unmapped_placeholder_recipient_cleanly(self) -> None:
        sync_cli.ensure_tasks_db(self.tasks_db)
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES ('orphan-1', 'orphan', 'Task without owner', 'ready', 'harness', 1, 'start', 'add',
                          1800000000, 1800086400, 'complexity=C1', 0, 'idle', 1, 1.0, 0, 0)
                """
            )
            conn.commit()
        cfg = dataclasses.replace(self.cfg, default_owner_bot="bot:Lead")
        res = store.relay_auto_dispatch(
            self.tasks_db,
            self.hub_db,
            task_id="orphan-1",
            reason="new_ready",
            now=1_800_000_010,
            live_worker_projects=set(),
            config=cfg,
        )
        self.assertFalse(res["dispatched"])
        self.assertEqual(res["skip_reason"], "invalid_recipient")


if __name__ == "__main__":
    unittest.main()
