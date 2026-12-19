"""`tt sync update` edits a task in place when no state is given, and `tt sync split` / close bookkeeping.

Covers the queued-task edit contract: the stored state, queue position and stall clocks survive a
metadata edit, nothing is relayed or unlocked, note history is appended to rather than replaced, and
every call that names a state behaves exactly as it did before the state became optional.
"""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
BIN_TT = REPO_ROOT / "bin" / "tt"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
hub_store = importlib.import_module("tt.hub.store")
metrics = importlib.import_module("tt.metrics")
sync_cli = importlib.import_module("tt.ops.sync_cli")
ui_events = importlib.import_module("tt.ui.events")

SEP = sync_cli.NOTE_APPEND_SEP


class _SyncSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-sync-inplace-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.tasks_db = self.tmp_path / "tasks.sqlite3"
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)
        env = mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"})
        env.start()
        self.addCleanup(env.stop)

    def sync(self, *args: str, expect: int = 0) -> dict:
        """Run `tt sync` in-process and return its JSON result (stdout on success, stderr on refusal)."""
        out, err = io.StringIO(), io.StringIO()
        argv = ["--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML), *args]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = sync_cli.main(argv)
            except SystemExit as exc:  # argparse refusals
                rc = int(exc.code or 0)
        self.assertEqual(rc, expect, f"args={args}\nstdout={out.getvalue()}\nstderr={err.getvalue()}")
        text = out.getvalue() if rc == 0 else err.getvalue()
        # The result is one JSON line; anything else on the stream (interpreter warnings) is not it.
        for line in reversed(text.splitlines()):
            if line.startswith("{"):
                try:
                    return json.loads(line)
                except ValueError:
                    break
        return {"raw": text}

    def row(self, task_id: str) -> dict:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.row_factory = sqlite3.Row
            return dict(conn.execute("SELECT * FROM task WHERE id = ?", (task_id,)).fetchone())

    def events(self, task_id: str) -> list[tuple[str, str]]:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            return [
                (r[0], r[1])
                for r in conn.execute(
                    "SELECT kind, evidence_ref FROM event WHERE task_id = ? ORDER BY rowid", (task_id,)
                ).fetchall()
            ]

    def wake_counts(self) -> tuple[int, int, int]:
        """(mailbox rows, auto-dispatch log rows, nudge cooldown rows) in the hub DB."""
        if not self.hub_db.is_file():
            return (0, 0, 0)
        with hub_store.connect_hub(self.hub_db, config=self.cfg) as conn:
            return tuple(
                int(conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])
                for table in ("mailbox", "auto_dispatch_log", "nudge_cooldown")
            )  # type: ignore[return-value]

    def age(self, task_id: str, *, last_at: int, check_at: int) -> None:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.execute("UPDATE task SET last_at = ?, check_at = ? WHERE id = ?", (last_at, check_at, task_id))
            conn.commit()


