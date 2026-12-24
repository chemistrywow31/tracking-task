"""`tt sense` takes its routing from config, and a wrapper script can keep an older contract through seams.

Covers: bot classification and the dispatcher panel, the session-key prefix and live stage of a matched
worker, SRE task events arriving by mail, the hub-sync and lock pairing rules, and the four module-level
seams (`PROG`, `PS_FILE_FLAGS`, `SUMMARY_ADAPTER`, `ESCALATION_HOOK`) plus `tt sync sense` forwarding.
"""

from __future__ import annotations

import argparse
import contextlib
import dataclasses
import importlib
import io
import json
import os
import socket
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
hub_store = importlib.import_module("tt.hub.store")
sre_events = importlib.import_module("tt.hub.sre_events")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")
migrate_mod = importlib.import_module("tt.migrate")

NOW = 1_800_000_000
PEM_HEADER = "-----" + "BEGIN RSA " + "PRIVATE KEY-----"  # built from pieces: no key-shaped literal is stored

WORKER_PS = """
api-deploy-pr11 · my-api · host=local · active 1m ago · under bot ApiLead
  branch feat/pr11 PR #11
  agent codex working, 1m

scope: local
"""

BOTS_PS = """
Router · Bots (folder) · host=local · active 0m ago · home of bot Router
agent codex working, 0m ago
  last asked: hand out the next task

ApiLead · Bots (folder) · host=local · active 1m ago · home of bot ApiLead
agent codex working, 1m ago
  last asked: oversee the pagination work

Reviewer · Bots (folder) · host=local · active 2m ago · home of bot Reviewer
agent codex working, 2m ago
  last asked: review the open change

scope: local
"""


class _SenseSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sense-seams-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.tasks_db = self.root / "tasks.sqlite3"
        self.hub_db = self.root / "hub.sqlite3"
        self.alerts_dir = self.root / "alerts"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)
        for name in ("TT_RUNNER_CLI", "TT_HUB_URL", "TT_HUB_TOKEN", "TT_HUB_TOKEN_FILE", "TT_HUB_CLIENT_ENV", "TT_SENSE_LOCK"):
            os.environ.pop(name, None)
        aliases = mock.patch.dict(cfg_mod.ENV_ALIASES, clear=True)
        aliases.start()
        self.addCleanup(aliases.stop)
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

    def argv(self, ps_text: str, *extra: str, now: int = NOW) -> list[str]:
        ps_file = self.root / "ps.txt"
        ps_file.write_text(ps_text, encoding="utf-8")
        return [
            "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
            "--ps-file", str(ps_file), "--alerts-dir", str(self.alerts_dir), "--now", str(now),
            "--no-sync", "--no-gh", "--lock-file", "none", *extra,
        ]  # fmt: skip

    def sense(self, ps_text: str = "scope: local\n", *extra: str, cfg=None, now: int = NOW) -> dict:
        args: argparse.Namespace = sense_cli.build_parser().parse_args(self.argv(ps_text, *extra, now=now))
        return sense_cli.run_sense(args, config=cfg or self.cfg)

    def tasks_rows(self, sql: str, params: tuple = ()) -> list[dict]:
        conn = sqlite3.connect(str(self.tasks_db))
        conn.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in conn.execute(sql, params).fetchall()]
        finally:
            conn.close()

    def sense_state(self) -> dict:
        with hub_store.connect_hub(self.hub_db, config=self.cfg) as hconn:
            return {r["key"]: r["value"] for r in hconn.execute("SELECT key, value FROM sense_state").fetchall()}

    def inbox(self, bot: str) -> list[dict]:
        return hub_store.mail_inbox(self.hub_db, to_agent=bot, status="all", limit=100, config=self.cfg)


