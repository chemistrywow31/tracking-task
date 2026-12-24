"""PR-1B Backend Group Tree & Metrics API, O(1) SQL budget, legacy compat, CSRF/busy/SSE and pure-Chinese audit."""
import contextlib
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest import mock
import uuid

from ttenv import FIXTURES, load
import ui_synth

SERVER = load('server')
store = SERVER['store']
groups = vars(__import__('tt.groups', fromlist=['x']))
metrics = vars(__import__('tt.metrics', fromlist=['x']))
groups_api = vars(__import__('tt.ui.groups_api', fromlist=['x']))
events = vars(__import__('tt.ui.events', fromlist=['x']))
dashboard = vars(__import__('tt.ui.dashboard', fromlist=['x']))
fixture = runpy.run_path(str(FIXTURES / 'make_fixture_db.py'))

NOW = 1_800_000_000
TECH = re.compile(r'state=|wait_for|term_idle|runner|draft_rev|body_hash|sha256|\bbytes?\b|\bKB\b|_[a-z]+_|'
                  r'needs_migration|too_many|invalid|\{1,64\}|\[A-Za-z|[A-Za-z]+=')
EN_UNITS = re.compile(r'\d\s*(?:h|m|min|mins|hr|hrs|s|sec|d)\b', re.I)


def rid():
    return str(uuid.uuid4())


def assert_pure_zh(test, strings):
    test.assertTrue(strings)
    for s in strings:
        test.assertIsInstance(s, str)
        test.assertNotRegex(s, TECH)
        test.assertNotRegex(s, EN_UNITS)


class HttpServerMixin:
    def start_server(self, db_path):
        srv = SERVER['bind']()
        srv.database, srv.csrf, srv.catalog_path = db_path, 'csrf-' + uuid.uuid4().hex, None
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        self.server, self.port, self.token = srv, srv.server_port, srv.csrf
        self.host = f'127.0.0.1:{self.port}'

    def raw_request(self, method, path, body=None, headers=None):
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        try:
            c.putrequest(method, path, skip_host=True)
            for k, v in (headers if headers is not None else [('Host', self.host)]):
                c.putheader(k, v)
            c.endheaders(body)
            r = c.getresponse()
            raw = r.read()
            parsed = json.loads(raw) if raw and r.getheader('Content-Type', '').startswith('application/json') else raw
            return r.status, dict(r.getheaders()), parsed
        finally:
            c.close()

    def get(self, path):
        status, _, body = self.raw_request('GET', path)
        return status, body

    def post(self, path, payload, *, headers=None):
        raw = json.dumps(payload, ensure_ascii=False).encode()
        hdrs = headers if headers is not None else [
            ('Host', self.host), ('Origin', 'http://' + self.host), ('X-CSRF-Token', self.token),
            ('Content-Type', 'application/json'), ('Content-Length', str(len(raw))),
        ]
        status, resp_headers, body = self.raw_request('POST', path, raw, hdrs)
        return status, resp_headers, body


