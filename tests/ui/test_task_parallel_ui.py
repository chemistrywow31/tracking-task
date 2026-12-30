"""task-parallel Stage E back end (PR-6; spec §6, §10 U01 API part, U02 main flow, C01 key sets).
Temporary DB, in-process loopback server on a random port; nothing outside the sandbox is touched."""
import http.client
import json
import os
import re
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
import uuid
from unittest import mock
from ttenv import BIN, load  # noqa: E402

SERVER = load('server')
store = SERVER['store']
track = load('track')
migrate = load('migrate')
paths = load('paths')


class ParallelApiTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)/'tasks.sqlite3'
        db = track['connect'](self.path)
        for task, run in (('base', 'base-r1'), ('child', 'child-r1')):
            db.execute("""INSERT INTO task(id,project,title,state,driver,run_id,next_action,last_action,last_at,check_at)
                VALUES (?,'demo','合成任務','ready','cc',?,'派開發','fixture',100,100)""", (task, run))
        db.close()
        server = SERVER['bind']()
        self.assertNotIn(server.server_port, SERVER['BANNED'])
        server.database, server.csrf, server.catalog_path = self.path, 'csrf-'+uuid.uuid4().hex, None
        threading.Thread(target=server.serve_forever, kwargs=dict(poll_interval=.05), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.port, self.token = server.server_port, server.csrf
        self.host = f'127.0.0.1:{self.port}'

    def request(self, method, path, body=None, headers=None):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            client.putrequest(method, path, skip_host=True)
            if headers is None:
                headers = [('Host', self.host)]
                if method == 'POST':
                    headers += [('Origin', 'http://'+self.host), ('X-CSRF-Token', self.token)]
            raw = json.dumps(body).encode() if body is not None else None
            for name, value in headers:
                client.putheader(name, value)
            if raw is not None:
                client.putheader('Content-Type', 'application/json')
                client.putheader('Content-Length', str(len(raw)))
            client.endheaders(raw)
            r = client.getresponse()
            self.assertEqual(r.getheader('Cache-Control'), 'no-store')
            return r.status, json.loads(r.read() or b'null')
        finally:
            client.close()

    def ui_rev(self, key):
        return self.request('GET', '/api/tasks/'+key)[1]['ui_rev']

    def post(self, key, route, **fields):
        body = dict(request_id=str(uuid.uuid4()), expected_ui_rev=self.ui_rev(key), **fields)
        return self.request('POST', f'/api/parallel/tasks/{key}/{route}', body)

    def dump(self):
        db = store['connection'](self.path, True)
        try:
            return '\n'.join(db.iterdump())
        finally:
            db.close()

    def install(self):
        self.assertEqual(migrate['ensure_task_parallel'](self.path), 'applied')

    def test_without_003_new_routes_409_and_old_routes_unchanged(self):
        self.assertEqual(self.request('GET', '/api/parallel/capabilities'), (200, dict(task_parallel=False)))
        for path in ('/api/parallel/groups', '/api/parallel/tasks/child/scope', '/api/parallel/tasks/child/gate'):
            status, body = self.request('GET', path)
            self.assertEqual((status, body['code']), (409, 'task_parallel_unavailable'), path)
            self.assertIn('track migrate --task-parallel', body['message'])
        status, body = self.post('child', 'inputs', scope=dict(revision=0, touches=[]))
        self.assertEqual((status, body['code']), (409, 'task_parallel_unavailable'))
        status, body = self.request('GET', '/api/tasks')
        self.assertEqual((status, len(body['tasks'])), (200, 2))

    def test_u02_security_and_get_is_read_only(self):
        self.install()
        before = self.dump()
        for path in ('/api/parallel/capabilities', '/api/parallel/groups', '/api/parallel/tasks/child/scope',
                     '/api/parallel/tasks/child/gate'):
            self.assertEqual(self.request('GET', path)[0], 200, path)
        self.assertEqual(self.dump(), before)
        status, groups = self.request('GET', '/api/parallel/groups')
        self.assertEqual(groups['external_occupancy']['tracked'], False)
        self.assertEqual(sorted(groups['tasks']), ['base', 'child'])
        self.assertEqual(self.request('GET', '/api/parallel/groups?x=1')[0], 404)
        self.assertEqual(self.request('GET', '/api/parallel/nope')[0], 404)
        body = dict(request_id=str(uuid.uuid4()), expected_ui_rev=0, scope=dict(revision=0, touches=[]))
        path = '/api/parallel/tasks/child/inputs'
        good = [('Host', self.host), ('Origin', 'http://'+self.host), ('X-CSRF-Token', self.token)]
        for headers in ([('Host', 'evil:1')] + good[1:], good[:1] + good[2:], good[:2] + [('X-CSRF-Token', 'old')],
                        [good[0], ('Origin', 'http://evil'), good[2]]):
            self.assertEqual(self.request('POST', path, body, headers)[0], 403, headers)
        self.assertEqual(self.request('POST', path, dict(body, colour=1))[0], 400)
        self.assertEqual(self.dump(), before)

    def test_u01_inputs_round_trip_conflicts_and_edge_checks(self):
        self.install()
        status, body = self.post('child', 'inputs', scope=dict(revision=0, depends_known=True, touches=[], resources=[]))
        self.assertEqual(status, 200, body)
        self.assertEqual((body['scope']['complete'], body['scope']['revision']), (True, 1))
        status, scope = self.request('GET', '/api/parallel/tasks/child/scope')
        self.assertEqual((status, scope['revision'], scope['complete'], scope['ui_rev']), (200, 1, True, body['ui_rev']))
        stale = dict(request_id=str(uuid.uuid4()), expected_ui_rev=body['ui_rev'] - 1, scope=dict(revision=1, touches=None))
        status, out = self.request('POST', '/api/parallel/tasks/child/inputs', stale)
        self.assertEqual((status, out['code']), (409, 'revision'))
        status, out = self.post('child', 'inputs', scope=dict(revision=0, touches=None))
        self.assertEqual((status, out['code']), (409, 'scope_revision'))
        # PR-2 F-2: needs must be a written milestone kind and scope the parent's run.
        for edge in (dict(parent='base', needs='MERGD', scope='base-r1'), dict(parent='base', needs='MERGED', scope='typo')):
            status, out = self.post('child', 'inputs', scope=dict(revision=1, add_edges=[edge]))
            self.assertEqual((status, out['code'], out['field']), (422, 'scope_invalid', 'add_edges'), edge)
        db = track['connect'](self.path)
        with track['transaction'](db):  # a pending ready/<rev> wake, as refresh would have made
            store['enqueue_wake'](db, 'child', 'ready', str(db.execute("SELECT rev FROM task WHERE id='child'").fetchone()[0]), 100)
        db.close()
        status, out = self.post('child', 'inputs', scope=dict(revision=1, add_edges=[
            dict(parent='base', needs='MERGED', scope='base-r1')]))
        self.assertEqual((status, out['scope']['depends_on']), (200, ['base']))
        self.assertEqual(self.request('GET', '/api/tasks/child')[1]['state'], 'waiting')
        db = store['connection'](self.path, True)
        try:
            # The edit bumped child's rev to waiting: refresh in the same transaction made the old wake obsolete.
            self.assertEqual([r[0] for r in db.execute("SELECT delivery FROM wake WHERE task_id='child' AND reason='ready'")],
                             ['obsolete'])
        finally:
            db.close()

    def test_judge_manual_retry_and_gate_stays_cli_only(self):
        self.install()
        status, out = self.post('child', 'judge', harness='fake-offline', targets=['child'])
        self.assertEqual(status, 200, out)
        request = out['request']
        # No adapter is registered in the sandbox profile: queued as unavailable, no process started.
        self.assertEqual((request['status'], request['targets'], request['trigger_source']), ('unavailable', ['child'], 'ui'))
        self.assertEqual(self.request('GET', '/api/parallel/requests/'+request['request_id'])[1]['request_id'],
                         request['request_id'])
        status, retried = self.post('child', 'retry', judge_request=request['request_id'])
        self.assertEqual((status, retried['request']['attempt']), (200, 2), retried)
        status, out = self.post('child', 'manual', peers=[], verdict='must_serial', reasons=['serial_policy'])
        self.assertEqual(status, 200, out)
        status, groups = self.request('GET', '/api/parallel/groups')
        self.assertEqual(groups['tasks']['child']['manual']['verdict'], 'must_serial')
        # The sandbox profile has no spec_delivery block: spec-ready is refused, nothing changes.
        rev = self.request('GET', '/api/tasks/child')[1]['ui_rev']
        status, out = self.post('child', 'spec-ready', expect_rev=1)
        self.assertEqual((status, out['code']), (409, 'final_source_unavailable'))
        self.assertEqual(self.request('GET', '/api/tasks/child')[1]['ui_rev'], rev)
        status, out = self.post('child', 'gate-resolve', challenge='x', decision='approve', owner_ref='x')
        self.assertEqual((status, out['code']), (409, 'owner_cli_only'))
        self.assertEqual(self.request('GET', '/api/parallel/tasks/child/gate')[1]['gate'], None)

    def test_spec_ready_over_http_hands_off_to_dev(self):
        """Main flow of POST spec-ready: a verified spec completion (auto ready off) is handed to dev by the UI."""
        self.install()
        work = self.path.parent/'work'
        (work/'specs').mkdir(parents=True)
        tp = {'spec_auto_ready': False, 'spec_delivery': {'work_roots': {'main': str(work)},
              'path_template': 'specs/{slug}.md', 'protected_targets': ['repo-main']}}
        profile = self.path.parent/'local.json'
        profile.write_text(json.dumps({'task_parallel': tp}))
        profile.chmod(0o600)
        patched = mock.patch.dict(paths['profile'], {'task_parallel': tp})  # the in-process server reads it per call
        patched.start()
        self.addCleanup(patched.stop)
        env = dict(os.environ, GG_TRACKING_PROFILE=str(profile))
        def cli(*args, stdin=None):
            r = subprocess.run([str(BIN/'track'), '--db', str(self.path), *args], input=stdin, capture_output=True,
                               text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            return json.loads(r.stdout) if r.stdout.strip() else None
        db = track['connect'](self.path)
        db.execute("""INSERT INTO task(id,project,title,state,segment,driver,run_id,next_action,last_action,last_at,check_at)
            VALUES ('s1','demo','合成規格任務','ready','spec','dispatcher','r0','派規格段','fixture',100,100)""")
        db.close()
        cli('dispatch', '--task', 's1', '--expect-rev', '1', '--request', 's1-run1')
        cli('receipt', '--task', 's1', '--expect-rev', '2', '--request', 's1-run1', '--term', 'term1', '--session', 'sess1')
        (work/'specs'/'s1.md').write_text('synthetic spec\n\nnext-actions: code, test, local-commit\ntargets: repo-a\n')
        report = cli('spec', 'report', '--task', 's1', '--run', 's1-run1', '--term', 'term1', '--session', 'sess1',
                     '--event-id', 'e1', stdin='Spec written.\n\nPLAN s1\n')
        self.assertEqual(report['status'], 'verified', report)  # auto ready is off: still in the spec run
        before = self.request('GET', '/api/tasks/s1')[1]
        self.assertEqual((before['state'], before['segment']), ('running', 'spec'))
        rev = cli('show', '--task', 's1')['rev']
        body = dict(request_id=str(uuid.uuid4()), expected_ui_rev=before['ui_rev'], expect_rev=rev)
        status, out = self.request('POST', '/api/parallel/tasks/s1/spec-ready', body)
        self.assertEqual(status, 200, out)
        self.assertEqual((out['id'], out['state'], out['segment'], out['rev'], out['ui_rev'], out['gate']),
                         ('s1', 'ready', 'dev', rev + 1, before['ui_rev'] + 2, None))  # hand-off +1, ui event +1
        db = store['connection'](self.path, True)
        try:
            kinds = [r[0] for r in db.execute("SELECT kind FROM event WHERE task_id='s1' ORDER BY rowid")]
            self.assertIn('spec_ready', kinds)
            self.assertEqual(db.execute("SELECT source,evidence_ref FROM event WHERE event_key=?",
                                        (body['request_id'],)).fetchall()[0][:], ('ui', 'spec-ready v1 ready'))
            self.assertEqual(db.execute("SELECT status,ready_rev FROM spec_delivery WHERE task_id='s1'").fetchall()[0][:],
                             ('ready', rev + 1))
            self.assertEqual([tuple(w) for w in db.execute(
                "SELECT reason,condition_key FROM wake WHERE task_id='s1' AND delivery='pending'")], [('ready', str(rev + 1))])
        finally:
            db.close()
        # Same request_id again: replayed from the event, no second hand-off.
        status, again = self.request('POST', '/api/parallel/tasks/s1/spec-ready', body)
        self.assertEqual((status, again['rev'], again['ui_rev']), (200, rev + 1, before['ui_rev'] + 2))

    def test_c01_show_and_event_source_keys_unchanged_without_flag(self):
        self.install()
        db = track['connect'](self.path)
        with track['transaction'](db):
            store['enqueue_wake'](db, 'child', 'ready', '1', 100)
        db.close()
        def run(tool, *args):
            return subprocess.run(
                [str(BIN/tool), '--db', str(self.path), *args],
                capture_output=True, text=True, env=dict(os.environ),
            )
        plain, flagged = run('track', 'show', '--task', 'child'), run('track', 'show', '--task', 'child', '--task-parallel')
        self.assertEqual((plain.returncode, flagged.returncode), (0, 0), plain.stderr + flagged.stderr)
        plain, flagged = json.loads(plain.stdout), json.loads(flagged.stdout)
        self.assertNotIn('task_parallel', plain)
        self.assertEqual(set(flagged) - set(plain), {'task_parallel'})
        summary = flagged['task_parallel']
        self.assertEqual((summary['listed'], summary['gate'], summary['external_occupancy']['tracked']), (True, None, False))
        self.assertEqual(sorted(summary['missing_fields']), ['depends_on', 'resources', 'touches'])
        plain, flagged = run('event-source', '--readonly'), run('event-source', '--readonly', '--task-parallel')
        self.assertEqual((plain.returncode, flagged.returncode), (0, 0), plain.stderr + flagged.stderr)
        plain, flagged = json.loads(plain.stdout), json.loads(flagged.stdout)
        self.assertEqual([set(r) for r in plain], [set(r) - {'task_parallel'} for r in flagged])
        self.assertNotIn('task_parallel', plain[0])
        self.assertEqual(flagged[0]['task_parallel']['listed'], True)
        self.assertEqual(run('event-source', '--task-parallel').returncode, 2)



class ParallelFrontEndTest(unittest.TestCase):
    """PR-7 (spec §10 U01 render part, U03 main flow): the static contract of the tab here; the browser
    walk-through (groups, gate, judge, retry, scope 409/422, 390/640 px, keyboard) is
    tests/ui/js/parallel_e2e.mjs against tests/ui/parallel_preview.py."""
    STATIC = Path(SERVER['UI'])/'static'

    def test_u01_markup_and_script_contract(self):
        html = (self.STATIC/'index.html').read_text(encoding='utf-8')
        nav_match = re.search(r'<nav aria-label="主要畫面">(.*?)</nav>', html)
        self.assertIsNotNone(nav_match)
        nav_buttons = re.findall(r'<button id="([^"]+)">([^<]+)</button>', nav_match.group(1))
        self.assertEqual(
            nav_buttons,
            [('navDashboard', '總覽'), ('navTrends', '趨勢報表'), ('navStudio', '實況'), ('navOffice', '辦公室'), ('list', '列表'), ('board', '看板')],
        )
        # PR-5a U5-7 + Slice 1: three groups split by two hairlines; 草稿 and disabled 魔導公會 are not tabs
        self.assertEqual(nav_match.group(1).count('<span class="nav-sep" aria-hidden="true"></span>'), 2)
        self.assertNotIn('navDrafts', html)
        self.assertNotIn('navParallel', html)
        self.assertNotIn('navRpg', html)
        self.assertNotIn('rpgCssLink', html)
        self.assertNotIn('魔導公會', html)
        self.assertNotIn('平行', nav_match.group(1))
        for anchor in ('<section id="parallelView" aria-labelledby="parallelTitle" hidden>',
                       '<section id="scopeEditor" aria-label="工作範圍" hidden>', '<button id="scopeTab" hidden>'):
            self.assertIn(anchor, html)
        js = (self.STATIC/'app.js').read_text(encoding='utf-8')
        block = js[js.index('// ---- 平行分頁'):]
        for name in ('showParallel()', 'renderGroups()', 'renderScopeEditor()', 'renderGate('):
            self.assertIn(name, block)
        self.assertNotIn('/api/parallel/capabilities', js)
        self.assertNotIn('navParallel', js)
        self.assertIn("if(v==='parallel'){router.navigate({view:'studio'},{replace:true});return}", js)
        for banned in ('innerHTML', 'insertAdjacentHTML', 'gate-resolve', 'challenge', 'https://', 'http://127'):
            self.assertNotIn(banned, block)
        for word in ('協調者', '擁有者', '派工者'):
            self.assertNotIn(word, block)
        # A refused scope save focuses the add-row input or the legend, never the fieldset's first input (a radio).
        save = block[block.index('async function renderScopeSave'):block.index('const dict=')]
        self.assertNotRegex(save, r'''data-field="'\+[^;]*"\] input''')
        for call in ('focusScopeField(empty[0])', "focusScopeField(['depends_known','remove_edges'].includes(st.error.field)?'add_edges':st.error.field)",
                     "querySelector('.padd input')", "fs.querySelector('legend'):box.querySelector('form>.perr')", 'target.tabIndex=-1',
                     'CSS.escape(field)'):
            self.assertIn(call, save)
        self.assertNotIn('footer', save[save.index('function focusScopeField'):])  # never the save button
        css = (self.STATIC/'app.css').read_text(encoding='utf-8')
        self.assertIn('#scopeEditor legend:focus,#scopeEditor .perr:focus{outline:2px solid var(--focus);outline-offset:2px}', css)

    def test_preview_data_covers_the_main_cases(self):
        import parallel_preview
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        preview = parallel_preview.Preview(parallel_preview.seed(folder.name)).start()
        self.addCleanup(preview.stop)
        self.port, self.host = preview.server.server_port, f'127.0.0.1:{preview.server.server_port}'
        self.assertEqual(self.request('GET', '/api/parallel/capabilities'), (200, dict(task_parallel=True)))
        groups = self.request('GET', '/api/parallel/groups')[1]
        self.assertEqual([g['members'] for g in groups['groups']], [['demo-ui', 'demo-docs']])
        codes = {b['task_id']: [r['code'] for r in b['reasons']] for b in groups['blocked']}
        self.assertEqual(codes, {'demo-suite': ['judged_serial', 'resource'], 'demo-api': ['overlap'],
                                 'demo-spec': ['gate'], 'demo-next': ['unmet_dependency']})
        self.assertEqual([u['task_id'] for u in groups['unknown']], ['demo-new'])
        self.assertFalse(groups['external_occupancy']['tracked'])
        gate = self.request('GET', '/api/parallel/tasks/demo-spec/gate')[1]['gate']
        self.assertEqual((gate['wait_for'], 'challenge' in gate), ('owner', False))
        plain = tempfile.TemporaryDirectory()
        self.addCleanup(plain.cleanup)
        bare = parallel_preview.Preview(parallel_preview.seed(plain.name, install=False)).start()
        self.addCleanup(bare.stop)
        self.port, self.host = bare.server.server_port, f'127.0.0.1:{bare.server.server_port}'
        self.assertEqual(self.request('GET', '/api/parallel/capabilities'), (200, dict(task_parallel=False)))

    request = ParallelApiTest.request


if __name__ == '__main__':
    unittest.main()