class BotRoutingFromConfigTests(_SenseSandbox):
    def routed(self):
        return dataclasses.replace(
            self.cfg,
            dispatcher_bot="bot:Router",
            dispatcher_senders=("ext:Planner",),
            coordinator_bots=("bot:Reviewer",),
            ops_project="factory-ops",
        )

    def test_roles_come_from_the_config_and_nothing_else(self) -> None:
        cfg = self.routed()
        self.assertEqual(sense_cli._classify_bot("Router", cfg), ("factory-ops", "dispatcher"))
        self.assertEqual(sense_cli._classify_bot("bot:Planner", cfg), ("factory-ops", "dispatcher"))
        self.assertEqual(sense_cli._classify_bot("ApiLead", cfg), ("my-api", "project_bot"))
        self.assertEqual(sense_cli._classify_bot("Reviewer", cfg), ("factory-ops", "coordinator"))
        self.assertEqual(sense_cli._classify_bot("Somebody-New", cfg), ("factory-ops", "coordinator"))
        # Without the routing keys the very same names are ordinary coordinators of the default ops project
        self.assertEqual(sense_cli._classify_bot("Router", self.cfg), ("ops", "coordinator"))
        self.assertEqual(sense_cli._dispatcher_names(self.cfg), frozenset({sense_cli._bare_agent(self.cfg.escalation_bot)}))

    def test_bots_at_home_are_listed_with_their_role_and_the_dispatcher_panel_is_stored(self) -> None:
        summary = self.sense(BOTS_PS, cfg=self.routed())
        roles = {b["name"]: (b["project"], b["role"]) for b in summary["active_bots"]}
        self.assertEqual(
            roles,
            {"Router": ("factory-ops", "dispatcher"), "ApiLead": ("my-api", "project_bot"), "Reviewer": ("factory-ops", "coordinator")},
        )
        self.assertEqual(summary["active_bots_count"], 3)
        self.assertEqual(summary["active_workers_count"], 0)  # a bot at home is not a project worker
        self.assertTrue(summary["dispatcher_status"]["active"])
        stored = self.sense_state()
        self.assertEqual(json.loads(stored["active_bots_json"]), summary["active_bots"])
        self.assertEqual(json.loads(stored["dispatcher_status_json"]), summary["dispatcher_status"])

    def test_the_summary_speaks_in_generic_terms(self) -> None:
        summary = self.sense(BOTS_PS)
        for key in ("runner_ok", "remote_hub_online", "active_bots", "dispatcher_status", "dispatch_skips", "sre_ingested", "auto_closed_parents"):
            self.assertIn(key, summary)
        self.assertFalse(summary["dispatcher_status"]["active"])
        stored = self.sense_state()
        self.assertEqual(stored["remote_hub_online"], "false")
        self.assertEqual(stored[hub_store.remote_host_state_key(self.cfg)], "false")


class MatchedWorkerTests(_SenseSandbox):
    def setUp(self) -> None:
        super().setUp()
        migrate_mod.ensure_ai_native(self.tasks_db)  # the opt-in side tables that hold worker sessions

    def test_live_stage_and_the_session_key_prefix_follow_the_runner_name(self) -> None:
        self.add_task("api-11", "running", "pr=11|stage=deploy", title="Deploy PR #11")
        summary = self.sense(WORKER_PS)
        task = {t["id"]: t for t in summary["tasks"]}["api-11"]
        self.assertEqual((task["live_state"], task["live_worker"], task["live_stage"]), ("live", "api-deploy-pr11", "deploy"))
        self.assertEqual(
            [r["session_key"] for r in self.tasks_rows("SELECT session_key FROM harness_session WHERE state = 'active'")],
            ["runner:api-deploy-pr11"],
        )

        named = dataclasses.replace(self.cfg, runner_name="Fleet")
        self.sense(WORKER_PS, cfg=named, now=NOW + 10)
        keys = {r["session_key"]: r["state"] for r in self.tasks_rows("SELECT session_key, state FROM harness_session")}
        self.assertEqual(keys.get("fleet:api-deploy-pr11"), "active")

    def test_dry_run_writes_no_session_and_no_state(self) -> None:
        self.add_task("api-11", "running", "pr=11|stage=deploy", title="Deploy PR #11")
        summary = self.sense(WORKER_PS, "--dry-run")
        self.assertEqual(summary["active_workers_count"], 1)
        self.assertEqual(self.tasks_rows("SELECT session_key FROM harness_session"), [])
        self.assertFalse(self.hub_db.exists() and "summary_json" in self.sense_state())


