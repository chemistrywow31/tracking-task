"""`tt sync` command contract: decision-card flags with their secret scan, the pipelines view, the
ledger <-> hub pairing guard and a ledger whose layout this schema did not create.

Runs in-process on temporary databases, so it also runs on an interpreter that has only `unittest`.
"""

from __future__ import annotations

import contextlib
import importlib
import io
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
hub_store = importlib.import_module("tt.hub.store")
sync_cli = importlib.import_module("tt.ops.sync_cli")

# Built from pieces so that no credential-shaped literal is stored in the repository
FAKE_TOKEN = "ghp" + "_" + "1234567890abcdef1234567890abcdef1234"
PEM_HEADER = "-----" + "BEGIN RSA " + "PRIVATE KEY-----"


class _SyncSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sync-contract-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.tasks_db = self.root / "tasks.sqlite3"
        self.hub_db = self.root / "hub.sqlite3"
        self.config = self.root / "factory.toml"
        self.config.write_text(EXAMPLE_TOML.read_text(encoding="utf-8"), encoding="utf-8")
        home = self.root / "home"
        home.mkdir()
        patcher = mock.patch.dict(
            os.environ,
            {"HOME": str(home), "TT_TEST_SANDBOX": "1", "TT_MAIL_SKIP_WAKE": "1", "TT_PIPELINES_PATH": str(self.root / "pipelines.json")},
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("TT_DB_PATH", "TT_HUB_DB", "TT_FACTORY_CONFIG", "TT_RUNNER_CLI", "GG_TRACKING_DB"):
            os.environ.pop(name, None)
        aliases = mock.patch.dict(cfg_mod.ENV_ALIASES, clear=True)
        aliases.start()
        self.addCleanup(aliases.stop)

    def run_sync(self, *args: str, hub: bool = True, db: Path | None = None) -> tuple[int, str, str]:
        argv = ["--db", str(db or self.tasks_db), "--config", str(self.config)]
        if hub:
            argv += ["--hub-db", str(self.hub_db)]
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = sync_cli.main([*argv, *args])
            except SystemExit as exc:  # argparse usage errors
                code = int(exc.code or 0)
        return code, out.getvalue(), err.getvalue()

    def rows(self, sql: str, params: tuple = (), db: Path | None = None) -> list[dict]:
        conn = sqlite3.connect(str(db or self.tasks_db))
        conn.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in conn.execute(sql, params).fetchall()]
        finally:
            conn.close()


