"""Comprehensive unit & integration tests for deploy/selfhost-hub/hub-webhook-pusher."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import http.server
import importlib.machinery
import importlib.util
import json
import os
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

SELFHOST_DIR = Path(__file__).resolve().parent
PUSHER_SCRIPT = SELFHOST_DIR / "hub-webhook-pusher"
PLIST_TEMPLATE = SELFHOST_DIR / "com.tt.hub-webhook-pusher.plist.template"
ENV_EXAMPLE = SELFHOST_DIR / "webhook-pusher-env.example"
INSTALL_SCRIPT = SELFHOST_DIR / "install-webhook-pusher.sh"


def _load_pusher_module() -> types.ModuleType:
    loader = importlib.machinery.SourceFileLoader("hub_webhook_pusher", str(PUSHER_SCRIPT))
    spec = importlib.util.spec_from_loader("hub_webhook_pusher", loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hub_webhook_pusher"] = mod
    loader.exec_module(mod)
    return mod


pusher = _load_pusher_module()

MAILBOX_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS mailbox (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  thread_ref TEXT,
  task_id TEXT,
  contract_path TEXT,
  scope TEXT NOT NULL DEFAULT 'global',
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'pending',
  delivery_state TEXT NOT NULL DEFAULT 'queued',
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  last_delivery_error TEXT,
  claimed_by TEXT,
  receipt_note TEXT,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  acked_at INTEGER
);
"""


def _init_hub_db(path: Path) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(MAILBOX_SCHEMA_SQL)
    conn.commit()
    conn.close()


def _insert_mail(
    db_path: Path,
    *,
    mail_id: str,
    to_agent: str = "sre:worker",
    from_agent: str = "bot:Lead",
    subject: str = "[sre:dispatch] Deploy task",
    body: str = "",
    task_id: str | None = None,
    contract_path: str | None = None,
    scope: str = "project:demo-app",
    priority: str = "normal",
    status: str = "pending",
    created_at: int = 1000,
    claimed_at: int | None = None,
    acked_at: int | None = None,
) -> None:
    conn = sqlite3.connect(str(db_path))
    conn.execute(
        "INSERT INTO mailbox ("
        "  id, from_agent, to_agent, subject, body, task_id, contract_path, "
        "  scope, priority, status, created_at, claimed_at, acked_at"
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            mail_id,
            from_agent,
            to_agent,
            subject,
            body,
            task_id,
            contract_path,
            scope,
            priority,
            status,
            created_at,
            claimed_at,
            acked_at,
        ),
    )
    conn.commit()
    conn.close()


def _write_env(path: Path, values: dict[str, str], *, mode: int = 0o600) -> Path:
    lines = ["# synthetic test webhook env"]
    for k, v in values.items():
        lines.append(f"{k}={v}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(path, mode)
    return path


def _synthetic_webhook_key() -> str:
    return "whk" + "_test_" + "alpha99_beta88_gamma77"


def _synthetic_secrets() -> list[tuple[str, str]]:
    """Construct high-confidence secret fixtures dynamically so static audit stays clean."""
    return [
        ("github_classic", "ghp" + "_" + "A1b2C3d4E5f6G7h8"),
        ("github_fine", "github" + "_pat_" + "11AA22BB33CC44DD"),
        ("api_sk", "sk" + "-" + "proj-" + ("a1B2c3D4" * 3)),
        ("slack_bot", "xox" + "b-" + "1234567890-abcdef"),
        ("slack_user", "xox" + "p-" + "1234567890-abcdef"),
        ("google_api", "AIza" + "SyDummyKeyMaterial123456"),
        ("aws_akia", "AKIA" + "IOSFODNN7EXAMPLE"),
        ("private_key", "-----BEGIN " + "RSA " + "PRIVATE " + "KEY-----\nMIIE..."),
        ("bearer_tok", "Bear" + "er " + "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"),
        ("webhook_key_eq", "WEBHOOK_" + "KEY=somevalue12345"),
    ]


class _MockWebhookReceiver:
    """Real local ThreadingHTTPServer recording requests and returning queued status codes."""

    def __init__(self, status_queue: list[int] | None = None, *, delay_sec: float = 0.0) -> None:
        self.received: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._status_queue = list(status_queue) if status_queue is not None else []
        self._delay_sec = delay_sec
        self._server = self._build_server()
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def _build_server(self) -> http.server.ThreadingHTTPServer:
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                with parent._lock:
                    parent.received.append(
                        {
                            "method": "GET",
                            "path": self.path,
                            "headers": {k.lower(): v for k, v in self.headers.items()},
                            "raw_body": b"",
                            "json": None,
                            "returned_status": 200,
                        }
                    )
                resp = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw_body = self.rfile.read(length) if length > 0 else b""
                if parent._delay_sec > 0:
                    time.sleep(parent._delay_sec)
                with parent._lock:
                    code = parent._status_queue.pop(0) if parent._status_queue else 200
                    parent.received.append(
                        {
                            "method": "POST",
                            "path": self.path,
                            "headers": {k.lower(): v for k, v in self.headers.items()},
                            "raw_body": raw_body,
                            "json": json.loads(raw_body.decode("utf-8")) if raw_body else None,
                            "returned_status": code,
                        }
                    )
                resp = json.dumps({"ok": 200 <= code <= 299}).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

        return http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)

    @property
    def url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}/webhook/sre"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=3)


class HubWebhookPusherTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-webhook-pusher-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.state_db = self.tmp_path / "state" / "webhook_pusher.sqlite3"
        self.env_file = self.tmp_path / "pusher.env"
        _init_hub_db(self.hub_db)
        # Keep tests hermetic from any developer-local factory.toml
        self._orig_factory_cfg = os.environ.get("TT_FACTORY_CONFIG")
        os.environ["TT_FACTORY_CONFIG"] = str(self.tmp_path / "nonexistent-factory.toml")
        self.addCleanup(self._restore_env)

    def _restore_env(self) -> None:
        if self._orig_factory_cfg is None:
            os.environ.pop("TT_FACTORY_CONFIG", None)
        else:
            os.environ["TT_FACTORY_CONFIG"] = self._orig_factory_cfg

    def _state_rows(self) -> dict[str, dict[str, Any]]:
        conn = sqlite3.connect(str(self.state_db))
        conn.row_factory = sqlite3.Row
        try:
            rows = conn.execute("SELECT * FROM webhook_deliveries").fetchall()
            return {str(r["task_id"]): dict(r) for r in rows}
        finally:
            conn.close()

    def _run_cli(self, *args: str, python_bin: str = sys.executable) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env["TT_FACTORY_CONFIG"] = str(self.tmp_path / "nonexistent-factory.toml")
        return subprocess.run(
            [python_bin, str(PUSHER_SCRIPT), *args],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )

    def test_recipient_and_op_allowlist_denylist_and_normalization(self) -> None:
        # 1. Valid JSON op=add (high -> P1)
        _insert_mail(
            self.hub_db,
            mail_id="m-add",
            to_agent="  SRE:Worker ",
            subject="Dispatch job",
            body=json.dumps(
                {
                    "op": "add",
                    "task_id": "t-add",
                    "project": "web-api",
                    "priority": "high",
                    "commit_sha": "abc1234",
                    "deploy_card_path": "docs/deploy/t-add.md",
                    "summary": "x" * 620,
                }
            ),
            created_at=1000,
        )
        # 2. Valid JSON op=dispatch (critical -> P0)
        _insert_mail(
            self.hub_db,
            mail_id="m-dispatch",
            to_agent="sre:primary",
            subject="Deploy now",
            body=json.dumps(
                {
                    "op": "dispatch",
                    "task_id": "t-dispatch",
                    "project": "worker-svc",
                    "priority": "critical",
                    "summary": "Roll out v2",
                }
            ),
            created_at=1001,
        )
        # 3. Valid JSON without op, but eligible subject prefix
        _insert_mail(
            self.hub_db,
            mail_id="m-json-prefix",
            to_agent="sre:worker",
            subject="[tt-sre:add] Deploy billing",
            body=json.dumps({"task_id": "t-json-prefix", "project": "billing", "priority": "low"}),
            created_at=1002,
        )
        # 4. Valid plain text with eligible prefix
        _insert_mail(
            self.hub_db,
            mail_id="m-plain-ok",
            to_agent="sre:worker",
            subject="[TT-SRE:DISPATCH] Deploy static site",
            body="Roll out commit 99aa88bb to edge",
            task_id="t-plain-ok",
            scope="project:static-site",
            priority="normal",
            created_at=1003,
        )
        # 5. Excluded JSON ops (must ALL be dropped, even with eligible subject prefix)
        for idx, bad_op in enumerate(("update", "done", "start", "block", "heartbeat", "ping", "ack", "reply")):
            _insert_mail(
                self.hub_db,
                mail_id=f"m-bad-op-{idx}",
                to_agent="sre:worker",
                subject="[sre:dispatch] Should be ignored",
                body=json.dumps({"op": bad_op, "task_id": f"t-bad-op-{idx}"}),
                created_at=1004,
            )
        # 6. Excluded JSON without op and without prefix
        _insert_mail(
            self.hub_db,
            mail_id="m-json-noprefix",
            to_agent="sre:worker",
            subject="FYI status",
            body=json.dumps({"task_id": "t-json-noprefix", "message": "hello"}),
            created_at=1005,
        )
        # 7. Excluded plain informational mail, replies, and heartbeat/update markers
        _insert_mail(
            self.hub_db,
            mail_id="m-plain-info",
            to_agent="sre:worker",
            subject="Just a note",
            body="FYI server looks healthy",
            created_at=1006,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-plain-reply",
            to_agent="sre:worker",
            subject="Re: [sre:dispatch] Deploy static site",
            body="On it now",
            created_at=1007,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-plain-hb",
            to_agent="sre:worker",
            subject="[sre:dispatch] heartbeat",
            body="alive",
            created_at=1008,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-plain-upd",
            to_agent="sre:worker",
            subject="[sre:dispatch] update: progress",
            body="step 2 finished",
            created_at=1009,
        )
        # 8. Excluded wrong recipient, non-pending status, and old historical mail (< watermark)
        _insert_mail(
            self.hub_db,
            mail_id="m-other-rcpt",
            to_agent="bot:Other",
            subject="[sre:dispatch] Wrong recipient",
            body=json.dumps({"op": "dispatch", "task_id": "t-other-rcpt"}),
            created_at=1010,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-claimed",
            to_agent="sre:worker",
            subject="[sre:dispatch] Already claimed",
            body=json.dumps({"op": "dispatch", "task_id": "t-claimed"}),
            status="claimed",
            created_at=1010,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-ancient",
            to_agent="sre:worker",
            subject="[sre:dispatch] Historical mail",
            body=json.dumps({"op": "dispatch", "task_id": "t-ancient"}),
            created_at=500,
        )

        # Fail-closed when WEBHOOK_RECIPIENTS is empty
        empty_cfg = pusher.PusherConfig(enabled=False, recipients=(), batch_window_sec=0, initial_lookback_sec=60)
        res_empty = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.tmp_path / "empty_state.sqlite3",
            cfg=empty_cfg,
            now=1020,
            dry_run_flag=True,
            hub_lib=None,
        )
        self.assertEqual(res_empty["polled_new"], 0)
        self.assertFalse(res_empty["would_send"])

        # Run with configured recipients
        cfg = pusher.PusherConfig(
            enabled=False,
            recipients=("sre:worker", "sre:primary"),
            batch_window_sec=0,
            initial_lookback_sec=60,
        )
        res = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg,
            now=1020,
            dry_run_flag=True,
            hub_lib=None,
        )
        self.assertTrue(res["would_send"])
        tasks = {t["task_id"]: t for t in res["payload"]["tasks"]}
        self.assertEqual(set(tasks.keys()), {"t-add", "t-dispatch", "t-json-prefix", "t-plain-ok"})
        self.assertEqual(tasks["t-add"]["op"], "dispatch")
        self.assertEqual(tasks["t-add"]["priority"], "P1")
        self.assertEqual(len(tasks["t-add"]["summary"]), 500)
        self.assertTrue(tasks["t-add"]["summary"].endswith("..."))
        self.assertEqual(tasks["t-dispatch"]["priority"], "P0")
        self.assertEqual(tasks["t-json-prefix"]["priority"], "P3")
        self.assertEqual(tasks["t-plain-ok"]["priority"], "P2")
        self.assertEqual(tasks["t-plain-ok"]["project"], "static-site")

    def test_three_layer_redline_interception_sends_zero_requests(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj,forbid-prefix-",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        # Layer 1 cases: confidential scope/project/task_id + configured forbidden patterns
        _insert_mail(
            self.hub_db,
            mail_id="m-conf-scope",
            scope="confidential:internal",
            body=json.dumps({"op": "dispatch", "task_id": "t-conf-scope", "project": "ok"}),
            created_at=1000,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-conf-proj",
            body=json.dumps({"op": "dispatch", "task_id": "t-conf-proj", "project": "ConfidentialVault"}),
            created_at=1001,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-forbid-pat",
            body=json.dumps({"op": "dispatch", "task_id": "forbid-prefix-99", "project": "web"}),
            created_at=1002,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-forbid-body",
            body=json.dumps({"op": "dispatch", "task_id": "t-forbid-body", "summary": "Touch RESTRICTED-PROJ db"}),
            created_at=1003,
        )
        # Layer 2 cases: all high-confidence secret patterns + self WEBHOOK_KEY leak
        for idx, (label, secret_val) in enumerate(_synthetic_secrets()):
            _insert_mail(
                self.hub_db,
                mail_id=f"m-sec-{idx}",
                body=json.dumps({"op": "dispatch", "task_id": f"t-sec-{label}", "summary": f"leak {secret_val}"}),
                created_at=1004 + idx,
            )
        _insert_mail(
            self.hub_db,
            mail_id="m-self-key",
            body=json.dumps({"op": "dispatch", "task_id": "t-self-key", "summary": f"oops {key_val}"}),
            created_at=1020,
        )

        # Custom hub_lib check_sre_redline (testing both dict and kwargs signatures + is_confidential_scope)
        class FakeHubLib:
            def check_sre_redline(self, item: dict[str, Any]) -> str | None:
                if "vendor-secret-zone" in str(item.get("contract_path") or ""):
                    return "blocked by hub_lib"
                return None

            def is_confidential_scope(self, scope: str) -> bool:
                return "private-bank" in scope.lower()

        _insert_mail(
            self.hub_db,
            mail_id="m-hublib-path",
            contract_path="cards/vendor-secret-zone/deploy.md",
            body=json.dumps({"op": "dispatch", "task_id": "t-hublib-path", "project": "ok"}),
            created_at=1021,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-hublib-scope",
            scope="project:private-bank",
            body=json.dumps({"op": "dispatch", "task_id": "t-hublib-scope", "project": "private-bank"}),
            created_at=1022,
        )

        res = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg,
            now=1030,
            hub_lib=FakeHubLib(),
        )
        self.assertEqual(len(receiver.received), 0)
        self.assertFalse(res["sent"])
        self.assertEqual(res["polled_new"], 0)
        self.assertEqual(len(res["blocked_redline"]), 4 + len(_synthetic_secrets()) + 1 + 2)

        # Ensure every blocked row is quarantined as blocked_redline and NEVER stores WEBHOOK_KEY
        rows = self._state_rows()
        for tid, row in rows.items():
            self.assertEqual(row["status"], "blocked_redline", tid)
            self.assertIsNone(row["pushed_at"])
            self.assertNotIn(key_val, str(row["last_error"] or ""))
            self.assertNotIn(key_val, str(row["payload_json"] or ""))

        # Layer 3 test: inject a tampered queued row directly into state DB (bypassing L1/L2)
        tampered_payload = {
            "task_id": "t-tampered-l3",
            "project": "web",
            "op": "dispatch",
            "priority": "P1",
            "commit_sha": "deadbeef",
            "deploy_card_path": "",
            "summary": f"injected {key_val}",
        }
        conn = sqlite3.connect(str(self.state_db))
        conn.execute(
            "INSERT INTO webhook_deliveries ("
            "  task_id, mail_id, recipient, project, op, priority, commit_sha, deploy_card_path, "
            "  summary, payload_json, status, first_seen_at, batch_ready_at, attempt_count, updated_at"
            ") VALUES ('t-tampered-l3', 'm-tamp', 'sre:worker', 'web', 'dispatch', 'P1', 'deadbeef', '', "
            "  'clean', ?, 'queued', 1031, 1031, 0, 1031)",
            (json.dumps(tampered_payload),),
        )
        conn.commit()
        conn.close()

        res_l3 = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg,
            now=1035,
            hub_lib=FakeHubLib(),
        )
        self.assertEqual(len(receiver.received), 0)
        self.assertFalse(res_l3["sent"])
        self.assertIn("L3", str(res_l3["error"] or ""))
        self.assertNotIn(key_val, json.dumps(res_l3))
        rows_after = self._state_rows()
        self.assertEqual(rows_after["t-tampered-l3"]["status"], "blocked_redline")

    def test_readonly_hub_db_and_0600_state_db(self) -> None:
        conn = pusher.connect_hub_readonly(self.hub_db)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                conn.execute(
                    "INSERT INTO mailbox (id, from_agent, to_agent, subject, body, created_at) "
                    "VALUES ('m-ro', 'a', 'b', 's', 'b', 1000)"
                )
        finally:
            conn.close()

        sconn = pusher.connect_state_db(self.state_db)
        sconn.close()
        mode = stat.S_IMODE(os.stat(self.state_db).st_mode)
        self.assertEqual(mode, 0o600)

    def test_coalescing_window_and_dedupe_across_duplicate_rows(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "20",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        # Task A arrives at t=1000 -> batch_ready_at=1020
        _insert_mail(
            self.hub_db,
            mail_id="m-a1",
            body=json.dumps({"op": "dispatch", "task_id": "t-a", "project": "alpha", "summary": "Deploy A"}),
            created_at=1000,
        )
        r1 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1000, hub_lib=None)
        self.assertEqual(r1["polled_new"], 1)
        self.assertFalse(r1["sent"])
        self.assertEqual(len(receiver.received), 0)

        # Task B arrives at t=1010 (batch_ready_at=1030) + duplicate mailbox row for Task A
        _insert_mail(
            self.hub_db,
            mail_id="m-b1",
            body=json.dumps({"op": "add", "task_id": "t-b", "project": "beta", "priority": "high", "summary": "Deploy B"}),
            created_at=1010,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-a-dup1",
            body=json.dumps({"op": "dispatch", "task_id": "t-a", "project": "alpha", "summary": "Duplicate A"}),
            created_at=1010,
        )
        r2 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1015, hub_lib=None)
        self.assertEqual(r2["polled_new"], 1)
        # Read-only Hub DB retains m-a1 pending alongside m-a-dup1 -> both skipped as duplicates for t-a
        self.assertEqual(r2["skipped_duplicate"], 2)
        self.assertEqual(len(receiver.received), 0)

        # At t=1020 (MIN(batch_ready_at) == 1020), BOTH Task A and Task B flush in ONE POST
        r3 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1020, hub_lib=None)
        self.assertTrue(r3["sent"])
        self.assertEqual(r3["http_status"], 200)
        self.assertEqual(len(receiver.received), 1)
        payload = receiver.received[0]["json"]
        self.assertEqual(payload["schema_version"], 1)
        self.assertEqual([t["task_id"] for t in payload["tasks"]], ["t-a", "t-b"])
        for t in payload["tasks"]:
            self.assertEqual(
                set(t.keys()),
                {"task_id", "project", "op", "priority", "commit_sha", "deploy_card_path", "summary"},
            )
            self.assertEqual(t["op"], "dispatch")

        # Duplicate mailbox row arriving AFTER HTTP 2xx must be ignored (pushed_at dedupe)
        _insert_mail(
            self.hub_db,
            mail_id="m-a-dup2",
            body=json.dumps({"op": "dispatch", "task_id": "t-a", "project": "alpha", "summary": "Late duplicate A"}),
            created_at=1025,
        )
        r4 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1050, hub_lib=None)
        self.assertEqual(r4["polled_new"], 0)
        # m-a1, m-b1, m-a-dup1, m-a-dup2 are all still pending in RO Hub DB and deduped
        self.assertEqual(r4["skipped_duplicate"], 4)
        self.assertEqual(len(receiver.received), 1)

        rows = self._state_rows()
        self.assertEqual(rows["t-a"]["status"], "pushed")
        self.assertEqual(rows["t-a"]["pushed_at"], 1020)
        self.assertEqual(rows["t-b"]["status"], "pushed")
        self.assertEqual(rows["t-b"]["pushed_at"], 1020)

    def test_exponential_backoff_30_120_300_failed_permanent_and_2xx_recovery(self) -> None:
        receiver = _MockWebhookReceiver(status_queue=[500, 502, 503, 504])
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        _insert_mail(
            self.hub_db,
            mail_id="m-retry",
            body=json.dumps({"op": "dispatch", "task_id": "t-retry", "project": "web", "summary": "Flaky"}),
            created_at=2000,
        )

        # Attempt 1 fails (500) -> retry_wait +30s (next_retry_at=2030)
        r1 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2000, hub_lib=None)
        self.assertFalse(r1["sent"])
        self.assertEqual(r1["http_status"], 500)
        row = self._state_rows()["t-retry"]
        self.assertEqual(row["status"], "retry_wait")
        self.assertEqual(row["attempt_count"], 1)
        self.assertEqual(row["next_retry_at"], 2030)
        self.assertIsNone(row["pushed_at"])

        # Not due at t=2029
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2029, hub_lib=None)
        self.assertEqual(len(receiver.received), 1)

        # Attempt 2 fails (502) at t=2030 -> retry_wait +120s (next_retry_at=2150)
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2030, hub_lib=None)
        row = self._state_rows()["t-retry"]
        self.assertEqual(row["status"], "retry_wait")
        self.assertEqual(row["attempt_count"], 2)
        self.assertEqual(row["next_retry_at"], 2150)

        # Not due at t=2149
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2149, hub_lib=None)
        self.assertEqual(len(receiver.received), 2)

        # Attempt 3 fails (503) at t=2150 -> retry_wait +300s (next_retry_at=2450)
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2150, hub_lib=None)
        row = self._state_rows()["t-retry"]
        self.assertEqual(row["status"], "retry_wait")
        self.assertEqual(row["attempt_count"], 3)
        self.assertEqual(row["next_retry_at"], 2450)

        # Attempt 4 fails (504) at t=2450 -> failed_permanent (4 total failures)
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2450, hub_lib=None)
        row = self._state_rows()["t-retry"]
        self.assertEqual(row["status"], "failed_permanent")
        self.assertEqual(row["attempt_count"], 4)
        self.assertIsNone(row["next_retry_at"])
        self.assertIsNone(row["pushed_at"])
        self.assertEqual(len(receiver.received), 4)

        # Never retried after failed_permanent
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=5000, hub_lib=None)
        self.assertEqual(len(receiver.received), 4)

        # Network timeout + 2xx recovery test on a fresh task
        rec_ok = _MockWebhookReceiver(status_queue=[202])
        self.addCleanup(rec_ok.close)
        _insert_mail(
            self.hub_db,
            mail_id="m-recover",
            body=json.dumps({"op": "dispatch", "task_id": "t-recover", "project": "web"}),
            created_at=6000,
        )
        cfg_ok = pusher.PusherConfig(
            enabled=True,
            webhook_url=rec_ok.url,
            webhook_key=key_val,
            auth_mode="bearer",
            recipients=("sre:worker",),
            batch_window_sec=0,
            forbidden_patterns=("restricted-proj",),
            allow_insecure_http_local=True,
        )

        def _timeout_sender(_body: bytes, *, cfg: Any) -> tuple[bool, int | None, str]:
            return False, None, "network_error:TimeoutError"

        pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg_ok,
            now=6000,
            hub_lib=None,
            sender=_timeout_sender,
        )
        self.assertEqual(self._state_rows()["t-recover"]["status"], "retry_wait")
        self.assertEqual(self._state_rows()["t-recover"]["next_retry_at"], 6030)

        r_ok = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg_ok,
            now=6030,
            hub_lib=None,
        )
        self.assertTrue(r_ok["sent"])
        self.assertEqual(r_ok["http_status"], 202)
        row_rec = self._state_rows()["t-recover"]
        self.assertEqual(row_rec["status"], "pushed")
        self.assertEqual(row_rec["pushed_at"], 6030)
        self.assertEqual(row_rec["last_http_status"], 202)

    def test_optional_repush_once_triggers_without_start_and_suppresses_with_start_or_done(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_REPUSH_TIMEOUT_SEC": "300",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        # Three tasks pushed at t=1000
        _insert_mail(
            self.hub_db,
            mail_id="m-silent",
            body=json.dumps({"op": "dispatch", "task_id": "t-silent", "project": "p1"}),
            task_id="t-silent",
            created_at=1000,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-started",
            body=json.dumps({"op": "dispatch", "task_id": "t-started", "project": "p1"}),
            task_id="t-started",
            created_at=1000,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-done",
            body=json.dumps({"op": "dispatch", "task_id": "t-done", "project": "p1"}),
            task_id="t-done",
            created_at=1000,
        )

        r0 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1000, hub_lib=None)
        self.assertTrue(r0["sent"])
        self.assertEqual(len(receiver.received), 1)
        self.assertEqual(
            {t["task_id"] for t in receiver.received[0]["json"]["tasks"]},
            {"t-silent", "t-started", "t-done"},
        )

        # At t=1050: t-started receives a start event, t-done receives a done event, t-silent gets nothing
        _insert_mail(
            self.hub_db,
            mail_id="m-started-ack",
            from_agent="sre:worker",
            to_agent="bot:Lead",
            subject="[tt-sre:start] Started t-started",
            body=json.dumps({"op": "start", "task_id": "t-started"}),
            task_id="t-started",
            created_at=1050,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-done-ack",
            from_agent="sre:worker",
            to_agent="bot:Lead",
            subject="[tt-sre:done] Finished t-done",
            body=json.dumps({"op": "done", "task_id": "t-done"}),
            task_id="t-done",
            created_at=1080,
        )

        # Before timeout (t=1250): no repush
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1250, hub_lib=None)
        self.assertEqual(len(receiver.received), 1)

        # At t=1300 (timeout reached): ONLY t-silent repushes once; t-started & t-done suppressed
        r_repush = pusher.run_cycle(
            hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=1300, hub_lib=None
        )
        self.assertTrue(r_repush["sent"])
        self.assertEqual(r_repush["repush"]["started_seen"], 2)
        self.assertEqual(r_repush["repush"]["repushed_queued"], 1)
        self.assertEqual(len(receiver.received), 2)
        self.assertEqual([t["task_id"] for t in receiver.received[1]["json"]["tasks"]], ["t-silent"])

        rows = self._state_rows()
        self.assertEqual(rows["t-silent"]["repush_count"], 1)
        self.assertEqual(rows["t-silent"]["status"], "pushed")
        self.assertEqual(rows["t-started"]["repush_count"], 0)
        self.assertEqual(rows["t-started"]["started_seen_at"], 1300)
        self.assertEqual(rows["t-done"]["repush_count"], 0)
        self.assertEqual(rows["t-done"]["started_seen_at"], 1300)

        # Far later (t=2500): t-silent must NOT repush a second time
        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2500, hub_lib=None)
        self.assertEqual(len(receiver.received), 2)

    def test_auth_modes_bearer_and_hmac_plus_https_and_0600_guards(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()

        # 1. Bearer auth over real local ThreadingHTTPServer via CLI
        _insert_mail(
            self.hub_db,
            mail_id="m-bearer",
            body=json.dumps({"op": "dispatch", "task_id": "t-bearer", "project": "api", "summary": "Bearer test"}),
            created_at=3000,
        )
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        proc = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--now",
            "3000",
            "--allow-insecure-http-local",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn(key_val, proc.stdout)
        self.assertNotIn(key_val, proc.stderr)
        self.assertEqual(len(receiver.received), 1)
        expected_auth = "Bear" + "er " + key_val
        self.assertEqual(receiver.received[0]["headers"].get("authorization"), expected_auth)
        self.assertNotIn("x-hub-signature-256", receiver.received[0]["headers"])

        # 2. HMAC-SHA256 auth over real local ThreadingHTTPServer via CLI
        _insert_mail(
            self.hub_db,
            mail_id="m-hmac",
            body=json.dumps({"op": "dispatch", "task_id": "t-hmac", "project": "api", "summary": "HMAC test"}),
            created_at=3010,
        )
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "hmac-sha256",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        proc_hmac = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--now",
            "3010",
            "--allow-insecure-http-local",
        )
        self.assertEqual(proc_hmac.returncode, 0, proc_hmac.stderr)
        self.assertEqual(len(receiver.received), 2)
        req2 = receiver.received[1]
        expected_sig = "sha256=" + hmac.new(key_val.encode("utf-8"), req2["raw_body"], hashlib.sha256).hexdigest()
        self.assertEqual(req2["headers"].get("x-hub-signature-256"), expected_sig)
        self.assertNotIn("authorization", req2["headers"])

        # 3. https:// enforcement: http://127.0.0.1 rejected WITHOUT --allow-insecure-http-local
        proc_no_flag = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--now",
            "3020",
        )
        self.assertNotEqual(proc_no_flag.returncode, 0)
        self.assertIn("https://", proc_no_flag.stderr)
        self.assertEqual(len(receiver.received), 2)

        # Remote http:// rejected EVEN WITH --allow-insecure-http-local
        with self.assertRaises(pusher.ConfigError):
            pusher.validate_webhook_url("http://hooks.example.test/sre", allow_insecure_http_local=True)
        # https:// accepted by default
        pusher.validate_webhook_url("https://hooks.example.test/sre", allow_insecure_http_local=False)

        # 4. 0600 permission guard: 0644 env file rejected in live mode with 0 HTTP calls
        os.chmod(self.env_file, 0o644)
        _insert_mail(
            self.hub_db,
            mail_id="m-perm",
            body=json.dumps({"op": "dispatch", "task_id": "t-perm", "project": "api"}),
            created_at=3030,
        )
        proc_perm = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--now",
            "3030",
            "--allow-insecure-http-local",
        )
        self.assertNotEqual(proc_perm.returncode, 0)
        self.assertIn("chmod 600", proc_perm.stderr)
        self.assertEqual(len(receiver.received), 2)

    def test_dry_run_and_webhook_enabled_0_and_status_and_daemon_sigterm(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()

        _insert_mail(
            self.hub_db,
            mail_id="m-dry",
            body=json.dumps({"op": "dispatch", "task_id": "t-dry", "project": "portal", "summary": "Dry run test"}),
            created_at=4000,
        )

        # Case A: WEBHOOK_ENABLED=0 (safe default) -> 0 HTTP requests, pushed_at stays NULL
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "0",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
            },
            mode=0o600,
        )
        proc0 = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--now",
            "4000",
            "--allow-insecure-http-local",
        )
        self.assertEqual(proc0.returncode, 0, proc0.stderr)
        out0 = json.loads(proc0.stdout)
        self.assertEqual(out0["mode"], "dry_run")
        self.assertTrue(out0["would_send"])
        self.assertFalse(out0["sent"])
        self.assertNotIn(key_val, proc0.stdout)
        self.assertNotIn(receiver.url, proc0.stdout)
        self.assertEqual(len(receiver.received), 0)
        self.assertIsNone(self._state_rows()["t-dry"]["pushed_at"])

        # Case B: --dry-run overrides WEBHOOK_ENABLED=1 -> still 0 HTTP requests, pushed_at stays NULL
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_POLL_INTERVAL_SEC": "0.1",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        proc_dry = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--dry-run",
            "--now",
            "4005",
            "--allow-insecure-http-local",
        )
        self.assertEqual(proc_dry.returncode, 0, proc_dry.stderr)
        self.assertEqual(len(receiver.received), 0)
        self.assertIsNone(self._state_rows()["t-dry"]["pushed_at"])

        # Case C: --status reports sanitized JSON counts (zero keys or URLs)
        proc_status = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--status",
        )
        self.assertEqual(proc_status.returncode, 0, proc_status.stderr)
        status_obj = json.loads(proc_status.stdout)
        self.assertEqual(status_obj["counts"]["queued"], 1)
        self.assertEqual(status_obj["counts"]["pushed"], 0)
        self.assertNotIn(key_val, proc_status.stdout)
        self.assertNotIn(receiver.url, proc_status.stdout)

        # Case D: Enabling live mode later delivers the previously dry-run task!
        proc_live = self._run_cli(
            "--db",
            str(self.hub_db),
            "--state-db",
            str(self.state_db),
            "--env-file",
            str(self.env_file),
            "--once",
            "--now",
            "4010",
            "--allow-insecure-http-local",
        )
        self.assertEqual(proc_live.returncode, 0, proc_live.stderr)
        self.assertEqual(len(receiver.received), 1)
        self.assertEqual(self._state_rows()["t-dry"]["pushed_at"], 4010)

        # Case E: Daemon mode starts cleanly and exits 0 on SIGTERM
        env = dict(os.environ)
        env["TT_FACTORY_CONFIG"] = str(self.tmp_path / "nonexistent-factory.toml")
        daemon = subprocess.Popen(
            [
                sys.executable,
                str(PUSHER_SCRIPT),
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(self.env_file),
                "--dry-run",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        try:
            first_line = daemon.stdout.readline() if daemon.stdout else ""
            self.assertIn('"event": "started"', first_line)
            daemon.send_signal(signal.SIGTERM)
            stdout_rest, stderr_out = daemon.communicate(timeout=5)
            self.assertEqual(daemon.returncode, 0, stderr_out)
            self.assertIn('"event": "stopped"', stdout_rest)
        finally:
            if daemon.poll() is None:
                daemon.kill()
                daemon.wait(timeout=3)

    def test_install_script_dry_run_uninstall_and_plist_lint(self) -> None:
        # 1. bash -n syntax check
        chk = subprocess.run(["bash", "-n", str(INSTALL_SCRIPT)], capture_output=True, text=True, check=False)
        self.assertEqual(chk.returncode, 0, chk.stderr)

        # 2. Ensure installer NEVER restarts or modifies com.tt.hubd
        script_text = INSTALL_SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("launchctl bootout \"$GUI_DOMAIN/com.tt.hubd\"", script_text)
        self.assertNotIn("kickstart -k \"$GUI_DOMAIN/com.tt.hubd\"", script_text)

        # 3. Template plist lints cleanly and contains zero secret literals
        tpl_text = PLIST_TEMPLATE.read_text(encoding="utf-8")
        self.assertNotIn("WEBHOOK_KEY", tpl_text)
        self.assertIn("--env-file", tpl_text)
        if shutil.which("plutil"):
            lint = subprocess.run(["plutil", "-lint", str(PLIST_TEMPLATE)], capture_output=True, text=True, check=False)
            self.assertEqual(lint.returncode, 0, lint.stderr)

        # 4. Env example defaults safely to WEBHOOK_ENABLED=0 with empty URL/KEY
        env_example_text = ENV_EXAMPLE.read_text(encoding="utf-8")
        self.assertIn("WEBHOOK_ENABLED=0", env_example_text)
        self.assertIn("\nWEBHOOK_URL=\n", env_example_text)
        self.assertIn("\nWEBHOOK_KEY=\n", env_example_text)

        # 5. install-webhook-pusher.sh --dry-run (with existing env file preserved)
        dummy_env = _write_env(self.tmp_path / "existing.env", {"WEBHOOK_ENABLED": "0"}, mode=0o600)
        dry = subprocess.run(
            [
                str(INSTALL_SCRIPT),
                "--dry-run",
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(dummy_env),
                "--plist-path",
                str(self.tmp_path / "com.tt.hub-webhook-pusher.plist"),
                "--log-dir",
                str(self.tmp_path / "logs"),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn("[DRY-RUN] hub-webhook-pusher installation plan", dry.stdout)
        self.assertIn("NEVER overwritten", dry.stdout)
        self.assertFalse((self.tmp_path / "com.tt.hub-webhook-pusher.plist").exists())
        if shutil.which("plutil"):
            self.assertIn("OK", dry.stdout)

        # 6. install-webhook-pusher.sh --uninstall --dry-run
        uninst = subprocess.run(
            [
                str(INSTALL_SCRIPT),
                "--uninstall",
                "--dry-run",
                "--plist-path",
                str(self.tmp_path / "com.tt.hub-webhook-pusher.plist"),
                "--env-file",
                str(dummy_env),
                "--state-db",
                str(self.state_db),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(uninst.returncode, 0, uninst.stderr)
        self.assertIn("[DRY-RUN] hub-webhook-pusher uninstall plan", uninst.stdout)

        # 7. Also verify macOS /usr/bin/python3 (Python 3.9+) runs --status cleanly with 0 third-party deps
        if Path("/usr/bin/python3").is_file():
            py39_proc = self._run_cli(
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(dummy_env),
                "--status",
                python_bin="/usr/bin/python3",
            )
            self.assertEqual(py39_proc.returncode, 0, py39_proc.stderr)
            self.assertTrue(json.loads(py39_proc.stdout)["ok"])

    def test_env_parser_mail_id_fallback_claimed_repush_suppression_and_kwargs_hub_lib(self) -> None:
        # 1. parse_env_file handles export, double/single quotes, blank lines, and comments
        raw_env = self.tmp_path / "quoted.env"
        raw_env.write_text(
            "\n# comment line\n"
            "export WEBHOOK_ENABLED=\"true\"\n"
            "WEBHOOK_RECIPIENTS='sre:worker, sre:primary'\n"
            "WEBHOOK_BATCH_WINDOW_SEC=15\n"
            "WEBHOOK_FORBIDDEN_PATTERNS=\"alpha-priv, beta-priv\"\n",
            encoding="utf-8",
        )
        os.chmod(raw_env, 0o600)
        parsed = pusher.load_config(raw_env)
        self.assertTrue(parsed.enabled)
        self.assertEqual(parsed.recipients, ("sre:worker", "sre:primary"))
        self.assertEqual(parsed.batch_window_sec, 15)
        self.assertEqual(parsed.forbidden_patterns, ("alpha-priv", "beta-priv"))

        # 2. Fallback dedupe key mail:<mail_id> + claimed status suppresses repush-once
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _insert_mail(
            self.hub_db,
            mail_id="m-no-tid",
            subject="[sre:dispatch] Plain dispatch without task_id",
            body="Deploy release v3",
            task_id=None,
            created_at=5000,
        )
        cfg = pusher.PusherConfig(
            enabled=True,
            webhook_url=receiver.url,
            webhook_key=key_val,
            auth_mode="bearer",
            recipients=("sre:worker",),
            batch_window_sec=0,
            repush_timeout_sec=120,
            forbidden_patterns=("restricted-proj",),
            allow_insecure_http_local=True,
        )
        r1 = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=5000, hub_lib=None)
        self.assertTrue(r1["sent"])
        self.assertEqual(receiver.received[0]["json"]["tasks"][0]["task_id"], "mail:m-no-tid")

        # Claim the original mail in Hub DB -> must suppress repush after timeout
        conn = sqlite3.connect(str(self.hub_db))
        conn.execute("UPDATE mailbox SET status = 'claimed', claimed_at = 5020 WHERE id = 'm-no-tid'")
        conn.commit()
        conn.close()

        pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=5200, hub_lib=None)
        self.assertEqual(len(receiver.received), 1)
        row = self._state_rows()["mail:m-no-tid"]
        self.assertEqual(row["repush_count"], 0)
        self.assertEqual(row["started_seen_at"], 5200)

        # 3. hub_lib with kwargs check_sre_redline + check_secret_leak works seamlessly
        class KwargsHubLib:
            def check_sre_redline(self, *, scope: str = "", task_id: str = "") -> str | None:
                if task_id.startswith("kw-block"):
                    return "blocked by kwargs helper"
                return None

            def check_secret_leak(self, text: str) -> str | None:
                if "CUSTOM_CRED_MARKER" in text:
                    return "custom secret detected"
                return None

        _insert_mail(
            self.hub_db,
            mail_id="m-kw-block",
            body=json.dumps({"op": "dispatch", "task_id": "kw-block-1", "project": "ok"}),
            created_at=5210,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-kw-sec",
            body=json.dumps({"op": "dispatch", "task_id": "t-kw-sec", "summary": "has CUSTOM_CRED_MARKER"}),
            created_at=5211,
        )
        r_kw = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg,
            now=5220,
            hub_lib=KwargsHubLib(),
        )
        self.assertEqual(len(receiver.received), 1)
        self.assertEqual(len(r_kw["blocked_redline"]), 2)
        rows = self._state_rows()
        self.assertEqual(rows["kw-block-1"]["status"], "blocked_redline")
        self.assertEqual(rows["t-kw-sec"]["status"], "blocked_redline")

    def test_http_redirects_blocked_without_key_leak_and_enter_backoff(self) -> None:
        target = _MockWebhookReceiver()
        self.addCleanup(target.close)

        redirect_codes = [301, 302]
        redirect_hits: list[int] = []

        class RedirectHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                if length > 0:
                    self.rfile.read(length)
                code = redirect_codes.pop(0) if redirect_codes else 302
                redirect_hits.append(code)
                self.send_response(code)
                self.send_header("Location", target.url)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

        redirect_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
        redirect_thread = threading.Thread(target=redirect_server.serve_forever, daemon=True)
        redirect_thread.start()

        def _cleanup_redirect() -> None:
            redirect_server.shutdown()
            redirect_server.server_close()
            redirect_thread.join(timeout=3)

        self.addCleanup(_cleanup_redirect)
        rhost, rport = redirect_server.server_address
        redirect_url = f"http://{rhost}:{rport}/redirect"

        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": redirect_url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        # 1. Direct send_webhook_post against 301 must refuse redirect & send 0 requests to target
        ok, status_code, err = pusher.send_webhook_post(b'{"schema_version":1,"tasks":[]}', cfg=cfg)
        self.assertFalse(ok)
        self.assertEqual(status_code, 301)
        self.assertIn("301", err)
        self.assertEqual(redirect_hits, [301])
        self.assertEqual(len(target.received), 0)

        # 2. Full run_cycle against 302 must NOT set pushed_at, must enter retry_wait, & 0 requests to target
        _insert_mail(
            self.hub_db,
            mail_id="m-redir",
            body=json.dumps({"op": "dispatch", "task_id": "t-redir", "project": "web", "summary": "Redirect test"}),
            created_at=7000,
        )
        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=7000, hub_lib=None)
        self.assertFalse(res["sent"])
        self.assertEqual(res["http_status"], 302)
        self.assertEqual(redirect_hits, [301, 302])
        self.assertEqual(len(target.received), 0)
        row = self._state_rows()["t-redir"]
        self.assertEqual(row["status"], "retry_wait")
        self.assertEqual(row["attempt_count"], 1)
        self.assertEqual(row["next_retry_at"], 7030)
        self.assertIsNone(row["pushed_at"])

    def test_http_remote_disconnected_enters_backoff(self) -> None:
        key_val = _synthetic_webhook_key()
        cfg_mock = pusher.PusherConfig(
            enabled=True,
            webhook_url="http://127.0.0.1:9/hook",
            webhook_key=key_val,
            auth_mode="bearer",
            recipients=("sre:worker",),
            batch_window_sec=0,
            forbidden_patterns=("restricted-proj",),
            allow_insecure_http_local=True,
        )

        # 1. Unit check: mocked opener raising http.client.RemoteDisconnected
        fake_opener = mock.Mock()
        fake_opener.open.side_effect = http.client.RemoteDisconnected("Remote end closed connection without response")
        with mock.patch.object(pusher.urllib.request, "build_opener", return_value=fake_opener):
            ok, status_code, err = pusher.send_webhook_post(b'{"schema_version":1,"tasks":[]}', cfg=cfg_mock)
        self.assertFalse(ok)
        self.assertIsNone(status_code)
        self.assertIn("RemoteDisconnected", err)

        # 2. Live loopback socket that immediately closes without sending an HTTP response -> retry_wait
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        sock.listen(5)
        port = sock.getsockname()[1]
        stop_flag = threading.Event()

        def _drop_loop() -> None:
            sock.settimeout(0.2)
            while not stop_flag.is_set():
                try:
                    conn, _addr = sock.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                conn.close()

        t = threading.Thread(target=_drop_loop, daemon=True)
        t.start()

        def _cleanup_sock() -> None:
            stop_flag.set()
            sock.close()
            t.join(timeout=3)

        self.addCleanup(_cleanup_sock)

        _insert_mail(
            self.hub_db,
            mail_id="m-drop",
            body=json.dumps({"op": "dispatch", "task_id": "t-drop", "project": "web", "summary": "Drop test"}),
            created_at=7500,
        )
        cfg_drop = pusher.PusherConfig(
            enabled=True,
            webhook_url=f"http://127.0.0.1:{port}/hook",
            webhook_key=key_val,
            auth_mode="bearer",
            recipients=("sre:worker",),
            batch_window_sec=0,
            forbidden_patterns=("restricted-proj",),
            allow_insecure_http_local=True,
        )
        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg_drop, now=7500, hub_lib=None)
        self.assertFalse(res["sent"])
        self.assertIsNone(res["http_status"])
        self.assertIsNotNone(res["error"])
        row = self._state_rows()["t-drop"]
        self.assertEqual(row["status"], "retry_wait")
        self.assertEqual(row["attempt_count"], 1)
        self.assertEqual(row["next_retry_at"], 7530)
        self.assertIsNone(row["pushed_at"])

    def test_live_mode_fail_closed_when_hub_lib_absent_and_no_forbidden_patterns(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)
        _insert_mail(
            self.hub_db,
            mail_id="m-l1-guard",
            body=json.dumps({"op": "dispatch", "task_id": "t-l1-guard", "project": "web"}),
            created_at=8000,
        )

        # 1. Direct run_cycle in live mode with hub_lib=None and empty forbidden_patterns fails closed
        with self.assertRaises(pusher.ConfigError) as ctx:
            pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=8000, hub_lib=None)
        self.assertIn("fail-closed L1 guard", str(ctx.exception))
        self.assertEqual(len(receiver.received), 0)

        # 2. Dry-run still succeeds even when hub_lib=None and forbidden_patterns is empty
        res_dry = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg,
            now=8000,
            dry_run_flag=True,
            hub_lib=None,
        )
        self.assertTrue(res_dry["would_send"])
        self.assertEqual(len(receiver.received), 0)

        # 3. Standalone CLI copy (no sibling hub_lib, no tt package) fails closed in live mode
        standalone_dir = self.tmp_path / "standalone"
        standalone_dir.mkdir()
        standalone_script = standalone_dir / "hub-webhook-pusher"
        shutil.copy2(PUSHER_SCRIPT, standalone_script)
        env = dict(os.environ)
        env.pop("PYTHONPATH", None)
        env.pop("HUB_LIB_MODULE", None)
        proc_fail = subprocess.run(
            [
                sys.executable,
                str(standalone_script),
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(self.env_file),
                "--once",
                "--now",
                "8000",
                "--allow-insecure-http-local",
            ],
            capture_output=True,
            text=True,
            env=env,
            cwd=str(standalone_dir),
            check=False,
        )
        self.assertEqual(proc_fail.returncode, 2)
        self.assertIn("fail-closed L1 guard", proc_fail.stderr)
        self.assertEqual(len(receiver.received), 0)

        # 4. Adding WEBHOOK_FORBIDDEN_PATTERNS satisfies L1 guard and allows live send
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "private-vault",
            },
            mode=0o600,
        )
        proc_ok = subprocess.run(
            [
                sys.executable,
                str(standalone_script),
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(self.env_file),
                "--once",
                "--now",
                "8005",
                "--allow-insecure-http-local",
            ],
            capture_output=True,
            text=True,
            env=env,
            cwd=str(standalone_dir),
            check=False,
        )
        self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr)
        self.assertEqual(len(receiver.received), 1)

    def test_custom_hub_lib_module_env_and_cli_and_no_internal_literal(self) -> None:
        # 1. Zero internal org/module literal echoes in deploy/selfhost-hub/ deliverables
        forbidden_echo = f"{chr(99)}w_hub_lib"
        for target_file in (PUSHER_SCRIPT, PLIST_TEMPLATE, ENV_EXAMPLE, INSTALL_SCRIPT):
            self.assertNotIn(forbidden_echo, target_file.read_text(encoding="utf-8"), str(target_file))

        # 2. Standalone deployment loads custom module via HUB_LIB_MODULE env and --hub-lib-module CLI
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()

        standalone_dir = self.tmp_path / "standalone_custom"
        standalone_dir.mkdir()
        standalone_script = standalone_dir / "hub-webhook-pusher"
        shutil.copy2(PUSHER_SCRIPT, standalone_script)
        (standalone_dir / "custom_redline_lib.py").write_text(
            "def check_sre_redline(item):\n"
            "    if 'secret-zone' in str(item.get('project') or '').lower():\n"
            "        return 'blocked by custom_redline_lib'\n"
            "    return None\n",
            encoding="utf-8",
        )

        _insert_mail(
            self.hub_db,
            mail_id="m-custom-block",
            body=json.dumps({"op": "dispatch", "task_id": "t-custom-block", "project": "secret-zone"}),
            created_at=9000,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-custom-ok",
            body=json.dumps({"op": "dispatch", "task_id": "t-custom-ok", "project": "public-web"}),
            created_at=9001,
        )

        # Load via HUB_LIB_MODULE in env file (empty WEBHOOK_FORBIDDEN_PATTERNS passes live L1 guard)
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "HUB_LIB_MODULE": "custom_redline_lib",
            },
            mode=0o600,
        )
        env = dict(os.environ)
        env.pop("PYTHONPATH", None)
        env.pop("HUB_LIB_MODULE", None)
        proc_env = subprocess.run(
            [
                sys.executable,
                str(standalone_script),
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(self.env_file),
                "--once",
                "--now",
                "9005",
                "--allow-insecure-http-local",
            ],
            capture_output=True,
            text=True,
            env=env,
            cwd=str(standalone_dir),
            check=False,
        )
        self.assertEqual(proc_env.returncode, 0, proc_env.stderr)
        self.assertEqual(len(receiver.received), 1)
        self.assertEqual([t["task_id"] for t in receiver.received[0]["json"]["tasks"]], ["t-custom-ok"])
        rows = self._state_rows()
        self.assertEqual(rows["t-custom-block"]["status"], "blocked_redline")
        self.assertEqual(rows["t-custom-ok"]["status"], "pushed")

        # Load via CLI --hub-lib-module override (without HUB_LIB_MODULE in env file)
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
            },
            mode=0o600,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-cli-block",
            body=json.dumps({"op": "dispatch", "task_id": "t-cli-block", "project": "secret-zone"}),
            created_at=9010,
        )
        proc_cli = subprocess.run(
            [
                sys.executable,
                str(standalone_script),
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(self.env_file),
                "--hub-lib-module",
                "custom_redline_lib",
                "--once",
                "--now",
                "9015",
                "--allow-insecure-http-local",
            ],
            capture_output=True,
            text=True,
            env=env,
            cwd=str(standalone_dir),
            check=False,
        )
        self.assertEqual(proc_cli.returncode, 0, proc_cli.stderr)
        self.assertEqual(len(receiver.received), 1)
        self.assertEqual(self._state_rows()["t-cli-block"]["status"], "blocked_redline")

        # Invalid module identifier fails with ConfigError
        with self.assertRaises(pusher.ConfigError):
            pusher.load_hub_lib("bad-mod;rm")

    def _hub_mail_row(self, mail_id: str) -> dict[str, Any]:
        conn = sqlite3.connect(str(self.hub_db))
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
            self.assertIsNotNone(row, f"missing mailbox row {mail_id}")
            return dict(row)
        finally:
            conn.close()

    def test_http_200_writes_back_delivered_webhook_without_mutating_status(self) -> None:
        receiver = _MockWebhookReceiver(status_queue=[200])
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        _insert_mail(
            self.hub_db,
            mail_id="m-wb-200",
            body=json.dumps({"op": "dispatch", "task_id": "t-wb-200", "project": "web", "summary": "Ship v1"}),
            task_id="t-wb-200",
            created_at=10000,
        )
        # Seed a prior delivery error on offline_queued row to verify writeback clears it
        _insert_mail(
            self.hub_db,
            mail_id="m-wb-off",
            body=json.dumps({"op": "dispatch", "task_id": "t-wb-off", "project": "web", "summary": "Ship v2"}),
            task_id="t-wb-off",
            created_at=10001,
        )
        conn = sqlite3.connect(str(self.hub_db))
        conn.execute(
            "UPDATE mailbox SET delivery_state = 'offline_queued', last_delivery_error = 'runner offline' "
            "WHERE id = 'm-wb-off'"
        )
        conn.commit()
        conn.close()

        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=10005, hub_lib=None)
        self.assertTrue(res["sent"])
        self.assertEqual(res["http_status"], 200)
        self.assertEqual(res["hub_writeback"]["updated"], 2)
        self.assertIsNone(res["hub_writeback"]["warning"])

        for mid in ("m-wb-200", "m-wb-off"):
            row = self._hub_mail_row(mid)
            self.assertEqual(row["delivery_state"], "delivered_webhook")
            self.assertIsNone(row["last_delivery_error"])
            # MUST NEVER mutate status, claimed_by, claimed_at, or acked_at!
            self.assertEqual(row["status"], "pending")
            self.assertIsNone(row["claimed_by"])
            self.assertIsNone(row["claimed_at"])
            self.assertIsNone(row["acked_at"])

    def test_http_500_does_not_write_back_delivered_webhook(self) -> None:
        receiver = _MockWebhookReceiver(status_queue=[500])
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        _insert_mail(
            self.hub_db,
            mail_id="m-wb-500",
            body=json.dumps({"op": "dispatch", "task_id": "t-wb-500", "project": "web", "summary": "Fail 500"}),
            task_id="t-wb-500",
            created_at=10100,
        )

        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=10105, hub_lib=None)
        self.assertFalse(res["sent"])
        self.assertEqual(res["http_status"], 500)

        row = self._hub_mail_row("m-wb-500")
        self.assertEqual(row["delivery_state"], "queued")
        self.assertEqual(row["status"], "pending")
        self.assertIsNone(row["claimed_by"])
        self.assertIsNone(row["acked_at"])

    def test_readonly_hub_db_logs_warning_and_marks_state_db_pushed_without_crashing(self) -> None:
        receiver = _MockWebhookReceiver(status_queue=[200])
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": receiver.url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_RECIPIENTS": "sre:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj",
            },
            mode=0o600,
        )
        cfg = pusher.load_config(self.env_file, allow_insecure_http_local=True)

        _insert_mail(
            self.hub_db,
            mail_id="m-wb-ro",
            body=json.dumps({"op": "dispatch", "task_id": "t-wb-ro", "project": "web", "summary": "Readonly DB"}),
            task_id="t-wb-ro",
            created_at=10200,
        )
        # Checkpoint & switch journal_mode=DELETE before chmod 444 so read-only poll works deterministically
        conn = sqlite3.connect(str(self.hub_db))
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("PRAGMA journal_mode = DELETE")
        conn.commit()
        conn.close()

        os.chmod(self.hub_db, 0o444)
        self.addCleanup(lambda: os.chmod(self.hub_db, 0o600) if self.hub_db.exists() else None)

        import io

        stderr_buf = io.StringIO()
        with mock.patch.object(sys, "stderr", stderr_buf):
            res = pusher.run_cycle(
                hub_db_path=self.hub_db,
                state_db_path=self.state_db,
                cfg=cfg,
                now=10205,
                hub_lib=None,
            )

        self.assertTrue(res["sent"])
        self.assertEqual(res["http_status"], 200)
        self.assertEqual(res["hub_writeback"]["updated"], 0)
        self.assertIsNotNone(res["hub_writeback"]["warning"])
        self.assertIn("hub-webhook-pusher warning:", stderr_buf.getvalue())
        self.assertNotIn(key_val, stderr_buf.getvalue())

        # Webhook state DB MUST still record status='pushed' so delivery is never retried
        state_row = self._state_rows()["t-wb-ro"]
        self.assertEqual(state_row["status"], "pushed")
        self.assertEqual(state_row["pushed_at"], 10205)


