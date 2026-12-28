"""Backend & security tests for Boss Command Deck Pending Approvals UX.

Covers:
- HIGH-1: Answering a task closes its open `action_scope='decision'` card in the same transaction
  (without closing non-decision cards), so advancing the task (`dev`/`review`) never resurrects it;
  `track card-reply` accepts structured dict option labels as well as legacy string options.
- HIGH-2: An in-place `tt sync update <id> --question ...` after an earlier reply opens a fresh
  decision card that is NOT hidden by an older `answered_at >= last_at`.
- HIGH-3: Configured-but-missing `TT_RUNNER_CLI` reports `runner_configured=True`,
  `gates_status='unavailable'`, `partial=True`, and a scrubbed `source_issues` entry.
- MEDIUM-1..5 & LOW-1..5: PEM rejection, AWS/URI/pwd secret scrubbing, NFKC+casefold & hidden-dir
  path blocking, README bullet non-misparsing, full-JSON parse before display truncation,
  home-dir paths with spaces, generic runner labels, and 100% synthetic software-engineering fixtures.
"""
import contextlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import ttenv  # noqa: F401
import ui_synth

from tt import migrate as migrate_mod
from tt.ops import sync_cli
from tt.ui import blocked_asks as asks_mod
from tt.ui import office as office_mod
from tt.ui import projects as projects_mod
from tt.ui import store as store_mod

REPO = Path(__file__).resolve().parents[2]
BIN_TRACK = REPO / 'bin' / 'track'


def _mk_token(prefix='ghp', body='1234567890abcdef1234'):
    return f'{prefix}_{body}'


def _mk_home(user_name):
    return f'{chr(47)}Users{chr(47)}{user_name}'


def _fake_runner_factory(responses):
    def runner(args, input_text=None, timeout=5.0):
        verb = ' '.join(a for a in args if not a.startswith('-'))
        for prefix, reply in responses.items():
            if verb.startswith(prefix):
                if isinstance(reply, Exception):
                    raise reply
                return reply
        return 0, json.dumps({'ok': True, 'result': {}}), ''
    return runner


