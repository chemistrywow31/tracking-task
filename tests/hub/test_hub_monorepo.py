"""Comprehensive unit & integration tests for config.py and src/tt/hub/."""

from __future__ import annotations

import importlib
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
        self.assertEqual(cfg.default_owner_bot, "bot:Lead")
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
        store.mem_put(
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

        # Test D: 90-day seasonal decay + permanent non-decay + stale candidates listing
        m_decay = store.mem_match(
            self.hub_db,
            "feature flag rollout config",
            category="arch",
            now=self.now,
            config=self.cfg,
        )
        self.assertEqual(m_decay["matches"][0]["id"], old_seasonal["id"])
        self.assertTrue(m_decay["matches"][0]["decayed"])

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
        store.mem_put(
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
        store.mem_put(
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

        res_none = store.mem_match(self.hub_db, "unrelated quantum compiler", config=self.cfg)
        self.assertEqual(res_none["verdict"], "NO_MATCH_OR_CONFLICT")
        self.assertFalse(res_none["conflict"])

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
            from_agent="bot:Lead",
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
            from_agent="bot:Lead",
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
        self.assertEqual(rep["mail"]["to_agent"], "bot:Lead")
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

        match_payload = json.loads(resps[2]["result"]["content"][0]["text"])
        self.assertFalse(resps[2]["result"]["isError"])
        self.assertEqual(match_payload["verdict"], "AUTO_DECIDE")
        self.assertEqual(match_payload["recommended_policy"]["policy_code"], "REV01")

        # Also verify Content-Length (LSP) framing directly via mcp_server
        cl_msg = json.dumps({"jsonrpc": "2.0", "id": 9, "method": "ping", "params": {}}).encode("utf-8")
        raw_in = f"Content-Length: {len(cl_msg)}\r\n\r\n".encode("ascii") + cl_msg
        import io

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


if __name__ == "__main__":
    unittest.main()
