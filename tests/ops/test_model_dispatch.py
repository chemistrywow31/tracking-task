"""Real CLI, sandbox sense and a receiver that acknowledges only an accepted argv."""

import importlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, contextmanager
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

dispatch = importlib.import_module("tt.model_dispatch")


def candidate(name):
    return {"runner": "worker", "model": name, "effort": "high"}


@contextmanager
def short_tempdir(prefix="ttm-"):
    """Create a short path under /tmp so macOS AF_UNIX sockets (ui-control.sock) never exceed 104 bytes."""
    base = "/tmp" if os.path.isdir("/tmp") else None
    path = tempfile.mkdtemp(prefix=prefix, dir=base)
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


class ModelDispatchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "ledger.sqlite3"
        factory_toml = self.root / "factory.toml"
        factory_toml.write_text('[projects.alpha]\nowner_bot = "bot:AlphaLead"\n', encoding="utf-8")
        env = patch.dict(
            os.environ,
            HOME=str(self.root),
            TT_CONFIG_DIR=str(self.root / "config"),
            TT_FACTORY_CONFIG=str(factory_toml),
            TT_DB_PATH=str(self.db),
            TT_HUB_DB=str(self.root / "hub.sqlite3"),
            TT_STATE_ROOT=str(self.root),
            TT_MAIL_SKIP_WAKE="1",
        )
        env.start()
        self.addCleanup(env.stop)
        self.cli("sync", "add", "alpha", "Title", "--id", "alpha-1", "--no-wake")

    def cli(self, *args):
        return json.loads(subprocess.check_output([ROOT / "bin" / "tt", *args]))

    def models(self, *args):
        return self.cli("sync", "models", *args, "--json")

    def test_fallback_argv_receipt_and_unsupported(self):
        chain = [candidate("first"), candidate("second")]
        self.models(
            "set-global",
            "--runner",
            "worker",
            "--model",
            "primary",
            "--effort",
            "high",
            "--fallback",
            json.dumps(chain),
        )
        resolved = dispatch.resolve_task_effective_model(self.db, "alpha-1")
        hints = resolved["launch_hints"]
        ordered = iter([hints["argv"], *hints["fallback"]])
        called = []

        def probe(spec):
            script = "import sys,json; print(json.dumps(sys.argv[1:]))"
            actual = json.loads(
                subprocess.check_output([sys.executable, "-c", script, *next(ordered)], shell=False)
            )
            self.assertEqual(
                actual,
                ["--runner", "worker", "--model", spec["model"], "--effort", "high"],
            )
            called.append(actual[3])
            return actual[3] == "second"

        selected, receipt = dispatch.select_runnable_candidate(resolved, probe_fn=probe)
        self.assertEqual(called, ["primary", "first", "second"])
        self.assertEqual(selected, chain[1])
        self.assertEqual(receipt["status"], "fallback_used")
        self.assertEqual(receipt["reason"], "runner_unavailable")
        saved = self.models(
            "receipt",
            "alpha-1",
            "--status",
            receipt["status"],
            "--runner",
            "worker",
            "--model",
            selected["model"],
            "--effort",
            "high",
            "--reason",
            receipt["reason"],
            "--config-revision",
            receipt["config_revision"],
        )
        self.assertEqual(saved["effective_model_config"]["execution_status"], "fallback_used")
        self.assertEqual(
            self.models("resolve", "alpha-1")["task_model_config"]["execution_receipt"],
            receipt,
        )
        for probe_fn in (None, lambda _: False):
            selected, rejected = dispatch.select_runnable_candidate(resolved, probe_fn=probe_fn)
            self.assertIsNone(selected)
            self.assertEqual(rejected["status"], "unsupported")
        resolved["effective_model_config"]["effective_model"]["model"] = "x;exit"
        resolved["effective_model_config"]["effective_fallback"] = [
            candidate("auto"),
            candidate("default"),
        ]
        self.assertIsNone(dispatch.select_runnable_candidate(resolved, probe_fn=lambda _: self.fail())[0])

    def test_stage_edit_reset_board_split_update_and_sense(self):
        self.assertEqual(self.models("show")["revision"], 0)
        self.models("set-global", "--runner", "worker", "--model", "base")
        self.models("set-task", "alpha-1", "--stage", "review", "--model", "reviewer")
        self.assertEqual(
            self.models("resolve", "alpha-1", "--stage", "review")["effective_model_config"][
                "effective_model"
            ]["model"],
            "reviewer",
        )
        self.assertEqual(self.models("reset-task", "alpha-1")["task_override"], {"mode": "inherit"})
        added = self.cli("sync", "add", "beta", "Child", "--id", "beta-1", "--no-wake")
        self.assertEqual(added["effective_model_config"]["effective_model"]["model"], "base")
        updated = self.cli("sync", "update", "beta-1", "test", "--no-wake")
        self.assertEqual(updated["effective_model_config"]["stage_key"], "test")
        split = self.cli("sync", "split", "alpha-1", "one", "two", "--no-wake")
        self.assertEqual(
            [c["effective_model_config"]["stage_key"] for c in split["children"]],
            ["dev", "dev"],
        )
        self.models("set-global", "--model", "fresh")
        fixture = self.root / "ps"
        fixture.write_text("")
        board = self.cli("sync", "board", "--json")
        sense = self.cli(
            "sense",
            "--no-gh",
            "--no-sync",
            "--no-nudge",
            "--ps-file",
            str(fixture),
            "--json",
        )
        for result in (board, sense):
            self.assertTrue(result["tasks"])
            for row in result["tasks"]:
                self.assertEqual(row["effective_model_config"]["effective_model"]["model"], "fresh")
                self.assertEqual(row["effective_model_config"]["execution_status"], "configured")

    def test_sense_nudge_uses_new_global_and_does_not_claim_adoption(self):
        self.cli("sync", "update", "alpha-1", "dev", "--no-wake")
        self.models("set-global", "--runner", "worker", "--model", "latest")
        fixture = self.root / "ps"
        fixture.touch()
        sense = self.cli(
            "sense", "--no-gh", "--no-sync", "--now", "2000000000", "--ps-file", str(fixture), "--json"
        )
        effective = sense["tasks"][0]["effective_model_config"]
        self.assertEqual(effective["execution_status"], "configured")
        mail_id = sense["nudges"][0]["mail_id"]
        with closing(sqlite3.connect(self.root / "hub.sqlite3")) as db:
            body = db.execute("SELECT body FROM mailbox WHERE id=?", (mail_id,)).fetchone()[0]
        block = json.loads(body.split("TT_MODEL_V1 ")[-1])
        self.assertEqual(block["rev"], effective["config_revision"])
        self.assertEqual(block["primary"]["model"], "latest")

    def test_long_chain_uses_revision_and_preserves_contract(self):
        chain = [candidate("item" + "a" * i) for i in range(1, 9)]
        self.models("set-global", "--runner", "worker", "--model", "main", "--fallback", json.dumps(chain))
        resolved = dispatch.resolve_task_effective_model(self.db, "alpha-1")
        body = "- Task ID: alpha-1\n- Title: " + "a" * 2900 + "\n- Contract: brief.md\n- Keep local"
        bounded = dispatch.inject_model_context_into_body(body, resolved)
        self.assertLessEqual(len(bounded), 3500)
        self.assertIn(body, bounded)
        block = json.loads(bounded.split("TT_MODEL_V1 ")[-1])
        self.assertEqual(block["fallback_count"], 8)
        self.assertIn("tt sync models resolve alpha-1 --json", block["resolve"])
        self.assertEqual(block["rev"], resolved["effective_model_config"]["config_revision"])

    def test_managed_ui_default_state_root_aligns_with_cli_sense_and_hub(self):
        """Managed launch (--state-root $HOME/.local/state/tt, no TT_CONFIG_DIR/TT_PIPELINES_PATH/TT_TEST_SANDBOX)
        must share $HOME/.config/tt with CLI, standalone sense, and Hub auto-relay, while custom/fixture roots stay isolated."""
        import http.client
        import re
        import uuid
        from urllib.parse import urlparse

        hub_store = importlib.import_module("tt.hub.store")
        models_api = importlib.import_module("tt.ui.models_api")
        model_cfg = importlib.import_module("tt.model_config")

        with short_tempdir(prefix="ttm-mng-") as tmp_dir:
            fake_home = Path(tmp_dir)
            default_state = fake_home / ".local" / "state" / "tt"
            default_cfg = fake_home / ".config" / "tt"
            default_state.mkdir(parents=True, mode=0o700)
            db_path = default_state / "tasks.sqlite3"
            hub_path = default_state / "hub.sqlite3"

            clean_env = {
                "HOME": str(fake_home),
                "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
                "LANG": "en_US.UTF-8",
                "TT_MAIL_SKIP_WAKE": "1",
            }
            # Seed two ready tasks in the default managed ledger via CLI
            for tid, proj in (("alpha-1", "alpha"), ("beta-1", "beta")):
                subprocess.check_output(
                    [str(ROOT / "bin" / "tt"), "sync", "add", proj, f"Task {tid}", "--id", tid, "--no-wake"],
                    env=clean_env,
                )

            # Start real server.py with exact render-ui-plist managed flags (port 0 for test isolation)
            proc = subprocess.Popen(
                [
                    sys.executable, "-IB", str(ROOT / "src" / "tt" / "ui" / "server.py"),
                    "--production", "--port", "0", "--state-root", str(default_state),
                ],
                env=clean_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                url = proc.stdout.readline().strip()
                if not re.match(r"^http://127\.0\.0\.1:\d+/$", url):
                    proc.terminate()
                    self.fail(f"unexpected server url={url!r} stderr={proc.stderr.read()!r}")
                port = urlparse(url).port
                host = f"127.0.0.1:{port}"

                # Fetch CSRF token from index HTML
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                conn.request("GET", "/", headers={"Host": host})
                index_html = conn.getresponse().read().decode("utf-8")
                conn.close()
                csrf = re.search(r'<meta name="csrf" content="([^"]+)"', index_html).group(1)

                def ui_req(method, path, body=None):
                    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                    headers = {"Host": host}
                    if body is not None:
                        headers.update({
                            "Origin": f"http://{host}",
                            "X-CSRF-Token": csrf,
                            "Content-Type": "application/json",
                        })
                    c.request(method, path, None if body is None else json.dumps(body), headers)
                    resp = c.getresponse()
                    raw = resp.read().decode("utf-8")
                    c.close()
                    return resp.status, json.loads(raw)

                # Write Global model config & Task override via managed UI
                global_cfg = model_cfg.default_model_config()
                global_cfg["default"] = {"runner": "worker", "model": "managed-global", "effort": "high", "fallback": []}
                st_g, body_g = ui_req(
                    "PUT",
                    "/api/config/models",
                    {"expected_revision": 0, "request_id": str(uuid.uuid4()), "config": global_cfg},
                )
                self.assertEqual(st_g, 200, body_g)

                st_t, body_t = ui_req(
                    "POST",
                    "/api/tasks/beta-1/model/config",
                    {
                        "expected_revision": 0,
                        "request_id": str(uuid.uuid4()),
                        "config": {"mode": "override", "default": {"runner": "worker", "model": "managed-beta", "effort": "high"}},
                    },
                )
                self.assertEqual(st_t, 200, body_t)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

            # Files landed in $HOME/.config/tt, NOT $HOME/.local/state/tt/config
            self.assertTrue((default_cfg / "models.json").is_file())
            self.assertFalse((default_state / "config" / "models.json").exists())

            # 1. CLI tt sync models resolve reads exact UI-written config
            cli_alpha = json.loads(subprocess.check_output(
                [str(ROOT / "bin" / "tt"), "sync", "models", "resolve", "alpha-1", "--json"],
                env=clean_env,
            ))
            cli_beta = json.loads(subprocess.check_output(
                [str(ROOT / "bin" / "tt"), "sync", "models", "resolve", "beta-1", "--json"],
                env=clean_env,
            ))
            self.assertEqual(cli_alpha["effective_model_config"]["effective_model"]["model"], "managed-global")
            self.assertEqual(cli_beta["effective_model_config"]["effective_model"]["model"], "managed-beta")

            # 2. Standalone tt sense reads exact UI-written config
            ps_file = fake_home / "ps"
            ps_file.write_text("", encoding="utf-8")
            sense_out = json.loads(subprocess.check_output(
                [str(ROOT / "bin" / "tt"), "sense", "--no-gh", "--no-sync", "--no-nudge", "--ps-file", str(ps_file), "--json"],
                env=clean_env,
            ))
            by_id = {t["id"]: t["effective_model_config"]["effective_model"]["model"] for t in sense_out["tasks"]}
            self.assertEqual(by_id["alpha-1"], "managed-global")
            self.assertEqual(by_id["beta-1"], "managed-beta")

            # 3. Hub auto-relay uses exact UI-written config
            factory_cfg_path = fake_home / "factory.toml"
            factory_cfg_path.write_text(
                '[projects.alpha]\nowner_bot="bot:Alpha"\n[projects.beta]\nowner_bot="bot:Beta"\n',
                encoding="utf-8",
            )
            cfg_mod = importlib.import_module("tt.config")
            factory_cfg = cfg_mod.load_config(factory_cfg_path)
            with patch.dict(os.environ, clean_env, clear=True):
                r_a = hub_store.relay_auto_dispatch(
                    db_path,
                    hub_path,
                    task_id="alpha-1",
                    reason="new_ready",
                    config=factory_cfg,
                    live_worker_projects=set(),
                    dry_run=True,
                )
                r_b = hub_store.relay_auto_dispatch(
                    db_path,
                    hub_path,
                    task_id="beta-1",
                    reason="new_ready",
                    config=factory_cfg,
                    live_worker_projects=set(),
                    dry_run=True,
                )
                self.assertIn("managed-global", r_a["model_block"])
                self.assertIn("managed-beta", r_b["model_block"])

                # 4. Isolated custom --state-root and --fixtures still resolve under <state_root>/config
                class FakeHttp:
                    pass

                custom_http = FakeHttp()
                custom_http.state_root = fake_home / "custom-sandbox"
                self.assertEqual(models_api.location(custom_http)["config_dir"], fake_home / "custom-sandbox" / "config")

                fixture_http = FakeHttp()
                fixture_http.state_root = default_state
                fixture_http.fixtures_mode = True
                self.assertEqual(models_api.location(fixture_http)["config_dir"], default_state / "config")

                managed_http = FakeHttp()
                managed_http.state_root = default_state
                managed_http.fixtures_mode = False
                self.assertEqual(models_api.location(managed_http)["config_dir"], default_cfg)

    def test_sandbox_env_alone_isolates_ui_and_cli_from_real_home_config(self):
        """With only TT_TEST_SANDBOX=1 (no TT_CONFIG_DIR/TT_STATE_ROOT/TT_PIPELINES_PATH/--state-root),
        UI and CLI share ~/.local/state/tt/sandbox-config and leave ~/.config/tt completely untouched."""
        import http.client
        import re
        import uuid
        from urllib.parse import urlparse

        model_cfg = importlib.import_module("tt.model_config")
        pipelines_mod = importlib.import_module("tt.ui.pipelines")

        with short_tempdir(prefix="ttm-sbx-") as tmp_dir:
            fake_home = Path(tmp_dir)
            default_state = fake_home / ".local" / "state" / "tt"
            default_state.mkdir(parents=True, mode=0o700)
            default_cfg = fake_home / ".config" / "tt"
            sandbox_cfg = default_state / "sandbox-config"

            normal_env = {
                "HOME": str(fake_home),
                "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
                "LANG": "en_US.UTF-8",
                "TT_MAIL_SKIP_WAKE": "1",
            }
            sandbox_env = {**normal_env, "TT_TEST_SANDBOX": "1"}

            subprocess.check_output(
                [str(ROOT / "bin" / "tt"), "sync", "add", "alpha", "Sandbox task", "--id", "alpha-1", "--no-wake"],
                env=sandbox_env,
            )

            proc = subprocess.Popen(
                [sys.executable, "-IB", str(ROOT / "src" / "tt" / "ui" / "server.py"), "--production", "--port", "0"],
                env=sandbox_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                url = proc.stdout.readline().strip()
                if not re.match(r"^http://127\.0\.0\.1:\d+/$", url):
                    proc.terminate()
                    self.fail(f"unexpected server url={url!r} stderr={proc.stderr.read()!r}")
                port = urlparse(url).port
                host = f"127.0.0.1:{port}"

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                conn.request("GET", "/", headers={"Host": host})
                index_html = conn.getresponse().read().decode("utf-8")
                conn.close()
                csrf = re.search(r'<meta name="csrf" content="([^"]+)"', index_html).group(1)

                def ui_req(method, path, body=None):
                    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                    headers = {"Host": host}
                    if body is not None:
                        headers.update({
                            "Origin": f"http://{host}",
                            "X-CSRF-Token": csrf,
                            "Content-Type": "application/json",
                        })
                    c.request(method, path, None if body is None else json.dumps(body), headers)
                    resp = c.getresponse()
                    raw = resp.read().decode("utf-8")
                    c.close()
                    return resp.status, json.loads(raw)

                # 1. UI writes Global model under TT_TEST_SANDBOX=1 -> CLI sees it
                cfg_doc = model_cfg.default_model_config()
                cfg_doc["default"] = {"runner": "worker", "model": "sandbox-from-ui", "effort": "high", "fallback": []}
                st_put, put_body = ui_req(
                    "PUT",
                    "/api/config/models",
                    {"expected_revision": 0, "request_id": str(uuid.uuid4()), "config": cfg_doc},
                )
                self.assertEqual(st_put, 200, put_body)

                cli_seen = json.loads(subprocess.check_output(
                    [str(ROOT / "bin" / "tt"), "sync", "models", "resolve", "alpha-1", "--json"],
                    env=sandbox_env,
                ))
                self.assertEqual(cli_seen["effective_model_config"]["effective_model"]["model"], "sandbox-from-ui")

                # 2. CLI writes Global model under TT_TEST_SANDBOX=1 -> UI sees it
                subprocess.check_output(
                    [
                        str(ROOT / "bin" / "tt"), "sync", "models", "set-global",
                        "--runner", "worker", "--model", "sandbox-from-cli", "--effort", "medium", "--json",
                    ],
                    env=sandbox_env,
                )
                st_get, ui_seen = ui_req("GET", "/api/config/models")
                self.assertEqual(st_get, 200, ui_seen)
                self.assertEqual(ui_seen["config"]["default"]["model"], "sandbox-from-cli")
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

            # 3. Persisted strictly inside sandbox-config, never touching ~/.config/tt
            self.assertTrue((sandbox_cfg / "models.json").is_file())
            self.assertFalse((default_cfg / "models.json").exists())

            # 4. Pipelines path also isolates under sandbox-config when TT_TEST_SANDBOX=1
            with patch.dict(os.environ, sandbox_env, clear=True):
                self.assertEqual(pipelines_mod.default_pipelines_path(), sandbox_cfg / "pipelines.json")
            with patch.dict(os.environ, normal_env, clear=True):
                self.assertEqual(pipelines_mod.default_pipelines_path(), default_cfg / "pipelines.json")

            # 5. Without TT_TEST_SANDBOX, normal CLI sees clean default and zero sandbox data
            clean_show = json.loads(subprocess.check_output(
                [str(ROOT / "bin" / "tt"), "sync", "models", "show", "--json"],
                env=normal_env,
            ))
            self.assertEqual(clean_show["revision"], 0)
            self.assertEqual(clean_show["config"]["default"]["model"], "default")
            self.assertFalse((default_cfg / "models.json").exists())

    def test_ui_and_cli_share_pipelines_and_models_across_state_root_matrix(self):
        """UI and CLI must resolve identical pipelines.json and models.json across all 4 state-root scenarios."""
        import http.client
        import re
        import uuid
        from urllib.parse import urlparse

        model_cfg = importlib.import_module("tt.model_config")

        scenarios = (
            ("sandbox_env_only_custom_state_root", True, True, False),
            ("nosandbox_env_only_custom_state_root", False, True, False),
            ("nosandbox_flag_and_env_custom_state_root", False, True, True),
            ("managed_default_state_root_flag", False, False, True),
        )
        for label, use_sandbox, use_custom_env, pass_flag in scenarios:
            with self.subTest(scenario=label), short_tempdir(prefix="ttm-mx-") as tmp_dir:
                fake_home = Path(tmp_dir)
                default_state = fake_home / ".local" / "state" / "tt"
                custom_state = fake_home / "custom-state"
                target_state = custom_state if use_custom_env else default_state
                target_state.mkdir(parents=True, mode=0o700)
                expected_cfg_dir = (
                    (custom_state / "config") if use_custom_env else (fake_home / ".config" / "tt")
                )

                env = {
                    "HOME": str(fake_home),
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
                    "LANG": "en_US.UTF-8",
                    "TT_MAIL_SKIP_WAKE": "1",
                }
                if use_sandbox:
                    env["TT_TEST_SANDBOX"] = "1"
                if use_custom_env:
                    env["TT_STATE_ROOT"] = str(custom_state)
                    env["TT_DB_PATH"] = str(custom_state / "tasks.sqlite3")

                subprocess.check_output(
                    [str(ROOT / "bin" / "tt"), "sync", "add", "alpha", f"Matrix {label}", "--id", "alpha-1", "--no-wake"],
                    env=env,
                )

                server_cmd = [
                    sys.executable, "-IB", str(ROOT / "src" / "tt" / "ui" / "server.py"),
                    "--production", "--port", "0",
                ]
                if pass_flag:
                    server_cmd.extend(["--state-root", str(target_state)])

                proc = subprocess.Popen(
                    server_cmd,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                try:
                    url = proc.stdout.readline().strip()
                    if not re.match(r"^http://127\.0\.0\.1:\d+/$", url):
                        proc.terminate()
                        self.fail(f"[{label}] unexpected server url={url!r} stderr={proc.stderr.read()!r}")
                    port = urlparse(url).port
                    host = f"127.0.0.1:{port}"

                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                    conn.request("GET", "/", headers={"Host": host})
                    index_html = conn.getresponse().read().decode("utf-8")
                    conn.close()
                    csrf = re.search(r'<meta name="csrf" content="([^"]+)"', index_html).group(1)

                    def ui_req(method, path, body=None, _port=port, _host=host, _csrf=csrf):
                        c = http.client.HTTPConnection("127.0.0.1", _port, timeout=10)
                        headers = {"Host": _host}
                        if body is not None:
                            headers.update({
                                "Origin": f"http://{_host}",
                                "X-CSRF-Token": _csrf,
                                "Content-Type": "application/json",
                            })
                        c.request(method, path, None if body is None else json.dumps(body), headers)
                        resp = c.getresponse()
                        raw = resp.read().decode("utf-8")
                        c.close()
                        return resp.status, json.loads(raw)

                    # Bind project alpha -> ops-desk via UI POST /api/pipelines
                    st_bind, bind_body = ui_req(
                        "POST",
                        "/api/pipelines",
                        {
                            "action": "bind_project",
                            "project": "alpha",
                            "pipeline_id": "ops-desk",
                            "request_id": str(uuid.uuid4()),
                        },
                    )
                    self.assertEqual(st_bind, 200, bind_body)
                    self.assertEqual(bind_body["project_bindings"].get("alpha"), "ops-desk")

                    # Configure Global model with ops-desk stage overrides via UI PUT /api/config/models
                    stage_model = f"ops-{label[:16]}"
                    cfg_doc = model_cfg.default_model_config()
                    cfg_doc["default"] = {"runner": "worker", "model": f"global-{label[:12]}", "effort": "medium", "fallback": []}
                    cfg_doc["stages"] = {
                        "intake": {"runner": "worker", "model": stage_model, "effort": "high", "fallback": []},
                        "execute": {"runner": "worker", "model": stage_model, "effort": "high", "fallback": []},
                    }
                    st_put, put_body = ui_req(
                        "PUT",
                        "/api/config/models",
                        {"expected_revision": 0, "request_id": str(uuid.uuid4()), "config": cfg_doc},
                    )
                    self.assertEqual(st_put, 200, put_body)

                    # Read task detail via UI GET /api/tasks/alpha-1
                    st_task, ui_task = ui_req("GET", "/api/tasks/alpha-1")
                    self.assertEqual(st_task, 200, ui_task)
                    ui_eff = ui_task["effective_model_config"]
                finally:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)

                # Verify CLI resolves identical pipeline_id, stage_key, effective_model, config_revision
                cli_resolved = json.loads(subprocess.check_output(
                    [str(ROOT / "bin" / "tt"), "sync", "models", "resolve", "alpha-1", "--json"],
                    env=env,
                ))
                cli_eff = cli_resolved["effective_model_config"]

                self.assertEqual(ui_eff["pipeline_id"], "ops-desk")
                self.assertEqual(cli_eff["pipeline_id"], ui_eff["pipeline_id"])
                self.assertEqual(cli_eff["stage_key"], ui_eff["stage_key"])
                self.assertEqual(cli_eff["effective_model"], ui_eff["effective_model"])
                self.assertEqual(cli_eff["effective_model"]["model"], stage_model)
                self.assertEqual(cli_eff["config_revision"], ui_eff["config_revision"])
                self.assertIsInstance(cli_eff["config_revision"], str)
                self.assertTrue(cli_eff["config_revision"])

                # Verify both files landed in the single expected config dir (and never leaked into ~/.config/tt when custom)
                self.assertTrue((expected_cfg_dir / "pipelines.json").is_file())
                self.assertTrue((expected_cfg_dir / "models.json").is_file())
                if use_custom_env:
                    self.assertFalse((fake_home / ".config" / "tt" / "pipelines.json").exists())
                    self.assertFalse((fake_home / ".config" / "tt" / "models.json").exists())
                    self.assertFalse((default_state / "sandbox-config" / "pipelines.json").exists())
                    self.assertFalse((default_state / "sandbox-config" / "models.json").exists())

    def test_managed_profile_state_root_shares_home_config_for_pipelines_and_models(self):
        """Managed profile.state ($HOME/.config/tt/local.json) with UI --state-root must share
        $HOME/.config/tt/pipelines.json and models.json between UI and CLI."""
        import http.client
        import re
        import uuid
        from urllib.parse import urlparse

        model_cfg = importlib.import_module("tt.model_config")

        with short_tempdir(prefix="ttm-prof-") as tmp_dir:
            fake_home = Path(tmp_dir)
            profile_state = fake_home / "profile-state"
            profile_state.mkdir(parents=True, mode=0o700)
            cfg_dir = fake_home / ".config" / "tt"
            cfg_dir.mkdir(parents=True, mode=0o700)
            profile_path = cfg_dir / "local.json"
            profile_path.write_text(json.dumps({"state": str(profile_state)}), encoding="utf-8")
            profile_path.chmod(0o600)
            db_path = profile_state / "tasks.sqlite3"

            clean_env = {
                "HOME": str(fake_home),
                "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
                "LANG": "en_US.UTF-8",
                "TT_MAIL_SKIP_WAKE": "1",
            }
            subprocess.check_output(
                [
                    str(ROOT / "bin" / "tt"), "sync", "--db", str(db_path),
                    "add", "alpha", "Profile state task", "--id", "alpha-1", "--no-wake",
                ],
                env=clean_env,
            )

            proc = subprocess.Popen(
                [
                    sys.executable, "-IB", str(ROOT / "src" / "tt" / "ui" / "server.py"),
                    "--production", "--port", "0", "--state-root", str(profile_state),
                ],
                env=clean_env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                url = proc.stdout.readline().strip()
                if not re.match(r"^http://127\.0\.0\.1:\d+/$", url):
                    proc.terminate()
                    self.fail(f"unexpected server url={url!r} stderr={proc.stderr.read()!r}")
                port = urlparse(url).port
                host = f"127.0.0.1:{port}"

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                conn.request("GET", "/", headers={"Host": host})
                index_html = conn.getresponse().read().decode("utf-8")
                conn.close()
                csrf = re.search(r'<meta name="csrf" content="([^"]+)"', index_html).group(1)

                def ui_req(method, path, body=None):
                    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                    headers = {"Host": host}
                    if body is not None:
                        headers.update({
                            "Origin": f"http://{host}",
                            "X-CSRF-Token": csrf,
                            "Content-Type": "application/json",
                        })
                    c.request(method, path, None if body is None else json.dumps(body), headers)
                    resp = c.getresponse()
                    raw = resp.read().decode("utf-8")
                    c.close()
                    return resp.status, json.loads(raw)

                st_bind, bind_body = ui_req(
                    "POST",
                    "/api/pipelines",
                    {
                        "action": "bind_project",
                        "project": "alpha",
                        "pipeline_id": "ops-desk",
                        "request_id": str(uuid.uuid4()),
                    },
                )
                self.assertEqual(st_bind, 200, bind_body)

                cfg_doc = model_cfg.default_model_config()
                cfg_doc["default"] = {"runner": "worker", "model": "profile-global", "effort": "medium", "fallback": []}
                cfg_doc["stages"] = {
                    "intake": {"runner": "worker", "model": "profile-ops-model", "effort": "high", "fallback": []},
                    "execute": {"runner": "worker", "model": "profile-ops-model", "effort": "high", "fallback": []},
                }
                st_put, put_body = ui_req(
                    "PUT",
                    "/api/config/models",
                    {"expected_revision": 0, "request_id": str(uuid.uuid4()), "config": cfg_doc},
                )
                self.assertEqual(st_put, 200, put_body)

                st_task, ui_task = ui_req("GET", "/api/tasks/alpha-1")
                self.assertEqual(st_task, 200, ui_task)
                ui_eff = ui_task["effective_model_config"]
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

            cli_resolved = json.loads(subprocess.check_output(
                [str(ROOT / "bin" / "tt"), "sync", "--db", str(db_path), "models", "resolve", "alpha-1", "--json"],
                env=clean_env,
            ))
            cli_eff = cli_resolved["effective_model_config"]

            self.assertEqual(ui_eff["pipeline_id"], "ops-desk")
            self.assertEqual(cli_eff["pipeline_id"], ui_eff["pipeline_id"])
            self.assertEqual(cli_eff["stage_key"], ui_eff["stage_key"])
            self.assertEqual(cli_eff["effective_model"], ui_eff["effective_model"])
            self.assertEqual(cli_eff["effective_model"]["model"], "profile-ops-model")
            self.assertEqual(cli_eff["config_revision"], ui_eff["config_revision"])

            self.assertTrue((cfg_dir / "pipelines.json").is_file())
            self.assertTrue((cfg_dir / "models.json").is_file())
            self.assertFalse((profile_state / "config" / "pipelines.json").exists())
            self.assertFalse((profile_state / "config" / "models.json").exists())
