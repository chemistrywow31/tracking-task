"""PR-1A2 acceptance tests: metrics engine, honest backfill, interval mutual exclusion, bottleneck priority & compat."""
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest import mock
import uuid

from ttenv import BIN, load  # noqa: E402
from tt import groups, metrics
from tt.ui import store

core = load('track')
NOW = 1_800_000_000
TECH = re.compile(r'state=|wait_for|term_idle|runner|draft_rev|body_hash|sha256|\bbytes?\b|\bKB\b|_[a-z]+_|'
                  r'needs_migration|too_many|invalid|\{1,64\}|\[A-Za-z|[A-Za-z]+=')
EN_UNITS = re.compile(r'\d\s*(?:h|m|min|mins|hr|hrs|s|sec|d)\b', re.I)


def rid():
    return str(uuid.uuid4())


def ns(**kw):
    return argparse.Namespace(**kw)


class BaseMetricsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.path = self.dir / 'tasks.sqlite3'
        db = core['connect'](self.path)
        db.close()

    def install_006(self):
        self.assertIn(groups.apply_006(self.path), ('applied', 'already_applied'))

    def open_db(self, readonly=False):
        db = core['connect'](self.path, readonly=readonly, migrate=False)
        self.addCleanup(db.close)
        return db

    def track(self, *args):
        return subprocess.run([str(BIN / 'track'), '--db', str(self.path), *args], capture_output=True, text=True)

    def ok(self, *args):
        r = self.track(*args)
        self.assertEqual(r.returncode, 0, f'args={args}\nstderr={r.stderr}\nstdout={r.stdout}')
        self.assertEqual(r.stderr, '')
        return json.loads(r.stdout)

    def err(self, code_exit, error_code, *args):
        r = self.track(*args)
        self.assertEqual(r.returncode, code_exit, f'args={args}\nstderr={r.stderr}\nstdout={r.stdout}')
        self.assertEqual(r.stdout, '')
        payload = json.loads(r.stderr.strip())
        self.assertEqual(payload['error'], error_code, payload)
        return payload

    def seed_task(self, db, tid, *, project='demo', state='ready', driver='codex', term=None, run_id=None,
                  wait_for=None, last_at=NOW, check_at=NOW, baseline=NOW, paused=0, paused_at=None,
                  handoff_ref=None, segment='dev', runner='unknown', term_idle=0, title=None):
        db.execute("""INSERT INTO task(id,project,title,state,driver,term,run_id,wait_for,next_action,last_action,
            last_at,check_at,handoff_ref,baseline,paused,paused_at,segment,runner,term_idle)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (tid, project, title or f'任務 {tid}', state, driver, term, run_id or f'{tid}-r1', wait_for,
             '下一步', 'seed', last_at, check_at, handoff_ref, baseline, paused, paused_at, segment, runner, term_idle))

    def add_event(self, db, tid, kind, at, *, run_id=None, source='gg', key=None, ref=''):
        db.execute('INSERT INTO event VALUES (?,?,?,?,?,?,?,?)',
                   (source, key or rid(), tid, run_id, kind, at, at, ref))


class HonestyBoundaryTests(BaseMetricsTest):
    """Spec §6.2 test 1: zero-fabrication boundaries for missing events, overwritten baseline, progress-only, unstarted."""

    def test_honest_nulls_and_never_fabricates(self):
        self.install_006()
        db = self.open_db()
        with core['transaction'](db):
            # 1. Zero-event task (even with baseline, last_at, driver='codex', and a group_attach audit event).
            self.seed_task(db, 't-zero', state='closed', driver='codex', baseline=NOW - 500, last_at=NOW - 100)
            groups.create_group(db, group_id='grp-h', project='demo', title='邊界群組', now=NOW - 50)
            groups.attach_tasks(db, 'grp-h', ['t-zero'], now=NOW - 40)

            # 2. Task where dispatch overwrote baseline > min(event.happened_at).
            self.seed_task(db, 't-base', state='closed', baseline=NOW - 100, last_at=NOW - 10)
            self.add_event(db, 't-base', 'add', NOW - 1000, run_id='r1', source='track-add')
            self.add_event(db, 't-base', 'dispatch', NOW - 100, run_id='r2')
            self.add_event(db, 't-base', 'DONE', NOW - 40, run_id='r2', source='hook')
            self.add_event(db, 't-base', 'merged', NOW - 10, run_id='r2', source='merge')

            # 3. Non-add first event with overwritten baseline -> created_at_source='first_event'.
            self.seed_task(db, 't-first', state='ready', baseline=NOW - 50, last_at=NOW - 20)
            self.add_event(db, 't-first', 'set-state', NOW - 800, run_id='r1', source='action', ref='ready->blocked: wait')
            self.add_event(db, 't-first', 'unlinked', NOW - 600, run_id='r1', source='action', ref='unlinked')

            # 4. Legacy task with ONLY progress + merged (no dispatch/receipt) -> active_run_sec MUST be None.
            self.seed_task(db, 't-prog', state='closed', baseline=NOW - 400, last_at=NOW - 100)
            self.add_event(db, 't-prog', 'add', NOW - 500, run_id='r1', source='track-add')
            self.add_event(db, 't-prog', 'progress', NOW - 300, run_id='r1', source='progress')
            self.add_event(db, 't-prog', 'merged', NOW - 100, run_id='r1', source='merge')

            # 5. Dangling dispatch with no close event on a closed task (closed_at only via MERGED milestone).
            self.seed_task(db, 't-dangle', state='closed', baseline=NOW - 400, last_at=NOW - 50)
            self.add_event(db, 't-dangle', 'add', NOW - 500, run_id='r1', source='track-add')
            self.add_event(db, 't-dangle', 'dispatch', NOW - 400, run_id='r1')
            db.execute("INSERT INTO milestone VALUES ('t-dangle','MERGED','r1','abc1234',?)", (NOW - 80,))

            # 6. Unstarted open task -> stale_sec is None, queue_pending is True.
            self.seed_task(db, 't-queue', state='ready', last_at=NOW - 600)
            self.add_event(db, 't-queue', 'add', NOW - 600, run_id='r1', source='track-add')

            # 7. Unmatched hook noise (task_id IS NULL) must never pollute metrics.
            self.add_event(db, None, 'DONE', NOW - 9999, source='hook')

            # 8. Harness resolution: locked model_claim > task_model > None (never task.driver); handoff_ref fallback.
            self.seed_task(db, 't-har', state='ready', driver='codex', handoff_ref='briefs/demo/handoff-x.md')
            db.execute("""INSERT INTO task_model VALUES ('t-har','dev','claude','m1','high','cli',NULL,'v1',?)""", (NOW,))
            self.add_event(db, 't-har', 'add', NOW - 200, run_id='r1', source='track-add')

            res = metrics.backfill_all(db, now=NOW)
            self.assertEqual(res['scanned'], 7)
            self.assertEqual(res['written'], 7)

        view = lambda tid: metrics.task_metrics_view(db, core['one'](db, tid), now=NOW)

        z = view('t-zero')
        for k in ('created_at', 'started_at', 'closed_at', 'queue_sec', 'active_run_sec', 'blocked_sec',
                  'blocked_ratio', 'stage_dwell_sec', 'lead_sec', 'elapsed_sec', 'stale_sec', 'last_harness'):
            self.assertIsNone(z[k], f't-zero.{k} must be None, got {z[k]!r}')
        self.assertEqual((z['created_at_source'], z['queue_pending'], z['metrics_quality']), ('unknown', False, 'unknown'))

        b = view('t-base')
        self.assertEqual((b['created_at'], b['created_at_source'], b['started_at'], b['closed_at']),
                         (NOW - 1000, 'exact', NOW - 100, NOW - 10))
        self.assertEqual((b['queue_sec'], b['queue_pending'], b['active_run_sec'], b['lead_sec'], b['elapsed_sec']),
                         (900, False, 60, 990, None))
        self.assertEqual((b['dispatch_count'], b['review_rounds'], b['metrics_quality']), (1, 1, 'backfilled'))
        self.assertIsNone(b['blocked_ratio'])

        f = view('t-first')
        self.assertEqual((f['created_at'], f['created_at_source'], f['blocked_sec']), (NOW - 800, 'first_event', 200))
        self.assertEqual(f['blocked_ratio'], round(200 / 800, 4))

        p = view('t-prog')
        self.assertEqual((p['created_at'], p['started_at'], p['closed_at']), (NOW - 500, NOW - 300, NOW - 100))
        self.assertIsNone(p['active_run_sec'])
        self.assertEqual(p['metrics_quality'], 'partial')

        dg = view('t-dangle')
        self.assertEqual(dg['closed_at'], NOW - 80)
        self.assertIsNone(dg['active_run_sec'])
        self.assertEqual(dg['metrics_quality'], 'partial')

        q = view('t-queue')
        self.assertEqual((q['queue_sec'], q['queue_pending'], q['elapsed_sec']), (600, True, 600))
        self.assertIsNone(q['stale_sec'])
        self.assertIsNone(q['active_run_sec'])

        h = view('t-har')
        self.assertEqual((h['last_harness'], h['handoff_count']), ('claude', 1))


class ActiveBlockedMutualExclusionTests(BaseMetricsTest):
    """Spec §6.2 test 2: live hooks maintain strictly mutually exclusive active_run_sec & blocked_sec across full flow."""

    def test_full_lifecycle_hooks_and_signal_isolation(self):
        self.install_006()
        db = self.open_db()
        T0 = NOW - 2000
        term = 'term_11223344'

        def assert_exclusive(tid):
            row = db.execute('SELECT active_segment_since, blocked_segment_since FROM task_metrics WHERE task_id=?', (tid,)).fetchone()
            self.assertIsNotNone(row)
            self.assertFalse(row[0] is not None and row[1] is not None, f'overlap detected: {tuple(row)}')

        # Seed parent so unlink can move blocked(parent-closed) -> ready cleanly.
        with core['transaction'](db):
            core['add_task'](db, ns(task='demo-par', project='demo', title='父任務', state='ready',
                                    next_action='先跑', term=None, parent={}, segment='dev', needs=None,
                                    new_project=True, group=None), T0, '父任務', '先跑')
            core['add_task'](db, ns(task='demo-main', project='demo', title='主流程任務', state='ready',
                                    next_action='開始', term=None, parent={}, segment='dev', needs=None,
                                    new_project=False, group=None), T0, '主流程任務', '開始')
        assert_exclusive('demo-main')

        # 1. dispatch at T0+100 (ready -> claiming)
        with core['transaction'](db):
            core['handle_command'](db, ns(command='dispatch', task='demo-main', expect_rev=1, request='req-1',
                                          require_route=False), T0 + 100)
        assert_exclusive('demo-main')

        # 2. receipt at T0+120 (claiming -> running)
        with core['transaction'](db):
            core['handle_command'](db, ns(command='receipt', task='demo-main', expect_rev=2, request='req-1',
                                          term=term, session='sess-1'), T0 + 120)
        assert_exclusive('demo-main')

        # 3. pause at T0+200 (running p=0 -> p=1): settles active=100s, opens blocked at T0+200
        with core['transaction'](db):
            store.mutate(db, 'demo-main', 'pause', dict(request_id=rid()), 'track-ui', T0 + 200)
        assert_exclusive('demo-main')
        v_paused = metrics.task_metrics_view(db, core['one'](db, 'demo-main'), now=T0 + 350)
        self.assertEqual((v_paused['active_run_sec'], v_paused['blocked_sec']), (100, 150))

        # 4. resume at T0+500 (running p=1 -> p=0): settles blocked=300s, reopens active at T0+500
        with core['transaction'](db):
            store.mutate(db, 'demo-main', 'resume', dict(request_id=rid()), 'track-ui', T0 + 500)
        assert_exclusive('demo-main')
        v_res = metrics.task_metrics_view(db, core['one'](db, 'demo-main'), now=T0 + 600)
        self.assertEqual((v_res['active_run_sec'], v_res['blocked_sec']), (200, 300))

        # 5. set-state blocked at T0+700 (via cleared/null term on running): settles active=300s, opens blocked at T0+700
        with core['transaction'](db):
            db.execute("UPDATE task SET term=NULL WHERE id='demo-main'")
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='set-state', task='demo-main', expect_rev=t['rev'], state='blocked',
                                          reason='等待外部驗證', next_action=None, wait_for='parent-closed:demo-par:abandoned' if False else None),
                                   T0 + 700)
        assert_exclusive('demo-main')
        m_before_meta = db.execute('SELECT state_entered_at, last_progress_at FROM task_metrics WHERE task_id=?', ('demo-main',)).fetchone()
        self.assertEqual(tuple(m_before_meta), (T0 + 700, T0 + 120))

        # 6. set-next (T0+800) & set-title (T0+850) MUST NOT alter state_entered_at or last_progress_at!
        with core['transaction'](db):
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='set-next', task='demo-main', expect_rev=t['rev'], text='新下一步說明'), T0 + 800)
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='set-title', task='demo-main', expect_rev=t['rev'], title='新標題'), T0 + 850)
        m_after_meta = db.execute('SELECT state_entered_at, last_progress_at FROM task_metrics WHERE task_id=?', ('demo-main',)).fetchone()
        self.assertEqual(tuple(m_after_meta), (T0 + 700, T0 + 120))
        v_blk = metrics.task_metrics_view(db, core['one'](db, 'demo-main'), now=T0 + 900)
        self.assertEqual((v_blk['stage_dwell_sec'], v_blk['stale_sec']), (200, 780))

        # 7. Attach dep + park as parent-closed so `unlink` transitions blocked -> ready at T0+1000 (settles blocked=600s).
        with core['transaction'](db):
            db.execute("INSERT INTO dep VALUES ('demo-main','demo-par','MERGED','demo-par-r1')")
            db.execute("UPDATE task SET wait_for='parent-closed:demo-par:abandoned' WHERE id='demo-main'")
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='unlink', task='demo-main', expect_rev=t['rev'], parent='demo-par',
                                          reason='解除前置'), T0 + 1000)
        assert_exclusive('demo-main')
        self.assertEqual(core['one'](db, 'demo-main')['state'], 'ready')

        # 8. Second dispatch at T0+1100 -> receipt at T0+1120 -> progress at T0+1200 -> consume DONE at T0+1400 -> merged at T0+1600.
        with core['transaction'](db):
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='dispatch', task='demo-main', expect_rev=t['rev'], request='req-2',
                                          require_route=False), T0 + 1100)
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='receipt', task='demo-main', expect_rev=t['rev'], request='req-2',
                                          term=term, session='sess-2'), T0 + 1120)
            t = core['one'](db, 'demo-main')
            core['handle_command'](db, ns(command='progress', task='demo-main', expect_rev=t['rev'], request='req-2',
                                          evidence='ev-prog-1', handle=term), T0 + 1200)
            # progress keeps state_entered_at (T0+1120) while updating last_progress_at (T0+1200).
            row_p = db.execute('SELECT state_entered_at, last_progress_at FROM task_metrics WHERE task_id=?', ('demo-main',)).fetchone()
            self.assertEqual(tuple(row_p), (T0 + 1120, T0 + 1200))

            ts_done = time.strftime('%Y-%m-%dT%H:%M:%S+00:00', time.gmtime(T0 + 1400))
            core['consume'](db, dict(hook='Stop', handle=term, session='sess-2', run_id='req-2', ts=ts_done,
                                     eid='h-0123456789ab', kw_lines=['DONE demo-main']), 'hook-20261215.jsonl')
            # Coordinator records reviewed note while already in review -> must NOT double-count review_rounds.
            t = core['one'](db, 'demo-main')
            self.assertEqual(t['state'], 'review')
            core['handle_command'](db, ns(command='note', task='demo-main', expect_rev=t['rev'], kind='reviewed',
                                          evidence='rev-ev-1'), T0 + 1450)
            t = core['one'](db, 'demo-main')
            with mock.patch.dict(core, verify_merge=lambda p, s: None):
                core['handle_command'](db, ns(command='merged', task='demo-main', expect_rev=t['rev'], scope='req-2',
                                              branch='main', evidence='a1b2c3d', shared_receipt=False, reason=None), T0 + 1600)

        assert_exclusive('demo-main')
        final = metrics.task_metrics_view(db, core['one'](db, 'demo-main'), now=T0 + 2000)
        self.assertEqual(final['created_at'], T0)
        self.assertEqual(final['created_at_source'], 'exact')
        self.assertEqual(final['started_at'], T0 + 100)
        self.assertEqual(final['closed_at'], T0 + 1600)
        self.assertEqual(final['queue_sec'], 100)
        self.assertFalse(final['queue_pending'])
        self.assertEqual(final['active_run_sec'], 600)  # (200-100) + (700-500) + (1400-1100)
        self.assertEqual(final['blocked_sec'], 600)     # (500-200) + (1000-700)
        self.assertEqual(final['blocked_ratio'], round(600 / 1600, 4))
        self.assertEqual(final['lead_sec'], 1600)
        self.assertIsNone(final['elapsed_sec'])
        self.assertIsNone(final['stage_dwell_sec'])
        self.assertIsNone(final['stale_sec'])
        self.assertEqual(final['dispatch_count'], 2)
        self.assertEqual(final['review_rounds'], 1)
        self.assertEqual(final['handoff_count'], 0)
        self.assertEqual(final['metrics_quality'], 'exact')

        # Event backfill on the exact same event stream must reproduce the same 600s active & 600s blocked!
        db.execute("DELETE FROM task_metrics WHERE task_id='demo-main'")
        metrics.backfill_all(db, now=T0 + 2000)
        replayed = metrics.task_metrics_view(db, core['one'](db, 'demo-main'), now=T0 + 2000)
        self.assertEqual((replayed['active_run_sec'], replayed['blocked_sec'], replayed['dispatch_count'],
                          replayed['review_rounds'], replayed['metrics_quality']),
                         (600, 600, 2, 1, 'backfilled'))

    def test_store_draft_cards_saved_dep_and_close_hooks(self):
        self.install_006()
        db = self.open_db()
        T0 = NOW - 1000
        term = 'term_22334455'

        # store.mutate create -> draft/save -> draft/ready -> draft/ack -> draft/register
        with core['transaction'](db):
            req_create = rid()
            draft_res = store.mutate(db, None, 'create', dict(request_id=req_create, project='demo', title='草稿任務'), 'ui', T0)
            key = draft_res['id']
            self.assertEqual(metrics.task_metrics_view(db, core['one'](db, key), now=T0 + 50)['metrics_quality'], 'exact')
            d = store.mutate(db, key, 'draft/save', dict(request_id=rid(), body='## 目標\n\n實作功能\n', expected_ui_rev=1), 'ui', T0 + 10)
            store.mutate(db, key, 'draft/ready', dict(request_id=rid(), draft_rev=d['draft_rev'], body_hash=d['body_hash'], expected_ui_rev=2), 'ui', T0 + 20)
            db.execute("UPDATE wake SET delivery='leased', attempts=1, batch_id='b1' WHERE task_id=?", (key,))
            store.mutate(db, key, 'draft/ack', dict(request_id=rid(), version=1, expected_ui_rev=3), 'track-ui', T0 + 30)
            store.mutate(db, key, 'draft/register', dict(request_id=rid(), version=1, expected_ui_rev=4), 'track-ui', T0 + 40)
        v_reg = metrics.task_metrics_view(db, core['one'](db, key), now=T0 + 100)
        self.assertEqual((v_reg['created_at'], v_reg['stage_dwell_sec'], v_reg['queue_sec'], v_reg['queue_pending']),
                         (T0, 60, 100, True))

        # open-card -> card-reply (review) -> segment_advance (spec -> dev) -> dispatch -> SAVED -> receipt -> close
        with core['transaction'](db):
            t = core['one'](db, key)
            core['handle_command'](db, ns(command='open-card', task=key, expect_rev=t['rev'], card='card-1', scope='s1'), T0 + 100)
            core['handle_command'](db, ns(command='card-reply', card='card-1', reply='rep-1', choice='approve'), T0 + 150)
            t = core['one'](db, key)
            self.assertEqual(t['state'], 'review')
            core['segment_advance'](db, key, t['rev'], 'dev', T0 + 200)
            t = core['one'](db, key)
            core['handle_command'](db, ns(command='dispatch', task=key, expect_rev=t['rev'], request='run-dev', require_route=False), T0 + 220)
            t = core['one'](db, key)
            core['handle_command'](db, ns(command='receipt', task=key, expect_rev=t['rev'], request='run-dev', term=term, session='s-dev'), T0 + 230)
            ts_saved = time.strftime('%Y-%m-%dT%H:%M:%S+00:00', time.gmtime(T0 + 320))
            core['consume'](db, dict(hook='Stop', handle=term, session='s-dev', run_id='run-dev', ts=ts_saved,
                                     eid='h-abcdef012345', kw_lines=[f'SAVED {key}']), 'hook-20261215.jsonl')
            t = core['one'](db, key)
            self.assertEqual(t['state'], 'saved')
            core['handle_command'](db, ns(command='receipt', task=key, expect_rev=t['rev'], request='run-dev', term=term, session='s-dev2'), T0 + 400)
            t = core['one'](db, key)
            core['handle_command'](db, ns(command='close', task=key, expect_rev=t['rev'], evidence='ev-c', reason='完成收尾',
                                          close_reason='merged-elsewhere', cascade_children=None), T0 + 500)
        v_end = metrics.task_metrics_view(db, core['one'](db, key), now=T0 + 600)
        self.assertEqual((v_end['active_run_sec'], v_end['handoff_count'], v_end['dispatch_count'], v_end['closed_at']),
                         (200, 1, 1, T0 + 500))  # (320-220) + (500-400) = 200s; saved gap 320..400 excluded!

        # Waiting child unlocked by dep set-needs & close cascade.
        with core['transaction'](db):
            core['add_task'](db, ns(task='p-spec', project='demo', title='規格父項', state='ready', next_action='寫規格',
                                    term=None, parent={}, segment='spec', needs=None, new_project=False, group=None), T0, '規格父項', '寫規格')
            core['add_task'](db, ns(task='c-wait', project='demo', title='等前置子項', state='waiting', next_action='等規格',
                                    term=None, parent={'p-spec': 'MERGED'}, segment='dev', needs=None, new_project=False, group=None), T0 + 10, '等前置子項', '等規格')
            core['milestone'](db, 'p-spec', 'SPEC-READY', 'p-spec-r1', T0 + 50, 'spec-ok')
            # Still waiting on MERGED; dep set-needs -> SPEC-READY unlocks c-wait at T0+110 (blocked_sec = 100s).
            prev = db.execute("SELECT state, paused FROM task WHERE id='c-wait'").fetchone()
            res = core['deps'].set_needs(db, 'c-wait', 'p-spec', 'SPEC-READY', 1, None, T0 + 110)
            core['_hook'](db, 'c-wait', 'dep-set-needs', prev['state'], res['state'], prev['paused'], T0 + 110)
        vc = metrics.task_metrics_view(db, core['one'](db, 'c-wait'), now=T0 + 200)
        self.assertEqual((vc['blocked_sec'], vc['stage_dwell_sec']), (100, 90))

    def test_implicit_start_close_cascade_and_paused_while_blocked(self):
        self.install_006()
        db = self.open_db()
        T0 = NOW - 1000
        term = 'term_33445566'
        with core['transaction'](db):
            # 1. implicit-start (ready + term -> running via progress) increments dispatch_count & starts active segment.
            core['add_task'](db, ns(task='imp-1', project='demo', title='隱式啟動', state='ready', next_action='開始',
                                    term=term, parent={}, segment='dev', needs=None, new_project=True, group=None),
                             T0, '隱式啟動', '開始')
            core['handle_command'](db, ns(command='progress', task='imp-1', expect_rev=1, request='imp-1-r1',
                                          evidence='ev-imp-1', handle=term), T0 + 100)
            v_imp = metrics.task_metrics_view(db, core['one'](db, 'imp-1'), now=T0 + 300)
            self.assertEqual((v_imp['dispatch_count'], v_imp['active_run_sec'], v_imp['queue_sec']), (1, 200, 100))

            # 2. close --cascade-children ready moves waiting child -> ready and settles blocked_sec.
            core['add_task'](db, ns(task='par-c', project='demo', title='父項', state='ready', next_action='跑',
                                    term=None, parent={}, segment='dev', needs=None, new_project=False, group=None),
                             T0, '父項', '跑')
            core['add_task'](db, ns(task='ch-c', project='demo', title='子項', state='waiting', next_action='等',
                                    term=None, parent={'par-c': 'MERGED'}, segment='dev', needs=None, new_project=False, group=None),
                             T0 + 20, '子項', '等')
            core['handle_command'](db, ns(command='close', task='par-c', expect_rev=1, evidence='ev-ab',
                                          reason='放棄父項', close_reason='abandoned', cascade_children='ready'), T0 + 120)
            v_ch = metrics.task_metrics_view(db, core['one'](db, 'ch-c'), now=T0 + 200)
            self.assertEqual((core['one'](db, 'ch-c')['state'], v_ch['blocked_sec']), ('ready', 100))

            # 3. Backfill continuity: blocked task paused then resumed while STILL blocked keeps blocked_sec continuous.
            self.seed_task(db, 'blk-cont', state='blocked', paused=0, last_at=T0 + 100)
            self.add_event(db, 'blk-cont', 'add', T0, source='track-add')
            self.add_event(db, 'blk-cont', 'set-state', T0 + 100, source='action', ref='ready->blocked: hold')
            self.add_event(db, 'blk-cont', 'ui_pause', T0 + 200, source='ui')
            self.add_event(db, 'blk-cont', 'ui_resume', T0 + 350, source='ui')
            metrics.backfill_all(db, now=T0 + 500)
        v_bc = metrics.task_metrics_view(db, core['one'](db, 'blk-cont'), now=T0 + 500)
        self.assertEqual(v_bc['blocked_sec'], 400)  # continuous T0+100 .. T0+500 (never dropped at ui_resume!)


class ScaleBackfillAndIdempotencyTests(BaseMetricsTest):
    """Spec §6.2 test 3: 934 tasks + 5,000+ events backfill < 200 ms, dry-run zero-write, exact row preserved, task untouched."""

    def test_scale_934_tasks_5000_events_perf_and_idempotency(self):
        self.install_006()
        db = self.open_db()
        t_rows, e_rows, m_rows = [], [], []
        base = NOW - 500_000
        # 1 exact live task created via on_transition (must NEVER be overwritten by backfill or --force).
        with core['transaction'](db):
            core['add_task'](db, ns(task='t-exact', project='demo', title='精確記帳任務', state='ready',
                                    next_action='等派工', term=None, parent={}, segment='dev', needs=None,
                                    new_project=True, group=None), base + 10, '精確記帳任務', '等派工')
            # Seed 933 synthetic legacy tasks (total 934) with 5,000+ events.
            for i in range(933):
                tid = f'leg-{i:04d}'
                if i < 50:
                    # 50 zero-event legacy tasks -> metrics_quality='unknown'
                    t_rows.append((tid, 'demo', f'舊任務 {i}', 'closed', 'codex', None, f'{tid}-r1', None,
                                   '已結案', 'seed', base + 50, base + 50, None, base + 100, 0, None, 'dev', 'unknown', 0))
                elif i < 420:
                    # 370 complete lifecycle closed tasks (6 events each = 2,220 events) -> 'backfilled'
                    t0 = base + i * 10
                    t_rows.append((tid, 'demo', f'完整任務 {i}', 'closed', 'codex', None, f'{tid}-r2', None,
                                   '已合併', 'merged', t0 + 500, t0 + 500, None, t0 + 300, 0, None, 'dev', 'unknown', 0))
                    e_rows.extend([
                        ('track-add', f'{tid}-1', tid, f'{tid}-r1', 'add', t0, t0, 'track-add'),
                        ('gg', f'{tid}-2', tid, f'{tid}-r1', 'dispatch', t0 + 50, t0 + 50, 'dispatch'),
                        ('gg', f'{tid}-3', tid, f'{tid}-r1', 'receipt', t0 + 60, t0 + 60, 'receipt'),
                        ('hook', f'{tid}-4', tid, f'{tid}-r1', 'DONE', t0 + 250, t0 + 250, 'h-111111111111'),
                        ('progress', f'{tid}-5', tid, f'{tid}-r1', 'progress', t0 + 150, t0 + 150, 'progress'),
                        ('merge', f'{tid}-6', tid, f'{tid}-r1', 'merged', t0 + 500, t0 + 500, 'merge-receipt'),
                    ])
                    m_rows.append((tid, 'MERGED', f'{tid}-r1', 'abcdef1', t0 + 500))
                else:
                    # 513 partial / open / blocked / progress-only tasks (6 events each = 3,078 events) -> 'partial'
                    t0 = base + i * 10
                    st = 'blocked' if i % 3 == 0 else 'ready'
                    t_rows.append((tid, 'demo', f'未結任務 {i}', st, 'codex', None, f'{tid}-r1', None,
                                   '推進中', 'progress', t0 + 400, t0 + 400, None, t0 + 200, 0, None, 'dev', 'unknown', 0))
                    e_rows.extend([
                        ('track-add', f'{tid}-1', tid, f'{tid}-r1', 'add', t0, t0, 'track-add'),
                        ('progress', f'{tid}-2', tid, f'{tid}-r1', 'progress', t0 + 100, t0 + 100, 'progress'),
                        ('progress', f'{tid}-3', tid, f'{tid}-r1', 'progress', t0 + 200, t0 + 200, 'progress'),
                        ('action', f'{tid}-4', tid, f'{tid}-r1', 'set-next', t0 + 250, t0 + 250, 'next'),
                        ('action', f'{tid}-5', tid, f'{tid}-r1', 'set-title', t0 + 300, t0 + 300, tid),
                        ('action', f'{tid}-6', tid, f'{tid}-r1', 'set-state' if st == 'blocked' else 'set-next',
                         t0 + 350, t0 + 350, 'ready->blocked: hold' if st == 'blocked' else 'next2'),
                    ])
            # Add 200 unmatched hook events with task_id IS NULL (total > 5,400 events).
            for j in range(200):
                e_rows.append(('hook', f'noise-{j}', None, None, 'DONE', base + j, base + j, 'noise'))

            db.executemany("""INSERT INTO task(id,project,title,state,driver,term,run_id,wait_for,next_action,last_action,
                last_at,check_at,handoff_ref,baseline,paused,paused_at,segment,runner,term_idle)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", t_rows)
            db.executemany('INSERT INTO event VALUES (?,?,?,?,?,?,?,?)', e_rows)
            db.executemany('INSERT INTO milestone VALUES (?,?,?,?,?)', m_rows)

        self.assertEqual(db.execute('SELECT count(*) FROM task').fetchone()[0], 934)
        self.assertGreater(db.execute('SELECT count(*) FROM event').fetchone()[0], 5000)
        task_snapshot = db.execute('SELECT * FROM task ORDER BY id').fetchall()
        exact_snapshot = db.execute("SELECT * FROM task_metrics WHERE task_id='t-exact'").fetchone()

        # 1. --dry-run writes NOTHING to task_metrics.
        dry = metrics.backfill_all(db, dry_run=True, now=NOW)
        self.assertTrue(dry['dry_run'])
        self.assertEqual((dry['scanned'], dry['written'], dry['would_write'], dry['skipped_exact']), (934, 0, 933, 1))
        self.assertEqual(db.execute('SELECT count(*) FROM task_metrics').fetchone()[0], 1)
        self.assertEqual(dry['quality'], dict(exact=1, backfilled=370, partial=513, unknown=50))

        # 2. Real backfill must complete in < 200 ms, never modify task table or exact row.
        t_start = time.perf_counter()
        with core['transaction'](db):
            res = metrics.backfill_all(db, dry_run=False, now=NOW)
        elapsed_ms = (time.perf_counter() - t_start) * 1000.0
        self.assertLess(elapsed_ms, 200.0, f'backfill took {elapsed_ms:.1f} ms (limit 200 ms)')
        self.assertEqual((res['scanned'], res['written'], res['skipped_exact']), (934, 933, 1))
        self.assertEqual(db.execute('SELECT count(*) FROM task_metrics').fetchone()[0], 934)
        self.assertEqual(db.execute("SELECT * FROM task_metrics WHERE task_id='t-exact'").fetchone(), exact_snapshot)
        self.assertEqual(db.execute('SELECT * FROM task ORDER BY id').fetchall(), task_snapshot)

        # 3. Second run (force=False) is an idempotent no-op (written=0); --force recomputes non-exact only.
        with core['transaction'](db):
            again = metrics.backfill_all(db, dry_run=False, force=False, now=NOW + 10)
        self.assertEqual((again['written'], again['skipped_exact']), (0, 1))
        with core['transaction'](db):
            forced = metrics.backfill_all(db, dry_run=False, force=True, now=NOW + 20)
        self.assertEqual((forced['written'], forced['skipped_exact']), (933, 1))
        self.assertEqual(db.execute("SELECT * FROM task_metrics WHERE task_id='t-exact'").fetchone(), exact_snapshot)
        self.assertEqual(db.execute('SELECT * FROM task ORDER BY id').fetchall(), task_snapshot)

        # 4. CLI `track metrics backfill` works end-to-end.
        cli_dry = self.ok('metrics', 'backfill', '--dry-run', '--force')
        self.assertEqual((cli_dry['dry_run'], cli_dry['written'], cli_dry['would_write']), (True, 0, 933))
        cli_run = self.ok('metrics', 'backfill')
        self.assertEqual((cli_run['dry_run'], cli_run['written'], cli_run['skipped_exact']), (False, 0, 1))


class BottleneckAndRollupTests(BaseMetricsTest):
    """Spec §6.2 test 4: bottleneck priority ladder (owner > blocked > upstream root > review > stale) & pure Chinese."""

    def assert_pure_zh(self, text):
        self.assertIsInstance(text, str)
        self.assertTrue(text.strip())
        self.assertNotRegex(text, TECH, f'technical term leaked in {text!r}')
        self.assertNotRegex(text, EN_UNITS, f'English unit leaked in {text!r}')

    def test_bottleneck_priority_ladder_and_pure_chinese(self):
        self.install_006()
        db = self.open_db()
        with core['transaction'](db):
            groups.create_group(db, group_id='grp-bn', project='demo', title='瓶頸測試群組', now=NOW - 50000)
            # Build 6 open tasks spanning every tier + 1 closed merged task:
            # pr1: upstream root parent (ready, dwell 1h) blocking pr3 (waiting) -> Tier 3 root cause
            self.seed_task(db, 'bn-root', state='ready', last_at=NOW - 3600)
            self.add_event(db, 'bn-root', 'add', NOW - 3600, source='track-add')
            # pr2: decision (Tier 1 owner, dwell 2h)
            self.seed_task(db, 'bn-owner', state='decision', last_at=NOW - 7200)
            self.add_event(db, 'bn-owner', 'open-card', NOW - 7200, source='action')
            # pr3: blocked (Tier 2, dwell 6.5h)
            self.seed_task(db, 'bn-blk', state='blocked', last_at=NOW - 23400)
            self.add_event(db, 'bn-blk', 'set-state', NOW - 23400, source='action', ref='ready->blocked: hold')
            # pr4: waiting on bn-root (Tier 3 child, dwell 4h)
            self.seed_task(db, 'bn-wait', state='waiting', last_at=NOW - 14400)
            self.add_event(db, 'bn-wait', 'set-state', NOW - 14400, source='action', ref='ready->waiting: dep')
            db.execute("INSERT INTO dep VALUES ('bn-wait','bn-root','MERGED','bn-root-r1')")
            # pr5: review (Tier 4, dwell 10h — longer dwell than bn-root, yet Tier 3 must still win!)
            self.seed_task(db, 'bn-rev', state='review', last_at=NOW - 36000)
            self.add_event(db, 'bn-rev', 'DONE', NOW - 36000, source='hook')
            # pr6: running stale 45m (Tier 5, stale_sec = 2700 >= 1800, not overdue check_at > now)
            self.seed_task(db, 'bn-stale', state='running', last_at=NOW - 2700, check_at=NOW + 5000)
            self.add_event(db, 'bn-stale', 'dispatch', NOW - 3600)
            self.add_event(db, 'bn-stale', 'progress', NOW - 2700, source='progress')
            # pr7: closed merged
            self.seed_task(db, 'bn-done', state='closed', last_at=NOW - 1000)
            self.add_event(db, 'bn-done', 'add', NOW - 10000, source='track-add')
            self.add_event(db, 'bn-done', 'dispatch', NOW - 9000)
            self.add_event(db, 'bn-done', 'merged', NOW - 1000, source='merge')
            db.execute("INSERT INTO milestone VALUES ('bn-done','MERGED','bn-done-r1','1234567',?)", (NOW - 1000,))

            groups.attach_tasks(db, 'grp-bn', ['bn-root', 'bn-owner', 'bn-blk', 'bn-wait', 'bn-rev', 'bn-stale', 'bn-done'], now=NOW - 100)
            metrics.backfill_all(db, now=NOW)

        def rollup_now():
            grp = groups.show_group(db, 'grp-bn')
            return metrics.group_metrics_rollup(db, 'grp-bn', grp['tasks'], now=NOW, group_row=grp)

        reasons = []
        # Step 1: Tier 1 (owner) wins over all others.
        r1 = rollup_now()
        self.assertEqual((r1['bottleneck']['task_id'], r1['bottleneck']['category']), ('bn-owner', 'owner'))
        reasons.append(r1['bottleneck']['reason_zh'])
        # Check group rollup aggregates honestly.
        self.assertEqual(r1['metrics']['total'], 7)
        self.assertEqual(r1['metrics']['total_dispatches'], 2)
        self.assertGreater(r1['metrics']['total_active_run_sec'], 0)
        self.assertEqual(r1['metrics']['active_run_known_count'], 2)  # bn-stale + bn-done
        self.assertIsNone(r1['metrics']['closed_at'])

        # Step 2: Close bn-owner -> Tier 2 (blocked) wins.
        db.execute("UPDATE task SET state='closed' WHERE id='bn-owner'")
        r2 = rollup_now()
        self.assertEqual((r2['bottleneck']['task_id'], r2['bottleneck']['category']), ('bn-blk', 'blocked'))
        self.assertEqual(r2['bottleneck']['reason_zh'], '受阻 6.5 小時')
        reasons.append(r2['bottleneck']['reason_zh'])

        # Step 3: Close bn-blk -> Tier 3 picks upstream root parent `bn-root` (NOT bn-wait and NOT 10h bn-rev!).
        db.execute("UPDATE task SET state='closed' WHERE id='bn-blk'")
        r3 = rollup_now()
        self.assertEqual((r3['bottleneck']['task_id'], r3['bottleneck']['category']), ('bn-root', 'upstream'))
        reasons.append(r3['bottleneck']['reason_zh'])

        # Step 4: Close bn-root (and satisfy bn-wait -> ready) -> Tier 4 (review) wins over Tier 5 (stale).
        db.execute("UPDATE task SET state='closed' WHERE id='bn-root'")
        db.execute("UPDATE task SET state='ready' WHERE id='bn-wait'")
        r4 = rollup_now()
        self.assertEqual((r4['bottleneck']['task_id'], r4['bottleneck']['category']), ('bn-rev', 'review'))
        reasons.append(r4['bottleneck']['reason_zh'])

        # Step 5: Close bn-rev -> Tier 5 (running stale >= 1800s) wins.
        db.execute("UPDATE task SET state='closed' WHERE id='bn-rev'")
        r5 = rollup_now()
        self.assertEqual((r5['bottleneck']['task_id'], r5['bottleneck']['category']), ('bn-stale', 'stale'))
        reasons.append(r5['bottleneck']['reason_zh'])

        # Step 6: Make bn-stale fresh (< 1800s) -> healthy group has bottleneck=None.
        db.execute("UPDATE task_metrics SET last_progress_at=? WHERE task_id='bn-stale'", (NOW - 300,))
        self.assertIsNone(rollup_now()['bottleneck'])

        # Step 7: Additional sub-cases (overdue card, spec gate, claiming overdue, external waiting, saved idle).
        with core['transaction'](db):
            db.execute("""INSERT INTO card VALUES ('c-od','bn-wait','s','q','["approve"]','a','r','p','open',NULL,?,1,NULL)""",
                       (NOW - 2700,))
        rc = rollup_now()
        self.assertEqual((rc['bottleneck']['task_id'], rc['bottleneck']['category']), ('bn-wait', 'owner'))
        reasons.append(rc['bottleneck']['reason_zh'])
        db.execute("UPDATE card SET status='answered' WHERE id='c-od'")

        db.execute("CREATE TABLE spec_delivery (task_id TEXT, status TEXT)")
        db.execute("INSERT INTO spec_delivery VALUES ('bn-wait','gated')")
        rg = rollup_now()
        self.assertEqual((rg['bottleneck']['task_id'], rg['bottleneck']['category']), ('bn-wait', 'owner'))
        reasons.append(rg['bottleneck']['reason_zh'])
        db.execute("DELETE FROM spec_delivery")

        db.execute("UPDATE task SET state='saved', runner='idle' WHERE id='bn-wait'")
        rs = rollup_now()
        self.assertEqual((rs['bottleneck']['task_id'], rs['bottleneck']['category']), ('bn-wait', 'idle'))
        reasons.append(rs['bottleneck']['reason_zh'])

        # Step 8: CLI `track metrics show --group` & `--task` + `track show` with 006.
        db.commit()
        cli_grp = self.ok('metrics', 'show', '--group', 'grp-bn')
        self.assertEqual(cli_grp['group_id'], 'grp-bn')
        self.assertEqual(cli_grp['bottleneck']['task_id'], 'bn-wait')
        reasons.append(cli_grp['bottleneck']['reason_zh'])

        cli_task = self.ok('metrics', 'show', '--task', 'bn-done')
        self.assertTrue(cli_task['metrics_table'])
        self.assertEqual(cli_task['metrics']['lead_sec'], 9000)

        shown = self.ok('show', '--task', 'bn-done')
        self.assertEqual(shown['group']['id'], 'grp-bn')
        self.assertEqual(shown['metrics']['lead_sec'], 9000)

        # Every emitted Chinese bottleneck reason passes dashboard_api pure-Chinese audit!
        for zh in reasons:
            self.assert_pure_zh(zh)

    def test_upstream_chain_external_waiting_overdue_and_all_paused_reasons(self):
        self.install_006()
        db = self.open_db()
        reasons = []
        with core['transaction'](db):
            groups.create_group(db, group_id='grp-ch', project='demo', title='上游鏈測試', now=NOW - 20000)
            # 3-level chain: pr3 -> pr2 -> pr1 (root), all in same group.
            self.seed_task(db, 'ch-pr1', state='ready', last_at=NOW - 5400)
            self.seed_task(db, 'ch-pr2', state='waiting', last_at=NOW - 3600)
            self.seed_task(db, 'ch-pr3', state='waiting', last_at=NOW - 1800)
            self.add_event(db, 'ch-pr1', 'add', NOW - 5400, source='track-add')
            self.add_event(db, 'ch-pr2', 'set-state', NOW - 3600, source='action', ref='ready->waiting: dep')
            self.add_event(db, 'ch-pr3', 'set-state', NOW - 1800, source='action', ref='ready->waiting: dep')
            db.execute("INSERT INTO dep VALUES ('ch-pr2','ch-pr1','MERGED','ch-pr1-r1')")
            db.execute("INSERT INTO dep VALUES ('ch-pr3','ch-pr2','MERGED','ch-pr2-r1')")
            groups.attach_tasks(db, 'grp-ch', ['ch-pr1', 'ch-pr2', 'ch-pr3'], now=NOW - 100)
            metrics.backfill_all(db, now=NOW)
        grp = groups.show_group(db, 'grp-ch')
        b_chain = metrics.group_metrics_rollup(db, 'grp-ch', grp['tasks'], now=NOW, group_row=grp)['bottleneck']
        self.assertEqual((b_chain['task_id'], b_chain['category']), ('ch-pr1', 'upstream'))
        self.assertIn('2 項下游任務', b_chain['reason_zh'])
        reasons.append(b_chain['reason_zh'])

        # Paused root parent blocking unpaused children -> still flags paused root as upstream bottleneck!
        db.execute("UPDATE task SET paused=1, paused_at=? WHERE id='ch-pr1'", (NOW - 100,))
        grp = groups.show_group(db, 'grp-ch')
        b_p_root = metrics.group_metrics_rollup(db, 'grp-ch', grp['tasks'], now=NOW, group_row=grp)['bottleneck']
        self.assertEqual((b_p_root['task_id'], b_p_root['category']), ('ch-pr1', 'upstream'))
        reasons.append(b_p_root['reason_zh'])

        # External waiting parent (not in group) -> picks waiting task with category='waiting'.
        with core['transaction'](db):
            self.seed_task(db, 'ext-p', state='ready')
            db.execute("DELETE FROM dep WHERE child IN ('ch-pr2','ch-pr3')")
            db.execute("UPDATE task SET state='closed' WHERE id IN ('ch-pr1','ch-pr3')")
            db.execute("INSERT INTO dep VALUES ('ch-pr2','ext-p','MERGED','ext-p-r1')")
        grp = groups.show_group(db, 'grp-ch')
        b_ext = metrics.group_metrics_rollup(db, 'grp-ch', grp['tasks'], now=NOW, group_row=grp)['bottleneck']
        self.assertEqual((b_ext['task_id'], b_ext['category']), ('ch-pr2', 'waiting'))
        reasons.append(b_ext['reason_zh'])

        # Claiming overdue & running overdue (Tier 2) + all-paused fallback pool.
        db.execute("UPDATE task SET state='claiming', check_at=?, paused=1, paused_at=? WHERE id='ch-pr2'", (NOW - 10, NOW - 5))
        grp = groups.show_group(db, 'grp-ch')
        b_claim = metrics.group_metrics_rollup(db, 'grp-ch', grp['tasks'], now=NOW, group_row=grp)['bottleneck']
        self.assertEqual((b_claim['task_id'], b_claim['category']), ('ch-pr2', 'blocked'))
        reasons.append(b_claim['reason_zh'])

        db.execute("UPDATE task SET state='running', check_at=?, last_at=?, paused=0, paused_at=NULL WHERE id='ch-pr2'",
                   (NOW - 10, NOW - 8000))
        db.execute("UPDATE task_metrics SET last_progress_at=? WHERE task_id='ch-pr2'", (NOW - 8000,))
        grp = groups.show_group(db, 'grp-ch')
        b_over = metrics.group_metrics_rollup(db, 'grp-ch', grp['tasks'], now=NOW, group_row=grp)['bottleneck']
        self.assertEqual((b_over['task_id'], b_over['category']), ('ch-pr2', 'blocked'))
        reasons.append(b_over['reason_zh'])

        for zh in reasons:
            self.assert_pure_zh(zh)

    def test_all_unknown_group_does_not_fake_zero_active_time(self):
        self.install_006()
        db = self.open_db()
        with core['transaction'](db):
            groups.create_group(db, group_id='grp-unk', project='demo', title='無紀錄群組', now=NOW - 100)
            self.seed_task(db, 'u1', state='closed')
            groups.attach_tasks(db, 'grp-unk', ['u1'], now=NOW - 90)
            metrics.backfill_all(db, now=NOW)
        grp = groups.show_group(db, 'grp-unk')
        roll = metrics.group_metrics_rollup(db, 'grp-unk', grp['tasks'], now=NOW, group_row=grp)
        self.assertIsNone(roll['bottleneck'])
        self.assertIsNone(roll['metrics']['total_active_run_sec'])
        self.assertEqual(roll['metrics']['active_run_known_count'], 0)
        self.assertIsNone(roll['metrics']['closed_at'])


class Without006BackwardCompatTests(BaseMetricsTest):
    """Without 006_req_groups: hooks are no-ops, views degrade read-only, track show has metrics=None, backfill refuses."""

    def test_no_006_safe_degradation_and_refusals(self):
        # Legacy add/dispatch/pause/resume/close all succeed without 006.
        r = self.ok('add', '--task', 'compat-1', '--project', 'demo', '--title', '相容任務',
                    '--state', 'ready', '--next-action', '下一步', '--segment', 'dev', '--new-project')
        self.assertEqual(r['id'], 'compat-1')
        self.ok('pause', 'compat-1')
        self.ok('resume', 'compat-1')

        # track show omits group and sets metrics=None without 006.
        shown = self.ok('show', '--task', 'compat-1')
        self.assertNotIn('group', shown)
        self.assertIsNone(shown['metrics'])

        # metrics.on_transition is a safe no-op; task_metrics_view degrades read-only from event table.
        db = self.open_db()
        self.assertFalse(metrics.supported(db))
        metrics.on_transition(db, 'compat-1', event_kind='dispatch', prev_state='ready', new_state='claiming', now=NOW)
        view = metrics.task_metrics_view(db, core['one'](db, 'compat-1'), now=NOW + 100)
        self.assertEqual(view['created_at_source'], 'exact')
        self.assertTrue(view['queue_pending'])

        # CLI `track metrics show --task` works read-only without 006!
        m_show = self.ok('metrics', 'show', '--task', 'compat-1')
        self.assertFalse(m_show['metrics_table'])
        self.assertEqual(m_show['metrics']['created_at_source'], 'exact')

        # CLI `metrics backfill` and `metrics show --group` refuse exit 4 req_groups_unavailable (even on 0400 DB).
        os.chmod(self.path, 0o400)
        try:
            self.err(4, 'req_groups_unavailable', 'metrics', 'backfill')
            self.err(4, 'req_groups_unavailable', 'metrics', 'backfill', '--dry-run')
            self.err(4, 'req_groups_unavailable', 'metrics', 'show', '--group', 'grp-1')
        finally:
            os.chmod(self.path, 0o600)

        # CLI usage errors: missing both or passing both --task and --group -> exit 2 usage_error.
        self.err(2, 'usage_error', 'metrics', 'show')
        self.err(2, 'usage_error', 'metrics', 'show', '--task', 'compat-1', '--group', 'grp-1')


if __name__ == '__main__':
    unittest.main()