class SreEventIngestionTests(_SenseSandbox):
    def setUp(self) -> None:
        super().setUp()
        self.cfg = dataclasses.replace(
            self.cfg,
            remote_host="build-box",
            sre=dataclasses.replace(self.cfg.sre, project="infra", runners=("operator", "fleet"), backup_runner="fleet", backup_bot="bot:Deployer"),
            confidential=dataclasses.replace(self.cfg.confidential, task_prefixes=("vault-",)),
        )

    def post(self, event: dict, **mail) -> str:
        fields = {
            "from_agent": "sys:remote-operator",
            "to_agent": self.cfg.sre.event_recipient,
            "subject": f"sre event {event.get('op')}",
            "body": json.dumps(event),
        }
        fields.update(mail)
        return hub_store.mail_send(self.hub_db, now=NOW - 5, config=self.cfg, **fields)["mail"]["id"]

    def test_an_event_fills_in_the_configured_defaults_and_survives_the_round_trip(self) -> None:
        event = sre_events.build_sre_task_event("add", task_id="infra-1", title="Renew the certificate", stage="ship", ts=NOW, config=self.cfg)
        self.assertEqual((event["project"], event["runner"], event["host"], event["stage"]), ("infra", "operator", "build-box", "deploy"))
        self.assertEqual(sre_events.parse_sre_task_event(json.dumps(event), config=self.cfg), event)
        self.assertIsNone(sre_events.parse_sre_task_event("just a note", config=self.cfg))
        self.assertIsNone(sre_events.parse_sre_task_event(json.dumps({**event, "schema_version": 99}), config=self.cfg))
        with self.assertRaises(ValueError):
            sre_events.build_sre_task_event("explode", config=self.cfg)
        with self.assertRaises(hub_store.ConfidentialRedLineError):
            sre_events.build_sre_task_event("add", task_id="vault-1", title="x", config=self.cfg)
        with self.assertRaises(hub_store.SecretLeakError):
            sre_events.build_sre_task_event("add", task_id="infra-2", title="x", note=PEM_HEADER, config=self.cfg)

    def test_a_mailed_event_becomes_a_ledger_task_exactly_once(self) -> None:
        event = sre_events.build_sre_task_event(
            "add", task_id="infra-1", title="Renew the certificate", state="running", priority="P1", ts=NOW - 5, config=self.cfg
        )
        mail_id = self.post(event)
        summary = self.sense(cfg=self.cfg)
        self.assertEqual(summary["sre_ingested"], 1)
        row = self.tasks_rows("SELECT * FROM task WHERE id = 'infra-1'")[0]
        self.assertEqual((row["project"], row["title"], row["state"]), ("infra", "Renew the certificate", "running"))
        meta = hub_store.parse_meta(row["handoff_ref"])
        self.assertEqual((meta["stage"], meta["runner"], meta["host"]), ("deploy", "operator", "build-box"))
        receipt = next(m for m in self.inbox(self.cfg.sre.event_recipient) if m["id"] == mail_id)
        self.assertEqual((receipt["status"], receipt["receipt_note"]), ("acked", "ingested:infra-1:add"))

        again = self.sense(cfg=self.cfg, now=NOW + 10)
        self.assertEqual(again["sre_ingested"], 0)
        self.assertEqual(len(self.tasks_rows("SELECT id FROM task")), 1)

    def test_a_confidential_event_is_acknowledged_as_rejected_and_never_written(self) -> None:
        forged = {"schema_version": 1, "op": "add", "task_id": "vault-7", "project": "infra", "title": "sealed work", "ts": NOW - 5}
        mail_id = self.post(forged)
        summary = self.sense(cfg=self.cfg)
        self.assertEqual(summary["sre_ingested"], 0)
        self.assertEqual(self.tasks_rows("SELECT id FROM task"), [])
        receipt = next(m for m in self.inbox(self.cfg.sre.event_recipient) if m["id"] == mail_id)
        self.assertEqual((receipt["status"], receipt["receipt_note"]), ("acked", "rejected:redline"))


