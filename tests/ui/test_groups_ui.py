"""PR-1C Group-first panel UI: static XSS/copy/offline checks, asset serving, and JS unit verification.

Runs inside scripts/test (pure Python stdlib, sandboxed HOME, zero external network).
Full Chrome CDP end-to-end browser verification lives in tests/ui/js/groups_e2e.mjs.
"""
import http.client
import json
import re
import sqlite3
import tempfile
import threading
import time
import unicodedata
import unittest
import uuid

from ttenv import FIXTURES, SRC, load
import ui_synth
from test_dashboard_api import EN_UNITS, TECH, scan_display

SERVER = load('server')
groups = vars(__import__('tt.groups', fromlist=['x']))
metrics = vars(__import__('tt.metrics', fromlist=['x']))
dashboard = vars(__import__('tt.ui.dashboard', fromlist=['x']))
STATIC = SRC / 'tt' / 'ui' / 'static'
GROUP_FILES = ('groups.js', 'groups.css', 'router.js', 'dashboard.js', 'studio.js', 'studio.css', 'studio-scene.js')
CJK = re.compile(r'[\u4e00-\u9fff]')
LITERAL = re.compile(r"'([^'\n]*)'|`([^`]*)`")


class StaticSafetyTests(unittest.TestCase):
    def test_zero_innerhtml_and_zero_external_urls(self):
        for name in (*GROUP_FILES, 'app.js', 'index.html'):
            text = (STATIC / name).read_text(encoding='utf-8')
            with self.subTest(file=name):
                self.assertNotIn('innerHTML', text)
                self.assertNotIn('insertAdjacentHTML', text)
                self.assertNotIn('outerHTML', text)
                self.assertNotRegex(text, r'https?://(?!www\.w3\.org/2000/svg)')
                self.assertNotIn('@import', text)

    def test_groups_modules_pure_chinese_and_clean_unicode(self):
        for name in GROUP_FILES:
            text = (STATIC / name).read_text(encoding='utf-8')
            with self.subTest(file=name):
                bad = [hex(ord(c)) for c in text if unicodedata.category(c) in ('So', 'Cf', 'Cs', 'Zl', 'Zp')]
                self.assertEqual(bad, [], f'unexpected unicode symbols in {name}: {bad}')
                for m in LITERAL.finditer(text):
                    lit = m.group(1) or m.group(2) or ''
                    # Strip JS template expressions (${...}) so only literal UI text is audited.
                    plain = re.sub(r'\$\{[^}]*\}', '', lit)
                    if CJK.search(plain):
                        self.assertNotRegex(plain, TECH, f'{name}: {plain!r}')
                        self.assertNotRegex(plain, EN_UNITS, f'{name}: {plain!r}')

    def test_index_loads_groups_assets_and_toolbar_controls(self):
        html = (STATIC / 'index.html').read_text(encoding='utf-8')
        self.assertIn('href="/groups.css"', html)
        self.assertIn('href="/studio.css"', html)
        for elem_id in ('layoutSwitch', 'layoutGroups', 'layoutFlat', 'toggleExpandAll',
                        'toggleClosed', 'newGroupBtn', 'groupDialog', 'navStudio', 'studioView'):
            self.assertIn(f'id="{elem_id}"', html)
        studio_css = (STATIC / 'studio.css').read_text(encoding='utf-8')
        for token in ('bauhaus-light', 'bauhaus-dark', 'prefers-reduced-motion: reduce'):
            self.assertIn(token, studio_css)


