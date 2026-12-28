"""Offline delivery retries, wake-skip telemetry, the selectable policy matcher and hub sync hygiene.

Everything runs against temporary databases and a stand-in runner script; the sync client talks to an
in-process hub service instead of the network.
"""

from __future__ import annotations

import contextlib
import dataclasses
import importlib
import os
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlparse

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_DIR = REPO_ROOT / "src"
EXAMPLE_TOML = REPO_ROOT / "examples" / "factory.toml.example"

if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

cfg_mod = importlib.import_module("tt.config")
store = importlib.import_module("tt.hub.store")
hubd = importlib.import_module("tt.hub.hubd")
sync_client = importlib.import_module("tt.hub.sync_client")
sre_events = importlib.import_module("tt.hub.sre_events")

# Succeeds only while FAKE_RUNNER_MODE=ok; every call is counted in FAKE_RUNNER_LOG
RUNNER_STUB = """#!/bin/sh
echo call >> "$FAKE_RUNNER_LOG"
[ "$FAKE_RUNNER_MODE" = ok ] && exit 0
echo "runner unreachable" >&2
exit 1
"""


@contextlib.contextmanager
def raw_http_server(reply: bytes):
    """A loopback server that answers every connection with `reply` verbatim, then hangs up."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(4)

    def serve() -> None:
        while True:
            try:
                conn, _addr = listener.accept()
            except OSError:
                return
            with conn:
                try:
                    conn.settimeout(2.0)
                    conn.recv(65536)
                    conn.sendall(reply)
                except OSError:
                    pass

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{listener.getsockname()[1]}"
    finally:
        listener.close()


# The header promises 5000 bytes, 9 arrive, then the peer hangs up (a hub restarted mid-reply)
TRUNCATED_REPLY = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n" + b'{"ok": tr'
NOT_JSON_REPLY = b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 14\r\nConnection: close\r\n\r\n<html>captive!"
JSON_LIST_REPLY = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n[]"


class HttpTransportTests(unittest.TestCase):
    """Whatever a peer sends back, the transport raises one RuntimeError (callers report it, none crash)."""

    def failure(self, reply: bytes) -> str:
        with raw_http_server(reply) as url, self.assertRaises(RuntimeError) as caught:
            sync_client._http_json(f"{url}/api/sync/pull?since=0", "secret", timeout=3.0)
        return str(caught.exception)

    def test_a_reply_cut_off_mid_body_is_one_clear_error(self) -> None:
        message = self.failure(TRUNCATED_REPLY)
        self.assertIn("Bad response", message)
        self.assertIn("IncompleteRead", message)

    def test_a_body_that_is_not_a_json_object_is_one_clear_error(self) -> None:
        self.assertIn("Bad response", self.failure(NOT_JSON_REPLY))
        self.assertIn("expected a JSON object", self.failure(JSON_LIST_REPLY))


class _HubSandbox(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-hub-delivery-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.hub_db = self.root / "hub.sqlite3"
        self.log = self.root / "runner.log"
        runner = self.root / "fake-runner"
        runner.write_text(RUNNER_STUB, encoding="utf-8")
        os.chmod(runner, stat.S_IRWXU)
        patcher = mock.patch.dict(
            os.environ, {"TT_RUNNER_CLI": str(runner), "FAKE_RUNNER_LOG": str(self.log), "FAKE_RUNNER_MODE": "down"}
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("TT_MAIL_SKIP_WAKE", "TT_RUNNER_SENDER", "TT_HUB_URL", "TT_HUB_TOKEN", "TT_HUB_TOKEN_FILE", "TT_HUB_CLIENT_ENV"):
            os.environ.pop(name, None)
        aliases = mock.patch.dict(cfg_mod.ENV_ALIASES, clear=True)
        aliases.start()
        self.addCleanup(aliases.stop)
        self.cfg = cfg_mod.load_config(EXAMPLE_TOML)

    def runner_calls(self) -> int:
        return len(self.log.read_text(encoding="utf-8").splitlines()) if self.log.exists() else 0

    def rows(self, sql: str, params: tuple = (), db: Path | None = None) -> list[dict]:
        conn = sqlite3.connect(str(db or self.hub_db))
        conn.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in conn.execute(sql, params).fetchall()]
        finally:
            conn.close()

    def mail(self) -> dict:
        return self.rows("SELECT * FROM mailbox ORDER BY created_at, id")[0]

    def send(self, *, now: int = 1000, config=None, **kw) -> None:
        fields = {"from_agent": "bot:Planner", "to_agent": "bot:ApiLead", "subject": "handoff", "body": "please continue"}
        fields.update(kw)
        store.mail_send(self.hub_db, wake=True, now=now, config=config or self.cfg, **fields)


class OfflineRetryBackoffTests(_HubSandbox):
    def test_delay_doubles_from_thirty_seconds_up_to_the_cap(self) -> None:
        self.assertEqual([store.offline_retry_delay(n) for n in (0, 1, 2, 3, 4)], [30, 30, 60, 120, 240])
        self.assertEqual(store.offline_retry_delay(7), store.OFFLINE_RETRY_MAX_INTERVAL_SEC)
        self.assertEqual(store.offline_retry_delay(500), store.OFFLINE_RETRY_MAX_INTERVAL_SEC)

    def test_a_failed_retry_waits_its_backoff_before_the_runner_is_called_again(self) -> None:
        self.send(now=1000)
        self.assertEqual((self.mail()["delivery_state"], self.mail()["delivery_attempts"]), ("offline_queued", 1))
        self.assertEqual(self.runner_calls(), 1)

        first = store.mail_flush_offline(self.hub_db, now=1001, config=self.cfg)
        self.assertEqual((first["still_offline"], first["skipped_backoff"]), (1, 0))
        self.assertEqual((self.mail()["delivery_attempts"], self.mail()["next_retry_at"]), (2, 1001 + 60))
        self.assertEqual(self.runner_calls(), 2)

        for now in (1002, 1030, 1060):  # a periodic caller inside the window: no subprocess, no attempt used
            waiting = store.mail_flush_offline(self.hub_db, now=now, config=self.cfg)
            self.assertEqual((waiting["skipped_backoff"], waiting["still_offline"]), (1, 1))
            self.assertEqual(waiting["results"][0]["retry_in_sec"], 1061 - now)
        self.assertEqual((self.mail()["delivery_attempts"], self.runner_calls()), (2, 2))

        due = store.mail_flush_offline(self.hub_db, now=1061, config=self.cfg)
        self.assertEqual(due["skipped_backoff"], 0)
        self.assertEqual((self.mail()["delivery_attempts"], self.mail()["next_retry_at"]), (3, 1061 + 120))
        self.assertEqual(self.runner_calls(), 3)

    def test_dry_run_reports_what_waits_and_changes_nothing(self) -> None:
        self.send(now=1000)
        store.mail_flush_offline(self.hub_db, now=1001, config=self.cfg)
        before = self.mail()
        report = store.mail_flush_offline(self.hub_db, now=1002, dry_run=True, config=self.cfg)
        self.assertEqual((report["queued_count"], report["skipped_backoff"], report["would_retry"]), (1, 1, 0))
        self.assertEqual(self.mail(), before)

    def test_an_operator_flush_ignores_the_wait_and_recovery_clears_the_error(self) -> None:
        self.send(now=1000)
        store.mail_flush_offline(self.hub_db, now=1001, config=self.cfg)
        os.environ["FAKE_RUNNER_MODE"] = "ok"
        self.assertEqual(store.mail_flush_offline(self.hub_db, now=1002, config=self.cfg)["delivered"], 0)
        forced = store.mail_flush_offline(self.hub_db, now=1002, respect_backoff=False, config=self.cfg)
        self.assertEqual(forced["delivered"], 1)
        row = self.mail()
        self.assertEqual((row["delivery_state"], row["last_delivery_error"], row["status"]), ("delivered", None, "pending"))

    def test_delivered_state_carries_the_configured_runner_name(self) -> None:
        cfg = dataclasses.replace(self.cfg, runner_name="Fleet")
        os.environ["FAKE_RUNNER_MODE"] = "ok"
        self.send(now=1000, config=cfg)
        self.assertEqual(self.mail()["delivery_state"], "delivered_fleet")

    def test_the_attempt_cap_parks_a_mail_as_dead_letter_and_stops_retrying(self) -> None:
        self.send(now=1000)
        now = 1000
        for _ in range(2):
            now += 4000
            store.mail_flush_offline(self.hub_db, now=now, max_attempts=4, config=self.cfg)
        self.assertEqual((self.mail()["delivery_state"], self.mail()["delivery_attempts"]), ("offline_queued", 3))
        last = store.mail_flush_offline(self.hub_db, now=now + 4000, max_attempts=4, config=self.cfg)
        self.assertEqual(last["dead_lettered"], 1)
        row = self.mail()
        self.assertEqual((row["delivery_state"], row["delivery_attempts"], row["next_retry_at"]), (store.DEAD_LETTER_STATE, 4, 0))
        self.assertTrue(row["last_delivery_error"].startswith("dead_letter:max_attempts(4): "))
        self.assertEqual(row["status"], "pending")  # still in the recipient's inbox
        self.assertEqual([m["id"] for m in store.mail_inbox(self.hub_db, to_agent="bot:ApiLead", config=self.cfg)], [row["id"]])

        calls = self.runner_calls()
        os.environ["FAKE_RUNNER_MODE"] = "ok"
        again = store.mail_flush_offline(self.hub_db, now=now + 99999, respect_backoff=False, config=self.cfg)
        self.assertEqual((again["queued_count"], self.runner_calls()), (0, calls))

    def test_a_known_runner_outage_uses_up_no_attempt(self) -> None:
        self.send(now=1000)
        for now in range(2000, 2000 + 40 * 60, 60):
            res = store.mail_flush_offline(self.hub_db, now=now, runner_available=False, config=self.cfg)
            self.assertEqual((res["skipped_runner_unavailable"], res["dead_lettered"]), (1, 0))
        self.assertEqual((self.mail()["delivery_attempts"], self.runner_calls()), (1, 1))

    def test_a_host_already_known_offline_is_skipped_without_cost(self) -> None:
        cfg = dataclasses.replace(self.cfg, remote_host="build-box", bot_hosts={"bot:Deployer": "build-box"})
        self.send(now=1000, config=cfg, to_agent="bot:Deployer")
        attempts, calls = self.mail()["delivery_attempts"], self.runner_calls()
        res = store.mail_flush_offline(self.hub_db, now=5000, offline_hosts={"build-box"}, config=cfg)
        self.assertEqual((res["skipped_cached_offline"], res["still_offline"]), (1, 1))
        self.assertEqual((self.mail()["delivery_attempts"], self.runner_calls()), (attempts, calls))


class DispatchSkipTelemetryTests(_HubSandbox):
    def skip(self, task_id: str = "api-1", reason: str = "project_busy", **kw) -> dict:
        return {"task_id": task_id, "project": "my-api", "reason": reason, **kw}

    def log_rows(self) -> list[dict]:
        return self.rows("SELECT task_id, reason, blockers, is_head, source, started_at, ended_at FROM dispatch_skip_log ORDER BY id")

    def test_one_row_per_episode_however_often_the_caller_reports(self) -> None:
        first = store.record_dispatch_skips(self.hub_db, [self.skip(blockers="api-0", is_head=True)], now=100, config=self.cfg)
        self.assertEqual(first, {"open": 1, "opened": 1, "closed": 0})
        for now in range(110, 400, 10):  # the same situation, seen again every ten seconds
            same = store.record_dispatch_skips(self.hub_db, [self.skip(blockers="api-0", is_head=True)], now=now, config=self.cfg)
            self.assertEqual(same, {"open": 1, "opened": 0, "closed": 0})
        self.assertEqual(
            self.log_rows(),
            [{"task_id": "api-1", "reason": "project_busy", "blockers": "api-0", "is_head": 1, "source": "tt-sense", "started_at": 100, "ended_at": None}],
        )

    def test_a_changed_reason_closes_the_episode_and_opens_the_next(self) -> None:
        store.record_dispatch_skips(self.hub_db, [self.skip()], now=100, config=self.cfg)
        changed = store.record_dispatch_skips(self.hub_db, [self.skip(reason="burst_budget_skipped")], now=160, config=self.cfg)
        self.assertEqual(changed, {"open": 1, "opened": 1, "closed": 1})
        gone = store.record_dispatch_skips(self.hub_db, [], now=220, source="operator", config=self.cfg)
        self.assertEqual(gone, {"open": 0, "opened": 0, "closed": 1})
        self.assertEqual(
            [(r["reason"], r["started_at"], r["ended_at"]) for r in self.log_rows()],
            [("project_busy", 100, 160), ("burst_budget_skipped", 160, 220)],
        )

    def test_unknown_reasons_are_ignored_and_closed_rows_age_out(self) -> None:
        self.assertEqual(
            store.record_dispatch_skips(self.hub_db, [self.skip(reason="made-up"), {"reason": "project_busy"}], now=100, config=self.cfg),
            {"open": 0, "opened": 0, "closed": 0},
        )
        store.record_dispatch_skips(self.hub_db, [self.skip()], now=100, config=self.cfg)
        store.record_dispatch_skips(self.hub_db, [], now=200, config=self.cfg)
        store.record_dispatch_skips(self.hub_db, [self.skip("api-2")], now=200 + 500, retention_sec=400, config=self.cfg)
        self.assertEqual([r["task_id"] for r in self.log_rows()], ["api-2"])


class PolicyMatcherSelectionTests(_HubSandbox):
    def setUp(self) -> None:
        super().setUp()
        store.mem_put(
            self.hub_db,
            scope="global",
            topic="release window",
            decision="Ship on weekdays only",
            principle="Never release on a weekend",
            default_action="schedule the release for Monday",
            category="general",
            config=self.cfg,
        )

    def cfg_with(self, **decisions):
        return dataclasses.replace(self.cfg, decisions=dataclasses.replace(self.cfg.decisions, **decisions))

    def test_the_default_matcher_is_the_weighted_one(self) -> None:
        self.assertEqual(self.cfg.decisions.matcher, "weighted")
        with mock.patch.object(store, "_mem_match_synonym", side_effect=AssertionError("not selected")):
            res = store.mem_match(self.hub_db, "release on a weekend", record_hit=False, config=self.cfg)
        self.assertGreaterEqual(len(res["matches"]), 1)

    def test_the_synonym_matcher_is_chosen_by_config_and_expands_configured_groups(self) -> None:
        plain = self.cfg_with(matcher="synonym")
        self.assertEqual(store.mem_match(self.hub_db, "rollout", record_hit=False, config=plain)["matches"], [])
        grouped = self.cfg_with(matcher="synonym", synonym_groups=(("release", "rollout"),))
        res = store.mem_match(self.hub_db, "rollout", record_hit=False, config=grouped)
        self.assertEqual([m["topic"] for m in res["matches"]], ["release window"])
        self.assertEqual(res["count"], 1)

    def test_omitted_authority_and_ttl_take_the_configured_defaults(self) -> None:
        cfg = self.cfg_with(default_authority="must_ask", default_ttl_class="seasonal")
        dec = store.mem_put(self.hub_db, scope="global", topic="db upgrades", decision="Ask first", config=cfg)
        self.assertEqual((dec["authority"], dec["ttl_class"]), ("must_ask", "seasonal"))
        explicit = store.mem_put(
            self.hub_db, scope="global", topic="lint fixes", decision="Just do it", authority="auto_decide", ttl_class="permanent", config=cfg
        )
        self.assertEqual((explicit["authority"], explicit["ttl_class"]), ("auto_decide", "permanent"))
        with self.assertRaises(ValueError):
            store.mem_put(self.hub_db, scope="global", topic="x", decision="y", authority="whenever", config=cfg)
        self.assertEqual(store._validate_policy_enums(None, None, None, self.cfg), ("general", "decide_and_notify", "evergreen"))


class HubServiceTests(_HubSandbox):
    def setUp(self) -> None:
        super().setUp()
        self.remote_db = self.root / "remote-hub.sqlite3"
        self.cfg = dataclasses.replace(
            self.cfg, confidential=dataclasses.replace(self.cfg.confidential, task_prefixes=("vault-",))
        )
        self.service = hubd.HubService(self.remote_db, config=self.cfg)

    def decision(self, **kw) -> dict:
        now = int(time.time())
        base = {"id": "dec_a", "scope": "global", "topic": "release window", "decision": "weekdays", "created_at": now, "updated_at": now}
        base.update(kw)
        return base

    def mail_item(self, **kw) -> dict:
        base = {"id": "mail_a", "from_agent": "bot:Planner", "to_agent": "bot:ApiLead", "subject": "s", "body": "b", "created_at": int(time.time())}
        base.update(kw)
        return base

    def test_future_stamped_rows_are_skipped_and_counted_not_stored(self) -> None:
        far = int(time.time()) + 86400
        status, body = self.service.sync_push(
            {
                "decisions": [self.decision(), self.decision(id="dec_future", updated_at=far)],
                "mailbox": [self.mail_item(), self.mail_item(id="mail_future", created_at=far)],
            }
        )
        self.assertEqual(status, 200)
        self.assertEqual((body["accepted_decisions"], body["accepted_mailbox"]), (1, 1))
        self.assertEqual(body["skipped_future"], {"decisions": 1, "mailbox": 1})
        self.assertEqual([r["id"] for r in self.rows("SELECT id FROM decisions", db=self.remote_db)], ["dec_a"])
        self.assertEqual([r["id"] for r in self.rows("SELECT id FROM mailbox", db=self.remote_db)], ["mail_a"])

    def test_a_future_row_already_stored_is_held_back_from_every_pull(self) -> None:
        self.service.sync_push({"decisions": [self.decision()], "mailbox": [self.mail_item()]})
        far = int(time.time()) + 86400
        conn = sqlite3.connect(str(self.remote_db))
        conn.execute("UPDATE decisions SET updated_at = ?", (far,))
        conn.execute("UPDATE mailbox SET created_at = ?", (far,))
        conn.commit()
        conn.close()
        status, body = self.service.sync_pull(since=0)
        self.assertEqual(status, 200)
        self.assertEqual((body["decisions"], body["mailbox"]), ([], []))
        self.assertEqual(body["skipped_future"], {"decisions": 1, "mailbox": 1})

    def test_a_peer_without_policy_fields_keeps_what_the_hub_already_knows(self) -> None:
        structured = self.decision(policy_code="rel-1", category="delivery", authority="must_ask", ttl_class="permanent", principle="never on weekends")
        self.assertEqual(self.service.sync_push({"decisions": [structured]})[0], 200)
        legacy = self.decision(decision="weekdays, mornings", updated_at=int(time.time()) + 5)
        self.assertEqual(self.service.sync_push({"decisions": [legacy]})[0], 200)
        row = self.rows("SELECT * FROM decisions", db=self.remote_db)[0]
        self.assertEqual(row["decision"], "weekdays, mornings")
        self.assertEqual((row["policy_code"], row["category"], row["authority"], row["ttl_class"]), ("REL-1", "delivery", "must_ask", "permanent"))
        self.assertEqual(row["principle"], "never on weekends")

    def test_an_unknown_policy_enum_fails_the_whole_batch(self) -> None:
        for bad in ({"authority": "whenever"}, {"ttl_class": "forever"}, {"category": "astrology"}):
            status, body = self.service.sync_push({"decisions": [self.decision(), self.decision(id="dec_bad", **bad)]})
            self.assertEqual(status, 400, bad)
            self.assertIn("invalid", body["error"])
        self.assertEqual(self.rows("SELECT id FROM decisions", db=self.remote_db), [])

    def test_a_confidential_task_prefix_is_refused_on_every_channel(self) -> None:
        status, body = self.service.sync_push({"mailbox": [self.mail_item(task_id="VAULT-42")]})
        self.assertEqual(status, 403)
        self.assertIn("task_id", body["error"])
        self.assertEqual(self.service.mail_send(self.mail_item(task_id="vault-7"))[0], 403)
        self.assertEqual(self.service.sync_push({"mailbox": [self.mail_item(task_id="api-42")]})[0], 200)
        self.assertIsNotNone(sre_events.check_sre_redline(task_id="vault-9", config=self.cfg))
        self.assertIsNone(sre_events.check_sre_redline(task_id="api-9", config=self.cfg))

    def test_mem_match_validates_its_input_and_counts_what_it_returns(self) -> None:
        self.assertEqual(self.service.mem_match({"query": "  "})[0], 400)
        self.assertEqual(self.service.mem_match({"query": "release", "limit": "many"})[0], 400)
        self.assertEqual(self.service.mem_put({"scope": "global", "topic": "release window", "decision": "weekdays only"})[0], 200)
        status, body = self.service.mem_match({"query": "release window", "record_hit": False})
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(body["matches"]), 1)
        # The synonym matcher also reports a count, and the service keeps it in step with the list
        synonym = dataclasses.replace(self.cfg, decisions=dataclasses.replace(self.cfg.decisions, matcher="synonym"))
        status, body = hubd.HubService(self.remote_db, config=synonym).mem_match({"query": "release window", "record_hit": False})
        self.assertEqual(status, 200)
        self.assertEqual((body["count"], len(body["matches"])), (1, 1))

    def test_the_advertised_mem_put_schema_matches_what_the_service_does(self) -> None:
        props = next(t for t in hubd.MCP_TOOLS if t["name"] == "mem_put")["inputSchema"]["properties"]
        # Authority and TTL class default to the deployment's [decisions] values: no literal is promised
        self.assertNotIn("default", props["authority"])
        self.assertNotIn("default", props["ttl_class"])
        self.assertEqual(props["merge_if_similar"], {"type": "boolean", "default": False})
        cfg = dataclasses.replace(
            self.cfg, decisions=dataclasses.replace(self.cfg.decisions, default_authority="auto_decide", default_ttl_class="permanent")
        )
        service = hubd.HubService(self.remote_db, config=cfg)
        status, body = service.mem_put({"scope": "global", "topic": "release window", "decision": "weekdays"})
        self.assertEqual(status, 200, body)
        self.assertEqual((body["decision"]["authority"], body["decision"]["ttl_class"]), ("auto_decide", "permanent"))

    def test_tool_aliases_are_listed_first_and_both_names_answer(self) -> None:
        def listed() -> list[str]:
            status, body = self.service.handle_mcp({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            self.assertEqual(status, 200)
            return [t["name"] for t in body["result"]["tools"]]

        plain = listed()
        self.assertEqual(plain, [t["name"] for t in hubd.MCP_TOOLS])
        core_a, core_b = plain[1], plain[0]
        with mock.patch.object(hubd, "TOOL_ALIASES", {"legacy_b": core_a, "legacy_a": core_b, "legacy_nothing": "no_such_tool"}):
            names = listed()
            self.assertEqual(names[:2], ["legacy_b", "legacy_a"])
            self.assertEqual(names[2:], plain[2:])
            for name in ("legacy_b", core_a):
                status, body = self.service.handle_mcp(
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": name, "arguments": {}}}
                )
                self.assertEqual(status, 200)
                self.assertNotEqual((body.get("error") or {}).get("code"), -32601, name)


class SyncClientTests(_HubSandbox):
    def setUp(self) -> None:
        super().setUp()
        self.remote_db = self.root / "remote-hub.sqlite3"
        self.service = hubd.HubService(self.remote_db, config=self.cfg)

        def fake_http(url, bearer, method="GET", payload=None, *, timeout=0.0):
            parsed = urlparse(url)
            if parsed.path == "/api/sync/push":
                status, body = self.service.sync_push(payload)
            elif parsed.path == "/api/sync/pull":
                qs = parse_qs(parsed.query)
                status, body = self.service.sync_pull(since=int(qs.get("since", ["0"])[0]), limit=int(qs.get("limit", ["200"])[0]))
            else:
                raise AssertionError(f"unexpected call: {url}")
            if status != 200:
                raise RuntimeError(f"HTTP {status} from {url}: {body}")
            return body

        patcher = mock.patch.object(sync_client, "_http_json", side_effect=fake_http)
        patcher.start()
        self.addCleanup(patcher.stop)

    def cfg_prefix(self, prefix: str):
        return dataclasses.replace(self.cfg, hub_sync=dataclasses.replace(self.cfg.hub_sync, state_prefix=prefix))

    def state(self) -> dict:
        return {r["key"]: r["value"] for r in self.rows("SELECT key, value FROM sense_state")}

    def test_cursor_keys_and_the_pulled_mail_state_follow_the_configured_prefix(self) -> None:
        self.assertEqual(sync_client._state_keys(self.cfg), ("hub_last_push_at", "hub_last_pull_at", "hub_synced"))
        cfg = self.cfg_prefix("edge")
        self.assertEqual(sync_client._state_keys(cfg), ("edge_last_push_at", "edge_last_pull_at", "edge_synced"))

        store.mem_put(self.hub_db, scope="global", topic="release window", decision="weekdays", cloud_sync=True, config=cfg)
        pushed = sync_client.do_push(self.hub_db, "http://hub.invalid", "secret", config=cfg)
        self.assertEqual((pushed["ok"], pushed["pushed_decisions"]), (True, 1))
        self.assertIn("edge_last_push_at", self.state())
        self.assertNotIn("hub_last_push_at", self.state())

        self.service.mail_send({"from_agent": "bot:Planner", "to_agent": "bot:ApiLead", "subject": "remote", "body": "from the hub"})
        pulled = sync_client.do_pull(self.hub_db, "http://hub.invalid", "secret", config=cfg)
        self.assertEqual((pulled["ok"], pulled["pulled_mailbox"]), (True, 1))
        self.assertIn("edge_last_pull_at", self.state())
        self.assertNotIn("hub_last_pull_at", self.state())

        # A peer that sends no delivery state of its own: the pulled mail is marked as synced
        bare = {"id": "mail_bare", "from_agent": "bot:Planner", "to_agent": "bot:ApiLead", "subject": "bare", "body": "b", "created_at": int(time.time())}
        with mock.patch.object(sync_client, "_http_json", return_value={"ok": True, "decisions": [], "mailbox": [bare]}):
            sync_client.do_pull(self.hub_db, "http://hub.invalid", "secret", config=cfg)
        self.assertEqual(self.rows("SELECT delivery_state FROM mailbox WHERE id = 'mail_bare'")[0]["delivery_state"], "edge_synced")

    def test_local_rows_stamped_in_the_future_are_not_pushed(self) -> None:
        store.mem_put(self.hub_db, scope="global", topic="ok", decision="fine", cloud_sync=True, config=self.cfg)
        store.mem_put(self.hub_db, scope="global", topic="clock jumped", decision="later", cloud_sync=True, now=int(time.time()) + 86400, config=self.cfg)
        decisions, _mailbox, skipped = sync_client.collect_push_payload(self.hub_db, config=self.cfg)
        self.assertEqual([d["topic"] for d in decisions], ["ok"])
        self.assertEqual(sum(skipped.values()), 1)

    def test_a_pulled_row_from_the_future_is_rejected_and_counted(self) -> None:
        far = int(time.time()) + 86400
        remote = {
            "ok": True,
            "decisions": [{"id": "dec_future", "scope": "global", "topic": "t", "decision": "d", "created_at": far, "updated_at": far}],
            "mailbox": [{"id": "mail_future", "from_agent": "bot:A", "to_agent": "bot:B", "subject": "s", "body": "b", "created_at": far}],
        }
        with mock.patch.object(sync_client, "_http_json", return_value=remote):
            pulled = sync_client.do_pull(self.hub_db, "http://hub.invalid", "secret", config=self.cfg)
        self.assertEqual((pulled["pulled_decisions"], pulled["pulled_mailbox"]), (0, 0))
        self.assertEqual(pulled["rejected_future"], 2)
        self.assertEqual(self.rows("SELECT id FROM mailbox"), [])

    def test_only_a_row_whose_cloud_sync_is_exactly_one_leaves_this_machine(self) -> None:
        # A ledger created before the column had its CHECK constraint can hold any value here
        for value in (1, "1", True):
            self.assertTrue(sync_client._is_cloud_sync_row({"cloud_sync": value}), value)
        for value in (0, None, 2, -1, "", "yes", "0"):
            self.assertFalse(sync_client._is_cloud_sync_row({"cloud_sync": value}), value)
        self.assertFalse(sync_client._is_cloud_sync_row({}))

        store.mem_put(self.hub_db, scope="global", topic="shared", decision="d", cloud_sync=True, config=self.cfg)
        store.mem_put(self.hub_db, scope="global", topic="odd flag", decision="d", cloud_sync=True, config=self.cfg)
        store.mem_put(self.hub_db, scope="global", topic="local only", decision="d", cloud_sync=False, config=self.cfg)
        real = sync_client._is_cloud_sync_row
        with mock.patch.object(sync_client, "_is_cloud_sync_row", side_effect=lambda row: row["topic"] != "odd flag" and real(row)):
            decisions, _mailbox, skipped = sync_client.collect_push_payload(self.hub_db, config=self.cfg)
        self.assertEqual([d["topic"] for d in decisions], ["shared"])
        self.assertEqual(skipped["decisions_local_or_confidential"], 2)

    def legacy_peer(self):
        """A peer hub that predates the newer TTL classes: one unknown class fails the whole batch."""
        modern = sync_client._http_json

        def http(url, bearer, method="GET", payload=None, *, timeout=0.0):
            for d in (payload or {}).get("decisions") or []:
                if d.get("ttl_class") not in ("permanent", "seasonal"):
                    raise RuntimeError(f"HTTP 400 from {url}: invalid ttl_class {d.get('ttl_class')!r}")
            return modern(url, bearer, method, payload, timeout=timeout)

        return mock.patch.object(sync_client, "_http_json", side_effect=http)

    def ttl_classes(self, db: Path | None = None) -> dict:
        return {r["topic"]: r["ttl_class"] for r in self.rows("SELECT topic, ttl_class FROM decisions", db=db)}

    def test_a_peer_that_predates_the_new_ttl_classes_gets_the_class_it_knows(self) -> None:
        for topic, ttl in (("always", "evergreen"), ("this quarter", "temporary"), ("old style", "seasonal")):
            store.mem_put(self.hub_db, scope="global", topic=topic, decision="d", ttl_class=ttl, cloud_sync=True, config=self.cfg)
        local = {"always": "evergreen", "this quarter": "temporary", "old style": "seasonal"}

        with self.legacy_peer():
            # Without the bridge a single new-class row blocks every row behind it and the cursor stays put
            with self.assertRaises(RuntimeError) as refused:
                sync_client.do_push(self.hub_db, "http://hub.invalid", "secret", config=self.cfg)
            self.assertIn("HTTP 400", str(refused.exception))
            self.assertEqual(self.rows("SELECT id FROM decisions", db=self.remote_db), [])
            self.assertNotIn("hub_last_push_at", self.state())

            compat = dataclasses.replace(self.cfg, hub_sync=dataclasses.replace(self.cfg.hub_sync, legacy_ttl_compat=True))
            pushed = sync_client.do_push(self.hub_db, "http://hub.invalid", "secret", config=compat)
            self.assertEqual((pushed["ok"], pushed["pushed_decisions"]), (True, 3))
            self.assertIn("hub_last_push_at", self.state())
            self.assertEqual(self.ttl_classes(self.remote_db), {"always": "permanent", "this quarter": "seasonal", "old style": "seasonal"})
            self.assertEqual(self.ttl_classes(), local)  # only the outgoing copy was rewritten

            # The peer echoes the downgraded class back on the next pull: the local class survives
            pulled = sync_client.do_pull(self.hub_db, "http://hub.invalid", "secret", config=compat)
            self.assertEqual(pulled["pulled_decisions"], 3)
            self.assertEqual(self.ttl_classes(), local)

    def test_endpoint_settings_are_found_under_registered_legacy_names(self) -> None:
        token_file = self.root / "hub-token"
        token_file.write_text("file-credential-0123456789abcdef\n", encoding="utf-8")
        env_file = self.root / "client.env"
        env_file.write_text(f'export OLD_HUB_URL="https://old.example.invalid"\nOLD_HUB_TOKEN_FILE={token_file}\n', encoding="utf-8")
        cfg = dataclasses.replace(
            self.cfg, hub_sync=dataclasses.replace(self.cfg.hub_sync, url="", token_file=self.root / "none", client_env=self.root / "none.env")
        )
        self.assertEqual(sync_client.resolve_endpoint(env_file=str(env_file), config=cfg), ("", ""))
        cfg_mod.ENV_ALIASES["TT_HUB_URL"] = ("OLD_HUB_URL",)
        cfg_mod.ENV_ALIASES["TT_HUB_TOKEN_FILE"] = ("OLD_HUB_TOKEN_FILE",)
        self.assertEqual(
            sync_client.resolve_endpoint(env_file=str(env_file), config=cfg),
            ("https://old.example.invalid", "file-credential-0123456789abcdef"),
        )
        # The setting's own name in the file wins over a legacy one, and the environment over the file
        env_file.write_text(env_file.read_text(encoding="utf-8") + "TT_HUB_URL=https://new.example.invalid\n", encoding="utf-8")
        self.assertEqual(sync_client.resolve_endpoint(env_file=str(env_file), config=cfg)[0], "https://new.example.invalid")
        with mock.patch.dict(os.environ, {"OLD_HUB_URL": "https://env.example.invalid"}):
            self.assertEqual(sync_client.resolve_endpoint(env_file=str(env_file), config=cfg)[0], "https://env.example.invalid")


if __name__ == "__main__":
    unittest.main()
