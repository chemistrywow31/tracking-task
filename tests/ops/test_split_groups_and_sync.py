"""Tests for `tt sync split` requirement-group metadata writing and append/idempotency invariants."""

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

FAKE_TOKEN = "ghp" + "_" + "abcdef1234567890abcdef1234567890abcd"


class SplitGroupMetadataTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-split-groups-test-")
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
            {"HOME": str(home), "TT_TEST_SANDBOX": "1", "TT_MAIL_SKIP_WAKE": "1"},
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("TT_DB_PATH", "TT_HUB_DB", "TT_FACTORY_CONFIG", "TT_RUNNER_CLI", "GG_TRACKING_DB"):
            os.environ.pop(name, None)
        aliases = mock.patch.dict(cfg_mod.ENV_ALIASES, clear=True)
        aliases.start()
        self.addCleanup(aliases.stop)

    def sync(self, *args: str, expect: int = 0) -> dict:
        argv = ["--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(self.config), *args]
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = sync_cli.main(argv)
        self.assertEqual(code, expect, f"stdout={out.getvalue()} stderr={err.getvalue()}")
        payload = out.getvalue() if expect == 0 else err.getvalue()
        return json.loads(payload)

    def rows_by_parent(self, parent_id: str) -> list[dict]:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.row_factory = sqlite3.Row
            rows = [dict(r) for r in conn.execute("SELECT * FROM task ORDER BY sort_key ASC, last_at ASC, id ASC")]
        return [r for r in rows if hub_store.parse_meta(r["handoff_ref"]).get("parent") == parent_id]

    def test_split_writes_parent_group_id_title_pr_order_and_rationale(self) -> None:
        self.sync("add", "my-api", "Checkout v2 overhaul | phase 1", "--id", "req-100", "--state", "spec", "--no-wake")
        res = self.sync(
            "split",
            "req-100",
            "PR-1 schema baseline",
            "PR-2 checkout API",
            "PR-3 frontend summary",
            "--rationale",
            "Slice schema, API, and UI for isolated review",
            "--no-wake",
        )
        self.assertEqual(res["group_id"], "req-100")
        self.assertEqual(res["group_title"], "Checkout v2 overhaul / phase 1")
        self.assertEqual([c["pr_order"] for c in res["children"]], ["1/3", "2/3", "3/3"])
        self.assertTrue(all(c["group_id"] == "req-100" for c in res["children"]))
        self.assertTrue(all(c["split_rationale"] == "Slice schema, API, and UI for isolated review" for c in res["children"]))

        kids = self.rows_by_parent("req-100")
        self.assertEqual(len(kids), 3)
        expected_orders = {
            "PR-1 schema baseline": "1/3",
            "PR-2 checkout API": "2/3",
            "PR-3 frontend summary": "3/3",
        }
        for kid in kids:
            meta = hub_store.parse_meta(kid["handoff_ref"])
            self.assertEqual(meta["parent"], "req-100")
            self.assertEqual(meta["group_id"], "req-100")
            self.assertEqual(meta["group_title"], "Checkout v2 overhaul / phase 1")
            self.assertEqual(meta["pr_order"], expected_orders[kid["title"]])
            self.assertEqual(meta["split_rationale"], "Slice schema, API, and UI for isolated review")

    def test_split_append_recalculates_auto_pr_order_without_colliding(self) -> None:
        self.sync("add", "my-api", "Search upgrade", "--id", "req-200", "--state", "spec", "--no-wake")
        first = self.sync("split", "req-200", "PR-1 index", "PR-2 query", "--no-wake")
        self.assertEqual([c["pr_order"] for c in first["children"]], ["1/2", "2/2"])

        # Append two more slices to the same parent.
        second = self.sync("split", "req-200", "PR-3 ranking", "PR-4 telemetry", "--no-wake")
        self.assertEqual(second["created_count"], 2)
        self.assertEqual([c["pr_order"] for c in second["children"]], ["3/4", "4/4"])

        kids = self.rows_by_parent("req-200")
        self.assertEqual(len(kids), 4)
        by_title = {
            k["title"]: hub_store.parse_meta(k["handoff_ref"])["pr_order"]
            for k in kids
        }
        self.assertEqual(
            by_title,
            {
                "PR-1 index": "1/4",
                "PR-2 query": "2/4",
                "PR-3 ranking": "3/4",
                "PR-4 telemetry": "4/4",
            },
        )

    def test_split_preserves_custom_pr_order_and_inherits_parent_group(self) -> None:
        self.sync("add", "my-api", "Epic root", "--id", "epic-1", "--state", "spec", "--no-wake")
        first = self.sync("split", "epic-1", "Track A", "Track B", "--no-wake")
        track_a = first["children"][0]["id"]

        # Give Track B a custom non-k/n pr_order, then append Track C: custom pr_order must survive.
        track_b = first["children"][1]["id"]
        with sqlite3.connect(str(self.tasks_db)) as conn:
            href = conn.execute("SELECT handoff_ref FROM task WHERE id = ?", (track_b,)).fetchone()[0]
            m = hub_store.parse_meta(href)
            m["pr_order"] = "custom-B"
            conn.execute("UPDATE task SET handoff_ref = ? WHERE id = ?", (hub_store.format_meta(m), track_b))
            conn.commit()
        self.sync("split", "epic-1", "Track C", "--no-wake")
        kids = {k["id"]: hub_store.parse_meta(k["handoff_ref"]) for k in self.rows_by_parent("epic-1")}
        self.assertEqual(kids[track_a]["pr_order"], "1/3")
        self.assertEqual(kids[track_b]["pr_order"], "custom-B")

        # Nested split from Track A inherits root group_id and group_title.
        nested = self.sync("split", track_a, "Track A-1", "Track A-2", "--no-wake")
        self.assertEqual(nested["group_id"], "epic-1")
        self.assertEqual(nested["group_title"], "Epic root")
        self.assertEqual([c["pr_order"] for c in nested["children"]], ["1/2", "2/2"])

    def test_split_rejects_secret_in_rationale(self) -> None:
        self.sync("add", "my-api", "Secret guard", "--id", "req-sec", "--state", "spec", "--no-wake")
        err = self.sync("split", "req-sec", "Child 1", "--rationale", f"leaked {FAKE_TOKEN}", "--no-wake", expect=2)
        self.assertFalse(err["ok"])
        self.assertIn("secret", err["error"].lower())


if __name__ == "__main__":
    unittest.main()
