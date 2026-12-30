"""Isolated regression tests for `tt doctor` universal Code Map (`codemap`) detection."""

from __future__ import annotations

import importlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "src"))

ob = importlib.import_module("tt.ops.onboard_cli")
INSTALL_CLI = REPO_ROOT / "scripts" / "install-cli"


def _find_real_f_codemap() -> Path | None:
    env_repo = os.environ.get("TT_FTEAM_REPO", "").strip()
    if env_repo:
        candidate = Path(env_repo).expanduser() / "bin" / "f-codemap"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    found = shutil.which("f-codemap")
    return Path(found) if found else None


def _git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(repo.parent),
        "GIT_AUTHOR_NAME": "Test User",
        "GIT_AUTHOR_EMAIL": "test@localhost",
        "GIT_COMMITTER_NAME": "Test User",
        "GIT_COMMITTER_EMAIL": "test@localhost",
    }
    return subprocess.run(
        ["git", *args],
        cwd=str(repo),
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
        stdin=subprocess.DEVNULL,
    )


def _init_git_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    assert _git(repo, "init", "-q").returncode == 0
    assert _git(repo, "config", "user.name", "Test User").returncode == 0
    assert _git(repo, "config", "user.email", "test@localhost").returncode == 0


class DoctorCodemapUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="tt-doctor-cm-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def test_scenario_a_standalone_checkout_warns_and_non_project_home_passes_strict(self) -> None:
        blank = self.tmp / "not-a-repo"
        blank.mkdir()
        chk = ob._doctor_codemap(blank)
        self.assertEqual(chk["check"], "codemap")
        self.assertEqual(chk["status"], ob.SKIP)
        self.assertNotIn("fix", chk)

        # Standalone Scenario A: clean PATH without f-codemap
        home = self.tmp / "home"
        home.mkdir()
        bin_dir = home / ".local" / "bin"
        env = {
            "HOME": str(home),
            "PATH": os.pathsep.join([str(bin_dir), str(Path(sys.executable).parent), "/usr/bin", "/bin"]),
            "TT_TEST_SANDBOX": "1",
            "TT_MAIL_SKIP_WAKE": "1",
            "TT_PYTHON": sys.executable,
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        setup = subprocess.run(
            [str(INSTALL_CLI), "--init-config", "--with-hooks", "--harness", "none"],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        self.assertEqual(setup.returncode, 0, setup.stdout + setup.stderr)

        # Inside repo checkout without f-codemap: plain doctor reports codemap WARN; --strict exits 1
        in_repo = subprocess.run(
            [str(bin_dir / "tt"), "doctor", "--harness", "none", "--no-selftest", "--json"],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        self.assertEqual(in_repo.returncode, 0, in_repo.stdout + in_repo.stderr)
        in_repo_cm = next(c for c in json.loads(in_repo.stdout)["checks"] if c["check"] == "codemap")
        self.assertEqual(in_repo_cm["status"], "WARN")

        in_repo_strict = subprocess.run(
            [str(bin_dir / "tt"), "doctor", "--harness", "none", "--no-selftest", "--strict", "--json"],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        self.assertEqual(in_repo_strict.returncode, 1, in_repo_strict.stdout + in_repo_strict.stderr)

        # From non-project $HOME (as documented in Scenario A Step A6): codemap SKIP and --strict exits 0
        for extra in ((), ("--strict",)):
            proc = subprocess.run(
                [str(bin_dir / "tt"), "doctor", "--harness", "none", "--no-selftest", "--json", *extra],
                cwd=str(home),
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
                stdin=subprocess.DEVNULL,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            report = json.loads(proc.stdout)
            cm = next(c for c in report["checks"] if c["check"] == "codemap")
            self.assertEqual(cm["status"], "SKIP")

    def test_missing_f_codemap_on_path_warns_gracefully(self) -> None:
        repo = self.tmp / "repo"
        _init_git_repo(repo)
        with mock.patch.object(ob.shutil, "which", return_value=None):
            chk = ob._doctor_codemap(repo)
        self.assertEqual(chk["check"], "codemap")
        self.assertEqual(chk["status"], ob.WARN)
        self.assertIn("f-codemap", chk["detail"])
        self.assertIn("F-Team", chk["fix"])

    def test_non_git_dir_with_codemap_marker_is_detected(self) -> None:
        non_git = self.tmp / "non-git-proj"
        (non_git / "docs").mkdir(parents=True)
        (non_git / "docs" / "CODEMAP.md").write_text("# Demo\n", encoding="utf-8")
        with mock.patch.object(ob.shutil, "which", return_value=None):
            chk = ob._doctor_codemap(non_git)
        self.assertEqual(chk["status"], ob.WARN)

        cfg_only = self.tmp / "non-git-cfg"
        cfg_only.mkdir()
        (cfg_only / ".codemap.json").write_text("{}", encoding="utf-8")
        with mock.patch.object(ob.shutil, "which", return_value=None):
            chk2 = ob._doctor_codemap(cfg_only)
        self.assertEqual(chk2["status"], ob.WARN)

    def _run_with_payload(
        self,
        payload: object,
        *,
        returncode: int = 0,
        stderr: str | bytes = b"",
        repo: Path | None = None,
        cwd: Path | None = None,
    ) -> dict[str, str]:
        target_repo = repo or (self.tmp / "mock-repo")
        target_repo.mkdir(parents=True, exist_ok=True)
        if not (target_repo / ".codemap.json").exists():
            (target_repo / ".codemap.json").write_text("{}", encoding="utf-8")
        if isinstance(payload, bytes):
            stdout_bytes = payload
        elif isinstance(payload, str):
            stdout_bytes = payload.encode("utf-8")
        else:
            stdout_bytes = json.dumps(payload).encode("utf-8")
        stderr_bytes = stderr if isinstance(stderr, bytes) else stderr.encode("utf-8")
        fake_proc = subprocess.CompletedProcess(
            args=["f-codemap"], returncode=returncode, stdout=stdout_bytes, stderr=stderr_bytes
        )
        with (
            mock.patch.object(ob, "_detect_codemap_repo", return_value=target_repo),
            mock.patch.object(ob.shutil, "which", return_value="/mock/bin/f-codemap"),
            mock.patch.object(ob.subprocess, "run", return_value=fake_proc),
        ):
            return ob._doctor_codemap(cwd or target_repo)

    def test_fresh_states_report_pass_and_agents_hint(self) -> None:
        chk = self._run_with_payload(
            {
                "ok": True,
                "state": "v2-fresh",
                "source_count": 42,
                "langs": ["py", "js"],
                "wiring": {"agents_md": "configured"},
            }
        )
        self.assertEqual(chk["status"], ob.PASS)
        self.assertIn("v2-fresh", chk["detail"])
        self.assertIn("source_count=42", chk["detail"])
        self.assertIn("langs=py,js", chk["detail"])
        self.assertIn("agents_wiring=configured", chk["detail"])
        self.assertNotIn("tip:", chk["detail"])

        chk_sc = self._run_with_payload(
            {
                "ok": True,
                "state": "v2-sidecar-fresh",
                "mode": "sidecar",
                "source_count": 12,
                "langs": ["gd", "py"],
                "wiring": {"agents_md": "missing-codemap-rule"},
            }
        )
        self.assertEqual(chk_sc["status"], ob.PASS)
        self.assertIn("v2-sidecar-fresh", chk_sc["detail"])
        self.assertIn("source_count=12", chk_sc["detail"])
        self.assertIn("agents_wiring=missing-codemap-rule", chk_sc["detail"])
        self.assertIn("--with-agents", chk_sc["detail"])

    def test_legacy_v1_and_project_managed_warn_with_safe_upgrade_hints(self) -> None:
        v1 = self._run_with_payload({"ok": False, "state": "legacy-v1", "reason": "missing CODEMAP_META"})
        self.assertEqual(v1["status"], ob.WARN)
        self.assertIn("legacy-v1", v1["detail"])
        self.assertIn("f-codemap . --upgrade --dry-run", v1["fix"])
        self.assertIn("f-codemap . --upgrade", v1["fix"])
        self.assertNotIn("rm -f", v1["fix"])

        pm = self._run_with_payload({"ok": False, "state": "project-managed", "reason": "custom outside prose"})
        self.assertEqual(pm["status"], ob.WARN)
        self.assertIn("project-managed", pm["detail"])
        self.assertIn('"mode": "sidecar"', pm["fix"])
        self.assertIn("f-codemap . --upgrade --adopt-manual --dry-run", pm["fix"])
        self.assertNotIn("rm -f", pm["fix"])

    def test_all_non_fresh_and_abnormal_states_never_emit_rm_f(self) -> None:
        warn_states = (
            "stale",
            "missing",
            "missing-from-index",
            "empty-codemap",
            "empty-source-tree",
            "over-budget",
            "untracked-sidecar",
            "unstaged-sidecar",
            "unknown-future-state",
        )
        fail_states = (
            "uncovered",
            "broken-markers",
            "empty-head-root",
            "invalid-sidecar",
            "unreadable-sidecar",
            "non-sidecar-target",
            "symlink-target",
            "git-error",
        )
        for state in warn_states:
            with self.subTest(state=state):
                chk = self._run_with_payload({"ok": False, "state": state, "reason": f"simulated {state}"})
                self.assertEqual(chk["status"], ob.WARN, chk)
                self.assertIn(state, chk["detail"])
                self.assertTrue(chk.get("fix"))
                self.assertNotIn("rm -f", chk["detail"] + chk["fix"])

        for state in fail_states:
            with self.subTest(state=state):
                chk = self._run_with_payload({"ok": False, "state": state, "reason": f"simulated {state}"})
                self.assertEqual(chk["status"], ob.FAIL, chk)
                self.assertIn(state, chk["detail"])
                self.assertTrue(chk.get("fix"))
                self.assertNotIn("rm -f", chk["detail"] + chk["fix"])

    def test_sidecar_exact_paths_unicode_spaces_overlong_and_correct_state_fixes(self) -> None:
        # Spaces and Unicode sidecar paths are preserved verbatim with shlex.quote + `--`
        spaced = self._run_with_payload(
            {
                "ok": False,
                "state": "untracked-sidecar",
                "mode": "sidecar",
                "sidecar_path": "docs/sample state.json",
                "reason": "sidecar is untracked",
            }
        )
        self.assertEqual(spaced["status"], ob.WARN)
        self.assertIn("git add -- 'docs/sample state.json'", spaced["fix"])
        self.assertNotIn("docs/codemap-state.json", spaced["fix"])

        uni = self._run_with_payload(
            {
                "ok": False,
                "state": "untracked-sidecar",
                "mode": "sidecar",
                "sidecar_path": "docs/地圖.json",
                "reason": "sidecar is untracked",
            }
        )
        self.assertEqual(uni["status"], ob.WARN)
        self.assertIn(f"git add -- {shlex.quote('docs/地圖.json')}", uni["fix"])
        self.assertNotIn("docs/codemap-state.json", uni["fix"])

        # Overlong sidecar path (>200 chars): NEVER truncated with `...` in detail or fix and NEVER guessed as default
        long_path = "docs/" + ("segment/" * 26) + "state.json"
        self.assertGreater(len(long_path), 200)
        overlong = self._run_with_payload(
            {
                "ok": False,
                "state": "untracked-sidecar",
                "mode": "sidecar",
                "sidecar_path": long_path,
                "reason": f"{long_path} is untracked",
            }
        )
        self.assertEqual(overlong["status"], ob.WARN)
        self.assertNotIn("...", overlong["detail"])
        self.assertNotIn("...", overlong["fix"])
        self.assertNotIn("docs/codemap-state.json", overlong["fix"])
        self.assertIn("sidecar_path", overlong["detail"])
        self.assertIn("sidecar_path", overlong["fix"])

        # Git pathspec glob/magic chars (*, ?, [, ], leading :) fall back to manual check, never `git add --`
        for magic_path in ("docs/map[1].json", "docs/state*.json", "docs/state?.json", ":docs/state.json"):
            with self.subTest(sidecar_path=magic_path):
                chk_glob = self._run_with_payload(
                    {
                        "ok": False,
                        "state": "untracked-sidecar",
                        "mode": "sidecar",
                        "sidecar_path": magic_path,
                        "reason": f"{magic_path} is untracked",
                    }
                )
                self.assertEqual(chk_glob["status"], ob.WARN)
                self.assertNotIn("git add --", chk_glob["fix"])
                self.assertIn("sidecar_path", chk_glob["fix"])

        # empty-codemap and sidecar missing docs/CODEMAP.md: guide populating docs/CODEMAP.md first
        empty_cm = self._run_with_payload(
            {"ok": False, "state": "empty-codemap", "mode": "sidecar", "reason": "docs/CODEMAP.md is empty"}
        )
        self.assertEqual(empty_cm["status"], ob.WARN)
        self.assertIn("non-empty docs/CODEMAP.md", empty_cm["fix"])

        missing_main = self._run_with_payload(
            {
                "ok": False,
                "state": "missing",
                "mode": "sidecar",
                "sidecar_path": "docs/sample state.json",
                "reason": "docs/CODEMAP.md is missing (sidecar mode requires an existing docs/CODEMAP.md)",
            }
        )
        self.assertEqual(missing_main["status"], ob.WARN)
        self.assertIn("non-empty docs/CODEMAP.md", missing_main["fix"])

        # Sidecar named docs/CODEMAP.md.json (or 212-char docs/CODEMAP.md.<segs>.json) when main map EXISTS:
        # must NOT misclassify as missing main map or emit truncated `...` in detail!
        with_main = self.tmp / "sidecar-with-main"
        (with_main / "docs").mkdir(parents=True)
        (with_main / "docs" / "CODEMAP.md").write_text("# Main Map\n", encoding="utf-8")

        missing_sc_named = self._run_with_payload(
            {
                "ok": False,
                "state": "missing",
                "mode": "sidecar",
                "sidecar_path": "docs/CODEMAP.md.json",
                "reason": "docs/CODEMAP.md.json is missing",
            },
            repo=with_main,
        )
        self.assertEqual(missing_sc_named["status"], ob.WARN)
        self.assertIn("git add -- docs/CODEMAP.md.json", missing_sc_named["fix"])
        self.assertNotIn("non-empty docs/CODEMAP.md", missing_sc_named["fix"])

        long_cm_sidecar = "docs/CODEMAP.md." + ("segment." * 24) + "json"
        self.assertGreater(len(long_cm_sidecar), 200)
        missing_sc_long = self._run_with_payload(
            {
                "ok": False,
                "state": "missing",
                "mode": "sidecar",
                "sidecar_path": long_cm_sidecar,
                "reason": f"{long_cm_sidecar} is missing",
            },
            repo=with_main,
        )
        self.assertEqual(missing_sc_long["status"], ob.WARN)
        self.assertNotIn("...", missing_sc_long["detail"])
        self.assertNotIn("...", missing_sc_long["fix"])
        self.assertNotIn("non-empty docs/CODEMAP.md", missing_sc_long["fix"])
        self.assertIn("sidecar_path", missing_sc_long["detail"])
        self.assertIn("sidecar_path", missing_sc_long["fix"])

        # invalid-sidecar / unreadable-sidecar / non-sidecar-target: NEVER blindly suggest `--write`
        for bad_state in ("invalid-sidecar", "unreadable-sidecar", "non-sidecar-target"):
            with self.subTest(state=bad_state):
                chk = self._run_with_payload({"ok": False, "state": bad_state, "mode": "sidecar", "reason": "bad"})
                self.assertEqual(chk["status"], ob.FAIL)
                self.assertIn("f-codemap . --doctor", chk["fix"])
                self.assertNotIn("--write", chk["fix"])

    def test_subdir_unsafe_repo_root_uses_plain_prompt_without_echoing(self) -> None:
        weird_root = Path("/tmp/evil\nrm -f/repo")
        sub = self.tmp / "sub"
        sub.mkdir()
        fake_proc = subprocess.CompletedProcess(
            args=["f-codemap"],
            returncode=0,
            stdout=json.dumps({"ok": False, "state": "stale", "reason": "drifted"}).encode("utf-8"),
            stderr=b"",
        )
        with (
            mock.patch.object(ob, "_detect_codemap_repo", return_value=weird_root),
            mock.patch.object(ob.shutil, "which", return_value="/mock/bin/f-codemap"),
            mock.patch.object(ob.subprocess, "run", return_value=fake_proc),
        ):
            chk = ob._doctor_codemap(sub)
        self.assertEqual(chk["status"], ob.WARN)
        self.assertIn("from the project root", chk["fix"])
        self.assertNotIn("rm -f", chk["fix"])
        self.assertNotIn("\n", chk["fix"])

    def test_binary_non_utf8_returncode_precedence_and_escaped_rm_f_sanitization(self) -> None:
        repo = self.tmp / "err-repo"
        repo.mkdir()
        (repo / ".codemap.json").write_text("{}", encoding="utf-8")

        with (
            mock.patch.object(ob, "_detect_codemap_repo", return_value=repo),
            mock.patch.object(ob.shutil, "which", return_value="/mock/bin/f-codemap"),
            mock.patch.object(ob.subprocess, "run", side_effect=subprocess.TimeoutExpired(cmd="f-codemap", timeout=10)),
        ):
            chk_to = ob._doctor_codemap(repo)
        self.assertEqual(chk_to["status"], ob.WARN)
        self.assertIn("timed out", chk_to["detail"])

        with (
            mock.patch.object(ob, "_detect_codemap_repo", return_value=repo),
            mock.patch.object(ob.shutil, "which", return_value="/mock/bin/f-codemap"),
            mock.patch.object(ob.subprocess, "run", side_effect=OSError("exec format error")),
        ):
            chk_os = ob._doctor_codemap(repo)
        self.assertEqual(chk_os["status"], ob.WARN)
        self.assertIn("exec format error", chk_os["detail"])

        # Non-UTF-8 byte 0xff in stdout (no UnicodeDecodeError traceback!)
        chk_bad_utf8 = self._run_with_payload(b"\xff", returncode=0)
        self.assertEqual(chk_bad_utf8["status"], ob.WARN)
        self.assertIn("non-UTF-8", chk_bad_utf8["detail"])

        # Non-UTF-8 byte 0xff in exit-2 stderr -> FAIL cleanly, no traceback, no raw stderr echoed
        chk_exit2_utf8 = self._run_with_payload(b"", returncode=2, stderr=b"\xff rm -f /tmp/x")
        self.assertEqual(chk_exit2_utf8["status"], ob.FAIL)
        self.assertIn("exit 2", chk_exit2_utf8["detail"])
        self.assertNotIn("rm -f", chk_exit2_utf8["detail"] + chk_exit2_utf8["fix"])

        # Contradictory exit 2 with ok=true, state=v2-fresh -> MUST FAIL, never PASS!
        chk_exit2_ok = self._run_with_payload({"ok": True, "state": "v2-fresh"}, returncode=2)
        self.assertEqual(chk_exit2_ok["status"], ob.FAIL)

        # Contradictory exit 1 with ok=true, state=v2-fresh -> MUST NOT PASS!
        chk_exit1_ok = self._run_with_payload({"ok": True, "state": "v2-fresh"}, returncode=1)
        self.assertEqual(chk_exit1_ok["status"], ob.WARN)

        # Non-exact state values (trailing space or newline) with exit 0 + ok=true -> MUST NOT PASS!
        for raw_state in ("v2-fresh ", "v2-fresh\n", "v2-sidecar-fresh "):
            with self.subTest(raw_state=raw_state):
                chk_dirty = self._run_with_payload({"ok": True, "state": raw_state}, returncode=0)
                self.assertEqual(chk_dirty["status"], ob.WARN, chk_dirty)
                self.assertNotIn("\n", chk_dirty["detail"])

        # Direct reason sanitization check (escaped \nrm -f, ANSI, raw newlines, length cap)
        evil_reason = "\x1b[31mboom\x1b[0m\\nrm -f note.json\nrm -rf / && rm -f docs/CODEMAP.md\r\t" + ("x" * 300)
        chk_managed_evil = self._run_with_payload({"ok": False, "state": "stale", "reason": evil_reason})
        self.assertNotIn("rm -f", chk_managed_evil["detail"])
        self.assertNotIn("rm -rf", chk_managed_evil["detail"])
        self.assertNotIn("\n", chk_managed_evil["detail"])
        self.assertNotIn("\x1b", chk_managed_evil["detail"])
        self.assertLessEqual(len(chk_managed_evil["detail"]), 220)

        for bad_out in ("not json {", "[]", "null", ""):
            chk_bad = self._run_with_payload(bad_out, returncode=0)
            self.assertEqual(chk_bad["status"], ob.WARN)
            self.assertIn("invalid JSON", chk_bad["detail"])

        with (
            mock.patch.object(ob, "_detect_codemap_repo", return_value=repo),
            mock.patch.object(ob.shutil, "which", return_value="/mock/bin/f-codemap"),
            mock.patch.object(
                ob.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(["f-codemap"], 0, b'{"a": 1}', b""),
            ),
            mock.patch.object(ob.json, "loads", side_effect=RecursionError("max recursion depth")),
        ):
            chk_rec = ob._doctor_codemap(repo)
        self.assertEqual(chk_rec["status"], ob.WARN)
        self.assertIn("invalid JSON", chk_rec["detail"])

        # Escaped \nrm -f, ANSI escapes, raw newlines, huge strings, and unsafe sidecar_path (never guesses default!)
        evil_reason = "\x1b[31mboom\x1b[0m\\nrm -f note.json\nrm -rf / && rm -f docs/CODEMAP.md\r\t" + ("x" * 300)
        chk_evil = self._run_with_payload(
            {
                "ok": False,
                "state": "untracked-sidecar",
                "mode": "sidecar",
                "sidecar_path": "../../evil; rm -f /tmp/a",
                "reason": evil_reason,
                "remediation": "rm -f docs/CODEMAP.md",
            }
        )
        combined = chk_evil["detail"] + " " + chk_evil.get("fix", "")
        self.assertNotIn("\n", combined)
        self.assertNotIn("\r", combined)
        self.assertNotIn("\x1b", combined)
        self.assertNotIn("rm -f", combined)
        self.assertNotIn("rm -rf", combined)
        self.assertNotIn("docs/codemap-state.json", chk_evil["fix"])
        self.assertIn("sidecar_path", chk_evil["fix"])
        self.assertLessEqual(len(chk_evil["detail"]), 220)


@unittest.skipUnless(_find_real_f_codemap() is not None, "set TT_FTEAM_REPO or put f-codemap on PATH")
class DoctorCodemapRealIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="tt-doctor-cm-real-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        real_bin = _find_real_f_codemap()
        assert real_bin is not None
        self.f_codemap = str(real_bin)

    def _run_f_codemap(self, repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.f_codemap, str(repo), *args],
            cwd=str(repo),
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
            stdin=subprocess.DEVNULL,
        )

    def test_real_v2_fresh_repo(self) -> None:
        repo = self.tmp / "v2-fresh-repo"
        _init_git_repo(repo)
        (repo / "app.py").write_text("def greet(name: str) -> str:\n    return f'hi {name}'\n", encoding="utf-8")
        (repo / "AGENTS.md").write_text("# Rules\nRead docs/CODEMAP.md and verify with f-codemap . --check.\n", encoding="utf-8")
        assert _git(repo, "add", "app.py", "AGENTS.md").returncode == 0
        assert _git(repo, "commit", "-q", "-m", "init").returncode == 0
        w = self._run_f_codemap(repo, "--write")
        self.assertEqual(w.returncode, 0, w.stdout + w.stderr)

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk = ob._doctor_codemap(repo)
        self.assertEqual(chk["status"], ob.PASS, chk)
        self.assertIn("v2-fresh", chk["detail"])
        self.assertIn("source_count=1", chk["detail"])
        self.assertIn("langs=py", chk["detail"])
        self.assertIn("agents_wiring=configured", chk["detail"])

    def test_real_linked_worktree_subdir_remediation_updates_root_not_nested_copy(self) -> None:
        main_repo = self.tmp / "wt-main"
        _init_git_repo(main_repo)
        (main_repo / "app.py").write_text("def main() -> int:\n    return 0\n", encoding="utf-8")
        assert _git(main_repo, "add", "app.py").returncode == 0
        assert _git(main_repo, "commit", "-q", "-m", "init").returncode == 0

        wt = self.tmp / "wt-child"
        assert _git(main_repo, "worktree", "add", "-q", "-b", "feat-sub", str(wt)).returncode == 0
        w = self._run_f_codemap(wt, "--write")
        self.assertEqual(w.returncode, 0, w.stdout + w.stderr)
        assert _git(wt, "add", "docs/CODEMAP.md").returncode == 0
        assert _git(wt, "commit", "-q", "-m", "add codemap").returncode == 0

        # Add a new file inside pkg/ and diagnose from pkg/
        pkg = wt / "pkg"
        pkg.mkdir()
        (pkg / "sub.py").write_text("def child() -> int:\n    return 1\n", encoding="utf-8")
        assert _git(wt, "add", "pkg/sub.py").returncode == 0

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk_stale = ob._doctor_codemap(pkg)
        self.assertEqual(chk_stale["status"], ob.WARN, chk_stale)
        self.assertIn("stale", chk_stale["detail"])
        self.assertIn(f"cd {shlex.quote(str(wt.resolve()))} && f-codemap . --write", chk_stale["fix"])

        # Execute the exact suggested remediation command from pkg/
        env = dict(os.environ)
        env["PATH"] = os.pathsep.join([str(Path(self.f_codemap).parent), env.get("PATH", "/usr/bin:/bin")])
        ran = subprocess.run(
            ["sh", "-c", chk_stale["fix"]],
            cwd=str(pkg),
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
        self.assertFalse((pkg / "docs" / "CODEMAP.md").exists(), "must never create a nested pkg/docs/CODEMAP.md")

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk_after = ob._doctor_codemap(pkg)
        self.assertEqual(chk_after["status"], ob.PASS, chk_after)
        self.assertIn("v2-fresh", chk_after["detail"])

    def test_real_sidecar_spaces_and_unicode_paths_preserve_exact_stage_command(self) -> None:
        for label, sidecar_rel in (("spaces", "docs/sample state.json"), ("unicode", "docs/地圖.json")):
            with self.subTest(case=label):
                repo = self.tmp / f"sidecar-{label}"
                _init_git_repo(repo)
                (repo / "main.py").write_text("def run() -> int:\n    return 0\n", encoding="utf-8")
                (repo / "docs").mkdir()
                (repo / "docs" / "CODEMAP.md").write_text("# Custom Map\n\nOwned by project.\n", encoding="utf-8")
                (repo / ".codemap.json").write_text(
                    json.dumps({"mode": "sidecar", "sidecar_path": sidecar_rel}, ensure_ascii=False) + "\n",
                    encoding="utf-8",
                )
                assert _git(repo, "add", "main.py", "docs/CODEMAP.md", ".codemap.json").returncode == 0
                assert _git(repo, "commit", "-q", "-m", "init").returncode == 0
                w = self._run_f_codemap(repo, "--write")
                self.assertEqual(w.returncode, 0, w.stdout + w.stderr)

                with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
                    chk_untracked = ob._doctor_codemap(repo)
                self.assertEqual(chk_untracked["status"], ob.WARN, chk_untracked)
                self.assertIn("untracked-sidecar", chk_untracked["detail"])
                self.assertIn(f"git add -- {shlex.quote(sidecar_rel)}", chk_untracked["fix"])
                self.assertNotIn("docs/codemap-state.json", chk_untracked["fix"])

                # Run the exact suggested fix command and verify it becomes v2-sidecar-fresh
                env = dict(os.environ)
                env["PATH"] = os.pathsep.join([str(Path(self.f_codemap).parent), env.get("PATH", "/usr/bin:/bin")])
                ran = subprocess.run(
                    ["sh", "-c", chk_untracked["fix"]],
                    cwd=str(repo),
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=20,
                    check=False,
                    stdin=subprocess.DEVNULL,
                )
                self.assertEqual(ran.returncode, 0, ran.stdout + ran.stderr)
                assert _git(repo, "commit", "-q", "-m", "add sidecar").returncode == 0
                with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
                    chk_fresh = ob._doctor_codemap(repo)
                self.assertEqual(chk_fresh["status"], ob.PASS, chk_fresh)
                self.assertIn("v2-sidecar-fresh", chk_fresh["detail"])

    def test_real_trailing_space_and_cr_repo_do_not_resolve_to_sibling_repo(self) -> None:
        sibling = self.tmp / "demo"
        _init_git_repo(sibling)
        (sibling / "app.py").write_text("def ok() -> int:\n    return 0\n", encoding="utf-8")
        assert _git(sibling, "add", "app.py").returncode == 0
        assert _git(sibling, "commit", "-q", "-m", "init sibling").returncode == 0
        w = self._run_f_codemap(sibling, "--write")
        self.assertEqual(w.returncode, 0, w.stdout + w.stderr)

        for label, suffix in (("space", " "), ("cr", "\r")):
            with self.subTest(trailing=label):
                trailing = self.tmp / f"demo{suffix}"
                _init_git_repo(trailing)
                (trailing / "other.py").write_text("def other() -> int:\n    return 1\n", encoding="utf-8")
                assert _git(trailing, "add", "other.py").returncode == 0
                assert _git(trailing, "commit", "-q", "-m", f"init trailing {label}").returncode == 0
                pkg = trailing / "pkg"
                pkg.mkdir()

                # Trailing-char repo has NO docs/CODEMAP.md; must diagnose trailing repo (missing), NOT sibling (v2-fresh)!
                self.assertEqual(ob._detect_codemap_repo(trailing), trailing)
                self.assertEqual(ob._detect_codemap_repo(pkg), trailing)
                with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
                    chk_root = ob._doctor_codemap(trailing)
                    chk_sub = ob._doctor_codemap(pkg)
                self.assertEqual(chk_root["status"], ob.WARN, chk_root)
                self.assertIn("missing", chk_root["detail"])
                self.assertEqual(chk_sub["status"], ob.WARN, chk_sub)
                self.assertIn("missing", chk_sub["detail"])
                self.assertIn("from the project root", chk_sub["fix"])
                self.assertNotIn(str(sibling), chk_sub["fix"])

    def test_real_sidecar_bracket_pathspec_avoids_glob_git_add(self) -> None:
        repo = self.tmp / "sidecar-bracket"
        _init_git_repo(repo)
        (repo / "main.py").write_text("def run() -> int:\n    return 0\n", encoding="utf-8")
        (repo / "docs").mkdir()
        (repo / "docs" / "CODEMAP.md").write_text("# Custom Map\n\nOwned by project.\n", encoding="utf-8")
        (repo / "docs" / "map1.json").write_text('{"draft": true}\n', encoding="utf-8")
        (repo / ".codemap.json").write_text(
            json.dumps({"mode": "sidecar", "sidecar_path": "docs/map[1].json"}) + "\n",
            encoding="utf-8",
        )
        assert _git(repo, "add", "main.py", "docs/CODEMAP.md", ".codemap.json").returncode == 0
        assert _git(repo, "commit", "-q", "-m", "init").returncode == 0
        w = self._run_f_codemap(repo, "--write")
        self.assertEqual(w.returncode, 0, w.stdout + w.stderr)

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk = ob._doctor_codemap(repo)
        self.assertEqual(chk["status"], ob.WARN, chk)
        self.assertIn("untracked-sidecar", chk["detail"])
        self.assertNotIn("git add -- 'docs/map[1].json'", chk["fix"])
        self.assertNotIn("git add --", chk["fix"])
        self.assertIn("sidecar_path", chk["fix"])

    def test_real_sidecar_newline_rm_f_config_fails_closed_with_zero_rm_f_output(self) -> None:
        repo = self.tmp / "sidecar-evil-cfg"
        _init_git_repo(repo)
        (repo / "main.py").write_text("def run() -> int:\n    return 0\n", encoding="utf-8")
        (repo / ".codemap.json").write_text(
            json.dumps({"mode": "sidecar", "sidecar_path": "docs/state\nrm -f note.json"}) + "\n",
            encoding="utf-8",
        )
        assert _git(repo, "add", "main.py", ".codemap.json").returncode == 0
        assert _git(repo, "commit", "-q", "-m", "init").returncode == 0

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk = ob._doctor_codemap(repo)
        self.assertEqual(chk["status"], ob.FAIL, chk)
        combined = chk["detail"] + " " + chk.get("fix", "")
        self.assertNotIn("rm -f", combined)
        self.assertNotIn("\n", combined)

    def test_real_legacy_v1_repo(self) -> None:
        repo = self.tmp / "legacy-v1-repo"
        _init_git_repo(repo)
        (repo / "main.py").write_text("def helper() -> None:\n    pass\n", encoding="utf-8")
        (repo / "docs").mkdir()
        (repo / "docs" / "CODEMAP.md").write_text(
            "# legacy-v1-repo — Architecture & Helper Map (CODEMAP)\n\n"
            "> **Purpose**: Read this map before editing to locate modules and reusable helpers in one pass.\n"
            "> **Refresh**: `f-codemap . --write` (run only when adding/moving modules or helpers; strict <=180 lines).\n\n"
            "## 1. Manual Architecture Notes\n"
            "<!-- MANUAL_NOTES_START -->\n"
            "- Keep this manual note intact.\n"
            "<!-- MANUAL_NOTES_END -->\n\n"
            "## 2. Entrypoints\n"
            "- `main.py`\n",
            encoding="utf-8",
        )
        assert _git(repo, "add", "main.py", "docs/CODEMAP.md").returncode == 0
        assert _git(repo, "commit", "-q", "-m", "init v1").returncode == 0

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk = ob._doctor_codemap(repo)
        self.assertEqual(chk["status"], ob.WARN, chk)
        self.assertTrue(chk["detail"].startswith("legacy-v1:"), chk)
        self.assertIn("f-codemap . --upgrade --dry-run", chk["fix"])

    def test_real_project_managed_repo(self) -> None:
        repo = self.tmp / "project-managed-repo"
        _init_git_repo(repo)
        (repo / "engine.py").write_text("def tick() -> None:\n    pass\n", encoding="utf-8")
        (repo / "docs").mkdir()
        (repo / "docs" / "CODEMAP.md").write_text(
            "# Custom Project Map\n\n<!-- INDEX_START -->\n- engine.py\n<!-- INDEX_END -->\n",
            encoding="utf-8",
        )
        assert _git(repo, "add", "engine.py", "docs/CODEMAP.md").returncode == 0
        assert _git(repo, "commit", "-q", "-m", "init custom").returncode == 0

        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk = ob._doctor_codemap(repo)
        self.assertEqual(chk["status"], ob.WARN, chk)
        self.assertIn("project-managed", chk["detail"])
        self.assertIn('"mode": "sidecar"', chk["fix"])
        self.assertIn("--adopt-manual", chk["fix"])

    def test_this_tt_repo_is_v2_fresh(self) -> None:
        with mock.patch.object(ob.shutil, "which", return_value=self.f_codemap):
            chk = ob._doctor_codemap(REPO_ROOT)
        self.assertEqual(chk["status"], ob.PASS, chk)
        self.assertIn("v2-fresh", chk["detail"])
        self.assertIn("agents_wiring=configured", chk["detail"])


if __name__ == "__main__":
    unittest.main()
