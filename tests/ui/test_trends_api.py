"""Tests for read-only legacy split-PR mapping on /api/tasks and GET /api/trends aggregation."""

from __future__ import annotations

import datetime
import hashlib
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from http import client as http_client
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from tt import groups as groups_mod  # noqa: E402
from tt import migrate  # noqa: E402
from tt.ui import projects as projects_mod  # noqa: E402
from tt.ui import server as server_mod  # noqa: E402
from tt.ui import store as store_mod  # noqa: E402
from tt.ui import trends as trends_mod  # noqa: E402

TZ_TAIPEI = 8 * 3600


def _ts(y: int, m: int, d: int, hh: int = 12, mm: int = 0, offset: int = TZ_TAIPEI) -> int:
    dt = datetime.datetime(y, m, d, hh, mm, 0, tzinfo=datetime.timezone.utc)
    return int(dt.timestamp()) - offset


def _make_db(tmp: Path) -> Path:
    db_path = tmp / "tasks.sqlite3"
    conn = sqlite3.connect(str(db_path))
    conn.executescript((SRC / "tt" / "schema.sql").read_text(encoding="utf-8"))
    conn.commit()
    conn.close()
    migrate.ensure_migrated(db_path)
    projects_mod.apply_004(db_path)
    migrate.ensure_req_groups(db_path)
    return db_path


def _add_task(
    conn: sqlite3.Connection,
    tid: str,
    project: str,
    title: str,
    *,
    state: str = "closed",
    last_at: int,
    handoff_ref: str | None = None,
    sort_key: float | None = None,
    priority: int = 2,
    paused: int = 0,
    segment: str = "dev",
) -> None:
    conn.execute(
        """INSERT INTO task(id, project, title, state, driver, next_action, last_action,
                            last_at, check_at, handoff_ref, priority, sort_key, paused, ui_rev, segment)
           VALUES (?, ?, ?, ?, 'agent', 'next', 'done', ?, ?, ?, ?, ?, ?, 1, ?)""",
        (
            tid,
            project,
            title,
            state,
            last_at,
            last_at + 86400,
            handoff_ref,
            priority,
            float(last_at if sort_key is None else sort_key),
            paused,
            segment,
        ),
    )


class LegacySplitReadMappingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-split-read-test-")
        self.addCleanup(self.tmp.cleanup)
        self.db_path = _make_db(Path(self.tmp.name))

    def test_legacy_parent_tasks_derive_group_and_pr_order_without_mutating_sqlite(self) -> None:
        t0 = _ts(2026, 12, 20, 10, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            _add_task(conn, "p-root", "alpha", "Original Checkout Epic", state="waiting", last_at=t0, handoff_ref="stage=spec")
            _add_task(conn, "c-1", "alpha", "PR 1: Schema", state="closed", last_at=t0 + 10, sort_key=10.0, handoff_ref="parent=p-root|pr=41|merge_sha=1234567890abcdef")
            _add_task(conn, "c-2", "alpha", "PR 2: API", state="running", last_at=t0 + 20, sort_key=20.0, handoff_ref="parent=p-root|stage=dev")
            # Explicit pr_order must never be overwritten.
            _add_task(conn, "c-3", "alpha", "PR 3: UI", state="waiting", last_at=t0 + 30, sort_key=30.0, handoff_ref="parent=p-root|pr_order=custom-3|split_rationale=UI isolated")
            # Missing / deleted parent falls back safely to parent ID without error.
            _add_task(conn, "c-orphan", "alpha", "Orphan child", state="ready", last_at=t0 + 40, handoff_ref="parent=deleted-parent-99")
            # Cycle guard: A -> B -> A must terminate cleanly.
            _add_task(conn, "cyc-a", "beta", "Cycle A", state="ready", last_at=t0 + 50, handoff_ref="parent=cyc-b")
            _add_task(conn, "cyc-b", "beta", "Cycle B", state="ready", last_at=t0 + 60, handoff_ref="parent=cyc-a")
            # Formal req_group task keeps its integer pr_order untouched.
            _add_task(conn, "formal-1", "gamma", "Formal PR 1", state="ready", last_at=t0 + 70, handoff_ref="stage=dev")
            groups_mod.create_group(conn, group_id="grp-gamma", project="gamma", title="Formal Gamma Group", source="cli", now=t0)
            groups_mod.attach_tasks(conn, "grp-gamma", ["formal-1"], split_rationale="Formal reason", pr_order=10, source="cli", now=t0)
            conn.commit()

            before_raw = conn.execute("SELECT id, handoff_ref, rev FROM task ORDER BY id").fetchall()

        db = store_mod.connection(self.db_path, readonly=True)
        try:
            snap = store_mod.read(db, None, "tasks", now=t0 + 100)
            detail_c1 = store_mod.read(db, "c-1", "tasks", now=t0 + 100)
        finally:
            db.close()

        by_id = {t["id"]: t for t in snap["tasks"]}
        self.assertEqual(by_id["c-1"]["group_id"], "p-root")
        self.assertEqual(by_id["c-1"]["group_title"], "Original Checkout Epic")
        self.assertEqual(by_id["c-1"]["pr_order"], "1/3")
        self.assertEqual(by_id["c-1"]["pr"], "41")
        self.assertEqual(by_id["c-2"]["pr_order"], "2/3")
        self.assertEqual(by_id["c-3"]["pr_order"], "custom-3")
        self.assertEqual(by_id["c-3"]["split_rationale"], "UI isolated")

        self.assertEqual(by_id["c-orphan"]["group_id"], "deleted-parent-99")
        self.assertEqual(by_id["c-orphan"]["group_title"], "deleted-parent-99")
        self.assertEqual(by_id["c-orphan"]["pr_order"], "1/1")

        self.assertIsNotNone(by_id["cyc-a"]["group_id"])
        self.assertIsNotNone(by_id["cyc-b"]["group_id"])

        self.assertEqual(by_id["formal-1"]["group_id"], "grp-gamma")
        self.assertEqual(by_id["formal-1"]["group_title"], "Formal Gamma Group")
        self.assertEqual(by_id["formal-1"]["pr_order"], 10)
        self.assertEqual(by_id["formal-1"]["split_rationale"], "Formal reason")

        self.assertIsNotNone(detail_c1["group"])
        self.assertEqual(detail_c1["group"]["id"], "p-root")
        self.assertEqual(detail_c1["group"]["title"], "Original Checkout Epic")
        self.assertEqual(detail_c1["group"]["pr_order"], "1/3")
        self.assertEqual(detail_c1["group"]["source"], "split")

        # Verify SQLite rows were NEVER modified.
        with sqlite3.connect(str(self.db_path)) as conn:
            after_raw = conn.execute("SELECT id, handoff_ref, rev FROM task ORDER BY id").fetchall()
        self.assertEqual(before_raw, after_raw)

    def test_requirement_index_formal_split_nested_ancestor_cross_project_and_zero_db_write(self) -> None:
        t0 = _ts(2026, 12, 20, 10, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            # 1) Formal group with cross-project & closed members + integer pr_order
            _add_task(conn, "f-1", "alpha", "Formal Schema", state="closed", last_at=t0 + 1, sort_key=1.0, handoff_ref="pr=101")
            _add_task(conn, "f-2", "alpha", "Formal API", state="running", last_at=t0 + 2, sort_key=2.0, handoff_ref="pr=102")
            _add_task(conn, "f-3", "ops", "Formal Deploy", state="ready", last_at=t0 + 3, sort_key=3.0)
            groups_mod.create_group(
                conn, group_id="grp-formal", project="alpha", title="正式需求群組",
                original_quote="使用者原話：結帳流程必須跨服務驗證。",
                refined_spec="## 目標\n\n統一結帳驗收。",
                split_criteria="依 Schema / API / Ops 拆三顆 PR",
                source="cli", now=t0,
            )
            groups_mod.attach_tasks(conn, "grp-formal", ["f-1"], split_rationale="先落地資料表", pr_order=10, role="spec", source="cli", now=t0)
            groups_mod.attach_tasks(conn, "grp-formal", ["f-2"], split_rationale="再實作 API", pr_order=20, role="impl", source="cli", now=t0)
            groups_mod.attach_tasks(conn, "grp-formal", ["f-3"], split_rationale="最後跨專案部署", pr_order=30, role="ops", allow_cross_project=True, source="cli", now=t0)

            # 2) Ancestor formal binding inherited by split child + sibling bound to another formal group
            _add_task(conn, "anc-root", "alpha", "祖先正式容器", state="waiting", last_at=t0 + 10)
            groups_mod.create_group(
                conn, group_id="grp-anc", project="alpha", title="祖先正式需求",
                original_quote="祖先保存的不可變原話。",
                refined_spec="祖先精煉規格。",
                split_criteria="按層拆單",
                source="cli", now=t0,
            )
            groups_mod.attach_tasks(conn, "grp-anc", ["anc-root"], split_rationale="根需求", pr_order=10, source="cli", now=t0)
            _add_task(conn, "anc-c1", "alpha", "祖先子單 1", state="closed", last_at=t0 + 11, sort_key=11.0, handoff_ref="parent=anc-root|pr=201|split_rationale=子單一")
            _add_task(conn, "anc-c2", "alpha", "祖先子單 2", state="running", last_at=t0 + 12, sort_key=12.0, handoff_ref="parent=anc-root|split_rationale=子單二")
            # Sibling anc-c3 has parent=anc-root, but is explicitly bound to its own formal group grp-sib
            _add_task(conn, "anc-c3", "alpha", "改綁他組兄弟", state="ready", last_at=t0 + 13, sort_key=13.0, handoff_ref="parent=anc-root")
            groups_mod.create_group(conn, group_id="grp-sib", project="alpha", title="兄弟另立群組", source="cli", now=t0)
            groups_mod.attach_tasks(conn, "grp-sib", ["anc-c3"], split_rationale="獨立追蹤", pr_order=10, source="cli", now=t0)

            # 3) Nested legacy split (no formal quote; last_action must NEVER impersonate original_quote!)
            _add_task(conn, "nest-root", "beta", "巢狀原始需求", state="waiting", last_at=t0 + 20)
            conn.execute("UPDATE task SET last_action='動態更新的暫時動作，不可冒充原文' WHERE id IN ('nest-root')")
            _add_task(conn, "nest-mid", "beta", "中層模組容器", state="waiting", last_at=t0 + 21, sort_key=21.0, handoff_ref="parent=nest-root")
            _add_task(conn, "nest-leaf1", "beta", "葉節點 PR 1", state="closed", last_at=t0 + 22, sort_key=22.0, handoff_ref="parent=nest-mid|pr=301|split_rationale=拆葉子 1")
            _add_task(conn, "nest-leaf2", "beta", "葉節點 PR 2", state="running", last_at=t0 + 23, sort_key=23.0, handoff_ref="parent=nest-mid|split_rationale=拆葉子 2")
            _add_task(conn, "nest-c2", "beta", "直屬子單 PR 3", state="ready", last_at=t0 + 24, sort_key=24.0, handoff_ref="parent=nest-root|pr_order=custom-end|split_rationale=收尾")

            # 4) Missing parent & cycle
            _add_task(conn, "miss-1", "beta", "缺父子單", state="ready", last_at=t0 + 30, handoff_ref="parent=gone-999")
            _add_task(conn, "loop-a", "beta", "循環 A", state="ready", last_at=t0 + 31, handoff_ref="parent=loop-b")
            _add_task(conn, "loop-b", "beta", "循環 B", state="ready", last_at=t0 + 32, handoff_ref="parent=loop-a")
            conn.commit()

        before_sha = hashlib.sha256(self.db_path.read_bytes()).hexdigest()

        srv = server_mod.bind(0)
        srv.database = self.db_path
        srv.catalog_path = str(ROOT / "fixtures" / "catalog.sample.json")
        srv.csrf = "test-csrf"
        thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            def get_json(path: str) -> dict:
                c = http_client.HTTPConnection("127.0.0.1", srv.server_port, timeout=5)
                try:
                    c.request("GET", path)
                    r = c.getresponse()
                    self.assertEqual(r.status, 200, path)
                    return json.loads(r.read().decode("utf-8"))
                finally:
                    c.close()

            listed = get_json("/api/tasks")
            by_id = {t["id"]: t for t in listed["tasks"]}

            # Formal group summary on /api/tasks (compact: no original_quote/members)
            req_f2 = by_id["f-2"]["requirement"]
            self.assertEqual(req_f2["id"], "grp-formal")
            self.assertEqual(req_f2["source"], "formal")
            self.assertEqual(req_f2["order_index"], 2)
            self.assertEqual(req_f2["order_total"], 3)
            self.assertEqual(req_f2["order_label"], "PR 2/3")
            self.assertEqual(req_f2["completed_count"], 1)
            self.assertTrue(req_f2["has_original_quote"])
            self.assertNotIn("original_quote", req_f2)
            self.assertNotIn("members", req_f2)

            # Formal group detail on /api/tasks/f-2 (full: includes cross-project & closed siblings)
            det_f2 = get_json("/api/tasks/f-2")
            dreq_f2 = det_f2["requirement"]
            self.assertEqual(dreq_f2["original_quote"], "使用者原話：結帳流程必須跨服務驗證。")
            self.assertEqual(dreq_f2["refined_spec"], "## 目標\n\n統一結帳驗收。")
            self.assertEqual(dreq_f2["split_criteria"], "依 Schema / API / Ops 拆三顆 PR")
            self.assertEqual([m["id"] for m in dreq_f2["members"]], ["f-1", "f-2", "f-3"])
            self.assertEqual([m["is_current"] for m in dreq_f2["members"]], [False, True, False])
            self.assertEqual(dreq_f2["members"][0]["state"], "closed")
            self.assertEqual(dreq_f2["members"][0]["pr"], "101")

            # Ancestor formal binding inherited on /api/tasks/anc-c2; anc-root not double-counted; anc-c3 stays in grp-sib
            det_ac2 = get_json("/api/tasks/anc-c2")
            self.assertEqual(det_ac2["requirement"]["id"], "grp-anc")
            self.assertEqual(det_ac2["requirement"]["original_quote"], "祖先保存的不可變原話。")
            self.assertEqual(det_ac2["requirement"]["refined_spec"], "祖先精煉規格。")
            self.assertEqual(det_ac2["requirement"]["split_criteria"], "按層拆單")
            self.assertTrue(det_ac2["requirement"]["has_original_quote"])
            self.assertEqual(det_ac2["requirement"]["parent_id"], "anc-root")
            self.assertTrue(det_ac2["requirement"]["parent_exists"])
            self.assertEqual(det_ac2["requirement"]["root_task_id"], "anc-root")
            self.assertEqual(det_ac2["requirement"]["root_task_title"], "祖先正式容器")
            self.assertTrue(det_ac2["requirement"]["root_exists"])
            # H3: anc-c3 rebound to grp-sib must NOT inflate grp-anc direct_order_total to 3
            self.assertEqual(det_ac2["requirement"]["direct_order_index"], 2)
            self.assertEqual(det_ac2["requirement"]["direct_order_total"], 2)
            self.assertEqual([m["id"] for m in det_ac2["requirement"]["members"]], ["anc-c1", "anc-c2"])
            self.assertEqual(det_ac2["group"]["original_quote"], "祖先保存的不可變原話。")
            self.assertEqual(by_id["anc-c3"]["requirement"]["id"], "grp-sib")
            self.assertEqual(by_id["anc-c3"]["requirement"]["source"], "formal")
            self.assertEqual(by_id["anc-c3"]["requirement"]["direct_order_index"], 1)
            self.assertEqual(by_id["anc-c3"]["requirement"]["direct_order_total"], 1)

            # H2: GET /api/groups/grp-anc requirement members match task detail (exclude parent container, include split children)
            grp_anc_det = get_json("/api/groups/grp-anc")
            self.assertEqual([t["id"] for t in grp_anc_det["tasks"]], ["anc-root"])
            self.assertEqual([m["id"] for m in grp_anc_det["requirement"]["members"]], ["anc-c1", "anc-c2"])
            self.assertEqual(grp_anc_det["requirement"]["order_total"], 2)
            self.assertEqual(grp_anc_det["requirement"]["completed_count"], 1)
            # H5: rebound sibling in grp-sib still reports parent_exists=True matching /api/tasks/anc-c3
            grp_sib_det = get_json("/api/groups/grp-sib")
            self.assertEqual(grp_sib_det["tasks"][0]["id"], "anc-c3")
            self.assertEqual(grp_sib_det["tasks"][0]["requirement"]["parent_id"], "anc-root")
            self.assertTrue(grp_sib_det["tasks"][0]["requirement"]["parent_exists"])
            det_ac3 = get_json("/api/tasks/anc-c3")
            self.assertTrue(det_ac3["requirement"]["parent_exists"])

            # Nested split: leaf preserves direct_order_index/total (1/2) AND root order_total (3, excluding nest-root & nest-mid)
            det_leaf1 = get_json("/api/tasks/nest-leaf1")
            lreq = det_leaf1["requirement"]
            self.assertEqual(lreq["source"], "split")
            self.assertEqual(lreq["parent_id"], "nest-mid")
            self.assertEqual(lreq["parent_title"], "中層模組容器")
            self.assertTrue(lreq["parent_exists"])
            self.assertEqual(lreq["root_task_id"], "nest-root")
            self.assertEqual(lreq["root_task_title"], "巢狀原始需求")
            self.assertTrue(lreq["root_exists"])
            self.assertEqual(lreq["direct_order_index"], 1)
            self.assertEqual(lreq["direct_order_total"], 2)
            self.assertEqual(lreq["order_total"], 3)
            self.assertEqual(lreq["completed_count"], 1)
            self.assertEqual(lreq["order_label"], "PR 1/2")
            self.assertFalse(lreq["has_original_quote"])
            self.assertEqual(lreq["original_quote"], "")
            self.assertNotIn("動態更新", lreq["original_quote"])
            self.assertEqual([m["id"] for m in lreq["members"]], ["nest-leaf1", "nest-leaf2", "nest-c2"])
            self.assertEqual(by_id["nest-c2"]["requirement"]["order_label"], "PR custom-end")

            # Missing parent & cycle degrade cleanly (H5: parent_exists=False, root_exists=False)
            det_miss = get_json("/api/tasks/miss-1")
            self.assertEqual(det_miss["requirement"]["parent_id"], "gone-999")
            self.assertFalse(det_miss["requirement"]["parent_exists"])
            self.assertEqual(det_miss["requirement"]["root_task_id"], "gone-999")
            self.assertEqual(det_miss["requirement"]["root_task_title"], "")
            self.assertFalse(det_miss["requirement"]["root_exists"])
            self.assertFalse(det_miss["requirement"]["has_original_quote"])
            det_loop = get_json("/api/tasks/loop-a")
            self.assertIsNotNone(det_loop["requirement"])
            self.assertEqual(det_loop["requirement"]["source"], "split")

            # /api/groups & /api/groups/<id> also expose requirement cleanly
            grps = get_json("/api/groups?include_closed=1&infer_legacy=1")
            grp_formal = next(g for g in grps["groups"] if g["id"] == "grp-formal")
            self.assertEqual(grp_formal["tasks"][1]["requirement"]["order_label"], "PR 2/3")
            ungrouped_all = (
                [t for sg in grps["legacy"]["inferred_groups"] for t in sg["tasks"]]
                + grps["legacy"]["standalone_open"]
                + grps["legacy"]["closed_ungrouped"]
            )
            ug_by_id = {t["id"]: t for t in ungrouped_all}
            self.assertEqual(ug_by_id["nest-leaf1"]["group_id"], "nest-root")
            self.assertEqual(ug_by_id["nest-leaf1"]["requirement"]["order_label"], "PR 1/2")
            self.assertEqual(ug_by_id["nest-leaf1"]["requirement"]["root_task_title"], "巢狀原始需求")

            grp_det = get_json("/api/groups/grp-formal")
            self.assertEqual(grp_det["requirement"]["original_quote"], "使用者原話：結帳流程必須跨服務驗證。")
            self.assertEqual([m["id"] for m in grp_det["requirement"]["members"]], ["f-1", "f-2", "f-3"])
            self.assertEqual(grp_det["tasks"][1]["requirement"]["members"][1]["is_current"], True)
        finally:
            server_mod.stop_live(srv)
            srv.shutdown()
            srv.server_close()

        after_sha = hashlib.sha256(self.db_path.read_bytes()).hexdigest()
        self.assertEqual(before_sha, after_sha, "Read-only requirement APIs must never mutate SQLite bytes")

    def test_requirement_index_degrades_cleanly_without_006_tables(self) -> None:
        tmp2 = tempfile.TemporaryDirectory(prefix="tt-no006-req-")
        self.addCleanup(tmp2.cleanup)
        db_path = Path(tmp2.name) / "no006.sqlite3"
        conn = sqlite3.connect(str(db_path))
        conn.executescript((SRC / "tt" / "schema.sql").read_text(encoding="utf-8"))
        conn.commit()
        conn.close()
        migrate.ensure_migrated(db_path)
        t0 = _ts(2026, 12, 20, 12, 0)
        with sqlite3.connect(str(db_path)) as conn:
            _add_task(conn, "p-no006", "alpha", "無 006 原始需求", state="waiting", last_at=t0)
            _add_task(conn, "c-no006-1", "alpha", "子單 1", state="closed", last_at=t0 + 1, sort_key=1.0, handoff_ref="parent=p-no006|pr=55")
            _add_task(conn, "c-no006-2", "alpha", "子單 2", state="running", last_at=t0 + 2, sort_key=2.0, handoff_ref="parent=p-no006|split_rationale=缺表相容")
            conn.commit()
        before_sha = hashlib.sha256(db_path.read_bytes()).hexdigest()
        db = store_mod.connection(db_path, readonly=True)
        try:
            listed = store_mod.read(db, None, "tasks", now=t0 + 100)
            detail = store_mod.read(db, "c-no006-2", "tasks", now=t0 + 100, full_requirement=True)
        finally:
            db.close()
        by_id = {t["id"]: t for t in listed["tasks"]}
        self.assertEqual(by_id["c-no006-2"]["requirement"]["order_label"], "PR 2/2")
        self.assertEqual(by_id["c-no006-2"]["requirement"]["completed_count"], 1)
        self.assertEqual(detail["requirement"]["original_quote"], "")
        self.assertFalse(detail["requirement"]["has_original_quote"])
        self.assertEqual(detail["requirement"]["root_task_id"], "p-no006")
        self.assertEqual([m["id"] for m in detail["requirement"]["members"]], ["c-no006-1", "c-no006-2"])
        self.assertEqual(before_sha, hashlib.sha256(db_path.read_bytes()).hexdigest())

    def test_h1_sync_cli_split_format_inherits_formal_ancestor_quote_and_nested_int_pr_order(self) -> None:
        t0 = _ts(2026, 12, 20, 14, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            # H1: real sync_cli.py split metadata carrying parent=root|group_id=root|group_title=...|pr_order=1/2
            _add_task(conn, "sync-root", "alpha", "舊標題", state="waiting", last_at=t0)
            groups_mod.create_group(
                conn, group_id="grp-sync-root", project="alpha", title="正式需求群組標題",
                original_quote="正式不可變原話：完整同步 split 子單。",
                refined_spec="精煉規格內容",
                split_criteria="按層切分",
                source="cli", now=t0,
            )
            groups_mod.attach_tasks(conn, "grp-sync-root", ["sync-root"], split_rationale="根需求", pr_order=10, source="cli", now=t0)
            _add_task(
                conn, "sync-c1", "alpha", "子單一", state="closed", last_at=t0 + 1, sort_key=1.0,
                handoff_ref="parent=sync-root|group_id=sync-root|group_title=舊標題|pr_order=1/2|split_rationale=第一刀",
            )
            _add_task(
                conn, "sync-c2", "alpha", "子單二", state="running", last_at=t0 + 2, sort_key=2.0,
                handoff_ref="parent=sync-root|group_id=sync-root|group_title=舊標題|pr_order=2/2|split_rationale=第二刀",
            )

            # H3: nested integer pr_order=2 under mid (2 direct siblings) within 3-PR root
            _add_task(conn, "ni-root", "beta", "巢狀整數根需求", state="waiting", last_at=t0 + 10)
            _add_task(conn, "ni-mid", "beta", "中層容器", state="waiting", last_at=t0 + 11, sort_key=11.0, handoff_ref="parent=ni-root")
            _add_task(conn, "ni-l1", "beta", "葉一", state="closed", last_at=t0 + 12, sort_key=12.0, handoff_ref="parent=ni-mid|pr_order=1")
            _add_task(conn, "ni-l2", "beta", "葉二", state="running", last_at=t0 + 13, sort_key=13.0, handoff_ref="parent=ni-mid|pr_order=2")
            _add_task(conn, "ni-c3", "beta", "直屬收尾", state="ready", last_at=t0 + 14, sort_key=14.0, handoff_ref="parent=ni-root|pr_order=3/3")
            conn.commit()

        db = store_mod.connection(self.db_path, readonly=True)
        try:
            listed = store_mod.read(db, None, "tasks", now=t0 + 100)
            det_c2 = store_mod.read(db, "sync-c2", "tasks", now=t0 + 100, full_requirement=True)
            det_l2 = store_mod.read(db, "ni-l2", "tasks", now=t0 + 100, full_requirement=True)
        finally:
            db.close()

        by_id = {t["id"]: t for t in listed["tasks"]}
        # H1 assertions
        self.assertEqual(by_id["sync-c2"]["group_id"], "grp-sync-root")
        self.assertEqual(by_id["sync-c2"]["group_title"], "正式需求群組標題")
        self.assertTrue(by_id["sync-c2"]["requirement"]["has_original_quote"])
        self.assertEqual(det_c2["requirement"]["id"], "grp-sync-root")
        self.assertEqual(det_c2["requirement"]["title"], "正式需求群組標題")
        self.assertEqual(det_c2["requirement"]["original_quote"], "正式不可變原話：完整同步 split 子單。")
        self.assertEqual([m["id"] for m in det_c2["requirement"]["members"]], ["sync-c1", "sync-c2"])
        self.assertEqual(det_c2["group"]["id"], "grp-sync-root")
        self.assertEqual(det_c2["group"]["original_quote"], "正式不可變原話：完整同步 split 子單。")

        # H3 assertions: integer pr_order=2 under mid (2 direct siblings) -> PR 2/2, while root order_total=3
        self.assertEqual(by_id["ni-l2"]["requirement"]["order_label"], "PR 2/2")
        self.assertEqual(det_l2["requirement"]["order_label"], "PR 2/2")
        self.assertEqual(det_l2["requirement"]["direct_order_index"], 2)
        self.assertEqual(det_l2["requirement"]["direct_order_total"], 2)
        self.assertEqual(det_l2["requirement"]["order_total"], 3)
        self.assertEqual(det_l2["requirement"]["parent_id"], "ni-mid")
        self.assertTrue(det_l2["requirement"]["parent_exists"])
        self.assertEqual(det_l2["requirement"]["root_task_id"], "ni-root")
        self.assertTrue(det_l2["requirement"]["root_exists"])

    def test_h4_single_task_detail_sql_count_is_o1_across_ancestor_depth(self) -> None:
        t0 = _ts(2026, 12, 20, 15, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            # Shallow depth-1 chain: d1-0 <- d1-1
            _add_task(conn, "d1-0", "alpha", "Shallow root", state="waiting", last_at=t0)
            _add_task(conn, "d1-1", "alpha", "Shallow leaf", state="running", last_at=t0 + 1, handoff_ref="parent=d1-0")
            # Deep depth-11 chain: d11-0 <- d11-1 <- ... <- d11-11
            _add_task(conn, "d11-0", "beta", "Deep root", state="waiting", last_at=t0 + 10)
            for depth in range(1, 12):
                _add_task(
                    conn, f"d11-{depth}", "beta", f"Deep node {depth}",
                    state="running" if depth == 11 else "waiting",
                    last_at=t0 + 10 + depth,
                    handoff_ref=f"parent=d11-{depth - 1}",
                )
            conn.commit()

        db = store_mod.connection(self.db_path, readonly=True)
        try:
            sql_d1: list[str] = []
            db.set_trace_callback(sql_d1.append)
            det1 = store_mod.read(db, "d1-1", "tasks", now=t0 + 200, full_requirement=True)
            db.set_trace_callback(None)

            sql_d11: list[str] = []
            db.set_trace_callback(sql_d11.append)
            det11 = store_mod.read(db, "d11-11", "tasks", now=t0 + 200, full_requirement=True)
            db.set_trace_callback(None)
        finally:
            db.close()

        self.assertEqual(det1["requirement"]["root_task_id"], "d1-0")
        self.assertEqual(det11["requirement"]["root_task_id"], "d11-0")
        self.assertEqual(det11["requirement"]["parent_id"], "d11-10")
        self.assertTrue(det11["requirement"]["root_exists"])
        # SQL count must NOT scale with ancestor depth (exact O(1) parity between depth 1 and depth 11)
        self.assertEqual(len(sql_d11), len(sql_d1), f"depth1={len(sql_d1)} depth11={len(sql_d11)}")
        self.assertLessEqual(len(sql_d11), 45)

    def test_m1_requirement_index_avoids_member_duplication_on_summary_lists(self) -> None:
        rows = [{"id": "big-root", "project": "alpha", "title": "Big Epic", "state": "waiting", "last_at": 1000, "sort_key": 0.0, "handoff_ref": ""}]
        for i in range(1, 401):
            rows.append({
                "id": f"big-{i:03d}",
                "project": "alpha",
                "title": f"PR {i}",
                "state": "closed" if i <= 100 else "ready",
                "last_at": 1000 + i,
                "sort_key": float(i),
                "handoff_ref": "parent=big-root",
            })
        # Default summary-only build must NOT copy 400x400 member dicts.
        idx_summary = store_mod.split_groups.build_requirement_index(rows)
        self.assertEqual(len(idx_summary["summary_by_id"]), 400)
        self.assertEqual(idx_summary["detail_by_id"], {})
        self.assertEqual(idx_summary["summary_by_id"]["big-250"]["order_index"], 250)
        self.assertEqual(idx_summary["summary_by_id"]["big-250"]["order_total"], 400)
        self.assertEqual(idx_summary["summary_by_id"]["big-250"]["completed_count"], 100)
        # On-demand detail build produces only the requested task.
        det_one = store_mod.split_groups.build_requirement_detail(idx_summary, "big-250")
        self.assertIsNotNone(det_one)
        assert det_one is not None
        self.assertEqual(len(det_one["members"]), 400)
        self.assertTrue(det_one["members"][249]["is_current"])
        self.assertFalse(det_one["members"][0]["is_current"])
        # Targeted detail_ids builds only that single task's detail.
        idx_one = store_mod.split_groups.build_requirement_index(rows, detail_ids=("big-250",))
        self.assertEqual(list(idx_one["detail_by_id"].keys()), ["big-250"])

    def test_h1_explicit_group_id_referencing_formal_task_consistent_across_all_apis(self) -> None:
        t0 = _ts(2026, 12, 20, 16, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            # 'other' has NO split metadata, but is formally attached to grp-other with an original_quote.
            _add_task(conn, "other", "alpha", "他組父容器", state="waiting", last_at=t0)
            groups_mod.create_group(
                conn, group_id="grp-other", project="alpha", title="他組正式需求",
                original_quote="他組不可變原話：peer 僅靠 group_id=other 亦須繼承。",
                refined_spec="他組精煉規格。",
                split_criteria="他組拆單原則。",
                source="cli", now=t0,
            )
            groups_mod.attach_tasks(conn, "grp-other", ["other"], split_rationale="根需求", pr_order=10, source="cli", now=t0)
            # 'peer' carries ONLY group_id=other (no parent=).
            _add_task(conn, "peer", "alpha", "僅帶 group_id 同伴", state="running", last_at=t0 + 1, handoff_ref="group_id=other")
            conn.commit()

        srv = server_mod.bind(0)
        srv.database = self.db_path
        srv.catalog_path = str(ROOT / "fixtures" / "catalog.sample.json")
        srv.csrf = "test-csrf"
        thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            def get_json(path: str) -> dict:
                c = http_client.HTTPConnection("127.0.0.1", srv.server_port, timeout=5)
                try:
                    c.request("GET", path)
                    r = c.getresponse()
                    self.assertEqual(r.status, 200, path)
                    return json.loads(r.read().decode("utf-8"))
                finally:
                    c.close()

            tasks_list = get_json("/api/tasks")
            peer_list = next(t for t in tasks_list["tasks"] if t["id"] == "peer")
            peer_detail = get_json("/api/tasks/peer")
            groups_list = get_json("/api/groups?include_closed=1&infer_legacy=1")
            grp_other_det = get_json("/api/groups/grp-other")

            self.assertEqual(peer_list["group_id"], "grp-other")
            self.assertEqual(peer_list["requirement"]["id"], "grp-other")
            self.assertTrue(peer_list["requirement"]["has_original_quote"])

            self.assertEqual(peer_detail["group_id"], "grp-other")
            self.assertEqual(peer_detail["requirement"]["id"], "grp-other")
            self.assertEqual(peer_detail["requirement"]["title"], "他組正式需求")
            self.assertEqual(peer_detail["requirement"]["original_quote"], "他組不可變原話：peer 僅靠 group_id=other 亦須繼承。")
            self.assertTrue(peer_detail["requirement"]["has_original_quote"])
            self.assertEqual(peer_detail["group"]["id"], "grp-other")
            self.assertEqual(peer_detail["group"]["original_quote"], "他組不可變原話：peer 僅靠 group_id=other 亦須繼承。")

            ug = (
                [t for sg in groups_list["legacy"]["inferred_groups"] for t in sg["tasks"]]
                + groups_list["legacy"]["standalone_open"]
                + groups_list["legacy"]["closed_ungrouped"]
            )
            peer_ug = next(t for t in ug if t["id"] == "peer")
            self.assertEqual(peer_ug["group_id"], "grp-other")
            self.assertEqual(peer_ug["requirement"]["id"], "grp-other")
            self.assertIn("peer", [m["id"] for m in grp_other_det["requirement"]["members"]])
        finally:
            server_mod.stop_live(srv)
            srv.shutdown()
            srv.server_close()

    def test_h2_trends_excludes_containers_matching_task_detail_while_preserving_kpis(self) -> None:
        now = _ts(2026, 12, 22, 15, 0)
        t0 = _ts(2026, 12, 21, 10, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            # 1) Formal container sync-root + 2 real sync_cli split children (1 closed, 1 running) -> 1/2
            _add_task(conn, "sync-root", "alpha", "正式容器", state="waiting", last_at=t0)
            groups_mod.create_group(
                conn, group_id="grp-sync-root", project="alpha", title="正式需求群組",
                original_quote="正式原話", source="cli", now=t0,
            )
            groups_mod.attach_tasks(conn, "grp-sync-root", ["sync-root"], pr_order=10, source="cli", now=t0)
            _add_task(
                conn, "sync-c1", "alpha", "子單一", state="closed", last_at=t0 + 10, sort_key=1.0,
                handoff_ref="parent=sync-root|group_id=sync-root|group_title=正式容器|pr_order=1/2|pr=501",
            )
            _add_task(
                conn, "sync-c2", "alpha", "子單二", state="running", last_at=t0 + 20, sort_key=2.0,
                handoff_ref="parent=sync-root|group_id=sync-root|group_title=正式容器|pr_order=2/2",
            )

            # 2) Nested split ni-root -> ni-mid -> (ni-l1 closed, ni-l2 running) + ni-c3 ready -> 1/3
            _add_task(conn, "ni-root", "beta", "巢狀根需求", state="waiting", last_at=t0 + 30)
            _add_task(conn, "ni-mid", "beta", "中層容器", state="waiting", last_at=t0 + 31, sort_key=1.0, handoff_ref="parent=ni-root")
            _add_task(conn, "ni-l1", "beta", "葉一", state="closed", last_at=t0 + 32, sort_key=2.0, handoff_ref="parent=ni-mid|pr_order=1|pr=601")
            _add_task(conn, "ni-l2", "beta", "葉二", state="running", last_at=t0 + 33, sort_key=3.0, handoff_ref="parent=ni-mid|pr_order=2")
            _add_task(conn, "ni-c3", "beta", "直屬收尾", state="ready", last_at=t0 + 34, sort_key=4.0, handoff_ref="parent=ni-root|pr_order=3/3")
            conn.commit()

        db = store_mod.connection(self.db_path, readonly=True)
        try:
            det_sync = store_mod.read(db, "sync-c2", "tasks", now=now, full_requirement=True)
            det_ni = store_mod.read(db, "ni-l2", "tasks", now=now, full_requirement=True)
            rep = trends_mod.aggregate(db, days=14, now=now, tz_offset_sec=TZ_TAIPEI, configured_projects=["alpha", "beta"])
        finally:
            db.close()

        proj_by_id = {p["project"]: p for p in rep["projects"]}
        alpha_grp = next(g for g in proj_by_id["alpha"]["groups"] if g["group_id"] == "grp-sync-root")
        beta_grp = next(g for g in proj_by_id["beta"]["groups"] if g["group_id"] == "ni-root")

        # Member sets & completion denominators match /api/tasks/<id> exactly (no sync-root, no ni-mid)
        self.assertEqual([t["id"] for t in alpha_grp["tasks"]], [m["id"] for m in det_sync["requirement"]["members"]])
        self.assertEqual([t["id"] for t in alpha_grp["tasks"]], ["sync-c1", "sync-c2"])
        self.assertEqual(alpha_grp["progress"]["closed"], det_sync["requirement"]["completed_count"])
        self.assertEqual(alpha_grp["progress"]["total"], det_sync["requirement"]["order_total"])
        self.assertEqual((alpha_grp["progress"]["closed"], alpha_grp["progress"]["total"]), (1, 2))
        self.assertNotIn("sync-root", [t["id"] for t in proj_by_id["alpha"]["standalone_tasks"]])

        self.assertEqual([t["id"] for t in beta_grp["tasks"]], [m["id"] for m in det_ni["requirement"]["members"]])
        self.assertEqual([t["id"] for t in beta_grp["tasks"]], ["ni-l1", "ni-l2", "ni-c3"])
        self.assertEqual(beta_grp["progress"]["closed"], det_ni["requirement"]["completed_count"])
        self.assertEqual(beta_grp["progress"]["total"], det_ni["requirement"]["order_total"])
        self.assertEqual((beta_grp["progress"]["closed"], beta_grp["progress"]["total"]), (1, 3))
        self.assertNotIn("ni-mid", [t["id"] for t in proj_by_id["beta"]["standalone_tasks"]])
        self.assertNotIn("ni-root", [t["id"] for t in proj_by_id["beta"]["standalone_tasks"]])

        # Project-level KPI contract stays intact
        self.assertEqual(rep["summary"]["pr_count"], 2)
        self.assertEqual(rep["summary"]["delivered_tasks"], 2)
        self.assertEqual(proj_by_id["alpha"]["open_tasks"], 2)
        self.assertEqual(proj_by_id["beta"]["open_tasks"], 4)


class TrendsApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="tt-trends-api-test-")
        self.addCleanup(self.tmp.cleanup)
        self.db_path = _make_db(Path(self.tmp.name))

    def test_empty_db_returns_zeroed_trends_without_nan_or_error(self) -> None:
        now = _ts(2026, 12, 22, 14, 0)
        db = store_mod.connection(self.db_path, readonly=True)
        try:
            rep = trends_mod.aggregate(db, days=14, now=now, tz_offset_sec=TZ_TAIPEI, configured_projects=[])
        finally:
            db.close()
        self.assertEqual(rep["summary"]["pr_count"], 0)
        self.assertEqual(rep["summary"]["delivered_tasks"], 0)
        self.assertEqual(rep["summary"]["local_delivered_tasks"], 0)
        self.assertEqual(rep["comparison"]["pr_count"]["delta_pct"], None)
        self.assertEqual(len(rep["series"]), 14)
        self.assertEqual(rep["projects"], [])

    def test_dedup_prs_honest_local_separation_tz_boundary_case_merge_and_residual_filter(self) -> None:
        now = _ts(2026, 12, 22, 15, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            # Cross-day local timezone boundary: Dec 21 23:59 vs Dec 22 00:01 (UTC+8).
            _add_task(conn, "a-parent", "alpha", "Alpha Core Sprint", state="closed", last_at=_ts(2026, 12, 22, 0, 5), handoff_ref="stage=done")
            _add_task(conn, "a-pr1", "alpha", "PR 1: Data layer", state="closed", last_at=_ts(2026, 12, 21, 23, 59), sort_key=1.0, handoff_ref="parent=a-parent|pr=#42|merge_sha=aaaa11112222")
            # Same PR #42 referenced via GitHub URL on a second task -> deduplicates to 1 unique PR!
            _add_task(conn, "a-pr1-dup", "alpha", "PR 1 follow-up", state="closed", last_at=_ts(2026, 12, 22, 0, 1), sort_key=2.0, handoff_ref="parent=a-parent|pr=https://github.com/org/repo/pull/42")
            _add_task(conn, "a-pr2", "alpha", "PR 2: UI layer", state="closed", last_at=_ts(2026, 12, 22, 10, 0), sort_key=3.0, handoff_ref="parent=a-parent|pr=43|split_rationale=Separate UI PR")
            _add_task(conn, "a-local", "alpha", "Local hotfix", state="closed", last_at=_ts(2026, 12, 21, 18, 0), handoff_ref="merge_sha=bbbb3333")
            _add_task(conn, "a-wip", "alpha", "Active WIP", state="running", last_at=_ts(2026, 12, 22, 12, 0), handoff_ref="stage=dev")
            _add_task(conn, "a-dec", "alpha", "Owner Decision", state="decision", last_at=_ts(2026, 12, 22, 13, 0), handoff_ref="stage=spec")

            # Case-insensitive merge: Beta-Team + beta-team -> single canonical Beta-Team.
            _add_task(conn, "vt-1", "Beta-Team", "Beta-Team PR 7", state="closed", last_at=_ts(2026, 12, 21, 12, 0), handoff_ref="pr=7")
            _add_task(conn, "vt-2", "beta-team", "beta-team local", state="closed", last_at=_ts(2026, 12, 21, 13, 0), handoff_ref=None)

            # Previous 7-day window task (Dec 10) for comparison delta test.
            _add_task(conn, "a-prev", "alpha", "Prev window local", state="closed", last_at=_ts(2026, 12, 10, 12, 0), handoff_ref=None)

            # Residual test project with 0 open tasks -> must be filtered out!
            _add_task(conn, "smoke-1", "smoke", "Smoke test task", state="closed", last_at=_ts(2026, 12, 21, 14, 0), handoff_ref=None)

            # Archived project -> must be filtered out!
            conn.execute("INSERT INTO project(id, label, description, archived, created_at, updated_at) VALUES ('old-tool', 'Old Tool', '', 1, ?, ?)", (now, now))
            _add_task(conn, "old-1", "old-tool", "Archived task", state="closed", last_at=_ts(2026, 12, 21, 15, 0), handoff_ref="pr=99")
            conn.commit()

        db = store_mod.connection(self.db_path, readonly=True)
        try:
            rep7 = trends_mod.aggregate(db, days=7, now=now, tz_offset_sec=TZ_TAIPEI, configured_projects=["alpha"])
            rep_vt = trends_mod.aggregate(db, days=7, project="beta-team", now=now, tz_offset_sec=TZ_TAIPEI, configured_projects=["alpha"])
        finally:
            db.close()

        # Verify residual & archived projects excluded, Beta-Team merged.
        proj_names = [p["project"] for p in rep7["projects"]]
        self.assertEqual(proj_names, ["alpha", "Beta-Team"])

        # Unique PRs: alpha (#42, #43) + Beta-Team (#7) = 3 unique PRs (NOT 4!).
        # Delivered tasks in 7d: alpha (5 closed: a-parent, a-pr1, a-pr1-dup, a-pr2, a-local) + Beta-Team (2 closed) = 7.
        # Local delivered (no PR): a-parent, a-local, vt-2 = 3.
        self.assertEqual(rep7["summary"]["pr_count"], 3)
        self.assertEqual(rep7["summary"]["delivered_tasks"], 7)
        self.assertEqual(rep7["summary"]["local_delivered_tasks"], 3)
        self.assertEqual(rep7["summary"]["in_progress_count"], 1)
        self.assertEqual(rep7["summary"]["decision_count"], 1)

        # Series buckets sum invariants & timezone boundary split (Dec 21 vs Dec 22).
        self.assertEqual(sum(b["pr_count"] for b in rep7["series"]), 3)
        self.assertEqual(sum(b["total_delivered"] for b in rep7["series"]), 7)
        self.assertEqual(sum(b["local_delivered"] for b in rep7["series"]), 3)
        by_date = {b["date"]: b for b in rep7["series"]}
        # Dec 21 has: a-pr1 (23:59), a-local (18:00), vt-1 (12:00), vt-2 (13:00) -> 4 total delivered!
        # Dec 22 has: a-parent (00:05), a-pr1-dup (00:01), a-pr2 (10:00) -> 3 total delivered!
        self.assertEqual(by_date["2026-12-21"]["total_delivered"], 4)
        self.assertEqual(by_date["2026-12-22"]["total_delivered"], 3)
        # Deduplicated PR #42 takes latest timestamp (Dec 22 00:01), plus #43 (Dec 22) -> 2 PRs on Dec 22, 1 PR (#7) on Dec 21.
        self.assertEqual(by_date["2026-12-21"]["pr_count"], 1)
        self.assertEqual(by_date["2026-12-22"]["pr_count"], 2)

        # Period comparison: previous 7d had 0 PRs (delta_pct=None!) and 1 local delivered task (+600%).
        self.assertEqual(rep7["comparison"]["pr_count"]["previous"], 0)
        self.assertIsNone(rep7["comparison"]["pr_count"]["delta_pct"])
        self.assertEqual(rep7["comparison"]["delivered_tasks"]["previous"], 1)
        self.assertEqual(rep7["comparison"]["delivered_tasks"]["delta"], 6)
        self.assertEqual(rep7["comparison"]["delivered_tasks"]["delta_pct"], 600.0)

        # Alpha project groups expand original requirement -> ordered split PR children.
        alpha_p = rep7["projects"][0]
        self.assertEqual(len(alpha_p["groups"]), 1)
        grp = alpha_p["groups"][0]
        self.assertEqual(grp["group_id"], "a-parent")
        self.assertEqual(grp["title"], "Alpha Core Sprint")
        self.assertEqual([t["id"] for t in grp["tasks"]], ["a-pr1", "a-pr1-dup", "a-pr2"])
        self.assertEqual([t["pr_order"] for t in grp["tasks"]], ["1/3", "2/3", "3/3"])
        self.assertEqual(grp["tasks"][2]["split_rationale"], "Separate UI PR")

        # Single-project case-insensitive filter (?project=beta-team -> canonical Beta-Team).
        self.assertEqual(rep_vt["project"], "Beta-Team")
        self.assertEqual(len(rep_vt["projects"]), 1)
        self.assertEqual(rep_vt["projects"][0]["project"], "Beta-Team")
        self.assertEqual(rep_vt["summary"]["pr_count"], 1)
        self.assertEqual(rep_vt["summary"]["delivered_tasks"], 2)
        self.assertEqual(rep_vt["summary"]["local_delivered_tasks"], 1)

    def test_all_window_switches_to_weekly_granularity_beyond_45_days(self) -> None:
        now = _ts(2026, 12, 22, 12, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            _add_task(conn, "old-1", "alpha", "Early work", state="closed", last_at=_ts(2026, 9, 1, 10, 0), handoff_ref="pr=1")
            _add_task(conn, "new-1", "alpha", "Recent work", state="closed", last_at=_ts(2026, 12, 21, 10, 0), handoff_ref="pr=2")
            conn.commit()
        db = store_mod.connection(self.db_path, readonly=True)
        try:
            rep_all = trends_mod.aggregate(db, days="all", now=now, tz_offset_sec=TZ_TAIPEI, configured_projects=["alpha"])
        finally:
            db.close()
        self.assertEqual(rep_all["granularity"], "week")
        self.assertIsNone(rep_all["comparison"])
        self.assertEqual(rep_all["summary"]["pr_count"], 2)
        self.assertEqual(sum(b["pr_count"] for b in rep_all["series"]), 2)

    def test_http_endpoint_get_api_trends_and_validation(self) -> None:
        now = _ts(2026, 12, 22, 12, 0)
        with sqlite3.connect(str(self.db_path)) as conn:
            _add_task(conn, "t-1", "alpha", "HTTP PR", state="closed", last_at=now - 3600, handoff_ref="pr=12")
            conn.commit()

        srv = server_mod.bind(0)
        srv.database = self.db_path
        srv.catalog_path = str(ROOT / "fixtures" / "catalog.sample.json")
        srv.csrf = "test-csrf"
        thread = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            conn_http = http_client.HTTPConnection("127.0.0.1", srv.server_port, timeout=5)
            conn_http.request("GET", "/api/trends?days=14")
            resp = conn_http.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("Cache-Control"), "no-store")
            self.assertEqual(body["summary"]["pr_count"], 1)

            conn_http.request("GET", "/api/trends?days=999")
            bad = conn_http.getresponse()
            bad.read()
            self.assertEqual(bad.status, 400)

            conn_http.request("GET", "/api/trends?days=14&project=bad/path")
            bad2 = conn_http.getresponse()
            bad2.read()
            self.assertEqual(bad2.status, 400)
            conn_http.close()
        finally:
            server_mod.stop_live(srv)
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
