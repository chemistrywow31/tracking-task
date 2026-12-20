"""Upgrade an older install twice under an isolated HOME."""

import json
import stat

from test_onboard_blank_home import INSTALL_CLI, REPO_ROOT, _BlankHome


class UpgradeTests(_BlankHome):
    def test_upgrade_preserves_config_and_ledger(self):
        config = self.home / ".config/tt"
        config.mkdir(parents=True)
        custom = config / "factory.toml"
        original = b"# user settings\n[defaults]\nremote_host = 'example'\n"
        custom.write_bytes(original)
        custom.chmod(0o600)
        marker = config / "installed-version"
        marker.write_text("0.2.0\n")
        marker.chmod(0o600)
        before = json.loads(self.tt("doctor", "--json").stdout)
        check = next(c for c in before["checks"] if c["check"] == "version")
        self.assertEqual(check["status"], "WARN")
        self.assertIn("installed v0.2.0 vs repo v", check["detail"])
        self.assertIn("UPGRADE.md", check["fix"])
        for attempt in range(2):
            for cmd in ((str(INSTALL_CLI), "--init-config", "--with-skills"), ("tt", "onboard", "install")):
                proc = self.run_cmd(*cmd)
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(custom.read_bytes(), original)
            self.assertEqual(marker.read_bytes(), (REPO_ROOT / "VERSION").read_bytes())
            self.assertEqual(stat.S_IMODE(marker.stat().st_mode), 0o600)
            proc = self.run_cmd("tt", "doctor", "--strict", "--json")
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            checks = {c["check"]: c["status"] for c in json.loads(proc.stdout)["checks"]}
            self.assertEqual(checks["version"], "PASS")
            if not attempt:
                added = self.run_cmd("tt-sync", "add", "demo", "Keep this task")
                self.assertEqual(added.returncode, 0, added.stderr)
            self.assertIn("Keep this task", self.run_cmd("tt-sync", "board", "demo").stdout)
