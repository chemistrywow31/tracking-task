"""Dashboard aggregation: every figure against direct SQL, bounds, empty database, cache and read-only."""
import importlib
import json
from pathlib import Path
import re
import sqlite3
import tempfile
import unittest
import uuid

import ui_synth

dashboard = vars(importlib.import_module('tt.ui.dashboard'))
projects = vars(importlib.import_module('tt.ui.projects'))
events = vars(importlib.import_module('tt.ui.events'))
fmt = dashboard['format_duration_zh']
NOW = 1_800_000_000
DAY = 86400
TECH = re.compile(r'state=|wait_for|term_idle|runner|draft_rev|body_hash|sha256|\bbytes?\b|\bKB\b|_[a-z]+_|'
                  r'needs_migration|too_many|invalid|\{1,64\}|\[A-Za-z|[A-Za-z]+=')
EN_UNITS = re.compile(r'\d\s*(?:h|m|min|mins|hr|hrs|s|sec|d)\b', re.I)


def scan_display(test, strings):
    test.assertTrue(strings)
    for s in strings:
        test.assertIsInstance(s, str)
        test.assertNotRegex(s, TECH)
        test.assertNotRegex(s, EN_UNITS)


class Synthetic:
    """One task per metric branch, over five synthetic projects plus one registered empty project."""

    def __init__(self, directory, with_004=True):
        self.path = ui_synth.new_db(directory)
        if with_004:
            projects['apply_004'](self.path)
        db = sqlite3.connect(self.path)
        add = lambda key, project, state, **kw: ui_synth.add_task(db, key, project, state, NOW, **kw)  # noqa: E731
        # alpha: owner decisions
        add('a-dec', 'alpha', 'decision', priority=1)
        add('a-wait', 'alpha', 'running', wait_for='OWNER', runner='active', check_at=NOW + 99)
        add('a-card', 'alpha', 'review', priority=0, last_at=NOW - 7200)
        ui_synth.add_card(db, 'c-late', 'a-card', 'open', NOW - 2700)
        add('a-card2', 'alpha', 'ready')
        ui_synth.add_card(db, 'c-open', 'a-card2', 'open', NOW + 3600)
        ui_synth.add_card(db, 'c-done', 'a-card2', 'answered', NOW - 99)
        add('a-paused', 'alpha', 'decision', paused=1, paused_at=NOW - 50)
        add('a-other', 'alpha', 'waiting', wait_for='lead2')
        # beta: blocked, dependency, overdue
        add('b-blk', 'beta', 'blocked', check_at=NOW + 100)
        add('b-blk2', 'beta', 'blocked', check_at=NOW - 10, last_at=NOW - 3 * 3600)
        add('b-par', 'beta', 'running', last_at=NOW - 60)
        add('b-wait', 'beta', 'waiting')
        db.execute("INSERT INTO dep VALUES ('b-wait','b-par','MERGED','main')")
        add('b-claim', 'beta', 'claiming', check_at=NOW - 5)
        add('b-old', 'beta', 'running', last_at=NOW - 8000, check_at=NOW - 1)
        # gamma: idle sessions and a review pile
        add('g-idle', 'gamma', 'running', runner='idle', last_at=NOW - 12240)
        add('g-term', 'gamma', 'running', term_idle=1, last_at=NOW - 2700)
        add('g-saved', 'gamma', 'saved', check_at=NOW - 100, last_at=NOW - 5400)
        for i in range(3):
            add(f'g-rev{i}', 'gamma', 'review', priority=2, last_at=NOW - 1000 - i)
        # delta: completed work only
        add('d-c1', 'delta', 'closed', last_at=NOW - 2 * DAY)
        db.execute("INSERT INTO milestone VALUES ('d-c1','MERGED','main','synthetic',?)", (NOW - 2 * DAY,))
        db.execute("INSERT INTO event VALUES ('fixture','d-c1-start','d-c1',NULL,'sample',?,?,NULL)",
                   (NOW - 5 * DAY, NOW - 5 * DAY))
        add('d-c2', 'delta', 'closed', last_at=NOW - 10 * DAY)
        db.execute("INSERT INTO milestone VALUES ('d-c2','MERGED','main','synthetic',?)", (NOW - 10 * DAY,))
        add('d-c3', 'delta', 'closed', last_at=NOW - 3600)
        ui_synth.add_card(db, 'c-closed', 'd-c3', 'open', NOW - 10)
        # epsilon: a draft
        add('e-draft', 'epsilon', 'draft')
        if with_004:
            db.execute("INSERT INTO project(id,label,description,created_at,updated_at) VALUES ('zeta','空專案','',?,?)",
                       (NOW - 30, NOW - 30))
        db.commit()
        db.close()

    def reader(self):
        db = sqlite3.connect(Path(self.path).resolve().as_uri() + '?mode=ro', uri=True)
        return db


