"""Wake-up sender for callers without a runner session, and the per-episode stall-nudge cap."""

from __future__ import annotations

import dataclasses
import importlib
import json
import os
import sqlite3
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
store = importlib.import_module("tt.hub.store")

SESSION_VAR = "FAKE_RUNNER_SESSION_ID"
END = "--END--"

# A stand-in runner CLI. It logs every call (one argument per line, then an end marker) and answers
# like a runner that resolves the sender from the calling session:
#   needs_sender  refuses a call without --from   (a scheduler: no session to take the sender from)
#   session       refuses a call with --from      (an agent session: the sender is already fixed)
#   down          refuses everything with an unrelated error
#   strict        refuses both ways
RUNNER_STUB = """#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a" >> "$FAKE_RUNNER_LOG"; done
printf '%s\\n' "--END--" >> "$FAKE_RUNNER_LOG"
has_from=0
for a in "$@"; do [ "$a" = "--from" ] && has_from=1; done
case "$FAKE_RUNNER_MODE" in
  needs_sender) [ "$has_from" = 1 ] && exit 0; echo "sender_required: no active session" >&2; exit 1 ;;
  session) [ "$has_from" = 0 ] && exit 0; echo "sender_not_allowed: session already has a sender" >&2; exit 1 ;;
  strict) [ "$has_from" = 1 ] && { echo "sender_not_allowed" >&2; exit 1; }; echo "sender_required" >&2; exit 1 ;;
  *) echo "runner unreachable" >&2; exit 1 ;;
esac
"""