class InPlaceEditTests(_SyncSandbox):
    def test_edit_of_each_queued_state_keeps_state_queue_position_and_clocks(self) -> None:
        for cli_state, stored in (("todo", "ready"), ("ready", "ready"), ("waiting", "waiting"), ("draft", "draft")):
            with self.subTest(state=cli_state):
                tid = f"q-{cli_state}"
                extra = ("--wait-for", "design signoff") if cli_state == "waiting" else ()
                self.sync("add", "my-api", "Original title", "--id", tid, "--state", cli_state, "--note", "first", "--no-wake")
                if extra:
                    self.sync("update", tid, "waiting", *extra, "--note", "first", "--no-wake")
                self.age(tid, last_at=1_700_000_000, check_at=1_700_086_400)
                before = self.row(tid)

                res = self.sync("update", tid, "--title", "Sharper title", "--append-note", "also cover the retry path")

                after = self.row(tid)
                self.assertTrue(res["in_place"])
                self.assertEqual(res["prev_state"], stored)
                self.assertEqual(res["state"], stored)
                self.assertEqual(after["state"], stored)
                self.assertEqual(after["title"], "Sharper title")
                self.assertEqual(after["last_action"], f"first{SEP}also cover the retry path")
                for col in ("runner", "wait_for", "term", "last_at", "check_at", "next_action", "priority", "sort_key", "paused", "segment"):
                    self.assertEqual(after[col], before[col], col)
                self.assertEqual(after["rev"], before["rev"] + 1)
                self.assertEqual(after["ui_rev"], before["ui_rev"] + 1)

    def test_pure_metadata_edit_never_wakes_or_unlocks(self) -> None:
        # A ready task on an idle project was relayed once when it was registered.
        add = self.sync("add", "my-api", "Queue head", "--id", "head")
        self.assertTrue(add["auto_relay"]["dispatched"])
        self.sync("add", "my-api", "Downstream", "--id", "down", "--state", "waiting", "--after", "head", "--no-wake")
        baseline = self.wake_counts()
        self.assertEqual(baseline[0], 1)

        for args in (
            ("--title", "Queue head, reworded"),
            ("--append-note", "extra requirement"),
            ("--next", "start with the schema"),
            ("--complexity", "C2", "--item", "7", "--contract", "active/my-api/head.md"),
            ("--pr", "12", "--sha", "abc1234"),
            ("--stage", "spec"),
        ):
            res = self.sync("update", "head", *args)
            self.assertEqual(res["auto_relay"], {"dispatched": False, "skip_reason": "in_place_edit"})
            self.assertNotIn("unlocked_relays", res)
        # Editing the waiting child in place must not promote or relay it either.
        self.sync("update", "down", "--append-note", "needs the new schema")

        self.assertEqual(self.wake_counts(), baseline, "an in-place edit must not send mail or spend relay budget")
        self.assertEqual(self.row("head")["state"], "ready")
        self.assertEqual(self.row("down")["state"], "waiting")
        kinds = [k for k, _ in self.events("head")]
        self.assertEqual(kinds, ["add"] + ["edit"] * 6)
        self.assertNotIn("progress", kinds)

    def test_edit_event_is_not_a_start_or_progress_signal(self) -> None:
        self.sync("add", "my-api", "Not started", "--id", "ns", "--no-wake")
        self.sync("update", "ns", "--append-note", "more scope")
        kind, evidence = self.events("ns")[-1]
        self.assertEqual(kind, "edit")
        self.assertTrue(evidence.startswith("edit[ready] | +note: more scope"), evidence)
        for group in (metrics.STARTED_KINDS, metrics.PROGRESS_KINDS, metrics.CLOSED_KINDS, metrics.STATE_KINDS, metrics.ACTIVE_OPEN, metrics.ACTIVE_CLOSE):
            self.assertNotIn(kind, group)

    def test_append_note_accumulates_and_never_overwrites(self) -> None:
        self.sync("add", "my-api", "Notes", "--id", "n1", "--note", "alpha", "--no-wake")
        self.sync("update", "n1", "--append-note", "beta")
        res = self.sync("update", "n1", "--append-note", "  gamma  ")
        self.assertEqual(res["last_action"], f"alpha{SEP}beta{SEP}gamma")
        self.assertEqual(self.row("n1")["last_action"], f"alpha{SEP}beta{SEP}gamma")

    def test_append_note_refuses_to_truncate_history(self) -> None:
        self.sync("add", "my-api", "Long notes", "--id", "n2", "--note", "a" * 3990, "--no-wake")
        before = self.row("n2")
        res = self.sync("update", "n2", "--append-note", "b" * 50, expect=2)
        self.assertIn("exceed", res["error"])
        self.assertEqual(self.row("n2"), before, "a refused append must leave the row untouched")

    def test_note_and_append_note_together_are_rejected(self) -> None:
        self.sync("add", "my-api", "Either or", "--id", "n3", "--note", "keep", "--no-wake")
        before = self.row("n3")
        res = self.sync("update", "n3", "--note", "replace", "--append-note", "add", expect=2)
        self.assertIn("not allowed with argument", res["raw"])
        self.assertEqual(self.row("n3"), before)

    def test_empty_edits_are_rejected(self) -> None:
        self.sync("add", "my-api", "Nothing to do", "--id", "e1", "--no-wake")
        before = self.row("e1")
        self.assertIn("nothing to update", self.sync("update", "e1", expect=2)["error"])
        self.assertIn("--title must be non-empty", self.sync("update", "e1", "--title", "   ", expect=2)["error"])
        self.assertIn("--append-note must be non-empty", self.sync("update", "e1", "--append-note", " ", expect=2)["error"])
        self.assertIn("task not found", self.sync("update", "missing", "--title", "x", expect=2)["error"])
        self.assertEqual(self.row("e1"), before)

    def test_secret_in_title_or_appended_note_is_refused(self) -> None:
        self.sync("add", "my-api", "Clean", "--id", "s1", "--no-wake")
        before = self.row("s1")
        leak = "token " + "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
        self.sync("update", "s1", "--title", leak, expect=2)
        self.sync("update", "s1", "--append-note", leak, expect=2)
        self.assertEqual(self.row("s1"), before)

    def test_in_place_edit_of_running_and_closed_tasks_keeps_them_as_they_are(self) -> None:
        self.sync("add", "my-api", "Active", "--id", "r1", "--state", "running", "--no-wake")
        self.sync("update", "r1", "--append-note", "found an edge case")
        self.assertEqual((self.row("r1")["state"], self.row("r1")["runner"]), ("running", "active"))

        self.sync("add", "my-api", "Child", "--id", "c1", "--state", "waiting", "--after", "r1", "--no-wake")
        self.sync("update", "r1", "done", "--sha", "feedbeef", "--no-wake")
        closed_before = self.row("r1")
        events_before = len(self.events("r1"))
        res = self.sync("update", "r1", "--append-note", "postmortem link added")
        closed_after = self.row("r1")
        self.assertEqual(closed_after["state"], "closed")
        self.assertEqual(closed_after["last_at"], closed_before["last_at"])
        self.assertNotIn("unlocked_relays", res, "editing a closed task must not re-run the close side effects")
        self.assertEqual([k for k, _ in self.events("r1")][events_before:], ["edit"])
        self.assertEqual(self.row("c1")["state"], "waiting", "--no-wake close left the child parked; the edit must not move it")

    def test_stored_state_outside_the_cli_vocabulary_survives_an_edit(self) -> None:
        self.sync("add", "my-api", "Claimed elsewhere", "--id", "k1", "--no-wake")
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.execute("UPDATE task SET state = 'claiming' WHERE id = 'k1'")
            conn.commit()
        res = self.sync("update", "k1", "--title", "Claimed, retitled")
        self.assertEqual(res["state"], "claiming")
        self.assertEqual(self.row("k1")["state"], "claiming")


