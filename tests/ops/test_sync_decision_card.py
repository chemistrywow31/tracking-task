"""Tests for structured decision-card flags on `tt sync add` and `tt sync update`."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
BIN_TT = REPO / "bin" / "tt"
if str(REPO / "src") not in sys.path:
    sys.path.insert(0, str(REPO / "src"))

from tt.hub import store as hub_store  # noqa: E402


def _run_tt(tmp_path: Path, *args: str) -> subprocess.CompletedProcess[str]:
    db_path = tmp_path / "tasks.sqlite3"
    hub_path = tmp_path / "hub.sqlite3"
    env = {
        "HOME": str(tmp_path / "home"),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "TT_TEST_SANDBOX": "1",
        "TT_DB_PATH": str(db_path),
        "TT_HUB_DB": str(hub_path),
    }
    (tmp_path / "home").mkdir(exist_ok=True)
    return subprocess.run(
        [sys.executable, str(BIN_TT), "sync", "--db", str(db_path), "--hub-db", str(hub_path), *args],
        cwd=str(REPO),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_sync_add_with_structured_decision_card_creates_open_card(tmp_path: Path) -> None:
    res = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "API 分頁協定拍板",
        "--id",
        "alpha-dec-1",
        "--state",
        "decision",
        "--question",
        "列表端點要採用哪一種分頁策略？",
        "--reason",
        "查詢資料量已突破十萬筆，需定案分頁協定",
        "--option",
        "A Cursor 分頁::大表查詢穩定、不跳頁",
        "--option",
        "B Offset 分頁::實作最簡單",
        "--recommend",
        "A Cursor 分頁",
        "--fallback",
        "A Cursor 分頁",
        "--detail-file",
        "docs/demo-01/choice-card.md",
        "--no-wake",
    )
    assert res.returncode == 0, res.stderr
    payload = json.loads(res.stdout)
    assert payload["ok"] is True
    assert payload["state"] == "decision"
    assert payload["meta"]["detail_file"] == "docs/demo-01/choice-card.md"
    assert payload["card"]["options_count"] == 2
    assert payload["card"]["advice"] == "A Cursor 分頁"

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    card = conn.execute("SELECT * FROM card WHERE task_id='alpha-dec-1' AND status='open'").fetchone()
    conn.close()
    assert card is not None
    assert card["question"] == "列表端點要採用哪一種分頁策略？"
    assert card["reason"] == "查詢資料量已突破十萬筆，需定案分頁協定"
    assert card["advice"] == "A Cursor 分頁"
    opts = json.loads(card["options"])
    assert opts == [
        {"label": "A Cursor 分頁", "detail": "大表查詢穩定、不跳頁", "recommended": True},
        {"label": "B Offset 分頁", "detail": "實作最簡單", "recommended": False},
    ]


def test_sync_update_in_place_attaches_and_updates_decision_card_and_recomputes_recommend(tmp_path: Path) -> None:
    res1 = _run_tt(
        tmp_path, "add", "alpha", "待拍板項目", "--id", "alpha-dec-2", "--state", "decision", "--no-wake"
    )
    assert res1.returncode == 0, res1.stderr

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.execute("UPDATE task SET last_at = 1700000000, check_at = 1700086400 WHERE id='alpha-dec-2'")
    conn.commit()
    conn.close()

    res2 = _run_tt(
        tmp_path,
        "update",
        "alpha-dec-2",
        "--question",
        "確認是否啟用快取？",
        "--option",
        "啟用::降低延遲",
        "--option",
        "暫不啟用::保持簡單",
        "--recommend",
        "啟用",
        "--detail-file",
        "contracts/cache.md",
        "--no-wake",
    )
    assert res2.returncode == 0, res2.stderr
    payload2 = json.loads(res2.stdout)
    assert payload2["ok"] is True
    assert payload2["in_place"] is True
    assert payload2["card"]["options_count"] == 2

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    task = conn.execute("SELECT state, last_at, check_at, handoff_ref FROM task WHERE id='alpha-dec-2'").fetchone()
    cards = conn.execute("SELECT * FROM card WHERE task_id='alpha-dec-2'").fetchall()
    conn.close()
    assert task["state"] == "decision"
    assert task["last_at"] == 1700000000
    assert task["check_at"] == 1700086400
    assert "detail_file=contracts/cache.md" in (task["handoff_ref"] or "")
    assert len(cards) == 1

    # Updating --recommend alone clears old recommended=True so only the new recommendation is marked (MEDIUM-4)
    res3 = _run_tt(
        tmp_path,
        "update",
        "alpha-dec-2",
        "--recommend",
        "暫不啟用",
        "--reason",
        "補充背景說明",
        "--no-wake",
    )
    assert res3.returncode == 0, res3.stderr
    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    cards_after = conn.execute("SELECT * FROM card WHERE task_id='alpha-dec-2'").fetchall()
    conn.close()
    assert len(cards_after) == 1
    assert cards_after[0]["reason"] == "補充背景說明"
    assert cards_after[0]["advice"] == "暫不啟用"
    assert cards_after[0]["rev"] == 2
    opts_after = json.loads(cards_after[0]["options"])
    assert [o["recommended"] for o in opts_after] == [False, True]


def test_sync_decision_card_rejects_secret_leak_in_question_and_detail_file(tmp_path: Path) -> None:
    prefix, body = "ghp", "1234567890abcdef1234567890abcdef1234"
    fake_tok = f"{prefix}_{body}"
    res = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "敏感檢查",
        "--state",
        "decision",
        "--question",
        f"是否使用 {fake_tok}",
        "--no-wake",
    )
    assert res.returncode == 2
    err = json.loads(res.stderr)
    assert err["ok"] is False
    assert "secret" in err["error"].lower()

    # LOW-1: --detail-file must also be scanned for secret leaks
    res_df = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "路徑敏感檢查",
        "--state",
        "decision",
        "--detail-file",
        f"docs/{fake_tok}.md",
        "--no-wake",
    )
    assert res_df.returncode == 2
    err_df = json.loads(res_df.stderr)
    assert err_df["ok"] is False
    assert "secret" in err_df["error"].lower()


def test_sync_decision_card_private_key_regex_linear_time_and_blocks_pem_pgp(tmp_path: Path) -> None:
    # Adversarial 80k-space input must run in linear time (< 0.2s) without false positive
    adversarial = "-----" + "BEGIN" + (" " * 80000)
    t0 = time.perf_counter()
    reason = hub_store.check_secret_leak(adversarial)
    elapsed = time.perf_counter() - t0
    assert elapsed < 0.2, f"private key regex took {elapsed:.3f}s (>= 0.2s)"
    assert reason is None

    # Real PEM and PGP private key headers must remain 100% blocked
    pem_hdr = "-----" + "BEGIN RSA " + "PRIVATE KEY-----"
    pgp_hdr = "-----" + "BEGIN PGP " + "PRIVATE KEY BLOCK-----"
    assert hub_store.check_secret_leak(pem_hdr) is not None
    assert hub_store.check_secret_leak(pgp_hdr) is not None

    for idx, hdr in enumerate((pem_hdr, pgp_hdr)):
        res = _run_tt(
            tmp_path,
            "add",
            "alpha",
            f"私鑰封鎖測試-{idx}",
            "--id",
            f"alpha-pk-{idx}",
            "--state",
            "decision",
            "--question",
            f"含私鑰標頭 {hdr}",
            "--no-wake",
        )
        assert res.returncode == 2
        err = json.loads(res.stderr)
        assert err["ok"] is False
        assert "secret" in err["error"].lower()


def test_leaving_decision_retires_open_cards_across_target_states(tmp_path: Path) -> None:
    targets = (
        ("dev", "running"),
        ("waiting", "waiting"),
        ("review", "review"),
        ("ready", "ready"),
        ("done", "closed"),
        ("blocked", "blocked"),
    )
    for idx, (cli_state, expected_state) in enumerate(targets):
        tid = f"alpha-leave-{idx}"
        res_add = _run_tt(
            tmp_path,
            "add",
            "alpha",
            f"拍板離開測試-{cli_state}",
            "--id",
            tid,
            "--state",
            "decision",
            "--question",
            f"是否採用方案 {idx}？",
            "--option",
            "A::快",
            "--option",
            "B::穩",
            "--recommend",
            "A",
            "--no-wake",
        )
        assert res_add.returncode == 0, res_add.stderr

        # Also add a previously answered card to prove only open cards are retired
        conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
        conn.execute(
            """INSERT INTO card (id, task_id, action_scope, question, options, advice, reason, fallback, status, answer, due_at, rev)
               VALUES (?, ?, 'decision', '舊問題', '[]', '', '', 'pause', 'answered', 'A', ?, 2)""",
            (f"card-old-{idx}", tid, int(time.time()) + 3600),
        )
        conn.commit()
        conn.close()

        res_upd = _run_tt(tmp_path, "update", tid, cli_state, "--no-wake")
        assert res_upd.returncode == 0, res_upd.stderr
        payload = json.loads(res_upd.stdout)
        assert payload["ok"] is True
        assert payload["prev_state"] == "decision"
        assert payload["state"] == expected_state
        assert payload["retired_cards"] == 1

        conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
        conn.row_factory = sqlite3.Row
        cards = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM card WHERE task_id = ?", (tid,)).fetchall()}
        conn.close()
        assert len(cards) == 2
        assert cards[f"card-old-{idx}"]["status"] == "answered"
        assert cards[f"card-old-{idx}"]["rev"] == 2
        retired = next(c for cid, c in cards.items() if cid != f"card-old-{idx}")
        assert retired["status"] == "skipped"
        assert retired["rev"] == 2
        assert retired["used_at"] is not None
        assert retired["answer"] == f"state->{expected_state}"


def test_staying_in_decision_preserves_and_updates_open_card(tmp_path: Path) -> None:
    res_add = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "留在決策更新問題",
        "--id",
        "alpha-stay-dec",
        "--state",
        "decision",
        "--question",
        "第一版問題？",
        "--option",
        "甲::方案甲",
        "--option",
        "乙::方案乙",
        "--recommend",
        "甲",
        "--no-wake",
    )
    assert res_add.returncode == 0, res_add.stderr

    res_upd = _run_tt(
        tmp_path,
        "update",
        "alpha-stay-dec",
        "decision",
        "--question",
        "第二版問題？",
        "--recommend",
        "乙",
        "--no-wake",
    )
    assert res_upd.returncode == 0, res_upd.stderr
    payload = json.loads(res_upd.stdout)
    assert payload["ok"] is True
    assert payload["state"] == "decision"
    assert "retired_cards" not in payload
    assert payload["card"]["question"] == "第二版問題？"
    assert payload["card"]["rev"] == 2

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    cards = conn.execute("SELECT status, question, advice, rev FROM card WHERE task_id = 'alpha-stay-dec'").fetchall()
    conn.close()
    assert len(cards) == 1
    assert (cards[0]["status"], cards[0]["question"], cards[0]["advice"], cards[0]["rev"]) == (
        "open",
        "第二版問題？",
        "乙",
        2,
    )


def test_split_and_archive_stale_retire_open_decision_cards(tmp_path: Path) -> None:
    res1 = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "待拆分的決策父任務",
        "--id",
        "alpha-split-dec",
        "--state",
        "decision",
        "--question",
        "拆分前問題？",
        "--no-wake",
    )
    assert res1.returncode == 0, res1.stderr

    res_split = _run_tt(
        tmp_path, "split", "alpha-split-dec", "子切片 A", "子切片 B", "--no-wake"
    )
    assert res_split.returncode == 0, res_split.stderr

    res2 = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "過期封存決策任務",
        "--id",
        "alpha-stale-dec",
        "--state",
        "decision",
        "--question",
        "很久以前的問題？",
        "--no-wake",
    )
    assert res2.returncode == 0, res2.stderr
    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.execute("UPDATE task SET last_at = 1000 WHERE id = 'alpha-stale-dec'")
    conn.commit()
    conn.close()

    res_arch = _run_tt(tmp_path, "archive-stale", "--older-than-hours", "1")
    assert res_arch.returncode == 0, res_arch.stderr

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    c_split = conn.execute("SELECT status FROM card WHERE task_id = 'alpha-split-dec'").fetchone()
    c_stale = conn.execute("SELECT status FROM card WHERE task_id = 'alpha-stale-dec'").fetchone()
    conn.close()
    assert c_split["status"] == "skipped"
    assert c_stale["status"] == "skipped"


def test_h1_leaving_decision_to_active_preserves_non_decision_cards_while_done_retires_all(tmp_path: Path) -> None:
    res_add = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "混合卡片範圍任務",
        "--id",
        "alpha-mixed-cards",
        "--state",
        "decision",
        "--question",
        "要先上灰度嗎？",
        "--option",
        "是",
        "--option",
        "否",
        "--no-wake",
    )
    assert res_add.returncode == 0, res_add.stderr

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.execute(
        """INSERT INTO card (id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at, rev)
           VALUES ('card-deploy-auth', 'alpha-mixed-cards', 'deploy_auth', '核准外部部署？', '["approve","pause"]',
                   'pause', '部署保護', 'pause', 'open', ?, 1)""",
        (int(time.time()) + 3600,),
    )
    conn.commit()
    conn.close()

    # Leaving decision to dev (active non-closed) retires ONLY action_scope='decision'
    res_dev = _run_tt(tmp_path, "update", "alpha-mixed-cards", "dev", "--no-wake")
    assert res_dev.returncode == 0, res_dev.stderr
    dev_payload = json.loads(res_dev.stdout)
    assert dev_payload["retired_cards"] == 1

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    cards_dev = {
        r["action_scope"]: dict(r)
        for r in conn.execute("SELECT * FROM card WHERE task_id = 'alpha-mixed-cards'").fetchall()
    }
    conn.close()
    assert cards_dev["decision"]["status"] == "skipped"
    assert cards_dev["decision"]["rev"] == 2
    assert cards_dev["deploy_auth"]["status"] == "open"
    assert cards_dev["deploy_auth"]["rev"] == 1

    # Moving to terminal closed retires remaining open confirmation cards too
    res_done = _run_tt(tmp_path, "update", "alpha-mixed-cards", "done", "--no-wake")
    assert res_done.returncode == 0, res_done.stderr
    done_payload = json.loads(res_done.stdout)
    assert done_payload["retired_cards"] == 1

    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    conn.row_factory = sqlite3.Row
    cards_done = {
        r["action_scope"]: dict(r)
        for r in conn.execute("SELECT * FROM card WHERE task_id = 'alpha-mixed-cards'").fetchall()
    }
    conn.close()
    assert cards_done["deploy_auth"]["status"] == "skipped"
    assert cards_done["deploy_auth"]["rev"] == 2
    assert cards_done["deploy_auth"]["used_at"] is not None


def test_h2_non_decision_never_creates_invisible_open_cards_and_conflicts_fail_closed(tmp_path: Path) -> None:
    # 1) update done --reason on a decision task retires old card and MUST NOT upsert a new open card
    res_add = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "結案附理由不重開卡",
        "--id",
        "alpha-done-reason",
        "--state",
        "decision",
        "--question",
        "是否上線？",
        "--option",
        "上線",
        "--no-wake",
    )
    assert res_add.returncode == 0, res_add.stderr
    res_done = _run_tt(tmp_path, "update", "alpha-done-reason", "done", "--reason", "Owner answered", "--no-wake")
    assert res_done.returncode == 0, res_done.stderr
    done_payload = json.loads(res_done.stdout)
    assert done_payload["retired_cards"] == 1
    assert "card" not in done_payload
    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    open_cnt = conn.execute("SELECT count(*) FROM card WHERE task_id = 'alpha-done-reason' AND status = 'open'").fetchone()[0]
    total_cnt = conn.execute("SELECT count(*) FROM card WHERE task_id = 'alpha-done-reason'").fetchone()[0]
    conn.close()
    assert (open_cnt, total_cnt) == (0, 1)

    # 2) update to non-decision with --question is rejected before DB mutation
    res_add2 = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "衝突更新防呆",
        "--id",
        "alpha-conflict-upd",
        "--state",
        "decision",
        "--question",
        "原題目？",
        "--no-wake",
    )
    assert res_add2.returncode == 0, res_add2.stderr
    res_bad = _run_tt(tmp_path, "update", "alpha-conflict-upd", "done", "--question", "結案又問？", "--no-wake")
    assert res_bad.returncode == 2
    assert json.loads(res_bad.stderr)["ok"] is False
    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    st_after = conn.execute("SELECT state FROM task WHERE id = 'alpha-conflict-upd'").fetchone()[0]
    open_after = conn.execute("SELECT count(*) FROM card WHERE task_id = 'alpha-conflict-upd' AND status = 'open'").fetchone()[0]
    conn.close()
    assert (st_after, open_after) == ("decision", 1)

    # 3) in-place update with --question on a non-decision task is rejected
    res_run = _run_tt(tmp_path, "add", "alpha", "執行中任務", "--id", "alpha-running-nocard", "--state", "dev", "--no-wake")
    assert res_run.returncode == 0, res_run.stderr
    res_bad_inplace = _run_tt(tmp_path, "update", "alpha-running-nocard", "--question", "偷塞題目？", "--no-wake")
    assert res_bad_inplace.returncode == 2

    # 4) add with --question/--option and omitted --state enters 'decision' automatically
    res_auto = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "自動進入決策",
        "--id",
        "alpha-auto-dec",
        "--question",
        "選哪一個？",
        "--option",
        "A",
        "--option",
        "B",
        "--no-wake",
    )
    assert res_auto.returncode == 0, res_auto.stderr
    auto_payload = json.loads(res_auto.stdout)
    assert auto_payload["state"] == "decision"
    assert auto_payload["card"]["options_count"] == 2

    # 5) add with explicit non-decision --state ready + --question is rejected before DB write
    res_conflict_add = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "顯式狀態衝突",
        "--id",
        "alpha-bad-add",
        "--state",
        "ready",
        "--question",
        "不可在 ready 掛卡？",
        "--option",
        "A",
        "--no-wake",
    )
    assert res_conflict_add.returncode == 2
    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    assert conn.execute("SELECT 1 FROM task WHERE id = 'alpha-bad-add'").fetchone() is None
    conn.close()

    # 6) add --state ready --reason "..." does not create a hidden open card
    res_plain_reason = _run_tt(
        tmp_path,
        "add",
        "alpha",
        "純備註無卡",
        "--id",
        "alpha-plain-reason",
        "--state",
        "ready",
        "--reason",
        "背景補充",
        "--no-wake",
    )
    assert res_plain_reason.returncode == 0, res_plain_reason.stderr
    assert "card" not in json.loads(res_plain_reason.stdout)
    conn = sqlite3.connect(str(tmp_path / "tasks.sqlite3"))
    assert conn.execute("SELECT count(*) FROM card WHERE task_id = 'alpha-plain-reason'").fetchone()[0] == 0
    conn.close()
