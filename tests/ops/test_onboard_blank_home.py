"""`tt onboard install|doctor|rules` and the Blank-HOME quickstart.

Two layers:

* pure merge functions, in process (hooks / MCP / rules never clobber what is already there),
* a real quickstart in a throwaway ``HOME`` (``scripts/install-cli --init-config --with-hooks
  --doctor``), re-run for idempotence, followed by the daily commands a new user types.

Every subprocess gets a minimal environment whose ``HOME`` is a temp directory, so nothing here can
resolve to a real config or a real database.
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "src"))

cfg_mod = importlib.import_module("tt.config")
ob = importlib.import_module("tt.ops.onboard_cli")

INSTALL_CLI = REPO_ROOT / "scripts" / "install-cli"
HOOK_TEMPLATES = {
    "claude": "claude-settings.example.json",
    "codex": "codex-hooks.example.json",
    "gemini": "gemini-hooks.example.json",
    "grok": "grok-hook.example.json",
}
USER_CLAUDE_SETTINGS = {
    "theme": "dark",
    "permissions": {"allow": ["Bash(ls:*)"]},
    "hooks": {
        "PostToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "my-own-hook --flag"}]}],
        "PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": "my-guard"}]}],
    },
}
USER_CODEX_TOML = 'model = "some-model"\n\n[mcp_servers.other]\ncommand = "other-server"\nargs = ["serve"]\n'
USER_RULES = "# My project rules\n\nKeep answers short.\n"


def _load(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


CLAUDE_WAITS = ["PermissionRequest", "PreToolUse", "Notification", "Elicitation", "ElicitationResult",
                "PostToolUseFailure", "UserPromptSubmit", "StopFailure", "Interrupt", "SessionEnd"]
GROK_WAITS = ["Notification", "PreToolUse", "PostToolUseFailure", "UserPromptSubmit", "StopFailure", "StopCancelled", "SessionEnd"]


class HookMergeTests(unittest.TestCase):
    def test_fresh_document_equals_the_shipped_template(self) -> None:
        for key, template in HOOK_TEMPLATES.items():
            with self.subTest(harness=key):
                self.assertEqual(ob.hook_template(ob.HARNESSES[key]), _load(REPO_ROOT / "hooks" / template))

    def test_wait_coverage_is_per_harness_and_per_event(self) -> None:
        codex = ob.HARNESSES["codex"]
        hooks = ob.hook_template(codex)
        self.assertEqual(set(hooks["hooks"]), {"SessionStart", "Stop", "PostToolUse", "PermissionRequest",
                                              "PreToolUse", "UserPromptSubmit", "SessionEnd", "Interrupt"})
        self.assertEqual(hooks["hooks"]["PreToolUse"][0]["matcher"], "^request_user_input$")
        del hooks["hooks"]["PermissionRequest"]
        self.assertEqual(ob.missing_hook_events(hooks, codex), ["PermissionRequest"])
        restored, added = ob.merge_hooks(hooks, codex, "tt-hook-ping.sh")
        self.assertEqual(added, ["PermissionRequest"])
        self.assertEqual(restored, ob.hook_template(codex))
        hooks["hooks"]["PreToolUse"][0]["matcher"] = "^Bash$"
        self.assertEqual(ob.missing_hook_events(hooks, codex), ["PermissionRequest", "PreToolUse"])
        fixed, added = ob.merge_hooks(hooks, codex, "tt-hook-ping.sh")
        self.assertEqual(added, ["PermissionRequest", "PreToolUse"])
        self.assertEqual(ob.missing_hook_events(fixed, codex), [])
        self.assertEqual(len(fixed["hooks"]["PreToolUse"]), 2)
        agy = ob.HARNESSES["antigravity"]
        legacy = ob.hook_template(agy)
        group = legacy["tt-heartbeat"]
        group["SessionStart"] = group.pop("PreInvocation")
        self.assertEqual(ob.missing_hook_events(legacy, agy), ["PreInvocation"])
        updated, added = ob.merge_hooks(legacy, agy, "tt-hook-ping.sh")
        self.assertEqual(added, ["PreInvocation"])
        self.assertEqual(updated["tt-heartbeat"]["SessionStart"], group["SessionStart"])
        self.assertNotIn("PermissionRequest", updated["tt-heartbeat"])

    def test_existing_user_hooks_and_settings_survive(self) -> None:
        before = json.dumps(USER_CLAUDE_SETTINGS, sort_keys=True)
        doc, added = ob.merge_hooks(USER_CLAUDE_SETTINGS, ob.HARNESSES["claude"], "tt-hook-ping.sh")
        self.assertEqual(json.dumps(USER_CLAUDE_SETTINGS, sort_keys=True), before, "input must not be mutated")
        self.assertEqual(added, ["SessionStart", "PostToolUse", "Stop", *CLAUDE_WAITS])
        self.assertEqual(doc["theme"], "dark")
        self.assertEqual(doc["permissions"], USER_CLAUDE_SETTINGS["permissions"])
        self.assertEqual(doc["hooks"]["PreToolUse"][:-1], USER_CLAUDE_SETTINGS["hooks"]["PreToolUse"])
        self.assertEqual(doc["hooks"]["PreToolUse"][-1]["matcher"], "^AskUserQuestion$")
        self.assertEqual(doc["hooks"]["PostToolUse"][0], USER_CLAUDE_SETTINGS["hooks"]["PostToolUse"][0])
        self.assertEqual(len(doc["hooks"]["PostToolUse"]), 2)

    def test_second_merge_adds_nothing(self) -> None:
        for key in ob.HARNESSES:
            with self.subTest(harness=key):
                harness = ob.HARNESSES[key]
                once, _ = ob.merge_hooks({}, harness, "/opt/bin/tt-hook-ping.sh")
                twice, added = ob.merge_hooks(once, harness, "/opt/bin/tt-hook-ping.sh")
                self.assertEqual(added, [])
                self.assertEqual(twice, once)
                self.assertEqual(ob.missing_hook_events(once, harness), [])

    def test_only_the_missing_event_is_added_and_a_custom_command_is_kept(self) -> None:
        mine = {"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "/custom/tt-hook-ping.sh --runtime claude --event=stop", "timeout": 9}]}]}}
        doc, added = ob.merge_hooks(mine, ob.HARNESSES["claude"], "tt-hook-ping.sh")
        self.assertEqual(added, ["SessionStart", "PostToolUse", *CLAUDE_WAITS])
        self.assertEqual(doc["hooks"]["Stop"], mine["hooks"]["Stop"])

    def test_unexpected_shapes_are_refused(self) -> None:
        for bad in ([], {"hooks": []}, {"hooks": {"Stop": {}}}):
            with self.subTest(bad=bad), self.assertRaises(ob.MergeError):
                ob.merge_hooks(bad, ob.HARNESSES["claude"], "tt-hook-ping.sh")
        with self.assertRaises(ob.MergeError):
            ob.merge_hooks({"tt-heartbeat": []}, ob.HARNESSES["gemini"], "tt-hook-ping.sh")

    def test_gemini_keeps_other_named_groups(self) -> None:
        mine = {"my-group": {"Stop": [{"type": "command", "command": "mine"}]}}
        doc, added = ob.merge_hooks(mine, ob.HARNESSES["gemini"], "tt-hook-ping.sh")
        self.assertEqual(added, ["PreInvocation", "PostToolUse", "Stop"])
        self.assertEqual(doc["my-group"], mine["my-group"])


def _forwarder_doc(program: str, runtime: str, *, off: tuple[str, ...] = ()) -> dict:
    """Hook document of a paired lifecycle hook that forwards heartbeats (`off`: events with forwarding disabled)."""

    def entry(event: str) -> dict:
        flag = " --no-heartbeat-forward" if event in off else ""
        return {"hooks": [{"type": "command", "command": f"{program} --runtime {runtime} --event {event}{flag}", "timeout": 10}]}

    return {"hooks": {"SessionStart": [entry("session-start")], "UserPromptSubmit": [entry("user-prompt")], "PostToolUse": [entry("post-tool")], "Stop": [entry("stop")]}}


class HeartbeatForwarderTests(unittest.TestCase):
    """A paired lifecycle hook that already forwards an event to tt-hook-ping counts as wired: never two heartbeats."""

    def test_delivery_is_read_per_event_and_respects_the_off_flag(self) -> None:
        self.assertTrue(ob.delivers_heartbeat("/b/tt-hook-ping.sh --runtime claude --event stop", "stop"))
        self.assertTrue(ob.delivers_heartbeat("tt-hook-ping.sh --runtime claude --event=tool_use", "tool_use"))
        self.assertFalse(ob.delivers_heartbeat("tt-hook-ping.sh --runtime claude --event stop", "session_start"))
        self.assertTrue(ob.delivers_heartbeat("/b/f-hook-lifecycle --runtime claude --event post-tool", "tool_use"))
        self.assertTrue(ob.delivers_heartbeat("/b/f-hook-lifecycle --runtime claude --event session-start", "session_start"))
        self.assertFalse(ob.delivers_heartbeat("/b/f-hook-lifecycle --runtime claude --event user-prompt", "session_start"))
        self.assertFalse(ob.delivers_heartbeat("/b/f-hook-lifecycle --runtime claude --event stop --no-heartbeat-forward", "stop"))
        self.assertFalse(ob.delivers_heartbeat("my-own-hook --event stop", "stop"))

    def test_forwarded_events_are_not_wired_a_second_time(self) -> None:
        mine = _forwarder_doc("/opt/bin/f-hook-lifecycle", "claude")
        doc, added = ob.merge_hooks(mine, ob.HARNESSES["claude"], "tt-hook-ping.sh")
        self.assertEqual(added, CLAUDE_WAITS)
        for key, groups in mine["hooks"].items():
            self.assertEqual(doc["hooks"][key][:len(groups)], groups)
        self.assertEqual(ob.missing_hook_events(mine, ob.HARNESSES["claude"]), CLAUDE_WAITS)
        self.assertEqual(ob.missing_hook_events(doc, ob.HARNESSES["claude"]), [])

    def test_events_whose_forwarding_is_off_are_wired(self) -> None:
        mine = _forwarder_doc("/opt/bin/f-hook-lifecycle", "claude", off=("session-start", "post-tool", "stop"))
        doc, added = ob.merge_hooks(mine, ob.HARNESSES["claude"], "tt-hook-ping.sh")
        self.assertEqual(added, ["SessionStart", "PostToolUse", "Stop", *CLAUDE_WAITS])
        self.assertEqual(doc["hooks"]["Stop"][0], mine["hooks"]["Stop"][0])
        self.assertEqual(doc["hooks"]["UserPromptSubmit"][:-1], mine["hooks"]["UserPromptSubmit"])

    def test_named_group_forwarder_counts_for_gemini(self) -> None:
        life = "/opt/bin/f-hook-lifecycle --runtime agy --event"
        mine = {"f-team-lifecycle": {
            "PreInvocation": [{"type": "command", "command": f"{life} session-start"}],
            "PostToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": f"{life} post-tool"}]}],
            "Stop": [{"type": "command", "command": f"{life} stop"}],
        }}  # fmt: skip
        doc, added = ob.merge_hooks(mine, ob.HARNESSES["gemini"], "tt-hook-ping.sh")
        self.assertEqual(added, [])
        self.assertEqual(doc, mine)

    def test_skipped_events_leave_no_empty_containers(self) -> None:
        for key in ("claude", "gemini"):
            with self.subTest(harness=key):
                self.assertEqual(ob.merge_hooks({}, ob.HARNESSES[key], "tt-hook-ping.sh", skip=ob.HOOK_NAMES), ({}, []))
        doc, added = ob.merge_hooks({}, ob.HARNESSES["grok"], "tt-hook-ping.sh", skip=("Stop",))
        self.assertEqual(added, ["SessionStart", "PostToolUse", *GROK_WAITS])
        self.assertEqual(sorted(doc["hooks"]), sorted(["PostToolUse", "SessionStart", *GROK_WAITS]))


class McpMergeTests(unittest.TestCase):
    def test_json_entry_matches_the_documented_client_config(self) -> None:
        clients = _load(REPO_ROOT / "examples" / "hub-mcp-client-configs.json")["clients"]
        for key, client in (("claude", "claude-code"), ("gemini", "gemini-cli"), ("antigravity", "antigravity")):
            with self.subTest(harness=key):
                doc, changed = ob.merge_mcp_json({}, ob.HARNESSES[key], "tt")
                self.assertTrue(changed)
                self.assertEqual(doc, clients[client]["config"])
                self.assertEqual(Path(clients[client]["config_file"]).expanduser(), Path.home() / ob.HARNESSES[key].mcp_file)

    def test_an_existing_tt_hub_entry_is_left_exactly_as_it_is(self) -> None:
        mine = {"mcpServers": {"tt-hub": {"command": "/my/tt", "args": ["mcp", "--x"]}, "other": {"command": "o"}}, "numStartups": 7}
        doc, changed = ob.merge_mcp_json(mine, ob.HARNESSES["claude"], "tt")
        self.assertFalse(changed)
        self.assertEqual(doc, mine)

    def test_other_servers_survive(self) -> None:
        mine = {"mcpServers": {"other": {"command": "o"}}, "numStartups": 7}
        doc, changed = ob.merge_mcp_json(mine, ob.HARNESSES["claude"], "tt")
        self.assertTrue(changed)
        self.assertEqual(doc["mcpServers"]["other"], {"command": "o"})
        self.assertEqual(doc["numStartups"], 7)

    def test_toml_table_is_appended_once_and_existing_lines_are_untouched(self) -> None:
        text, changed = ob.merge_mcp_toml(USER_CODEX_TOML, "tt")
        self.assertTrue(changed)
        self.assertTrue(text.startswith(USER_CODEX_TOML))
        parsed = cfg_mod.parse_toml(text)
        self.assertEqual(parsed["mcp_servers"]["tt-hub"], {"command": "tt", "args": ["mcp"]})
        self.assertEqual(parsed["mcp_servers"]["other"]["command"], "other-server")
        again, changed_again = ob.merge_mcp_toml(text, "tt")
        self.assertFalse(changed_again)
        self.assertEqual(again, text)

    def test_toml_detects_quoted_and_spaced_table_headers(self) -> None:
        for header in ('[mcp_servers."tt-hub"]', "[ mcp_servers . tt-hub ]", "[mcp_servers.'tt-hub']  # mine"):
            with self.subTest(header=header):
                text = f'{header}\ncommand = "/my/tt"\n'
                self.assertEqual(ob.merge_mcp_toml(text, "tt"), (text, False))

    def test_toml_problem_is_empty_for_a_readable_file_and_never_quotes_an_unreadable_one(self) -> None:
        self.assertEqual(ob._toml_problem(USER_CODEX_TOML), "")
        self.assertEqual(ob._toml_problem(""), "")
        problem = ob._toml_problem('model = "m"\ntoken "do-not-print-me"\n')
        self.assertTrue(problem)
        self.assertNotIn("do-not-print-me", problem)
        self.assertIn("[mcp_servers.tt-hub] table by hand", problem)
        if cfg_mod._tomllib is not None:
            self.assertIn("not valid TOML (line 2, column", problem)

    def test_empty_toml_becomes_just_the_table(self) -> None:
        text, changed = ob.merge_mcp_toml("", "/opt/bin/tt")
        self.assertTrue(changed)
        self.assertEqual(cfg_mod.parse_toml(text)["mcp_servers"]["tt-hub"]["command"], "/opt/bin/tt")


class ConcurrentEditTests(unittest.TestCase):
    def test_a_file_that_changed_since_it_was_read_is_not_overwritten(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            path.write_text('{"written_by": "harness, a moment ago"}', encoding="utf-8")
            with self.assertRaises(ob.MergeError):
                ob._apply(path, '{"stale": "read"}', '{"merged": true}', dry_run=False, stamp="t")
            self.assertEqual(path.read_text(encoding="utf-8"), '{"written_by": "harness, a moment ago"}')
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), ["settings.json"])


class RulesBlockTests(unittest.TestCase):
    def test_block_carries_the_in_place_edit_rule(self) -> None:
        block = ob.rules_block()
        self.assertIn("tt-sync update <id> --append-note", block)
        self.assertIn("`waiting` / `ready` / `todo`", block)
        self.assertIn("Do not register a duplicate with `tt-sync add`", block)
        self.assertIn("tt-sync split", block)
        self.assertIn("tt-mem match", block)

    def test_added_then_current_and_user_text_is_preserved(self) -> None:
        text, state = ob.merge_rules(USER_RULES)
        self.assertEqual(state, "added")
        self.assertTrue(text.startswith(USER_RULES))
        self.assertEqual(ob.merge_rules(text), (text, "current"))

    def test_stale_block_is_refreshed_in_place(self) -> None:
        stale = f"{USER_RULES}\n{ob.RULES_BEGIN}\nold rules\n{ob.RULES_END}\n\n## After\nkept\n"
        text, state = ob.merge_rules(stale)
        self.assertEqual(state, "updated")
        self.assertNotIn("old rules", text)
        self.assertTrue(text.startswith(USER_RULES))
        self.assertTrue(text.endswith("\n## After\nkept\n"))
        self.assertEqual(text.count(ob.RULES_BEGIN), 1)

    def test_begin_marker_without_end_is_refused(self) -> None:
        with self.assertRaises(ob.MergeError):
            ob.merge_rules(f"{ob.RULES_BEGIN}\nno end marker\n")


class _BlankHome(unittest.TestCase):
    """A throwaway HOME plus helpers to run the installed CLIs inside it."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="tt-onboard-home-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.bin = self.home / ".local" / "bin"
        self.env = {
            "HOME": str(self.home),
            "PATH": os.pathsep.join([str(self.bin), str(Path(sys.executable).parent), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
            "TT_TEST_SANDBOX": "1",
            "TT_MAIL_SKIP_WAKE": "1",
            "TT_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }

    def run_cmd(self, *cmd: str, cwd: Path | None = None, stdin: str | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            list(cmd), env=self.env, cwd=str(cwd or self.home), capture_output=True, text=True, timeout=180, check=False,
            input=stdin, stdin=None if stdin is not None else subprocess.DEVNULL,
        )  # fmt: skip

    def tt(self, *args: str, **kw) -> subprocess.CompletedProcess[str]:
        return self.run_cmd(str(REPO_ROOT / "bin" / "tt"), *args, **kw)

    def seed_user_configs(self) -> None:
        (self.home / ".claude").mkdir()
        (self.home / ".claude" / "settings.json").write_text(json.dumps(USER_CLAUDE_SETTINGS), encoding="utf-8")
        (self.home / ".codex").mkdir()
        (self.home / ".codex" / "config.toml").write_text(USER_CODEX_TOML, encoding="utf-8")
        (self.home / "AGENTS.md").write_text(USER_RULES, encoding="utf-8")

    def config_snapshot(self) -> dict[str, str]:
        """sha256 of every file under HOME except interpreter caches, CLI links and databases."""
        out: dict[str, str] = {}
        for path in sorted(self.home.rglob("*")):
            rel = path.relative_to(self.home).as_posix()
            if not path.is_file() or rel.startswith(("Library/", ".local/bin/", ".local/state/", ".cache/")):
                continue
            out[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
        return out

    def backups(self) -> list[str]:
        return sorted(p.relative_to(self.home).as_posix() for p in self.home.rglob("*.bak-tt-onboard-*"))

    def ledger_backups(self) -> list[str]:
        directory = self.home / ".local" / "state" / "tt" / "backup"
        return sorted(p.name for p in directory.iterdir()) if directory.is_dir() else []


class BlankHomeQuickstartTests(_BlankHome):
    def quickstart(self, *extra: str) -> subprocess.CompletedProcess[str]:
        return self.run_cmd(
            str(INSTALL_CLI), "--init-config", "--with-hooks", "--harness", "claude,codex,gemini,grok",
            "--rules-file", str(self.home / "AGENTS.md"), "--doctor", *extra,
        )  # fmt: skip

    def test_quickstart_wires_everything_and_doctor_passes(self) -> None:
        self.seed_user_configs()
        proc = self.quickstart()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("result: PASS", proc.stdout)
        self.assertNotIn("FAIL ", proc.stdout)
        self.assertNotIn("WARN ", proc.stdout)

        # User content is still there, next to the new entries.
        settings = _load(self.home / ".claude" / "settings.json")
        self.assertEqual(settings["theme"], "dark")
        self.assertEqual(settings["permissions"], USER_CLAUDE_SETTINGS["permissions"])
        self.assertEqual(settings["hooks"]["PreToolUse"][:-1], USER_CLAUDE_SETTINGS["hooks"]["PreToolUse"])
        self.assertEqual(settings["hooks"]["PostToolUse"][0], USER_CLAUDE_SETTINGS["hooks"]["PostToolUse"][0])
        self.assertEqual(ob.missing_hook_events(settings, ob.HARNESSES["claude"]), [])
        codex_toml = (self.home / ".codex" / "config.toml").read_text(encoding="utf-8")
        self.assertTrue(codex_toml.startswith(USER_CODEX_TOML))
        self.assertIn("[mcp_servers.tt-hub]", codex_toml)
        self.assertTrue((self.home / "AGENTS.md").read_text(encoding="utf-8").startswith(USER_RULES))

        # Every harness got its documented file; the wired command is the installed absolute link.
        wrapper = str(self.bin / "tt-hook-ping.sh")
        for key in ("codex", "gemini", "grok"):
            harness = ob.HARNESSES[key]
            self.assertEqual(_load(self.home / harness.hooks_file), ob.hook_template(harness, wrapper), key)
        self.assertIn(f"{wrapper} --runtime claude --event stop", json.dumps(settings))
        self.assertEqual(_load(self.home / ".claude.json")["mcpServers"]["tt-hub"], {"type": "stdio", "command": str(self.bin / "tt"), "args": ["mcp"]})
        self.assertEqual(_load(self.home / ".gemini" / "settings.json")["mcpServers"]["tt-hub"]["args"], ["mcp"])
        self.assertIn("[mcp_servers.tt-hub]", (self.home / ".grok" / "config.toml").read_text(encoding="utf-8"))

        # Exactly the three files that existed and changed were backed up, byte for byte.
        self.assertEqual(len(self.backups()), 3, self.backups())
        originals = {".claude/settings.json": json.dumps(USER_CLAUDE_SETTINGS), ".codex/config.toml": USER_CODEX_TOML, "AGENTS.md": USER_RULES}
        for rel in self.backups():
            source = rel.split(".bak-tt-onboard-")[0]
            self.assertEqual((self.home / rel).read_text(encoding="utf-8"), originals[source], rel)

        # New files hold local paths only: owner-only.
        for rel in (".claude.json", ".codex/hooks.json", ".grok/hooks/tt-heartbeat.json", ".gemini/config/hooks.json"):
            self.assertEqual((self.home / rel).stat().st_mode & 0o777, 0o600, rel)

    def test_second_run_changes_nothing(self) -> None:
        self.seed_user_configs()
        self.assertEqual(self.quickstart().returncode, 0)
        before, backups, ledger_backups = self.config_snapshot(), self.backups(), self.ledger_backups()

        proc = self.quickstart()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("result: PASS", proc.stdout)
        self.assertNotIn("[merged]", proc.stdout)
        self.assertNotIn("[created]", proc.stdout)
        self.assertNotIn("[migrated]", proc.stdout)
        self.assertEqual(self.config_snapshot(), before)
        self.assertEqual(self.backups(), backups)
        self.assertEqual(self.ledger_backups(), ledger_backups)

    def test_dry_run_writes_nothing(self) -> None:
        self.seed_user_configs()
        before = self.config_snapshot()
        proc = self.run_cmd(str(INSTALL_CLI), "--dry-run", "--init-config", "--with-hooks", "--harness", "all", "--rules-file", str(self.home / "AGENTS.md"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("[would-merge]", proc.stdout)
        self.assertIn("[would-create]", proc.stdout)
        self.assertEqual(self.config_snapshot(), before)
        self.assertEqual(self.backups(), [])
        self.assertFalse((self.home / ".local" / "state").exists())
        self.assertFalse(self.bin.exists())

    def test_daily_commands_work_after_the_quickstart(self) -> None:
        self.assertEqual(self.quickstart().returncode, 0)

        def sync(*args: str) -> dict:
            proc = self.run_cmd(str(self.bin / "tt-sync"), *args)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            return json.loads(proc.stdout)

        added = sync("add", "demo", "Draft the onboarding guide", "--complexity", "C1", "--id", "demo-1", "--no-wake")
        self.assertEqual(added["state"], "ready")

        edited = sync("update", "demo-1", "--title", "Draft the onboarding guide (EN + zh)", "--append-note", "also cover the doctor command")
        self.assertTrue(edited["in_place"])
        self.assertEqual(edited["state"], "ready")
        self.assertEqual(edited["title"], "Draft the onboarding guide (EN + zh)")
        self.assertEqual(edited["auto_relay"], {"dispatched": False, "skip_reason": "in_place_edit"})

        board = sync("board", "demo", "--json")
        self.assertEqual(board["count"], 1)
        self.assertEqual(board["tasks"][0]["title"], "Draft the onboarding guide (EN + zh)")
        self.assertEqual(board["tasks"][0]["state"], "ready")

        ledger = self.home / ".local" / "state" / "tt" / "tasks.sqlite3"
        conn = sqlite3.connect(str(ledger))
        try:
            kinds = [r[0] for r in conn.execute("SELECT kind FROM event WHERE task_id='demo-1' ORDER BY rowid")]
            self.assertEqual(kinds, ["add", "edit"])
            self.assertIn("also cover the doctor command", conn.execute("SELECT last_action FROM task WHERE id='demo-1'").fetchone()[0])
        finally:
            conn.close()

        # A heartbeat fired the way a harness fires it lands in the same ledger tt-sync reads.
        # (A delivery row is always written; the session row needs a task to attach to.)
        worktree = self.home / "workspaces" / "demo" / "feature-x"
        worktree.mkdir(parents=True)
        hook = self.run_cmd(
            str(self.bin / "tt-hook-ping.sh"), "--runtime", "claude", "--event", "session_start",
            "--session-id", "s-1", "--task-id", "demo-1", "--quiet", cwd=worktree,
        )  # fmt: skip
        self.assertEqual(hook.returncode, 0)
        conn = sqlite3.connect(str(ledger))
        try:
            self.assertEqual(conn.execute("SELECT task_id, harness, state FROM harness_session").fetchall(), [("demo-1", "claude", "active")])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM hook_delivery").fetchone()[0], 1)
        finally:
            conn.close()

        sense = self.run_cmd(str(self.bin / "tt-sense"), "--no-nudge", "--no-gh", "--no-sync", "--json")
        self.assertEqual(sense.returncode, 0, sense.stdout + sense.stderr)
        self.assertTrue(json.loads(sense.stdout)["ok"])

        put = self.run_cmd(
            str(self.bin / "tt-mem"), "put", "--scope", "project:demo", "--topic", "onboarding language",
            "--decision", "Ship the onboarding guide in English first", "--authority", "auto_decide", "--json",
        )  # fmt: skip
        self.assertEqual(put.returncode, 0, put.stdout + put.stderr)
        match = self.run_cmd(str(self.bin / "tt-mem"), "match", "which language for the onboarding guide", "--project", "demo", "--json")
        self.assertEqual(match.returncode, 0, match.stdout + match.stderr)
        self.assertIn("English first", match.stdout)

        requests = "\n".join(json.dumps(m) for m in ({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        mcp = self.run_cmd(str(self.bin / "tt"), "mcp", stdin=requests + "\n")
        self.assertEqual(mcp.returncode, 0, mcp.stderr)
        listed = [json.loads(line) for line in mcp.stdout.splitlines() if line.startswith("{")][-1]
        self.assertEqual(len(listed["result"]["tools"]), 9)


class InstallSafetyTests(_BlankHome):
    def test_unparsable_user_file_is_left_untouched_and_reported(self) -> None:
        (self.home / ".claude").mkdir()
        broken = '{"theme": "dark", // my comment\n "hooks": {}}\n'
        settings = self.home / ".claude" / "settings.json"
        settings.write_text(broken, encoding="utf-8")
        (self.home / ".codex").mkdir()

        proc = self.tt("onboard", "install", "--no-db")
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn("[error] claude:hooks", proc.stdout)
        self.assertIn("left untouched", proc.stdout)
        self.assertEqual(settings.read_text(encoding="utf-8"), broken)
        self.assertEqual(self.backups(), [])
        # The other harness is still wired.
        self.assertEqual(ob.missing_hook_events(_load(self.home / ".codex" / "hooks.json"), ob.HARNESSES["codex"]), [])

    def test_unparsable_toml_is_left_byte_identical_and_reported(self) -> None:
        (self.home / ".claude").mkdir()
        (self.home / ".codex").mkdir()
        config = self.home / ".codex" / "config.toml"
        broken = b'model = \n[[[\napi_key "do-not-print-me"\n'
        config.write_bytes(broken)

        dry = self.tt("onboard", "install", "--no-db", "--dry-run")
        self.assertEqual(config.read_bytes(), broken)
        proc = self.tt("onboard", "install", "--no-db")

        for run in (dry, proc):
            self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
            self.assertIn("[error] codex:mcp", run.stdout)
            self.assertIn("left untouched", run.stdout)
            self.assertIn("[mcp_servers.tt-hub] table by hand", run.stdout, "the report says what to do next")
            self.assertNotIn("do-not-print-me", run.stdout + run.stderr, "the file's content is never quoted")
        self.assertEqual(config.read_bytes(), broken, "not appended to, not rewritten")
        self.assertEqual(self.backups(), [], "nothing was changed, so nothing was backed up")
        # Everything else is still wired.
        self.assertEqual(ob.missing_hook_events(_load(self.home / ".codex" / "hooks.json"), ob.HARNESSES["codex"]), [])
        self.assertIn("tt-hub", _load(self.home / ".claude.json")["mcpServers"])

        # Once the user repairs the file, the same command registers the server and keeps their lines.
        config.write_text(USER_CODEX_TOML, encoding="utf-8")
        fixed = self.tt("onboard", "install", "--no-db")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        text = config.read_text(encoding="utf-8")
        self.assertTrue(text.startswith(USER_CODEX_TOML))
        self.assertIn("[mcp_servers.tt-hub]", text)

    def test_unparsable_toml_that_already_names_tt_hub_needs_nothing_and_is_not_touched(self) -> None:
        (self.home / ".codex").mkdir()
        config = self.home / ".codex" / "config.toml"
        broken = b'[mcp_servers.tt-hub]\ncommand = "tt"\nargs = ["mcp"]\n\nmodel = \n'
        config.write_bytes(broken)

        proc = self.tt("onboard", "install", "--no-db", "--harness", "codex")

        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("[ok] codex:mcp", proc.stdout)
        self.assertEqual(config.read_bytes(), broken)

    def test_valid_toml_the_old_python_subset_cannot_read_is_never_guessed_at(self) -> None:
        (self.home / ".codex").mkdir()
        config = self.home / ".codex" / "config.toml"
        valid = 'model = "some-model"\n\n[[profiles]]\nname = "a"\n'
        config.write_text(valid, encoding="utf-8")

        proc = self.tt("onboard", "install", "--no-db", "--harness", "codex")

        text = config.read_text(encoding="utf-8")
        if cfg_mod._tomllib is None:  # Python < 3.11: the fallback reader cannot tell this file from a broken one
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn("reads only a subset of TOML", proc.stdout)
            self.assertEqual(text, valid)
            self.assertEqual(self.backups(), [])
        else:
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(text.startswith(valid))
            self.assertEqual(cfg_mod.parse_toml(text)["mcp_servers"]["tt-hub"]["args"], ["mcp"])

    def test_file_mode_is_preserved_on_merge(self) -> None:
        (self.home / ".claude").mkdir()
        settings = self.home / ".claude" / "settings.json"
        settings.write_text("{}", encoding="utf-8")
        settings.chmod(0o640)
        self.assertEqual(self.tt("onboard", "install", "--harness", "claude", "--no-mcp", "--no-db").returncode, 0)
        self.assertEqual(settings.stat().st_mode & 0o777, 0o640)

    def test_symlinked_config_is_written_through_and_the_link_survives(self) -> None:
        dotfiles = self.tmp / "dotfiles"
        dotfiles.mkdir()
        real = dotfiles / "claude-settings.json"
        real.write_text(json.dumps({"theme": "dark"}), encoding="utf-8")
        (self.home / ".claude").mkdir()
        link = self.home / ".claude" / "settings.json"
        link.symlink_to(real)

        self.assertEqual(self.tt("onboard", "install", "--harness", "claude", "--no-mcp", "--no-db").returncode, 0)
        self.assertTrue(link.is_symlink())
        self.assertEqual(link.resolve(), real.resolve())
        doc = _load(real)
        self.assertEqual(doc["theme"], "dark")
        self.assertEqual(ob.missing_hook_events(doc, ob.HARNESSES["claude"]), [])
        self.assertEqual(len(list(dotfiles.glob("claude-settings.json.bak-tt-onboard-*"))), 1)

    def test_prefix_with_spaces_yields_a_runnable_hook_command(self) -> None:
        prefix = self.tmp / "my tools"
        self.assertEqual(self.run_cmd(str(INSTALL_CLI), "--prefix", str(prefix), "--with-hooks", "--harness", "claude").returncode, 0)
        commands = ob._commands_in(_load(self.home / ".claude" / "settings.json"))
        self.assertEqual(len(commands), 3 + len(CLAUDE_WAITS))
        for command in commands:
            self.assertTrue(command.startswith(f"'{prefix}/bin/tt-hook-ping.sh' --runtime claude --event "), command)
            self.assertTrue(ob._command_resolves(command), command)
        proc = self.tt("doctor", "--prefix", str(prefix), "--harness", "claude", "--json")
        checks = {c["check"]: c["status"] for c in json.loads(proc.stdout)["checks"]}
        self.assertEqual(checks["hooks:claude"], "PASS")
        self.assertEqual(checks["selftest:heartbeat"], "PASS")

    def test_hooks_already_wired_in_an_alternate_file_are_not_duplicated(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI)).returncode, 0)  # links only: the bare hook command resolves via PATH
        (self.home / ".grok").mkdir()
        legacy = self.home / ".grok" / "hooks.json"
        legacy.write_text(json.dumps(ob.hook_template(ob.HARNESSES["grok"])), encoding="utf-8")
        before = legacy.read_bytes()

        proc = self.tt("onboard", "install", "--harness", "grok", "--no-mcp", "--no-db")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("not duplicated", proc.stdout)
        self.assertEqual(legacy.read_bytes(), before)
        self.assertFalse((self.home / ".grok" / "hooks").exists())
        report = json.loads(self.tt("doctor", "--harness", "grok", "--no-selftest", "--json").stdout)
        hooks = next(c for c in report["checks"] if c["check"] == "hooks:grok")
        self.assertIn(str(legacy), hooks["detail"])
        self.assertEqual(hooks["status"], "PASS")

    def stub_program(self, name: str) -> str:
        path = self.home / "tools" / name
        path.parent.mkdir(exist_ok=True)
        path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        path.chmod(0o755)
        return str(path)

    def test_grok_drop_in_that_forwards_heartbeats_is_not_duplicated(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI)).returncode, 0)
        drop_in = self.home / ".grok" / "hooks" / "f-team-lifecycle.json"
        drop_in.parent.mkdir(parents=True)
        drop_in.write_text(json.dumps(_forwarder_doc(self.stub_program("f-hook-lifecycle"), "grok")), encoding="utf-8")
        before = drop_in.read_bytes()

        proc = self.tt("onboard", "install", "--harness", "grok", "--no-mcp", "--no-db")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("not duplicated", proc.stdout)
        own = _load(self.home / ".grok" / "hooks" / "tt-heartbeat.json")
        self.assertEqual(sorted(own["hooks"]), sorted(GROK_WAITS))
        self.assertEqual(drop_in.read_bytes(), before)
        report = json.loads(self.tt("doctor", "--harness", "grok", "--no-selftest", "--json").stdout)
        hooks = next(c for c in report["checks"] if c["check"] == "hooks:grok")
        self.assertEqual(hooks["status"], "PASS", hooks)
        self.assertIn(str(drop_in), hooks["detail"])

    def test_grok_drop_in_that_forwards_only_some_events_gets_the_rest(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI)).returncode, 0)
        drop_in = self.home / ".grok" / "hooks" / "f-team-lifecycle.json"
        drop_in.parent.mkdir(parents=True)
        drop_in.write_text(json.dumps(_forwarder_doc(self.stub_program("f-hook-lifecycle"), "grok", off=("session-start", "post-tool"))), encoding="utf-8")

        self.assertEqual(self.tt("onboard", "install", "--harness", "grok", "--no-mcp", "--no-db").returncode, 0)
        own = _load(self.home / ".grok" / "hooks" / "tt-heartbeat.json")
        self.assertEqual(sorted(own["hooks"]), sorted(["PostToolUse", "SessionStart", *GROK_WAITS]))
        report = json.loads(self.tt("doctor", "--harness", "grok", "--no-selftest", "--json").stdout)
        self.assertEqual(next(c for c in report["checks"] if c["check"] == "hooks:grok")["status"], "PASS")
        # Running it again still adds nothing.
        again = self.tt("onboard", "install", "--harness", "grok", "--no-mcp", "--no-db")
        self.assertNotIn("[merged]", again.stdout)
        self.assertEqual(_load(self.home / ".grok" / "hooks" / "tt-heartbeat.json"), own)

    def test_harness_none_touches_no_harness_even_when_one_is_installed(self) -> None:
        (self.home / ".claude").mkdir()
        (self.home / ".grok").mkdir()
        rules = self.home / "AGENTS.md"
        rules.write_text(USER_RULES, encoding="utf-8")

        proc = self.tt("onboard", "install", "--harness", "none", "--no-db", "--rules-file", str(rules), "--json")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual([s["step"] for s in json.loads(proc.stdout)["steps"]], ["rules"])
        self.assertEqual(list((self.home / ".claude").iterdir()), [])
        self.assertEqual(list((self.home / ".grok").iterdir()), [])
        self.assertFalse((self.home / ".claude.json").exists())

        report = json.loads(self.tt("doctor", "--harness", "none", "--no-selftest", "--json").stdout)
        self.assertEqual([c["check"] for c in report["checks"] if c["check"].split(":")[0] in ("hooks", "mcp", "harness")], [])

    def test_auto_wires_only_installed_harnesses(self) -> None:
        (self.home / ".grok").mkdir()
        proc = self.tt("onboard", "install", "--no-db", "--json")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual({s["harness"] for s in json.loads(proc.stdout)["steps"]}, {"grok"})
        self.assertTrue((self.home / ".grok" / "hooks" / "tt-heartbeat.json").is_file())
        self.assertFalse((self.home / ".claude").exists())
        self.assertFalse((self.home / ".codex").exists())

    def test_unknown_harness_is_rejected(self) -> None:
        proc = self.tt("onboard", "install", "--harness", "claude,nope", "--no-db")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("unknown harness: nope", proc.stderr)
        self.assertFalse((self.home / ".claude").exists())

    def test_rules_command_prints_the_block(self) -> None:
        proc = self.tt("onboard", "rules")
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, ob.rules_block())

    def test_existing_ledger_gets_heartbeat_tables_with_a_backup_and_keeps_its_rows(self) -> None:
        self.assertEqual(self.tt("sync", "add", "demo", "Existing task", "--id", "keep-1", "--no-wake").returncode, 0)
        ledger = self.home / ".local" / "state" / "tt" / "tasks.sqlite3"
        self.assertNotIn("harness_session", ob._table_names(ledger))
        before = self.ledger_backups()

        proc = self.tt("onboard", "install", "--harness", "none")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("[migrated] -:db:tasks", proc.stdout)
        self.assertTrue(set(ob.HEARTBEAT_TABLES) <= ob._table_names(ledger))
        self.assertEqual(len(self.ledger_backups()), len(before) + 1)
        conn = sqlite3.connect(str(ledger))
        try:
            self.assertEqual(conn.execute("SELECT title FROM task WHERE id='keep-1'").fetchone()[0], "Existing task")
        finally:
            conn.close()

        again = self.tt("onboard", "install", "--harness", "none")
        self.assertIn("[ok] -:db:tasks", again.stdout)
        self.assertEqual(len(self.ledger_backups()), len(before) + 1)


class DoctorTests(_BlankHome):
    def doctor(self, *args: str) -> tuple[int, dict]:
        proc = self.tt("doctor", "--json", *args)
        return proc.returncode, json.loads(proc.stdout)

    def by_name(self, report: dict) -> dict[str, dict]:
        return {c["check"]: c for c in report["checks"]}

    def test_blank_home_reports_what_is_missing_without_creating_anything(self) -> None:
        rc, report = self.doctor()
        checks = self.by_name(report)
        self.assertEqual(rc, 1)
        self.assertEqual(checks["cli:tt"]["status"], "FAIL")
        self.assertIn("install-cli", checks["cli:tt"]["fix"])
        self.assertEqual(checks["db:tasks"]["status"], "WARN")
        self.assertEqual(checks["harness:claude"]["status"], "SKIP")
        for name in ("selftest:heartbeat", "selftest:mcp", "selftest:sync"):
            self.assertEqual(checks[name]["status"], "PASS", checks[name])
        leftovers = [p.relative_to(self.home).as_posix() for p in self.home.rglob("*") if not p.relative_to(self.home).as_posix().startswith("Library")]
        self.assertEqual(leftovers, [], "doctor must not create files in HOME")

    def test_wired_hooks_without_heartbeat_tables_fail_until_install_fixes_it(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI), "--init-config").returncode, 0)
        self.assertEqual(self.tt("onboard", "install", "--harness", "claude", "--no-db").returncode, 0)
        self.assertEqual(self.tt("sync", "board").returncode, 0)  # a ledger exists, but hooks have nowhere to write

        rc, report = self.doctor("--harness", "claude")
        checks = self.by_name(report)
        self.assertEqual(rc, 1)
        self.assertEqual(checks["hooks:claude"]["status"], "PASS")
        self.assertEqual(checks["db:heartbeat"]["status"], "FAIL")
        self.assertIn("record nothing", checks["db:heartbeat"]["detail"])
        self.assertIn("tt onboard install", checks["db:heartbeat"]["fix"])

        self.assertEqual(self.tt("onboard", "install", "--harness", "claude").returncode, 0)
        rc, report = self.doctor("--harness", "claude")
        self.assertEqual(rc, 0, report)
        self.assertEqual(report["result"], "PASS")

    def test_partially_wired_hooks_fail(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI), "--init-config", "--with-hooks", "--harness", "claude").returncode, 0)
        settings = self.home / ".claude" / "settings.json"
        doc = _load(settings)
        del doc["hooks"]["Stop"]
        settings.write_text(json.dumps(doc), encoding="utf-8")

        rc, report = self.doctor("--harness", "claude")
        self.assertEqual(rc, 1)
        self.assertEqual(self.by_name(report)["hooks:claude"]["status"], "FAIL")
        self.assertIn("Stop", self.by_name(report)["hooks:claude"]["detail"])

    def test_requested_harness_without_wiring_warns_and_strict_fails(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI), "--init-config").returncode, 0)
        self.assertEqual(self.tt("onboard", "install", "--harness", "none").returncode, 0)
        rc, report = self.doctor("--harness", "codex")
        self.assertEqual(rc, 0)
        self.assertEqual(report["result"], "WARN")
        self.assertEqual(self.by_name(report)["hooks:codex"]["status"], "WARN")
        rc, report = self.doctor("--harness", "codex", "--strict")
        self.assertEqual(rc, 1)
        self.assertEqual(report["result"], "FAIL")

    def test_missing_rules_block_warns_then_passes_after_install(self) -> None:
        rules = self.home / "AGENTS.md"
        rules.write_text(USER_RULES, encoding="utf-8")
        _, report = self.doctor("--rules-file", str(rules), "--no-selftest")
        self.assertEqual(self.by_name(report)["rules:AGENTS.md"]["status"], "WARN")
        self.assertEqual(self.tt("onboard", "install", "--harness", "none", "--no-db", "--rules-file", str(rules)).returncode, 0)
        _, report = self.doctor("--rules-file", str(rules), "--no-selftest")
        self.assertEqual(self.by_name(report)["rules:AGENTS.md"]["status"], "PASS")

    def test_doctor_never_prints_the_private_profile(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI), "--init-config").returncode, 0)
        profile = self.home / ".config" / "tt" / "local.json"
        profile.write_text(json.dumps({"state": "~/.local/state/tt", "marker": "PRIVATE-PROFILE-VALUE"}), encoding="utf-8")
        profile.chmod(0o600)
        proc = self.tt("doctor")
        self.assertNotIn("PRIVATE-PROFILE-VALUE", proc.stdout + proc.stderr)

    def test_doctor_flags_placeholder_owner_bot_in_defaults_and_projects(self) -> None:
        self.assertEqual(self.run_cmd(str(INSTALL_CLI), "--init-config").returncode, 0)
        self.assertEqual(self.tt("onboard", "install", "--harness", "none").returncode, 0)
        factory = self.home / ".config" / "tt" / "factory.toml"

        # 1) Legacy 0.4.0 placeholder in [defaults]
        factory.write_text('[defaults]\nowner_bot = "bot:Lead"\n', encoding="utf-8")
        factory.chmod(0o600)
        rc, report = self.doctor("--harness", "none", "--no-selftest")
        self.assertEqual(rc, 0, report)
        self.assertEqual(report["result"], "WARN")
        chk = self.by_name(report)["config:owner_bot"]
        self.assertEqual(chk["status"], "WARN")
        self.assertIn("[defaults] owner_bot='bot:Lead'", chk["detail"])
        self.assertIn("factory.toml", chk["fix"])
        rc_strict, strict_report = self.doctor("--harness", "none", "--no-selftest", "--strict")
        self.assertEqual(rc_strict, 1, strict_report)
        self.assertEqual(strict_report["result"], "FAIL")

        # 2) Placeholders in both [defaults] and [projects.*]
        factory.write_text(
            '[defaults]\nowner_bot = "bot:Lead"\n\n'
            '[projects.web]\nowner_bot = "bot:TBD"\n\n'
            '[projects.api]\nowner_bot = "bot:<your-bot>"\n\n'
            '[projects.real]\nowner_bot = "bot:RealLead"\n',
            encoding="utf-8",
        )
        factory.chmod(0o600)
        rc, report = self.doctor("--harness", "none", "--no-selftest")
        self.assertEqual(rc, 0, report)
        chk = self.by_name(report)["config:owner_bot"]
        self.assertEqual(chk["status"], "WARN")
        self.assertIn("[defaults] owner_bot='bot:Lead'", chk["detail"])
        self.assertIn("[projects.web] owner_bot='bot:TBD'", chk["detail"])
        self.assertIn("[projects.api] owner_bot='bot:<your-bot>'", chk["detail"])
        self.assertNotIn("RealLead", chk["detail"])

        # 3) Concrete real owner_bot passes cleanly without echoing private bot names
        factory.write_text(
            '[defaults]\nowner_bot = "bot:AlphaLead"\n\n'
            '[projects.web]\nowner_bot = "bot:BetaLead"\n',
            encoding="utf-8",
        )
        factory.chmod(0o600)
        rc, report = self.doctor("--harness", "none", "--no-selftest", "--strict")
        self.assertEqual(rc, 0, report)
        self.assertEqual(report["result"], "PASS")
        chk = self.by_name(report)["config:owner_bot"]
        self.assertEqual(chk["status"], "PASS")
        self.assertNotIn("AlphaLead", chk["detail"])
        self.assertNotIn("BetaLead", chk["detail"])

    def test_doctor_owner_bot_skips_when_factory_toml_is_absent(self) -> None:
        _, report = self.doctor("--harness", "none", "--no-selftest")
        chk = self.by_name(report)["config:owner_bot"]
        self.assertEqual(chk["status"], "SKIP")
        self.assertIn("absent", chk["detail"])


if __name__ == "__main__":
    unittest.main()