def sql_count(db, where, args=None):
    return db.execute('SELECT count(*) FROM task t WHERE ' + where, args or dict(now=NOW)).fetchone()[0]


OPEN = "t.state!='closed' AND t.paused=0"
OWNER = (OPEN + " AND (t.state='decision' OR lower(coalesce(t.wait_for,'')) IN ('owner') OR "
         "EXISTS (SELECT 1 FROM card c WHERE c.task_id=t.id AND c.status='open'))")
BLOCKED = OPEN + " AND t.state='blocked'"
WAITING = OPEN + " AND t.state='waiting' AND EXISTS (SELECT 1 FROM unmet u WHERE u.child=t.id)"
OVERDUE = (OPEN + " AND t.check_at<=:now AND (t.state IN ('claiming','blocked') OR "
           "(t.state='running' AND t.last_at<=:now-7200))")
IDLE = (OPEN + " AND t.state IN ('saved','running') AND (t.runner='idle' OR t.term_idle=1 OR "
        "(t.state='saved' AND t.check_at<=:now))")


class DashboardTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name

    def body(self, synth, days=7, **kw):
        db = synth.reader()
        self.addCleanup(db.close)
        return dashboard['aggregate'](db, days, now=NOW, **kw)

    def test_metrics_match_direct_sql(self):
        synth = Synthetic(self.dir)
        observer = ui_synth.Observer(synth.path)
        self.addCleanup(observer.close)
        body = dashboard['Dashboard'](synth.path, repos={}).get({'days': '7'}, now=NOW)
        self.assertTrue(observer.unchanged())
        s = body['summary']
        db = synth.reader()
        self.addCleanup(db.close)
        expected = dict(
            needs_owner=sql_count(db, OWNER), blocked=sql_count(db, BLOCKED), waiting_dep=sql_count(db, WAITING),
            overdue_active=sql_count(db, OVERDUE),
            blocked_total=sql_count(db, f'({BLOCKED}) OR ({WAITING}) OR ({OVERDUE})'),
            idle_sessions=sql_count(db, IDLE),
            overdue_cards=db.execute("""SELECT count(*) FROM card c JOIN task t ON t.id=c.task_id
                WHERE t.paused=0 AND t.state!='closed' AND c.status='open' AND c.due_at<=?""", (NOW,)).fetchone()[0],
            open_tasks=sql_count(db, "t.state!='closed'"), closed_tasks=sql_count(db, "t.state='closed'"),
            total_tasks=sql_count(db, '1'), paused=sql_count(db, "t.state!='closed' AND t.paused=1"),
            ready_unblocked=sql_count(db, OPEN + " AND t.state='ready' AND NOT EXISTS "
                                      "(SELECT 1 FROM unmet u WHERE u.child=t.id)"),
            max_idle_sec=db.execute('SELECT max(:now-t.last_at) FROM task t WHERE ' + IDLE, dict(now=NOW)).fetchone()[0],
        )
        for state in ('running', 'claiming', 'saved', 'review', 'draft', 'decision', 'waiting'):
            expected[state] = sql_count(db, OPEN + f" AND t.state='{state}'")
        self.assertEqual({k: s[k] for k in expected}, expected)
        # Hand-checked values, so the SQL above is not merely mirrored.
        self.assertEqual((s['needs_owner'], s['overdue_cards'], s['blocked'], s['waiting_dep'], s['overdue_active'],
                          s['blocked_total'], s['idle_sessions'], s['max_idle_sec'], s['paused']),
                         (4, 1, 2, 1, 3, 5, 3, 12240, 1))
        t = body['throughput']
        win = dashboard['window_start'](NOW, 7)  # 00:00 (UTC+8) six calendar days before NOW's day
        self.assertEqual(win, NOW - 6 * DAY - 16 * 3600)
        self.assertEqual(t['closed_count'], sql_count(db, "t.state='closed' AND t.last_at>=:win", dict(win=win)))
        self.assertEqual(t['merged_count'], db.execute("""SELECT count(DISTINCT task_id) FROM milestone
            WHERE name='MERGED' AND at>=?""", (win,)).fetchone()[0])
        self.assertEqual((t['closed_count'], t['merged_count'], t['avg_lead_sec']), (2, 1, 3 * DAY))
        self.assertEqual(len(t['daily']), 7)
        self.assertEqual(sum(d['closed'] for d in t['daily']), 2)
        self.assertEqual(sum(d['merged'] for d in t['daily']), 1)
        self.assertEqual(t['daily'][-1]['date'], '2027-01-15')
        dwell = db.execute("SELECT avg(? - last_at) FROM task WHERE state!='closed' AND state!='draft'",
                           (NOW,)).fetchone()[0]
        self.assertEqual(t['avg_open_dwell_sec'], round(dwell))
        fourteen = self.body(synth, 14)['throughput']
        self.assertEqual((fourteen['closed_count'], fourteen['merged_count'], len(fourteen['daily'])), (3, 2, 14))
        self.assertEqual(body['data_rev'], events['data_rev'](db))
        self.assertEqual(body['capabilities'], dict(projects_table=True, task_parallel=False,
                                                    req_groups=False, task_metrics=False))

    def test_projects_health_and_attention(self):
        body = self.body(Synthetic(self.dir), repos={})
        rows = {p['id']: p for p in body['projects']}
        self.assertEqual([p['id'] for p in body['projects']], ['alpha', 'beta', 'gamma', 'epsilon', 'delta', 'zeta'])
        self.assertEqual({k: rows[k]['health'] for k in rows},
                         dict(alpha='red', beta='red', gamma='amber', epsilon='normal', delta='quiet', zeta='quiet'))
        self.assertEqual(rows['alpha']['health_reason'], '等你決定 4 · 逾期 1')
        self.assertEqual(rows['beta']['health_reason'], '受阻 2 · 逾期 3')
        self.assertEqual(rows['gamma']['health_reason'], '閒置 3 · 待審 3')
        self.assertEqual(rows['epsilon']['health_reason'], '未結 1')
        self.assertEqual(rows['zeta']['health_reason'], '靜止 · 0 未結')
        s = body['summary']
        self.assertEqual(body['hints']['open_tasks'],
                         f'執行中 {s["running"]} · 待派 {s["ready_unblocked"]} · 受阻 {s["blocked"]}')
        self.assertNotIn('進行中', body['hints']['open_tasks'])
        for row in rows.values():
            self.assertNotIn('進行中', row['health_reason'])
        self.assertEqual((rows['zeta']['registered'], rows['zeta']['label'], rows['delta']['registered']),
                         (True, '空專案', False))
        self.assertEqual(rows['delta']['counts']['closed_total'], 3)
        self.assertEqual(rows['delta']['counts']['closed_window'], 2)
        self.assertEqual(rows['alpha']['counts']['open'], 6)
        attention = body['attention']
        self.assertEqual([a['category'] for a in attention],
                         ['owner'] * 4 + ['blocked'] * 5 + ['idle'] * 3 + ['review'] * 3)
        self.assertEqual(attention[0]['task_id'], 'a-card')
        self.assertEqual(attention[0]['reason'], '確認卡逾期 45 分鐘')
        reasons = {a['task_id']: a['reason'] for a in attention}
        self.assertEqual(reasons['a-dec'], '等你拍板')
        self.assertEqual(reasons['a-wait'], '等你回覆')
        self.assertEqual(reasons['a-card2'], '有確認卡等你回覆')
        self.assertEqual(reasons['b-blk2'], '流程受阻 3 小時')
        self.assertEqual(reasons['b-wait'], '等前置任務完成')
        self.assertEqual(reasons['b-claim'], '派工後遲遲沒有回報')
        self.assertEqual(reasons['b-old'], '超過 2.2 小時 沒有進展')
        self.assertEqual(reasons['g-idle'], '終端閒置 3.4 小時')
        self.assertEqual(reasons['g-saved'], '交接後尚未接續 1.5 小時')
        self.assertEqual(reasons['g-rev0'], '等待審查 16 分鐘')
        self.assertNotIn('a-paused', reasons)
        self.assertNotIn('a-other', reasons)
        scan_display(self, dashboard['display_strings'](body))

    def test_owner_aliases_are_caller_supplied(self):
        synth = Synthetic(self.dir)
        self.assertEqual(self.body(synth)['summary']['needs_owner'], 4)
        self.assertEqual(self.body(synth, owner_aliases=('owner', 'lead2'))['summary']['needs_owner'], 5)
        self.assertEqual(dashboard['OWNER_ALIASES'], ('owner',))

    def test_spec_gates_when_present(self):
        synth = Synthetic(self.dir)
        db = synth.reader()
        self.addCleanup(db.close)
        before = events['data_rev'](db)
        w = sqlite3.connect(synth.path)
        # Shape assumed from the parallel spec: task_id and status; no rowid needed.
        w.execute("""CREATE TABLE spec_delivery (task_id TEXT NOT NULL, spec_run_id TEXT NOT NULL,
            version INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (task_id, spec_run_id, version)) WITHOUT ROWID""")
        w.executemany('INSERT INTO spec_delivery VALUES (?,?,?,?)',
                      [('a-other', 'r1', 1, 'gated'), ('b-par', 'r1', 1, 'ready'), ('a-paused', 'r1', 1, 'gated')])
        w.commit()
        gated = events['data_rev'](db)
        self.assertNotEqual(gated, before)
        w.execute("UPDATE spec_delivery SET status='ready' WHERE task_id='a-other'")
        w.commit()
        self.assertNotEqual(events['data_rev'](db), gated)
        w.execute("UPDATE spec_delivery SET status='gated' WHERE task_id='a-other'")
        w.commit()
        w.close()
        body = dashboard['aggregate'](db, 7, now=NOW, repos={})
        self.assertEqual(body['capabilities'], dict(projects_table=True, task_parallel=True,
                                                    req_groups=False, task_metrics=False))
        self.assertEqual((body['summary']['needs_owner'], body['summary']['open_gates']), (5, 1))
        reasons = {a['task_id']: a['reason'] for a in body['attention']}
        # wait_for='lead2' is not an owner alias, so only the gate is the reason.
        self.assertEqual(reasons['a-other'], '規格關卡等你確認')
        self.assertEqual(body['data_rev'], events['data_rev'](db))
        scan_display(self, dashboard['display_strings'](body))

    def test_spec_delivery_without_gate_columns(self):
        synth = Synthetic(self.dir)
        db = synth.reader()
        self.addCleanup(db.close)
        plain = dashboard['aggregate'](db, 7, now=NOW, repos={})
        w = sqlite3.connect(synth.path)
        w.execute('CREATE TABLE spec_delivery (task_id TEXT NOT NULL)')
        w.execute("INSERT INTO spec_delivery VALUES ('a-other')")
        w.commit()
        w.close()
        self.assertFalse(events['gates_supported'](db))
        body = dashboard['aggregate'](db, 7, now=NOW, repos={})
        self.assertIs(body['capabilities']['task_parallel'], False)
        self.assertEqual(body['summary']['needs_owner'], plain['summary']['needs_owner'])
        self.assertEqual(body['data_rev'], events['data_rev'](db))
        watcher = events['Watcher'](synth.path, tick=.05).start()
        self.addCleanup(watcher.stop)
        self.assertIsNotNone(watcher.current())

    def test_without_004(self):
        synth = Synthetic(self.dir, with_004=False)
        body = self.body(synth)
        self.assertFalse(body['capabilities']['projects_table'])
        self.assertEqual(sorted(p['id'] for p in body['projects']), ['alpha', 'beta', 'delta', 'epsilon', 'gamma'])
        self.assertTrue(all(not p['registered'] for p in body['projects']))
        self.assertEqual(body['summary']['needs_owner'], 4)

    def test_empty_database(self):
        path = ui_synth.new_db(self.dir)
        observer = ui_synth.Observer(path)
        self.addCleanup(observer.close)
        body = dashboard['Dashboard'](path, repos={}).get(None, now=NOW)
        self.assertTrue(observer.unchanged())
        self.assertTrue(all(v in (0, None) for v in body['summary'].values()))
        t = body['throughput']
        self.assertEqual((t['closed_count'], t['merged_count'], t['avg_open_dwell_sec'], t['avg_lead_sec']),
                         (0, 0, None, None))
        self.assertEqual(len(t['daily']), 7)
        self.assertEqual((body['projects'], body['attention'], body['window_days']), ([], [], 7))
        self.assertEqual(body['hints']['needs_owner'], '目前沒有等你決定的項目')
        self.assertEqual(body['hints']['open_tasks'], '尚無未結任務')
        self.assertEqual(body['hints']['throughput'], '近 7 天尚無完成紀錄')
        self.assertEqual(body['hints']['dwell'], '平均停留 —')
        scan_display(self, dashboard['display_strings'](body))

    def test_normal_project_distinguishes_open_and_running(self):
        path = ui_synth.new_db(self.dir)
        projects['apply_004'](path)
        db = sqlite3.connect(path)
        ui_synth.add_task(db, 'n-run', 'eta', 'running', NOW, runner='active', check_at=NOW + 99)
        ui_synth.add_task(db, 'n-ready', 'eta', 'ready', NOW)
        ui_synth.add_task(db, 'n-draft', 'theta', 'draft', NOW)
        db.commit()
        db.close()
        body = dashboard['Dashboard'](path, repos={}).get({'days': '7'}, now=NOW)
        rows = {p['id']: p for p in body['projects']}
        self.assertEqual(rows['eta']['health'], 'normal')
        self.assertEqual(rows['eta']['health_reason'], '未結 2 · 執行中 1')
        self.assertEqual(rows['theta']['health'], 'normal')
        self.assertEqual(rows['theta']['health_reason'], '未結 1')
        self.assertEqual(body['hints']['open_tasks'], '執行中 1 · 待派 1 · 受阻 0')
        scan_display(self, dashboard['display_strings'](body))

    def test_bounds(self):
        path = ui_synth.new_db(self.dir)
        projects['apply_004'](path)
        db = sqlite3.connect(path)
        for i in range(250):
            ui_synth.add_task(db, f't{i:03}', f'p{i:03}', 'decision', NOW, priority=i % 4)
        db.commit()
        db.close()
        body = dashboard['Dashboard'](path, repos={}).get({'days': '30'}, now=NOW)
        self.assertEqual((len(body['projects']), body['projects_total'], body['projects_truncated']), (200, 250, True))
        self.assertEqual((len(body['attention']), body['attention_total']), (20, 250))
        self.assertEqual([a['priority'] for a in body['attention']], [0] * 20)
        self.assertEqual(len(body['throughput']['daily']), 30)

    def test_invalid_days(self):
        parse = dashboard['parse_query']
        self.assertEqual([parse(None), parse({}), parse({'days': '14'}), parse({'days': ['30']})], [7, 7, 14, 30])
        for bad in ({'days': '999'}, {'days': '7.0'}, {'days': ''}, {'days': '-7'}, {'days': 7},
                    {'days': ['7', '14']}, {'days': '7', 'x': '1'}, {'project': 'alpha'}):
            with self.subTest(bad=bad), self.assertRaises(dashboard['Invalid']) as failure:
                parse(bad)
            self.assertEqual(failure.exception.status, 400)
            scan_display(self, [str(failure.exception)])
        path = ui_synth.new_db(self.dir)
        with self.assertRaises(dashboard['Invalid']):
            dashboard['Dashboard'](path).get({'days': '999'})
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        with self.assertRaises(dashboard['Invalid']):
            dashboard['aggregate'](db, 999)

    def test_cache_follows_data_and_time(self):
        synth = Synthetic(self.dir)
        board = dashboard['Dashboard'](synth.path, repos={})
        first = board.get({'days': '7'}, now=NOW)
        again = board.get({'days': '7'}, now=NOW + 1)
        self.assertEqual(again, first)
        self.assertEqual((board.hits, board.misses), (1, 1))
        # Callers get copies: changing one must not change what the cache serves next.
        again['summary']['needs_owner'] = -1
        again['projects'].clear()
        self.assertEqual(board.get({'days': '7'}, now=NOW + 1), first)
        self.assertIsNot(board.get({'days': '14'}, now=NOW), first)
        # A milestone-only write must invalidate the cached body.
        db = sqlite3.connect(synth.path)
        db.execute("INSERT INTO milestone VALUES ('d-c3','MERGED','main','synthetic',?)", (NOW - 60,))
        db.commit()
        db.close()
        second = board.get({'days': '7'}, now=NOW + 2)
        self.assertNotEqual(second['data_rev'], first['data_rev'])
        self.assertEqual(second['throughput']['merged_count'], 2)
        # Same data, later time: overdue and idle figures must not be served stale.
        later = board.get({'days': '7'}, now=NOW + 3 * 3600)
        self.assertIsNot(later, second)
        self.assertEqual(later['summary']['max_idle_sec'], 12240 + 3 * 3600)
        self.assertGreater(later['summary']['overdue_active'], second['summary']['overdue_active'])
        for i in range(10):
            board.get({'days': '7'}, now=NOW + 10 * 3600 + i * 100)
        self.assertLessEqual(len(board.cache), dashboard['CACHE_SIZE'])

    def test_daily_bars_add_up_to_window_counts(self):
        synth = Synthetic(self.dir)
        db = sqlite3.connect(synth.path)
        for days in (7, 14, 30):
            start = dashboard['window_start'](NOW, days)
            # Just inside and just outside the first calendar day of the window.
            for key, at in ((f'w{days}-in', start + 60), (f'w{days}-out', start - 60)):
                ui_synth.add_task(db, key, 'delta', 'closed', NOW, last_at=at)
                db.execute("INSERT INTO milestone VALUES (?,'MERGED','main','synthetic',?)", (key, at))
        db.commit()
        db.close()
        for days in (7, 14, 30):
            with self.subTest(days=days):
                body = self.body(synth, days)
                t = body['throughput']
                self.assertEqual(len(t['daily']), days)
                self.assertEqual(sum(d['closed'] for d in t['daily']), t['closed_count'])
                self.assertEqual(sum(d['merged'] for d in t['daily']), t['merged_count'])
                self.assertEqual(sum(p['counts']['closed_window'] for p in body['projects']), t['closed_count'])
                self.assertEqual(t['daily'][0]['closed'], 1)  # the record just inside the first day

    def test_paused_task_overdue_card_is_not_counted(self):
        synth = Synthetic(self.dir)
        before = self.body(synth)
        db = sqlite3.connect(synth.path)
        ui_synth.add_card(db, 'c-paused-late', 'a-paused', 'open', NOW - 600)
        db.commit()
        db.close()
        after = self.body(synth)
        self.assertEqual(after['summary']['overdue_cards'], before['summary']['overdue_cards'])
        self.assertEqual(after['summary']['needs_owner'], before['summary']['needs_owner'])
        alpha = {p['id']: p for p in after['projects']}['alpha']['counts']
        self.assertEqual(alpha['overdue'], {p['id']: p for p in before['projects']}['alpha']['counts']['overdue'])

    def test_responses_carry_no_local_paths(self):
        synth = Synthetic(self.dir)
        work = Path(self.dir) / 'work' / 'alpha'
        body = dashboard['Dashboard'](synth.path, repos={'alpha': str(work)}).get(None, now=NOW)
        rows = {p['id']: p for p in body['projects']}
        self.assertEqual((rows['alpha']['repo_bound'], rows['alpha']['repo_display']), (True, '~/…/alpha'))
        self.assertEqual((rows['beta']['repo_bound'], rows['beta']['repo_display']), (False, '未綁定資料夾'))
        text = json.dumps(body, ensure_ascii=False)
        for root in (str(Path.home()), str(Path.home().resolve()), tempfile.gettempdir(),
                     str(Path(tempfile.gettempdir()).resolve()), self.dir):
            self.assertNotIn(root, text)