def seed_934_db(directory, *, apply_006=True, backfill=True):
    """Build a 934-task synthetic DB mirroring production distribution (10 projects, ~277 open, ~657 closed)."""
    path = ui_synth.new_db(directory, 'scale934.sqlite3')
    if apply_006:
        groups['apply_006'](path)
    db = sqlite3.connect(path)
    projects = [f'proj{i}' for i in range(10)]
    tasks_rows, ev_rows, dep_rows, ms_rows = [], [], [], []
    # 5 formal groups × 5 tasks = 25 tasks (15 open, 10 closed).
    group_specs = []
    idx = 0
    for g in range(5):
        proj = projects[g]
        gid = f'grp-core-{g}'
        members = []
        for k in range(5):
            idx += 1
            tid = f'{proj}-grp{g}-pr{k + 1}'
            st = ('closed', 'closed', 'running', 'blocked', 'waiting')[k]
            tasks_rows.append((tid, proj, f'核心群組 {g} 子項 {k + 1}', st, 'dispatcher',
                               '繼續推進', '更新', NOW - 3600 * (k + 1), NOW + 3600, g % 4, 0, None, 'dev'))
            ev_rows.append(('seed', f'{tid}:add', tid, None, 'add', NOW - 86400 * 3, NOW, None))
            ev_rows.append(('seed', f'{tid}:d', tid, f'r-{idx}', 'dispatch', NOW - 86400 * 2, NOW, None))
            if st == 'closed':
                ev_rows.append(('seed', f'{tid}:dn', tid, f'r-{idx}', 'DONE', NOW - 86400, NOW, None))
                ev_rows.append(('seed', f'{tid}:m', tid, f'r-{idx}', 'merged', NOW - 86000, NOW, None))
                ms_rows.append((tid, 'MERGED', 'main', f'{0xabc0000 + idx:07x}', NOW - 86000))
            elif st == 'blocked':
                ev_rows.append(('seed', f'{tid}:b', tid, f'r-{idx}', 'BLOCKED', NOW - 7200, NOW, None))
            members.append((tid, f'切分理由 {k + 1}', (k + 1) * 10, ('spec', 'impl', 'impl', 'test', 'docs')[k]))
        dep_rows.append((members[4][0], members[3][0], 'MERGED', 'main'))
        group_specs.append((gid, proj, members))
    # 30 Tier-1 dep-linked ungrouped open tasks (10 chains of 3).
    for c in range(10):
        proj = projects[c % 10]
        prev = None
        for s in range(3):
            idx += 1
            tid = f'{proj}-chain{c}-step{s}'
            tasks_rows.append((tid, proj, f'依賴鏈 {c} 步驟 {s}', 'waiting' if prev else 'ready',
                               'dispatcher', '等待前置', '建立', NOW - 1800, NOW + 3600, 2, 0, None, 'dev'))
            ev_rows.append(('seed', f'{tid}:add', tid, None, 'add', NOW - 7200, NOW, None))
            if prev:
                dep_rows.append((tid, prev, 'MERGED', 'main'))
            prev = tid
    # 160 Tier-2 prefix-clustered ungrouped open tasks (40 clusters × 4).
    for cl in range(40):
        proj = projects[cl % 10]
        for s in range(4):
            idx += 1
            tid = f'{proj}-topic{cl}-pr{s + 1}'
            st = ('ready', 'running', 'review', 'decision')[s]
            tasks_rows.append((tid, proj, f'主題簇 {cl} 第 {s + 1} 顆', st, 'dispatcher',
                               '推進中', '更新', NOW - 900 * (s + 1), NOW + 3600, 2, 0, None, 'dev'))
            ev_rows.append(('seed', f'{tid}:add', tid, None, 'add', NOW - 10800, NOW, None))
            if st != 'ready':
                ev_rows.append(('seed', f'{tid}:d', tid, f'r-{idx}', 'dispatch', NOW - 5400, NOW, None))
    # 72 standalone ungrouped open tasks (total open = 15 + 30 + 160 + 72 = 277).
    for s in range(72):
        idx += 1
        proj = projects[s % 10]
        tid = f'{proj}-solo{s:03d}'
        tasks_rows.append((tid, proj, f'獨立待辦 {s}', 'ready', 'dispatcher', '待派工', '建立',
                           NOW - 600, NOW + 3600, 3, 0, None, 'dev'))
        ev_rows.append(('seed', f'{tid}:add', tid, None, 'add', NOW - 3600, NOW, None))
    # 647 ungrouped closed tasks (total tasks = 25 + 30 + 160 + 72 + 647 = 934).
    for c in range(647):
        idx += 1
        proj = projects[c % 10]
        tid = f'{proj}-hist{c:04d}'
        tasks_rows.append((tid, proj, f'歷史已結 {c}', 'closed', 'dispatcher', '已完成', '結案',
                           NOW - 86400 * (1 + c % 30), NOW + 3600, 2, 0, None, 'dev'))
        ev_rows.append(('seed', f'{tid}:add', tid, None, 'add', NOW - 86400 * 40, NOW, None))
        ev_rows.append(('seed', f'{tid}:m', tid, None, 'merged', NOW - 86400 * (1 + c % 30), NOW, None))
    assert idx == 934
    db.executemany("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,
        check_at,priority,paused,paused_at,segment) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""", tasks_rows)
    db.executemany('INSERT INTO event(source,event_key,task_id,run_id,kind,happened_at,seen_at,evidence_ref) VALUES (?,?,?,?,?,?,?,?)', ev_rows)
    db.executemany('INSERT INTO dep(child,parent,needs,scope) VALUES (?,?,?,?)', dep_rows)
    db.executemany('INSERT INTO milestone(task_id,name,scope,evidence,at) VALUES (?,?,?,?,?)', ms_rows)
    if apply_006:
        for gid, proj, members in group_specs:
            groups['create_group'](db, group_id=gid, project=proj, title=f'需求群組 {gid}',
                                   refined_spec='精煉規格說明', original_quote='原始需求原話',
                                   split_criteria='拆刀原則說明', priority=1, status='active', source='seed', now=NOW - 86400 * 3)
            for tid, rat, order, role in members:
                groups['attach_tasks'](db, gid, [tid], split_rationale=rat, pr_order=order, role=role, source='seed', now=NOW - 86400 * 3)
        if backfill:
            metrics['backfill_all'](db, now=NOW)
    db.commit()
    db.close()
    return path


class ScaleAndO1BudgetTests(unittest.TestCase, HttpServerMixin):
    """Hard assertion: 934-task DB GET /api/groups?infer_legacy=1 runs <= 15 SQL statements and < 100 ms."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name

    def test_934_tasks_o1_sql_count_and_latency(self):
        path = seed_934_db(self.dir, apply_006=True, backfill=True)
        db = store['connection'](path, True)
        self.addCleanup(db.close)
        sqls = []
        db.set_trace_callback(sqls.append)
        t0 = time.perf_counter()
        db.execute('BEGIN')
        tree = groups_api['list_tree'](db, [('infer_legacy', '1')], now=NOW)
        elapsed_ms = (time.perf_counter() - t0) * 1000
        db.set_trace_callback(None)

        self.assertLessEqual(len(sqls), 15, f'Expected <= 15 SQL statements, got {len(sqls)}:\n' + '\n'.join(sqls))
        self.assertLess(elapsed_ms, 100.0, f'Expected < 100 ms on 934 tasks, took {elapsed_ms:.1f} ms')
        self.assertTrue(tree['req_groups_table'])
        self.assertTrue(tree['metrics_table'])
        self.assertEqual(tree['capabilities'], dict(req_groups=True, task_metrics=True))
        self.assertEqual(tree['counts'], dict(groups_active=5, groups_done=0, grouped_open_tasks=15,
                                              ungrouped_open_tasks=262, ungrouped_closed_tasks=647))
        self.assertEqual(len(tree['groups']), 5)
        self.assertEqual(tree['legacy']['closed_ungrouped_count'], 647)
        self.assertEqual(tree['legacy']['closed_ungrouped'], [])
        # Tier 1 dep (10 chains) + Tier 2 prefix (40 clusters) + 72 standalone.
        self.assertEqual(sum(g['confidence'] == 'dep' for g in tree['legacy']['inferred_groups']), 10)
        self.assertEqual(sum(g['confidence'] == 'prefix' for g in tree['legacy']['inferred_groups']), 40)
        self.assertEqual(len(tree['legacy']['standalone_open']), 72)

        # Also assert over real loopback HTTP server.
        self.start_server(path)
        t1 = time.perf_counter()
        status, body = self.get('/api/groups?infer_legacy=1')
        http_ms = (time.perf_counter() - t1) * 1000
        self.assertEqual(status, 200)
        self.assertLess(http_ms, 100.0, f'HTTP GET /api/groups took {http_ms:.1f} ms')
        self.assertEqual(len(body['groups']), 5)
        # Verify bottleneck reasons are pure Chinese.
        reasons = [g['bottleneck']['reason_zh'] for g in body['groups'] if g['bottleneck']]
        reasons += [g['bottleneck']['reason_zh'] for g in body['legacy']['inferred_groups'] if g['bottleneck']]
        assert_pure_zh(self, reasons)

    def test_934_tasks_without_006_stays_o1_and_degrades(self):
        path = seed_934_db(self.dir, apply_006=False, backfill=False)
        observer = ui_synth.Observer(path)
        self.addCleanup(observer.close)
        db = store['connection'](path, True)
        self.addCleanup(db.close)
        sqls = []
        db.set_trace_callback(sqls.append)
        db.execute('BEGIN')
        tree = groups_api['list_tree'](db, [('infer_legacy', '1')], now=NOW)
        db.set_trace_callback(None)
        self.assertLessEqual(len(sqls), 15, f'No-006 SQL count={len(sqls)}:\n' + '\n'.join(sqls))
        self.assertFalse(tree['req_groups_table'])
        self.assertFalse(tree['metrics_table'])
        self.assertEqual(tree['capabilities'], dict(req_groups=False, task_metrics=False))
        self.assertEqual(tree['groups'], [])
        self.assertEqual(tree['counts']['ungrouped_open_tasks'], 277)
        self.assertEqual(tree['counts']['ungrouped_closed_tasks'], 657)
        self.assertTrue(observer.unchanged())