class BossApprovalUxTests(unittest.TestCase):
    def setUp(self):
        asks_mod.reset_state()
        self.folder = tempfile.TemporaryDirectory(prefix='tt-boss-approval-test-')
        self.root = Path(self.folder.name)
        self.db_path = ui_synth.new_db(self.folder.name, name='tasks.sqlite3', migrated=True)
        self.allowed_root = self.root / 'workspace'
        self.allowed_root.mkdir()
        self.outside_root = self.root / 'outside'
        self.outside_root.mkdir()
        self.now = int(time.time())

    def tearDown(self):
        asks_mod.reset_state()
        self.folder.cleanup()

    def _add_task(self, tid, project='alpha', title='Decision task', state='decision',
                  next_action='請拍板', last_action='等待確認', handoff_ref='', wait_for=None):
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                """INSERT INTO task(id, project, title, state, driver, rev, wait_for, next_action,
                                    last_action, last_at, check_at, handoff_ref, runner, priority, sort_key, segment)
                   VALUES (?,?,?,?, 'harness', 1, ?, ?, ?, ?, ?, ?, 'idle', 1, ?, 'spec')""",
                (tid, project, title, state, wait_for, next_action, last_action,
                 self.now - 120, self.now + 3600, handoff_ref or None, float(self.now - 120)),
            )
            db.commit()

    def _add_card(self, cid, task_id, question, options, advice='', reason='', fallback='pause',
                  action_scope='decision'):
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                """INSERT INTO card(id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at)
                   VALUES (?,?,?,?,?,?,?,?, 'open', ?)""",
                (cid, task_id, action_scope, question, json.dumps(options, ensure_ascii=False),
                 advice, reason, fallback, self.now + 3600),
            )
            db.commit()

    def test_high1_answer_closes_decision_card_only_and_advancing_task_never_resurrects_it(self):
        # Register task + structured decision card via sync_cli
        rc = sync_cli.main([
            '--db', str(self.db_path),
            'add', 'alpha', '發布節奏拍板', '--id', 't-high1', '--state', 'decision',
            '--question', '本週是否先開灰度 10%？',
            '--option', '灰度 10%::風險最低',
            '--option', '全量發布::一次到位',
            '--recommend', '灰度 10%',
            '--no-wake',
        ])
        self.assertEqual(rc, 0)
        # Also attach a separate non-decision scope card to verify answer_blocked_ask never closes non-decision cards
        self._add_card(
            'card-non-decision', 't-high1',
            question='核准外部部署權限', options=['approve', 'pause'], advice='pause',
            action_scope='deploy_auth',
        )

        # List asks first to obtain the exact card_id + card_rev displayed to the owner
        listed = asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']
        ask_row = next(a for a in listed if a['ask_id'] == 'tt_task:t-high1')
        self.assertTrue(ask_row['card_id'])
        self.assertEqual(ask_row['card_rev'], 1)

        # Owner answers via blocked-asks API carrying card_id + card_rev -> closes ONLY that displayed card
        status, payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'tt_task', 'ask_id': 'tt_task:t-high1', 'task_id': 't-high1',
                'card_id': ask_row['card_id'], 'card_rev': ask_row['card_rev'],
                'selected_option': '灰度 10%', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
            },
            relay_config_path=str(self.root / 'no-relay.json'),
        )
        self.assertEqual(status, 200, payload)

        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            dec_card = db.execute("SELECT status, answer, rev FROM card WHERE task_id='t-high1' AND action_scope='decision'").fetchone()
            other_card = db.execute("SELECT status, answer FROM card WHERE id='card-non-decision'").fetchone()
        self.assertEqual(dec_card['status'], 'answered')
        self.assertEqual(dec_card['answer'], '灰度 10%')
        self.assertGreaterEqual(dec_card['rev'], 2)
        self.assertEqual(other_card['status'], 'open')

        # Second open card (deploy_auth) MUST now surface on the next listing (R1/R2)
        after_first = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        self.assertIn('tt_task:t-high1', after_first)
        self.assertEqual(after_first['tt_task:t-high1']['card_id'], 'card-non-decision')
        self.assertEqual(after_first['tt_task:t-high1']['card_rev'], 1)

        # Answer the second (non-decision scope) card too -> closes cleanly without needing manual DELETE
        status2, payload2 = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'tt_task', 'ask_id': 'tt_task:t-high1', 'task_id': 't-high1',
                'card_id': 'card-non-decision', 'card_rev': 1,
                'selected_option': 'approve', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
            },
            relay_config_path=str(self.root / 'no-relay.json'),
        )
        self.assertEqual(status2, 200, payload2)
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            other_after = db.execute("SELECT status, answer, rev FROM card WHERE id='card-non-decision'").fetchone()
        self.assertEqual((other_after['status'], other_after['answer'], other_after['rev']), ('answered', 'approve', 2))

        # Advance task to dev and then review -> must NOT reappear in blocked-asks
        self.assertEqual(sync_cli.main(['--db', str(self.db_path), 'update', 't-high1', 'dev', '--no-wake']), 0)
        asks_dev = asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']
        self.assertNotIn('tt_task:t-high1', {a['ask_id'] for a in asks_dev})

        self.assertEqual(sync_cli.main(['--db', str(self.db_path), 'update', 't-high1', 'review', '--no-wake']), 0)
        asks_rev = asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']
        self.assertNotIn('tt_task:t-high1', {a['ask_id'] for a in asks_rev})

    def test_r1_stale_card_rev_and_missing_card_id_return_409_without_event_or_close(self):
        # 1) Create Q1 (rev=1), read card_id & card_rev
        self.assertEqual(sync_cli.main([
            '--db', str(self.db_path),
            'add', 'alpha', '過期卡片防誤答', '--id', 't-r1', '--state', 'decision',
            '--question', 'Q1：是否重啟測試機？',
            '--option', 'approve', '--option', 'pause', '--no-wake',
        ]), 0)
        listed1 = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        q1_card_id = listed1['tt_task:t-r1']['card_id']
        q1_card_rev = listed1['tt_task:t-r1']['card_rev']
        self.assertEqual(q1_card_rev, 1)

        # 2) Omitting card_id/card_rev while an open card exists MUST fail with 409 ask_changed and write no event
        with self.assertRaises(store_mod.Error) as ctx_missing:
            asks_mod.answer_blocked_ask(
                str(self.db_path),
                {
                    'kind': 'tt_task', 'ask_id': 'tt_task:t-r1', 'task_id': 't-r1',
                    'selected_option': 'approve', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
                },
                relay_config_path=str(self.root / 'no-relay.json'),
            )
        self.assertEqual(ctx_missing.exception.status, 409)
        self.assertEqual(ctx_missing.exception.payload['code'], 'ask_changed')

        # 3) Agent updates the same card in-place to Q2 (same option labels, rev bumps to 2)
        self.assertEqual(sync_cli.main([
            '--db', str(self.db_path),
            'update', 't-r1',
            '--question', 'Q2：是否刪除正式區資料？',
            '--option', 'approve', '--option', 'pause', '--no-wake',
        ]), 0)

        # 4) Owner submits stale rev=1 -> MUST return 409 ask_changed, keep Q2 open, and write 0 owner_answer events
        with self.assertRaises(store_mod.Error) as ctx_stale:
            asks_mod.answer_blocked_ask(
                str(self.db_path),
                {
                    'kind': 'tt_task', 'ask_id': 'tt_task:t-r1', 'task_id': 't-r1',
                    'card_id': q1_card_id, 'card_rev': q1_card_rev,
                    'selected_option': 'approve', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
                },
                relay_config_path=str(self.root / 'no-relay.json'),
            )
        self.assertEqual(ctx_stale.exception.status, 409)
        self.assertEqual(ctx_stale.exception.payload['code'], 'ask_changed')

        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            card_row = db.execute('SELECT status, answer, rev, question FROM card WHERE id=?', (q1_card_id,)).fetchone()
            ev_count = db.execute(
                "SELECT count(*) FROM event WHERE task_id='t-r1' AND source='ui' AND kind=?",
                (asks_mod.OWNER_ANSWER_KIND,),
            ).fetchone()[0]
        self.assertEqual(card_row['status'], 'open')
        self.assertIsNone(card_row['answer'])
        self.assertEqual(card_row['rev'], 2)
        self.assertEqual(card_row['question'], 'Q2：是否刪除正式區資料？')
        self.assertEqual(ev_count, 0)

    def test_r1_two_open_decision_cards_close_only_displayed_card(self):
        self._add_task('t-two-cards', project='alpha', title='雙確認卡任務', state='decision')
        self._add_card('card-a', 't-two-cards', question='第一題：選資料庫？', options=['PostgreSQL', 'SQLite'])
        self._add_card('card-b', 't-two-cards', question='第二題：選快取？', options=['Redis', 'Memory'])

        first = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}['tt_task:t-two-cards']
        self.assertEqual(first['card_id'], 'card-a')
        self.assertEqual(first['card_rev'], 1)

        status, payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'tt_task', 'ask_id': 'tt_task:t-two-cards', 'task_id': 't-two-cards',
                'card_id': 'card-a', 'card_rev': 1,
                'selected_option': 'PostgreSQL', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
            },
            relay_config_path=str(self.root / 'no-relay.json'),
        )
        self.assertEqual(status, 200, payload)

        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            ca = db.execute("SELECT status, answer FROM card WHERE id='card-a'").fetchone()
            cb = db.execute("SELECT status, answer FROM card WHERE id='card-b'").fetchone()
        self.assertEqual((ca['status'], ca['answer']), ('answered', 'PostgreSQL'))
        self.assertEqual((cb['status'], cb['answer']), ('open', None))

        # Second card MUST continue to be listed next
        second = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        self.assertIn('tt_task:t-two-cards', second)
        self.assertEqual(second['tt_task:t-two-cards']['card_id'], 'card-b')
        self.assertEqual(second['tt_task:t-two-cards']['question'], '第二題：選快取？')

    def test_r2_deploy_scope_card_closes_on_answer_and_never_reappears_after_advance(self):
        self._add_task('d1', project='alpha', title='發布確認任務', state='decision')
        self._add_card('card-deploy-1', 'd1', question='是否核准發布至預備環境？', options=['approve', 'pause'], action_scope='deploy')

        listed = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        self.assertIn('tt_task:d1', listed)
        self.assertEqual(listed['tt_task:d1']['card_id'], 'card-deploy-1')
        self.assertEqual(listed['tt_task:d1']['card_rev'], 1)
        self.assertEqual([o['label'] for o in listed['tt_task:d1']['options']], ['approve', 'pause'])

        status, payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'tt_task', 'ask_id': 'tt_task:d1', 'task_id': 'd1',
                'card_id': 'card-deploy-1', 'card_rev': 1,
                'selected_option': 'approve', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
            },
            relay_config_path=str(self.root / 'no-relay.json'),
        )
        self.assertEqual(status, 200, payload)
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            row = db.execute("SELECT status, answer, rev FROM card WHERE id='card-deploy-1'").fetchone()
        self.assertEqual((row['status'], row['answer'], row['rev']), ('answered', 'approve', 2))

        self.assertEqual(sync_cli.main(['--db', str(self.db_path), 'update', 'd1', 'dev', '--no-wake']), 0)
        after_dev = {a['ask_id'] for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        self.assertNotIn('tt_task:d1', after_dev)

    def test_high1_track_card_reply_accepts_structured_dict_option_label(self):
        self._add_task('t-cli-card', project='alpha', title='結構化卡片回覆', state='decision')
        self._add_card(
            'card-dict-1', 't-cli-card',
            question='選擇快取策略？',
            options=[
                {'label': '選項A', 'detail': '記憶體快取', 'recommended': True},
                {'label': '選項B', 'detail': '關閉快取', 'recommended': False},
            ],
            advice='選項A',
        )
        res = subprocess.run(
            [sys.executable, str(BIN_TRACK), '--db', str(self.db_path),
             'card-reply', '--card', 'card-dict-1', '--choice', '選項A', '--reply', 'rep-1'],
            cwd=str(REPO),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr or res.stdout)
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            card = db.execute("SELECT status, answer FROM card WHERE id='card-dict-1'").fetchone()
        self.assertEqual((card['status'], card['answer']), ('answered', '選項A'))

    def test_high2_in_place_new_decision_card_after_reply_is_not_hidden(self):
        self.assertEqual(sync_cli.main([
            '--db', str(self.db_path),
            'add', 'alpha', '多輪決策任務', '--id', 't-high2', '--state', 'decision',
            '--question', 'Q1：是否啟用批次重試？',
            '--option', '啟用', '--option', '停用',
            '--no-wake',
        ]), 0)
        # Answer Q1 with exact card_id + card_rev
        q1_ask = next(a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks'] if a['ask_id'] == 'tt_task:t-high2')
        status, payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'tt_task', 'ask_id': 'tt_task:t-high2', 'task_id': 't-high2',
                'card_id': q1_ask['card_id'], 'card_rev': q1_ask['card_rev'],
                'selected_option': '啟用', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
            },
            relay_config_path=str(self.root / 'no-relay.json'),
        )
        self.assertEqual(status, 200, payload)
        # Hidden right after Q1 answer
        after_q1 = asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']
        self.assertNotIn('tt_task:t-high2', {a['ask_id'] for a in after_q1})

        # In-place update (no state, last_at unchanged) attaches Q2 -> MUST appear with Q2 and options C / D!
        self.assertEqual(sync_cli.main([
            '--db', str(self.db_path),
            'update', 't-high2',
            '--question', 'Q2：重試上限要設幾次？',
            '--option', '3 次::建議預設', '--option', '5 次::容忍較長抖動',
            '--recommend', '3 次',
            '--no-wake',
        ]), 0)
        after_q2 = asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']
        by_id = {a['ask_id']: a for a in after_q2}
        self.assertIn('tt_task:t-high2', by_id)
        self.assertEqual(by_id['tt_task:t-high2']['question'], 'Q2：重試上限要設幾次？')
        self.assertEqual([o['label'] for o in by_id['tt_task:t-high2']['options']], ['3 次', '5 次'])

    def test_high3_configured_but_missing_runner_reports_partial_and_issue(self):
        with patch.dict(os.environ, {'TT_RUNNER_CLI': '/nonexistent/runner-bin-xyz'}):
            body = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=None)
        self.assertTrue(body['runner_configured'])
        self.assertFalse(body['runner_available'])
        self.assertEqual(body['gates_status'], 'unavailable')
        self.assertTrue(body['partial'])
        self.assertTrue(len(body['source_issues']) >= 1)
        self.assertEqual(body['source_issues'][0]['reason'], 'runner_not_found')

    def test_open_card_options_and_recommendation_surfaced_on_tt_task(self):
        self._add_task('dec-rich', title='選方案', next_action='備用摘要', last_action='stage=build batch=demo-01 step=1/1 mode=dry')
        self._add_card(
            'card-rich', 'dec-rich',
            question='要採用哪一種分頁策略？',
            options=[
                {'label': '方案 A：Cursor 分頁', 'detail': '大資料集效能穩定', 'recommended': True},
                {'label': '方案 B：Offset 分頁', 'detail': '實作最簡單，適合小表', 'recommended': False},
            ],
            advice='方案 A：Cursor 分頁',
            reason='列表查詢量已突破 10 萬筆，需確認分頁協定',
            fallback='方案 A：Cursor 分頁',
        )
        self._add_task('dec-legacy-card', title='舊格式卡片', last_action='人工補充說明')
        self._add_card(
            'card-legacy', 'dec-legacy-card',
            question='是否放行本次變更？',
            options=['approve', 'pause'],
            advice='approve',
            reason='所有檢查皆已通過',
            fallback='pause',
        )

        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None, detail_roots=[self.allowed_root])
        by_id = {a['ask_id']: a for a in body['asks']}

        rich = by_id['tt_task:dec-rich']
        self.assertEqual(rich['question'], '要採用哪一種分頁策略？')
        self.assertIn('列表查詢量已突破', rich['context'])
        self.assertNotIn('stage=build', rich['context'])
        self.assertEqual(len(rich['options']), 2)
        self.assertTrue(rich['options'][0]['recommended'])
        self.assertEqual(rich['options'][0]['detail'], '大資料集效能穩定')
        self.assertFalse(rich['options'][1]['recommended'])
        tech_keys = {t['key']: t['value'] for t in rich['tech_details']}
        self.assertEqual(tech_keys.get('batch'), 'demo-01')
        self.assertEqual(tech_keys.get('card_id'), 'card-rich')

        legacy = by_id['tt_task:dec-legacy-card']
        self.assertEqual([o['label'] for o in legacy['options']], ['approve', 'pause'])
        self.assertEqual([o['recommended'] for o in legacy['options']], [True, False])

    def test_machine_kv_separated_and_empty_dir_reports_clean_ref_hint(self):
        intake_dir = self.allowed_root / 'docs' / 'demo-01' / 'intake'
        intake_dir.mkdir(parents=True)
        self._add_task(
            'dec-minimal',
            project='demo-proj',
            title='排程策略選擇',
            next_action='請選擇排程執行模式（A/B/C）',
            last_action='stage=build batch=demo-01 step=1/1 retry=0/3 mode=dry status=PENDING out=docs/demo-01/intake env=staging',
            handoff_ref='complexity=C1|stage=spec',
        )
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None, detail_roots=[self.allowed_root])
        ask = body['asks'][0]
        self.assertEqual(ask['context'], '等你拍板')
        self.assertNotIn('stage=build', ask['context'])
        self.assertNotIn('batch=demo-01', ask['context'])
        self.assertEqual(ask['question'], '請選擇排程執行模式（A/B/C）')
        self.assertEqual(ask['options'], [])
        self.assertIsNone(ask['detail_preview'])
        self.assertEqual(ask['detail_ref'], {'ref': 'docs/demo-01/intake', 'status': 'empty_dir'})
        tech = {t['key']: t['value'] for t in ask['tech_details']}
        self.assertEqual(tech['batch'], 'demo-01')
        self.assertEqual(tech['out'], 'docs/demo-01/intake')
        self.assertEqual(tech['complexity'], 'C1')

    def test_whitelisted_markdown_json_large_json_and_secret_scrubbing(self):
        md_dir = self.allowed_root / 'docs' / 'sample' / 'intake'
        md_dir.mkdir(parents=True)
        fake_tok = _mk_token()
        fake_home_sp = _mk_home('Bob Smith')
        fake_uri = 'postgres://' + 'admin:s3cr3tPass@' + 'db.example.com/app'
        fake_redis = 'redis://' + ':redisPass99@' + 'cache.example.com:6379/0'
        fake_amqp = 'amqp://' + ':amqpPass77@' + 'mq.example.com/'
        (md_dir / 'choice-card.md').write_text(
            '【專案與背景】API 閘道限流規則即將升級，需確認超額處置方式。\n'
            '【卡在哪一題】請從三個限流策略中擇一採用。\n'
            '【推薦 vs 替代選項】\n'
            '推薦 A：滑動視窗限流，平滑且精準。\n'
            'B：固定視窗計數，最省記憶體。\n'
            'C：令牌桶突發容許，適合批次客戶。\n'
            '【備註】\n'
            '- Owner: platform-team\n'
            '- Status: draft\n'
            'D：備註中的假選項（遇下一個標題後不可再解析）\n'
            f'附註：token={fake_tok} aws_secret_access_key=AKSecretVal999 pwd=MyPass123 {fake_uri} {fake_redis} {fake_amqp} 路徑 {fake_home_sp}/demo.txt\n',
            encoding='utf-8',
        )
        # Valid JSON > MAX_PREVIEW_CHARS (4000) -> options MUST still be parsed before display truncation (LOW-2)
        big_json = self.allowed_root / 'contracts' / 'decision.json'
        big_json.parent.mkdir(parents=True)
        big_json.write_text(json.dumps({
            'background': '備援策略調整 ' + ('說明細節' * 1200),
            'question': '超過配額時怎麼處理？',
            'recommended': '自動切換備援',
            'options': [
                {'label': '自動切換備援', 'detail': '不中斷任務，成本最低'},
                {'label': '暫停等待確認', 'detail': '嚴格人工核准'},
            ],
        }, ensure_ascii=False), encoding='utf-8')

        # Generic README & Contract with `# Decisions Locked` and metadata bullets -> MUST yield options == [] (N1)
        readme = self.allowed_root / 'docs' / 'README.md'
        readme.write_text(
            '# Service Overview\n'
            '- Owner: platform-team\n'
            '- Status: draft\n'
            '- Branch: main\n',
            encoding='utf-8',
        )
        contract_md = self.allowed_root / 'contracts' / 'active-plan.md'
        contract_md.write_text(
            '# Goal\n'
            '- Ship v2 release cleanly.\n'
            '# Decisions Locked\n'
            '- Last Runner: agent-demo\n'
            '- Branch / Head SHA: feature/demo @ abc1234\n'
            '- Checks Run: all suites pass\n',
            encoding='utf-8',
        )

        self._add_task('dec-md', title='MD 預覽', last_action='stage=spec batch=s1 out=docs/sample/intake mode=dry')
        self._add_task('dec-json', title='JSON 預覽', handoff_ref='detail_file=contracts/decision.json')
        self._add_task('dec-readme', title='一般文件預覽', handoff_ref='detail_file=docs/README.md')
        self._add_task('dec-contract', title='契約參考預覽', handoff_ref='contract=contracts/active-plan.md')

        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None, detail_roots=[self.allowed_root])
        by_id = {a['ask_id']: a for a in body['asks']}

        md_ask = by_id['tt_task:dec-md']
        self.assertIsNotNone(md_ask['detail_preview'])
        preview_txt = md_ask['detail_preview']['content']
        self.assertEqual(md_ask['detail_preview']['title'], 'choice-card.md')
        self.assertNotIn(fake_tok[:14], preview_txt)
        self.assertNotIn('AKSecretVal999', preview_txt)
        self.assertNotIn('MyPass123', preview_txt)
        self.assertNotIn('s3cr3tPass', preview_txt)
        self.assertNotIn('redisPass99', preview_txt)
        self.assertNotIn('amqpPass77', preview_txt)
        self.assertNotIn('Bob Smith', preview_txt)
        self.assertIn('[redacted]', preview_txt)
        # Only options inside 【推薦 vs 替代選項】 extracted; bullets under 【備註】 stopped cleanly (N1)
        self.assertEqual([o['label'] for o in md_ask['options']], ['A', 'B', 'C'])
        self.assertEqual([o['recommended'] for o in md_ask['options']], [True, False, False])

        json_ask = by_id['tt_task:dec-json']
        self.assertIsNotNone(json_ask['detail_preview'])
        self.assertTrue(json_ask['detail_preview']['truncated'])
        self.assertEqual(json_ask['question'], '超過配額時怎麼處理？')
        self.assertEqual([o['label'] for o in json_ask['options']], ['自動切換備援', '暫停等待確認'])
        self.assertEqual([o['recommended'] for o in json_ask['options']], [True, False])

        readme_ask = by_id['tt_task:dec-readme']
        self.assertIsNotNone(readme_ask['detail_preview'])
        self.assertEqual(readme_ask['options'], [])

        contract_ask = by_id['tt_task:dec-contract']
        self.assertIsNotNone(contract_ask['detail_preview'])
        self.assertEqual(contract_ask['options'], [])
        # Even when read via detail_file (non-contract key), `# Decisions Locked` metadata bullets produce []
        prev_c, _ = asks_mod._resolve_and_read_detail_file(
            'contracts/active-plan.md', project='alpha', explicit_roots=[self.allowed_root], source_key='detail_file',
        )
        self.assertIsNotNone(prev_c)
        self.assertEqual(prev_c['parsed_options'], [])

    def test_n2_long_single_line_60kb_preview_completes_under_half_second(self):
        long_plain = self.allowed_root / 'docs' / 'long-single-line.txt'
        long_plain.parent.mkdir(parents=True, exist_ok=True)
        long_plain.write_text('a' * 60000, encoding='utf-8')
        long_kv = self.allowed_root / 'docs' / 'long-kv-line.txt'
        long_kv.write_text('a=' * 30000, encoding='utf-8')

        for rel in ('docs/long-single-line.txt', 'docs/long-kv-line.txt'):
            t0 = time.perf_counter()
            preview, info = asks_mod._resolve_and_read_detail_file(
                rel, project='alpha', explicit_roots=[self.allowed_root],
            )
            elapsed = time.perf_counter() - t0
            self.assertLess(elapsed, 0.5, f'{rel} took {elapsed:.3f}s (>= 0.5s)')
            self.assertIsNotNone(preview)
            self.assertEqual(info['status'], 'ok')
            self.assertTrue(preview['truncated'])
            self.assertIn('long line omitted', preview['content'])

    def test_security_rejects_traversal_symlink_pem_nfkc_hidden_dirs_and_oversized(self):
        outside_file = self.outside_root / 'secret.md'
        outside_file.write_text('TOP SECRET OUTSIDE', encoding='utf-8')
        escape_link = self.allowed_root / 'escape.md'
        os.symlink(str(outside_file), str(escape_link))

        # Sensitive files, PEM content inside allowed .md, hidden dirs, NFKC confusable dirs
        (self.allowed_root / '.env').write_text('API_KEY=secret123', encoding='utf-8')
        (self.allowed_root / '.env.production').write_text('DB_PASS=secret123', encoding='utf-8')
        (self.allowed_root / 'service.key').write_text('PRIVATE', encoding='utf-8')
        (self.allowed_root / 'cert.pem').write_text('CERT', encoding='utf-8')
        (self.allowed_root / 'local.json').write_text('{"x":1}', encoding='utf-8')
        (self.allowed_root / 'auth.json').write_text('{"x":1}', encoding='utf-8')
        pem_md = self.allowed_root / 'contains-pem.md'
        pem_md.write_text('notes\n-----' + 'BEGIN RSA ' + 'PRIVATE KEY-----\nMIIEowIBAAKCAQE\n-----END RSA PRIVATE KEY-----\n', encoding='utf-8')
        pgp_md = self.allowed_root / 'contains-pgp.md'
        pgp_md.write_text('notes\n-----' + 'BEGIN PGP ' + 'PRIVATE KEY BLOCK-----\nlQOYBF...\n-----END PGP PRIVATE KEY BLOCK-----\n', encoding='utf-8')
        for rel_dir, fname in (
            ('secrets', 'plan.md'),
            ('credentials', 'a.yaml'),
            ('.git', 'x.txt'),
            ('.docker', 'config.json'),
            ('.config', 'app.toml'),
            ('\u017fecret\u017f', 'a.md'),  # long-s NFKC confusable for 'secrets'
        ):
            d = self.allowed_root / rel_dir
            d.mkdir(exist_ok=True)
            (d / fname).write_text('sensitive content', encoding='utf-8')
        (self.allowed_root / 'image.png').write_bytes(b'\x89PNG\r\n')
        (self.allowed_root / 'huge.md').write_text('x' * (asks_mod.MAX_PREVIEW_BYTES + 128), encoding='utf-8')

        blocked_refs = [
            '../outside/secret.md',
            'sub/../../outside/secret.md',
            'escape.md',
            str(outside_file),
            '.env',
            '.env.production',
            'service.key',
            'cert.pem',
            'local.json',
            'auth.json',
            'contains-pem.md',
            'contains-pgp.md',
            'secrets/plan.md',
            'credentials/a.yaml',
            '.git/x.txt',
            '.docker/config.json',
            '.config/app.toml',
            '\u017fecret\u017f/a.md',
            'image.png',
        ]
        for ref in blocked_refs:
            preview, info = asks_mod._resolve_and_read_detail_file(ref, project='alpha', explicit_roots=[self.allowed_root])
            self.assertIsNone(preview, f'ref must be rejected: {ref}')
            self.assertEqual(info['status'], 'blocked', f'ref status must be blocked: {ref} -> {info}')

        preview, info = asks_mod._resolve_and_read_detail_file('huge.md', project='alpha', explicit_roots=[self.allowed_root])
        self.assertIsNone(preview)
        self.assertEqual(info['status'], 'too_large')

        # _safe_ref_label must also scrub secrets and spaced home paths (LOW-1, LOW-3)
        fake_tok = _mk_token()
        spaced_user_path = f"{_mk_home('Bob Smith')}/docs/{fake_tok}.md"
        scrubbed_ref = asks_mod._safe_ref_label(spaced_user_path)
        self.assertNotIn(fake_tok[:14], scrubbed_ref)
        self.assertNotIn('Bob Smith', scrubbed_ref)

    def test_detail_roots_strict_allowlist_with_project_local_path_anchor_and_backward_compat(self):
        proj_root = self.root / 'demo-repo'
        plans_dir = proj_root / 'plans'
        jobs_empty = proj_root / 'jobs' / 'sample' / 'intake'
        lib_dir = proj_root / 'library'
        tools_dir = proj_root / 'tools'
        briefs_dir = self.root / 'briefs'
        for d in (plans_dir, jobs_empty, lib_dir, tools_dir, briefs_dir):
            d.mkdir(parents=True, exist_ok=True)
        (plans_dir / 'plan-brief.md').write_text('# Plan\nAllowed plan brief.\n', encoding='utf-8')
        (lib_dir / 'choice-card.md').write_text('# Choice\nAllowed choice card.\n', encoding='utf-8')
        (tools_dir / 'blueprint.json').write_text('{"internal": true}\n', encoding='utf-8')
        (proj_root / 'README.md').write_text('# Repo Root README\n', encoding='utf-8')
        (proj_root / 'AGENTS.md').write_text('# Repo Rules\n', encoding='utf-8')
        (briefs_dir / 'README.md').write_text('# Briefs README\n', encoding='utf-8')
        escape_link = plans_dir / 'escape-tools.json'
        os.symlink(str(tools_dir / 'blueprint.json'), str(escape_link))

        strict_cfg = self.root / 'strict-factory.toml'
        strict_cfg.write_text(
            '[paths]\n'
            f'detail_roots = [{json.dumps(str(briefs_dir))}, {json.dumps(str(plans_dir))}, '
            f'{json.dumps(str(proj_root / "jobs"))}, {json.dumps(str(lib_dir))}]\n\n'
            '[projects.demo-proj]\n'
            f'local_path = {json.dumps(str(proj_root))}\n',
            encoding='utf-8',
        )
        with patch.dict(os.environ, {'TT_TEST_SANDBOX': '1', 'TT_FACTORY_CONFIG': str(strict_cfg)}):
            # Whitelisted relative paths resolved via local_path anchor succeed
            prev_empty, info_empty = asks_mod._resolve_and_read_detail_file(
                'jobs/sample/intake', project='demo-proj',
            )
            self.assertIsNone(prev_empty)
            self.assertEqual(info_empty['status'], 'empty_dir')

            prev_plan, info_plan = asks_mod._resolve_and_read_detail_file(
                'plans/plan-brief.md', project='demo-proj',
            )
            self.assertIsNotNone(prev_plan)
            self.assertEqual(info_plan['status'], 'ok')
            self.assertIn('Allowed plan brief', prev_plan['content'])

            # Missing path INSIDE whitelisted subdir reports not_found
            prev_miss, info_miss = asks_mod._resolve_and_read_detail_file(
                'plans/does-not-exist.md', project='demo-proj',
            )
            self.assertIsNone(prev_miss)
            self.assertEqual(info_miss['status'], 'not_found')

            # Absolute path inside detail_roots succeeds
            prev_abs, info_abs = asks_mod._resolve_and_read_detail_file(
                str(lib_dir / 'choice-card.md'), project='demo-proj',
            )
            self.assertIsNotNone(prev_abs)
            self.assertEqual(info_abs['status'], 'ok')

            # Outside detail_roots (existing or non-existent, relative or absolute, symlink escape) MUST be blocked
            for blocked_ref in (
                'tools/blueprint.json',
                'tools/does-not-exist.json',
                'README.md',
                'AGENTS.md',
                'plans/escape-tools.json',
                str(tools_dir / 'blueprint.json'),
                str(tools_dir / 'does-not-exist.json'),
                str(proj_root / 'AGENTS.md'),
            ):
                prev_b, info_b = asks_mod._resolve_and_read_detail_file(blocked_ref, project='demo-proj')
                self.assertIsNone(prev_b, f'must block out-of-allowlist ref: {blocked_ref}')
                self.assertEqual(info_b['status'], 'blocked', f'expected blocked for {blocked_ref}, got {info_b}')

        # Configured detail_roots with only nonexistent paths must fail closed (never fall back to local_path)
        missing_root_cfg = self.root / 'missing-root-factory.toml'
        missing_root_cfg.write_text(
            '[paths]\n'
            f'detail_roots = [{json.dumps(str(self.root / "no-such-dir"))}]\n\n'
            '[projects.demo-proj]\n'
            f'local_path = {json.dumps(str(proj_root))}\n',
            encoding='utf-8',
        )
        with patch.dict(os.environ, {'TT_TEST_SANDBOX': '1', 'TT_FACTORY_CONFIG': str(missing_root_cfg)}):
            prev_u, info_u = asks_mod._resolve_and_read_detail_file('tools/blueprint.json', project='demo-proj')
            self.assertIsNone(prev_u)
            self.assertEqual(info_u['status'], 'unconfigured_root')

        # Backward compatibility: when detail_roots is omitted/empty, local_path remains allowed
        legacy_cfg = self.root / 'legacy-factory.toml'
        legacy_cfg.write_text(
            '[projects.demo-proj]\n'
            f'local_path = {json.dumps(str(proj_root))}\n',
            encoding='utf-8',
        )
        with patch.dict(os.environ, {'TT_TEST_SANDBOX': '1', 'TT_FACTORY_CONFIG': str(legacy_cfg)}):
            prev_leg, info_leg = asks_mod._resolve_and_read_detail_file('tools/blueprint.json', project='demo-proj')
            self.assertIsNotNone(prev_leg)
            self.assertEqual(info_leg['status'], 'ok')
            prev_rm, info_rm = asks_mod._resolve_and_read_detail_file('README.md', project='demo-proj')
            self.assertIsNotNone(prev_rm)
            self.assertEqual(info_rm['status'], 'ok')

    def test_final_segment_dotfiles_blocked_and_pem_regex_linear_time(self):
        (self.allowed_root / '.x.md').write_text('hidden markdown', encoding='utf-8')
        (self.allowed_root / '.secret.json').write_text('{"k":"v"}', encoding='utf-8')
        (self.allowed_root / '.hidden.txt').write_text('hidden txt', encoding='utf-8')
        (self.allowed_root / '\uff0ex.md').write_text('fullwidth dot', encoding='utf-8')
        dot_only_dir = self.allowed_root / 'dot-only'
        dot_only_dir.mkdir()
        (dot_only_dir / '.x.md').write_text('should not be picked from dir', encoding='utf-8')

        for ref in ('.x.md', '.secret.json', '.hidden.txt', '\uff0ex.md', 'dot-only/.x.md'):
            prev, info = asks_mod._resolve_and_read_detail_file(ref, project='alpha', explicit_roots=[self.allowed_root])
            self.assertIsNone(prev, f'dotfile must be blocked: {ref}')
            self.assertEqual(info['status'], 'blocked', f'expected blocked for {ref}: {info}')

        prev_d, info_d = asks_mod._resolve_and_read_detail_file('dot-only', project='alpha', explicit_roots=[self.allowed_root])
        self.assertIsNone(prev_d)
        self.assertEqual(info_d['status'], 'empty_dir')

        # Adversarial spaces after BEGIN must not trigger quadratic backtracking (< 0.2s)
        adv_md = self.allowed_root / 'begin-spaces.md'
        adv_md.write_text('-----' + 'BEGIN' + (' ' * 60000), encoding='utf-8')
        t0 = time.perf_counter()
        prev_adv, info_adv = asks_mod._resolve_and_read_detail_file(
            'begin-spaces.md', project='alpha', explicit_roots=[self.allowed_root],
        )
        elapsed = time.perf_counter() - t0
        self.assertLess(elapsed, 0.2, f'PEM marker scan took {elapsed:.3f}s (>= 0.2s)')
        self.assertIsNotNone(prev_adv)
        self.assertEqual(info_adv['status'], 'ok')

    def test_gates_run_required_not_partial_and_real_failure_surfaces_scrubbed_issues(self):
        ok_runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (0, json.dumps({'ok': True, 'result': {'items': []}}), ''),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'run_required', 'message': 'not bound to a run'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })
        body = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=ok_runner)
        self.assertTrue(body['runner_configured'])
        self.assertTrue(body['runner_available'])
        self.assertFalse(body['gates_available'])
        self.assertEqual(body['gates_status'], 'not_applicable')
        self.assertFalse(body['partial'])
        self.assertEqual(body['source_issues'], [])

        daemon_runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (0, json.dumps({'ok': True, 'result': {'items': []}}), ''),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'no_active_sender_terminal', 'message': 'no terminal'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })
        body_daemon = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=daemon_runner)
        self.assertFalse(body_daemon['gates_available'])
        self.assertEqual(body_daemon['gates_status'], 'not_applicable')
        self.assertFalse(body_daemon['partial'])
        self.assertEqual(body_daemon['source_issues'], [])

        fake_tok = _mk_token(body='1234567890abcdef')
        fake_home = _mk_home('bob')
        fail_runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (1, '', f'token={fake_tok} {fake_home}/app failed'),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'internal', 'message': 'gate store down'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })
        body2 = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=fail_runner)
        self.assertTrue(body2['partial'])
        self.assertEqual(body2['gates_status'], 'unavailable')
        self.assertEqual(len(body2['source_issues']), 2)
        joined = json.dumps(body2['source_issues'], ensure_ascii=False)
        self.assertNotIn(fake_tok[:14], joined)
        self.assertNotIn(fake_home, joined)
        # Generic runner labels (LOW-4)
        self.assertNotIn('Orca', joined)

        body3 = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=None)
        self.assertFalse(body3['runner_configured'])
        self.assertFalse(body3['partial'])
        self.assertEqual(body3['source_issues'], [])

    def test_runner_item_enriches_description_done_means_and_tech_details(self):
        item_payload = {
            'number': 88,
            'title': '版本發佈前檢查拍板',
            'description': '單元測試與公開稽核皆已通過，等待最後發佈確認。',
            'doneMeans': '取得拍板後依序打版並驗收綠燈。',
            'version': 5,
            'updatedAt': self.now * 1000,
            'owner': {'name': 'alpha-bot'},
            'question': {
                'eventId': 'e101',
                'gist': '請拍板是否發佈新版本',
                'text': '背景完整說明\n第二行補充細節\n請選擇以下方案：',
                'decisions': [{
                    'question': '是否發佈？',
                    'replies': [
                        {'label': '核准發佈', 'detail': '依序打版並驗收', 'recommended': True},
                        {'label': '暫緩發佈', 'detail': '先留在本機', 'recommended': False},
                    ],
                }],
            },
        }
        runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (0, json.dumps({'ok': True, 'result': {'items': [item_payload]}}), ''),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'run_required', 'message': 'no run'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })
        body = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=runner)
        ask = body['asks'][0]
        labels = [s['label'] for s in ask['detail_sections']]
        self.assertIn('項目背景', labels)
        self.assertIn('完成條件', labels)
        self.assertIn('完整提問內容', labels)
        tech = {t['key']: t['value'] for t in ask['tech_details']}
        self.assertEqual(tech['item'], '#88')
        self.assertEqual(tech['event_id'], 'e101')

    def test_decisions_memory_absent_hub_degrades_cleanly_and_populated_hub_counts_accurately(self):
        missing = self.root / 'no-hub.sqlite3'
        res_missing = office_mod.list_decisions(hub_path=str(missing))
        self.assertTrue(res_missing['ok'])
        self.assertFalse(res_missing['available'])
        self.assertEqual(res_missing['total'], 0)
        self.assertEqual(res_missing['decisions'], [])

        hub = self.root / 'hub.sqlite3'
        conn = sqlite3.connect(str(hub))
        conn.executescript("""
            CREATE TABLE decisions (
                id TEXT PRIMARY KEY, policy_code TEXT, category TEXT, scope TEXT, topic TEXT,
                decision TEXT, when_trigger TEXT, principle TEXT, default_action TEXT,
                authority TEXT, exceptions TEXT, status TEXT, hit_count INTEGER,
                last_hit_at INTEGER, created_at INTEGER, updated_at INTEGER, tags_json TEXT
            );
            INSERT INTO decisions VALUES (
                'd1','D01','arch','global','本地優先','一律本地優先','選型時','資料主權','先本機',
                'auto_decide','','active',3,1700000000,1700000000,1700000000,'[]'
            );
            INSERT INTO decisions VALUES (
                'd2','D02','delivery','global','已取代規則','舊版','舊時','舊原則','舊動作',
                'auto_decide','','superseded',0,NULL,1700000000,1700000000,'[]'
            );
        """)
        conn.commit()
        conn.close()

        res_ok = office_mod.list_decisions(hub_path=str(hub))
        self.assertTrue(res_ok['ok'])
        self.assertTrue(res_ok['available'])
        self.assertEqual(res_ok['total'], 1)
        self.assertEqual(len(res_ok['decisions']), 1)
        self.assertEqual(res_ok['decisions'][0]['policy_code'], 'D01')

    def test_headless_runner_reply_passes_system_sender_and_canonical_retry_uuid(self):
        captured = []

        def strict_runner(args, input_text=None, timeout=5.0):
            captured.append((list(args), input_text))
            self.assertIn('--from', args)
            sender = args[args.index('--from') + 1]
            self.assertEqual(sender, 'notify:ui-deck')
            retry = args[args.index('--retry-request') + 1]
            # Must always be a canonical RFC 4122 UUID even when caller sends a non-UUID request_id
            parsed = uuid.UUID(retry)
            self.assertEqual(str(parsed), retry)
            return 0, json.dumps({'ok': True, 'result': {'message': {'id': 'msg-headless-1'}}}), ''

        with patch.dict(os.environ, {'TT_RUNNER_SENDER': 'notify:ui-deck'}):
            # Non-UUID request_id is deterministically mapped to a valid UUIDv5
            status, payload = asks_mod.answer_blocked_ask(
                str(self.db_path),
                {
                    'kind': 'runner_item', 'ask_id': 'runner_item:321', 'bot_name': 'alpha-bot',
                    'item_number': 321, 'selected_option': '方案 A', 'answer_text': '直接推進',
                    'request_id': 'req-plain-1234',
                },
                runner=strict_runner,
            )
            self.assertEqual(status, 200, payload)
            self.assertEqual(payload['delivery'], 'dispatched')
            self.assertEqual(captured[0][0][captured[0][0].index('--retry-request') + 1],
                             asks_mod._retry_request_uuid('req-plain-1234'))

            # Canonical UUID request_id passes through verbatim
            exact_uuid = str(uuid.uuid4())
            status2, payload2 = asks_mod.answer_blocked_ask(
                str(self.db_path),
                {
                    'kind': 'runner_gate', 'ask_id': 'runner_gate:g-headless', 'gate_id': 'g-headless',
                    'selected_option': '', 'answer_text': '同意通過', 'request_id': exact_uuid,
                },
                runner=strict_runner,
            )
            self.assertEqual(status2, 200, payload2)
            self.assertEqual(captured[1][0][captured[1][0].index('--retry-request') + 1], exact_uuid)

    def test_headless_runner_exec_error_exposes_scrubbed_diagnostic_detail(self):
        def broken_runner(_args, input_text=None, timeout=5.0):
            raise FileNotFoundError(2, 'No such file or directory', '/private/path/runner')

        status, payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'runner_item', 'ask_id': 'runner_item:404', 'bot_name': 'alpha-bot',
                'item_number': 404, 'selected_option': '同意', 'answer_text': '',
                'request_id': str(uuid.uuid4()),
            },
            runner=broken_runner,
        )
        self.assertEqual(status, 502)
        self.assertEqual(payload['code'], 'runner_failed')
        self.assertIn('exec_error', payload['detail'])
        self.assertNotIn('/private/path/runner', payload['detail'])

    def test_multi_question_runner_item_deduplicates_trailing_option_list_in_detail_sections(self):
        prose = (
            '【專案與背景】本輪檢視器優化已完成審查，但發現兩項操作阻擋問題。\n'
            '【卡在哪一題】需拍板修補範圍與合併後是否自動部署。\n'
            '【推薦 vs 替代選項】推薦一次收齊阻擋與體驗問題，先合進遠端不自動部署。'
        )
        full_question_text = (
            prose
            + '\n\n1. 這一輪修補範圍要做到哪裡？\n'
            + '- 全部收齊（修兩項阻擋與體驗漏洞） (recommended): 一次修乾淨\n'
            + '- 最小修補（只修兩項阻擋）: 最快進複審\n\n'
            + '2. 過審後要推進到哪一步？\n'
            + '- 合併推上遠端但不部署 (recommended): 等確認再部署\n'
            + '- 合併後直接部署正式機: 自動跑完上線'
        )
        item_payload = {
            'number': 5960,
            'title': '全面優化審查拍板',
            'description': '審查指出兩項阻擋問題與次要體驗問題，請拍板修補範圍與推進節奏。',
            'doneMeans': '依拍板交辦修補並完成複審。',
            'version': 3,
            'updatedAt': self.now * 1000,
            'owner': {'name': 'alpha-bot'},
            'question': {
                'eventId': 'e5960',
                'gist': '【專案與背景】本輪檢視器優化已完成審查，但發現兩項操作阻擋問題。',
                'text': full_question_text,
                'decisions': [
                    {
                        'question': '這一輪修補範圍要做到哪裡？',
                        'replies': [
                            {'label': '全部收齊（修兩項阻擋與體驗漏洞）', 'detail': '一次修乾淨', 'recommended': True},
                            {'label': '最小修補（只修兩項阻擋）', 'detail': '最快進複審', 'recommended': False},
                        ],
                    },
                    {
                        'question': '過審後要推進到哪一步？',
                        'replies': [
                            {'label': '合併推上遠端但不部署', 'detail': '等確認再部署', 'recommended': True},
                            {'label': '合併後直接部署正式機', 'detail': '自動跑完上線', 'recommended': False},
                        ],
                    },
                ],
            },
        }
        runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (0, json.dumps({'ok': True, 'result': {'items': [item_payload]}}), ''),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'run_required', 'message': 'no run'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })
        body = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=runner)
        ask = body['asks'][0]
        self.assertEqual([o['group_index'] for o in ask['options']], [0, 0, 1, 1])
        sec_map = {s['label']: s['text'] for s in ask['detail_sections']}
        self.assertIn('完整提問內容', sec_map)
        self.assertIn('【推薦 vs 替代選項】', sec_map['完整提問內容'])
        # Trailing repeated option bullets are stripped from the detail section so they aren't printed twice
        self.assertNotIn('1. 這一輪修補範圍要做到哪裡？', sec_map['完整提問內容'])
        self.assertNotIn('2. 過審後要推進到哪一步？', sec_map['完整提問內容'])

    def test_high1_strict_dedupe_preserves_risk_bullets_capped_options_and_prose_lists(self):
        # Counterexample A: risk list mentioning short option label "合併" MUST NOT be stripped
        risk_block = '合併前注意風險：\n- 合併後會刪除舊資料表，無法還原\n- 需先備份 3 小時'
        item_risk = {
            'number': 5961,
            'title': '資料庫遷移合併拍板',
            'description': '遷移腳本已就緒。',
            'doneMeans': '取得核准後執行。',
            'version': 1,
            'updatedAt': self.now * 1000,
            'owner': {'name': 'alpha-bot'},
            'question': {
                'eventId': 'e5961',
                'gist': '背景說明。',
                'text': f'背景說明。\n【卡在哪一題】是否合併？\n\n{risk_block}',
                'decisions': [{
                    'question': '是否合併？',
                    'replies': [
                        {'label': '合併', 'detail': '立即執行遷移', 'recommended': False},
                        {'label': '暫緩', 'detail': '先保留現況', 'recommended': True},
                    ],
                }],
            },
        }
        # Counterexample B: options hit MAX_OPTIONS=12 cap -> trailing text MUST be preserved (no lost overflow options)
        many_replies = [{'label': f'方案 {i}', 'detail': f'說明 {i}', 'recommended': i == 1} for i in range(1, 16)]
        overflow_tail = '1. 選擇方案？\n' + '\n'.join(f'- 方案 {i}: 說明 {i}' for i in range(1, 16))
        item_capped = {
            'number': 5962,
            'title': '超過選項上限測試',
            'description': '共 15 個候選方案。',
            'doneMeans': '選定其一。',
            'version': 1,
            'updatedAt': self.now * 1000,
            'owner': {'name': 'alpha-bot'},
            'question': {
                'eventId': 'e5962',
                'gist': '請選擇方案。',
                'text': f'請選擇方案。\n\n{overflow_tail}',
                'decisions': [{'question': '選擇方案？', 'replies': many_replies}],
            },
        }
        # Counterexample C: ordinary numbered prose list (not options) -> MUST be preserved
        prose_list = '執行前檢查清單：\n1. 確認本機快照完成\n2. 確認通知群組已開啟'
        item_prose_list = {
            'number': 5963,
            'title': '正文編號清單保留測試',
            'description': '附檢查清單。',
            'doneMeans': '確認清單。',
            'version': 1,
            'updatedAt': self.now * 1000,
            'owner': {'name': 'alpha-bot'},
            'question': {
                'eventId': 'e5963',
                'gist': '請確認以下事項。',
                'text': f'請確認以下事項。\n\n{prose_list}',
                'decisions': [{
                    'question': '是否繼續？',
                    'replies': [
                        {'label': '繼續', 'detail': '', 'recommended': True},
                        {'label': '中止', 'detail': '', 'recommended': False},
                    ],
                }],
            },
        }
        runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (0, json.dumps({'ok': True, 'result': {'items': [item_risk, item_capped, item_prose_list]}}), ''),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'run_required', 'message': 'no run'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })
        asks = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=runner)['asks']}

        risk_detail = {s['label']: s['text'] for s in asks['runner_item:5961']['detail_sections']}['完整提問內容']
        self.assertIn('合併前注意風險：', risk_detail)
        self.assertIn('合併後會刪除舊資料表，無法還原', risk_detail)
        self.assertIn('需先備份 3 小時', risk_detail)

        capped_detail = {s['label']: s['text'] for s in asks['runner_item:5962']['detail_sections']}['完整提問內容']
        self.assertEqual(len(asks['runner_item:5962']['options']), asks_mod.MAX_OPTIONS)
        self.assertIn('方案 15', capped_detail)

        prose_detail = {s['label']: s['text'] for s in asks['runner_item:5963']['detail_sections']}['完整提問內容']
        self.assertIn('1. 確認本機快照完成', prose_detail)
        self.assertIn('2. 確認通知群組已開啟', prose_detail)

    def test_medium1_three_question_long_selected_option_over_300_chars_delivers_intact(self):
        captured = []

        def capture_runner(args, input_text=None, timeout=5.0):
            captured.append((list(args), input_text))
            return 0, json.dumps({'ok': True, 'result': {'message': {'id': 'msg-m1-ok'}}}), ''

        long_selected = '；'.join([
            f'Question 1 Scope of refactor and verification coverage：Full alignment with end-to-end browser tests and schema validation ({("A" * 40)})',
            f'Question 2 Rollout and merge sequencing after review：Merge to main via pull request and hold production rollout ({("B" * 40)})',
            f'Question 3 Post-release monitoring and rollback policy：Keep canary at ten percent for 24 hours before full cutover ({("C" * 40)})',
        ])
        self.assertGreater(len(long_selected), 300)
        self.assertLessEqual(len(long_selected), asks_mod.MAX_OPTION_CHARS)
        status, payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'runner_item', 'ask_id': 'runner_item:5964', 'bot_name': 'alpha-bot',
                'item_number': 5964, 'selected_option': long_selected, 'answer_text': '',
                'request_id': str(uuid.uuid4()),
            },
            runner=capture_runner,
        )
        self.assertEqual(status, 200, payload)
        self.assertIn(f'Selected option: {long_selected}', captured[0][1])

    def test_decision_card_context_zero_truncation_multiline_and_non_exclusive_progress(self):
        long_reason = (
            '【專案與背景】API 閘道服務高流量列表分頁穩定化。\n'
            '- 目前資料量已達 18 萬筆，舊版 Offset 分頁深頁查詢耗時 2.4 秒\n'
            '- 壓測與單元測試全數通過\n\n'
            '【目前狀況】' + ('詳細背景說明段落。' * 55)
        )
        long_question = '要改用 Cursor 分頁，還是維持 Offset 並加上頁數上限？\n請同時確認是否要在這輪更新前端元件。'
        long_opt_detail = '大資料集效能穩定且不會跳頁。\n- 缺點：需同步更新前端翻頁元件\n- 預估多半天工時 ' + ('補充利弊分析。' * 35)
        self.assertGreater(len(long_reason), 500)
        self.assertGreater(len(long_opt_detail), 250)

        self._add_task(
            't-multiline',
            project='alpha',
            title='分頁協定拍板',
            state='decision',
            last_action='剛跑完 10 萬筆壓測，Cursor 平均延遲 18ms',
        )
        self._add_card(
            'card-ml',
            't-multiline',
            question=long_question,
            options=[
                {'label': '方案 A：Cursor 分頁', 'detail': long_opt_detail, 'recommended': True},
                {'label': '方案 B：Offset 上限', 'detail': '改動最小，今天可上線', 'recommended': False},
            ],
            advice='方案 A：Cursor 分頁',
            reason=long_reason,
            fallback='暫緩合併等待確認',
        )

        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        ask = {a['ask_id']: a for a in body['asks']}['tt_task:t-multiline']
        self.assertIn('\n', ask['background'])
        self.assertIn('壓測與單元測試全數通過', ask['background'])
        self.assertIn('剛跑完 10 萬筆壓測', ask['background'])  # card_reason + clean_prose_last both preserved
        self.assertIn('\n', ask['question'])
        self.assertEqual(ask['question'], long_question)
        self.assertIn('\n', ask['options'][0]['detail'])
        self.assertIn('補充利弊分析', ask['options'][0]['detail'])
        self.assertIn('方案 A：Cursor 分頁', ask['recommendation_reason'])
        self.assertIn('暫緩合併等待確認', ask['recommendation_reason'])

    def test_multiline_markdown_detail_file_preserves_paragraphs_and_bullets(self):
        md_dir = self.allowed_root / 'docs' / 'ml-choice'
        md_dir.mkdir(parents=True)
        (md_dir / 'choice-card.md').write_text(
            '【專案與背景】\n'
            '第一段：金流重試模組需要決定退避策略。\n'
            '- 測試網已完成 500 次模擬\n'
            '- 失敗率從 4% 降至 0.2%\n\n'
            '【目前狀況】\n'
            '核心程式碼已完成，等待拍板退避上限。\n\n'
            '【卡在哪一題】\n'
            '重試退避上限要設為 30 秒還是 60 秒？\n'
            '若選 60 秒會延長單筆失敗回報時間。\n\n'
            '【推薦 vs 替代選項】\n'
            '- 推薦 30 秒上限：兼顧成功率與回應時間\n'
            '- 60 秒上限：成功率最高但回應偏慢\n',
            encoding='utf-8',
        )
        self._add_task('t-md-ml', project='alpha', title='退避上限拍板', handoff_ref='detail_file=docs/ml-choice/choice-card.md')
        ask = {a['ask_id']: a for a in asks_mod.list_blocked_asks(
            str(self.db_path), runner=None, detail_roots=[self.allowed_root],
        )['asks']}['tt_task:t-md-ml']
        self.assertIn('第一段：金流重試模組需要決定退避策略。', ask['background'])
        self.assertIn('- 測試網已完成 500 次模擬', ask['background'])
        self.assertIn('核心程式碼已完成，等待拍板退避上限。', ask['background'])
        self.assertIn('重試退避上限要設為 30 秒還是 60 秒？', ask['question'])
        self.assertIn('若選 60 秒會延長單筆失敗回報時間。', ask['question'])
        self.assertEqual([o['label'] for o in ask['options']], ['30 秒上限', '60 秒上限'])

    def test_project_label_original_demand_merge_folding_and_missing_tables_graceful(self):
        # Seed project table + formal req_group + split-only parent/child + runner item folding
        projects_mod.apply_004(self.db_path)
        migrate_mod.ensure_req_groups(self.db_path)
        fake_tok = _mk_token()
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute("INSERT INTO project(id, label, archived, created_at, updated_at) VALUES ('alpha', 'Alpha 交易平台', 0, ?, ?)", (self.now, self.now))
            db.execute(
                """INSERT INTO req_group(id, project, title, status, priority, rev, refined_spec,
                                         original_quote, split_criteria, created_at, updated_at)
                   VALUES ('grp-alpha-1', 'alpha', '結帳流程全面穩定化', 'active', 1, 1, 'spec',
                           ?, 'vertical slices', ?, ?)""",
                (f'原始需求：改善結帳逾時問題（token={fake_tok}）', self.now - 500, self.now - 100),
            )
            db.commit()

        # Task 1: formal group member + linked to runner_item #888 + detail_file
        (self.allowed_root / 'plan-888.md').write_text('【背景】結帳頁詳細方案\n', encoding='utf-8')
        self._add_task('t-done-1', project='alpha', title='PR1 基礎重試', state='closed')
        self._add_task(
            't-fold-888', project='alpha', title='PR2 結帳逾時保護', state='decision',
            handoff_ref='item=888|detail_file=plan-888.md',
        )
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                "INSERT INTO req_group_task(group_id, task_id, pr_order, split_rationale, role, attached_at, updated_at) VALUES ('grp-alpha-1','t-done-1',1,'先補底層重試','impl',?,?)",
                (self.now - 400, self.now - 400),
            )
            db.execute(
                "INSERT INTO req_group_task(group_id, task_id, pr_order, split_rationale, role, attached_at, updated_at) VALUES ('grp-alpha-1','t-fold-888',2,'再加逾時保護與降級','impl',?,?)",
                (self.now - 300, self.now - 300),
            )
            db.commit()

        # Task 2: split-only child (no req_group row, no original_quote)
        self._add_task('t-split-root', project='beta', title='報表匯出重構', state='waiting')
        self._add_task(
            't-split-child', project='beta', title='CSV 串流匯出', state='decision',
            handoff_ref='parent=t-split-root|pr_order=1/2|split_rationale=先做 CSV 再做 Excel',
        )
        # Task 3: standalone runner_item #999 (no linked tt_task)
        runner = _fake_runner_factory({
            'bot list': (0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''),
            'bot item list': (0, json.dumps({'ok': True, 'result': {'items': [
                {
                    'number': 888, 'title': 'Runner 結帳逾時拍板', 'description': 'Runner 描述',
                    'doneMeans': '完成降級開關', 'version': 1, 'updatedAt': self.now * 1000,
                    'owner': {'name': 'alpha-bot'},
                    'question': {'eventId': 'e888', 'gist': '等待確認逾時秒數', 'text': '逾時秒數設 5s 還是 10s？', 'decisions': []},
                },
                {
                    'number': 999, 'title': '獨立 Runner 提問', 'description': '這是一張沒有對應 tt_task 的獨立背景說明',
                    'doneMeans': '確認後可直接發布', 'version': 1, 'updatedAt': self.now * 1000,
                    'owner': {'name': 'alpha-bot'},
                    'question': {
                        'eventId': 'e999', 'gist': '',
                        'text': '【推薦 vs 替代選項】推薦先做小範圍灰度。\n【卡在哪一題】要直接發布嗎？',
                        'decisions': [],
                    },
                },
            ]}}), ''),
            'orchestration gate-list': (1, json.dumps({'ok': False, 'error': {'code': 'run_required', 'message': 'no run'}}), ''),
            'worktree ps': (0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''),
        })

        body = asks_mod.list_blocked_asks(str(self.db_path), refresh=True, runner=runner, detail_roots=[self.allowed_root])
        by_id = {a['ask_id']: a for a in body['asks']}

        # Folded runner_item:888 preserves project_label, task_title, original_demand, detail_preview, detail_ref!
        folded = by_id['runner_item:888']
        self.assertEqual(folded['task_id'], 't-fold-888')
        self.assertEqual(folded['project'], 'alpha')
        self.assertEqual(folded['project_label'], 'Alpha 交易平台')
        self.assertEqual(folded['task_title'], 'PR2 結帳逾時保護')
        self.assertIsNotNone(folded['detail_preview'])
        self.assertEqual(folded['detail_ref']['status'], 'ok')
        self.assertIsNotNone(folded['original_demand'])
        self.assertEqual(folded['original_demand']['title'], '結帳流程全面穩定化')
        self.assertEqual(folded['original_demand']['order_label'], 'PR 2/2')
        self.assertEqual(folded['original_demand']['completed_count'], 1)
        self.assertEqual(folded['original_demand']['order_total'], 2)
        self.assertIn('改善結帳逾時問題', folded['original_demand']['original_quote'])
        self.assertNotIn(fake_tok[:12], folded['original_demand']['original_quote'])  # secret scrubbed
        self.assertEqual(folded['original_demand']['split_rationale'], '再加逾時保護與降級')

        # Split-only child gets original_demand with root_task_id and empty original_quote
        split_ask = by_id['tt_task:t-split-child']
        self.assertEqual(split_ask['project_label'], 'beta')
        self.assertIsNotNone(split_ask['original_demand'])
        self.assertEqual(split_ask['original_demand']['title'], '報表匯出重構')
        self.assertEqual(split_ask['original_demand']['root_task_id'], 't-split-root')
        self.assertEqual(split_ask['original_demand']['original_quote'], '')
        self.assertEqual(split_ask['original_demand']['split_rationale'], '先做 CSV 再做 Excel')

        # Standalone runner_item surfaces description & doneMeans directly in background + recommendation_reason
        solo = by_id['runner_item:999']
        self.assertIsNone(solo['task_id'])
        self.assertIsNone(solo['original_demand'])
        self.assertIn('這是一張沒有對應 tt_task 的獨立背景說明', solo['background'])
        self.assertIn('確認後可直接發布', solo['background'])
        self.assertIn('推薦先做小範圍灰度', solo['recommendation_reason'])

        # Missing optional tables (project, req_group, req_group_task) degrade gracefully with zero crash
        bare_db = ui_synth.new_db(self.folder.name, name='bare.sqlite3', migrated=True)
        with contextlib.closing(store_mod.connection(str(bare_db))) as db:
            db.execute(
                """INSERT INTO task(id, project, title, state, driver, rev, wait_for, next_action,
                                    last_action, last_at, check_at, runner, priority, sort_key)
                   VALUES ('t-bare', 'gamma', '舊資料庫任務', 'decision', 'harness', 1, 'owner',
                           '是否繼續？', '剛完成檢查', ?, ?, 'idle', 1, ?)""",
                (self.now - 60, self.now + 3600, float(self.now - 60)),
            )
            db.commit()
        bare_body = asks_mod.list_blocked_asks(str(bare_db), runner=None)
        self.assertEqual(len(bare_body['asks']), 1)
        self.assertEqual(bare_body['asks'][0]['project_label'], 'gamma')
        self.assertIsNone(bare_body['asks'][0]['original_demand'])

    def test_store_single_task_read_returns_scrubbed_open_cards_without_polluting_list(self):
        fake_tok = _mk_token()
        self._add_task('t-detail-card', project='alpha', title='詳情抽屜決策卡', state='decision')
        self._add_card(
            'card-detail-1',
            't-detail-card',
            question='是否啟用新索引？\n會重建約 10 秒。',
            options=[
                {'label': '啟用新索引', 'detail': f'效能提升 5 倍（ref={fake_tok}）', 'recommended': True},
                {'label': '暫緩', 'detail': '維持現狀', 'recommended': False},
            ],
            advice='啟用新索引',
            reason=f'第一段背景\n\n第二段含密鑰 token={fake_tok}',
            fallback='暫緩',
        )
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            listing = store_mod.read(db, key=None)
            detail = store_mod.read(db, key='t-detail-card')
        # /api/tasks list payload does NOT carry open_cards
        self.assertTrue(all('open_cards' not in t for t in listing['tasks']))
        # /api/tasks/<id> detail carries scrubbed open_cards with multiline preserved
        self.assertIn('open_cards', detail)
        self.assertEqual(len(detail['open_cards']), 1)
        c0 = detail['open_cards'][0]
        self.assertEqual(c0['id'], 'card-detail-1')
        self.assertIn('\n', c0['question'])
        self.assertIn('第一段背景', c0['reason'])
        self.assertNotIn(fake_tok[:12], c0['reason'])
        self.assertNotIn(fake_tok[:12], c0['options'][0]['detail'])
        self.assertEqual(c0['options'][0]['recommended'], True)

    def test_h1_scrubs_pwd_and_non_http_uri_credentials_everywhere(self):
        migrate_mod.ensure_req_groups(self.db_path)
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                """INSERT INTO req_group(id, project, title, status, priority, rev, refined_spec,
                                         original_quote, split_criteria, created_at, updated_at)
                   VALUES ('grp-h1', 'alpha', '連線池遷移', 'active', 1, 1, 'spec',
                           '切到 postgres://u:p@db/app 且避免 pwd=secret123 寫死', 'vertical', ?, ?)""",
                (self.now - 300, self.now - 200),
            )
            db.commit()
        self._add_task(
            't-h1-sec',
            project='alpha',
            title='資料庫連線設定確認',
            state='decision',
            last_action='已完成測試，連到 redis://:cachepass@cache:6379/0 且 pwd=secret123 需改走環境變數',
        )
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                """INSERT INTO req_group_task(group_id, task_id, pr_order, split_rationale, role, attached_at, updated_at)
                   VALUES ('grp-h1', 't-h1-sec', 1, '先拔除 postgres://u:p@db/app 與 pwd=secret123', 'impl', ?, ?)""",
                (self.now - 100, self.now - 100),
            )
            db.commit()
        self._add_card(
            'card-h1',
            't-h1-sec',
            question='是否改用 Secret Manager 取代 postgres://u:p@db/app？',
            options=[
                {'label': '改用 Secret Manager', 'detail': '移除 pwd=secret123 與 redis://:cachepass@cache:6379/0', 'recommended': True},
                {'label': '暫緩', 'detail': '維持現狀', 'recommended': False},
            ],
            advice='改用 Secret Manager（不要留 pwd=secret123）',
            reason='目前測試環境出現 pwd=secret123 與 postgres://u:p@db/app 風險',
            fallback='暫停使用 postgres://u:p@db/app',
        )
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        serialized_asks = json.dumps(body['asks'], ensure_ascii=False)
        for leak in ('secret123', 'u:p@', 'cachepass'):
            self.assertNotIn(leak, serialized_asks)
        self.assertIn('[redacted]', serialized_asks)

        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            detail = store_mod.read(db, key='t-h1-sec')
        serialized_cards = json.dumps(detail['open_cards'], ensure_ascii=False)
        for leak in ('secret123', 'u:p@', 'cachepass'):
            self.assertNotIn(leak, serialized_cards)
        self.assertIn('[redacted]', serialized_cards)

    def test_h2_merge_preserves_short_background_and_progress_even_when_runner_has_gist(self):
        self._add_task(
            't-h2-fold',
            project='alpha',
            title='折疊任務保留短背景',
            state='decision',
            handoff_ref='complexity=C1|item=808',
            last_action='已完成資料庫備份與回歸驗證',
        )
        self._add_card(
            'card-h2',
            't-h2-fold',
            question='確認切換方案？',
            options=[{'label': '切換', 'detail': '零停機', 'recommended': True}],
            advice='切換',
            reason='短背景：舊節點磁碟剩餘 8%',
            fallback='先觀望',
        )

        def runner_stub(args, input_text=None, timeout=10):
            if args[:2] == ['bot', 'list']:
                return 0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''
            if args[:3] == ['bot', 'item', 'list']:
                return 0, json.dumps({
                    'ok': True,
                    'result': {
                        'items': [{
                            'number': 808,
                            'title': '節點切換確認',
                            'version': 1,
                            'updatedAt': int(self.now * 1000),
                            'owner': {'name': 'alpha-bot'},
                            'question': {
                                'eventId': 'ev-808',
                                'gist': 'Runner 端簡短摘要：請拍板節點切換',
                                'text': '請拍板是否立即切換主節點？',
                                'decisions': [{'question': '切換？', 'replies': [{'label': '切換', 'recommended': True}]}],
                            },
                        }],
                    },
                }), ''
            if args[:2] == ['orchestration', 'gate-list']:
                return 1, json.dumps({'ok': False, 'error': {'code': 'run_required'}}), ''
            if args[:2] == ['worktree', 'ps']:
                return 0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''
            return 1, '', 'unknown'

        body = asks_mod.list_blocked_asks(str(self.db_path), runner=runner_stub)
        by_id = {a['ask_id']: a for a in body['asks']}
        self.assertIn('runner_item:808', by_id)
        self.assertNotIn('tt_task:t-h2-fold', by_id)
        folded = by_id['runner_item:808']
        self.assertEqual(folded['task_id'], 't-h2-fold')
        self.assertIn('t-h2-fold', folded['linked_task_ids'])
        self.assertIn('Runner 端簡短摘要', folded['background'])
        self.assertIn('短背景：舊節點磁碟剩餘 8%', folded['background'])
        self.assertIn('已完成資料庫備份與回歸驗證', folded['background'])

    def test_h3_ancestor_formal_group_and_missing_root_exists_flag(self):
        migrate_mod.ensure_req_groups(self.db_path)
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                """INSERT INTO req_group(id, project, title, status, priority, rev, refined_spec,
                                         original_quote, split_criteria, created_at, updated_at)
                   VALUES ('grp-anc', 'alpha', '父層正式需求', 'active', 1, 1, 'spec',
                           '老闆原話：父任務拆出來的子任務也要看得到這句原話', 'vertical', ?, ?)""",
                (self.now - 500, self.now - 400),
            )
            db.commit()
        # Parent task bound to formal req_group; child task linked only via parent= (NOT in req_group_task)
        self._add_task('t-anc-root', project='alpha', title='父任務', state='running', wait_for=None)
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            db.execute(
                """INSERT INTO req_group_task(group_id, task_id, pr_order, split_rationale, role, attached_at, updated_at)
                   VALUES ('grp-anc', 't-anc-root', 1, '主需求入口', 'spec', ?, ?)""",
                (self.now - 450, self.now - 450),
            )
            db.commit()
        self._add_task(
            't-anc-child',
            project='alpha',
            title='子任務決策',
            state='decision',
            handoff_ref='parent=t-anc-root|pr_order=2|split_rationale=子任務單獨實作',
        )
        # Orphan split child pointing at a non-existent parent task row
        self._add_task(
            't-orphan-child',
            project='beta',
            title='缺父任務列子任務',
            state='decision',
            handoff_ref='parent=t-ghost-root|pr_order=1',
        )
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        by_id = {a['ask_id']: a for a in body['asks']}
        child = by_id['tt_task:t-anc-child']
        self.assertIsNotNone(child['original_demand'])
        self.assertEqual(child['original_demand']['title'], '父層正式需求')
        self.assertIn('父任務拆出來的子任務也要看得到這句原話', child['original_demand']['original_quote'])
        self.assertEqual(child['original_demand']['root_exists'], True)

        orphan = by_id['tt_task:t-orphan-child']
        self.assertIsNotNone(orphan['original_demand'])
        self.assertEqual(orphan['original_demand']['root_task_id'], 't-ghost-root')
        self.assertEqual(orphan['original_demand']['root_exists'], False)

    def test_h5_markdown_headings_and_multiline_recommendation_prose(self):
        md = (
            '## 背景\n'
            '第一段 Markdown 背景說明。\n'
            '第二行補充風險。\n\n'
            '## 問題\n'
            '請問要選哪種快取策略？\n\n'
            '## 選項\n'
            '- 選項 A（推薦）：本地 LRU + 30 秒 TTL\n'
            '- 選項 B：每次直接查 DB\n'
        )
        parsed = asks_mod._parse_detail_content(md, '.md', filename='decision.md')
        self.assertIn('第一段 Markdown 背景說明', parsed['background'])
        self.assertIn('第二行補充風險', parsed['background'])
        self.assertIn('請問要選哪種快取策略？', parsed['question'])
        self.assertEqual(len(parsed['options']), 2)
        self.assertTrue(parsed['options'][0]['recommended'])

        prose = (
            '【專案與背景】列表效能優化。\n'
            '【卡在哪一題】要選哪個方案？\n'
            '【推薦 vs 替代選項】推薦方案 A（Cursor 分頁）。\n'
            '補充理由：壓測 P99 僅 18ms，不會重複漏列。\n'
            '- 方案 A：Cursor 分頁（推薦）\n'
            '- 方案 B：維持 Offset 並限 500 頁\n'
            '【是否記成以後自動照辦】本次單次決定\n'
        )
        # Without structured options: preserves multi-line reasoning AND unstructured option lines
        rec_unstructured = asks_mod._extract_recommendation_from_prose(prose, options=[])
        self.assertIn('推薦方案 A', rec_unstructured)
        self.assertIn('壓測 P99 僅 18ms', rec_unstructured)
        self.assertIn('方案 B：維持 Offset 並限 500 頁', rec_unstructured)
        self.assertNotIn('本次單次決定', rec_unstructured)

    def test_a1_no_double_recommendation_prefix(self):
        self._add_task('t-a1-prefix', project='alpha', title='不重複推薦前綴', state='decision')
        self._add_card(
            'card-a1',
            't-a1-prefix',
            question='確認方案？',
            options=[{'label': '選項 A', 'detail': '穩定', 'recommended': True}],
            advice='推薦：選項 A：Cursor 分頁',
            reason='背景說明',
            fallback='暫緩合併',
        )
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        ask = next(a for a in body['asks'] if a['ask_id'] == 'tt_task:t-a1-prefix')
        self.assertTrue(ask['recommendation_reason'].startswith('推薦：選項 A：Cursor 分頁'))
        self.assertFalse(ask['recommendation_reason'].startswith('推薦：推薦：'))

    def test_h1_fix2_uppercase_cjk_uri_and_sensitive_tech_details_redacted(self):
        upper_uri = 'POSTGRES://' + 'u:secret@' + 'db/app'
        cjk_uri = '連線postgres://' + 'u:secret@' + 'db/app'
        cjk_redis = '快取REDIS://' + ':redisSecret88@' + 'cache:6379/0'
        self._add_task(
            't-h1-fix2',
            project='alpha',
            title='大小寫與中文緊鄰連線脫敏',
            state='decision',
            last_action='stage=build batch=demo-02 pwd=mySecret99 api_key=keyVal77 env=staging',
            handoff_ref='complexity=C1|dsn=POSTGRES://u:secret@db/app|auth=tokVal55',
        )
        self._add_card(
            'card-h1-fix2',
            't-h1-fix2',
            question=f'確認切換 {upper_uri} 與 {cjk_uri}？',
            options=[
                {'label': '切換環境變數', 'detail': f'移除 {cjk_redis}', 'recommended': True},
                {'label': '暫緩', 'detail': '維持現狀', 'recommended': False},
            ],
            advice=f'切換並拔除 {upper_uri}',
            reason=f'目前出現 {upper_uri} 及 {cjk_uri}',
            fallback=f'暫停 {cjk_uri}',
        )
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        ask = next(a for a in body['asks'] if a['ask_id'] == 'tt_task:t-h1-fix2')
        serialized_ask = json.dumps(ask, ensure_ascii=False)
        for leak in ('u:secret@', 'redisSecret88', 'mySecret99', 'keyVal77', 'tokVal55'):
            self.assertNotIn(leak, serialized_ask)
        tech_map = {t['key']: t['value'] for t in ask['tech_details']}
        self.assertEqual(tech_map.get('pwd'), '[REDACTED]')
        self.assertEqual(tech_map.get('api_key'), '[REDACTED]')
        self.assertEqual(tech_map.get('dsn'), '[REDACTED]')
        self.assertEqual(tech_map.get('auth'), '[REDACTED]')
        self.assertEqual(tech_map.get('batch'), 'demo-02')

        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            detail = store_mod.read(db, key='t-h1-fix2')
        serialized_cards = json.dumps(detail['open_cards'], ensure_ascii=False)
        for leak in ('u:secret@', 'redisSecret88'):
            self.assertNotIn(leak, serialized_cards)
        self.assertIn('[redacted]', serialized_cards)

    def test_h2_fix2_exact_dedup_keeps_opposite_progress_and_2400_gist_preserves_overflow(self):
        # Part A: exact paragraph/line dedup never drops "近期進展：完成部署" against "尚未完成部署"
        self._add_task(
            't-h2-sem',
            project='alpha',
            title='語意相反進展保留',
            state='decision',
            last_action='完成部署',
        )
        self._add_card(
            'card-h2-sem',
            't-h2-sem',
            question='確認下階段？',
            options=[{'label': '繼續', 'detail': '驗證流量', 'recommended': True}],
            advice='繼續',
            reason='尚未完成部署',
            fallback='先觀望',
        )
        body_a = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        ask_a = next(a for a in body_a['asks'] if a['ask_id'] == 'tt_task:t-h2-sem')
        self.assertIn('尚未完成部署', ask_a['background'])
        self.assertIn('近期進展：完成部署', ask_a['background'])

        # Direct _merge_background_blocks check: opposite semantics survive while exact duplicate collapses
        merged_sem, ov_sem = asks_mod._merge_background_blocks('尚未完成部署', '近期進展：完成部署')
        self.assertIn('尚未完成部署', merged_sem)
        self.assertIn('近期進展：完成部署', merged_sem)
        self.assertEqual(ov_sem, '')
        merged_dup, ov_dup = asks_mod._merge_background_blocks('完成部署', '近期進展：完成部署')
        self.assertEqual(merged_dup, '完成部署')
        self.assertEqual(ov_dup, '')

        # Part B: 2400-char runner_item gist preserves linked tt_task background in detail_sections
        self._add_task(
            't-h2-long-gist',
            project='alpha',
            title='超長 gist 保留關聯背景',
            state='decision',
            handoff_ref='complexity=C1|item=809',
            last_action='近期關鍵進度：已完成壓測並準備切換',
        )
        self._add_card(
            'card-h2-long',
            't-h2-long-gist',
            question='確認放行？',
            options=[{'label': '放行', 'detail': '開始灰度', 'recommended': True}],
            advice='放行',
            reason='關聯短背景：主庫 CPU 已達 85%',
            fallback='暫緩',
        )
        long_gist = '長摘要內容。' * 400  # 2400 chars

        def runner_stub(args, input_text=None, timeout=10):
            if args[:2] == ['bot', 'list']:
                return 0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''
            if args[:3] == ['bot', 'item', 'list']:
                return 0, json.dumps({
                    'ok': True,
                    'result': {
                        'items': [{
                            'number': 809,
                            'title': '超長摘要項目',
                            'version': 1,
                            'updatedAt': int(self.now * 1000),
                            'owner': {'name': 'alpha-bot'},
                            'question': {
                                'eventId': 'ev-809',
                                'gist': long_gist,
                                'text': '是否放行灰度？',
                                'decisions': [{'question': '放行？', 'replies': [{'label': '放行', 'recommended': True}]}],
                            },
                        }],
                    },
                }), ''
            if args[:2] == ['orchestration', 'gate-list']:
                return 1, json.dumps({'ok': False, 'error': {'code': 'run_required'}}), ''
            if args[:2] == ['worktree', 'ps']:
                return 0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''
            return 1, '', 'unknown'

        body_b = asks_mod.list_blocked_asks(str(self.db_path), runner=runner_stub)
        folded = next(a for a in body_b['asks'] if a['ask_id'] == 'runner_item:809')
        self.assertEqual(len(folded['background']), asks_mod.MAX_CONTEXT_CHARS)
        combined = folded['background'] + '\n' + '\n'.join(s['text'] for s in folded.get('detail_sections') or [])
        self.assertIn('關聯短背景：主庫 CPU 已達 85%', combined)
        self.assertIn('近期關鍵進度：已完成壓測並準備切換', combined)
        self.assertTrue(any(s.get('label') == '關聯任務前情' for s in folded.get('detail_sections') or []))

    def test_h7_32kb_single_line_json_background_is_linear_and_scrubbed(self):
        # 1) Pure 32KB single-line payload (worst-case regex backtracking shape) parses in linear time
        raw_alpha = json.dumps({'background': 'a' * 32768, 'question': '是否繼續？'}, ensure_ascii=False)
        t0 = time.perf_counter()
        parsed_alpha = asks_mod._parse_detail_json(raw_alpha)
        elapsed_alpha = time.perf_counter() - t0
        self.assertLess(elapsed_alpha, 0.25, f'32KB alpha JSON parse took {elapsed_alpha:.4f}s (expected < 0.25s)')
        self.assertEqual(len(parsed_alpha['background']), asks_mod.MAX_CONTEXT_CHARS)

        # 2) 32KB single-line payload with secrets near start and straddling the 2400-char boundary
        secret_uri = 'POSTGRES://' + 'u:topSecret@' + 'db.example.com/app'
        pad_a = 'a' * 120
        pad_b = 'b' * (2388 - len(pad_a) - len(secret_uri) - 4)
        bg_32k = f'{pad_a} {secret_uri} {pad_b} 連線{secret_uri} ' + ('c' * 30000)
        self.assertGreater(len(bg_32k), 32000)
        raw_json = json.dumps({'background': bg_32k, 'question': '是否繼續？'}, ensure_ascii=False)

        t1 = time.perf_counter()
        parsed = asks_mod._parse_detail_json(raw_json)
        elapsed = time.perf_counter() - t1

        self.assertLess(elapsed, 0.25, f'32KB secret JSON parse took {elapsed:.4f}s (expected < 0.25s)')
        self.assertLessEqual(len(parsed['background']), asks_mod.MAX_CONTEXT_CHARS)
        self.assertNotIn('u:topSecret@', parsed['background'])
        self.assertIn('[redacted]@db.example.com/app', parsed['background'])
        self.assertEqual(parsed['question'], '是否繼續？')

    def test_h1_h7_fix3_boundary_300char_pwd_uri_and_700char_signed_url_and_linear_timing(self):
        # 1) 300-char password postgres URI starting at char 2360 must leave 0 password prefix exposed after 2400 cut
        long_pwd = 'P' + ('x9' * 149) + 'Z'
        self.assertEqual(len(long_pwd), 300)
        uri_300 = 'postgres://' + 'user:' + long_pwd + '@host.example.com/db'
        bg_boundary = ('a' * 2359) + ' ' + uri_300 + (' z' * 100)
        parsed_uri = asks_mod._parse_detail_json(json.dumps({'background': bg_boundary, 'question': 'ok?'}))
        self.assertLessEqual(len(parsed_uri['background']), asks_mod.MAX_CONTEXT_CHARS)
        self.assertNotIn(long_pwd[:12], parsed_uri['background'])
        self.assertNotIn('user:', parsed_uri['background'])
        self.assertIn('[redacted]@host.example.com/db', parsed_uri['background'])

        # 2) 700-char path signed URL (?sig=...) must mask sig 100% without breaking benign params
        sig_val = 'SIG' + 'DEMO' + '987654'
        signed_url = 'https://example.com/' + ('p' * 700) + f'?sig={sig_val}&stage_key=dev'
        parsed_sig = asks_mod._parse_detail_json(json.dumps({'background': f'連結：{signed_url}', 'question': 'ok?'}))
        self.assertNotIn(sig_val, parsed_sig['background'])
        self.assertIn('sig=[REDACTED]', parsed_sig['background'])
        self.assertIn('stage_key=dev', parsed_sig['background'])

        # 3) 8K / 16K / 32K single-line JSON parse stays strictly linear O(N) and < 25ms
        for sz in (8192, 16384, 32768):
            raw = json.dumps({'background': 'a' * sz, 'question': 'ok?'})
            runs = []
            for _ in range(3):
                t0 = time.perf_counter()
                out = asks_mod._parse_detail_json(raw)
                runs.append((time.perf_counter() - t0) * 1000.0)
            median_ms = sorted(runs)[1]
            self.assertEqual(len(out['background']), asks_mod.MAX_CONTEXT_CHARS)
            self.assertLess(median_ms, 25.0, f'{sz}B single-line JSON median {median_ms:.2f}ms >= 25ms')

    def test_h1_fix3_compound_db_pwd_redacted_in_background_and_tech_details_without_false_positives(self):
        self._add_task(
            't-h1-fix3-kv',
            project='alpha',
            title='複合敏感鍵遮蔽',
            state='decision',
            last_action='stage_key=dev key_metric=99 db_pwd=myDbSecret1 db-pwd=myDbSecret2 env=staging',
            handoff_ref='stage_key=dev|db_pwd=myDbSecret1|db-pwd=myDbSecret2|key_metric=99',
        )
        self._add_card(
            'card-h1-fix3-kv',
            't-h1-fix3-kv',
            question='確認連線參數？',
            options=[{'label': '確認', 'detail': '切走 db_pwd=myDbSecret1', 'recommended': True}],
            advice='確認',
            reason='檢查到 db_pwd=myDbSecret1 與 db-pwd=myDbSecret2，同時保留 stage_key=dev 與 key_metric=99',
            fallback='暫緩',
        )
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        ask = next(a for a in body['asks'] if a['ask_id'] == 'tt_task:t-h1-fix3-kv')
        serialized = json.dumps(ask, ensure_ascii=False)
        self.assertNotIn('myDbSecret1', serialized)
        self.assertNotIn('myDbSecret2', serialized)
        self.assertIn('db_pwd=[REDACTED]', ask['background'])
        self.assertIn('db-pwd=[REDACTED]', ask['background'])
        self.assertIn('stage_key=dev', ask['background'])
        self.assertIn('key_metric=99', ask['background'])
        tech_map = {t['key']: t['value'] for t in ask['tech_details']}
        self.assertEqual(tech_map.get('db_pwd'), '[REDACTED]')
        self.assertEqual(tech_map.get('db-pwd'), '[REDACTED]')
        self.assertEqual(tech_map.get('stage_key'), 'dev')
        self.assertEqual(tech_map.get('key_metric'), '99')

    def test_h2_fix3_2400_gist_plus_2400_card_reason_preserves_last_action_on_fold(self):
        long_reason = '任務背景說明。' * 343  # 2401 chars -> fills MAX_CONTEXT_CHARS
        last_prog = '最新進展標記：壓測全數通過且已鎖定切換窗口'
        self._add_task(
            't-h2-fix3-both',
            project='alpha',
            title='雙 2400 折疊保留最新進展',
            state='decision',
            handoff_ref='complexity=C1|item=810',
            last_action=last_prog,
        )
        self._add_card(
            'card-h2-fix3-both',
            't-h2-fix3-both',
            question='是否執行切換？',
            options=[{'label': '執行', 'detail': '立即切換', 'recommended': True}],
            advice='執行',
            reason=long_reason,
            fallback='暫緩',
        )
        long_gist = '摘要說明內容。' * 343  # 2401 chars

        def runner_stub(args, input_text=None, timeout=10):
            if args[:2] == ['bot', 'list']:
                return 0, json.dumps({'ok': True, 'result': {'bots': [{'name': 'alpha-bot', 'paused': False}]}}), ''
            if args[:3] == ['bot', 'item', 'list']:
                return 0, json.dumps({
                    'ok': True,
                    'result': {
                        'items': [{
                            'number': 810,
                            'title': '雙超長背景折疊',
                            'version': 1,
                            'updatedAt': int(self.now * 1000),
                            'owner': {'name': 'alpha-bot'},
                            'question': {
                                'eventId': 'ev-810',
                                'gist': long_gist,
                                'text': '是否執行切換？',
                                'decisions': [{'question': '切換？', 'replies': [{'label': '執行', 'recommended': True}]}],
                            },
                        }],
                    },
                }), ''
            if args[:2] == ['orchestration', 'gate-list']:
                return 1, json.dumps({'ok': False, 'error': {'code': 'run_required'}}), ''
            if args[:2] == ['worktree', 'ps']:
                return 0, json.dumps({'ok': True, 'result': {'worktrees': []}}), ''
            return 1, '', 'unknown'

        body = asks_mod.list_blocked_asks(str(self.db_path), runner=runner_stub)
        folded = next(a for a in body['asks'] if a['ask_id'] == 'runner_item:810')
        sec_text = '\n'.join(s['text'] for s in (folded.get('detail_sections') or []))
        self.assertIn('任務背景說明。', sec_text)
        self.assertIn(last_prog, sec_text)
        self.assertTrue(any(s.get('label') == '近期進展' for s in (folded.get('detail_sections') or [])))

    def test_fix4_shared_scrubber_covers_colon_prefixed_db_pwd_and_store_open_cards_all_fields(self):
        sig_val = 'SIG' + 'OPEN' + '778899'
        long_signed = 'https://example.com/' + ('q' * 700) + f'?sig={sig_val}&stage_key=dev'
        upper_uri = 'POSTGRES://' + 'u:openSec1@' + 'db.example.com/app'
        cjk_uri = '連線postgres://' + 'u:openSec2@' + 'db.example.com/app'
        self._add_task(
            't-fix4-shared',
            project='alpha',
            title='共用遮罩一致驗證',
            state='decision',
            last_action='stage_key=dev db_pwd=mySecret42 db-pwd=mySecret43 env=staging',
            handoff_ref='stage_key=dev|db_pwd=mySecret42|db-pwd=mySecret43',
        )
        self._add_card(
            'card-fix4-shared',
            't-fix4-shared',
            question=f'請確認 DB: db_pwd=mySecret42 與 {upper_uri}？',
            options=[
                {'label': '切換環境變數', 'detail': f'移除 DB: db_pwd=mySecret42、db-pwd=mySecret43 與 {long_signed}', 'recommended': True},
                {'label': '暫緩', 'detail': f'目前仍指到 {cjk_uri}', 'recommended': False},
            ],
            advice='切換環境變數',
            reason=f'檢查結果 DB: db_pwd=mySecret42 且 db-pwd=mySecret43，連結 {long_signed}，{upper_uri} 與 {cjk_uri}。' + ('說明文字。' * 30),
            fallback='暫緩切換',
        )

        # 1) /api/office/blocked-asks (background, detail_sections, tech_details)
        body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        ask = next(a for a in body['asks'] if a['ask_id'] == 'tt_task:t-fix4-shared')
        ask_json = json.dumps(ask, ensure_ascii=False)
        for leak in ('mySecret42', 'mySecret43', sig_val, 'u:openSec1@', 'u:openSec2@'):
            self.assertNotIn(leak, ask_json)
        self.assertIn('DB: db_pwd=[REDACTED]', ask['background'])
        self.assertIn('db-pwd=[REDACTED]', ask['background'])
        self.assertIn('sig=[REDACTED]', ask['background'])
        sec_all = '\n'.join(s['text'] for s in (ask.get('detail_sections') or []))
        self.assertIn('DB: db_pwd=[REDACTED]', sec_all)
        tech_map = {t['key']: t['value'] for t in ask['tech_details']}
        self.assertEqual(tech_map.get('db_pwd'), '[REDACTED]')
        self.assertEqual(tech_map.get('db-pwd'), '[REDACTED]')
        self.assertEqual(tech_map.get('stage_key'), 'dev')

        # 2) /api/tasks/<id> open_cards (reason + options[0].detail + options[1].detail)
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            detail = store_mod.read(db, key='t-fix4-shared')
        self.assertEqual(len(detail['open_cards']), 1)
        c0 = detail['open_cards'][0]
        cards_json = json.dumps(c0, ensure_ascii=False)
        for leak in ('mySecret42', 'mySecret43', sig_val, 'u:openSec1@', 'u:openSec2@'):
            self.assertNotIn(leak, cards_json)
        self.assertIn('DB: db_pwd=[REDACTED]', c0['reason'])
        self.assertIn('db-pwd=[REDACTED]', c0['reason'])
        self.assertIn('sig=[REDACTED]', c0['reason'])
        self.assertIn('DB: db_pwd=[REDACTED]', c0['options'][0]['detail'])
        self.assertIn('sig=[REDACTED]', c0['options'][0]['detail'])
        self.assertIn('[redacted]@db.example.com/app', c0['options'][1]['detail'])

    def test_fix4_multi_task_same_item_fold_preserves_2400_reason_and_both_progress_entries(self):
        long_reason_1 = '任務一完整前情背景。' * 240  # 2400 chars
        prog_1 = '任務一進展：資料庫備份與校驗已完成'
        prog_2 = '任務二進展：灰度路由規則已驗證通過'
        self._add_task(
            't-fix4-m1',
            project='alpha',
            title='同項折疊任務一',
            state='decision',
            handoff_ref='complexity=C1|item=811',
            last_action=prog_1,
        )
        self._add_card(
            'card-fix4-m1',
            't-fix4-m1',
            question='確認切換？',
            options=[{'label': '切換', 'detail': '執行', 'recommended': True}],
            advice='切換',
            reason=long_reason_1,
            fallback='暫緩',
        )
        self._add_task(
            't-fix4-m2',
            project='alpha',
            title='同項折疊任務二',
            state='decision',
            handoff_ref='complexity=C1|item=811',
            last_action=prog_2,
        )
        self._add_card(
            'card-fix4-m2',
            't-fix4-m2',
            question='確認灰度？',
            options=[{'label': '灰度', 'detail': '10%', 'recommended': True}],
            advice='灰度',
            reason='任務二背景摘要。' * 300,
            fallback='暫緩',
        )

        # Build runner_item with full 2400-char gist AND 6 pre-existing detail_sections
        runner_ask = {
            'ask_id': 'runner_item:811',
            'kind': 'runner_item',
            'source': 'runner_item',
            'bot_name': 'alpha-bot',
            'item_number': 811,
            'gate_id': None,
            'task_id': None,
            'project': 'alpha',
            'project_label': 'Alpha',
            'task_title': '',
            'original_demand': None,
            'title': '同項多任務折疊測試',
            'context': '',
            'background': '摘要內容。' * 480,
            'question': '是否放行？',
            'recommendation_reason': '',
            'options': [],
            'detail_sections': [{'label': f'既有段{i}', 'text': f'既有內容 {i}'} for i in range(6)],
            'updated_at': self.now,
            'waiting_since': self.now,
            'can_answer': True,
            'snoozed': False,
            'event_id': 'ev-811',
            'item_version': 1,
            'linked_task_ids': [],
        }
        task_asks, projects, _, labels = asks_mod._fetch_task_asks(str(self.db_path), {'owner'})
        m_tasks = [t for t in task_asks if t['task_id'] in ('t-fix4-m1', 't-fix4-m2')]
        merged = asks_mod._merge([runner_ask], [], m_tasks, projects, project_labels=labels)
        folded = next(a for a in merged if a['ask_id'] == 'runner_item:811')
        secs = folded.get('detail_sections') or []
        self.assertLessEqual(len(secs), asks_mod.MAX_DETAIL_SECTIONS)
        sec_text = '\n'.join(s['text'] for s in secs)
        self.assertIn('任務一完整前情背景。', sec_text)
        self.assertIn(prog_1, sec_text)
        self.assertIn(prog_2, sec_text)
        labels_present = [s['label'] for s in secs]
        self.assertIn('關聯任務前情', labels_present)
        self.assertIn('近期進展', labels_present)

    def test_issue9_leaving_decision_clears_blocked_asks_and_filters_legacy_orphan_cards(self):
        from tt.ui import dashboard as dash_mod
        from tt.ui import sense as sense_mod

        # 1) Active write path: tt-sync update leaving decision retires open card and clears all UI views
        self.assertEqual(sync_cli.main([
            '--db', str(self.db_path),
            'add', 'alpha', '離開決策自動收斂', '--id', 't-i9-live', '--state', 'decision',
            '--question', '是否啟用新同步流程？',
            '--option', '啟用::更快', '--option', '維持::保守', '--recommend', '啟用', '--no-wake',
        ]), 0)
        before_asks = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        self.assertIn('tt_task:t-i9-live', before_asks)

        self.assertEqual(sync_cli.main(['--db', str(self.db_path), 'update', 't-i9-live', 'dev', '--no-wake']), 0)
        after_asks = {a['ask_id']: a for a in asks_mod.list_blocked_asks(str(self.db_path), runner=None)['asks']}
        self.assertNotIn('tt_task:t-i9-live', after_asks)
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            c_row = db.execute("SELECT status, used_at FROM card WHERE task_id='t-i9-live'").fetchone()
            self.assertEqual(c_row['status'], 'skipped')
            self.assertIsNotNone(c_row['used_at'])

        # 2) Studio UI state transition leaving decision also retires open decision cards atomically
        self._add_task('t-i9-ui', project='alpha', title='工坊切出決策', state='decision')
        self._add_card('c-i9-ui', 't-i9-ui', question='UI 測試題？', options=['A', 'B'])
        st_ui, _ = sense_mod.update_studio_task_state(
            str(self.db_path),
            {'task_id': 't-i9-ui', 'state': 'running', 'request_id': str(uuid.uuid4())},
            now=self.now,
        )
        self.assertEqual(st_ui, 200)
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            self.assertEqual(db.execute("SELECT status FROM card WHERE id='c-i9-ui'").fetchone()[0], 'skipped')

        # 3) Legacy pre-upgrade DB: historical open action_scope='decision' cards on non-decision tasks
        # MUST NOT pollute blocked-asks, dashboard needs_owner, or single-task detail open_cards
        for st_name in ('running', 'waiting', 'review', 'closed'):
            tid = f't-i9-legacy-{st_name}'
            self._add_task(tid, project='alpha', title=f'歷史遺留-{st_name}', state=st_name)
            self._add_card(f'c-i9-legacy-{st_name}', tid, question='歷史已解問題？', options=['A', 'B'])
        # Blocked task with stale decision card: stays listed as tt_blocked (not approval), hides stale card,
        # and can be answered cleanly without 409 ask_changed
        self._add_task('t-i9-legacy-blocked', project='alpha', title='歷史遺留受阻', state='blocked')
        self._add_card('c-i9-legacy-blocked', 't-i9-legacy-blocked', question='舊拍板題？', options=['A', 'B'])
        # Non-decision confirmation card on a running task MUST still be surfaced (backward compatibility)
        self._add_task('t-i9-scope-ok', project='alpha', title='進行中確認卡', state='running')
        self._add_card('c-i9-scope-ok', 't-i9-scope-ok', question='核准外部部署？', options=['approve', 'pause'], action_scope='scope')

        asks_body = asks_mod.list_blocked_asks(str(self.db_path), runner=None)
        asks_by_id = {a['ask_id']: a for a in asks_body['asks']}
        for st_name in ('running', 'waiting', 'review', 'closed'):
            self.assertNotIn(f'tt_task:t-i9-legacy-{st_name}', asks_by_id)
        self.assertIn('tt_task:t-i9-scope-ok', asks_by_id)
        self.assertEqual(asks_by_id['tt_task:t-i9-scope-ok']['source'], 'tt_owner_wait')
        self.assertIn('tt_task:t-i9-legacy-blocked', asks_by_id)
        blk_ask = asks_by_id['tt_task:t-i9-legacy-blocked']
        self.assertEqual(blk_ask['source'], 'tt_blocked')
        self.assertIsNone(blk_ask['card_id'])
        self.assertEqual(blk_ask['options'], [])

        # Answering the blocked task without card_id succeeds despite the hidden legacy decision card
        ans_st, ans_payload = asks_mod.answer_blocked_ask(
            str(self.db_path),
            {
                'kind': 'tt_task', 'ask_id': 'tt_task:t-i9-legacy-blocked', 'task_id': 't-i9-legacy-blocked',
                'selected_option': '', 'answer_text': '已知悉，繼續處理', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
            },
            relay_config_path=str(self.root / 'no-relay.json'),
        )
        self.assertEqual(ans_st, 200, ans_payload)

        # Dashboard needs_owner counts only the real scope confirmation card, not legacy decision orphans
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            dash = dash_mod.aggregate(db, days=7, now=self.now, repos={})
            self.assertEqual(dash['summary']['needs_owner'], 1)
            for st_name in ('running', 'closed'):
                det = store_mod.read(db, key=f't-i9-legacy-{st_name}')
                self.assertEqual(det['open_cards'], [])

        # H4: Stale browser submitting card_id+rev against a hidden historical decision card on a running task
        # MUST fail with 409 ask_changed, leave the card unanswered, write 0 events, and never invoke relay
        with patch('tt.ui.office._run_agent_relay') as mock_relay:
            with self.assertRaises(store_mod.Error) as ctx_h4:
                asks_mod.answer_blocked_ask(
                    str(self.db_path),
                    {
                        'kind': 'tt_task', 'ask_id': 'tt_task:t-i9-legacy-running', 'task_id': 't-i9-legacy-running',
                        'card_id': 'c-i9-legacy-running', 'card_rev': 1,
                        'selected_option': 'A', 'answer_text': '', 'request_id': f'req-{uuid.uuid4().hex[:12]}',
                    },
                    relay_config_path=str(self.root / 'no-relay.json'),
                )
            self.assertEqual(ctx_h4.exception.status, 409)
            self.assertEqual(ctx_h4.exception.payload['code'], 'ask_changed')
            mock_relay.assert_not_called()
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            c_h4 = db.execute("SELECT status, answer, rev FROM card WHERE id='c-i9-legacy-running'").fetchone()
            ev_h4 = db.execute(
                "SELECT count(*) FROM event WHERE task_id='t-i9-legacy-running' AND kind=?",
                (asks_mod.OWNER_ANSWER_KIND,),
            ).fetchone()[0]
            self.assertEqual((c_h4['status'], c_h4['answer'], c_h4['rev']), ('open', None, 1))
            self.assertEqual(ev_h4, 0)

        # M1: 20 earlier-due historical decision cards on a running task MUST NOT crowd out a valid deploy_auth card
        self._add_task('t-m1-crowd', project='alpha', title='20 舊決策卡不擠掉確認卡', state='running')
        with contextlib.closing(store_mod.connection(str(self.db_path))) as db:
            for i in range(20):
                db.execute(
                    """INSERT INTO card(id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at)
                       VALUES (?, 't-m1-crowd', 'decision', '舊題目？', '["A"]', 'A', '', 'A', 'open', ?)""",
                    (f'c-m1-old-{i:02d}', self.now + i),
                )
            db.execute(
                """INSERT INTO card(id, task_id, action_scope, question, options, advice, reason, fallback, status, due_at)
                   VALUES ('c-m1-deploy', 't-m1-crowd', 'deploy_auth', '核准外部部署？', '["approve","pause"]',
                           'pause', '', 'pause', 'open', ?)""",
                (self.now + 9999,),
            )
            db.commit()
        with contextlib.closing(store_mod.connection(str(self.db_path), True)) as db:
            det_m1 = store_mod.read(db, key='t-m1-crowd')
            self.assertEqual([c['id'] for c in det_m1['open_cards']], ['c-m1-deploy'])


if __name__ == '__main__':
    unittest.main()
