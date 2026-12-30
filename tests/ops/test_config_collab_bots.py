"""Tests for `[projects.<slug>.collab_bots]` parsing and dual-parser parity (`tomllib` vs fallback)."""

from __future__ import annotations

import dataclasses
import importlib
import json
import os
import subprocess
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

COLLAB_TOML = """
[defaults]
owner_bot = "bot:ProjectLead"
escalation_bot = "bot:Coordinator"

[projects.video-studio]
owner_bot = "bot:studio-lead"
aliases = ["studio", "vid"]

[projects.video-studio.collab_bots]
"bot:researcher" = "brief"
"bot:lookdev-artist" = "lookdev"
"bot:storyboard-director" = { stage = "storyboard", label = "Script & Prompts" }
"bot:qc-reviewer" = { stage = "gate", label = "QC Gate" }
"bot:audio-specialist" = "audio"
"bot:bad-stage-bot" = { stage = "Invalid Stage!!", label = "Fallback" }
"bot:placeholder-stage" = "none"

[projects.music-studio]
owner_bot = "bot:audio-specialist"
aliases = ["music"]

[projects.list-style-proj]
owner_bot = "bot:ProjectLead"
collab_bots = [
  { bot = "bot:researcher", stage = "research", label = "Scout" },
  { bot = "lookdev-artist", stage = "lookdev" },
]
"""


class CollabBotsConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-collab-cfg-")
        self.addCleanup(self.tmp.cleanup)
        self.toml_path = Path(self.tmp.name) / "factory.toml"
        self.toml_path.write_text(COLLAB_TOML, encoding="utf-8")

    def test_parses_string_inline_table_and_list_forms_safely(self) -> None:
        cfg = cfg_mod.load_config(self.toml_path)
        vs = cfg.project_config("video-studio")
        self.assertIsNotNone(vs)
        assert vs is not None
        by_bot = {cb.bot: cb for cb in vs.collab_bots}
        self.assertEqual(by_bot["bot:researcher"], cfg_mod.CollabBotConfig("bot:researcher", "brief", ""))
        self.assertEqual(by_bot["bot:lookdev-artist"], cfg_mod.CollabBotConfig("bot:lookdev-artist", "lookdev", ""))
        self.assertEqual(
            by_bot["bot:storyboard-director"],
            cfg_mod.CollabBotConfig("bot:storyboard-director", "storyboard", "Script & Prompts"),
        )
        self.assertEqual(
            by_bot["bot:qc-reviewer"],
            cfg_mod.CollabBotConfig("bot:qc-reviewer", "gate", "QC Gate"),
        )
        self.assertEqual(by_bot["bot:audio-specialist"], cfg_mod.CollabBotConfig("bot:audio-specialist", "audio", ""))
        # Invalid or placeholder stages are safely ignored without crashing
        self.assertEqual(by_bot["bot:bad-stage-bot"], cfg_mod.CollabBotConfig("bot:bad-stage-bot", "", "Fallback"))
        self.assertEqual(by_bot["bot:placeholder-stage"], cfg_mod.CollabBotConfig("bot:placeholder-stage", "", ""))

        lp = cfg.project_config("list-style-proj")
        self.assertIsNotNone(lp)
        assert lp is not None
        self.assertEqual(
            lp.collab_bots,
            (
                cfg_mod.CollabBotConfig("bot:researcher", "research", "Scout"),
                cfg_mod.CollabBotConfig("lookdev-artist", "lookdev", ""),
            ),
        )

    def test_collab_entries_for_bot_tolerates_prefix_and_case(self) -> None:
        cfg = cfg_mod.load_config(self.toml_path)
        for query in ("bot:researcher", "researcher", "BOT:RESEARCHER", "  Researcher  "):
            with self.subTest(query=query):
                entries = cfg.collab_entries_for_bot(query)
                self.assertEqual([slug for slug, _ in entries], ["video-studio", "list-style-proj"])
                self.assertEqual(entries[0][1].stage, "brief")
                self.assertEqual(entries[1][1].stage, "research")
                self.assertEqual(entries[1][1].label, "Scout")

        self.assertEqual(cfg.collab_entries_for_bot("bot:unknown"), ())
        self.assertEqual(cfg.collab_entries_for_bot(""), ())

    def test_tomllib_and_fallback_parser_are_byte_identical(self) -> None:
        raw_stdlib = cfg_mod.parse_toml(COLLAB_TOML)
        raw_fallback = cfg_mod._parse_toml_fallback(COLLAB_TOML)
        self.assertEqual(
            json.dumps(raw_stdlib, sort_keys=True, ensure_ascii=False),
            json.dumps(raw_fallback, sort_keys=True, ensure_ascii=False),
        )

        cfg_stdlib = cfg_mod.load_config(self.toml_path)
        with mock.patch.object(cfg_mod, "_tomllib", None):
            cfg_fallback = cfg_mod.load_config(self.toml_path)
        self.assertEqual(
            json.dumps(dataclasses.asdict(cfg_stdlib), sort_keys=True, default=str),
            json.dumps(dataclasses.asdict(cfg_fallback), sort_keys=True, default=str),
        )

    def test_system_python3_fallback_matches_current_interpreter_byte_for_byte(self) -> None:
        sys_py = Path("/usr/bin/python3")
        if not sys_py.is_file() or not os.access(sys_py, os.X_OK):
            self.skipTest("/usr/bin/python3 not available")
        probe = (
            "import dataclasses, json, sys; "
            f"sys.path.insert(0, {str(SRC_DIR)!r}); "
            "from tt import config as c; "
            f"cfg = c.load_config({str(self.toml_path)!r}); "
            "print(json.dumps(dataclasses.asdict(cfg), sort_keys=True, default=str))"
        )
        out_cur = subprocess.check_output([sys.executable, "-c", probe], text=True)
        out_sys = subprocess.check_output([str(sys_py), "-c", probe], text=True)
        self.assertEqual(out_cur, out_sys)


if __name__ == "__main__":
    unittest.main()
