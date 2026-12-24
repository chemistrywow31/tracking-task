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