class DecisionCardFlagTests(_SyncSandbox):
    CARD = (
        "--state", "decision",
        "--question", "Which pagination strategy should the list endpoint use?",
        "--reason", "The table passed one hundred thousand rows",
        "--option", "A Cursor::stable on large tables",
        "--option", "B Offset::simplest to build",
        "--recommend", "A Cursor",
        "--fallback", "A Cursor",
        "--detail-file", "docs/demo/choice-card.md",
        "--no-wake",
    )  # fmt: skip

    def test_the_six_flags_create_an_open_card(self) -> None:
        code, out, err = self.run_sync("add", "my-api", "Settle the pagination protocol", "--id", "api-dec-1", *self.CARD)
        self.assertEqual(code, 0, err)
        payload = json.loads(out)
        self.assertEqual((payload["ok"], payload["state"]), (True, "decision"))
        self.assertEqual(payload["meta"]["detail_file"], "docs/demo/choice-card.md")
        self.assertEqual((payload["card"]["options_count"], payload["card"]["advice"]), (2, "A Cursor"))

        card = self.rows("SELECT * FROM card WHERE task_id = 'api-dec-1' AND status = 'open'")[0]
        self.assertEqual(card["question"], "Which pagination strategy should the list endpoint use?")
        self.assertEqual(card["reason"], "The table passed one hundred thousand rows")
        self.assertEqual(card["advice"], "A Cursor")
        self.assertEqual(
            json.loads(card["options"]),
            [
                {"label": "A Cursor", "detail": "stable on large tables", "recommended": True},
                {"label": "B Offset", "detail": "simplest to build", "recommended": False},
            ],
        )
        self.assertIn("A Cursor", json.dumps(card, ensure_ascii=False))  # the fallback is stored with the card

    def test_update_attaches_a_card_in_place_and_moves_the_recommendation(self) -> None:
        self.assertEqual(self.run_sync("add", "my-api", "Pick a queue", "--id", "api-dec-2", "--no-wake")[0], 0)
        code, _out, err = self.run_sync(
            "update", "api-dec-2", "decision",
            "--question", "Which queue?", "--option", "Fast", "--option", "Durable::survives a restart", "--recommend", "Fast",
        )  # fmt: skip
        self.assertEqual(code, 0, err)
        code, _out, err = self.run_sync("update", "api-dec-2", "--recommend", "Durable")
        self.assertEqual(code, 0, err)
        cards = self.rows("SELECT * FROM card WHERE task_id = 'api-dec-2' AND status = 'open'")
        self.assertEqual(len(cards), 1)
        self.assertEqual(cards[0]["advice"], "Durable")
        self.assertEqual(
            [(o["label"], o["recommended"]) for o in json.loads(cards[0]["options"])], [("Fast", False), ("Durable", True)]
        )
        self.assertEqual(len(self.rows("SELECT id FROM task")), 1)

    def test_a_secret_in_any_card_field_is_refused_before_anything_is_written(self) -> None:
        cases = {
            "--question": f"Should we use {FAKE_TOKEN}?",
            "--reason": f"the old value was {FAKE_TOKEN}",
            "--option": f"Keep::{FAKE_TOKEN}",
            "--recommend": FAKE_TOKEN,
            "--fallback": f"reuse {FAKE_TOKEN}",
            "--detail-file": f"docs/{FAKE_TOKEN}.md",
            "--question ": f"carries a key header {PEM_HEADER}",
        }
        for flag, value in cases.items():
            with self.subTest(flag=flag.strip()):
                code, out, err = self.run_sync("add", "my-api", "Leak check", "--state", "decision", flag.strip(), value, "--no-wake")
                self.assertEqual(code, 2, out)
                problem = json.loads(err)
                self.assertFalse(problem["ok"])
                self.assertIn("secret", problem["error"].lower())
                self.assertNotIn(FAKE_TOKEN, err)
        self.assertFalse(self.tasks_db.exists())  # refused before the ledger was even opened

    def test_malformed_card_arguments_are_refused(self) -> None:
        for extra in (("--question", "  "), ("--option", "::no label"), ("--detail-file", "docs/a|b.md"), ("--detail-file", "x" * 600)):
            with self.subTest(extra=extra[0]):
                code, _out, err = self.run_sync("add", "my-api", "Bad card", "--state", "decision", *extra, "--no-wake")
                self.assertEqual(code, 2)
                self.assertFalse(json.loads(err)["ok"])
        self.assertFalse(self.tasks_db.exists())