class HubSyncPairingTests(_SenseSandbox):
    def paired(self, **hub_sync):
        fields = {"url": "", "token_file": self.root / "no-token", "client_env": self.root / "no-client.env"}
        fields.update(hub_sync)
        return dataclasses.replace(
            self.cfg, paired_hub_db=self.hub_db, hub_sync=dataclasses.replace(self.cfg.hub_sync, **fields)
        )

    def sync(self, cfg, hub_db: Path | None = None, **kw) -> dict:
        opts = {"dry_run": False, "no_sync": False, "now": NOW, "config": cfg}
        opts.update(kw)
        return sense_cli._maybe_run_hub_sync(hub_db or self.hub_db, **opts)

    def test_switched_off_unpaired_and_unconfigured_never_reach_the_network(self) -> None:
        cfg = self.paired(url="https://hub.example.invalid")
        with mock.patch.object(sense_cli.sync_client, "_http_json", side_effect=AssertionError("network used")):
            self.assertEqual(self.sync(cfg, dry_run=True), {"ran": False, "reason": "disabled"})
            self.assertEqual(self.sync(cfg, no_sync=True), {"ran": False, "reason": "disabled"})
            self.assertEqual(self.sync(cfg, self.root / "copy-of-hub.sqlite3"), {"ran": False, "reason": "unpaired_hub_db"})
            self.assertEqual(self.sync(cfg), {"ran": False, "reason": "unconfigured"})  # an address but no credential
            self.assertEqual(self.sync(self.paired()), {"ran": False, "reason": "unconfigured"})

    def test_the_paired_hub_syncs_and_an_endpoint_named_in_the_environment_syncs_any_hub(self) -> None:
        token = self.root / "token"
        token.write_text("credential-0123456789abcdef-0123\n", encoding="utf-8")
        cfg = self.paired(url="https://hub.example.invalid", token_file=token)
        seen: list[tuple[str, str]] = []

        def fake_http(url, bearer, method="GET", payload=None, *, timeout=0.0):
            seen.append((method, url.split("?")[0]))
            return {"ok": True, "decisions": [], "mailbox": []}

        with mock.patch.object(sense_cli.sync_client, "_http_json", side_effect=fake_http):
            res = self.sync(cfg)
            self.assertEqual((res["ran"], res["ok"], res["ts"]), (True, True, NOW))
            self.assertEqual(seen, [("POST", "https://hub.example.invalid/api/sync/push"), ("GET", "https://hub.example.invalid/api/sync/pull")])
            other = self.root / "copy-of-hub.sqlite3"
            self.assertEqual(self.sync(cfg, other)["reason"], "unpaired_hub_db")
            with mock.patch.dict(os.environ, {"TT_HUB_URL": "https://explicit.example.invalid"}):
                self.assertTrue(self.sync(cfg, other)["ran"])
            self.assertEqual(seen[-1][1], "https://explicit.example.invalid/api/sync/pull")

    def test_an_unreachable_hub_is_reported_and_does_not_stop_the_pass(self) -> None:
        token = self.root / "token"
        token.write_text("credential-0123456789abcdef-0123\n", encoding="utf-8")
        cfg = self.paired(url="https://hub.example.invalid", token_file=token)
        with mock.patch.object(sense_cli.sync_client, "_http_json", side_effect=RuntimeError("Network error calling hub: refused")):
            res = self.sync(cfg)
        self.assertEqual((res["ran"], res["ok"]), (True, False))
        self.assertIn("refused", res["error"])