class UiRefreshSignalTests(_SyncSandbox):
    """The Web UI refetches its task list when the content revision moves (SSE `changed`, `/api/tasks` cache)."""

    def revisions(self) -> tuple[str, str]:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            return ui_events.data_rev(conn), ui_events.sense_rev(conn)

    def test_each_in_place_edit_moves_the_content_revision_and_never_the_heartbeat_revision(self) -> None:
        self.sync("add", "my-api", "Original title", "--id", "T1", "--no-wake")
        seen = [self.revisions()]
        for edit in (("--title", "Sharper title"), ("--append-note", "one more requirement"), ("--next", "wait for the design")):
            self.sync("update", "T1", *edit)
            seen.append(self.revisions())
        content = [rev[0] for rev in seen]
        self.assertEqual(len(set(content)), len(content), "every edit must be visible to open pages")
        self.assertEqual({rev[1] for rev in seen}, {seen[0][1]}, "an edit is not a heartbeat")

    def test_closing_and_reopening_move_the_content_revision(self) -> None:
        self.sync("add", "my-api", "Parent", "--id", "P1", "--no-wake")
        opened = self.revisions()[0]
        self.sync("update", "P1", "done", "--sha", "abc1234", "--no-wake")
        closed = self.revisions()[0]
        self.sync("update", "P1", "running", "--no-wake")
        reopened = self.revisions()[0]
        self.assertEqual(len({opened, closed, reopened}), 3)


