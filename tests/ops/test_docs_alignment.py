"""Docs <-> CLI alignment and the README / AGENT-README reader split.

What is pinned here:

* every repo-relative Markdown link resolves;
* every documented ``tt`` / ``tt-*`` command exists, and every ``--flag`` written next to one is
  offered by that command's real ``--help`` (asked of the CLI itself, never grepped from source);
* ``README.md`` stays the short page for people and hands the install procedure to
  ``AGENT-README.md``, which carries both install scenarios, the triage table and the smoke test;
* the paired install-and-doctor skill (``factory-setup-doctor``) lives only in ``F-Team``: both
  root files point at it and this repository never grows a second copy;
* the default health check is the auto-detecting ``tt doctor --strict``;
* the smoke test printed in ``AGENT-README.md`` is executed verbatim, twice.

Every subprocess runs with a throwaway ``HOME``; nothing here can reach a real config or database.
``F-Team`` is a separate repository, so its commands are pinned as literals (``F_CONTRACT``). Set
``TT_FTEAM_REPO=<path to an F-Team checkout>`` to also check those literals against its sources.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
BIN_TT = REPO / "bin" / "tt"
README = REPO / "README.md"
AGENT_README = REPO / "AGENT-README.md"
ONBOARD_SRC = REPO / "src" / "tt" / "ops" / "onboard_cli.py"

# Design specs describe proposals (commands that were never built, or were built differently);
# they are checked for links only.
SPEC_DOCS = {"docs/ai-native-harness-spec.md", "docs/requirement-groups-spec.md"}

# `tt-<name>` -> the `tt` sub-command it is (`None`: a script of its own, flags not checked here).
HYPHENATED = {
    "tt-sync": "sync", "tt-sense": "sense", "tt-sre": "sre", "tt-verify-merge": "verify-merge",
    "tt-gc": "gc", "tt-mem": "mem", "tt-mail": "mail", "tt-mcp": "mcp", "tt-hub-mcp": "mcp",
    "tt-hubd": "hubd", "tt-hub-sync": "hub-sync", "tt-serve": "serve", "tt-track": "track",
    "tt-onboard": "onboard", "tt-doctor": "doctor", "tt-hook-ping": "hook-ping",
    "tt-hook-ping.sh": "hook-ping", "tt-hub-webhook-pusher": None,
}  # fmt: skip
# `tt-` words that are names, not commands.
TT_NOT_CLI = {
    "tt-hub",  # MCP server name
    "tt-heartbeat",  # named hook group / Grok drop-in file
    "tt-test", "tt-doctor-", "tt-fteam-sync-",  # temp-directory prefixes
}  # fmt: skip
# Scripts whose flags are checked against their own source text.
SCRIPTS = {
    "install-cli": "scripts/install-cli",
    "audit-public": "scripts/audit-public",
    "install-ui": "scripts/install-ui",
    "install-hubd.sh": "deploy/selfhost-hub/install-hubd.sh",
    "install-webhook-pusher.sh": "deploy/selfhost-hub/install-webhook-pusher.sh",
}

# The frozen cross-repository contract with F-Team: its CLIs, and the flags this repository's docs
# may write next to them.
F_CLIS = {
    "f-bootstrap", "f-check", "f-codemap", "f-decide", "f-gc", "f-guard-safety.py", "f-hook-lifecycle",
    "f-hooks", "f-memory-distill", "f-memory-distill-bg", "f-new-project", "f-notify", "f-pre-commit",
    "f-ship-preflight", "f-task-sync", "f-verify", "f-verify-merge",
}  # fmt: skip
F_NOT_CLI = re.compile(r"^f-(team|hosted|tests|group-bridge)")
F_CONTRACT = {
    "f-bootstrap": {
        "--dry-run", "--verify", "--prefix", "--with-skills", "--with-claude", "--with-grok", "--with-codex",
        "--version", "--with-agy", "--init-pointer", "--link-rules", "--no-hooks", "--force", "--init-decisions",
    },
    "f-codemap": {
        "--write", "--check", "--doctor", "--upgrade", "--dry-run", "--with-agents", "--adopt-manual",
        "--staged", "--if-needed", "--json", "--allow-empty", "--max-lines",
    },
    "f-hooks": {"--prefix", "--runners", "--json", "--dry-run", "--no-rules", "--pointer", "--repo", "--strict"},
    "f-memory-distill": {"--version", "--dry-run", "--commit-state"},
    "f-ship-preflight": {
        "--pr", "--base", "--repo", "--local-only", "--json", "--skip-checks", "--check-timeout", "--version",
    },
    "f-verify": {"--version", "--prefix", "--json", "--strict"},
}  # fmt: skip
F_SKILL = "factory-setup-doctor"
F_SKILL_PATH = f"skills/{F_SKILL}/SKILL.md"
# Sections of F-Team's AGENT-README.md that this repository links to (GitHub heading anchors).
F_AGENT_README_URL = "https://github.com/chemistrywow31/F-Team/blob/main/AGENT-README.md"
F_GETTING_STARTED_URL = "https://github.com/chemistrywow31/F-Team/blob/main/docs/GETTING-STARTED.md"
F_ANCHORS = (
    "3-install-path-b--f-team--tracking-task-tt",
    "8-warn--fail-handling-summary",
    "9-30-second-acceptance-smoke-test",
)
SMOKE_BLOCK = re.compile(r"<!-- smoke-test:begin -->\n```bash\n(.*?)\n```\n<!-- smoke-test:end -->", re.DOTALL)

CODE_SPAN = re.compile(r"`([^`\n]+)`")
LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
FLAG = re.compile(r"(?<![\w-])--[a-z][a-z0-9-]*")
SPLIT = re.compile(r"\|\||&&|\\\||[|;]|\$\(|\s/\s")
TT_TOKEN = re.compile(r"(?<![\w./-])(tt-[a-z][a-z0-9]*(?:-[a-z0-9]+)*-?(?:\.sh)?)(?![\w])")
F_TOKEN = re.compile(r"(?<![\w./-])(f-[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.py)?)(?![\w-])")
CHOICES = re.compile(r"\{([a-z0-9,_-]+)\}")
HELP_COMMAND = re.compile(r"^  ([a-z][a-z-]+)\s{2,}\S", re.MULTILINE)


def markdown_files() -> list[Path]:
    try:
        out = subprocess.run(
            ["git", "ls-files", "-co", "--exclude-standard", "*.md"],
            cwd=REPO, capture_output=True, text=True, check=True,
        ).stdout.split("\n")  # fmt: skip
        return [REPO / line for line in out if line]
    except (OSError, subprocess.CalledProcessError):  # an exported tree without git
        return [p for p in REPO.rglob("*.md") if ".git" not in p.parts]


def code_segments(text: str) -> list[str]:
    """Fenced code lines (backslash continuations joined) plus inline code spans."""
    segments: list[str] = []
    in_fence = False
    pending = ""
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            pending = ""
            continue
        if not in_fence:
            segments.extend(CODE_SPAN.findall(line))
            continue
        if line.rstrip().endswith("\\"):
            pending += line.rstrip()[:-1] + " "
            continue
        segments.append(pending + line)
        pending = ""
    return segments


def invocations(text: str) -> list[list[str]]:
    """Each documented command as its word list, wrappers (`python3`, `VAR=...`, `(`) stripped."""
    found: list[list[str]] = []
    for segment in code_segments(text):
        for piece in SPLIT.split(segment.split(" # ")[0]):
            words = piece.strip().lstrip("(").split()
            while words and (words[0] in {"python3", "bash", "sh", "exec"} or re.match(r"^[A-Z_]+=", words[0])):
                words = words[1:]
            if words:
                found.append(words)
    return found


class Help:
    """`--help` of the real CLIs, fetched lazily in a throwaway HOME and cached."""

    def __init__(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="tt-docs-help-")
        home = Path(self._tmp.name)
        self._env = {
            "HOME": str(home), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
            "TMPDIR": str(home), "TT_TEST_SANDBOX": "1", "COLUMNS": "200",
        }  # fmt: skip
        self._cache: dict[tuple[str, ...], str] = {}

    def close(self) -> None:
        self._tmp.cleanup()

    def text(self, *path: str) -> str:
        if path not in self._cache:
            proc = subprocess.run(
                [sys.executable, str(BIN_TT), *path, "--help"],
                capture_output=True, text=True, timeout=30, env=self._env, cwd=self._env["HOME"], check=False,
            )  # fmt: skip
            self._cache[path] = proc.stdout if proc.returncode == 0 else ""
        return self._cache[path]

    def top_level(self) -> set[str]:
        return set(HELP_COMMAND.findall(self.text()))

    def resolve(self, sub: list[str]) -> list[str] | None:
        """The word list rooted at a real command; `tt <core sub-command>` forwards to `tt track`."""
        if not sub or not re.fullmatch(r"[a-z][a-z-]+", sub[0]):
            return None
        if sub[0] in self.top_level():
            return sub
        return ["track", *sub] if sub[0] in self.choices("track") else None

    def choices(self, *path: str) -> set[str]:
        usage = self.text(*path).split("\n\n", 1)[0]
        found: set[str] = set()
        for group in CHOICES.findall(usage):
            found.update(group.split(","))
        return found

    def flags(self, *path: str) -> set[str]:
        return set(FLAG.findall(self.text(*path)))


def tt_words(words: list[str]) -> list[str] | None:
    """`['sync', 'add', ...]` when the word list is a `tt` invocation in any of its spellings."""
    head = words[0].strip("\"'").rsplit("/", 1)[-1]
    if head == "tt":
        return words[1:]
    if head in ("track", "serve") and "bin/" in words[0]:
        return [head, *words[1:]]
    if HYPHENATED.get(head):
        return [HYPHENATED[head], *words[1:]]
    return None


class DocsAlignmentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.docs = {path: path.read_text(encoding="utf-8") for path in markdown_files()}
        cls.operational = {p: t for p, t in cls.docs.items() if str(p.relative_to(REPO)) not in SPEC_DOCS}
        cls.help = Help()
        cls.addClassCleanup(cls.help.close)

    def rel(self, path: Path) -> str:
        return str(path.relative_to(REPO))

    # -- links ------------------------------------------------------------------------------------

    def test_relative_links_resolve(self) -> None:
        broken = []
        checked = 0
        for path, text in self.docs.items():
            for target in LINK.findall(text):
                if re.match(r"[a-z][a-z0-9+.-]*:", target) or target.startswith("#") or "<" in target:
                    continue
                checked += 1
                if not (path.parent / target.split("#")[0]).exists():
                    broken.append(f"{self.rel(path)} -> {target}")
        self.assertEqual(broken, [])
        self.assertGreater(checked, 40, "link extraction found suspiciously few links")

    # -- tt commands and flags --------------------------------------------------------------------

    def test_documented_tt_commands_exist(self) -> None:
        top = self.help.top_level()
        self.assertIn("sync", top)
        self.assertIn("doctor", top)
        unknown = set()
        for path, text in self.operational.items():
            for token in TT_TOKEN.findall(text):
                if token not in HYPHENATED and token not in TT_NOT_CLI and ".bak-" + token not in text:
                    unknown.add(f"{self.rel(path)}: {token}")
            for words in invocations(text):
                sub = tt_words(words)
                if not sub or not re.fullmatch(r"[a-z][a-z-]+", sub[0]):
                    continue
                resolved = self.help.resolve(sub)
                if resolved is None:
                    unknown.add(f"{self.rel(path)}: tt {sub[0]}")
                    continue
                # A command that takes sub-commands must be followed by one of them.
                choices = self.help.choices(resolved[0])
                plain = [w.strip("\"'[]") for w in resolved[1:] if re.fullmatch(r"[\"'\[]*[a-z][a-z-]*[\"'\]]*", w)]
                if choices and plain and not any(w in choices for w in plain):
                    unknown.add(f"{self.rel(path)}: tt {resolved[0]} {plain[0]}")
        self.assertEqual(sorted(unknown), [])

    def test_hyphenated_commands_are_the_installed_ones(self) -> None:
        """The spellings the docs may use are exactly what `install-cli` links and `pyproject` registers."""
        installer = (REPO / "scripts" / "install-cli").read_text(encoding="utf-8")
        pyproject = (REPO / "pyproject.toml").read_text(encoding="utf-8")
        for name in HYPHENATED:
            self.assertIn(name, installer, f"{name} is not linked by scripts/install-cli")
            if name not in ("tt-hook-ping.sh", "tt-hub-webhook-pusher"):
                self.assertRegex(pyproject, rf"(?m)^{re.escape(name)} = ", f"{name} is not a pyproject script")

    def test_documented_tt_flags_exist_in_real_help(self) -> None:
        missing = set()
        checked = 0
        for path, text in self.operational.items():
            for words in invocations(text):
                sub = self.help.resolve(tt_words(words) or [])
                if not sub:
                    continue
                trail = [sub[0]]
                allowed = set(self.help.flags(*trail))
                for word in sub[1:]:
                    bare = word.strip("\"'[]")
                    if bare in self.help.choices(*trail) or (
                        trail == ["sync", "pipelines"] and bare in {"list", "validate", "apply", "show"}
                    ):
                        trail.append(bare)
                        allowed |= self.help.flags(*trail)
                for word in sub[1:]:
                    for flag in FLAG.findall(word):
                        checked += 1
                        if flag not in allowed:
                            missing.add(f"{self.rel(path)}: tt {' '.join(trail)} {flag}")
        self.assertEqual(sorted(missing), [])
        self.assertGreater(checked, 150, "flag extraction found suspiciously few documented flags")

    def test_documented_script_flags_exist(self) -> None:
        sources = {name: (REPO / rel).read_text(encoding="utf-8") for name, rel in SCRIPTS.items()}
        missing = set()
        checked = 0
        for path, text in self.operational.items():
            for words in invocations(text):
                source = sources.get(words[0].strip("\"'").rsplit("/", 1)[-1])
                if source is None:
                    continue
                for word in words[1:]:
                    for flag in FLAG.findall(word):
                        checked += 1
                        if flag not in source:
                            missing.add(f"{self.rel(path)}: {words[0]} {flag}")
        self.assertEqual(sorted(missing), [])
        self.assertGreater(checked, 40, "flag extraction found suspiciously few script flags")

    def test_install_cli_help_offers_every_flag_the_root_files_use(self) -> None:
        proc = subprocess.run(
            [str(REPO / "scripts" / "install-cli"), "--help"],
            capture_output=True, text=True, timeout=30, env=self.help._env, cwd=self.help._env["HOME"], check=False,
        )  # fmt: skip
        self.assertEqual(proc.returncode, 0, proc.stderr)
        offered = set(FLAG.findall(proc.stdout))
        used = set()
        for path in (README, AGENT_README):
            for words in invocations(self.docs[path]):
                if words[0].rsplit("/", 1)[-1] == "install-cli":
                    used.update(f for w in words[1:] for f in FLAG.findall(w))
        self.assertTrue(used, "no install-cli invocation found in the root files")
        self.assertEqual(sorted(used - offered), [])

    def test_every_add_instruction_carries_the_in_place_rule(self) -> None:
        lacking = [
            self.rel(path)
            for path, text in self.operational.items()
            if re.search(r"\btt(-| )sync add\b", text) and "--append-note" not in text
        ]
        self.assertEqual(lacking, [])

    # -- F-Team contract --------------------------------------------------------------------------

    def test_f_team_commands_and_flags_stay_inside_the_contract(self) -> None:
        unknown = set()
        checked = 0
        for path, text in self.operational.items():
            for token in F_TOKEN.findall(text):
                if not F_NOT_CLI.match(token) and token not in F_CLIS:
                    unknown.add(f"{self.rel(path)}: {token}")
            for words in invocations(text):
                command = words[0].strip("\"'").rsplit("/", 1)[-1]
                if command not in F_CONTRACT:
                    continue
                for word in words[1:]:
                    for flag in FLAG.findall(word):
                        checked += 1
                        if flag not in F_CONTRACT[command]:
                            unknown.add(f"{self.rel(path)}: {command} {flag}")
        self.assertEqual(sorted(unknown), [])
        self.assertGreater(checked, 8)

    @unittest.skipUnless(os.environ.get("TT_FTEAM_REPO"), "set TT_FTEAM_REPO to an F-Team checkout to cross-check")
    def test_contract_matches_an_f_team_checkout(self) -> None:
        fteam = Path(os.environ["TT_FTEAM_REPO"]).expanduser()
        on_disk = {p.name for p in (fteam / "bin").iterdir() if p.is_file()}
        self.assertEqual(sorted(F_CLIS - on_disk), [], "F-Team no longer ships these CLIs")
        for command, flags in F_CONTRACT.items():
            source = (fteam / "bin" / command).read_text(encoding="utf-8")
            self.assertEqual(sorted(f for f in flags if f not in source), [], f"{command}: flags gone from F-Team")
        for skill in ("task-loop", "product-discovery", "memory-distill", "ship-review"):
            self.assertTrue((fteam / "skills" / skill / "SKILL.md").is_file(), skill)
        self.assertTrue((fteam / "docs" / "GETTING-STARTED.md").is_file(), "docs/GETTING-STARTED.md")
        skill = fteam / F_SKILL_PATH
        if not skill.exists():
            self.skipTest("this F-Team checkout predates the factory-setup-doctor skill")
        skill_text = skill.read_text(encoding="utf-8")
        self.assertIn("Upgrade Mode", skill_text)
        self.assertIn("tt doctor --strict", skill_text)
        self.assertRegex(skill_text, rf"(?m)^name:\s*{F_SKILL}\s*$")
        # Heading anchors this repository links to exist in F-Team's AGENT-README.md.
        headings = re.findall(r"(?m)^#{1,6} (.+)$", (fteam / "AGENT-README.md").read_text(encoding="utf-8"))
        slugs = {re.sub(r"[^a-z0-9 _-]", "", h.lower()).replace(" ", "-") for h in headings}
        self.assertEqual([a for a in F_ANCHORS if a not in slugs], [])
        # The smoke test here is, line for line, the `tt` part of the one the skill owns.
        ours = SMOKE_BLOCK.search(self.docs[AGENT_README]).group(1).splitlines()
        self.assertEqual([line for line in ours if line not in skill_text], [])

    # -- reader split and single source of truth --------------------------------------------------

    def test_readme_is_the_short_page_for_people(self) -> None:
        text = self.docs[README]
        self.assertLessEqual(len(text.splitlines()), 120, "README.md is the short page; details belong in AGENT-README.md")
        self.assertIn("詳細建置步驟與完整命令規格請交給你的 AI Agent 讀 [`AGENT-README.md`](AGENT-README.md)", text)
        for needle in ("反掉球", "8-bit 實況看板", "Local-First", "0-token 即時感測", "只裝 `tt`", "`F-Team` + `tt` 並裝", "task-loop", "product-discovery"):
            self.assertIn(needle, text)
        fenced = re.findall(r"```(\w*)\n(.*?)```", text, re.DOTALL)
        longest = max(len(body.splitlines()) for _, body in fenced)
        self.assertLessEqual(longest, 8, "a long command block belongs in AGENT-README.md")
        for agent_only in ("tt onboard install", "--dry-run", "tt-track migrate", "f-bootstrap --"):
            self.assertNotIn(agent_only, text.replace("f-bootstrap --with-skills", ""), f"{agent_only!r} belongs in AGENT-README.md")

    def test_readme_carries_a_three_line_agent_prompt(self) -> None:
        match = re.search(r"<!-- agent-prompt:begin -->\n```text\n(.*?)\n```\n<!-- agent-prompt:end -->", self.docs[README], re.DOTALL)
        self.assertIsNotNone(match, "the copy-paste prompt block is missing")
        lines = match.group(1).splitlines()
        self.assertEqual(len(lines), 3, lines)
        self.assertTrue(all(line.strip() for line in lines))
        prompt = "\n".join(lines)
        for needle in ("AGENT-README.md", "Scenario A", "Scenario B", F_SKILL, F_SKILL_PATH, "tt doctor --strict", "tt doctor --harness all --strict"):
            self.assertIn(needle, prompt)

    def test_agent_readme_is_complete(self) -> None:
        text = self.docs[AGENT_README]
        headings = re.findall(r"(?m)^#{2,3} (.+)$", text)
        for wanted in ("Scenario A", "Scenario B", "Triage", "Smoke Test"):
            self.assertTrue(any(wanted in h for h in headings), f"section {wanted!r} missing: {headings}")
        scenario_a = text.split("## 1. Scenario A", 1)[1].split("## 2. Scenario B", 1)[0]
        for needle in (
            "python3 -c", "./scripts/install-cli --init-config --with-skills", "tt-track migrate --ai-native",
            "tt onboard install --dry-run", "tt onboard install\n", "tt doctor --strict", "tt doctor --harness all",
            "tt-serve --port 8764", "http://127.0.0.1:8764/api/tasks",
        ):  # fmt: skip
            self.assertIn(needle, scenario_a, f"Scenario A must stand on its own: {needle!r}")
        self.assertEqual([t for t in F_TOKEN.findall(scenario_a) if t in F_CLIS], [], "Scenario A must not need F-Team")
        scenario_b = text.split("## 2. Scenario B", 1)[1].split("## 3.", 1)[0]
        for needle in (
            "f-bootstrap --with-skills", "f-hooks install", "f-hooks verify", "f-verify", "--init-pointer", "--link-rules",
            "./scripts/install-cli --init-config --with-skills --with-hooks --doctor", "FTEAM_TASK_DB",
            "tt doctor --strict", "f-hooks verify --strict", "f-verify --strict", "tt doctor --harness all --strict",
            "--runners claude,codex,agy,grok", "--harness claude,codex,gemini,antigravity,grok",
        ):  # fmt: skip
            self.assertIn(needle, scenario_b)
        for anchor in F_ANCHORS:
            self.assertIn(f"({F_AGENT_README_URL}#{anchor})", scenario_b)
        triage = text.split("## 3. ", 1)[1].split("## 4. ", 1)[0]
        for needle in ("heartbeat is sent twice", "PATH", "does not parse", "trust", "back it up", "smallest possible diff", "tt doctor --strict"):
            self.assertIn(needle, triage)

    def test_agent_readme_names_every_onboard_and_doctor_flag(self) -> None:
        """Reverse direction for the two commands the install rests on: nothing they offer goes unmentioned."""
        scenario_a = self.docs[AGENT_README].split("## 1. Scenario A", 1)[1].split("## 2. Scenario B", 1)[0]
        for path in (("onboard", "install"), ("doctor",)):
            offered = self.help.flags(*path) - {"--help"}
            self.assertGreaterEqual(len(offered), 6, path)
            self.assertEqual(sorted(f for f in offered if f not in scenario_a), [], f"tt {' '.join(path)}: flags missing from Scenario A")

    def test_default_check_is_the_auto_detecting_strict_one(self) -> None:
        """`--harness all` reports an absent harness as WARN, so it is never the default gate."""
        for path in (README, AGENT_README, REPO / "docs" / "PAIRING-WITH-F-TEAM.md"):
            for line in self.docs[path].splitlines():
                if "--harness all" not in line or "tt onboard install" in line or line.lstrip().startswith("| `--harness all`"):
                    continue
                self.assertRegex(line, r"(?i)optional|(only )?when every|每個 runner 都裝了|full-matrix|absent|not installed|names all five", f"{self.rel(path)}: {line[:120]}")
        self.assertIn("**Green means `tt doctor --strict` exits `0`**", self.docs[AGENT_README])
        self.assertNotIn("f-bootstrap --with-hooks", "\n".join(self.docs.values()))

    def test_install_procedure_has_one_home(self) -> None:
        """Other guides point at AGENT-README.md; the root files point back at the references."""
        for rel in ("docs/LLM-TT-OPERATIONS.md", "docs/PAIRING-WITH-F-TEAM.md", "docs/ARCHITECTURE.md", "docs/PROJECT-ONBOARDING.md"):
            self.assertIn("(../AGENT-README.md)", self.docs[REPO / rel], rel)
        for target in ("docs/PROJECT-ONBOARDING.md", "docs/LLM-TT-OPERATIONS.md", "docs/PAIRING-WITH-F-TEAM.md", "docs/ARCHITECTURE.md", "hooks/README.md", "AGENTS.md"):
            self.assertIn(f"]({target})", self.docs[AGENT_README], target)
        self.assertNotIn("## 1. Task Lifecycle Command Sequence", self.docs[AGENT_README], "the operating runbook is linked, not copied")
        self.assertIn("(AGENT-README.md)", self.docs[README])

    def test_project_onboarding_and_f_team_v041_alignment(self) -> None:
        onboarding_path = REPO / "docs" / "PROJECT-ONBOARDING.md"
        self.assertTrue(onboarding_path.is_file(), "docs/PROJECT-ONBOARDING.md must exist")
        onboarding = self.docs[onboarding_path]
        for needle in (
            "(../AGENT-README.md)",
            "factory.toml",
            "tt-sync split",
            "--append-note",
            "pipeline-builder",
            "Mode A",
            "Mode B",
            "Mode C",
            F_GETTING_STARTED_URL,
        ):
            self.assertIn(needle, onboarding, f"docs/PROJECT-ONBOARDING.md missing {needle!r}")
        for root_path in (README, AGENT_README):
            root_text = self.docs[root_path]
            self.assertIn("docs/PROJECT-ONBOARDING.md", root_text, self.rel(root_path))
            self.assertIn(F_GETTING_STARTED_URL, root_text, self.rel(root_path))
        pairing = self.docs[REPO / "docs" / "PAIRING-WITH-F-TEAM.md"]
        for needle in ("PROJECT-ONBOARDING.md", F_GETTING_STARTED_URL, "f-ship-preflight", "ship-review"):
            self.assertIn(needle, pairing, f"docs/PAIRING-WITH-F-TEAM.md missing {needle!r}")
        skill_text = self.docs[REPO / "skills" / "pipeline-builder" / "SKILL.md"]
        self.assertIn("3 至 8 站", skill_text)
        self.assertNotIn("3 至 6 站", skill_text)

    def test_setup_doctor_skill_lives_only_in_f_team(self) -> None:
        for rel in ("README.md", "AGENT-README.md", "docs/PAIRING-WITH-F-TEAM.md"):
            text = self.docs[REPO / rel]
            self.assertIn(F_SKILL_PATH, text, rel)
            self.assertIn("F-Team", text, rel)
        # Named as a path in F-Team, never linked as a file of this repository.
        for path, text in self.docs.items():
            for target in LINK.findall(text):
                if F_SKILL in target:
                    self.assertRegex(target, r"^https?://", f"{self.rel(path)}: {target}")
        copies = [self.rel(p) for p in REPO.rglob(f"*{F_SKILL}*") if ".git" not in p.parts]
        self.assertEqual(copies, [], "the skill has one source of truth, in F-Team")
        declared = [self.rel(p) for p, t in self.docs.items() if re.search(rf"(?m)^name:\s*{F_SKILL}\s*$", t)]
        self.assertEqual(declared, [])
        self.assertIn("no copy", self.docs[AGENT_README])
        self.assertIn("不放第二份", self.docs[README])

    def test_triage_table_and_doctor_checks_match_one_to_one(self) -> None:
        source = ONBOARD_SRC.read_text(encoding="utf-8")
        # What `tt doctor` can report: literal ids, and families such as `hooks:<harness>`.
        exact = set(re.findall(r'_(?:check|doctor_db)\("([a-z]+(?::[a-z-]+)?)"', source))
        families = set(re.findall(r'_check\(f"([a-z]+):\{', source))
        self.assertGreaterEqual(len(exact), 9, exact)
        self.assertGreaterEqual(len(families), 5, families)
        triage = self.docs[AGENT_README].split("### Reported by `tt doctor`", 1)[1].split("### Not reported", 1)[0]
        cited = set()
        for row in triage.splitlines():
            if row.startswith("| `"):
                cited.update(CODE_SPAN.findall(row.split("|")[1]))
        cited_exact = {c for c in cited if "<" not in c}
        cited_families = {c.split(":", 1)[0] for c in cited if "<" in c}
        self.assertEqual(sorted(cited_exact - exact), [], "the triage table cites checks tt doctor does not have")
        self.assertEqual(sorted(cited_families - families), [], "the triage table cites check families tt doctor does not have")
        self.assertEqual(sorted(exact - cited_exact), [], "tt doctor checks without a triage row")
        self.assertEqual(sorted(families - cited_families), [], "tt doctor check families without a triage row")

    def test_documented_smoke_test_runs_as_written(self) -> None:
        match = SMOKE_BLOCK.search(self.docs[AGENT_README])
        self.assertIsNotNone(match, "the smoke-test block is missing")
        script = match.group(1)
        lines = script.splitlines()
        # Cleanup contract: a dedicated project, nobody woken, no hit counted, and the task closed at the end.
        self.assertTrue(all("factory-smoke" in line or "$SMOKE_ID" in line for line in lines), lines)
        self.assertTrue(all("--no-wake" in line for line in lines if re.search(r"tt-sync (add|update)", line)), lines)
        self.assertTrue(all("--no-record-hit" in line for line in lines if "tt-mem match" in line), lines)
        self.assertRegex(lines[-1], r'^tt-sync update "\$SMOKE_ID" done ')
        with tempfile.TemporaryDirectory(prefix="tt-docs-smoke-") as tmp:
            sandbox = Path(tmp)
            bin_dir = sandbox / "bin"
            bin_dir.mkdir()
            for name in ("tt-sync", "tt-mem"):
                (bin_dir / name).symlink_to(BIN_TT)
            (bin_dir / "python3").symlink_to(sys.executable)
            (sandbox / "home").mkdir()
            env = {
                "HOME": str(sandbox / "home"), "PATH": f"{bin_dir}:/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
                "TMPDIR": str(sandbox), "TT_TEST_SANDBOX": "1", "TT_MAIL_SKIP_WAKE": "1",
            }  # fmt: skip

            def bash(text: str) -> str:
                proc = subprocess.run(["bash", "-euc", text], capture_output=True, text=True, timeout=120, env=env, cwd=str(sandbox), check=False)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                return proc.stdout

            for attempt in (1, 2):  # a second run must work too: no fixed id, nothing left open
                with self.subTest(attempt=attempt):
                    out = bash(script)
                    self.assertIn('"in_place": true', out)
                    self.assertRegex(out, r"\[READY\] factory-smoke-\S+ .*Factory setup smoke test")
                    self.assertIn('"recorded_hit": false', out)
                    self.assertIn('"state": "closed"', out)
                    self.assertIn("0 open tasks", bash("tt-sync board factory-smoke"))
            ledgers = sorted(str(p.relative_to(sandbox)) for p in sandbox.rglob("tasks.sqlite3") if "backup" not in p.parts)
            self.assertEqual(ledgers, ["home/.local/state/tt/tasks.sqlite3"], "the smoke test must only touch the configured ledger")

class ReleaseDocsTests(unittest.TestCase):
    def test_version_and_upgrade_checklist(self):
        version = (REPO / "VERSION").read_text().strip()
        for name in ("README.md", "AGENT-README.md"):
            text = (REPO / name).read_text()
            self.assertIn("v" + version if name == "README.md" else "Upgrade Mode", text)
            for link in ("UPGRADE.md", "CHANGELOG.md"):
                self.assertIn(f"]({link})", text)
        for name in ("UPGRADE.md", "CHANGELOG.md"):
            text = (REPO / name).read_text()
            for item in ("v0.2.0", "v" + version, "New CLIs", "New Skills", "New Hooks", "New Rules",
                         "New DB Migrations", "New Config Keys", "Auto-applied idempotently", "Manual / opt-in"):
                self.assertIn(item, text, name)
        self.assertIn("./scripts/install-cli --init-config --with-skills && tt onboard install", (REPO / "UPGRADE.md").read_text())


if __name__ == "__main__":
    unittest.main()
