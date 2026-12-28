"""Comprehensive unit & integration tests for config.py and src/tt/hub/."""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import os
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
BIN_TT = REPO_ROOT / "bin" / "tt"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hubd = importlib.import_module("tt.hub.hubd")
mail_cli = importlib.import_module("tt.hub.mail_cli")
mcp_server = importlib.import_module("tt.hub.mcp_server")
mem_cli = importlib.import_module("tt.hub.mem_cli")
store = importlib.import_module("tt.hub.store")
sync_client = importlib.import_module("tt.hub.sync_client")


def _fake_api_secret() -> str:
    """Dynamically construct a high-confidence secret pattern for leak-blocking tests."""
    return "sk" + "-" + "proj-" + ("a1B2c3D4" * 3)


def _http_call(
    url: str,
    *,
    method: str = "GET",
    bearer: str | None = None,
    payload: dict | None = None,
) -> tuple[int, dict]:
    headers = {"Accept": "application/json"}
    if bearer is not None:
        headers["Authorization"] = f"Bearer {bearer}"
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw) if raw else {}
        except ValueError:
            body = {"raw": raw}
        return exc.code, body


class ConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-cfg-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)

    def test_example_toml_loads_with_stdlib_and_fallback_parser(self) -> None:
        text = EXAMPLE_TOML.read_text(encoding="utf-8")
        parsed_primary = cfg_mod.parse_toml(text)
        parsed_fallback = cfg_mod._parse_toml_fallback(text)
        self.assertEqual(parsed_primary, parsed_fallback)

        cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.assertTrue(cfg.config_loaded)
        self.assertEqual(cfg.norm_project("webapp"), "my-web-app")
        self.assertEqual(cfg.norm_project("api"), "my-api")
        self.assertEqual(cfg.norm_project("fin-app"), "private-finance-app")
        self.assertEqual(cfg.owner_bot_for("web"), "bot:WebLead")
        self.assertEqual(cfg.gh_repo_for("api"), "acme-dev/my-api")
        self.assertTrue(cfg.is_confidential_project("fin-app"))
        self.assertTrue(cfg.is_confidential_scope("project:private-finance-app"))
        self.assertTrue(cfg.is_confidential_scope("confidential"))
        self.assertFalse(cfg.is_confidential_scope("project:my-api"))
        self.assertTrue(cfg.is_blocked_agent("bot:FinanceLead"))
        self.assertTrue(cfg.has_blocked_marker("contract/fin-app/plan.md"))
        self.assertEqual(cfg.sense.stall_min, 15.0)
        self.assertEqual(cfg.sense.starved_min, 20.0)
        self.assertEqual(cfg.sense.burst_limit, 3)

    def test_missing_config_returns_graceful_defaults(self) -> None:
        missing = self.tmp_path / "does-not-exist.toml"
        cfg = cfg_mod.load_config(missing)
        self.assertFalse(cfg.config_loaded)
        self.assertEqual(cfg.default_owner_bot, "")
        self.assertTrue(cfg.is_confidential_scope("confidential"))
        self.assertEqual(cfg.sense.nudge_cooldown_min, 30.0)

    def test_json_config_supported(self) -> None:
        jp = self.tmp_path / "factory.json"
        jp.write_text(
            json.dumps(
                {
                    "projects": {
                        "alpha": {"repo": "org/alpha", "owner_bot": "bot:Alpha", "aliases": ["alp"]},
                    },
                    "sense": {"burst_limit": 5},
                }
            ),
            encoding="utf-8",
        )
        cfg = cfg_mod.load_config(jp)
        self.assertTrue(cfg.config_loaded)
        self.assertEqual(cfg.norm_project("alp"), "alpha")
        self.assertEqual(cfg.owner_bot_for("alp"), "bot:Alpha")
        self.assertEqual(cfg.sense.burst_limit, 5)


class MemBrainTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-mem-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.now = 1_800_000_000

    def test_legacy_table_alter_migration_is_seamless(self) -> None:
        # Simulate pre-v2.4 decisions table without structured policy columns.
        conn = sqlite3.connect(str(self.hub_db))
        conn.executescript(
            """
            CREATE TABLE decisions (
              id TEXT PRIMARY KEY,
              scope TEXT NOT NULL,
              topic TEXT NOT NULL,
              decision TEXT NOT NULL,
              source TEXT NOT NULL DEFAULT '',
              tags_json TEXT NOT NULL DEFAULT '[]',
              status TEXT NOT NULL DEFAULT 'active',
              supersedes_id TEXT,
              cloud_sync INTEGER NOT NULL DEFAULT 0,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            INSERT INTO decisions VALUES (
              'dec_legacy_1', 'global', 'Legacy storage', 'Prefer self-hosted SQLite over external SaaS',
              'owner', '["sqlite"]', 'active', NULL, 1, 1700000000, 1700000000
            );
            """
        )
        conn.commit()
        conn.close()

        res = store.mem_match(self.hub_db, "sqlite storage", config=self.cfg)
        self.assertEqual(res["verdict"], "DECIDE_AND_NOTIFY")
        self.assertEqual(res["matches"][0]["id"], "dec_legacy_1")
        self.assertEqual(res["matches"][0]["category"], "general")
        self.assertTrue(res["recorded_hit"])
        self.assertFalse(res["hit_deduped"])
        self.assertEqual(res["recommended_policy"]["hit_count"], 1)

    def test_v24_missing_last_hit_query_hash_migration(self) -> None:
        # Simulate an existing DB that has hit_count/last_hit_at (NULL) but lacks last_hit_query_hash.
        conn = sqlite3.connect(str(self.hub_db))
        conn.executescript(
            """
            CREATE TABLE decisions (
              id TEXT PRIMARY KEY,
              scope TEXT NOT NULL,
              topic TEXT NOT NULL,
              decision TEXT NOT NULL,
              source TEXT NOT NULL DEFAULT '',
              tags_json TEXT NOT NULL DEFAULT '[]',
              status TEXT NOT NULL DEFAULT 'active',
              supersedes_id TEXT,
              cloud_sync INTEGER NOT NULL DEFAULT 0,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              policy_code TEXT NOT NULL DEFAULT '',
              category TEXT NOT NULL DEFAULT 'general',
              when_trigger TEXT NOT NULL DEFAULT '',
              principle TEXT NOT NULL DEFAULT '',
              default_action TEXT NOT NULL DEFAULT '',
              authority TEXT NOT NULL DEFAULT 'decide_and_notify',
              exceptions TEXT NOT NULL DEFAULT '',
              evidence TEXT NOT NULL DEFAULT '',
              ttl_class TEXT NOT NULL DEFAULT 'evergreen',
              hit_count INTEGER NOT NULL DEFAULT 0,
              last_hit_at INTEGER
            );
            INSERT INTO decisions VALUES (
              'dec_v24_1', 'global', 'SQLite WAL mode', 'Use WAL mode for local SQLite',
              'owner', '["sqlite"]', 'active', NULL, 1, 1700000000, 1700000000,
              'DB01', 'arch', 'sqlite wal journal mode', 'Zero-dep local DB',
              'Enable WAL pragma', 'auto_decide', '', '', 'evergreen', 0, NULL
            );
            """
        )
        conn.commit()
        conn.close()

        first = store.mem_match(self.hub_db, "sqlite wal mode", category="arch", now=self.now, config=self.cfg)
        self.assertEqual(first["verdict"], "AUTO_DECIDE")
        self.assertTrue(first["recorded_hit"])
        self.assertFalse(first["hit_deduped"])
        self.assertEqual(first["primary_policy"]["hit_count"], 1)
        self.assertEqual(first["primary_policy"]["last_hit_at"], self.now)

        # Column must exist after migration and prevent immediate duplicate inflation.
        with store.connect_hub(self.hub_db, config=self.cfg) as conn:
            cols = {row[1] for row in conn.execute("PRAGMA table_info(decisions)").fetchall()}
            self.assertIn("last_hit_query_hash", cols)
            row = conn.execute(
                "SELECT hit_count, last_hit_at, last_hit_query_hash FROM decisions WHERE id = 'dec_v24_1'"
            ).fetchone()
            self.assertEqual(row["hit_count"], 1)
            self.assertEqual(row["last_hit_at"], self.now)
            self.assertEqual(len(row["last_hit_query_hash"]), 16)

        dup = store.mem_match(self.hub_db, "sqlite wal mode", category="arch", now=self.now + 5, config=self.cfg)
        self.assertFalse(dup["recorded_hit"])
        self.assertTrue(dup["hit_deduped"])
        self.assertEqual(dup["primary_policy"]["hit_count"], 1)

    def test_six_step_mem_match_cjk_scope_redline_specificity_decay_and_hit(self) -> None:
        # 1. Superseded policy (must be pruned in Step 1)
        old = store.mem_put(
            self.hub_db,
            scope="global",
            topic="Merge policy",
            category="test_review",
            when_trigger="merge pull request review findings",
            principle="Old rule block on all warnings",
            default_action="Block merge on low findings",
            authority="auto_decide",
            now=self.now - 1000,
            config=self.cfg,
        )
        store.mem_supersede(
            self.hub_db,
            old_id=old["id"],
            decision="Block merges only on HIGH severity findings",
            principle="Block merges only on HIGH severity findings",
            default_action="Approve merge when zero HIGH findings remain",
            now=self.now - 500,
            config=self.cfg,
        )

        # 2. Other project policy (must be excluded when project=my-api)
        store.mem_put(
            self.hub_db,
            scope="project:my-web-app",
            topic="Web bundle size",
            category="delivery",
            when_trigger="deploy release bundle",
            default_action="Check bundle size budget",
            authority="auto_decide",
            now=self.now - 500,
            config=self.cfg,
        )

        # 3. Global delivery policy vs project:my-api override (specificity x1.35)
        global_rule = store.mem_put(
            self.hub_db,
            scope="global",
            topic="Default release cadence",
            category="delivery",
            when_trigger="release deploy pipeline staging",
            principle="Ship incrementally",
            default_action="Deploy to staging first",
            authority="decide_and_notify",
            now=self.now - 500,
            config=self.cfg,
        )
        proj_rule = store.mem_put(
            self.hub_db,
            scope="project:my-api",
            topic="API release cadence",
            category="delivery",
            when_trigger="release deploy pipeline staging",
            principle="Canary rollouts for API",
            default_action="Run canary deploy for 10 minutes",
            authority="auto_decide",
            now=self.now - 500,
            config=self.cfg,
        )

        # 4. Security redline (CJK) — must ALWAYS be included even when querying category=delivery
        redline = store.mem_put(
            self.hub_db,
            scope="global",
            policy_code="SEC01",
            topic="正式環境資料庫遷移",
            category="security_redline",
            when_trigger="正式環境 資料庫遷移 刪除資料表 不可逆",
            principle="高危不可逆變更必先請人類拍板",
            default_action="開 4 行決策卡等待核准",
            authority="must_ask",
            now=self.now - 500,
            config=self.cfg,
        )

        # 5. Seasonal policy older than 90 days (decay x0.6) vs permanent policy older than 90 days (no decay)
        old_seasonal = store.mem_put(
            self.hub_db,
            scope="global",
            topic="Temporary feature flag style",
            category="arch",
            when_trigger="feature flag rollout config",
            default_action="Use temporary env toggle",
            authority="auto_decide",
            ttl_class="seasonal",
            now=self.now - 100 * 86400,
            config=self.cfg,
        )
        old_permanent = store.mem_put(
            self.hub_db,
            scope="global",
            topic="Permanent zero-dep core rule",
            category="arch",
            when_trigger="python stdlib zero external dependencies",
            default_action="Keep runtime strictly stdlib",
            authority="auto_decide",
            ttl_class="permanent",
            now=self.now - 120 * 86400,
            config=self.cfg,
        )

        # Test A: Project specificity beats equal global rule + record_hit updates counters
        m_spec = store.mem_match(
            self.hub_db,
            "release deploy pipeline staging",
            project="api",  # alias -> my-api
            category="delivery",
            record_hit=True,
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(m_spec["verdict"], "AUTO_DECIDE")
        self.assertEqual(m_spec["recommended_policy"]["id"], proj_rule["id"])
        self.assertEqual(m_spec["recommended_policy"]["hit_count"], 1)
        self.assertEqual(m_spec["recommended_policy"]["last_hit_at"], self.now)
        self.assertTrue(m_spec["recorded_hit"])
        self.assertFalse(m_spec["hit_deduped"])
        # Secondary match (global_rule) must NOT be incremented.
        secondary_hits = [m for m in m_spec["matches"] if m["id"] == global_rule["id"]]
        self.assertEqual(len(secondary_hits), 1)
        self.assertEqual(secondary_hits[0]["hit_count"], 0)
        self.assertIsNone(secondary_hits[0]["last_hit_at"])
        # Ensure my-web-app was excluded by scope pruning
        scopes = {m["scope"] for m in m_spec["matches"]}
        self.assertNotIn("project:my-web-app", scopes)

        # Test B: CJK 2-gram/3-gram match + security_redline always included under category=delivery + must_ask supremacy
        m_cjk = store.mem_match(
            self.hub_db,
            "這次發佈要做正式環境資料庫遷移，可以直接執行嗎？",
            project="my-api",
            category="delivery",
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(m_cjk["verdict"], "MUST_ASK")
        self.assertEqual(m_cjk["recommended_policy"]["id"], redline["id"])

        # Test C: Superseded rule does not appear in active matches
        m_rev = store.mem_match(
            self.hub_db,
            "merge pull request review findings",
            category="test_review",
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(m_rev["verdict"], "AUTO_DECIDE")
        self.assertNotIn(old["id"], [m["id"] for m in m_rev["matches"]])

        # Test D: 90-day seasonal decay + permanent non-decay + stale candidates listing (dry-run preserves staleness)
        m_decay = store.mem_match(
            self.hub_db,
            "feature flag rollout config",
            category="arch",
            record_hit=False,
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(m_decay["matches"][0]["id"], old_seasonal["id"])
        self.assertTrue(m_decay["matches"][0]["decayed"])
        self.assertFalse(m_decay["recorded_hit"])
        self.assertFalse(m_decay["hit_deduped"])

        m_perm = store.mem_match(
            self.hub_db,
            "python stdlib zero external dependencies",
            category="arch",
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(m_perm["matches"][0]["id"], old_permanent["id"])
        self.assertEqual(m_perm["matches"][0]["ttl_class"], "permanent")
        self.assertFalse(m_perm["matches"][0]["decayed"])

        stale = store.mem_stale_candidates(self.hub_db, days=90, now=self.now, config=self.cfg)
        self.assertEqual([c["id"] for c in stale], [old_seasonal["id"]])

    def test_conflict_detection_and_no_match(self) -> None:
        c1 = store.mem_put(
            self.hub_db,
            scope="global",
            category="arch",
            topic="ORM choice for services",
            when_trigger="orm sql query layer",
            default_action="Always use raw SQL without ORM",
            authority="auto_decide",
            now=self.now,
            config=self.cfg,
        )
        c2 = store.mem_put(
            self.hub_db,
            scope="global",
            category="arch",
            topic="ORM choice for services",
            when_trigger="orm sql query layer",
            default_action="Prefer lightweight ORM models",
            authority="decide_and_notify",
            now=self.now,
            config=self.cfg,
        )

        res_conflict = store.mem_match(self.hub_db, "orm sql query layer", category="arch", config=self.cfg)
        self.assertEqual(res_conflict["verdict"], "NO_MATCH_OR_CONFLICT")
        self.assertTrue(res_conflict["conflict"])
        self.assertIsNone(res_conflict["recommended_policy"])
        self.assertIsNone(res_conflict["primary_policy"])
        self.assertFalse(res_conflict["recorded_hit"])
        self.assertFalse(res_conflict["hit_deduped"])
        with store.connect_hub(self.hub_db, config=self.cfg) as conn:
            for cid in (c1["id"], c2["id"]):
                row = conn.execute("SELECT hit_count, last_hit_at FROM decisions WHERE id = ?", (cid,)).fetchone()
                self.assertEqual(row["hit_count"], 0)
                self.assertIsNone(row["last_hit_at"])

        res_none = store.mem_match(self.hub_db, "unrelated quantum compiler", config=self.cfg)
        self.assertEqual(res_none["verdict"], "NO_MATCH_OR_CONFLICT")
        self.assertFalse(res_none["conflict"])
        self.assertIsNone(res_none["recommended_policy"])
        self.assertIsNone(res_none["primary_policy"])
        self.assertFalse(res_none["recorded_hit"])
        self.assertFalse(res_none["hit_deduped"])

    def test_mem_match_default_hit_primary_only_and_dedupe_window(self) -> None:
        primary = store.mem_put(
            self.hub_db,
            scope="project:my-api",
            category="arch",
            authority="auto_decide",
            policy_code="DB01",
            topic="SQLite storage engine",
            when_trigger="sqlite local storage engine wal persistence",
            default_action="Use SQLite WAL mode",
            now=self.now - 100,
            config=self.cfg,
        )
        secondary = store.mem_put(
            self.hub_db,
            scope="global",
            category="arch",
            authority="decide_and_notify",
            policy_code="DB02",
            topic="General storage guidance",
            when_trigger="storage backup",
            default_action="Keep regular local backups",
            now=self.now - 100,
            config=self.cfg,
        )

        # 1. Default record_hit=True increments only primary_policy.
        r1 = store.mem_match(
            self.hub_db,
            "sqlite local storage",
            project="my-api",
            category="arch",
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(r1["verdict"], "AUTO_DECIDE")
        self.assertEqual(r1["primary_policy"]["id"], primary["id"])
        self.assertTrue(r1["recorded_hit"])
        self.assertFalse(r1["hit_deduped"])
        self.assertEqual(r1["primary_policy"]["hit_count"], 1)
        self.assertEqual(r1["primary_policy"]["last_hit_at"], self.now)
        self.assertGreaterEqual(len(r1["matches"]), 2)
        sec_in_res = next(m for m in r1["matches"] if m["id"] == secondary["id"])
        self.assertEqual(sec_in_res["hit_count"], 0)
        self.assertIsNone(sec_in_res["last_hit_at"])

        # 2. Same normalized query (case + collapsed whitespace) within 30s is deduped.
        r2 = store.mem_match(
            self.hub_db,
            "  SQLite   LOCAL   Storage ",
            project="api",  # alias -> my-api
            category="arch",
            now=self.now + 10,
            config=self.cfg,
        )
        self.assertFalse(r2["recorded_hit"])
        self.assertTrue(r2["hit_deduped"])
        self.assertEqual(r2["primary_policy"]["hit_count"], 1)
        self.assertEqual(r2["primary_policy"]["last_hit_at"], self.now)

        # 3. Different query hitting the same primary policy within 30s increments immediately.
        r3 = store.mem_match(
            self.hub_db,
            "sqlite wal persistence",
            project="my-api",
            category="arch",
            now=self.now + 12,
            config=self.cfg,
        )
        self.assertTrue(r3["recorded_hit"])
        self.assertFalse(r3["hit_deduped"])
        self.assertEqual(r3["primary_policy"]["hit_count"], 2)
        self.assertEqual(r3["primary_policy"]["last_hit_at"], self.now + 12)

        # 4. Dry-run (record_hit=False) never increments and sets both flags False.
        r4 = store.mem_match(
            self.hub_db,
            "sqlite engine wal",
            project="my-api",
            category="arch",
            record_hit=False,
            now=self.now + 15,
            config=self.cfg,
        )
        self.assertFalse(r4["recorded_hit"])
        self.assertFalse(r4["hit_deduped"])
        self.assertEqual(r4["primary_policy"]["hit_count"], 2)

        # 5. After dedupe window (>= 30s) expires, same query increments again.
        r5 = store.mem_match(
            self.hub_db,
            "sqlite wal persistence",
            project="my-api",
            category="arch",
            now=self.now + 12 + store.HIT_DEDUPE_WINDOW_SEC,
            config=self.cfg,
        )
        self.assertTrue(r5["recorded_hit"])
        self.assertFalse(r5["hit_deduped"])
        self.assertEqual(r5["primary_policy"]["hit_count"], 3)
        self.assertEqual(r5["primary_policy"]["last_hit_at"], self.now + 12 + store.HIT_DEDUPE_WINDOW_SEC)

        # Verify DB state: primary=3, secondary=0.
        with store.connect_hub(self.hub_db, config=self.cfg) as conn:
            p_row = conn.execute("SELECT hit_count FROM decisions WHERE id = ?", (primary["id"],)).fetchone()
            s_row = conn.execute("SELECT hit_count, last_hit_at FROM decisions WHERE id = ?", (secondary["id"],)).fetchone()
            self.assertEqual(p_row["hit_count"], 3)
            self.assertEqual(s_row["hit_count"], 0)
            self.assertIsNone(s_row["last_hit_at"])

    def test_secret_block_and_confidential_local_only(self) -> None:
        with self.assertRaises(store.SecretLeakError):
            store.mem_put(
                self.hub_db,
                scope="global",
                topic="Leaked key",
                decision=f"Key is {_fake_api_secret()}",
                config=self.cfg,
            )

        with self.assertRaises(store.ConfidentialRedLineError):
            store.mem_put(
                self.hub_db,
                scope="project:private-finance-app",
                topic="Local ledger rule",
                decision="Keep local only",
                cloud_sync=True,
                config=self.cfg,
            )

        local_dec = store.mem_put(
            self.hub_db,
            scope="project:private-finance-app",
            topic="Local ledger rule",
            decision="Keep local only",
            cloud_sync=False,
            config=self.cfg,
        )
        self.assertEqual(local_dec["cloud_sync"], 0)

    def test_mem_cli_roundtrip(self) -> None:
        rc = mem_cli.main(
            [
                "--db",
                str(self.hub_db),
                "--config",
                str(EXAMPLE_TOML),
                "put",
                "--scope",
                "global",
                "--category",
                "arch",
                "--authority",
                "auto_decide",
                "--topic",
                "SQLite preference",
                "--when-trigger",
                "database storage sqlite saas",
                "--principle",
                "Prefer self-hosted SQLite over external SaaS",
                "--json",
            ]
        )
        self.assertEqual(rc, 0)
        rc2 = mem_cli.main(
            ["--db", str(self.hub_db), "--config", str(EXAMPLE_TOML), "match", "sqlite storage", "--record-hit", "--json"]
        )
        self.assertEqual(rc2, 0)

    def test_mem_cli_hit_flags_default_compat_dry_run_and_mutex(self) -> None:
        store.mem_put(
            self.hub_db,
            scope="global",
            category="arch",
            authority="auto_decide",
            topic="SQLite preference",
            when_trigger="database storage sqlite saas local engine",
            principle="Prefer self-hosted SQLite over external SaaS",
            now=self.now - 100,
            config=self.cfg,
        )

        def _run_match_json(extra_args: list[str]) -> dict:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = mem_cli.main(
                    [
                        "--db",
                        str(self.hub_db),
                        "--config",
                        str(EXAMPLE_TOML),
                        "match",
                        *extra_args,
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            return json.loads(buf.getvalue())

        # Default (no flag) automatically records hit.
        d1 = _run_match_json(["sqlite storage", "--now", str(self.now)])
        self.assertTrue(d1["recorded_hit"])
        self.assertFalse(d1["hit_deduped"])
        self.assertEqual(d1["primary_policy"]["hit_count"], 1)

        # Backward-compatible --record-hit records hit.
        d2 = _run_match_json(["database sqlite", "--record-hit", "--now", str(self.now + 1)])
        self.assertTrue(d2["recorded_hit"])
        self.assertFalse(d2["hit_deduped"])
        self.assertEqual(d2["primary_policy"]["hit_count"], 2)

        # Dry-run --no-record-hit does not increment hit_count.
        d3 = _run_match_json(["local sqlite engine", "--no-record-hit", "--now", str(self.now + 2)])
        self.assertFalse(d3["recorded_hit"])
        self.assertFalse(d3["hit_deduped"])
        self.assertEqual(d3["primary_policy"]["hit_count"], 2)

        # Mutually exclusive flags fail with SystemExit(2).
        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf), self.assertRaises(SystemExit) as cm:
            mem_cli.main(
                [
                    "--db",
                    str(self.hub_db),
                    "--config",
                    str(EXAMPLE_TOML),
                    "match",
                    "sqlite storage",
                    "--record-hit",
                    "--no-record-hit",
                ]
            )
        self.assertEqual(cm.exception.code, 2)


class MailAndMcpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-mail-mcp-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)

    def test_mail_lifecycle_and_offline_flush(self) -> None:
        sent = store.mail_send(
            self.hub_db,
            from_agent="bot:ApiLead",
            to_agent="cli:worker",
            subject="Review PR #42",
            body="Please inspect API pagination changes.",
            task_id="my-api-01",
            dedupe_key="pr42-rev",
            config=self.cfg,
        )
        mid = sent["mail"]["id"]
        self.assertFalse(sent["deduped"])

        dup = store.mail_send(
            self.hub_db,
            from_agent="bot:ApiLead",
            to_agent="cli:worker",
            subject="Review PR #42",
            body="Duplicate",
            dedupe_key="pr42-rev",
            config=self.cfg,
        )
        self.assertTrue(dup["deduped"])
        self.assertEqual(dup["mail"]["id"], mid)

        inbox = store.mail_inbox(self.hub_db, to_agent="cli:worker", status="pending", config=self.cfg)
        self.assertEqual([m["id"] for m in inbox], [mid])

        claimed = store.mail_claim(self.hub_db, mail_id=mid, by="cli:worker", config=self.cfg)
        self.assertEqual(claimed["status"], "claimed")

        acked = store.mail_ack(self.hub_db, mail_id=mid, by="cli:worker", note="LGTM", config=self.cfg)
        self.assertEqual(acked["status"], "acked")
        self.assertEqual(acked["receipt_note"], "LGTM")

        rep = store.mail_reply(
            self.hub_db,
            mail_id=mid,
            from_agent="cli:worker",
            body="Approved with zero HIGH issues.",
            config=self.cfg,
        )
        self.assertEqual(rep["mail"]["to_agent"], "bot:ApiLead")
        self.assertEqual(rep["mail"]["thread_ref"], mid)
        self.assertTrue(rep["mail"]["subject"].startswith("Re: "))

        # Offline flush test: mark one message offline_queued and flush via dry-run + CLI
        with store.connect_hub(self.hub_db, config=self.cfg) as conn:
            conn.execute(
                "UPDATE mailbox SET delivery_state = 'offline_queued' WHERE id = ?",
                (rep["mail"]["id"],),
            )
            conn.commit()
        dry = store.mail_flush_offline(self.hub_db, dry_run=True, config=self.cfg)
        self.assertEqual(dry["queued_count"], 1)
        self.assertEqual(mail_cli.main(["--db", str(self.hub_db), "status", mid, "--json"]), 0)

    def test_mcp_stdio_nine_tools_and_mem_match(self) -> None:
        store.mem_put(
            self.hub_db,
            scope="global",
            category="test_review",
            authority="auto_decide",
            policy_code="REV01",
            topic="Merge gate severity",
            when_trigger="merge review severity findings high",
            principle="Block merges only on HIGH severity findings",
            default_action="Log medium/low as advisory and merge",
            config=self.cfg,
        )

        reqs = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "mem_match", "arguments": {"query": "merge review severity high", "record_hit": True}},
            },
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "sense_status", "arguments": {}},
            },
        ]
        stdin_payload = "".join(json.dumps(r) + "\n" for r in reqs)
        proc = subprocess.run(
            [
                sys.executable,
                str(BIN_TT),
                "mcp",
                "--hub-db",
                str(self.hub_db),
                "--tasks-db",
                str(self.tasks_db),
                "--config",
                str(EXAMPLE_TOML),
            ],
            input=stdin_payload,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        resps = [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]
        self.assertEqual([r["id"] for r in resps], [1, 2, 3, 4])

        tools = resps[1]["result"]["tools"]
        tool_names = [t["name"] for t in tools]
        self.assertEqual(len(tool_names), 9)
        self.assertEqual(
            set(tool_names),
            {
                "mem_match",
                "mem_search",
                "mem_put",
                "mem_list",
                "mail_send",
                "mail_inbox",
                "mail_claim",
                "mail_ack",
                "sense_status",
            },
        )

        match_tool = next(t for t in tools if t["name"] == "mem_match")
        self.assertIs(match_tool["inputSchema"]["properties"]["record_hit"]["default"], True)

        match_payload = json.loads(resps[2]["result"]["content"][0]["text"])
        self.assertFalse(resps[2]["result"]["isError"])
        self.assertEqual(match_payload["verdict"], "AUTO_DECIDE")
        self.assertEqual(match_payload["recommended_policy"]["policy_code"], "REV01")
        self.assertTrue(match_payload["recorded_hit"])
        self.assertEqual(match_payload["recommended_policy"]["hit_count"], 1)

        # Also verify Content-Length (LSP) framing directly via mcp_server
        cl_msg = json.dumps({"jsonrpc": "2.0", "id": 9, "method": "ping", "params": {}}).encode("utf-8")
        raw_in = f"Content-Length: {len(cl_msg)}\r\n\r\n".encode("ascii") + cl_msg

        out_buf = io.BytesIO()
        mcp_server.serve_stdio(
            str(self.hub_db),
            str(self.tasks_db),
            config=self.cfg,
            in_stream=io.BytesIO(raw_in),
            out_stream=out_buf,
        )
        out_raw = out_buf.getvalue()
        self.assertTrue(out_raw.startswith(b"Content-Length: "))

    def test_mcp_mem_match_default_hit_none_and_dry_run(self) -> None:
        store.mem_put(
            self.hub_db,
            scope="global",
            category="test_review",
            authority="auto_decide",
            policy_code="REV02",
            topic="Merge severity rule",
            when_trigger="merge review severity findings high blocking",
            default_action="Block only on HIGH findings",
            config=self.cfg,
        )

        # Omitted record_hit defaults to True.
        r1, err1 = mcp_server.call_tool(
            "mem_match",
            {"query": "merge review severity"},
            str(self.hub_db),
            str(self.tasks_db),
            config=self.cfg,
        )
        self.assertFalse(err1)
        self.assertTrue(r1["recorded_hit"])
        self.assertEqual(r1["primary_policy"]["hit_count"], 1)

        # Explicit record_hit=None also defaults to True.
        r2, err2 = mcp_server.call_tool(
            "mem_match",
            {"query": "findings high blocking", "record_hit": None},
            str(self.hub_db),
            str(self.tasks_db),
            config=self.cfg,
        )
        self.assertFalse(err2)
        self.assertTrue(r2["recorded_hit"])
        self.assertEqual(r2["primary_policy"]["hit_count"], 2)

        # Explicit record_hit=False is dry-run.
        r3, err3 = mcp_server.call_tool(
            "mem_match",
            {"query": "merge high findings", "record_hit": False},
            str(self.hub_db),
            str(self.tasks_db),
            config=self.cfg,
        )
        self.assertFalse(err3)
        self.assertFalse(r3["recorded_hit"])
        self.assertFalse(r3["hit_deduped"])
        self.assertEqual(r3["primary_policy"]["hit_count"], 2)


class HubdAndSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-hubd-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.server_db = self.tmp_path / "server_hub.sqlite3"
        self.client_a_db = self.tmp_path / "client_a.sqlite3"
        self.client_b_db = self.tmp_path / "client_b.sqlite3"

        self.secret_val = secrets.token_hex(24)
        self.token_file = self.tmp_path / "hub_token"
        self.token_file.write_text(self.secret_val + "\n", encoding="utf-8")
        os.chmod(self.token_file, 0o600)

        loaded = hubd.load_bearer_secret(
            str(self.token_file),
            allow_insecure_local_dev=False,
            host="127.0.0.1",
        )
        self.assertEqual(loaded, self.secret_val)
        self.assertEqual(stat.S_IMODE(self.token_file.stat().st_mode), 0o600)

        self.srv = hubd.build_server(
            host="127.0.0.1",
            port=0,
            db_path=self.server_db,
            bearer_secret=loaded,
            config=self.cfg,
        )
        self.port = self.srv.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)

    def _stop_server(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=3)

    def test_hubd_auth_mcp_match_403_isolation_and_bidirectional_sync(self) -> None:
        # 1. /health is 200 without auth
        st, body = _http_call(f"{self.base_url}/health")
        self.assertEqual(st, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["service"], "tt-hubd")

        # 2. Unauth /api/mem -> 401; wrong credential -> 401
        st_no, _ = _http_call(f"{self.base_url}/api/mem")
        self.assertEqual(st_no, 401)
        st_bad, _ = _http_call(f"{self.base_url}/api/mem", bearer="wrong-cred")
        self.assertEqual(st_bad, 401)

        # 3. Bearer POST /api/mem + POST /api/mem/match + GET /api/mem/match -> 200
        st_put, put_body = _http_call(
            f"{self.base_url}/api/mem",
            method="POST",
            bearer=self.secret_val,
            payload={
                "scope": "global",
                "category": "arch",
                "authority": "auto_decide",
                "policy_code": "ARCH01",
                "topic": "Self-hosted SQLite",
                "when_trigger": "sqlite local storage database saas",
                "principle": "Prefer self-hosted SQLite over external SaaS",
                "default_action": "Use SQLite WAL with 0600 permissions",
            },
        )
        self.assertEqual(st_put, 200)
        self.assertTrue(put_body["ok"])

        st_m, m_body = _http_call(
            f"{self.base_url}/api/mem/match",
            method="POST",
            bearer=self.secret_val,
            payload={"query": "local sqlite storage", "category": "arch"},
        )
        self.assertEqual(st_m, 200)
        self.assertEqual(m_body["verdict"], "AUTO_DECIDE")
        self.assertEqual(m_body["recommended_policy"]["policy_code"], "ARCH01")

        st_mg, mg_body = _http_call(
            f"{self.base_url}/api/mem/match?q=sqlite+storage&category=arch",
            method="GET",
            bearer=self.secret_val,
        )
        self.assertEqual(st_mg, 200)
        self.assertEqual(mg_body["verdict"], "AUTO_DECIDE")

        # 4. Bearer POST /mcp -> 200
        st_mcp, mcp_body = _http_call(
            f"{self.base_url}/mcp",
            method="POST",
            bearer=self.secret_val,
            payload={
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "mem_match", "arguments": {"query": "sqlite database"}},
            },
        )
        self.assertEqual(st_mcp, 200)
        mcp_res = json.loads(mcp_body["result"]["content"][0]["text"])
        self.assertEqual(mcp_res["verdict"], "AUTO_DECIDE")

        # 5. Confidential & secret payloads hard-blocked with HTTP 403
        st_conf, _ = _http_call(
            f"{self.base_url}/api/mem",
            method="POST",
            bearer=self.secret_val,
            payload={
                "scope": "project:private-finance-app",
                "topic": "Confidential rule",
                "decision": "Must stay local",
            },
        )
        self.assertEqual(st_conf, 403)

        st_sec, _ = _http_call(
            f"{self.base_url}/api/mail",
            method="POST",
            bearer=self.secret_val,
            payload={
                "from_agent": "bot:WebLead",
                "to_agent": "bot:ApiLead",
                "subject": "Oops",
                "body": f"Secret {_fake_api_secret()}",
            },
        )
        self.assertEqual(st_sec, 403)

        st_agent, _ = _http_call(
            f"{self.base_url}/api/mail",
            method="POST",
            bearer=self.secret_val,
            payload={
                "from_agent": "bot:FinanceLead",
                "to_agent": "bot:ApiLead",
                "subject": "Finance sync",
                "body": "Must be blocked",
            },
        )
        self.assertEqual(st_agent, 403)

        # 6. Bidirectional sync roundtrip: client A pushes syncable & skips confidential/local-only -> client B pulls
        store.mem_put(
            self.client_a_db,
            scope="project:my-api",
            category="delivery",
            authority="auto_decide",
            policy_code="DEL01",
            topic="Syncable delivery rule",
            when_trigger="api canary release",
            principle="Always run canary before full rollout",
            default_action="Run 10m canary",
            cloud_sync=True,
            now=int(time.time()),
            config=self.cfg,
        )
        store.mem_put(
            self.client_a_db,
            scope="project:private-finance-app",
            topic="Strictly local finance rule",
            decision="Never sync off-machine",
            cloud_sync=False,
            now=int(time.time()),
            config=self.cfg,
        )
        store.mail_send(
            self.client_a_db,
            from_agent="bot:ApiLead",
            to_agent="bot:WebLead",
            subject="Schema updated",
            body="New pagination cursor ready.",
            scope="project:my-api",
            config=self.cfg,
        )

        push_res = sync_client.do_push(
            self.client_a_db,
            self.base_url,
            self.secret_val,
            config=self.cfg,
        )
        self.assertEqual(push_res["pushed_decisions"], 1)
        self.assertEqual(push_res["skipped"]["decisions_local_or_confidential"], 1)
        self.assertEqual(push_res["pushed_mailbox"], 1)

        pull_res = sync_client.do_pull(
            self.client_b_db,
            self.base_url,
            self.secret_val,
            config=self.cfg,
        )
        self.assertGreaterEqual(pull_res["pulled_decisions"], 2)  # ARCH01 + DEL01
        self.assertEqual(pull_res["pulled_mailbox"], 1)

        # Verify structured fields survived full roundtrip into client B and confidential rule never appeared
        b_match = store.mem_match(
            self.client_b_db,
            "api canary release",
            project="my-api",
            category="delivery",
            config=self.cfg,
        )
        self.assertEqual(b_match["verdict"], "AUTO_DECIDE")
        self.assertEqual(b_match["recommended_policy"]["policy_code"], "DEL01")
        b_all = store.mem_list(self.client_b_db, include_inactive=True, config=self.cfg)
        self.assertFalse(any("private-finance-app" in d["scope"] for d in b_all))

    def test_hubd_mem_match_default_hit_dry_run_get_post_and_mcp(self) -> None:
        st_put, _ = _http_call(
            f"{self.base_url}/api/mem",
            method="POST",
            bearer=self.secret_val,
            payload={
                "scope": "global",
                "category": "arch",
                "authority": "auto_decide",
                "policy_code": "ARCH02",
                "topic": "SQLite WAL default",
                "when_trigger": "sqlite wal storage database local disk engine",
                "default_action": "Use SQLite WAL mode locally",
            },
        )
        self.assertEqual(st_put, 200)

        # MCP tools/list exposes record_hit default True.
        st_tl, tl_body = _http_call(
            f"{self.base_url}/mcp",
            method="POST",
            bearer=self.secret_val,
            payload={"jsonrpc": "2.0", "id": 10, "method": "tools/list", "params": {}},
        )
        self.assertEqual(st_tl, 200)
        mm_tool = next(t for t in tl_body["result"]["tools"] if t["name"] == "mem_match")
        self.assertIs(mm_tool["inputSchema"]["properties"]["record_hit"]["default"], True)

        # 1. POST /api/mem/match without record_hit auto-records hit (1).
        st1, b1 = _http_call(
            f"{self.base_url}/api/mem/match",
            method="POST",
            bearer=self.secret_val,
            payload={"query": "sqlite wal storage", "category": "arch"},
        )
        self.assertEqual(st1, 200)
        self.assertTrue(b1["recorded_hit"])
        self.assertFalse(b1["hit_deduped"])
        self.assertEqual(b1["primary_policy"]["hit_count"], 1)

        # 2. Immediate duplicate query on POST /api/mem/match is deduped.
        st1d, b1d = _http_call(
            f"{self.base_url}/api/mem/match",
            method="POST",
            bearer=self.secret_val,
            payload={"query": "  SQLite   WAL   storage ", "category": "arch"},
        )
        self.assertEqual(st1d, 200)
        self.assertFalse(b1d["recorded_hit"])
        self.assertTrue(b1d["hit_deduped"])
        self.assertEqual(b1d["primary_policy"]["hit_count"], 1)

        # 3. POST /api/mem/match with record_hit=false is dry-run (stays 1).
        st2, b2 = _http_call(
            f"{self.base_url}/api/mem/match",
            method="POST",
            bearer=self.secret_val,
            payload={"query": "sqlite database local", "category": "arch", "record_hit": False},
        )
        self.assertEqual(st2, 200)
        self.assertFalse(b2["recorded_hit"])
        self.assertFalse(b2["hit_deduped"])
        self.assertEqual(b2["primary_policy"]["hit_count"], 1)

        # 4. POST /api/mem/match with record_hit=null defaults to True (2).
        st3, b3 = _http_call(
            f"{self.base_url}/api/mem/match",
            method="POST",
            bearer=self.secret_val,
            payload={"query": "sqlite database local", "category": "arch", "record_hit": None},
        )
        self.assertEqual(st3, 200)
        self.assertTrue(b3["recorded_hit"])
        self.assertEqual(b3["primary_policy"]["hit_count"], 2)

        # 5. GET /api/mem/match without record_hit param defaults to True (3).
        st4, b4 = _http_call(
            f"{self.base_url}/api/mem/match?q=sqlite+disk+engine&category=arch",
            method="GET",
            bearer=self.secret_val,
        )
        self.assertEqual(st4, 200)
        self.assertTrue(b4["recorded_hit"])
        self.assertEqual(b4["primary_policy"]["hit_count"], 3)

        # 6. GET /api/mem/match with record_hit=0 / false / no are all dry-run (stay 3).
        for flag, q in (("0", "sqlite+wal+disk"), ("false", "sqlite+local+disk"), ("no", "sqlite+engine+wal")):
            stg, bg = _http_call(
                f"{self.base_url}/api/mem/match?q={q}&category=arch&record_hit={flag}",
                method="GET",
                bearer=self.secret_val,
            )
            self.assertEqual(stg, 200)
            self.assertFalse(bg["recorded_hit"])
            self.assertFalse(bg["hit_deduped"])
            self.assertEqual(bg["primary_policy"]["hit_count"], 3)

        # 7. POST /mcp tools/call without record_hit auto-records hit (4); with false stays 4.
        st_m1, m1_wrap = _http_call(
            f"{self.base_url}/mcp",
            method="POST",
            bearer=self.secret_val,
            payload={
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {"name": "mem_match", "arguments": {"query": "sqlite local engine", "category": "arch"}},
            },
        )
        self.assertEqual(st_m1, 200)
        m1 = json.loads(m1_wrap["result"]["content"][0]["text"])
        self.assertTrue(m1["recorded_hit"])
        self.assertEqual(m1["primary_policy"]["hit_count"], 4)

        st_m2, m2_wrap = _http_call(
            f"{self.base_url}/mcp",
            method="POST",
            bearer=self.secret_val,
            payload={
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "mem_match",
                    "arguments": {"query": "sqlite wal database", "category": "arch", "record_hit": False},
                },
            },
        )
        self.assertEqual(st_m2, 200)
        m2 = json.loads(m2_wrap["result"]["content"][0]["text"])
        self.assertFalse(m2["recorded_hit"])
        self.assertFalse(m2["hit_deduped"])
        self.assertEqual(m2["primary_policy"]["hit_count"], 4)


if __name__ == "__main__":
    unittest.main()
