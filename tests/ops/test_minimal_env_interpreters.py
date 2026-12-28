"""The CLI runs from a scheduler's bare environment on every supported interpreter, with the standard
library only.

Each interpreter found on this machine (the one running the tests and the system one) drives `bin/tt`
with an empty environment (`HOME` and a minimal `PATH`, nothing else) and with `-S`, which hides every
installed third-party package. State lives in a temporary directory.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
BIN_TT = REPO_ROOT / "bin" / "tt"
MINIMAL_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
SYSTEM_PYTHON = Path("/usr/bin/python3")

FAKE_TOKEN = "ghp" + "_" + "1234567890abcdef1234567890abcdef1234"


def version_of(python: str) -> tuple[int, int]:
    out = subprocess.run([python, "-S", "-c", "import sys; print(sys.version_info[0], sys.version_info[1])"], capture_output=True, text=True, check=True)
    major, minor = out.stdout.split()
    return int(major), int(minor)


def interpreters() -> list[str]:
    """One interpreter per distinct version: the one running the tests, then the system one."""
    by_version: dict[tuple[int, int], str] = {}
    for python in (sys.executable, str(SYSTEM_PYTHON)):
        if os.path.exists(python):
            by_version.setdefault(version_of(python), python)
    return list(by_version.values())


class MinimalEnvironmentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-minimal-env-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()

    def tt(self, python: str, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [python, "-S", "-B", str(BIN_TT), *args],
            cwd=str(self.root),
            env={"HOME": str(self.home), "PATH": MINIMAL_PATH},
            capture_output=True,
            text=True,
            check=False,
            timeout=120,
        )

    def test_ledger_sensing_mail_and_memory_work_on_every_interpreter(self) -> None:
        for python in interpreters():
            major, minor = version_of(python)
            with self.subTest(python=f"{major}.{minor}"):
                self.assertGreaterEqual((major, minor), (3, 9))
                tag = f"{major}{minor}"
                tasks_db, hub_db = self.root / f"tasks-{tag}.sqlite3", self.root / f"hub-{tag}.sqlite3"
                dbs = ("--db", str(tasks_db), "--hub-db", str(hub_db))

                added = self.tt(
                    python, "sync", *dbs, "add", "my-api", "Settle the pagination protocol", "--id", "api-dec-1",
                    "--state", "decision", "--question", "Cursor or offset?", "--reason", "the table is large",
                    "--option", "Cursor::stable", "--option", "Offset", "--recommend", "Cursor", "--fallback", "Cursor",
                    "--detail-file", "docs/choice.md", "--no-wake",
                )  # fmt: skip
                self.assertEqual(added.returncode, 0, added.stderr)
                payload = json.loads(added.stdout)
                self.assertEqual((payload["state"], payload["card"]["options_count"], payload["card"]["advice"]), ("decision", 2, "Cursor"))

                leaked = self.tt(python, "sync", *dbs, "add", "my-api", "Leak", "--state", "decision", "--question", f"use {FAKE_TOKEN}?", "--no-wake")
                self.assertEqual(leaked.returncode, 2)
                self.assertIn("secret", json.loads(leaked.stderr)["error"].lower())
                self.assertNotIn(FAKE_TOKEN, leaked.stderr)

                board = self.tt(python, "sync", *dbs, "board", "my-api")
                self.assertEqual(board.returncode, 0, board.stderr)
                self.assertIn("api-dec-1", board.stdout)

                sensed = self.tt(python, "sense", *dbs, "--dry-run", "--no-gh", "--json")
                self.assertEqual(sensed.returncode, 0, sensed.stderr)
                summary = json.loads(sensed.stdout)
                self.assertEqual((summary["ok"], summary["dry_run"], summary["counts"]["total_open"]), (True, True, 1))

                sent = self.tt(python, "mail", "--db", str(hub_db), "send", "--from", "bot:Planner", "--to", "bot:ApiLead", "--subject", "hello", "--body", "first mail")
                self.assertEqual(sent.returncode, 0, sent.stderr)
                inbox = self.tt(python, "mail", "--db", str(hub_db), "inbox", "--to", "bot:ApiLead", "--json")
                self.assertEqual(inbox.returncode, 0, inbox.stderr)
                self.assertIn("hello", inbox.stdout)

                put = self.tt(python, "mem", "--db", str(hub_db), "put", "--scope", "global", "--topic", "release window", "--decision", "weekdays only")
                self.assertEqual(put.returncode, 0, put.stderr)
                matched = self.tt(python, "mem", "--db", str(hub_db), "match", "release window", "--no-record-hit")
                self.assertEqual(matched.returncode, 0, matched.stderr)
                self.assertIn("release window", matched.stdout)

        # Nothing was written under the caller's home: every path came from a flag
        self.assertEqual(sorted(p.name for p in self.home.iterdir()), [])

    def test_the_fallback_config_parser_is_what_an_older_interpreter_runs(self) -> None:
        config = self.root / "factory.toml"
        config.write_text(
            '[defaults]\nrunner_name = "fleet"\ndispatcher_senders = ["ext:Planner"]\n\n[bot_hosts]\n"bot:Deployer" = "build-box"\n',
            encoding="utf-8",
        )
        probe = (
            "import sys; sys.path.insert(0, sys.argv[1]); from tt import config as c; cfg = c.load_config(sys.argv[2]); "
            "print(c._tomllib is None, cfg.runner_name, cfg.dispatcher_senders[0], cfg.host_for_bot('Deployer'))"
        )
        for python in interpreters():
            major, minor = version_of(python)
            with self.subTest(python=f"{major}.{minor}"):
                out = subprocess.run(
                    [python, "-S", "-B", "-c", probe, str(REPO_ROOT / "src"), str(config)],
                    env={"HOME": str(self.home), "PATH": MINIMAL_PATH},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(out.returncode, 0, out.stderr)
                self.assertEqual(out.stdout.split(), [str((major, minor) < (3, 11)), "fleet", "ext:Planner", "build-box"])


if __name__ == "__main__":
    unittest.main()
