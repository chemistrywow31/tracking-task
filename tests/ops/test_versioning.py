"""Checkout versions, CLI dispatch and installation receipts."""

import json
import re
import stat

from test_onboard_blank_home import INSTALL_CLI, REPO_ROOT, _BlankHome

import tt
from tt.__main__ import _PROG_ALIASES

VERSION = (REPO_ROOT / "VERSION").read_text().strip()


class VersionTests(_BlankHome):
    def test_version_sources_and_installed_aliases(self):
        self.assertRegex(VERSION, r"^\d+\.\d+\.\d+$")
        self.assertEqual(tt.__version__, VERSION)
        metadata = (REPO_ROOT / "pyproject.toml").read_text()
        self.assertEqual(re.findall(r'^version = "([^"]+)"', metadata, re.MULTILINE), [VERSION])
        self.assertEqual(self.run_cmd(str(INSTALL_CLI)).returncode, 0)
        for name in ("tt", *_PROG_ALIASES):
            with self.subTest(name=name):
                result = self.run_cmd(str(self.bin / name), "--version")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "tt " + VERSION)
        for cmd in (("tt", "track"), ("tt-track",)):
            result = self.run_cmd(*cmd, "draft", "ack", "--version", "3", "--help")
            self.assertIn("--version", result.stdout, result.stderr)

    def test_dry_run_and_both_writers_under_xdg(self):
        custom = self.home / "xdg"
        self.env["XDG_CONFIG_HOME"] = str(custom)
        marker = custom / "tt/installed-version"
        for cmd in ((str(INSTALL_CLI),), (str(REPO_ROOT / "bin/tt"), "onboard", "install", "--no-db")):
            for flag in ("--help", "--dry-run"):
                self.assertEqual(self.run_cmd(*cmd, flag).returncode, 0)
                self.assertFalse(marker.exists())
            self.assertEqual(self.run_cmd(*cmd).returncode, 0)
            self.assertEqual(marker.read_text().strip(), VERSION)
            self.assertEqual(stat.S_IMODE(marker.stat().st_mode), 0o600)
            before = marker.stat().st_mtime_ns
            self.assertEqual(self.run_cmd(*cmd).returncode, 0)
            self.assertEqual(marker.stat().st_mtime_ns, before)
            marker.unlink()
        self.assertFalse((self.home / ".config/tt/installed-version").exists())

    def test_doctor_is_read_only_and_failed_merge_keeps_receipt(self):
        marker = self.home / ".config/tt/installed-version"
        marker.parent.mkdir(parents=True)
        for value in (None, "9.9.9", "invalid", VERSION):
            if value:
                marker.write_text(value)
                marker.chmod(0o644)
            report = json.loads(self.tt("doctor", "--no-selftest", "--json").stdout)
            check = next(c for c in report["checks"] if c["check"] == "version")
            self.assertEqual(check["status"], "WARN")
            self.assertIn("UPGRADE.md", check["fix"])
            self.assertEqual(marker.read_text() if marker.exists() else None, value)
            if value is None:
                self.assertIn("unknown (pre-versioning)", check["detail"])
        marker.write_text("0.2.0")
        (self.home / ".claude").mkdir()
        (self.home / ".claude/settings.json").write_text("{")
        self.assertNotEqual(self.run_cmd(str(INSTALL_CLI), "--with-hooks").returncode, 0)
        self.assertEqual(marker.read_text(), "0.2.0")