class DurationTests(unittest.TestCase):
    def test_units(self):
        cases = [(0, '0 秒'), (59, '59 秒'), (60, '1 分鐘'), (45 * 60, '45 分鐘'), (90 * 60, '1.5 小時'),
                 (12240, '3.4 小時'), (25 * 3600, '25 小時'), (3 * 86400, '3 天'), (-5, '—'), (None, '—'),
                 (59.9, '59 秒'), (3599, '59 分鐘'), (3600, '1 小時'), (47 * 3600, '47 小時'), (2.5 * 86400, '2.5 天'),
                 ('x', '—'), (True, '—'), (float('nan'), '—')]
        for value, text in cases:
            with self.subTest(value=value):
                self.assertEqual(fmt(value), text)
        scan_display(self, [fmt(v) for v, _ in cases])

    def test_rounding_is_half_up_and_unit_follows_rounding(self):
        cases = [(4500, '1.3 小時'), (8100, '2.3 小時'), (6300, '1.8 小時'), (47.95 * 3600, '2 天'),
                 (2.25 * 86400, '2.3 天'), (float('inf'), '—'), (float('-inf'), '—'),
                 (1e31, '—'), (10 ** 40, '—'), (10 ** 12, '11574074.1 天')]
        for value, text in cases:
            with self.subTest(value=value):
                self.assertEqual(fmt(value), text)
        scan_display(self, [fmt(v) for v, _ in cases])


if __name__ == '__main__':
    unittest.main()