class GroupsUiServerTests(unittest.TestCase):
    def _start_server(self, db_path):
        srv = SERVER['bind']()
        srv.database, srv.csrf = str(db_path), 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False):
        host = f'127.0.0.1:{srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({'Origin': 'http://' + host, 'X-CSRF-Token': srv.csrf, 'Content-Type': 'application/json'})
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=4)
        try:
            conn.request(method, path, None if body is None else json.dumps(body), headers)
            r = conn.getresponse()
            raw = r.read()
            ctype = r.getheader('Content-Type', '')
            payload = json.loads(raw) if raw and ctype.startswith('application/json') else raw
            return r.status, dict(r.getheaders()), payload
        finally:
            conn.close()

    def test_serves_groups_static_assets_and_degrades_without_006(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db_path = ui_synth.new_db(folder.name)
        db = sqlite3.connect(db_path)
        now = int(time.time())
        ui_synth.add_task(db, 'plain-1', 'alpha', 'running', now, title='無遷移一般任務')
        db.commit()
        db.close()

        srv = self._start_server(db_path)
        for path, mime in (('/groups.js', 'text/javascript'), ('/groups.css', 'text/css'),
                           ('/studio.js', 'text/javascript'), ('/studio.css', 'text/css'),
                           ('/studio-scene.js', 'text/javascript')):
            status, heads, raw = self._call(srv, 'GET', path)
            self.assertEqual(status, 200, path)
            self.assertTrue(heads['Content-Type'].startswith(mime), path)
            self.assertEqual(heads['Cache-Control'], 'no-cache')  # static: kept, revalidated by ETag (PR-4b)
            self.assertEqual(heads['Content-Security-Policy'], SERVER['CSP'])
            self.assertTrue(raw)
        # Exact static path only (query string on static asset must 404).
        self.assertEqual(self._call(srv, 'GET', '/groups.js?v=1')[0], 404)
        self.assertEqual(self._call(srv, 'GET', '/studio.js?v=1')[0], 404)
        self.assertEqual(self._call(srv, 'GET', '/studio-scene.js?v=1')[0], 404)
        self.assertEqual(self._call(srv, 'GET', '/studio.css?v=1')[0], 404)
        # Without 006: /api/groups gracefully reports req_groups_table=False without error.
        status, _, tree = self._call(srv, 'GET', '/api/groups?status=active,draft&include_closed=0&infer_legacy=1')
        self.assertEqual(status, 200)
        self.assertFalse(tree['req_groups_table'])
        self.assertEqual(tree['groups'], [])
        self.assertEqual([t['id'] for t in tree['legacy']['standalone_open']], ['plain-1'])

    def test_fixture_groups_dashboard_preview_and_promote_flow(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db_path = ui_synth.new_db(folder.name)
        groups['apply_006'](db_path)
        db = sqlite3.connect(db_path)
        now = int(time.time())
        ui_synth.add_task(db, 'pay-pr1', 'billing', 'closed', now - 1000, title='建立付款基礎介面')
        ui_synth.add_task(db, 'pay-pr2', 'billing', 'blocked', now - 7200, title='切換結帳路由')
        ui_synth.add_task(db, 'leg-pay-1', 'billing', 'ready', now - 3600, title='補齊舊款退款日誌')
        ui_synth.add_task(db, 'leg-pay-2', 'billing', 'running', now - 1800, title='補齊舊款對帳重試')
        ui_synth.add_task(db, 'done-t1', 'billing', 'closed', now - 900, title='已完成舊需求子項')
        db.execute("INSERT INTO milestone VALUES ('pay-pr1','MERGED','main','1234567890abcdef',?)", (now - 1000,))
        db.execute("INSERT INTO event VALUES ('fixture','ev1','pay-pr1','r1','add',?,? ,NULL)", (now - 8000, now - 8000))
        db.execute("INSERT INTO event VALUES ('fixture','ev2','pay-pr1','r1','dispatch',?,?,NULL)", (now - 5000, now - 5000))
        db.execute("INSERT INTO event VALUES ('fixture','ev3','pay-pr1','r1','merged',?,?,NULL)", (now - 1000, now - 1000))
        db.execute("INSERT INTO event VALUES ('fixture','ev4','pay-pr2','r2','add',?,?,NULL)", (now - 9000, now - 9000))
        db.execute("INSERT INTO event VALUES ('fixture','ev5','pay-pr2','r2','BLOCKED',?,?,NULL)", (now - 7200, now - 7200))
        groups['create_group'](db, group_id='grp-pay', project='billing', title='結帳流程收斂',
                               refined_spec='集中結帳驗證邏輯並補齊錯誤回饋。',
                               original_quote='請把結帳驗證收在一起，不要分散。',
                               split_criteria='先抽共用介面，再切路由。',
                               priority=1, status='active', source='fixture', now=now - 8500)
        groups['attach_tasks'](db, 'grp-pay', ['pay-pr1'], split_rationale='先抽共用介面可獨立驗證',
                               pr_order=10, role='spec', source='fixture', now=now - 8400)
        groups['attach_tasks'](db, 'grp-pay', ['pay-pr2'], split_rationale='獨立切換路由與錯誤提示',
                               pr_order=20, role='impl', source='fixture', now=now - 8300)
        groups['create_group'](db, group_id='grp-done', project='billing', title='舊版紀錄封存',
                               status='active', source='fixture', now=now - 9500)
        groups['update_group'](db, 'grp-done', expect_rev=1, status='done', source='fixture', now=now - 500)
        groups['attach_tasks'](db, 'grp-done', ['done-t1'], split_rationale='封存紀錄',
                               pr_order=10, role='chore', source='fixture', now=now - 9400)
        metrics['backfill_all'](db, now=now)
        db.commit()
        db.close()

        srv = self._start_server(db_path)
        # Dashboard exposes active_groups_preview and pure-Chinese strings.
        status, _, dash = self._call(srv, 'GET', '/api/dashboard?days=7')
        self.assertEqual(status, 200)
        self.assertTrue(dash['capabilities']['req_groups'])
        self.assertEqual([g['id'] for g in dash['active_groups_preview']], ['grp-pay'])
        scan_display(self, dashboard['display_strings'](dash))

        # Active-only query hides done group; include_closed + done shows it.
        status, _, active_tree = self._call(srv, 'GET', '/api/groups?status=active,draft&include_closed=0&infer_legacy=1')
        self.assertEqual((status, [g['id'] for g in active_tree['groups']]), (200, ['grp-pay']))
        self.assertEqual(active_tree['counts']['groups_done'], 1)
        self.assertEqual(len(active_tree['legacy']['inferred_groups']), 1)

        # Promote inferred group via POST /api/groups with initial_tasks.
        sg = active_tree['legacy']['inferred_groups'][0]
        status, _, created = self._call(srv, 'POST', '/api/groups', dict(
            request_id=str(uuid.uuid4()), id=sg['suggested_id'], project=sg['project'], title='舊款退款收斂',
            initial_tasks=[dict(task_id=t['id'], pr_order=t['pr_order']) for t in sg['tasks']],
        ), csrf=True)
        self.assertEqual(status, 201)
        self.assertEqual(len(created['tasks']), 2)

        # Single task detail carries both group context and full metrics for drawer Layer 3.
        status, _, detail = self._call(srv, 'GET', '/api/tasks/pay-pr1')
        self.assertEqual(status, 200)
        self.assertEqual(detail['group']['id'], 'grp-pay')
        self.assertEqual(detail['group']['split_rationale'], '先抽共用介面可獨立驗證')
        self.assertIsNotNone(detail['metrics']['active_run_sec'])


if __name__ == '__main__':
    unittest.main()
