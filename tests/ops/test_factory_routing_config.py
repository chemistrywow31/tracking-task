"""Every piece of machine routing comes from the factory config, an environment variable or a flag.

Covers the routing keys of `factory.toml` on both TOML parsers (stdlib `tomllib` and the pure-Python
fallback an older interpreter uses), the environment-name aliases a wrapper script may register, the
ledger <-> hub pairing rule, and the built-in defaults: with no config file there is no project, no
remote host and no bot route at all.
"""

from __future__ import annotations

import importlib
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hub_store = importlib.import_module("tt.hub.store")

TERMS_FILE = os.environ.get("TT_AUDIT_TERMS_FILE", "").strip()  # read before the tests clear TT_* names

ROUTING_TOML = """
[paths]
tasks_db = "{root}/ledger.sqlite3"
hub_db = "{root}/hub.sqlite3"
sense_lock = "{root}/sense.lock"

[defaults]
owner_bot = "bot:Lead"
escalation_bot = "bot:Desk"
dispatcher_bot = "bot:Router"
dispatcher_senders = ["bot:Router", "ext:Planner"]  # a duplicate of the dispatcher bot is dropped
coordinator_bots = ["bot:Reviewer"]
ops_project = "factory-ops"
remote_host = "build-box"
runner_name = "Fleet"
mail_cli = "fleet-mail"
locale = "zh-TW"

[bot_hosts]
"bot:Deployer" = "build-box"
"bot:Archiver" = "cold-box"

[projects.my-api]
repo = "example/my-api"
owner_bot = "bot:ApiLead"
aliases = ["api", "My-API"]

[sre]
project = "infra"
event_recipient = "sys:infra-events"
primary_agent = "ext:Operator"
backup_bot = "bot:Deployer"
runners = ["operator", "fleet"]
backup_runner = "fleet"

[decisions]
default_authority = "must_ask"
default_ttl_class = "seasonal"
matcher = "synonym"
synonym_groups = [["deploy", "release", "ship"], ["db", "database"]]

[hub_sync]
url = "https://hub.example.invalid"
state_prefix = "Edge Sync!"
legacy_ttl_compat = true

[confidential]
task_prefixes = ["vault-"]
blocked_markers = ["sealed"]

[sense]
starved_min = 2
human_hold_keywords = ["Owner", "front desk"]
"""


