"""Loopback integration with an isolated ledger, real SSE and no external runner."""

import http.client
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import test_cache_and_sse_api as cache_tests
import ui_synth
from test_pipelines_api import _make_custom_blueprint
from ttenv import BIN, FIXTURES

from tt.hub import store as hub
from tt.model_config import default_model_config
from tt.ui import server

GLOBAL = "/api/config/models"
PRIMARY = {"runner": "runner-a", "model": "model-a", "effort": "high"}
BACKUP = {"runner": "runner-b", "model": "model-b", "effort": "medium"}


def change(revision, **fields):
    return dict(expected_revision=revision, request_id=str(uuid.uuid4()), **fields)


class ModelsApiTests(unittest.TestCase):
    _req = cache_tests.CacheAndSseApiTests._req

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = self.root / "config"
        self.path = self.config / "models.json"
        self.db = ui_synth.new_db(self.root)
        self.hub = self.root / "hub.sqlite3"
        self.pipe = self.root / "pipelines.json"
        self.factory_cfg = self.root / "factory.toml"
        self.factory_cfg.write_text(
            '[projects.alpha]\nowner_bot = "bot:AlphaLead"\n\n[projects.beta]\nowner_bot = "bot:BetaLead"\n',
            encoding="utf-8",
        )
        env = patch.dict(
            os.environ,
            TT_CONFIG_DIR=str(self.config),
            TT_FACTORY_CONFIG=str(self.factory_cfg),
            TT_DB_PATH=str(self.db),
            TT_HUB_DB=str(self.hub),
            TT_PIPELINES_PATH=str(self.pipe),
        )
        env.start()
        self.addCleanup(env.stop)
        with closing(sqlite3.connect(self.db)) as db:
            for tid in ("alpha", "beta"):
                ui_synth.add_task(db, tid, tid, "ready", int(time.time()), segment="dev")
            db.commit()
        self.srv = server.bind(0)
        self.srv.database = self.db
        self.srv.hub_db = self.hub
        self.srv.catalog_path = self.root / "catalog.json"
        shutil.copyfile(FIXTURES / "catalog.sample.json", self.srv.catalog_path)
        self.srv.catalog_path.chmod(0o600)
        self.srv.csrf = str(uuid.uuid4())
        self.srv.tasks_cache = server.TasksCache(ttl=86400)
        threading.Thread(target=self.srv.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.addCleanup(server.stop_live, self.srv)

    def call(self, path, body=None, *, method=None, expected=200, **kwargs):
        status, headers, raw = self._req(
            self.srv,
            method or ("GET" if body is None else "POST"),
            path,
            body=body,
            **kwargs,
        )
        self.assertEqual(status, expected, raw[:400])
        self.assertEqual(headers["cache-control"], "no-store")
        return json.loads(raw) if raw else None

    def save(self, name, revision=0):
        config = default_model_config()
        config.update(default=dict(PRIMARY, model=name, fallback=[BACKUP]), revision=revision)
        return self.call(GLOBAL, change(revision, config=config), method="PUT")

    def test_global_invalidation_and_receivers(self):
        with closing(hub.connect_hub(self.hub)) as db:
            workers = [
                {
                    "task_id": "alpha",
                    "effective_model_config": {"execution_status": "adopted"},
                }
            ]
            hub.set_sense_state(db, {"active_workers_json": json.dumps(workers)}, int(time.time()))
            db.commit()
        initial = self.call(GLOBAL)
        self.assertFalse(initial["persisted"])
        self.assertTrue(initial["catalog"])
        self.assertEqual(initial["revision"], 0)
        self.assertNotIn(str(Path.home()), json.dumps(initial))
        _, headers, _ = self._req(self.srv, "GET", "/api/tasks")
        self.call("/api/tasks/alpha")
        self.assertFalse(self.config.exists())
        stream = cache_tests.SseClient(self.srv.server_port)
        self.addCleanup(stream.close)
        self.assertEqual(stream.frame()[0], "hello")
        self.assertEqual(self.save("fresh")["revision"], 1)
        self.assertEqual(stream.frame()[0], "changed")
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        tasks = self.call("/api/tasks", headers={"If-None-Match": headers["etag"]})["tasks"]
        self.assertEqual(
            [t["effective_model_config"]["effective_model"]["model"] for t in tasks],
            ["fresh"] * 2,
        )
        detail = self.call("/api/tasks/alpha")
        self.assertTrue(
            {"routes", "route_defaults", "fallback", "requirement", "launch_hints"} <= detail.keys()
        )
        effective = detail["effective_model_config"]
        groups = self.call("/api/groups")
        self.assertFalse(groups["capabilities"]["req_groups"])
        self.assertEqual(
            groups["legacy"]["standalone_open"][0]["effective_model_config"],
            tasks[0]["effective_model_config"],
        )
        worker = self.call("/api/sense")["active_workers"][0]
        self.assertEqual(worker["effective_model_config"]["execution_status"], "configured")
        self.assertEqual(
            worker["effective_model_config"]["config_revision"],
            effective["config_revision"],
        )
        cli = json.loads(
            subprocess.check_output([BIN / "tt", "sync", "models", "resolve", "alpha", "--json"])
        )
        self.assertEqual(cli["effective_model_config"], effective)
        fake = [
            sys.executable,
            "-c",
            "import sys,json; print(json.dumps(sys.argv[1:]))",
        ]
        argv = json.loads(subprocess.check_output([*fake, *cli["launch_hints"]["argv"]], shell=False))
        self.assertEqual(argv, ["--runner", "runner-a", "--model", "fresh", "--effort", "high"])
        relay = hub.relay_auto_dispatch(
            self.db,
            self.hub,
            task_id="alpha",
            reason="new_ready",
            dry_run=True,
            live_worker_projects=set(),
        )
        self.assertEqual(relay["effective_model_config"], effective)
        self.assertIn("fresh", relay["model_block"])
        before = self.path.read_bytes()
        self.call(
            "/api/tasks/alpha/model/config",
            change(0, mode="override", default={"model": "private"}),
        )
        self.assertEqual(stream.frame()[0], "changed")
        self.assertEqual(self.path.read_bytes(), before)
        self.save("next", 1)
        by_id = {t["id"]: t["effective_model_config"] for t in self.call("/api/tasks")["tasks"]}
        self.assertEqual(by_id["alpha"]["effective_model"]["model"], "private")
        self.assertEqual(by_id["beta"]["effective_model"]["model"], "next")

    def test_inherit_suppresses_legacy_and_keeps_locked_snapshot(self):
        self.save("current")
        before = self.path.read_bytes()
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("""INSERT INTO model_claim(task_id,reason,condition_key,segment,status,harness,model,
                          effort,cli_model,launch_args,catalog_version,catalog_sha256,first_batch_id,claimed_at,locked_at)
                          VALUES('alpha','test','one','dev','locked','old','locked','high','old','[]','1','a','b',1,1)""")
            db.commit()
        path = "/api/tasks/alpha"
        for action, fields in [
            ("set", {"harness": "claude-code", "model": "sonnet", "effort": "medium"}),
            (
                "chain_set",
                {
                    "links": [
                        {
                            "harness": "claude-code",
                            "model": "sonnet",
                            "effort": "medium",
                        }
                    ]
                },
            ),
        ]:
            rev = self.call(path)["ui_rev"]
            self.call(
                path + "/model/" + action,
                dict(
                    segment="dev",
                    expected_ui_rev=rev,
                    request_id=str(uuid.uuid4()),
                    **fields,
                ),
            )
        old = self.call(path)
        self.assertEqual(
            old["effective_model_config"]["sources"],
            {"primary": "legacy_task", "fallback": "legacy_task"},
        )
        request = change(0)
        self.call(path + "/model/inherit", request)
        self.assertTrue(self.call(path + "/model/inherit", request)["replayed"])
        new = self.call(path)
        self.assertEqual(new["effective_model_config"]["effective_model"]["model"], "current")
        self.assertEqual(new["effective_model_config"]["effective_fallback"], [BACKUP])
        self.assertEqual(new["task_model_config"]["task_override"], {"mode": "inherit"})
        self.assertEqual(new["routes"]["dev"]["snapshot"]["model"], "locked")
        self.assertEqual(new["routes"], old["routes"])
        self.assertEqual(self.path.read_bytes(), before)

    def test_receipts_versions_and_replay(self):
        self.save("current")
        before = self.path.read_bytes()
        path = "/api/tasks/alpha/model/receipt"
        rev = self.call("/api/tasks/alpha")["effective_model_config"]["config_revision"]
        report = dict(BACKUP, stage_key="dev", config_revision=rev, status="fallback_used")
        self.call(path, change(0, receipt=dict(report, status="adopted")), expected=400)
        self.call(path, change(0, receipt=dict(report, config_revision="wrong")), expected=409)
        request = change(0, receipt=report)
        result = self.call(path, request)
        self.assertEqual(result["effective_model_config"]["execution_status"], "fallback_used")
        self.assertEqual(self.path.read_bytes(), before)
        self.call(path, change(0, receipt=report), expected=409)
        self.save("changed", 1)
        self.assertTrue(self.call(path, request)["replayed"])
        self.assertEqual(
            self.call("/api/tasks/alpha")["effective_model_config"]["execution_status"],
            "configured",
        )

    def test_conflicts_guards_corruption_and_permissions(self):
        request = change(0, config=default_model_config())
        for headers in (
            {"Origin": "http://evil.invalid", "X-CSRF-Token": self.srv.csrf},
            {
                "Origin": f"http://127.0.0.1:{self.srv.server_port}",
                "X-CSRF-Token": "bad",
            },
        ):
            self.call(GLOBAL, request, csrf=False, headers=headers, expected=403)
        self.call(GLOBAL, dict(request, expected_revision=True), expected=400)
        self.call("/api/tasks/none/model/inherit", change(0), expected=404)
        self.call(
            "/api/tasks/alpha/model/config",
            change(0, mode="override", default={"model": "x;echo"}),
            expected=400,
        )
        self.assertFalse(self.config.exists())
        requests = [request, change(0, config=default_model_config())]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(
                pool.map(
                    lambda body: self._req(self.srv, "POST", GLOBAL, body=body)[0],
                    requests,
                )
            )
        self.assertEqual(sorted(results), [200, 409])
        winner = requests[results.index(200)]
        self.assertTrue(self.call(GLOBAL, winner)["replayed"])
        self.call(GLOBAL, dict(winner, expected_revision=1), expected=409)
        self.path.write_text("{bad")
        self.assertTrue(self.call(GLOBAL)["diagnostics"])
        self.call(GLOBAL, change(1, config=default_model_config()), expected=409)
        self.assertEqual(self.path.read_text(), "{bad")

    def test_pipeline_change_alone_invalidates_cache(self):
        etag = None
        for size in (7, 3, 8):
            if size != 7:
                blueprint = _make_custom_blueprint(pid=f"custom-{size}", stage_count=size)
                self.pipe.write_text(
                    json.dumps(
                        {
                            "pipelines": [blueprint],
                            "project_bindings": {"alpha": blueprint["id"]},
                        }
                    )
                )
            status, headers, raw = self._req(
                self.srv,
                "GET",
                "/api/tasks",
                headers={} if size == 7 else {"If-None-Match": etag},
            )
            self.assertEqual(status, 200)
            etag = headers["etag"]
            cfg = next(t for t in json.loads(raw)["tasks"] if t["id"] == "alpha")["effective_model_config"]
            self.assertEqual(
                cfg["pipeline_id"],
                "software-factory" if size == 7 else f"custom-{size}",
            )
            self.assertEqual(cfg["stage_key"], "dev" if size == 7 else "wireframe")

        # A terminal key in this pipeline is also a legacy alias for another pipeline's deploy stage.
        preview = json.loads(
            subprocess.check_output(
                [BIN / "tt", "sync", "models", "resolve", "alpha", "--stage", "ship", "--json"]
            )
        )
        self.assertEqual(preview["effective_model_config"]["stage_key"], "ship")
        self.assertFalse(preview["effective_model_config"]["dispatchable"])
        self.assertEqual(preview["launch_hints"], {"argv": [], "fallback": []})

    def test_external_cli_write_sends_changed_and_bad_task_file_is_not_replaced(self):
        stream = cache_tests.SseClient(self.srv.server_port)
        self.addCleanup(stream.close)
        self.assertEqual(stream.frame()[0], "hello")
        subprocess.check_output(
            [BIN / "tt", "sync", "models", "set-task", "alpha", "--runner", "worker", "--model", "from-cli"]
        )
        self.assertEqual(stream.frame()[0], "changed")
        task_file = self.config / ("task-" + "model-overrides.json")
        self.assertEqual(task_file.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.path.exists())
        task_file.write_text("{bad")
        self.assertEqual(stream.frame()[0], "changed")
        self.assertTrue(self.call("/api/tasks/alpha")["task_model_config"]["diagnostics"])
        self.call("/api/tasks/alpha/model/inherit", change(0), expected=409)
        self.assertEqual(task_file.read_text(), "{bad")

    def test_catalog_and_orca_launch_consistency_across_api_cli_and_relay(self):
        cfg_resp = self.call(GLOBAL)
        codex_items = [item for item in cfg_resp["catalog"] if item["runner"] == "codex"]
        self.assertEqual(
            codex_items[0],
            {
                "runner": "codex",
                "model": "gpt-5.4",
                "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"],
            },
        )

        # Save global config with codex/gpt-5.4 and agy + gemini-cli fallbacks
        global_cfg = default_model_config()
        global_cfg["default"] = {
            "runner": "codex",
            "model": "gpt-5.4",
            "effort": "high",
            "fallback": [
                {"runner": "agy", "model": "gemini-2.5-pro", "effort": "medium"},
                {"runner": "gemini-cli", "model": "gemini-2.5-pro", "effort": "default"},
            ],
        }
        self.call(GLOBAL, change(0, config=global_cfg), method="PUT")

        expected_primary = {
            "agent": "codex",
            "model": "gpt-5.4",
            "effort": "high",
            "cli_args": ["--agent", "codex", "--model", "gpt-5.4", "--effort", "high"],
        }
        expected_fallbacks = [
            {
                "agent": "antigravity",
                "model": "gemini-2.5-pro",
                "effort": "medium",
                "cli_args": ["--agent", "antigravity", "--model", "gemini-2.5-pro", "--effort", "medium"],
            },
            {
                "agent": "gemini",
                "model": "gemini-2.5-pro",
                "effort": "default",
                "cli_args": ["--agent", "gemini", "--model", "gemini-2.5-pro"],
            },
        ]

        detail = self.call("/api/tasks/alpha")
        self.assertEqual(detail["orca_launch"], expected_primary)
        self.assertEqual(detail["fallback_launches"], expected_fallbacks)
        self.assertEqual(detail["effective_model_config"]["orca_launch"], expected_primary)
        self.assertEqual(detail["effective_model_config"]["fallback_launches"], expected_fallbacks)

        cli = json.loads(
            subprocess.check_output([BIN / "tt", "sync", "models", "resolve", "alpha", "--json"])
        )
        self.assertEqual(cli["orca_launch"], expected_primary)
        self.assertEqual(cli["fallback_launches"], expected_fallbacks)
        self.assertEqual(cli["effective_model_config"]["orca_launch"], expected_primary)
        self.assertEqual(cli["effective_model_config"]["fallback_launches"], expected_fallbacks)
        self.assertIn("launch_hints", cli)

        relay = hub.relay_auto_dispatch(
            self.db,
            self.hub,
            task_id="alpha",
            reason="new_ready",
            dry_run=True,
            live_worker_projects=set(),
        )
        block = json.loads(relay["model_block"].split("TT_MODEL_V1 ", 1)[1])
        self.assertEqual(block["orca_launch"], expected_primary)
        self.assertEqual(block["fallback_launches"], expected_fallbacks)

        # Task override changes orca_launch and fallback_launches consistently
        ov_res = self.call(
            "/api/tasks/alpha/model/config",
            change(
                0,
                config={
                    "mode": "override",
                    "default": {
                        "runner": "claude-code",
                        "model": "opus",
                        "effort": "max",
                        "fallback": [{"runner": "auto", "model": "default", "effort": "medium"}],
                    },
                },
            ),
        )
        ov_primary = {
            "agent": "claude",
            "model": "opus",
            "effort": "max",
            "cli_args": ["--agent", "claude", "--model", "opus", "--effort", "max"],
        }
        ov_fallbacks = [{"agent": "auto", "model": "default", "effort": "medium", "cli_args": []}]
        self.assertEqual(ov_res["orca_launch"], ov_primary)
        self.assertEqual(ov_res["fallback_launches"], ov_fallbacks)

        # One-click inherit restores global orca_launch and fallback_launches
        restored = self.call("/api/tasks/alpha/model/inherit", change(1))
        self.assertEqual(restored["orca_launch"], expected_primary)
        self.assertEqual(restored["fallback_launches"], expected_fallbacks)

    def test_catalog_suggestions_across_missing_example_fixture_and_custom_sources(self):
        internal_codenames = {
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gemini-4-neon",
            "claude-opus-5-5",
        }
        example_path = BIN.parent / "examples" / "model-catalog.example.json"
        orig_catalog_path = self.srv.catalog_path

        # 1) Missing catalog -> built-in public mainstream suggestions (Codex first is gpt-5.4)
        missing_path = self.root / "no-such-catalog.json"
        self.srv.catalog_path = missing_path
        no_cat = self.call(GLOBAL)
        no_cat_codex = [item for item in no_cat["catalog"] if item["runner"] == "codex"]
        self.assertEqual(no_cat_codex[0]["model"], "gpt-5.4")
        self.assertTrue(internal_codenames.isdisjoint({item["model"] for item in no_cat["catalog"]}))

        # 2) Standard --init-config template (examples/model-catalog.example.json)
        example_copy = self.root / "example-catalog.json"
        shutil.copyfile(example_path, example_copy)
        example_copy.chmod(0o600)
        self.srv.catalog_path = example_copy
        ex_resp = self.call(GLOBAL)
        self.assertEqual(ex_resp["legacy_catalog_status"], "ok")
        self.assertEqual(ex_resp["catalog"], no_cat["catalog"])
        self.assertTrue(internal_codenames.isdisjoint({item["model"] for item in ex_resp["catalog"]}))

        # 3) Sandbox fixtures catalog (fixtures/catalog.sample.json)
        self.srv.catalog_path = orig_catalog_path
        fx_resp = self.call(GLOBAL)
        self.assertEqual(fx_resp["legacy_catalog_status"], "ok")
        self.assertEqual(fx_resp["catalog"], no_cat["catalog"])
        self.assertTrue(internal_codenames.isdisjoint({item["model"] for item in fx_resp["catalog"]}))

        # 4) User custom catalog -> custom IDs & order preserved verbatim, zero forced injection
        custom_doc = json.loads(orig_catalog_path.read_text(encoding="utf-8"))
        codex_harness = next(h for h in custom_doc["harnesses"] if h["id"] == "codex")
        custom_models = [
            {
                "id": "custom-model-v2",
                "label": "custom-model-v2",
                "resolves_to": "custom-model-v2",
                "verified": True,
                "source": "custom",
                "unavailable_until": None,
                "unavailable_reason": None,
                "efforts": [
                    {"id": "low", "cli_model": "custom-model-v2", "cli_effort": "low", "verified": True, "source": "custom"},
                    {"id": "high", "cli_model": "custom-model-v2", "cli_effort": "high", "verified": True, "source": "custom"},
                ],
            },
            {
                "id": "custom-model-v1",
                "label": "custom-model-v1",
                "resolves_to": "custom-model-v1",
                "verified": True,
                "source": "custom",
                "unavailable_until": None,
                "unavailable_reason": None,
                "efforts": [
                    {"id": "medium", "cli_model": "custom-model-v1", "cli_effort": "medium", "verified": True, "source": "custom"},
                ],
            },
        ]
        codex_harness["models"] = custom_models
        custom_doc["defaults"]["projects"] = {}
        custom_path = self.root / "custom-catalog.json"
        raw_before = json.dumps(custom_doc)
        custom_path.write_text(raw_before, encoding="utf-8")
        custom_path.chmod(0o600)
        self.srv.catalog_path = custom_path
        custom_resp = self.call(GLOBAL)
        custom_codex = [item for item in custom_resp["catalog"] if item["runner"] == "codex"]
        self.assertEqual(
            custom_codex,
            [
                {"runner": "codex", "model": "custom-model-v2", "efforts": ["low", "high"]},
                {"runner": "codex", "model": "custom-model-v1", "efforts": ["medium"]},
            ],
        )
        self.assertTrue(internal_codenames.isdisjoint({item["model"] for item in custom_resp["catalog"]}))
        self.assertEqual(custom_path.read_text(encoding="utf-8"), raw_before)
        self.srv.catalog_path = orig_catalog_path

    def test_legacy_catalog_status_reports_ok_missing_invalid_and_permission(self):
        ok_resp = self.call(GLOBAL)
        self.assertEqual((ok_resp["legacy_catalog_status"], ok_resp["legacy_catalog_message"]), ("ok", None))

        self.srv.catalog_path.write_text("{bad json", encoding="utf-8")
        self.srv.catalog_path.chmod(0o600)
        inv = self.call(GLOBAL)
        self.assertEqual((inv["legacy_catalog_status"], inv["legacy_catalog_message"]), ("catalog_invalid", "模型目錄格式錯誤"))
        self.assertTrue(inv["catalog"])
        self.assertEqual(self.call("/api/catalog", expected=503)["code"], "catalog_invalid")

        # H2 regression: invalid defaults.projects key with absolute path must never leak into /api/config/models
        leak_key = "/tmp/secret-leak-check/proj"
        bad_doc = json.loads((FIXTURES / "catalog.sample.json").read_text(encoding="utf-8"))
        bad_doc["defaults"]["projects"] = {leak_key: {}}
        self.srv.catalog_path.write_text(json.dumps(bad_doc), encoding="utf-8")
        self.srv.catalog_path.chmod(0o600)
        inv_proj = self.call(GLOBAL)
        self.assertEqual((inv_proj["legacy_catalog_status"], inv_proj["legacy_catalog_message"]), ("catalog_invalid", "模型目錄格式錯誤"))
        self.assertNotIn(leak_key, json.dumps(inv_proj))

        shutil.copyfile(FIXTURES / "catalog.sample.json", self.srv.catalog_path)
        self.srv.catalog_path.chmod(0o666)
        perm = self.call(GLOBAL)
        self.assertEqual(perm["legacy_catalog_status"], "catalog_permission")
        self.assertTrue(perm["legacy_catalog_message"] and str(self.root) not in perm["legacy_catalog_message"])
        self.assertEqual(self.call("/api/catalog", expected=503)["code"], "catalog_permission")

        self.srv.catalog_path.unlink()
        miss = self.call(GLOBAL)
        self.assertEqual((miss["legacy_catalog_status"], miss["legacy_catalog_message"]), ("catalog_missing", None))
        self.assertTrue(miss["catalog"])
        self.assertEqual(self.call("/api/catalog", expected=503)["code"], "catalog_missing")

    def test_blank_home_serve_without_catalog_flag_reports_catalog_missing(self):
        with tempfile.TemporaryDirectory(prefix="tt-blank-", dir="/tmp") as td:
            base = Path(td)
            blank_home, state_root = base / "home", base / "state"
            blank_home.mkdir(mode=0o700)
            state_root.mkdir(mode=0o700)
            ui_synth.new_db(state_root, name="tasks.sqlite3")
            env = {
                "HOME": str(blank_home), "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "LANG": "en_US.UTF-8", "TMPDIR": str(base), "TT_TEST_SANDBOX": "1", "PYTHONDONTWRITEBYTECODE": "1",
            }
            base_args = [str(BIN / "serve"), "--state-root", str(state_root)]
            proc = subprocess.Popen(
                [*base_args, "--port", "0"], cwd=str(base), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
            )
            try:
                line = proc.stdout.readline().decode("utf-8")
                self.assertRegex(line, r"^http://127\.0\.0\.1:\d+/\n$")
                port = int(line.rsplit(":", 1)[1].rstrip("/\n"))

                def fetch(path):
                    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as conn:
                        conn.request("GET", path, headers={"Host": f"127.0.0.1:{port}"})
                        resp = conn.getresponse()
                        return resp.status, json.loads(resp.read())

                st_cfg, cfg = fetch(GLOBAL)
                self.assertEqual((st_cfg, cfg["legacy_catalog_status"]), (200, "catalog_missing"))
                self.assertTrue(cfg["catalog"] and str(blank_home) not in json.dumps(cfg))
                st_cat, cat = fetch("/api/catalog")
                self.assertEqual((st_cat, cat["code"]), (503, "catalog_missing"))
            finally:
                if proc.poll() is None:
                    subprocess.run([*base_args, "--stop"], env=env, capture_output=True, timeout=8, check=False)
                proc.communicate(timeout=5)

    def test_install_cli_init_config_creates_model_catalog_0600_without_overwrite(self):
        fake_home = self.root / "install-home"
        fake_home.mkdir()
        env = {
            "HOME": str(fake_home), "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "XDG_CONFIG_HOME": str(fake_home / ".config"), "XDG_STATE_HOME": str(fake_home / ".local" / "state"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        cmd = [str(BIN.parent / "scripts" / "install-cli"), "--prefix", str(self.root / "p"), "--init-config"]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=20, check=False)
        self.assertEqual(res.returncode, 0, res.stderr)
        dst = fake_home / ".config" / "tt" / "model-catalog.json"
        self.assertTrue(dst.is_file())
        self.assertEqual(stat.S_IMODE(dst.stat().st_mode), 0o600)
        self.assertEqual(dst.read_text("utf-8"), (BIN.parent / "examples" / "model-catalog.example.json").read_text("utf-8"))
        dst.write_text('{"custom": true}\n', encoding="utf-8")
        res2 = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=20, check=False)
        self.assertEqual(res2.returncode, 0, res2.stderr)
        self.assertEqual(dst.read_text("utf-8"), '{"custom": true}\n')