class Without006DegradationTests(unittest.TestCase, HttpServerMixin):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = ui_synth.new_db(folder.name)
        db = sqlite3.connect(self.path)
        ui_synth.add_task(db, 'alpha-feat-pr1', 'alpha', 'running', NOW, title='功能第一步')
        ui_synth.add_task(db, 'alpha-feat-pr2', 'alpha', 'waiting', NOW, title='功能第二步')
        db.execute("INSERT INTO dep VALUES ('alpha-feat-pr2','alpha-feat-pr1','MERGED','main')")
        db.execute("INSERT INTO event VALUES ('seed','e1','alpha-feat-pr1',NULL,'add',?,?,NULL)", (NOW - 3600, NOW))
        db.commit()
        db.close()
        self.start_server(self.path)

    def test_graceful_degradation_across_all_endpoints(self):
        observer = ui_synth.Observer(self.path)
        self.addCleanup(observer.close)
        status, body = self.get('/api/groups?infer_legacy=1')
        self.assertEqual(status, 200)
        self.assertEqual(body['capabilities'], dict(req_groups=False, task_metrics=False))
        self.assertFalse(body['req_groups_table'])
        self.assertEqual(body['groups'], [])
        self.assertEqual(len(body['legacy']['inferred_groups']), 1)
        self.assertEqual(body['legacy']['inferred_groups'][0]['confidence'], 'dep')
        # Single group detail -> 409 req_groups_unavailable (never 500).
        status, err = self.get('/api/groups/grp-missing')
        self.assertEqual((status, err['code']), (409, 'req_groups_unavailable'))
        # Existing /api/tasks & /api/tasks/<id> & /api/dashboard degrade cleanly.
        status, listed = self.get('/api/tasks')
        self.assertEqual((status, len(listed['tasks'])), (200, 2))
        status, detail = self.get('/api/tasks/alpha-feat-pr1')
        self.assertEqual((status, detail['group'], detail['metrics']), (200, None, None))
        status, dash = self.get('/api/dashboard')
        self.assertEqual(status, 200)
        self.assertEqual(dash['capabilities']['req_groups'], False)
        self.assertEqual(dash['capabilities']['task_metrics'], False)
        self.assertEqual(dash['active_groups_preview'], [])
        self.assertEqual(dash['summary']['active_groups'], 0)
        self.assertEqual(dash['summary']['ungrouped_open'], 2)
        self.assertIsNone(dash['throughput']['avg_queue_sec'])
        # All POST write routes refuse 409 req_groups_unavailable even on 0400 read-only DB.
        os.chmod(self.path, 0o400)
        try:
            for endpoint, payload in (
                ('/api/groups', dict(request_id=rid(), id='grp-x', project='alpha', title='新群組')),
                ('/api/groups/grp-x/update', dict(request_id=rid(), expected_rev=1, title='改名')),
                ('/api/groups/grp-x/attach', dict(request_id=rid(), task_id='alpha-feat-pr1')),
                ('/api/groups/grp-x/detach', dict(request_id=rid(), task_id='alpha-feat-pr1')),
                ('/api/groups/grp-x/reorder', dict(request_id=rid(), expected_rev=1, order=[])),
            ):
                with self.subTest(endpoint=endpoint):
                    st, _, res = self.post(endpoint, payload)
                    self.assertEqual((st, res['code']), (409, 'req_groups_unavailable'))
        finally:
            os.chmod(self.path, 0o600)
        self.assertTrue(observer.unchanged())