class ExplicitStateCompatTests(_SyncSandbox):
    def test_seven_stage_walk_is_unchanged(self) -> None:
        self.sync("add", "my-api", "Walk", "--id", "w1", "--state", "dispatch", "--no-wake")
        expected = [
            ("spec", "running", "active", "spec"),
            ("dev", "running", "active", "dev"),
            ("test", "running", "active", "test"),
            ("review", "review", "active", "review"),
            ("deploy", "running", "active", "deploy"),
            ("done", "closed", "idle", "done"),
        ]
        for cli_state, stored, runner, stage in expected:
            res = self.sync("update", "w1", cli_state, "--no-wake")
            row = self.row("w1")
            self.assertNotIn("in_place", res)
            self.assertEqual((res["state"], row["state"], row["runner"], res["stage"]), (stored, stored, runner, stage))
            self.assertEqual(res["auto_relay"], {"dispatched": False, "skip_reason": "no_wake"})
        self.assertEqual(self.row("w1")["next_action"], "Done")
        self.assertEqual(self.row("w1")["last_action"], "tt sync -> closed")
        kinds = [k for k, _ in self.events("w1")]
        self.assertEqual(kinds, ["add", "progress", "progress", "progress", "progress", "progress", "closed"])

    def test_explicit_state_still_bumps_clocks_clears_wait_and_relays(self) -> None:
        self.sync("add", "my-api", "Held", "--id", "h1", "--state", "waiting", "--no-wake")
        self.sync("update", "h1", "waiting", "--wait-for", "human", "--no-wake")
        self.age("h1", last_at=1_700_000_000, check_at=1_700_086_400)
        res = self.sync("update", "h1", "ready", "--note", "unblocked")
        row = self.row("h1")
        self.assertEqual(row["state"], "ready")
        self.assertIsNone(row["wait_for"])
        self.assertGreater(row["last_at"], 1_700_000_000)
        self.assertEqual(row["last_action"], "unblocked")
        self.assertTrue(res["auto_relay"]["dispatched"])
        self.assertEqual(res["auto_relay"]["reason"], "new_ready")

    def test_explicit_state_combines_with_title_and_append_note(self) -> None:
        self.sync("add", "my-api", "Combo", "--id", "x1", "--note", "kickoff", "--no-wake")
        res = self.sync("update", "x1", "review", "--pr", "9", "--title", "Combo (PR open)", "--append-note", "PR opened", "--no-wake")
        row = self.row("x1")
        self.assertEqual(res["state"], "review")
        self.assertEqual(row["title"], "Combo (PR open)")
        self.assertEqual(row["last_action"], f"kickoff{SEP}PR opened")
        self.assertEqual(self.events("x1")[-1][0], "progress")

    def test_state_is_accepted_before_or_after_the_options(self) -> None:
        """`update <id> --note x running` parsed before the state became optional and must keep parsing."""
        self.sync("add", "my-api", "Ordering", "--id", "o1", "--no-wake")
        for argv, want in (
            (("update", "o1", "--note", "x", "running", "--no-wake"), "running"),
            (("update", "o1", "--no-wake", "--note", "y", "review"), "review"),
            (("update", "--no-wake", "o1", "waiting", "--wait-for", "z"), "waiting"),
            (("update", "o1", "running", "--note", "back", "--no-wake"), "running"),
        ):
            with self.subTest(argv=argv):
                res = self.sync(*argv)
                self.assertEqual(res["state"], want)
                self.assertNotIn("in_place", res)
        self.sync("update", "o1", "running", "bogus-extra", expect=2)
        self.sync("update", "o1", "--note", "x", "not-a-state", expect=2)

    def test_ordering_through_the_real_entry_point_on_this_interpreter(self) -> None:
        env = dict(os.environ, TT_MAIL_SKIP_WAKE="1")
        base = [sys.executable, str(BIN_TT), "sync", "--db", str(self.tasks_db), "--hub-db", str(self.hub_db), "--config", str(EXAMPLE_TOML)]

        def run(*args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run([*base, *args], capture_output=True, text=True, timeout=30, env=env, check=False)

        self.assertEqual(run("add", "my-api", "Entry", "--id", "p1", "--no-wake").returncode, 0)
        after_opts = run("update", "p1", "--note", "x", "running", "--no-wake")
        self.assertEqual(after_opts.returncode, 0, after_opts.stderr)
        self.assertEqual(json.loads(after_opts.stdout)["state"], "running")
        in_place = run("update", "p1", "--title", "Entry v2", "--append-note", "more")
        self.assertEqual(in_place.returncode, 0, in_place.stderr)
        self.assertEqual(json.loads(in_place.stdout)["state"], "running")
        help_text = run("update", "--help").stdout
        for needle in ("--title", "--append-note", "in-place", "[state]" if "[state]" in help_text else "state"):
            self.assertIn(needle, help_text)


class CloseBookkeepingTests(_SyncSandbox):
    def milestones(self, task_id: str) -> list[tuple[str, str]]:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            return [tuple(r) for r in conn.execute("SELECT name, scope FROM milestone WHERE task_id = ? ORDER BY scope", (task_id,))]

    def unmet_dep_edges(self, child: str) -> list[str]:
        """Parents the Web UI / core ledger still count as unmet (the milestone-based reading)."""
        with sqlite3.connect(str(self.tasks_db)) as conn:
            return [
                r[0]
                for r in conn.execute(
                    """SELECT d.parent FROM dep d WHERE d.child = ? AND NOT EXISTS (
                         SELECT 1 FROM milestone m WHERE m.task_id = d.parent AND m.name = d.needs AND m.scope = d.scope)""",
                    (child,),
                )
            ]

    def test_close_writes_the_done_milestone_dep_edges_wait_on(self) -> None:
        self.sync("add", "my-api", "Parent", "--id", "m-parent", "--state", "running", "--no-wake")
        self.sync("add", "my-api", "Child", "--id", "m-child", "--state", "waiting", "--after", "m-parent", "--no-wake")
        self.assertEqual(self.unmet_dep_edges("m-child"), ["m-parent"])

        self.sync("update", "m-parent", "done", "--sha", "abc1234")

        self.assertEqual(self.milestones("m-parent"), [("DONE", "tt-sync")])
        self.assertEqual(self.unmet_dep_edges("m-child"), [], "a closed parent must not stay an unmet edge in the ledger")
        self.assertEqual(self.row("m-child")["state"], "ready")

    def test_reopening_a_closed_task_takes_the_milestone_back(self) -> None:
        self.sync("add", "my-api", "Parent", "--id", "re-parent", "--state", "running", "--no-wake")
        self.sync("add", "my-api", "Child", "--id", "re-child", "--state", "waiting", "--after", "re-parent", "--no-wake")
        self.sync("update", "re-parent", "done", "--no-wake")
        self.assertEqual(self.unmet_dep_edges("re-child"), [])
        self.sync("update", "re-parent", "running", "--note", "reopened", "--no-wake")
        self.assertEqual(self.milestones("re-parent"), [])
        self.assertEqual(self.unmet_dep_edges("re-child"), ["re-parent"])

    def test_archive_stale_and_add_as_closed_write_the_milestone(self) -> None:
        self.sync("add", "my-api", "Old", "--id", "old-1", "--no-wake")
        self.age("old-1", last_at=1_600_000_000, check_at=1_600_086_400)
        self.sync("archive-stale", "--older-than-hours", "1")
        self.assertEqual(self.row("old-1")["state"], "closed")
        self.assertEqual(self.milestones("old-1"), [("DONE", "tt-sync")])
        self.sync("add", "my-api", "Backfilled", "--id", "bf-1", "--state", "done", "--no-wake")
        self.assertEqual(self.milestones("bf-1"), [("DONE", "tt-sync")])

    def test_close_drops_transient_live_keys(self) -> None:
        self.sync("add", "my-api", "Sensed", "--id", "lv-1", "--state", "running", "--no-wake")
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.execute("UPDATE task SET handoff_ref = handoff_ref || '|live_state=live|live_worker=wt-1|live_stage=dev' WHERE id = 'lv-1'")
            conn.commit()
        res = self.sync("update", "lv-1", "done", "--no-wake")
        for key in ("live_state", "live_worker", "live_stage"):
            self.assertNotIn(key, res["meta"])


class SplitTests(_SyncSandbox):
    def children_of(self, parent: str) -> list[dict]:
        with sqlite3.connect(str(self.tasks_db)) as conn:
            conn.row_factory = sqlite3.Row
            rows = [dict(r) for r in conn.execute("SELECT * FROM task ORDER BY sort_key, rowid")]
        return [r for r in rows if hub_store.parse_meta(r["handoff_ref"]).get("parent") == parent]

    def test_chain_split_creates_ordered_children_and_parks_the_parent(self) -> None:
        self.sync("add", "api", "Spec the feature", "--id", "sp-1", "--state", "spec", "--complexity", "C2", "--item", "42", "--contract", "active/my-api/sp-1.md", "--no-wake")
        res = self.sync("split", "sp-1", "PR-1 schema", "PR-2 API", "PR-3 UI", "--no-wake")

        self.assertEqual((res["mode"], res["created_count"], res["reused_count"]), ("chain", 3, 0))
        ids = [c["id"] for c in res["children"]]
        self.assertEqual([c["after"] for c in res["children"]], [[], [ids[0]], [ids[1]]])
        kids = self.children_of("sp-1")
        self.assertEqual([k["title"] for k in kids], ["PR-1 schema", "PR-2 API", "PR-3 UI"])
        for kid in kids:
            meta = hub_store.parse_meta(kid["handoff_ref"])
            self.assertEqual((kid["state"], kid["project"], kid["segment"]), ("ready", "my-api", "dev"))
            self.assertEqual((meta["complexity"], meta["item"], meta["contract"], meta["stage"]), ("C2", "42", "active/my-api/sp-1.md", "dev"))
        parent = self.row("sp-1")
        self.assertEqual((parent["state"], parent["wait_for"]), ("waiting", "child tasks in progress (3)"))
        with sqlite3.connect(str(self.tasks_db)) as conn:
            deps = sorted(tuple(r) for r in conn.execute("SELECT child, parent FROM dep"))
        self.assertEqual(deps, sorted([(ids[1], ids[0]), (ids[2], ids[1])]))

    def test_rerun_is_idempotent_and_wakes_nobody_twice(self) -> None:
        self.sync("add", "my-api", "Parent", "--id", "sp-2", "--state", "spec", "--no-wake")
        first = self.sync("split", "sp-2", "one", "two")
        self.assertEqual(len(first["auto_relays"]), 1, "only the dependency-free head child is relayed")
        self.assertTrue(first["auto_relays"][0]["dispatched"])
        counts = self.wake_counts()
        parent_before = self.row("sp-2")

        again = self.sync("split", "sp-2", "one", "two")

        self.assertEqual((again["created_count"], again["reused_count"], again["auto_relays"]), (0, 2, []))
        self.assertEqual([c["id"] for c in again["children"]], [c["id"] for c in first["children"]])
        self.assertEqual(self.wake_counts(), counts)
        self.assertEqual(self.row("sp-2"), parent_before, "an identical re-run must not touch the parent")
        self.assertEqual(len(self.children_of("sp-2")), 2)

    def test_parallel_split_and_rejections(self) -> None:
        self.sync("add", "my-api", "Parent", "--id", "sp-3", "--state", "spec", "--no-wake")
        res = self.sync("split", "sp-3", "a", "b", "--parallel", "--parent-state", "running", "--no-wake")
        self.assertEqual([c["after"] for c in res["children"]], [[], []])
        self.assertEqual(self.row("sp-3")["state"], "running")
        self.assertIn("duplicate child title", self.sync("split", "sp-3", "x", "x", expect=2)["error"])
        self.assertIn("parent task not found", self.sync("split", "nope", "x", expect=2)["error"])

    def test_parent_auto_closes_when_the_last_child_is_done(self) -> None:
        self.sync("add", "my-api", "Parent", "--id", "sp-4", "--state", "spec", "--no-wake")
        self.sync("add", "my-api", "After the whole feature", "--id", "sp-4-next", "--state", "waiting", "--after", "sp-4", "--no-wake")
        kids = [c["id"] for c in self.sync("split", "sp-4", "first", "second", "--no-wake")["children"]]

        first_done = self.sync("update", kids[0], "done", "--no-wake")
        self.assertNotIn("auto_closed_parent", first_done)
        self.assertEqual(self.row("sp-4")["state"], "waiting")

        last_done = self.sync("update", kids[1], "done", "--sha", "cafe1234")
        self.assertEqual(last_done["auto_closed_parent"], "sp-4")
        parent = self.row("sp-4")
        self.assertEqual((parent["state"], parent["wait_for"]), ("closed", None))
        unlocked = {u["task_id"]: u for u in last_done["unlocked_relays"]}
        self.assertTrue(unlocked["sp-4-next"]["promoted"], "closing the parent unlocks what waited on the whole feature")
        self.assertEqual(self.row("sp-4-next")["state"], "ready")


if __name__ == "__main__":
    unittest.main()