class HubSyncIsolationTests(HubSyncPairingTests):
    """A hub sync that fails in any way is a line in `last_hub_sync`; the sensing pass itself goes on."""

    def synced_cfg(self, url: str = "http://hub.example.invalid"):
        token = self.root / "token"
        token.write_text("credential-0123456789abcdef-0123\n", encoding="utf-8")
        return self.paired(url=url, token_file=token)

    def full_pass(self, cfg) -> dict:
        self.add_task("api-11", "running", "pr=11|stage=deploy", title="Deploy PR #11")
        ps_file = self.root / "ps.txt"
        ps_file.write_text(WORKER_PS, encoding="utf-8")
        argv = [
            "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML),
            "--ps-file", str(ps_file), "--alerts-dir", str(self.alerts_dir), "--now", str(NOW),
            "--no-gh", "--lock-file", "none",
        ]  # fmt: skip
        return sense_cli.run_sense(sense_cli.build_parser().parse_args(argv), config=cfg)

    def last_hub_sync(self) -> dict:
        return json.loads(self.sense_state()["last_hub_sync"])

    def serve(self, handler) -> str:
        """A loopback peer: `handler(conn)` runs once the whole request has arrived."""
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        self.addCleanup(listener.close)

        def read_request(conn) -> None:
            # Headers and body arrive in separate packets: closing with the body unread makes the
            # kernel answer with a reset, and the client then sees that instead of the reply
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = conn.recv(65536)
                if not chunk:
                    return
                data += chunk
            head, _sep, body = data.partition(b"\r\n\r\n")
            length = 0
            for line in head.split(b"\r\n")[1:]:
                name, _colon, value = line.partition(b":")
                if name.strip().lower() == b"content-length":
                    length = int(value.strip())
            while len(body) < length:
                chunk = conn.recv(65536)
                if not chunk:
                    return
                body += chunk

        def loop() -> None:
            while True:
                try:
                    conn, _addr = listener.accept()
                except OSError:
                    return
                with conn:
                    try:
                        conn.settimeout(2.0)
                        read_request(conn)
                        handler(conn)
                    except OSError:
                        pass

        threading.Thread(target=loop, daemon=True).start()
        return f"http://127.0.0.1:{listener.getsockname()[1]}"

    def test_a_reply_cut_off_mid_body_is_recorded_and_the_pass_still_senses(self) -> None:
        # The header promises 5000 bytes, 9 arrive, then the hub hangs up (restarted mid-reply)
        cut = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n" + b'{"ok": tr'
        summary = self.full_pass(self.synced_cfg(self.serve(lambda conn: conn.sendall(cut))))
        self.assertEqual(summary["active_workers_count"], 1)  # the pass went on to sense
        res = self.last_hub_sync()
        self.assertEqual((res["ran"], res["ok"]), (True, False))
        self.assertIn("IncompleteRead", res["error"])

    def test_a_locked_hub_database_is_recorded_and_the_pass_still_senses(self) -> None:
        locked = sqlite3.OperationalError("database is locked")
        with mock.patch.object(sense_cli.sync_client, "do_push", side_effect=locked):
            summary = self.full_pass(self.synced_cfg())
        self.assertEqual(summary["active_workers_count"], 1)
        res = self.last_hub_sync()
        self.assertEqual((res["ran"], res["ok"]), (True, False))
        self.assertIn("OperationalError: database is locked", res["error"])

    def test_an_unreadable_credential_file_is_recorded_not_raised(self) -> None:
        cfg = self.synced_cfg()
        cfg.hub_sync.token_file.write_text("", encoding="utf-8")
        res = self.sync(cfg)
        self.assertEqual((res["ran"], res["ok"]), (True, False))
        self.assertIn("token file is empty", res["error"])

    def test_a_hub_that_never_answers_cannot_outlast_the_budget(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)
        url = self.serve(lambda conn: release.wait(20.0))
        started = time.monotonic()
        with mock.patch.object(sense_cli, "HUB_SYNC_BUDGET_SEC", 1.0):
            res = self.sync(self.synced_cfg(url))
        self.assertLess(time.monotonic() - started, 4.0)
        self.assertEqual((res["ran"], res["ok"]), (True, False))

    def test_the_budget_is_a_wall_clock_ceiling_whatever_the_sync_is_doing(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)

        def stuck(*_args, **_kwargs):  # e.g. a peer dripping one byte at a time, each inside its own timeout
            release.wait(20.0)
            return {}

        started = time.monotonic()
        with mock.patch.object(sense_cli, "HUB_SYNC_BUDGET_SEC", 0.3), mock.patch.object(sense_cli.sync_client, "do_push", side_effect=stuck):
            res = self.sync(self.synced_cfg())
        self.assertLess(time.monotonic() - started, 3.0)
        self.assertEqual((res["ran"], res["ok"]), (True, False))
        self.assertIn("exceeded its 0.3s budget", res["error"])


