"""Tests for dynamic pipeline blueprints (pipelines.py), /api/pipelines CRUD/CSRF/idempotency,
external edit SSE propagation, custom stage task-state transitions, and CLI subcommands.
"""
import copy
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid

from ttenv import FIXTURES, SRC, load
from tt import model_config
from tt.ops import pipelines_view
from tt.ui import events as events_mod, pipelines as pipelines_mod, projects as projects_mod
import ui_synth

SERVER = load('server')
EVENTS = vars(events_mod)
PROJECTS = vars(projects_mod)
MIGRATE = load('migrate')


def _make_custom_blueprint(pid='design-lab', name='設計研發工坊', stage_count=4):
    templates = [
        dict(key='discover', label='探索訪談', short_label='探索', room='exec_suite', staffing='singleton',
             state_hint='running', shelf_label='待探索貨架', short_shelf_label='待探索', keywords=['探索', '訪談']),
        dict(key='wireframe', label='線框原型', short_label='原型', room='multi_desk', staffing='per_project',
             state_hint='running', shelf_label='待原型貨架', short_shelf_label='待原型', keywords=['原型', '線框']),
        dict(key='prototype', label='互動實作', short_label='實作', room='studio_lab', staffing='per_project',
             state_hint='running', shelf_label='待實作貨架', short_shelf_label='待實作', keywords=['互動', '實作']),
        dict(key='critique', label='設計評圖', short_label='評圖', room='review_gallery', staffing='singleton',
             state_hint='review', shelf_label='待評圖貨架', short_shelf_label='待評圖', keywords=['評圖', '審稿']),
        dict(key='handoff', label='交付切圖', short_label='切圖', room='studio_lab', staffing='singleton',
             state_hint='running', shelf_label='待切圖貨架', short_shelf_label='待切圖', keywords=['切圖']),
        dict(key='qa_check', label='品質驗證', short_label='驗證', room='studio_lab', staffing='singleton',
             state_hint='running', shelf_label='待驗證貨架', short_shelf_label='待驗證', keywords=['驗證']),
        dict(key='stage_ops', label='上線整備', short_label='整備', room='studio_lab', staffing='singleton',
             state_hint='running', shelf_label='待整備貨架', short_shelf_label='待整備', keywords=['整備']),
    ]
    terminal = dict(key='ship', label='定案發布', short_label='發布', room='publish_gate', staffing='terminal',
                    state_hint='closed', shelf_label='', short_shelf_label='', keywords=[])
    work = templates[:stage_count - 1]
    return dict(
        id=pid,
        name=name,
        theme='factory',
        sensing=dict(worktree_roles=False, pr_ci=False),
        fast_tracks=[],
        stages=[*work, terminal],
    )


class PipelinesApiTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-pipelines-test-')
        self.addCleanup(self.folder.cleanup)
        self.db_path = ui_synth.new_db(self.folder.name, name='tasks.sqlite3', migrated=True)
        PROJECTS['apply_004'](self.db_path)
        MIGRATE['ensure_req_groups'](self.db_path)
        self.hub_path = Path(self.folder.name) / 'hub.sqlite3'
        self.pipe_path = Path(self.folder.name) / 'pipelines.json'
        self.now = int(time.time())

        db = sqlite3.connect(self.db_path)
        ui_synth.add_task(
            db, 'vid-1', 'video', 'running', self.now,
            title='剪輯開場片段', priority=1, segment='dev', runner='active',
            handoff_ref='complexity=C1|stage=draft|live_stage=produce',
        )
        db.commit()
        db.close()

    def _start_server(self, tick=0.05):
        srv = SERVER['bind']()
        srv.database = str(self.db_path)
        srv.hub_db = str(self.hub_path)
        srv.pipelines_path = str(self.pipe_path)
        srv.csrf = 'csrf-' + uuid.uuid4().hex
        srv.catalog_path = str(FIXTURES / 'catalog.sample.json')
        srv.stop_event = threading.Event()
        srv.events_hub = EVENTS['Hub'](
            srv.database, srv.stop_event, tick=tick,
            hub_db=srv.hub_db, pipelines_path=srv.pipelines_path,
        ).start()
        SERVER['live'](srv)
        threading.Thread(target=srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.addCleanup(SERVER['stop_live'], srv)
        return srv

    def _call(self, srv, method, path, body=None, csrf=False, host_override=None, origin_override=None, csrf_override=None):
        host = host_override or f'127.0.0.1:{srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({
                'Origin': origin_override if origin_override is not None else 'http://' + host,
                'X-CSRF-Token': csrf_override if csrf_override is not None else srv.csrf,
                'Content-Type': 'application/json',
            })
        elif body is not None:
            headers['Content-Type'] = 'application/json'
        conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=10)
        try:
            conn.request(method, path, None if body is None else json.dumps(body), headers)
            resp = conn.getresponse()
            raw = resp.read()
            ctype = resp.getheader('Content-Type', '')
            parsed = json.loads(raw) if raw and ctype.startswith('application/json') else raw
            return resp.status, dict(resp.getheaders()), parsed
        finally:
            conn.close()

    def test_builtin_presets_and_default_load(self):
        snap = pipelines_mod.load_pipelines(self.pipe_path)
        self.assertTrue(snap['ok'])
        self.assertEqual(snap['version'], 1)
        self.assertEqual(snap['default_pipeline'], 'software-factory')
        self.assertEqual(snap['project_bindings'], {})

        by_id = {p['id']: p for p in snap['pipelines']}
        self.assertEqual(list(by_id.keys()), ['software-factory', 'content-studio', 'ops-desk'])

        # 1) software-factory (7 stages including 01 總指揮派工 and 06 SRE 部署)
        sw = by_id['software-factory']
        self.assertTrue(sw['builtin'])
        self.assertEqual(sw['name'], '軟體工程產線')
        self.assertEqual(sw['sensing'], dict(worktree_roles=True, pr_ci=True))
        self.assertEqual(sw['fast_tracks'], ['C0', 'C1'])
        self.assertEqual([s['key'] for s in sw['stages']], ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done'])
        self.assertEqual(
            [s['room'] for s in sw['stages']],
            ['exec_suite', 'exec_suite', 'multi_desk', 'studio_lab', 'review_gallery', 'studio_lab', 'publish_gate'],
        )
        self.assertEqual(
            [s['staffing'] for s in sw['stages']],
            ['singleton', 'singleton', 'per_project', 'singleton', 'singleton', 'singleton', 'terminal'],
        )
        disp = sw['stages'][0]
        self.assertEqual(disp['label'], '總指揮派工')
        self.assertEqual(disp['short_label'], '派工')
        self.assertEqual(disp['state_hint'], 'running')
        self.assertEqual(disp['shelf_label'], '待派工貨架')
        self.assertEqual(disp['short_shelf_label'], '待派工')
        for kw in ('派工', '受理', '分流', '分派', 'dispatch', 'triage', 'assign'):
            self.assertIn(kw, disp['keywords'])
        dep = sw['stages'][5]
        self.assertEqual(dep['label'], 'SRE 部署')
        self.assertEqual(dep['short_label'], '部署')
        self.assertEqual(dep['shelf_label'], '待部署貨架')
        self.assertEqual(dep['short_shelf_label'], '待部署')
        self.assertIn('deploy', dep['keywords'])
        self.assertIn('sre', dep['keywords'])
        self.assertEqual(snap['dispatcher_name'], '')
        self.assertEqual(snap['dispatcher_label'], '總指揮')

        # 2) content-studio (5 stages, dual per_project)
        cs = by_id['content-studio']
        self.assertTrue(cs['builtin'])
        self.assertEqual(cs['name'], '內容影音工作坊')
        self.assertEqual(cs['sensing'], dict(worktree_roles=False, pr_ci=False))
        self.assertEqual([s['key'] for s in cs['stages']], ['research', 'draft', 'produce', 'approve', 'publish'])
        self.assertEqual([s['staffing'] for s in cs['stages']], ['singleton', 'per_project', 'per_project', 'singleton', 'terminal'])

        # 3) ops-desk (3 stages)
        op = by_id['ops-desk']
        self.assertTrue(op['builtin'])
        self.assertEqual(op['name'], '輕量營運作業流')
        self.assertEqual([s['key'] for s in op['stages']], ['intake', 'execute', 'done'])
        self.assertEqual([s['staffing'] for s in op['stages']], ['singleton', 'per_project', 'terminal'])

        # Every built-in preset passes validate_blueprint cleanly
        for preset in snap['pipelines']:
            ok, errs = pipelines_mod.validate_blueprint(preset)
            self.assertTrue(ok, f'{preset["id"]} failed validation: {errs}')

    def test_external_default_bindings_and_stage_lists_match_cli_ui_and_resolver(self):
        flows = [_make_custom_blueprint(f'flow-{n}', stage_count=n) for n in (3, 7, 8)]
        invalid = _make_custom_blueprint('short', stage_count=2)
        self.pipe_path.write_text(json.dumps({
            'version': 1, 'default_pipeline': ' FLOW-8 ', 'pipelines': [*flows, invalid],
            'project_bindings': {'shortapp': 'flow-3', 'longapp': 'flow-7', 'core': 'software-factory',
                                 'bad': 'short', 'missing': 'other'},
        }), encoding='utf-8')
        ui = pipelines_mod.load_pipelines(self.pipe_path)
        cli = pipelines_view.load_pipelines_config(self.pipe_path)
        self.assertEqual(ui['default_pipeline'], 'flow-8')
        self.assertEqual(cli['default_pipeline'], ui['default_pipeline'])
        self.assertEqual(ui['project_bindings'], {'shortapp': 'flow-3', 'longapp': 'flow-7', 'core': 'software-factory'})
        self.assertEqual(cli['project_bindings'], ui['project_bindings'])
        self.assertNotIn('short', [p['id'] for p in cli['pipelines']])
        for project, pid, count, bound in [('shortapp', 'flow-3', 3, True), ('longapp', 'flow-7', 7, True),
                                           ('core', 'software-factory', 7, True), ('bad', 'flow-8', 8, False),
                                           ('unknown', 'flow-8', 8, False)]:
            selected, matched = model_config.select_pipeline(cli, project)
            self.assertEqual((selected['id'], matched), (pid, bound))
            blueprint, _ = model_config.select_pipeline(ui, project)
            self.assertEqual(blueprint['stages'], selected['stages'])
            self.assertEqual(len(selected['stage_keys']), count)
            self.assertEqual(selected['active_stages'], selected['stage_keys'][:-1])
            for key in selected['stage_keys']:
                result = model_config.resolve_effective_model_config(
                    model_config.default_model_config(), pipelines=ui, project=project, stage_key=key)
                self.assertEqual((result['pipeline_id'], result['stage_key']), (pid, key))
                self.assertEqual(result['dispatchable'], key in selected['active_stages'])
                self.assertEqual(result['diagnostics'], [])
        self.assertEqual(model_config.select_pipeline(ui, 'alias', 'shortapp')[0]['id'], 'flow-3')
        state = pipelines_mod.mutate_pipelines(self.pipe_path, {
            'action': 'bind_project', 'project': 'newapp', 'pipeline_id': 'software-factory',
        })
        self.assertEqual(state['default_pipeline'], 'flow-8')
        self.assertEqual(state['project_bindings']['newapp'], 'software-factory')
        deleted = pipelines_mod.mutate_pipelines(self.pipe_path, {'action': 'delete_pipeline', 'id': 'flow-8'})
        self.assertEqual(deleted['default_pipeline'], 'software-factory')
        self.assertEqual(pipelines_view.load_pipelines_config(self.pipe_path)['default_pipeline'], 'software-factory')

    def test_invalid_pipeline_file_uses_same_baseline_and_warning(self):
        for invalid in ('{', '[]', '{"pipelines":{}}', '{"project_bindings":[]}'):
            self.pipe_path.write_text(invalid, encoding='utf-8')
            cli = pipelines_view.load_pipelines_config(self.pipe_path)
            ui = pipelines_mod.load_pipelines(self.pipe_path)
            self.assertTrue(cli['fallback'])
            self.assertFalse(cli['config_loaded'])
            self.assertEqual(cli['warning'], ui['warning'])
            self.assertEqual(cli['default_pipeline'], ui['default_pipeline'])
            self.assertEqual(ui['default_pipeline'], 'software-factory')
            self.assertEqual(self.pipe_path.read_text(encoding='utf-8'), invalid)

    def test_validate_blueprint_enforces_3_to_8_stages_and_strict_schema(self):
        # 3..8 stage valid blueprints all pass
        for n in (3, 4, 5, 6, 7, 8):
            bp = _make_custom_blueprint(pid=f'flow-{n}', name=f'{n} 站流', stage_count=n)
            ok, errs = pipelines_mod.validate_blueprint(bp)
            self.assertTrue(ok, f'{n}-stage should pass: {errs}')
            self.assertEqual(errs, [])

        # Office theme is accepted in whitelist
        office_bp = _make_custom_blueprint(pid='office-flow', stage_count=3)
        office_bp['theme'] = 'office'
        self.assertEqual(pipelines_mod.validate_blueprint(office_bp), (True, []))

        # Reject <3 or >8 stages
        bp2 = _make_custom_blueprint(stage_count=3)
        bp2['stages'] = [bp2['stages'][0], bp2['stages'][-1]]
        ok, errs = pipelines_mod.validate_blueprint(bp2)
        self.assertFalse(ok)
        self.assertTrue(any('3' in e and '8' in e for e in errs))

        bp9 = _make_custom_blueprint(stage_count=8)
        extra = copy.deepcopy(bp9['stages'][0])
        extra['key'] = 'extra_stage'
        bp9['stages'].insert(1, extra)
        ok9, errs9 = pipelines_mod.validate_blueprint(bp9)
        self.assertFalse(ok9)
        self.assertTrue(any('3' in e and '8' in e for e in errs9))

        # Reject invalid id, reserved id, invalid theme, duplicate stage key, bad room/staffing/state_hint
        bad_secret = 'sk-' + 'q' * 16
        cases = [
            ('UPPER_ID', lambda b: b.__setitem__('id', 'UPPER_ID')),
            ('reserved_id', lambda b: b.__setitem__('id', 'default')),
            ('empty_name', lambda b: b.__setitem__('name', '   ')),
            ('bad_theme', lambda b: b.__setitem__('theme', 'neon')),
            ('dup_stage_key', lambda b: b['stages'][1].__setitem__('key', b['stages'][0]['key'])),
            ('bad_stage_key', lambda b: b['stages'][0].__setitem__('key', 'Bad Key!')),
            ('bad_room', lambda b: b['stages'][0].__setitem__('room', 'kitchen')),
            ('bad_staffing', lambda b: b['stages'][0].__setitem__('staffing', 'swarm')),
            ('bad_state_hint', lambda b: b['stages'][0].__setitem__('state_hint', 'draft')),
            ('last_not_terminal', lambda b: b['stages'][-1].__setitem__('staffing', 'singleton')),
            ('early_terminal', lambda b: b['stages'][1].__setitem__('staffing', 'terminal')),
            ('weight_too_low', lambda b: b['stages'][0].__setitem__('weight', 0.5)),
            ('weight_too_high', lambda b: b['stages'][0].__setitem__('weight', 3.0)),
            ('weight_bool', lambda b: b['stages'][0].__setitem__('weight', True)),
            ('sensing_non_bool', lambda b: b.__setitem__('sensing', {'pr_ci': 'yes'})),
            ('sensitive_secret', lambda b: b.__setitem__('name', f'產線 {bad_secret}')),
        ]
        for label, mutator in cases:
            bp = _make_custom_blueprint(stage_count=4)
            mutator(bp)
            ok, errs = pipelines_mod.validate_blueprint(bp)
            self.assertFalse(ok, f'case {label} should fail validation')
            self.assertTrue(len(errs) >= 1, f'case {label} should return error message')

    def test_http_api_security_crud_idempotency_protection_and_permissions(self):
        srv = self._start_server()

        # GET /api/pipelines returns presets
        st, _, snap = self._call(srv, 'GET', '/api/pipelines')
        self.assertEqual(st, 200)
        self.assertEqual([p['id'] for p in snap['pipelines']], ['software-factory', 'content-studio', 'ops-desk'])

        custom = _make_custom_blueprint(pid='design-ops', name='設計作業工坊', stage_count=4)
        req_id = str(uuid.uuid4())
        body = dict(action='upsert_pipeline', pipeline=custom, request_id=req_id)

        # Security gates: CSRF, Host, Origin, query string
        self.assertEqual(self._call(srv, 'POST', '/api/pipelines', body, csrf=False)[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/pipelines', body, csrf=True, csrf_override='wrong')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/pipelines', body, csrf=True, host_override='evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'POST', '/api/pipelines', body, csrf=True, origin_override='http://evil.test')[0], 403)
        self.assertEqual(self._call(srv, 'GET', '/api/pipelines?x=1')[0], 404)

        # Upsert custom pipeline -> 200, writes atomic 0600 file
        st_up, _, up = self._call(srv, 'POST', '/api/pipelines', body, csrf=True)
        self.assertEqual(st_up, 200)
        self.assertIn('design-ops', [p['id'] for p in up['pipelines']])
        self.assertTrue(self.pipe_path.is_file())
        self.assertEqual(stat.S_IMODE(self.pipe_path.stat().st_mode), 0o600)

        # Idempotent replay with same request_id
        st_rep, _, rep = self._call(srv, 'POST', '/api/pipelines', body, csrf=True)
        self.assertEqual(st_rep, 200)
        self.assertTrue(rep.get('replayed'))

        # Reusing request_id with altered payload -> 409 request_reused
        altered = dict(body, pipeline={**custom, 'name': '篡改名稱'})
        st_col, _, col = self._call(srv, 'POST', '/api/pipelines', altered, csrf=True)
        self.assertEqual(st_col, 409)
        self.assertEqual(col['code'], 'request_reused')

        # Forbid mutating software-factory golden baseline
        sw_clone = copy.deepcopy(pipelines_mod.BUILTIN_PIPELINES[0])
        sw_clone['name'] = '覆寫基線'
        st_sw, _, sw_err = self._call(
            srv, 'POST', '/api/pipelines',
            dict(action='upsert_pipeline', pipeline=sw_clone, request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_sw, 409)
        self.assertEqual(sw_err['code'], 'protected_pipeline')

        # Forbid deleting built-in presets
        for bid in ('software-factory', 'content-studio', 'ops-desk'):
            st_del_b, _, err_b = self._call(
                srv, 'POST', '/api/pipelines',
                dict(action='delete_pipeline', id=bid, request_id=str(uuid.uuid4())),
                csrf=True,
            )
            self.assertEqual(st_del_b, 409)
            self.assertEqual(err_b['code'], 'protected_pipeline')

        # Bind projects to custom & preset, reject unknown pipeline / reserved project
        st_b1, _, b1 = self._call(
            srv, 'POST', '/api/pipelines',
            dict(action='bind_project', project='video', pipeline_id='design-ops', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_b1, 200)
        self.assertEqual(b1['project_bindings']['video'], 'design-ops')

        st_b2, _, b2 = self._call(
            srv, 'POST', '/api/pipelines',
            dict(action='bind_project', project='podcast', pipeline_id='content-studio', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_b2, 200)
        self.assertEqual(b2['project_bindings'], {'podcast': 'content-studio', 'video': 'design-ops'})

        self.assertEqual(
            self._call(srv, 'POST', '/api/pipelines', dict(action='bind_project', project='video', pipeline_id='ghost'), csrf=True)[0],
            404,
        )
        self.assertEqual(
            self._call(srv, 'POST', '/api/pipelines', dict(action='bind_project', project='all', pipeline_id='ops-desk'), csrf=True)[0],
            400,
        )

        # Delete custom pipeline -> automatically resets 'video' binding back to default while preserving 'podcast'
        st_del, _, after_del = self._call(
            srv, 'POST', '/api/pipelines',
            dict(action='delete_pipeline', id='design-ops', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_del, 200)
        self.assertNotIn('design-ops', [p['id'] for p in after_del['pipelines']])
        self.assertNotIn('video', after_del['project_bindings'])
        self.assertEqual(after_del['project_bindings'].get('podcast'), 'content-studio')

        # Unbind 'podcast' back to default via null / '' / 'software-factory'
        st_un, _, after_un = self._call(
            srv, 'POST', '/api/pipelines',
            dict(action='bind_project', project='podcast', pipeline_id=None, request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st_un, 200)
        self.assertEqual(after_un['project_bindings'], {})

    def test_watcher_pushes_sse_on_external_pipelines_json_edit_and_post_poke(self):
        srv = self._start_server(tick=0.05)
        host = f'127.0.0.1:{srv.server_port}'
        sse_conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=5)
        self.addCleanup(sse_conn.close)
        sse_conn.request('GET', '/api/events', headers={'Host': host})
        resp = sse_conn.getresponse()
        self.assertEqual(resp.status, 200)

        # Read initial retry + hello block
        while True:
            line = resp.readline().decode('utf-8')
            if line in ('\n', '\r\n'):
                break

        def read_changed():
            ev_name = None
            data_line = None
            while True:
                line = resp.readline().decode('utf-8')
                if line.startswith('event:'):
                    ev_name = line.split(':', 1)[1].strip()
                elif line.startswith('data:'):
                    data_line = line.split(':', 1)[1].strip()
                elif line in ('\n', '\r\n') and ev_name == 'changed':
                    return time.monotonic(), json.loads(data_line)

        # 1) External skill edit directly to pipelines.json triggers SSE within < 0.5s!
        t0 = time.monotonic()
        ext_bp = _make_custom_blueprint(pid='ext-skill-flow', name='外部訪談產線', stage_count=3)
        pipelines_mod.mutate_pipelines(self.pipe_path, dict(action='upsert_pipeline', pipeline=ext_bp))
        t1, payload1 = read_changed()
        self.assertLess(t1 - t0, 0.5, f'external pipelines.json SSE took {t1 - t0:.3f}s')
        self.assertIn('|pipe:', payload1['rev'])

        # 2) HTTP POST /api/pipelines pokes SSE immediately!
        t2 = time.monotonic()
        st, _, _ = self._call(
            srv, 'POST', '/api/pipelines',
            dict(action='bind_project', project='video', pipeline_id='ext-skill-flow', request_id=str(uuid.uuid4())),
            csrf=True,
        )
        self.assertEqual(st, 200)
        t3, payload2 = read_changed()
        self.assertLess(t3 - t2, 0.35, f'POST /api/pipelines SSE poke took {t3 - t2:.3f}s')
        self.assertNotEqual(payload2['rev'], payload1['rev'])

    def test_task_state_custom_stage_segment_check_matrix(self):
        srv = self._start_server()
        cases = [
            ('research', 'running', 'spec'),
            ('intake', 'running', 'spec'),
            ('brief', 'running', 'spec'),
            ('draft', 'running', 'dev'),
            ('produce', 'running', 'dev'),
            ('execute', 'running', 'dev'),
            ('approve', 'running', 'ship'),
            ('audit', 'running', 'ship'),
            ('deploy', 'running', 'ship'),
            ('draft', 'review', 'ship'),
        ]
        for custom_stage, new_state, want_segment in cases:
            with self.subTest(stage=custom_stage, state=new_state):
                st, _, res = self._call(
                    srv, 'POST', '/api/studio/task-state',
                    dict(task_id='vid-1', state=new_state, stage=custom_stage, request_id=str(uuid.uuid4())),
                    csrf=True,
                )
                self.assertEqual(st, 200)
                self.assertEqual(res['stage'], custom_stage)
                self.assertEqual(res['segment'], want_segment)
                row = self._call(srv, 'GET', '/api/tasks/vid-1')[2]
                self.assertEqual(row['stage'], custom_stage)
                self.assertEqual(row['segment'], want_segment)
                self.assertEqual(row['live_stage'], '')

    def test_cli_list_validate_and_apply_bind(self):
        env = dict(os.environ)
        env['PYTHONPATH'] = str(SRC)
        env['TT_PIPELINES_PATH'] = str(self.pipe_path)

        # 1) list
        p_list = subprocess.run(
            [sys.executable, '-m', 'tt.ui.pipelines', 'list', '--path', str(self.pipe_path)],
            capture_output=True, text=True, env=env, timeout=10,
        )
        self.assertEqual(p_list.returncode, 0, p_list.stderr)
        listed = json.loads(p_list.stdout)
        self.assertEqual([p['id'] for p in listed['pipelines']], ['software-factory', 'content-studio', 'ops-desk'])

        # 2) validate valid & invalid JSON files
        valid_file = Path(self.folder.name) / 'valid.json'
        valid_bp = _make_custom_blueprint(pid='cli-studio', name='命令列產線', stage_count=6)
        valid_file.write_text(json.dumps(valid_bp, ensure_ascii=False), encoding='utf-8')
        p_ok = subprocess.run(
            [sys.executable, '-m', 'tt.ui.pipelines', 'validate', str(valid_file)],
            capture_output=True, text=True, env=env, timeout=10,
        )
        self.assertEqual(p_ok.returncode, 0, p_ok.stdout + p_ok.stderr)
        val_out = json.loads(p_ok.stdout)
        self.assertTrue(val_out['ok'])
        self.assertEqual(val_out['stage_count'], 6)

        bad_file = Path(self.folder.name) / 'bad.json'
        bad_bp = copy.deepcopy(valid_bp)
        bad_bp['stages'] = bad_bp['stages'][:2]  # only 2 stages -> invalid!
        bad_file.write_text(json.dumps(bad_bp, ensure_ascii=False), encoding='utf-8')
        p_bad = subprocess.run(
            [sys.executable, '-m', 'tt.ui.pipelines', 'validate', str(bad_file)],
            capture_output=True, text=True, env=env, timeout=10,
        )
        self.assertEqual(p_bad.returncode, 1)
        bad_out = json.loads(p_bad.stdout)
        self.assertFalse(bad_out['ok'])
        self.assertTrue(len(bad_out['errors']) >= 1)

        # 3) apply with --bind
        p_apply = subprocess.run(
            [
                sys.executable, '-m', 'tt.ui.pipelines', 'apply', str(valid_file),
                '--bind', 'video,design_team',
                '--path', str(self.pipe_path),
            ],
            capture_output=True, text=True, env=env, timeout=10,
        )
        self.assertEqual(p_apply.returncode, 0, p_apply.stderr)
        app_out = json.loads(p_apply.stdout)
        self.assertEqual(app_out['applied_id'], 'cli-studio')
        self.assertEqual(app_out['bound_projects'], ['video', 'design_team'])
        self.assertEqual(app_out['project_bindings'], {'design_team': 'cli-studio', 'video': 'cli-studio'})
        self.assertEqual(stat.S_IMODE(self.pipe_path.stat().st_mode), 0o600)

    def test_cli_sync_pipelines_validate_3_to_8_stage_boundaries(self):
        env = dict(os.environ)
        env['PYTHONPATH'] = str(SRC)
        env['TT_PIPELINES_PATH'] = str(self.pipe_path)
        env['TT_TEST_SANDBOX'] = '1'
        bin_tt = SRC.parent / 'bin' / 'tt'

        for n in (7, 8):
            bp_file = Path(self.folder.name) / f'valid-{n}.json'
            bp = _make_custom_blueprint(pid=f'custom-{n}stage', name=f'{n} 站自訂流程', stage_count=n)
            bp_file.write_text(json.dumps(bp, ensure_ascii=False), encoding='utf-8')
            proc = subprocess.run(
                [sys.executable, str(bin_tt), 'sync', 'pipelines', 'validate', str(bp_file)],
                capture_output=True, text=True, env=env, timeout=10, check=False,
            )
            self.assertEqual(proc.returncode, 0, f'{n}-stage should pass: {proc.stdout}{proc.stderr}')
            out = json.loads(proc.stdout)
            self.assertTrue(out['ok'])
            self.assertEqual(out['stage_count'], n)

        bp2 = _make_custom_blueprint(pid='too-short', name='兩站流程', stage_count=3)
        bp2['stages'] = [bp2['stages'][0], bp2['stages'][-1]]
        bp9 = _make_custom_blueprint(pid='too-long', name='九站流程', stage_count=8)
        extra = copy.deepcopy(bp9['stages'][0])
        extra['key'] = 'extra_stage'
        bp9['stages'].insert(1, extra)
        for label, bad_bp in (('2-stage', bp2), ('9-stage', bp9)):
            bad_file = Path(self.folder.name) / f'invalid-{label}.json'
            bad_file.write_text(json.dumps(bad_bp, ensure_ascii=False), encoding='utf-8')
            proc = subprocess.run(
                [sys.executable, str(bin_tt), 'sync', 'pipelines', 'validate', str(bad_file)],
                capture_output=True, text=True, env=env, timeout=10, check=False,
            )
            self.assertEqual(proc.returncode, 1, f'{label} should fail: {proc.stdout}{proc.stderr}')
            out = json.loads(proc.stdout)
            self.assertFalse(out['ok'])
            self.assertTrue(any('3' in err and '8' in err for err in out['errors']), out['errors'])

    def test_dispatcher_identity_from_local_profile_and_fallback(self):
        from unittest.mock import patch

        # 1) Unset driver -> fallback ('', '總指揮')
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({}), ('', '總指揮'))
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({'driver': '   '}), ('', '總指揮'))

        # 2) Configured driver -> dynamic label
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({'driver': 'Nova'}), ('Nova', 'Nova 總指揮'))
        # Avoid duplicate suffix when driver already ends with 總指揮
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({'driver': '總指揮'}), ('總指揮', '總指揮'))
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({'driver': 'Nova 總指揮'}), ('Nova 總指揮', 'Nova 總指揮'))

        # 3) Secret or path-like driver falls back cleanly
        bad_tok = 'sk-' + 'k' * 16
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({'driver': bad_tok}), ('', '總指揮'))
        self.assertEqual(pipelines_mod.resolve_dispatcher_identity({'driver': '/var/tmp/driver'}), ('', '總指揮'))

        # 4) Live /api/pipelines reflects TT_PROFILE local config dynamically
        prof_path = Path(self.folder.name) / 'profile.json'
        prof_path.write_text(json.dumps({'driver': 'Nova'}), encoding='utf-8')
        prof_path.chmod(0o600)
        srv = self._start_server()
        with patch.dict(os.environ, {'TT_PROFILE': str(prof_path)}):
            st, _, body = self._call(srv, 'GET', '/api/pipelines')
        self.assertEqual(st, 200)
        self.assertEqual(body['dispatcher_name'], 'Nova')
        self.assertEqual(body['dispatcher_label'], 'Nova 總指揮')
        self.assertEqual(body['pipelines'][0]['stages'][0]['key'], 'dispatch')


if __name__ == '__main__':
    unittest.main()
