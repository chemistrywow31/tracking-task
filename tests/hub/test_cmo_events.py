"""Unit and integration tests for `tt.hub.cmo_events` and `tt sense` `sys:tt-cmo` ingestion."""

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
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
cmo_events = importlib.import_module("tt.hub.cmo_events")
hub_store = importlib.import_module("tt.hub.store")
sre_events = importlib.import_module("tt.hub.sre_events")
sense_cli = importlib.import_module("tt.ops.sense_cli")
sync_cli = importlib.import_module("tt.ops.sync_cli")

NOW = 1_800_100_000
PEM_HEADER = "-----" + "BEGIN RSA " + "PRIVATE KEY-----"
FAKE_SK = "sk" + "-" + "proj-" + ("a1B2c3D4" * 3)


class CmoEventsUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.cfg = dataclasses.replace(
            self.cfg,
            confidential=dataclasses.replace(self.cfg.confidential, task_prefixes=("vault-",)),
        )

    def test_build_and_parse_roundtrip_matches_schema_v1(self) -> None:
        ev = cmo_events.build_cmo_publish_event(
            "done",
            task_id="vid-42",
            project="my-api",
            stage="publish",
            mode="draft",
            channels=["youtube_16x9", "x"],
            urls={"youtube_16x9": "https://studio.example.test/v/123", "x": "https://x.example.test/status/456"},
            note="Uploaded drafts to 2 channels",
            state="closed",
            runner="cmo-worker",
            host="remote-vm",
            ts=NOW,
            config=self.cfg,
        )
        self.assertEqual(ev["schema_version"], 1)
        self.assertEqual(ev["kind"], "cmo_publish_event")
        self.assertEqual(ev["op"], "done")
        self.assertEqual(ev["stage"], "publish")
        self.assertEqual(ev["mode"], "draft")
        self.assertEqual(ev["channels"], ["youtube_16x9", "x"])
        self.assertEqual(ev["urls"]["youtube_16x9"], "https://studio.example.test/v/123")
        self.assertEqual(cmo_events.parse_cmo_publish_event(json.dumps(ev), config=self.cfg), ev)

    def test_parse_rejects_malformed_wrong_version_kind_op_or_types(self) -> None:
        base = cmo_events.build_cmo_publish_event("start", task_id="vid-1", project="my-api", ts=NOW, config=self.cfg)
        self.assertIsNone(cmo_events.parse_cmo_publish_event("", config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event("not json", config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event("[1, 2, 3]", config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "schema_version": 2}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "schema_version": True}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "kind": "sre_event"}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "kind": ""}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "op": "add"}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "op": "explode"}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "mode": "auto"}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "channels": "youtube_16x9"}), config=self.cfg))
        self.assertIsNone(cmo_events.parse_cmo_publish_event(json.dumps({**base, "urls": ["https://a"]}), config=self.cfg))

    def test_redline_blocks_confidential_and_secrets(self) -> None:
        with self.assertRaises(hub_store.ConfidentialRedLineError):
            cmo_events.build_cmo_publish_event("start", task_id="vid-9", project="private-finance-app", config=self.cfg)
        with self.assertRaises(hub_store.ConfidentialRedLineError):
            cmo_events.build_cmo_publish_event("start", task_id="vid-9", project="fin-app", config=self.cfg)
        with self.assertRaises(hub_store.ConfidentialRedLineError):
            cmo_events.build_cmo_publish_event("start", task_id="vault-9", project="my-api", config=self.cfg)
        with self.assertRaises(hub_store.SecretLeakError):
            cmo_events.build_cmo_publish_event("update", task_id="vid-9", project="my-api", note=PEM_HEADER, config=self.cfg)
        with self.assertRaises(hub_store.SecretLeakError):
            cmo_events.build_cmo_publish_event(
                "done",
                task_id="vid-9",
                project="my-api",
                urls={"x": f"https://x.example.test/{FAKE_SK}"},
                config=self.cfg,
            )


class CmoSenseIngestionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-cmo-sense-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.tasks_db = self.root / "tasks.sqlite3"
        self.hub_db = self.root / "hub.sqlite3"
        self.alerts_dir = self.root / "alerts"
        base_cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.cfg = dataclasses.replace(
            base_cfg,
            remote_host="build-box",
            sre=dataclasses.replace(base_cfg.sre, project="infra", runners=("operator",), host="build-box"),
            confidential=dataclasses.replace(base_cfg.confidential, task_prefixes=("vault-",)),
        )
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)
        sync_cli.ensure_tasks_db(self.tasks_db)

    def _add_task(
        self,
        task_id: str,
        *,
        project: str = "my-api",
        state: str = "ready",
        ref: str = "stage=publish",
        title: str = "Publish video",
        last_at: int = NOW - 600,
    ) -> None:
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            conn.execute(
                """
                INSERT INTO task (
                  id, project, title, state, driver, rev, next_action, last_action,
                  last_at, check_at, handoff_ref, baseline, runner, priority, sort_key, paused, ui_rev
                ) VALUES (?, ?, ?, ?, 'harness', 1, 'next', 'add', ?, ?, ?, 0, 'idle', 2, 1.0, 0, 0)
                """,
                (task_id, project, title, state, last_at, last_at + 86400, ref),
            )
            conn.commit()

    def _task_row(self, task_id: str) -> dict:
        conn = sqlite3.connect(str(self.tasks_db))
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute("SELECT * FROM task WHERE id = ?", (task_id,)).fetchone()
            self.assertIsNotNone(row, f"missing task {task_id}")
            return dict(row)
        finally:
            conn.close()

    def _post_cmo_mail(self, body: str | dict, **mail: object) -> str:
        fields: dict[str, object] = {
            "from_agent": "cmo:worker",
            "to_agent": cmo_events.CMO_EVENT_RECIPIENT,
            "subject": "[tt-cmo:event] publish update",
            "body": json.dumps(body) if isinstance(body, dict) else body,
            "scope": "project:my-api",
        }
        fields.update(mail)
        return hub_store.mail_send(self.hub_db, now=NOW - 5, config=self.cfg, **fields)["mail"]["id"]

    def _mail_row(self, mail_id: str) -> dict:
        with hub_store.connect_hub(self.hub_db, config=self.cfg) as conn:
            row = conn.execute("SELECT * FROM mailbox WHERE id = ?", (mail_id,)).fetchone()
            self.assertIsNotNone(row)
            return dict(row)

    def _run_sense(self, now: int = NOW) -> dict:
        ps_file = self.root / "ps.txt"
        ps_file.write_text("scope: local\n", encoding="utf-8")
        argv = [
            "--db", str(self.tasks_db),
            "--hub-db", str(self.hub_db),
            "--config", str(EXAMPLE_TOML),
            "--ps-file", str(ps_file),
            "--alerts-dir", str(self.alerts_dir),
            "--now", str(now),
            "--no-sync",
            "--no-gh",
            "--lock-file", "none",
        ]
        args: argparse.Namespace = sense_cli.build_parser().parse_args(argv)
        return sense_cli.run_sense(args, config=self.cfg)

    def test_cmo_lifecycle_start_update_block_done_and_downstream_unlock(self) -> None:
        self._add_task("vid-100", state="ready", ref="stage=review")
        self._add_task("vid-101", state="waiting", ref="stage=dev|after=vid-100", title="Post-publish analytics")
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            sync_cli.insert_deps(conn, "vid-101", ["vid-100"])
            conn.commit()

        # 1. start
        m_start = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event(
                "start",
                task_id="vid-100",
                project="my-api",
                mode="draft",
                channels=["youtube_16x9", "x"],
                note="Uploading video assets",
                runner="cmo-worker",
                host="remote-vm",
                ts=NOW - 40,
                config=self.cfg,
            )
        )
        s1 = self._run_sense(now=NOW)
        self.assertEqual(s1["cmo_ingested"], 1)
        t1 = self._task_row("vid-100")
        meta1 = hub_store.parse_meta(t1["handoff_ref"])
        self.assertEqual(t1["state"], "running")
        self.assertEqual(t1["runner"], "active")
        self.assertEqual(meta1["stage"], "publish")
        self.assertEqual(meta1["runner"], "cmo-worker")
        self.assertEqual(meta1["host"], "remote-vm")
        self.assertEqual(meta1["cmo_at"], str(NOW - 40))
        self.assertIn("Uploading video assets", t1["next_action"])
        self.assertEqual(self._mail_row(m_start)["receipt_note"], "ingested:vid-100:start")

        # 2. update
        m_upd = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event(
                "update",
                task_id="vid-100",
                project="my-api",
                mode="draft",
                note="YouTube draft ready, preparing X draft",
                runner="cmo-worker",
                host="remote-vm",
                ts=NOW + 10,
                config=self.cfg,
            )
        )
        s2 = self._run_sense(now=NOW + 15)
        self.assertEqual(s2["cmo_ingested"], 1)
        t2 = self._task_row("vid-100")
        meta2 = hub_store.parse_meta(t2["handoff_ref"])
        self.assertEqual(t2["state"], "running")
        self.assertEqual(meta2["stage"], "publish")
        self.assertEqual(meta2["cmo_at"], str(NOW + 10))
        self.assertIn("YouTube draft ready", t2["next_action"])
        self.assertEqual(self._mail_row(m_upd)["receipt_note"], "ingested:vid-100:update")

        # 3. block
        m_blk = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event(
                "block",
                task_id="vid-100",
                project="my-api",
                mode="draft",
                note="Waiting for owner thumbnail approval",
                runner="cmo-worker",
                host="remote-vm",
                ts=NOW + 20,
                config=self.cfg,
            ),
            priority="high",
        )
        s3 = self._run_sense(now=NOW + 25)
        self.assertEqual(s3["cmo_ingested"], 1)
        t3 = self._task_row("vid-100")
        self.assertEqual(t3["state"], "blocked")
        self.assertEqual(t3["runner"], "idle")
        self.assertIn("Waiting for owner thumbnail approval", t3["wait_for"])
        self.assertIn("Waiting for owner thumbnail approval", t3["last_action"])
        self.assertEqual(self._mail_row(m_blk)["receipt_note"], "ingested:vid-100:block")
        # Downstream task is still waiting while vid-100 is blocked
        self.assertEqual(self._task_row("vid-101")["state"], "waiting")

        # 4. done (appends platform URLs to note & unlocks downstream dependent vid-101!)
        m_done = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event(
                "done",
                task_id="vid-100",
                project="my-api",
                mode="publish",
                channels=["youtube_16x9", "x"],
                urls={
                    "youtube_16x9": "https://studio.example.test/v/100",
                    "x": "https://x.example.test/status/100",
                },
                note="Published live",
                runner="cmo-worker",
                host="remote-vm",
                ts=NOW + 40,
                config=self.cfg,
            )
        )
        s4 = self._run_sense(now=NOW + 45)
        self.assertEqual(s4["cmo_ingested"], 1)
        t4 = self._task_row("vid-100")
        self.assertEqual(t4["state"], "closed")
        self.assertEqual(t4["runner"], "idle")
        self.assertIn("https://studio.example.test/v/100", t4["last_action"])
        self.assertIn("https://x.example.test/status/100", t4["last_action"])
        self.assertIn("https://studio.example.test/v/100", t4["next_action"])
        self.assertEqual(self._mail_row(m_done)["receipt_note"], "ingested:vid-100:done")

        # Verify DONE milestone written and downstream task vid-101 unlocked to ready!
        with sync_cli.connect_tasks_db(self.tasks_db) as conn:
            ms = conn.execute("SELECT name FROM milestone WHERE task_id = 'vid-100' AND name = 'DONE'").fetchall()
            self.assertEqual(len(ms), 1)
        child = self._task_row("vid-101")
        self.assertEqual(child["state"], "ready")
        self.assertTrue(any(r["task_id"] == "vid-101" and r["promoted"] for r in s4["unlocked_relays"]))

        # 5. Idempotency: duplicate done / late update on already-closed task is safely skipped and acked
        m_dup_done = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event("done", task_id="vid-100", project="my-api", note="duplicate", ts=NOW + 50, config=self.cfg)
        )
        m_late_upd = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event("update", task_id="vid-100", project="my-api", note="late", ts=NOW + 51, config=self.cfg)
        )
        s5 = self._run_sense(now=NOW + 60)
        self.assertEqual(s5["cmo_ingested"], 0)
        self.assertEqual(self._task_row("vid-100")["state"], "closed")
        self.assertEqual(self._mail_row(m_dup_done)["receipt_note"], "skipped:already_closed:vid-100:done")
        self.assertEqual(self._mail_row(m_late_upd)["receipt_note"], "skipped:already_closed:vid-100:update")

    def test_redline_and_malformed_and_unknown_task_handling(self) -> None:
        self._add_task("vid-safe", project="my-api", state="ready")
        self._add_task("fin-secret-task", project="private-finance-app", state="ready")

        # Directly insert red-line violating mailbox rows (simulating forged remote sync)
        forged_rows = [
            (
                "m-red-proj",
                "project:my-api",
                json.dumps(
                    {
                        "schema_version": 1,
                        "kind": "cmo_publish_event",
                        "op": "start",
                        "task_id": "vid-safe",
                        "project": "private-finance-app",
                        "note": "should block",
                        "ts": NOW - 5,
                    }
                ),
            ),
            (
                "m-red-scope",
                "confidential",
                json.dumps(
                    {
                        "schema_version": 1,
                        "kind": "cmo_publish_event",
                        "op": "start",
                        "task_id": "vid-safe",
                        "project": "my-api",
                        "note": "should block",
                        "ts": NOW - 5,
                    }
                ),
            ),
            (
                "m-red-taskprefix",
                "project:my-api",
                json.dumps(
                    {
                        "schema_version": 1,
                        "kind": "cmo_publish_event",
                        "op": "start",
                        "task_id": "vault-77",
                        "project": "my-api",
                        "note": "should block",
                        "ts": NOW - 5,
                    }
                ),
            ),
            (
                "m-red-secret",
                "project:my-api",
                json.dumps(
                    {
                        "schema_version": 1,
                        "kind": "cmo_publish_event",
                        "op": "update",
                        "task_id": "vid-safe",
                        "project": "my-api",
                        "note": f"oops {FAKE_SK}",
                        "ts": NOW - 5,
                    }
                ),
            ),
            (
                "m-red-existing-conf",
                "project:my-api",
                json.dumps(
                    {
                        "schema_version": 1,
                        "kind": "cmo_publish_event",
                        "op": "start",
                        "task_id": "fin-secret-task",
                        "project": "my-api",
                        "note": "forged benign project targeting confidential ledger task",
                        "ts": NOW - 5,
                    }
                ),
            ),
        ]
        with hub_store.connect_hub(self.hub_db, config=self.cfg) as conn:
            for mid, scope, body in forged_rows:
                conn.execute(
                    """
                    INSERT INTO mailbox (
                      id, from_agent, to_agent, subject, body, scope, priority, status, delivery_state, created_at
                    ) VALUES (?, 'cmo:worker', ?, '[tt-cmo:forged]', ?, ?, 'normal', 'pending', 'queued', ?)
                    """,
                    (mid, cmo_events.CMO_EVENT_RECIPIENT, body, scope, NOW - 5),
                )
            conn.commit()

        # Malformed / wrong version / wrong kind / invalid op / unknown task_id
        m_mal_json = self._post_cmo_mail("{broken json")
        m_bad_ver = self._post_cmo_mail({"schema_version": 99, "kind": "cmo_publish_event", "op": "start", "task_id": "vid-safe"})
        m_bad_kind = self._post_cmo_mail({"schema_version": 1, "kind": "other_event", "op": "start", "task_id": "vid-safe"})
        m_bad_op = self._post_cmo_mail({"schema_version": 1, "kind": "cmo_publish_event", "op": "delete", "task_id": "vid-safe"})
        m_unknown_id = self._post_cmo_mail(
            cmo_events.build_cmo_publish_event("start", task_id="vid-does-not-exist", project="my-api", ts=NOW - 5, config=self.cfg)
        )

        summary = self._run_sense(now=NOW)
        self.assertEqual(summary["cmo_ingested"], 0)
        # Zero writes to either task!
        self.assertEqual(self._task_row("vid-safe")["state"], "ready")
        self.assertEqual(self._task_row("vid-safe")["rev"], 1)
        self.assertEqual(self._task_row("fin-secret-task")["state"], "ready")
        self.assertEqual(self._task_row("fin-secret-task")["rev"], 1)

        for mid, _, _ in forged_rows:
            row = self._mail_row(mid)
            self.assertEqual(row["status"], "acked", mid)
            self.assertEqual(row["receipt_note"], "rejected:redline", mid)

        for mid in (m_mal_json, m_bad_ver, m_bad_kind, m_bad_op):
            row = self._mail_row(mid)
            self.assertEqual(row["status"], "acked", mid)
            self.assertEqual(row["receipt_note"], "skipped:malformed", mid)

        unk_row = self._mail_row(m_unknown_id)
        self.assertEqual(unk_row["status"], "acked")
        self.assertEqual(unk_row["receipt_note"], "skipped:not_found:vid-does-not-exist:start")

    def test_cmo_and_sre_events_coexist_in_single_sense_pass(self) -> None:
        self._add_task("vid-coexist", project="my-api", state="ready")
        # Enqueue one SRE event to sys:tt-sre and one CMO event to sys:tt-cmo
        sre_ev = sre_events.build_sre_task_event(
            "add",
            task_id="infra-coexist",
            title="Rotate TLS cert",
            state="running",
            priority="P1",
            ts=NOW - 5,
            config=self.cfg,
        )
        m_sre = hub_store.mail_send(
            self.hub_db,
            from_agent="sys:remote-operator",
            to_agent=self.cfg.sre.event_recipient,
            subject="[tt-sre:add] infra-coexist",
            body=json.dumps(sre_ev),
            now=NOW - 5,
            config=self.cfg,
        )["mail"]["id"]
        cmo_ev = cmo_events.build_cmo_publish_event(
            "start",
            task_id="vid-coexist",
            project="my-api",
            mode="draft",
            note="Draft upload started",
            runner="cmo-worker",
            host="remote-vm",
            ts=NOW - 5,
            config=self.cfg,
        )
        m_cmo = self._post_cmo_mail(cmo_ev)

        summary = self._run_sense(now=NOW)
        self.assertEqual(summary["sre_ingested"], 1)
        self.assertEqual(summary["cmo_ingested"], 1)
        self.assertEqual(self._task_row("infra-coexist")["state"], "running")
        self.assertEqual(self._task_row("vid-coexist")["state"], "running")
        self.assertEqual(hub_store.parse_meta(self._task_row("vid-coexist")["handoff_ref"])["stage"], "publish")
        self.assertEqual(self._mail_row(m_sre)["receipt_note"], "ingested:infra-coexist:add")
        self.assertEqual(self._mail_row(m_cmo)["receipt_note"], "ingested:vid-coexist:start")

        # Second pass is idempotent
        again = self._run_sense(now=NOW + 10)
        self.assertEqual(again["sre_ingested"], 0)
        self.assertEqual(again["cmo_ingested"], 0)


if __name__ == "__main__":
    unittest.main()