class CmoPublishModeAndLayer4Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-cmo-webhook-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.state_db = self.tmp_path / "state" / "cmo_pusher.sqlite3"
        self.env_file = self.tmp_path / "cmo_pusher.env"
        _init_hub_db(self.hub_db)
        self._orig_factory_cfg = os.environ.get("TT_FACTORY_CONFIG")
        os.environ["TT_FACTORY_CONFIG"] = str(self.tmp_path / "nonexistent-factory.toml")
        self.addCleanup(self._restore_env)

    def _restore_env(self) -> None:
        if self._orig_factory_cfg is None:
            os.environ.pop("TT_FACTORY_CONFIG", None)
        else:
            os.environ["TT_FACTORY_CONFIG"] = self._orig_factory_cfg

    def _state_rows(self) -> dict[str, dict[str, Any]]:
        conn = sqlite3.connect(str(self.state_db))
        conn.row_factory = sqlite3.Row
        try:
            rows = conn.execute("SELECT * FROM webhook_deliveries").fetchall()
            return {str(r["task_id"]): dict(r) for r in rows}
        finally:
            conn.close()

    def _make_cmo_pkg(self, **overrides: Any) -> dict[str, Any]:
        pkg: dict[str, Any] = {
            "op": "dispatch",
            "task_id": "vid-001",
            "project": "video-studio",
            "mode": "draft",
            "public": False,
            "approved_by_owner": False,
            "channels": ["youtube_16x9", "youtube_shorts", "x"],
            "language": "en",
            "ai_disclosure": True,
            "asset_transport": "google_drive",
            "assets": {
                "video_16x9": {"drive_file_id": "drv_16x9_demo"},
                "thumbnail": {"drive_file_id": "drv_thumb_demo"},
            },
            "copy": {
                "title": "Demo Episode 01",
                "description": "Created with AI assistance.",
            },
        }
        pkg.update(overrides)
        return pkg

    def _cmo_cfg(self, url: str, key_val: str) -> Any:
        _write_env(
            self.env_file,
            {
                "WEBHOOK_ENABLED": "1",
                "WEBHOOK_URL": url,
                "WEBHOOK_KEY": key_val,
                "WEBHOOK_AUTH_MODE": "bearer",
                "WEBHOOK_PAYLOAD_MODE": "cmo_publish_v1",
                "WEBHOOK_RECIPIENTS": "cmo:worker",
                "WEBHOOK_BATCH_WINDOW_SEC": "0",
                "WEBHOOK_FORBIDDEN_PATTERNS": "restricted-proj,private-audit",
            },
            mode=0o600,
        )
        return pusher.load_config(self.env_file, allow_insecure_http_local=True)

    def test_payload_mode_defaults_and_rejects_unknown_mode(self) -> None:
        key_val = _synthetic_webhook_key()
        # Unset defaults to sre_v1
        _write_env(self.env_file, {"WEBHOOK_ENABLED": "0", "WEBHOOK_RECIPIENTS": "sre:worker"}, mode=0o600)
        cfg_default = pusher.load_config(self.env_file)
        self.assertEqual(cfg_default.payload_mode, "sre_v1")

        # WEBHOOK_TO_AGENT fallback accepted when WEBHOOK_RECIPIENTS is absent
        _write_env(
            self.env_file,
            {"WEBHOOK_ENABLED": "0", "WEBHOOK_PAYLOAD_MODE": "cmo_publish_v1", "WEBHOOK_TO_AGENT": "cmo:worker"},
            mode=0o600,
        )
        cfg_cmo = pusher.load_config(self.env_file)
        self.assertEqual(cfg_cmo.payload_mode, "cmo_publish_v1")
        self.assertEqual(cfg_cmo.recipients, ("cmo:worker",))

        # Unknown WEBHOOK_PAYLOAD_MODE fails closed on load_config, validate_live_config, run_cycle, and CLI
        _write_env(
            self.env_file,
            {"WEBHOOK_ENABLED": "0", "WEBHOOK_PAYLOAD_MODE": "invalid_mode", "WEBHOOK_RECIPIENTS": "cmo:worker"},
            mode=0o600,
        )
        with self.assertRaises(pusher.ConfigError):
            pusher.load_config(self.env_file)

        bad_cfg = pusher.PusherConfig(
            enabled=True,
            webhook_url="https://hooks.example.test/cmo",
            webhook_key=key_val,
            payload_mode="invalid_mode",
            recipients=("cmo:worker",),
            forbidden_patterns=("restricted-proj",),
        )
        with self.assertRaises(pusher.ConfigError):
            pusher.validate_live_config(bad_cfg, hub_lib=None)
        with self.assertRaises(pusher.ConfigError):
            pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=bad_cfg, now=1000, hub_lib=None)

        env = dict(os.environ)
        env["TT_FACTORY_CONFIG"] = str(self.tmp_path / "nonexistent-factory.toml")
        proc = subprocess.run(
            [
                sys.executable,
                str(PUSHER_SCRIPT),
                "--db",
                str(self.hub_db),
                "--state-db",
                str(self.state_db),
                "--env-file",
                str(self.env_file),
                "--once",
            ],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("WEBHOOK_PAYLOAD_MODE", proc.stderr)

    def test_l4_blocks_unapproved_or_non_public_publish_and_invalid_modes(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        cfg = self._cmo_cfg(receiver.url, key_val)

        publish_blocked_cases: list[tuple[str, dict[str, Any]]] = [
            ("t-pub-not-public", self._make_cmo_pkg(task_id="t-pub-not-public", mode="publish", public=False, approved_by_owner=True)),
            ("t-pub-not-approved", self._make_cmo_pkg(task_id="t-pub-not-approved", mode="publish", public=True, approved_by_owner=False)),
            ("t-pub-missing-pub", {k: v for k, v in self._make_cmo_pkg(task_id="t-pub-missing-pub", mode="publish", approved_by_owner=True).items() if k != "public"}),
            ("t-pub-missing-app", {k: v for k, v in self._make_cmo_pkg(task_id="t-pub-missing-app", mode="publish", public=True).items() if k != "approved_by_owner"}),
            ("t-pub-str-true", self._make_cmo_pkg(task_id="t-pub-str-true", mode="publish", public="true", approved_by_owner=True)),
            ("t-pub-app-str-true", self._make_cmo_pkg(task_id="t-pub-app-str-true", mode="publish", public=True, approved_by_owner="true")),
            ("t-pub-int-one", self._make_cmo_pkg(task_id="t-pub-int-one", mode="publish", public=1, approved_by_owner=1)),
            ("t-pub-none", self._make_cmo_pkg(task_id="t-pub-none", mode="publish", public=None, approved_by_owner=True)),
            ("t-pub-upper-evade", self._make_cmo_pkg(task_id="t-pub-upper-evade", mode="PUBLISH", public=False, approved_by_owner=True)),
            ("t-pub-space-evade", self._make_cmo_pkg(task_id="t-pub-space-evade", mode=" publish ", public=False, approved_by_owner=True)),
        ]
        for idx, (tid, payload) in enumerate(publish_blocked_cases):
            _insert_mail(
                self.hub_db,
                mail_id=f"m-l4-pub-{idx}",
                to_agent="cmo:worker",
                subject="[tt-cmo:dispatch] Publish attempt",
                body=json.dumps(payload),
                task_id=tid,
                created_at=2000 + idx,
            )

        invalid_mode_cases: list[tuple[str, dict[str, Any]]] = [
            ("t-mode-empty", self._make_cmo_pkg(task_id="t-mode-empty", mode="")),
            ("t-mode-none", self._make_cmo_pkg(task_id="t-mode-none", mode=None)),
            ("t-mode-missing", {k: v for k, v in self._make_cmo_pkg(task_id="t-mode-missing").items() if k != "mode"}),
            ("t-mode-unknown", self._make_cmo_pkg(task_id="t-mode-unknown", mode="auto_post")),
            ("t-mode-int", self._make_cmo_pkg(task_id="t-mode-int", mode=1)),
        ]
        for idx, (tid, payload) in enumerate(invalid_mode_cases):
            _insert_mail(
                self.hub_db,
                mail_id=f"m-l4-mode-{idx}",
                to_agent="cmo:worker",
                subject="[tt-cmo:dispatch] Bad mode",
                body=json.dumps(payload),
                task_id=tid,
                created_at=2020 + idx,
            )

        # Malformed JSON & non-JSON body in cmo_publish_v1 must fail closed (0 HTTP calls)
        _insert_mail(
            self.hub_db,
            mail_id="m-l4-badjson",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Broken JSON",
            body='{"op": "dispatch", "task_id": "t-badjson", ',
            task_id="t-badjson",
            created_at=2040,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-l4-plain",
            to_agent="cmo:worker",
            subject="[cmo:dispatch] Plain text body",
            body="Please publish this episode now",
            task_id="t-plainbody",
            created_at=2041,
        )

        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=2050, hub_lib=None)
        self.assertEqual(len(receiver.received), 0)
        self.assertFalse(res["sent"])
        self.assertEqual(res["polled_new"], 0)

        rows = self._state_rows()
        for tid, _ in publish_blocked_cases:
            self.assertEqual(rows[tid]["status"], "blocked_redline", tid)
            self.assertEqual(rows[tid]["last_error"], "L4:cmo_publish_requires_public_and_owner_approval", tid)
            self.assertIsNone(rows[tid]["pushed_at"], tid)

        for tid, _ in invalid_mode_cases:
            self.assertEqual(rows[tid]["status"], "blocked_redline", tid)
            self.assertEqual(rows[tid]["last_error"], "L4:cmo_invalid_or_missing_mode", tid)
            self.assertIsNone(rows[tid]["pushed_at"], tid)

        for tid in ("t-badjson", "t-plainbody"):
            self.assertEqual(rows[tid]["status"], "blocked_redline", tid)
            self.assertEqual(rows[tid]["last_error"], "L4:cmo_invalid_json_body", tid)
            self.assertIsNone(rows[tid]["pushed_at"], tid)

    def test_l4_pre_post_reverification_blocks_tampered_state_row(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        cfg = self._cmo_cfg(receiver.url, key_val)

        # Initialize state DB and inject a tampered queued row bypassing poll-time L4
        conn = pusher.connect_state_db(self.state_db)
        tampered = self._make_cmo_pkg(task_id="t-tampered-l4", mode="publish", public=False, approved_by_owner=True)
        conn.execute(
            "INSERT INTO webhook_deliveries ("
            "  task_id, mail_id, recipient, project, op, priority, commit_sha, deploy_card_path, "
            "  summary, payload_json, status, first_seen_at, batch_ready_at, attempt_count, updated_at"
            ") VALUES ('t-tampered-l4', 'm-t4', 'cmo:worker', 'video-studio', 'dispatch', 'P2', '', '', "
            "  'tampered', ?, 'queued', 3000, 3000, 0, 3000)",
            (json.dumps(tampered),),
        )
        conn.commit()
        conn.close()

        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=3005, hub_lib=None)
        self.assertEqual(len(receiver.received), 0)
        self.assertFalse(res["sent"])
        self.assertEqual(res["error"], "L4:cmo_publish_requires_public_and_owner_approval")
        row = self._state_rows()["t-tampered-l4"]
        self.assertEqual(row["status"], "blocked_redline")
        self.assertEqual(row["last_error"], "L4:cmo_publish_requires_public_and_owner_approval")

    def test_cmo_draft_and_approved_publish_preserve_core_fields_and_triggers(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        cfg = self._cmo_cfg(receiver.url, key_val)

        # 1. Draft mode (public=False, approved_by_owner=False) via [tt-cmo:dispatch] subject (no op in JSON)
        draft_pkg = {k: v for k, v in self._make_cmo_pkg(task_id="t-cmo-draft", mode="draft", public=False, approved_by_owner=False).items() if k != "op"}
        _insert_mail(
            self.hub_db,
            mail_id="m-cmo-draft",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Upload draft package",
            body=json.dumps(draft_pkg),
            created_at=4000,
        )
        # 2. Approved publish mode via [cmo:dispatch] subject (no op in JSON)
        pub_pkg = {k: v for k, v in self._make_cmo_pkg(task_id="t-cmo-pub", mode="publish", public=True, approved_by_owner=True).items() if k != "op"}
        _insert_mail(
            self.hub_db,
            mail_id="m-cmo-pub",
            to_agent="cmo:worker",
            subject="[cmo:dispatch] Go live approved episode",
            body=json.dumps(pub_pkg),
            created_at=4001,
        )
        # 3. JSON op="dispatch" without eligible subject prefix
        op_pkg = self._make_cmo_pkg(task_id="t-cmo-op", mode="draft", public=False, approved_by_owner=False)
        _insert_mail(
            self.hub_db,
            mail_id="m-cmo-op",
            to_agent="cmo:worker",
            subject="Episode ready",
            body=json.dumps(op_pkg),
            created_at=4002,
        )
        # 4. Excluded op (must be skipped, not pushed)
        _insert_mail(
            self.hub_db,
            mail_id="m-cmo-done",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Should skip excluded op",
            body=json.dumps({"op": "done", "task_id": "t-cmo-done", "mode": "draft"}),
            created_at=4003,
        )

        res = pusher.run_cycle(hub_db_path=self.hub_db, state_db_path=self.state_db, cfg=cfg, now=4010, hub_lib=None)
        self.assertTrue(res["sent"])
        self.assertEqual(res["http_status"], 200)
        self.assertEqual(len(receiver.received), 1)

        sent_tasks = {t["task_id"]: t for t in receiver.received[0]["json"]["tasks"]}
        self.assertEqual(set(sent_tasks.keys()), {"t-cmo-draft", "t-cmo-pub", "t-cmo-op"})

        core_fields = {
            "task_id",
            "project",
            "mode",
            "public",
            "approved_by_owner",
            "channels",
            "language",
            "ai_disclosure",
            "asset_transport",
            "assets",
            "copy",
        }
        for tid in ("t-cmo-draft", "t-cmo-pub", "t-cmo-op"):
            self.assertTrue(core_fields.issubset(set(sent_tasks[tid].keys())), tid)

        self.assertEqual(sent_tasks["t-cmo-draft"]["mode"], "draft")
        self.assertIs(sent_tasks["t-cmo-draft"]["public"], False)
        self.assertIs(sent_tasks["t-cmo-draft"]["approved_by_owner"], False)
        self.assertEqual(sent_tasks["t-cmo-draft"]["channels"], ["youtube_16x9", "youtube_shorts", "x"])
        self.assertEqual(sent_tasks["t-cmo-draft"]["language"], "en")
        self.assertIs(sent_tasks["t-cmo-draft"]["ai_disclosure"], True)
        self.assertEqual(sent_tasks["t-cmo-draft"]["asset_transport"], "google_drive")
        self.assertEqual(sent_tasks["t-cmo-draft"]["assets"]["video_16x9"]["drive_file_id"], "drv_16x9_demo")
        self.assertEqual(sent_tasks["t-cmo-draft"]["copy"]["title"], "Demo Episode 01")

        self.assertEqual(sent_tasks["t-cmo-pub"]["mode"], "publish")
        self.assertIs(sent_tasks["t-cmo-pub"]["public"], True)
        self.assertIs(sent_tasks["t-cmo-pub"]["approved_by_owner"], True)

    def test_cmo_l1_confidential_and_l2_l3_secrets_hard_blocked(self) -> None:
        receiver = _MockWebhookReceiver()
        self.addCleanup(receiver.close)
        key_val = _synthetic_webhook_key()
        cfg = self._cmo_cfg(receiver.url, key_val)

        class FakeCmoHubLib:
            def is_confidential_scope(self, scope: str) -> bool:
                return "private-bank" in scope.lower()

        # L1 confidential project via WEBHOOK_FORBIDDEN_PATTERNS (both draft and approved publish)
        _insert_mail(
            self.hub_db,
            mail_id="m-conf-draft",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Confidential draft",
            scope="project:private-audit",
            body=json.dumps(self._make_cmo_pkg(task_id="t-conf-draft", project="private-audit", mode="draft")),
            created_at=5000,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-conf-pub",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Confidential publish",
            scope="project:private-audit",
            body=json.dumps(
                self._make_cmo_pkg(
                    task_id="t-conf-pub", project="private-audit", mode="publish", public=True, approved_by_owner=True
                )
            ),
            created_at=5001,
        )
        # L1 confidential project via hub_lib
        _insert_mail(
            self.hub_db,
            mail_id="m-conf-hublib",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] HubLib confidential",
            scope="project:private-bank",
            body=json.dumps(
                self._make_cmo_pkg(
                    task_id="t-conf-hublib", project="private-bank", mode="publish", public=True, approved_by_owner=True
                )
            ),
            created_at=5002,
        )
        # L2 secret leak in copy & assets
        fake_sk = "sk" + "-" + "proj-" + ("a1B2c3D4" * 3)
        fake_pat = "ghp" + "_" + "A1b2C3d4E5f6G7h8"
        _insert_mail(
            self.hub_db,
            mail_id="m-sec-copy",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Secret in copy",
            body=json.dumps(
                self._make_cmo_pkg(
                    task_id="t-sec-copy",
                    mode="draft",
                    copy={"title": "Demo", "description": f"do not ship {fake_sk}"},
                )
            ),
            created_at=5003,
        )
        _insert_mail(
            self.hub_db,
            mail_id="m-sec-assets",
            to_agent="cmo:worker",
            subject="[tt-cmo:dispatch] Secret in assets",
            body=json.dumps(
                self._make_cmo_pkg(
                    task_id="t-sec-assets",
                    mode="draft",
                    assets={"video_16x9": {"drive_url": f"https://example.test/{fake_pat}"}},
                )
            ),
            created_at=5004,
        )

        res = pusher.run_cycle(
            hub_db_path=self.hub_db,
            state_db_path=self.state_db,
            cfg=cfg,
            now=5010,
            hub_lib=FakeCmoHubLib(),
        )
        self.assertEqual(len(receiver.received), 0)
        self.assertFalse(res["sent"])
        self.assertEqual(res["polled_new"], 0)
        self.assertEqual(len(res["blocked_redline"]), 5)

        rows = self._state_rows()
        for tid in ("t-conf-draft", "t-conf-pub", "t-conf-hublib"):
            self.assertEqual(rows[tid]["status"], "blocked_redline", tid)
            self.assertTrue(str(rows[tid]["last_error"]).startswith("L1:"), rows[tid]["last_error"])
        for tid in ("t-sec-copy", "t-sec-assets"):
            self.assertEqual(rows[tid]["status"], "blocked_redline", tid)
            self.assertTrue(str(rows[tid]["last_error"]).startswith("L2:"), rows[tid]["last_error"])


if __name__ == "__main__":
    unittest.main()