class RunnerLabelAndPairingTests(_SyncSandbox):
    def test_the_runner_label_defaults_to_the_configured_runner_name(self) -> None:
        self.assertEqual(self.run_sync("add", "my-api", "Plain", "--id", "api-1", "--no-wake")[0], 0)
        self.config.write_text(self.config.read_text(encoding="utf-8").replace("[defaults]", '[defaults]\nrunner_name = "fleet"', 1), encoding="utf-8")
        self.assertEqual(cfg_mod.load_config(self.config).runner_name, "fleet")
        self.assertEqual(self.run_sync("add", "my-api", "Named", "--id", "api-2", "--no-wake")[0], 0)
        self.assertEqual(self.run_sync("add", "my-api", "Explicit", "--id", "api-3", "--runner", "codex", "--no-wake")[0], 0)
        refs = {r["id"]: hub_store.parse_meta(r["handoff_ref"]).get("harness") for r in self.rows("SELECT id, handoff_ref FROM task")}
        self.assertEqual(refs, {"api-1": "agent", "api-2": "fleet", "api-3": "codex"})

    def test_a_ledger_other_than_the_configured_one_never_relays_through_the_configured_hub(self) -> None:
        cfg_hub = self.root / "configured-hub.sqlite3"
        cfg_ledger = self.root / "configured-ledger.sqlite3"
        self.config.write_text(f'[paths]\ntasks_db = "{cfg_ledger}"\nhub_db = "{cfg_hub}"\n', encoding="utf-8")
        cfg = cfg_mod.load_config(self.config)
        ns = sync_cli.build_parser().parse_args(["--db", str(self.tasks_db), "board"])
        self.assertIsNone(sync_cli._resolve_hub_db(ns, cfg, self.tasks_db))
        self.assertEqual(sync_cli._resolve_hub_db(ns, cfg, cfg_ledger), cfg_hub)
        ns_explicit = sync_cli.build_parser().parse_args(["--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "board"])
        self.assertEqual(sync_cli._resolve_hub_db(ns_explicit, cfg, self.tasks_db), self.hub_db)

        # End to end: a task added to and closed in a copy leaves the configured hub untouched
        self.assertEqual(self.run_sync("add", "my-api", "In a copy", "--id", "copy-1", "--state", "ready", hub=False)[0], 0)
        self.assertEqual(self.run_sync("update", "copy-1", "done", hub=False)[0], 0)
        self.assertFalse(cfg_hub.exists())
        self.assertEqual(self.rows("SELECT state FROM task WHERE id = 'copy-1'")[0]["state"], "closed")


class ForeignLedgerLayoutTests(_SyncSandbox):
    def make_foreign(self) -> Path:
        """A ledger that already has a `priority` column, declared differently from this schema's."""
        path = self.root / "foreign.sqlite3"
        conn = sqlite3.connect(str(path))
        conn.executescript((SRC_DIR / "tt" / "schema.sql").read_text(encoding="utf-8"))
        conn.execute("ALTER TABLE task ADD COLUMN priority INTEGER NOT NULL DEFAULT 1")
        conn.execute("ALTER TABLE task ADD COLUMN sort_key REAL NOT NULL DEFAULT 0")
        conn.execute("ALTER TABLE task ADD COLUMN paused INTEGER NOT NULL DEFAULT 0")
        conn.execute("ALTER TABLE task ADD COLUMN paused_at INTEGER")
        conn.execute("ALTER TABLE task ADD COLUMN ui_rev INTEGER NOT NULL DEFAULT 0")
        conn.commit()
        conn.close()
        return path

    def test_a_foreign_layout_is_detected_read_only_and_left_as_it_stands(self) -> None:
        foreign = self.make_foreign()
        before = foreign.read_bytes()
        self.assertTrue(sync_cli._has_foreign_layout(foreign))
        self.assertEqual(foreign.read_bytes(), before)
        sync_cli.ensure_tasks_db(foreign)  # must not raise, migrate or back anything up
        self.assertEqual(foreign.read_bytes(), before)
        self.assertEqual([p.name for p in self.root.iterdir() if p.name.startswith("foreign") and p != foreign], [])

        sync_cli.ensure_tasks_db(self.tasks_db)
        self.assertFalse(sync_cli._has_foreign_layout(self.tasks_db))

    def test_commands_still_work_on_a_foreign_ledger(self) -> None:
        foreign = self.make_foreign()
        code, out, err = self.run_sync("add", "my-api", "On a foreign ledger", "--id", "f-1", "--state", "ready", "--no-wake", db=foreign)
        self.assertEqual(code, 0, err)
        self.assertTrue(json.loads(out)["ok"])
        code, out, err = self.run_sync("update", "f-1", "dev", "--note", "started", db=foreign)
        self.assertEqual(code, 0, err)
        code, out, err = self.run_sync("board", "my-api", db=foreign)
        self.assertEqual(code, 0, err)
        self.assertIn("f-1", out)
        row = self.rows("SELECT state, priority FROM task WHERE id = 'f-1'", db=foreign)[0]
        self.assertEqual(row["state"], "running")


class PipelinesViewTests(_SyncSandbox):
    def test_bare_pipelines_prints_the_stored_file_and_show_prints_the_merged_view(self) -> None:
        self.assertEqual(sync_cli.PIPELINES_DEFAULT_COMMAND, "list")
        code, stored, err = self.run_sync("pipelines")
        self.assertEqual(code, 0, err)
        code, listed, err = self.run_sync("pipelines", "list")
        self.assertEqual((code, listed), (0, stored), err)

        code, shown, err = self.run_sync("pipelines", "show", "--json")
        self.assertEqual(code, 0, err)
        view = json.loads(shown)
        ids = [p["id"] for p in view["pipelines"]]
        self.assertIn(view["default_pipeline"], ids)
        self.assertTrue(all(p.get("stage_chain") for p in view["pipelines"]))

        code, one, err = self.run_sync("pipelines", "show", "my-api", "--json")
        self.assertEqual(code, 0, err)
        resolved = json.loads(one)
        self.assertEqual((resolved["project"], resolved["bound"], resolved["resolved_pipeline"]), ("my-api", False, view["default_pipeline"]))
        self.assertEqual([p["id"] for p in resolved["pipelines"]], [view["default_pipeline"]])

    def test_a_wrapper_can_make_the_bare_command_show_the_view(self) -> None:
        with mock.patch.object(sync_cli, "PIPELINES_DEFAULT_COMMAND", "show"), mock.patch.object(sync_cli, "PROG", "legacy-sync"):
            code, text, err = self.run_sync("pipelines")
            self.assertEqual(code, 0, err)
            self.assertIn("legacy-sync", text)
            code, as_json, err = self.run_sync("pipelines", "--json")
            self.assertEqual(code, 0, err)
            self.assertIn("default_pipeline", json.loads(as_json))


if __name__ == "__main__":
    unittest.main()