class LockPairingTests(_SenseSandbox):
    def lock_for(self, tasks_db: Path, cfg, *flags: str) -> Path | None:
        args = sense_cli.build_parser().parse_args(list(flags))
        return sense_cli._resolve_lock_path(args, tasks_db, cfg)

    def test_the_configured_lock_guards_the_configured_ledger_only(self) -> None:
        cfg = dataclasses.replace(self.cfg, sense_lock=self.root / "shared.lock", paired_tasks_db=self.tasks_db)
        self.assertEqual(self.lock_for(self.tasks_db, cfg), self.root / "shared.lock")
        other = self.root / "elsewhere" / "tasks.sqlite3"
        self.assertEqual(self.lock_for(other, cfg), other.parent / "tt-sense.lock")
        no_lock_key = dataclasses.replace(cfg, sense_lock=None)
        self.assertEqual(self.lock_for(self.tasks_db, no_lock_key), self.tasks_db.parent / "tt-sense.lock")

    def test_flags_override_and_a_dry_run_takes_no_lock(self) -> None:
        cfg = dataclasses.replace(self.cfg, sense_lock=self.root / "shared.lock", paired_tasks_db=self.tasks_db)
        self.assertIsNone(self.lock_for(self.tasks_db, cfg, "--dry-run"))
        for off in ("none", "off", ""):
            self.assertIsNone(self.lock_for(self.tasks_db, cfg, "--lock-file", off))
        self.assertEqual(self.lock_for(self.tasks_db, cfg, "--dry-run", "--lock-file", str(self.root / "mine.lock")), self.root / "mine.lock")

    def test_a_second_pass_on_a_held_lock_reports_skipped(self) -> None:
        lock = self.root / "held.lock"
        fd = sense_cli._try_acquire_lock(lock)
        self.assertIsNotNone(fd)
        try:
            argv = [a for a in self.argv("scope: local\n") if a not in ("--lock-file", "none")] + ["--lock-file", str(lock)]
            summary = sense_cli.run_sense(sense_cli.build_parser().parse_args(argv), config=self.cfg)
            self.assertEqual((summary["skipped"], summary["skip_reason"], summary["lock_file"]), (True, "already_running", str(lock)))
        finally:
            sense_cli._release_lock(fd)