class _TempConfig(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-routing-cfg-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.toml_path = self.root / "factory.toml"
        self.toml_path.write_text(ROUTING_TOML.format(root=self.root), encoding="utf-8")
        # Nothing from the caller's environment may steer these tests
        names = [n for n in os.environ if n.startswith("TT_") or n == "GG_TRACKING_DB"]
        patcher = mock.patch.dict(os.environ)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in names:
            os.environ.pop(name, None)
        aliases = mock.patch.dict(cfg_mod.ENV_ALIASES, clear=True)
        aliases.start()
        self.addCleanup(aliases.stop)

    def load(self, *, fallback_parser: bool = False):
        if fallback_parser:
            with mock.patch.object(cfg_mod, "_tomllib", None):
                return cfg_mod.load_config(self.toml_path)
        return cfg_mod.load_config(self.toml_path)


class RoutingKeysTests(_TempConfig):
    def check(self, cfg) -> None:
        self.assertTrue(cfg.config_loaded)
        self.assertEqual(cfg.tasks_db, self.root / "ledger.sqlite3")
        self.assertEqual(cfg.hub_db, self.root / "hub.sqlite3")
        self.assertEqual(cfg.sense_lock, self.root / "sense.lock")
        self.assertEqual((cfg.paired_tasks_db, cfg.paired_hub_db), (cfg.tasks_db, cfg.hub_db))
        self.assertFalse(cfg.hub_db_from_env)

        self.assertEqual(cfg.effective_dispatcher_bot(), "bot:Router")
        self.assertEqual(cfg.dispatcher_agents(), ("bot:router", "ext:planner"))
        self.assertEqual(cfg.coordinator_bots, ("bot:Reviewer",))
        self.assertEqual(cfg.ops_project, "factory-ops")
        self.assertEqual((cfg.runner_name, cfg.delivered_state()), ("Fleet", "delivered_fleet"))
        self.assertEqual((cfg.mail_cli, cfg.locale), ("fleet-mail", "zh-TW"))

        self.assertEqual(cfg.host_for_bot("bot:Deployer"), "build-box")
        self.assertEqual(cfg.host_for_bot("Archiver"), "cold-box")
        self.assertIsNone(cfg.host_for_bot("bot:Lead"))
        self.assertEqual(cfg.remote_hosts(), ("build-box", "cold-box"))
        self.assertEqual(hub_store.remote_host_state_key(cfg), "build_box_online")

        self.assertEqual(cfg.norm_project("My-API"), "my-api")
        self.assertEqual(cfg.owner_bot_for("api"), "bot:ApiLead")
        self.assertEqual(cfg.owner_bot_for("unknown-project"), "bot:Lead")

        sre = cfg.sre
        self.assertEqual((sre.project, sre.event_recipient, sre.primary_agent), ("infra", "sys:infra-events", "ext:Operator"))
        self.assertEqual((sre.runners, sre.backup_runner, sre.backup_bot), (("operator", "fleet"), "fleet", "bot:Deployer"))
        self.assertEqual(cfg.sre_host(), "build-box")  # no [sre] host: the default remote host
        self.assertEqual(cfg.owner_bot_for_task("infra", {"runner": "Fleet"}), "bot:Deployer")
        self.assertEqual(cfg.owner_bot_for_task("infra", {"runner": "operator"}), "bot:Lead")
        self.assertEqual(cfg.owner_bot_for_task("my-api", {"runner": "fleet"}), "bot:ApiLead")

        dec = cfg.decisions
        self.assertEqual((dec.default_authority, dec.default_ttl_class, dec.matcher), ("must_ask", "seasonal", "synonym"))
        self.assertEqual(dec.synonym_groups, (("deploy", "release", "ship"), ("db", "database")))

        self.assertEqual(cfg.hub_sync.url, "https://hub.example.invalid")
        self.assertEqual(cfg.hub_sync.state_prefix, "edge_sync")  # reduced to a safe key prefix
        self.assertIs(cfg.hub_sync.legacy_ttl_compat, True)
        self.assertIs(cfg_mod.load_config(self.root / "absent.toml").hub_sync.legacy_ttl_compat, False)  # off unless asked for

        self.assertTrue(cfg.is_confidential_task_id("VAULT-12"))
        self.assertTrue(cfg.is_confidential_task_id("api-sealed-3"))
        self.assertFalse(cfg.is_confidential_task_id("api-12"))
        self.assertFalse(cfg.is_confidential_task_id(""))

        self.assertEqual(cfg.sense.starved_min, 2.0)
        self.assertEqual(cfg.sense.human_hold_keywords, ("owner", "front desk"))

    def test_routing_keys_load_with_the_stdlib_parser(self) -> None:
        if cfg_mod._tomllib is None:
            self.skipTest("this interpreter has no tomllib; the fallback parser test covers it")
        self.check(self.load())

    def test_routing_keys_load_with_the_fallback_parser(self) -> None:
        self.check(self.load(fallback_parser=True))

    def test_both_parsers_read_the_same_document(self) -> None:
        text = self.toml_path.read_text(encoding="utf-8")
        fallback = cfg_mod._parse_toml_fallback(text)
        self.assertEqual(fallback["bot_hosts"], {"bot:Deployer": "build-box", "bot:Archiver": "cold-box"})
        self.assertEqual(fallback["decisions"]["synonym_groups"], [["deploy", "release", "ship"], ["db", "database"]])
        if cfg_mod._tomllib is not None:
            self.assertEqual(fallback, cfg_mod.parse_toml(text))


class BuiltInDefaultsCarryNoRoutingTests(_TempConfig):
    def test_no_config_file_means_no_project_host_or_bot_route(self) -> None:
        cfg = cfg_mod.load_config(self.root / "absent.toml")
        self.assertFalse(cfg.config_loaded)
        self.assertEqual(cfg.projects, {})
        self.assertEqual(cfg.bot_hosts, {})
        self.assertEqual((cfg.remote_host, cfg.runner_cli, cfg.runner_name, cfg.dispatcher_bot), ("", "", "", ""))
        self.assertEqual((cfg.dispatcher_senders, cfg.coordinator_bots, cfg.runner_identity_env), ((), (), ()))
        self.assertEqual(cfg.remote_hosts(), ())
        self.assertEqual((cfg.sre.primary_agent, cfg.sre.backup_bot, cfg.sre.runners, cfg.sre.host), ("", "", (), ""))
        self.assertEqual((cfg.confidential.blocked_agents, cfg.confidential.task_prefixes), ((), ()))
        self.assertEqual(cfg.sense.human_hold_keywords, ())
        self.assertEqual(cfg.hub_sync.url, "")
        self.assertIsNone(cfg.sense_lock)
        # The generic fallbacks a blank install runs on
        self.assertEqual((cfg.delivered_state(), cfg.mail_cli, cfg.locale, cfg.ops_project), ("delivered", "tt mail", "en", "ops"))
        self.assertEqual((cfg.hub_sync.state_prefix, cfg.decisions.matcher), ("hub", "weighted"))
        self.assertEqual(hub_store.remote_host_state_key(cfg), "remote_hub_online")
        self.assertEqual(cfg.effective_dispatcher_bot(), cfg.escalation_bot)
        self.assertFalse(cfg.is_confidential_task_id("vault-12"))

    def test_an_unknown_matcher_falls_back_to_the_default(self) -> None:
        self.toml_path.write_text('[decisions]\nmatcher = "fuzzy"\n', encoding="utf-8")
        self.assertEqual(self.load().decisions.matcher, "weighted")

    def test_core_sources_name_no_home_directory(self) -> None:
        # Structural check: a path under somebody's home directory can only come from config
        home_path = re.compile(r"/(?:Users|home)/[A-Za-z0-9_.-]+/")
        offenders: list[str] = []
        files = [SRC_DIR / "tt" / "config.py", SRC_DIR / "tt" / "messages.py"]
        for sub in ("ops", "hub"):
            files.extend(sorted((SRC_DIR / "tt" / sub).glob("*.py")))
        for path in files:
            for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                if home_path.search(line):
                    offenders.append(f"{path.relative_to(REPO_ROOT)}:{lineno}")
        self.assertEqual(offenders, [])

    def test_core_sources_pass_an_external_terms_list_when_one_is_given(self) -> None:
        # A deployment keeps its private vocabulary outside the repository; name the file to check it here
        terms_file = TERMS_FILE
        if not terms_file or not Path(terms_file).is_file():
            self.skipTest("no TT_AUDIT_TERMS_FILE given")
        terms = [
            t.strip().lower()
            for t in Path(terms_file).read_text(encoding="utf-8").splitlines()
            if t.strip() and not t.lstrip().startswith("#")
        ]
        offenders: list[str] = []
        for sub in ("ops", "hub"):
            for path in sorted((SRC_DIR / "tt" / sub).glob("*.py")):
                low = path.read_text(encoding="utf-8").lower()
                offenders.extend(f"{path.name}: term #{i}" for i, t in enumerate(terms) if t in low)
        self.assertEqual(offenders, [])


class EnvAliasTests(_TempConfig):
    def test_a_registered_alias_is_read_live_and_the_canonical_name_wins(self) -> None:
        self.assertEqual(cfg_mod.env("TT_HUB_DB"), "")
        self.assertEqual(cfg_mod.env_names("TT_HUB_DB"), ("TT_HUB_DB",))
        cfg_mod.ENV_ALIASES["TT_HUB_DB"] = ("OLD_HUB_DB", "OLDER_HUB_DB")
        self.assertEqual(cfg_mod.env_names("TT_HUB_DB"), ("TT_HUB_DB", "OLD_HUB_DB", "OLDER_HUB_DB"))
        os.environ["OLDER_HUB_DB"] = str(self.root / "older.sqlite3")
        self.assertEqual(cfg_mod.env("TT_HUB_DB"), str(self.root / "older.sqlite3"))
        os.environ["OLD_HUB_DB"] = str(self.root / "old.sqlite3")  # set after registration: still seen
        self.assertEqual(cfg_mod.env("TT_HUB_DB"), str(self.root / "old.sqlite3"))
        cfg = self.load()
        self.assertEqual(cfg.hub_db, self.root / "old.sqlite3")
        self.assertTrue(cfg.hub_db_from_env)
        os.environ["TT_HUB_DB"] = str(self.root / "canonical.sqlite3")
        self.assertEqual(self.load().hub_db, self.root / "canonical.sqlite3")
        os.environ["TT_HUB_DB"] = "   "  # blank is unset
        self.assertEqual(self.load().hub_db, self.root / "old.sqlite3")

    def test_alias_reaches_the_config_path_and_the_sense_lock(self) -> None:
        other = self.root / "other.toml"
        other.write_text('[defaults]\nrunner_name = "other"\n', encoding="utf-8")
        cfg_mod.ENV_ALIASES["TT_FACTORY_CONFIG"] = ("OLD_FACTORY_CONFIG",)
        cfg_mod.ENV_ALIASES["TT_SENSE_LOCK"] = ("OLD_SENSE_LOCK",)
        os.environ["OLD_FACTORY_CONFIG"] = str(other)
        os.environ["OLD_SENSE_LOCK"] = str(self.root / "old.lock")
        cfg = cfg_mod.load_config()
        self.assertEqual((cfg.config_path, cfg.runner_name), (other, "other"))
        self.assertEqual(cfg.sense_lock, self.root / "old.lock")


class LedgerHubPairingTests(_TempConfig):
    def test_configured_hub_goes_with_the_configured_ledger_only(self) -> None:
        cfg = self.load()
        self.assertEqual(cfg.hub_db_for_ledger(self.root / "ledger.sqlite3"), self.root / "hub.sqlite3")
        self.assertEqual(cfg.hub_db_for_ledger(None), self.root / "hub.sqlite3")
        self.assertIsNone(cfg.hub_db_for_ledger(self.root / "copy-of-ledger.sqlite3"))

    def test_a_hub_named_in_the_environment_goes_with_any_ledger(self) -> None:
        os.environ["TT_HUB_DB"] = str(self.root / "explicit-hub.sqlite3")
        cfg = self.load()
        self.assertEqual(cfg.hub_db_for_ledger(self.root / "copy-of-ledger.sqlite3"), self.root / "explicit-hub.sqlite3")
        # The pair the file names is still remembered for callers that must tell the two apart
        self.assertEqual(cfg.paired_hub_db, self.root / "hub.sqlite3")

    def test_a_ledger_named_in_the_environment_is_not_paired_with_the_file_hub(self) -> None:
        os.environ["TT_DB_PATH"] = str(self.root / "elsewhere.sqlite3")
        cfg = self.load()
        self.assertEqual(cfg.tasks_db, self.root / "elsewhere.sqlite3")
        self.assertIsNone(cfg.hub_db_for_ledger(cfg.tasks_db))
        self.assertEqual(cfg.hub_db_for_ledger(cfg.paired_tasks_db), self.root / "hub.sqlite3")

    def test_same_path_sees_through_a_symlink(self) -> None:
        real = self.root / "ledger.sqlite3"
        real.write_bytes(b"")
        link = self.root / "link.sqlite3"
        link.symlink_to(real)
        self.assertTrue(cfg_mod.same_path(real, link))
        self.assertFalse(cfg_mod.same_path(real, self.root / "other.sqlite3"))
        self.assertEqual(self.load().hub_db_for_ledger(link), self.root / "hub.sqlite3")


if __name__ == "__main__":
    unittest.main()