class RunnerHarness(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-wake-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmp_path = Path(self.tmp.name)
        self.hub_db = self.tmp_path / "hub.sqlite3"
        self.log = self.tmp_path / "runner.log"
        self.runner = self.tmp_path / "fake-runner"
        self.runner.write_text(RUNNER_STUB, encoding="utf-8")
        os.chmod(self.runner, stat.S_IRWXU)
        self.base_cfg = cfg_mod.load_config(EXAMPLE_TOML)

    def cfg(self, **changes: object):
        return dataclasses.replace(self.base_cfg, **changes)

    def env(self, mode: str, *, in_session: bool = False):
        values = {
            "TT_RUNNER_CLI": str(self.runner),
            "FAKE_RUNNER_LOG": str(self.log),
            "FAKE_RUNNER_MODE": mode,
        }
        if in_session:
            values[SESSION_VAR] = "session-under-test"
        patcher = mock.patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("TT_MAIL_SKIP_WAKE", "TT_RUNNER_SENDER") + (() if in_session else (SESSION_VAR,)):
            os.environ.pop(name, None)

    def calls(self) -> list[list[str]]:
        if not self.log.exists():
            return []
        out: list[list[str]] = []
        cur: list[str] = []
        for line in self.log.read_text(encoding="utf-8").splitlines():
            if line == END:
                out.append(cur)
                cur = []
            else:
                cur.append(line)
        return out


class ConfigKeyTests(unittest.TestCase):
    def test_defaults_keep_the_plain_call_and_cap_at_two(self) -> None:
        cfg = cfg_mod.load_config(EXAMPLE_TOML)
        self.assertEqual((cfg.sense.max_nudges, cfg.sense.stop_after_escalation), (2, True))
        self.assertEqual((cfg.runner_sender, cfg.runner_identity_env, cfg.runner_sender_retry_markers), ("sys:tt", (), ()))
        with tempfile.TemporaryDirectory() as tmp:
            missing = cfg_mod.load_config(Path(tmp) / "none.toml")
        self.assertEqual((missing.sense.max_nudges, missing.sense.stop_after_escalation), (2, True))
        self.assertEqual((missing.runner_sender, missing.runner_identity_env), ("sys:tt", ()))

    def test_keys_load_from_toml_json_and_env(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            toml_path = Path(tmp) / "factory.toml"
            toml_path.write_text(
                "[defaults]\n"
                'runner_sender = "sys:factory"\n'
                f'runner_identity_env = ["{SESSION_VAR}", "OTHER_SESSION_TOKEN"]\n'
                'runner_sender_retry_markers = ["sender_required", "sender_not_allowed"]\n'
                "[sense]\n"
                "max_nudges = 0\n"
                "stop_after_escalation = false\n",
                encoding="utf-8",
            )
            cfg = cfg_mod.load_config(toml_path)
            self.assertEqual(cfg.runner_sender, "sys:factory")
            self.assertEqual(cfg.runner_identity_env, (SESSION_VAR, "OTHER_SESSION_TOKEN"))
            self.assertEqual(cfg.runner_sender_retry_markers, ("sender_required", "sender_not_allowed"))
            self.assertEqual((cfg.sense.max_nudges, cfg.sense.stop_after_escalation), (0, False))
            with mock.patch.dict(os.environ, {"TT_RUNNER_SENDER": "notify:cron"}):
                self.assertEqual(cfg_mod.load_config(toml_path).runner_sender, "notify:cron")

            json_path = Path(tmp) / "factory.json"
            json_path.write_text(json.dumps({"sense": {"max_nudges": 5, "stop_after_escalation": "nonsense"}}), encoding="utf-8")
            from_json = cfg_mod.load_config(json_path)
            # An unusable value falls back to the safe default instead of silently disabling the cap
            self.assertEqual((from_json.sense.max_nudges, from_json.sense.stop_after_escalation), (5, True))
            json_path.write_text(json.dumps({"sense": {"max_nudges": -3}}), encoding="utf-8")
            self.assertEqual(cfg_mod.load_config(json_path).sense.max_nudges, 0)


class RunnerWakeSenderTests(RunnerHarness):
    def deliver(self, cfg, *, from_agent: str | None = "sys:tt-sense") -> tuple[str, str | None, bool]:
        return store.deliver_runner_handoff(
            to_agent="bot:Lead", subject="stall alert", body="please look", config=cfg, from_agent=from_agent
        )

    def test_unconfigured_detection_sends_the_plain_command(self) -> None:
        self.env("session")
        self.assertIsNone(store.has_runner_identity(config=self.base_cfg))
        self.assertEqual(self.deliver(self.base_cfg), ("delivered", None, True))
        self.assertEqual(
            self.calls(),
            [["orchestration", "send", "--to", "bot:Lead", "--type", "handoff", "--subject", "stall alert", "--body", "please look"]],
        )

    def test_no_session_names_a_system_sender_and_a_session_never_does(self) -> None:
        cfg = self.cfg(runner_identity_env=(SESSION_VAR,))
        self.env("needs_sender")
        self.assertIs(store.has_runner_identity(config=cfg), False)
        # A system-written mail keeps its own name; --from is appended last
        self.assertEqual(self.deliver(cfg, from_agent="sys:tt-sense"), ("delivered", None, True))
        # A bot or person is never impersonated: the configured system sender is used instead
        self.assertEqual(self.deliver(cfg, from_agent="bot:ApiLead"), ("delivered", None, True))
        self.assertEqual(self.deliver(cfg, from_agent=None), ("delivered", None, True))
        self.assertEqual(self.deliver(self.cfg(runner_identity_env=(SESSION_VAR,), runner_sender="sys:factory"), from_agent="x"), ("delivered", None, True))
        calls = self.calls()
        self.assertEqual([c[-2:] for c in calls], [["--from", "sys:tt-sense"], ["--from", "sys:tt"], ["--from", "sys:tt"], ["--from", "sys:factory"]])
        self.assertEqual(calls[0][:10], ["orchestration", "send", "--to", "bot:Lead", "--type", "handoff", "--subject", "stall alert", "--body", "please look"])

        self.log.unlink()
        self.env("session", in_session=True)
        self.assertIs(store.has_runner_identity(config=cfg), True)
        self.assertEqual(self.deliver(cfg), ("delivered", None, True))
        self.assertEqual(len(self.calls()), 1)
        self.assertNotIn("--from", self.calls()[0])

    def test_a_non_system_fallback_sender_is_never_used(self) -> None:
        cfg = self.cfg(runner_identity_env=(SESSION_VAR,), runner_sender="bot:Lead")
        self.env("needs_sender")
        self.assertEqual(store.runner_system_sender("bot:ApiLead", config=cfg), "")
        state, err, attempted = self.deliver(cfg, from_agent="bot:ApiLead")
        self.assertEqual((state, attempted), ("offline_queued", True))
        self.assertIn("sender_required", err or "")
        self.assertNotIn("--from", self.calls()[0])

    def test_marker_retry_covers_wrong_detection_in_both_directions_exactly_once(self) -> None:
        markers = ("sender_required", "sender_not_allowed")
        # Detection not configured, runner wants a sender -> retried once with --from
        self.env("needs_sender")
        self.assertEqual(self.deliver(self.cfg(runner_sender_retry_markers=markers)), ("delivered", None, True))
        self.assertEqual([("--from" in c) for c in self.calls()], [False, True])

        # Detection says "no session" but the runner already has one -> retried once without --from
        self.log.unlink()
        self.env("session")
        cfg = self.cfg(runner_identity_env=(SESSION_VAR,), runner_sender_retry_markers=markers)
        self.assertEqual(self.deliver(cfg), ("delivered", None, True))
        self.assertEqual([("--from" in c) for c in self.calls()], [True, False])

        # Refused both ways: two calls, never a third, and both errors are kept
        self.log.unlink()
        self.env("strict")
        state, err, attempted = self.deliver(cfg)
        self.assertEqual((state, attempted, len(self.calls())), ("offline_queued", True, 2))
        self.assertEqual(err, "sender_required (first attempt: sender_not_allowed)")

    def test_unrelated_failure_is_not_retried_and_skip_flag_calls_nothing(self) -> None:
        cfg = self.cfg(runner_identity_env=(SESSION_VAR,), runner_sender_retry_markers=("sender_required", "sender_not_allowed"))
        self.env("down")
        self.assertEqual(self.deliver(cfg), ("offline_queued", "runner unreachable", True))
        self.assertEqual(len(self.calls()), 1)
        # Without markers configured a sender error is reported as it is, in one call
        self.log.unlink()
        self.env("session")
        state, err, _ = self.deliver(self.cfg(runner_identity_env=(SESSION_VAR,)))
        self.assertEqual((state, len(self.calls())), ("offline_queued", 1))
        self.assertIn("sender_not_allowed", err or "")

        # The skip flag and dry-run never reach the runner at all
        self.log.unlink()
        with mock.patch.dict(os.environ, {"TT_MAIL_SKIP_WAKE": "1"}):
            self.assertEqual(self.deliver(cfg), ("skipped", "wake disabled via env", False))
        self.assertEqual(store.deliver_runner_handoff(to_agent="bot:Lead", subject="s", body="b", dry_run=True, config=cfg)[0], "dry_run")
        self.assertEqual(self.calls(), [])

    def test_mail_send_and_offline_flush_pass_the_mail_sender(self) -> None:
        cfg = self.cfg(runner_identity_env=(SESSION_VAR,))
        self.env("needs_sender")
        sent = store.mail_send(
            self.hub_db, from_agent="sys:tt-sense", to_agent="bot:ApiLead", subject="stall alert", body="look", wake=True, config=cfg
        )["mail"]
        self.assertEqual((sent["delivery_state"], sent["delivery_attempts"]), ("delivered", 1))
        self.assertEqual(self.calls()[0][-2:], ["--from", "sys:tt-sense"])

        # A mail queued while the runner was refusing senderless calls is delivered on the next flush
        with store.connect_hub(self.hub_db, config=cfg) as conn:
            conn.execute(
                """
                INSERT INTO mailbox (id, from_agent, to_agent, subject, body, thread_ref, status, delivery_state,
                                     delivery_attempts, last_delivery_error, created_at)
                VALUES ('m-queued', 'bot:ApiLead', 'bot:WebLead', 'handoff', 'body', 'm-queued', 'pending',
                        'offline_queued', 4, 'sender_required: no active session', 1800000000)
                """
            )
            conn.commit()
        res = store.mail_flush_offline(self.hub_db, config=cfg)
        self.assertEqual((res["delivered"], res["still_offline"]), (1, 0))
        self.assertEqual(self.calls()[-1][-2:], ["--from", "sys:tt"])
        with sqlite3.connect(self.hub_db) as conn:
            row = conn.execute("SELECT delivery_state, delivery_attempts, last_delivery_error FROM mailbox WHERE id = 'm-queued'").fetchone()
        self.assertEqual(tuple(row), ("delivered", 5, None))


class NudgeCapTests(RunnerHarness):
    COOLDOWN = 1800

    def nudge(self, now: int, **kw: object) -> dict:
        return store.check_and_record_auto_dispatch(
            self.hub_db, project="my-api", task_id="api-stalled", reason="no_active_worker", now=now,
            cooldown_sec=self.COOLDOWN, config=self.base_cfg, **kw,
        )

    def rows(self) -> tuple[int, tuple | None]:
        with sqlite3.connect(self.hub_db) as conn:
            logged = conn.execute("SELECT COUNT(*) FROM auto_dispatch_log").fetchone()[0]
            cd = conn.execute("SELECT last_nudged_at, nudge_count, escalated_gg FROM nudge_cooldown WHERE nudge_key = 'api-stalled:no_active_worker'").fetchone()
        return logged, (tuple(cd) if cd else None)

    def test_two_nudges_then_capped_until_the_episode_is_reset(self) -> None:
        t0 = 1_800_000_000
        cap = {"max_nudges": 2, "stop_after_escalation": True}
        self.assertEqual((self.nudge(t0, **cap)["allowed"], self.nudge(t0, **cap)["nudge_count"]), (True, 1))
        self.assertEqual(self.nudge(t0 + 60, **cap)["skip_reason"], "cooldown")
        second = self.nudge(t0 + self.COOLDOWN, **cap)
        self.assertEqual((second["allowed"], second["nudge_count"], second["escalated"]), (True, 2, 0))
        before = self.rows()
        self.assertEqual(before, (2, (t0 + self.COOLDOWN, 2, 0)))

        # From here on every cooldown window is refused and nothing is written, for as long as it stays stalled
        for i in range(2, 50):
            res = self.nudge(t0 + i * self.COOLDOWN, **cap)
            self.assertEqual((res["allowed"], res["skip_reason"], res["nudge_count"]), (False, "escalated_capped", 2), i)
        self.assertEqual(self.rows(), before)
        self.assertEqual(self.nudge(t0 + 99 * self.COOLDOWN, dry_run=True, **cap)["skip_reason"], "escalated_capped")

        # The task recovers (the caller deletes the key): a new episode starts at nudge #1
        with store.connect_hub(self.hub_db, config=self.base_cfg) as conn:
            conn.execute("DELETE FROM nudge_cooldown WHERE nudge_key = 'api-stalled:no_active_worker'")
            conn.commit()
        fresh = self.nudge(t0 + 100 * self.COOLDOWN, **cap)
        self.assertEqual((fresh["allowed"], fresh["nudge_count"]), (True, 1))

    def test_escalation_flag_and_count_cap_work_independently(self) -> None:
        t0 = 1_800_000_000
        self.assertTrue(self.nudge(t0, max_nudges=5, stop_after_escalation=True)["allowed"])
        with store.connect_hub(self.hub_db, config=self.base_cfg) as conn:
            conn.execute("UPDATE nudge_cooldown SET escalated_gg = 1")
            conn.commit()
        # Escalated after one nudge: stop even though the count cap is far away
        capped = self.nudge(t0 + self.COOLDOWN, max_nudges=5, stop_after_escalation=True)
        self.assertEqual((capped["skip_reason"], capped["nudge_count"], capped["escalated"]), ("escalated_capped", 1, 1))
        # Without stop_after_escalation only the count decides
        self.assertTrue(self.nudge(t0 + self.COOLDOWN, max_nudges=2, stop_after_escalation=False)["allowed"])
        self.assertEqual(self.nudge(t0 + 2 * self.COOLDOWN, max_nudges=2, stop_after_escalation=False)["skip_reason"], "escalated_capped")

    def test_no_cap_arguments_keep_the_previous_unbounded_behaviour(self) -> None:
        t0 = 1_800_000_000
        for i in range(6):
            res = self.nudge(t0 + i * self.COOLDOWN)
            self.assertEqual((res["allowed"], res["nudge_count"]), (True, i + 1))
        # max_nudges = 0 means "no count cap", not "never nudge"
        self.assertTrue(self.nudge(t0 + 6 * self.COOLDOWN, max_nudges=0)["allowed"])
        self.assertEqual(self.rows()[1], (t0 + 6 * self.COOLDOWN, 7, 0))

    def test_capped_task_does_not_spend_the_burst_budget(self) -> None:
        t0 = 1_800_000_000
        cap = {"max_nudges": 1, "stop_after_escalation": True, "burst_limit": 1}
        self.assertTrue(self.nudge(t0, **cap)["allowed"])
        self.assertEqual(self.nudge(t0 + self.COOLDOWN, **cap)["skip_reason"], "escalated_capped")
        other = store.check_and_record_auto_dispatch(
            self.hub_db, project="my-api", task_id="api-other", reason="no_active_worker", now=t0 + self.COOLDOWN,
            cooldown_sec=self.COOLDOWN, burst_limit=1, config=self.base_cfg, max_nudges=1, stop_after_escalation=True,
        )
        self.assertTrue(other["allowed"])


if __name__ == "__main__":
    unittest.main()