class WrapperSeamTests(_SenseSandbox):
    def stalled_task(self) -> None:
        self.add_task("api-stalled", "running", "complexity=C1", title="Paginate list endpoint", last_at=NOW - 3600)
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute("UPDATE task SET runner = 'active' WHERE id = 'api-stalled'")
            conn.commit()

    def test_summary_adapter_shapes_what_is_returned_and_what_is_stored(self) -> None:
        plain = self.sense()
        self.assertNotIn("legacy_ok", plain)

        def adapter(summary: dict) -> dict:
            out = dict(summary)
            out["legacy_ok"] = out["runner_ok"]
            out["active_bots"] = [{"name": "rewritten"}]
            return out

        with mock.patch.object(sense_cli, "SUMMARY_ADAPTER", adapter):
            shaped = self.sense(now=NOW + 10)
        self.assertEqual((shaped["legacy_ok"], shaped["runner_ok"]), (plain["runner_ok"], plain["runner_ok"]))
        stored = self.sense_state()
        self.assertEqual(json.loads(stored["summary_json"])["legacy_ok"], plain["runner_ok"])
        self.assertEqual(json.loads(stored["active_bots_json"]), [{"name": "rewritten"}])

    def test_escalation_hook_replaces_the_built_in_escalation_mail(self) -> None:
        self.stalled_task()
        cfg = dataclasses.replace(self.cfg, sense=dataclasses.replace(self.cfg.sense, max_nudges=1))
        calls: list[dict] = []
        with mock.patch.object(sense_cli, "ESCALATION_HOOK", lambda **kw: calls.append(kw) or {"ok": True}):
            first = self.sense(cfg=cfg)
            self.assertEqual([(n["action"], n["nudge_count"], n["escalated"]) for n in first["nudges"]], [("nudged", 1, True)])
            second = self.sense(cfg=cfg, now=NOW + 31 * 60)
            self.assertEqual([n["action"] for n in second["nudges"]], ["escalated_capped"])
        self.assertEqual(len(calls), 1)
        call = calls[0]
        self.assertEqual((call["task_id"], call["project"], call["nudge_count"], call["owner_bot"]), ("api-stalled", "my-api", 1, "bot:ApiLead"))
        self.assertEqual((call["title"], call["now"], call["hub_db"], call["alerts_dir"]), ("Paginate list endpoint", NOW, self.hub_db, str(self.alerts_dir)))
        self.assertIs(call["config"], cfg)
        self.assertTrue(call["stall_reason"])
        # The owner still got the nudge; the built-in escalation mail and alert file were not produced
        self.assertEqual((len(self.inbox("bot:ApiLead")), len(self.inbox(cfg.escalation_bot))), (1, 0))
        self.assertFalse(self.alerts_dir.exists())

    def test_without_a_hook_the_escalation_bot_is_mailed(self) -> None:
        self.stalled_task()
        cfg = dataclasses.replace(self.cfg, sense=dataclasses.replace(self.cfg.sense, max_nudges=1))
        self.sense(cfg=cfg)
        self.assertEqual((len(self.inbox("bot:ApiLead")), len(self.inbox(cfg.escalation_bot))), (1, 1))
        self.assertEqual([p.name for p in self.alerts_dir.iterdir()], ["stall_api-stalled.json"])

    def test_ps_file_flags_and_prog_are_set_by_the_wrapper(self) -> None:
        ps_file = self.root / "ps.txt"
        ps_file.write_text("scope: local\n", encoding="utf-8")
        self.assertEqual(sense_cli.build_parser().prog, "tt sense")
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            sense_cli.build_parser().parse_args(["--legacy-ps-file", str(ps_file)])
        with mock.patch.object(sense_cli, "PS_FILE_FLAGS", (*sense_cli.PS_FILE_FLAGS, "--legacy-ps-file")), mock.patch.object(
            sense_cli, "PROG", "legacy-sense"
        ):
            parser = sense_cli.build_parser()
            self.assertEqual(parser.prog, "legacy-sense")
            for flag in ("--ps-file", "--runner-ps-file", "--legacy-ps-file"):
                self.assertEqual(parser.parse_args([flag, str(ps_file)]).ps_file, str(ps_file))

    def test_tt_sync_sense_runs_in_process_or_through_the_wrapper_command(self) -> None:
        ps_file = self.root / "ps.txt"
        ps_file.write_text("scope: local\n", encoding="utf-8")
        argv = ["--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML), "sense",
                "--ps-file", str(ps_file), "--dry-run", "--no-gh", "--json", "--now", str(NOW)]  # fmt: skip
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(sync_cli.main(argv), 0)
        self.assertEqual(json.loads(out.getvalue())["last_run_at"], NOW)

        seen = self.root / "seen.json"
        script = self.root / "wrapper.py"
        script.write_text(
            "import json, sys\n"
            f"open({str(seen)!r}, 'w').write(json.dumps(sys.argv[1:]))\n"
            "sys.exit(7)\n",
            encoding="utf-8",
        )
        with mock.patch.object(sync_cli, "SENSE_COMMAND", (sys.executable, str(script))):
            self.assertEqual(sync_cli.main(argv), 7)
        forwarded = json.loads(seen.read_text(encoding="utf-8"))
        self.assertEqual(forwarded[:6], ["--config", str(EXAMPLE_TOML), "--hub-db", str(self.hub_db), "--db", str(self.tasks_db)])
        self.assertEqual(forwarded[6:], ["--ps-file", str(ps_file), "--dry-run", "--no-gh", "--json", "--now", str(NOW)])


if __name__ == "__main__":
    unittest.main()