class GroupsApiCrudSecurityAndSseTests(unittest.TestCase, HttpServerMixin):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.now = int(time.time())
        self.path = ui_synth.new_db(folder.name)
        groups['apply_006'](self.path)
        db = sqlite3.connect(self.path)
        ui_synth.add_task(db, 'web-auth-pr1', 'web', 'closed', self.now, title='抽取共用中介層', last_at=self.now - 1800)
        ui_synth.add_task(db, 'web-auth-pr2', 'web', 'blocked', self.now, title='切換路由驗證', last_at=self.now - 7200)
        ui_synth.add_task(db, 'web-auth-pr3', 'web', 'running', self.now, title='補齊錯誤提示', last_at=self.now - 9000, check_at=self.now - 10)
        ui_synth.add_task(db, 'ops-deploy-1', 'ops', 'ready', self.now, title='跨專案部署腳本')
        db.execute("INSERT INTO milestone VALUES ('web-auth-pr1','MERGED','main','a1b2c3d4e5f6',?)", (self.now - 1800,))
        db.execute("INSERT INTO event VALUES ('seed','e1','web-auth-pr1',NULL,'add',?,?,NULL)", (self.now - 14400, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e2','web-auth-pr1','r1','dispatch',?,?,NULL)", (self.now - 10800, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e3','web-auth-pr1','r1','DONE',?,?,NULL)", (self.now - 3600, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e4','web-auth-pr1','r1','merged',?,?,NULL)", (self.now - 1800, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e5','web-auth-pr2',NULL,'add',?,?,NULL)", (self.now - 14400, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e6','web-auth-pr2','r2','dispatch',?,?,NULL)", (self.now - 10800, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e7','web-auth-pr2','r2','BLOCKED',?,?,NULL)", (self.now - 7200, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e8','web-auth-pr3',NULL,'add',?,?,NULL)", (self.now - 14400, self.now))
        db.execute("INSERT INTO event VALUES ('seed','e9','web-auth-pr3','r3','dispatch',?,?,NULL)", (self.now - 9000, self.now))
        metrics['backfill_all'](db, now=self.now)
        db.commit()
        db.close()
        self.start_server(self.path)

    def test_security_headers_query_validation_and_sensitive_scan(self):
        # Host check.
        st, _, _ = self.raw_request('GET', '/api/groups', headers=[('Host', 'evil.example:80')])
        self.assertEqual(st, 403)
        # Origin & CSRF checks on POST.
        payload = dict(request_id=rid(), id='grp-sec', project='web', title='安全測試')
        raw = json.dumps(payload).encode()
        base = [('Host', self.host), ('Origin', 'http://' + self.host), ('X-CSRF-Token', self.token),
                ('Content-Type', 'application/json'), ('Content-Length', str(len(raw)))]
        for idx, rep, expected in (
            (1, None, 403), (1, ('Origin', 'http://localhost:' + str(self.port)), 403),
            (2, None, 403), (2, ('X-CSRF-Token', 'wrong'), 403),
            (3, ('Content-Type', 'text/plain'), 415), (4, None, 411), (4, ('Content-Length', '262145'), 413),
        ):
            hdrs = base.copy()
            hdrs.pop(idx)
            if rep:
                hdrs.append(rep)
            st, _, _ = self.raw_request('POST', '/api/groups', raw, hdrs)
            self.assertEqual(st, expected)
        # Bad query params -> 400 invalid.
        for bad_q in ('?unknown=1', '?status=bogus', '?include_closed=2', '?infer_legacy=yes',
                      '?project=bad/proj', '?q=' + 'x' * 201, '?project=web&project=ops'):
            st, body = self.get('/api/groups' + bad_q)
            self.assertEqual((st, body['code']), (400, 'invalid'), bad_q)
        # store.scan() sensitive defense on group fields and initial_tasks split_rationale.
        secret = 'sk-' + 'a' * 20
        mail = 'alice' + '@' + 'example.test'
        for bad_body in (
            dict(request_id=rid(), id='grp-s1', project='web', title='含密鑰 ' + secret),
            dict(request_id=rid(), id='grp-s2', project='web', title='正常標題', original_quote='聯絡 ' + mail),
            dict(request_id=rid(), id='grp-s3', project='web', title='正常標題',
                 initial_tasks=[dict(task_id='web-auth-pr1', split_rationale='密鑰 ' + secret)]),
        ):
            st, _, res = self.post('/api/groups', bad_body)
            self.assertEqual((st, res['code']), (422, 'sensitive'), res)

    def test_atomic_initial_tasks_crud_replay_and_sse_data_rev(self):
        # Atomic rollback: 2nd initial_task is cross-project without allow_cross_project -> whole create rolls back.
        st, _, err = self.post('/api/groups', dict(
            request_id=rid(), id='grp-rollback', project='web', title='應該捲回',
            initial_tasks=[dict(task_id='web-auth-pr1', split_rationale='第一顆'),
                           dict(task_id='ops-deploy-1', split_rationale='跨專案未允許')],
        ))
        self.assertEqual((st, err['code']), (422, 'cross_project_denied'))
        self.assertEqual(self.get('/api/groups/grp-rollback')[0], 404)

        # Record initial data_rev via /api/events/poll.
        _, poll0 = self.get('/api/events/poll?since=init')
        rev0 = poll0['rev']

        # Create group with atomic initial_tasks (one-click promotion).
        req1 = rid()
        create_body = dict(
            request_id=req1, id='grp-auth', project='web', title='登入流程改版',
            refined_spec='收斂驗證中介層並補齊錯誤提示。',
            original_quote='登入頁常常失敗，把權限檢查收成一個地方。',
            split_criteria='先抽取中介層，再切換路由與錯誤頁。', priority=1, status='active',
            initial_tasks=[
                dict(task_id='web-auth-pr1', split_rationale='獨立重構中介層', pr_order=10, role='impl'),
                dict(task_id='web-auth-pr2', split_rationale='切換路由驗證', pr_order=20, role='impl'),
            ],
        )
        st, _, created = self.post('/api/groups', create_body)
        self.assertEqual(st, 201, created)
        self.assertFalse(created['replayed'])
        self.assertEqual(created['progress']['total'], 2)
        self.assertEqual(created['progress']['merged'], 1)
        self.assertEqual(created['tasks'][0]['merged_sha'], 'a1b2c3d')
        self.assertEqual(created['bottleneck']['task_id'], 'web-auth-pr2')
        assert_pure_zh(self, [created['bottleneck']['reason_zh']])

        # Replay with same request_id + same payload -> 200 replayed=True.
        st, _, replayed = self.post('/api/groups', create_body)
        self.assertEqual((st, replayed['replayed']), (200, True))
        # Reuse request_id with different payload -> 409 request_reused.
        st, _, reused = self.post('/api/groups', dict(create_body, title='改掉標題'))
        self.assertEqual((st, reused['code']), (409, 'request_reused'))
        # Duplicate group id -> 409 group_exists.
        st, _, dup = self.post('/api/groups', dict(create_body, request_id=rid()))
        self.assertEqual((st, dup['code']), (409, 'group_exists'))

        # Verify SSE data_rev moved after req_group/req_group_task write.
        db_ro = store['connection'](self.path, True)
        self.addCleanup(db_ro.close)
        rev1 = events['data_rev'](db_ro)
        self.assertNotEqual(rev1, rev0)

        # Update group (optimistic lock).
        st, _, stale = self.post('/api/groups/grp-auth/update',
                                 dict(request_id=rid(), expected_rev=99, title='過期版本'))
        self.assertEqual((st, stale['code']), (409, 'revision'))
        st, _, updated = self.post('/api/groups/grp-auth/update',
                                   dict(request_id=rid(), expected_rev=1, title='登入流程全面改版'))
        self.assertEqual((st, updated['rev'], updated['title']), (200, 2, '登入流程全面改版'))
        rev2 = events['data_rev'](db_ro)
        self.assertNotEqual(rev2, rev1)

        # Attach cross-project task denied without allow_cross_project, allowed with flag.
        st, _, cp_err = self.post('/api/groups/grp-auth/attach', dict(request_id=rid(), task_id='ops-deploy-1'))
        self.assertEqual((st, cp_err['code']), (422, 'cross_project_denied'))
        st, _, attached = self.post('/api/groups/grp-auth/attach',
                                    dict(request_id=rid(), task_id='ops-deploy-1', split_rationale='同步部署',
                                         allow_cross_project=True, role='ops'))
        self.assertEqual((st, len(attached['tasks']), attached['rev']), (200, 3, 3))
        rev3 = events['data_rev'](db_ro)
        self.assertNotEqual(rev3, rev2)

        # Reorder tasks (mismatch -> 422, valid -> 200).
        st, _, bad_ord = self.post('/api/groups/grp-auth/reorder',
                                   dict(request_id=rid(), expected_rev=3, order=['web-auth-pr1']))
        self.assertEqual((st, bad_ord['code']), (422, 'group_invalid'))
        st, _, reord = self.post('/api/groups/grp-auth/reorder',
                                 dict(request_id=rid(), expected_rev=3, order=['ops-deploy-1', 'web-auth-pr2', 'web-auth-pr1']))
        self.assertEqual((st, reord['rev']), (200, 4))
        self.assertEqual([(t['id'], t['pr_order']) for t in reord['tasks']],
                         [('ops-deploy-1', 10), ('web-auth-pr2', 20), ('web-auth-pr1', 30)])

        # Detach task + idempotent no-op detach.
        st, _, det = self.post('/api/groups/grp-auth/detach', dict(request_id=rid(), task_id='ops-deploy-1'))
        self.assertEqual((st, det['detached'], det['rev']), (200, True, 5))
        st, _, noop = self.post('/api/groups/grp-auth/detach', dict(request_id=rid(), task_id='ops-deploy-1'))
        self.assertEqual((st, noop['detached']), (200, False))

        # Direct task_metrics update also moves data_rev!
        rev4 = events['data_rev'](db_ro)
        w = sqlite3.connect(self.path)
        w.execute("UPDATE task_metrics SET updated_at=updated_at+10 WHERE task_id='web-auth-pr3'")
        w.commit()
        w.close()
        self.assertNotEqual(events['data_rev'](db_ro), rev4)

        # Check GET /api/groups/<id> detail, GET /api/tasks batch group fields, GET /api/tasks/<id> group+metrics.
        st, detail = self.get('/api/groups/grp-auth')
        self.assertEqual(st, 200)
        self.assertTrue(len(detail['events']) >= 4)
        st, all_tasks = self.get('/api/tasks')
        self.assertEqual(st, 200)
        tmap = {t['id']: t for t in all_tasks['tasks']}
        self.assertEqual((tmap['web-auth-pr1']['group_id'], tmap['web-auth-pr1']['group_title'],
                          tmap['web-auth-pr1']['split_rationale']),
                         ('grp-auth', '登入流程全面改版', '獨立重構中介層'))
        self.assertIsNone(tmap['web-auth-pr3']['group_id'])
        st, tdetail = self.get('/api/tasks/web-auth-pr1')
        self.assertEqual((st, tdetail['group']['id'], tdetail['group']['original_quote']),
                         (200, 'grp-auth', '登入頁常常失敗，把權限檢查收成一個地方。'))
        self.assertEqual(tdetail['metrics']['lead_sec'], 12600)

        # Check GET /api/dashboard with 006: new capabilities, summary, throughput, active_groups_preview + pure Chinese!
        st, dash = self.get('/api/dashboard')
        self.assertEqual(st, 200)
        self.assertTrue(dash['capabilities']['req_groups'])
        self.assertTrue(dash['capabilities']['task_metrics'])
        self.assertEqual(dash['summary']['active_groups'], 1)
        self.assertEqual(dash['summary']['ungrouped_open'], 2)
        self.assertGreaterEqual(dash['summary']['stale_tasks'], 1)
        self.assertIsNotNone(dash['throughput']['avg_queue_sec'])
        self.assertIsNotNone(dash['throughput']['avg_active_run_sec'])
        self.assertEqual(len(dash['active_groups_preview']), 1)
        self.assertEqual(dash['active_groups_preview'][0]['id'], 'grp-auth')
        assert_pure_zh(self, dashboard['display_strings'](dash))

        # Search q, project, status, include_closed filters & unknown subroutes on /api/groups.
        st, searched = self.get('/api/groups?q=%E7%99%BB%E5%85%A5')
        self.assertEqual((st, [g['id'] for g in searched['groups']]), (200, ['grp-auth']))
        st, by_proj = self.get('/api/groups?project=web&status=all&include_closed=1&infer_legacy=0')
        self.assertEqual((st, [g['id'] for g in by_proj['groups']], by_proj['legacy']['inferred_groups']),
                         (200, ['grp-auth'], []))
        self.assertEqual(self.get('/api/groups/grp-auth/update')[0], 404)
        self.assertEqual(self.get('/api/groups/grp-auth?x=1')[0], 404)
        self.assertEqual(self.post('/api/groups/grp-auth', dict(request_id=rid()))[0], 404)

        # Force-move between groups increments old group rev; conflict refused without force_move.
        st, _, g2 = self.post('/api/groups', dict(request_id=rid(), id='grp-target', project='web', title='第二群組'))
        self.assertEqual(st, 201)
        st, _, conflict = self.post('/api/groups/grp-target/attach', dict(request_id=rid(), task_id='web-auth-pr2'))
        self.assertEqual((st, conflict['code']), (409, 'task_already_grouped'))
        old_rev = self.get('/api/groups/grp-auth')[1]['rev']
        st, _, moved = self.post('/api/groups/grp-target/attach',
                                 dict(request_id=rid(), task_id='web-auth-pr2', force_move=True))
        self.assertEqual((st, [t['id'] for t in moved['tasks']]), (200, ['web-auth-pr2']))
        self.assertEqual(self.get('/api/groups/grp-auth')[1]['rev'], old_rev + 1)

        # SSE Watcher detects group mutation on /api/events stream.
        self.server.events_hub = events['Hub'](self.path, threading.Event(), tick=.05).start()
        self.addCleanup(self.server.events_hub.stop)
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
        self.addCleanup(conn.close)
        conn.request('GET', '/api/events', headers={'Host': self.host})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        head_lines = resp.readline() + resp.readline() + resp.readline() + resp.readline()
        self.assertIn(b'event: hello', head_lines)
        st, _, _ = self.post('/api/groups/grp-target/update',
                             dict(request_id=rid(), expected_rev=moved['rev'], title='SSE 連動更新'))
        self.assertEqual(st, 200)
        ev_block = resp.readline() + resp.readline() + resp.readline()
        self.assertIn(b'event: changed', ev_block)

    def test_route_alert_and_pure_zh_strings(self):
        db = sqlite3.connect(self.path)
        db.execute("""INSERT INTO wake(task_id,reason,condition_key,delivery,retry_at)
            VALUES ('web-auth-pr2','ready','r-blk','leased',?)""", (self.now,))
        db.execute("""INSERT INTO model_claim(task_id,reason,condition_key,segment,status,error_code,first_batch_id,claimed_at)
            VALUES ('web-auth-pr2','ready','r-blk','dev','blocked','quota_exhausted','b1',?)""", (self.now,))
        db.execute("""INSERT INTO model_claim(task_id,reason,condition_key,segment,status,harness,model,effort,
            resolved_model,cli_model,launch_args,origin,catalog_version,catalog_sha256,first_batch_id,claimed_at,
            locked_at,run_id,requested_harness,requested_model,requested_effort,fallback_index,fallback_reason,
            fallback_eval,needs_manual)
            VALUES ('web-auth-pr3','ready','r-fb','dev','locked','agy','m2','medium','m2','m2','[]','default',
            'v1','sha','b2',?,?,?, 'codex','m1','high',1,'quota_exhausted','{}',0)""",
            (self.now, self.now, 'r3'))
        db.commit()
        db.close()
        st, body = self.get('/api/groups?infer_legacy=0')
        self.assertEqual(st, 200)
        by_id = {t['id']: t for t in body['legacy']['standalone_open']}
        self.assertEqual(by_id['web-auth-pr2']['route_alert']['kind'], 'claim_error')
        self.assertEqual(by_id['web-auth-pr3']['route_alert']['kind'], 'fallback')
        assert_pure_zh(self, [by_id['web-auth-pr2']['route_alert']['reason_zh'],
                              by_id['web-auth-pr3']['route_alert']['reason_zh']])

    def test_groups_list_applies_split_groups_to_ungrouped_tasks_zero_db_write(self):
        db = sqlite3.connect(self.path)
        ui_synth.add_task(db, 'web-epic', 'web', 'waiting', self.now, title='未歸組父需求')
        ui_synth.add_task(db, 'web-epic-1', 'web', 'closed', self.now, title='未歸組子單一',
                          handoff_ref='parent=web-epic|pr=77|split_rationale=拆第一刀')
        ui_synth.add_task(db, 'web-epic-2', 'web', 'running', self.now, title='未歸組子單二',
                          handoff_ref='parent=web-epic|split_rationale=拆第二刀')
        db.commit()
        db.close()

        before_sha = hashlib.sha256(Path(self.path).read_bytes()).hexdigest()
        st, body = self.get('/api/groups?include_closed=1&infer_legacy=1')
        self.assertEqual(st, 200)
        ug = (
            [t for sg in body['legacy']['inferred_groups'] for t in sg['tasks']]
            + body['legacy']['standalone_open']
            + body['legacy']['closed_ungrouped']
        )
        ug_map = {t['id']: t for t in ug}
        self.assertIn('web-epic-2', ug_map)
        c2 = ug_map['web-epic-2']
        self.assertEqual(c2['group_id'], 'web-epic')
        self.assertEqual(c2['group_title'], '未歸組父需求')
        self.assertEqual(c2['group_source'], 'split')
        self.assertEqual(c2['split_rationale'], '拆第二刀')
        self.assertEqual(c2['requirement']['order_label'], 'PR 2/2')
        self.assertEqual(c2['requirement']['completed_count'], 1)
        self.assertEqual(c2['requirement']['root_task_id'], 'web-epic')
        self.assertFalse(c2['requirement']['has_original_quote'])
        # Search by original requirement title finds ungrouped split child.
        st_q, searched = self.get('/api/groups?infer_legacy=0&q=%E6%9C%AA%E6%AD%B8%E7%B5%84%E7%88%B6%E9%9C%80%E6%B1%82')
        self.assertEqual(st_q, 200)
        self.assertTrue(any(t['id'] == 'web-epic-2' for t in searched['legacy']['standalone_open']))
        self.assertEqual(before_sha, hashlib.sha256(Path(self.path).read_bytes()).hexdigest())


class BusyContentionAndFixtureTests(unittest.TestCase, HttpServerMixin):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = fixture['make_fixture_db'](folder.name)
        self.start_server(self.path)

    @contextlib.contextmanager
    def locked(self):
        db = sqlite3.connect(self.path, isolation_level=None)
        try:
            db.execute('BEGIN EXCLUSIVE')
            yield
        finally:
            db.rollback()
            db.close()

    def test_fixture_db_keeps_20_tasks_with_3_demo_groups_and_metrics(self):
        st, tasks_body = self.get('/api/tasks')
        self.assertEqual((st, len(tasks_body['tasks'])), (200, 20))
        st, grp_body = self.get('/api/groups?infer_legacy=1')
        self.assertEqual(st, 200)
        self.assertTrue(grp_body['capabilities']['req_groups'])
        self.assertEqual(len(grp_body['groups']), 3)
        self.assertEqual(grp_body['counts']['groups_active'], 3)
        # LAB-01 -> LAB-02 dep pair shows up as a Tier 1 inferred group.
        self.assertTrue(any(g['confidence'] == 'dep' for g in grp_body['legacy']['inferred_groups']))
        st, dash = self.get('/api/dashboard')
        self.assertEqual((st, len(dash['active_groups_preview'])), (200, 3))
        assert_pure_zh(self, dashboard['display_strings'](dash))

    def test_503_busy_on_reads_and_writes(self):
        with self.locked():
            for path in ('/api/groups', '/api/groups/grp-paper-boat'):
                err = io.StringIO()
                with mock.patch('sys.stderr', err):
                    st, hdrs, body = self.raw_request('GET', path)
                self.assertEqual((st, body['code'], hdrs.get('Retry-After')), (503, 'busy', '1'), (path, body))
            st, hdrs, body = self.post('/api/groups', dict(request_id=rid(), id='grp-busy', project='paper', title='鎖測試'))
            self.assertEqual((st, body['code'], hdrs.get('Retry-After')), (503, 'busy', '1'), body)
        # After lock release, reads and writes succeed.
        self.assertEqual(self.get('/api/groups')[0], 200)
        st, _, created = self.post('/api/groups', dict(request_id=rid(), id='grp-after-busy', project='paper', title='解鎖後建立'))
        self.assertEqual(st, 201, created)


if __name__ == '__main__':
    unittest.main()
