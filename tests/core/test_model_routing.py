"""§8 R series: claim-time snapshots, resends, previews, dispatch binding, segment advance and draft register."""
from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, load  # noqa: E402,F401

HERE = Path(__file__).resolve().parents[1]
core = load('track')
store = core['ui']
FIXTURE = FIXTURES/'catalog.sample.json'


def epoch(text):
    return int(dt.datetime.fromisoformat(text).timestamp())


T0 = epoch('2026-12-06T18:00:00+08:00')
T_AFTER = epoch('2099-01-01T00:00:00+08:00')


class RoutingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root/'tasks.db'
        self.db = core['connect'](self.path)
        self.addCleanup(self.db.close)
        self.watch = self.root/'watch'
        (self.watch/'ledger').mkdir(parents=True)
        (self.watch/'events').mkdir()
        (self.watch/'ledger/dispatch.jsonl').touch()
        self.catalog = self.root/'catalog.json'
        self.catalog.write_bytes(FIXTURE.read_bytes())
        os.chmod(self.catalog, 0o600)
        self.missing = self.root/'absent.json'
        self.clock = T0

    # ---- helpers -------------------------------------------------------
    def tick(self):
        self.clock += 1
        return self.clock

    def mut(self, key, action, data, source='ui', now=None, catalog=None):
        db = store['connection'](self.path)
        try:
            db.execute('BEGIN IMMEDIATE')
            data = dict(data, request_id=str(uuid.uuid4()))
            if key and source == 'ui':
                data['expected_ui_rev'] = db.execute('SELECT ui_rev FROM task WHERE id=?', (key,)).fetchone()[0]
            result = store['mutate'](db, key, action, data, source, now or self.tick(), catalog_path=catalog or self.catalog)
            db.commit()
            return result
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def claim(self, route=True, now=None, catalog=None, readonly=False):
        with core['transaction'](self.db):
            return core['claim'](self.db, now or self.tick(), route=route, catalog=str(catalog or self.catalog), readonly=readonly)

    def drafts(self, *projects, routes=None, catalog=None):
        """create → draft/save → draft/ready for each project; returns keys."""
        keys = []
        for project in projects:
            data = dict(project=project, title='模型路由')
            if routes is not None:
                data['routes'] = routes
            key = self.mut(None, 'create', data, catalog=catalog)['id']
            d = self.mut(key, 'draft/save', dict(body=store['TEMPLATE']+'虛構規格內容。\n'))
            self.mut(key, 'draft/ready', dict(draft_rev=d['draft_rev'], body_hash=d['body_hash']))
            keys.append(key)
        return keys

    def registered(self, *projects, routes=None, catalog=None):
        keys = self.drafts(*projects, routes=routes, catalog=catalog)
        rows = self.claim(route=False)
        self.assertTrue({k for k in keys} <= {r['task'] for r in rows if r['reason'] == 'DRAFT_READY'})
        for key in keys:
            self.mut(key, 'draft/ack', dict(version=1), source='track-ui')
            self.mut(key, 'draft/register', dict(version=1), source='track-ui')
        return keys if len(keys) > 1 else keys[0]

    def command(self, *args, now=None):
        a = core['parser']().parse_args(args)
        with core['transaction'](self.db):
            return core['handle_command'](self.db, a, now or self.tick())

    def cli(self, name, *args, catalog=None):
        return subprocess.run([str(BIN/name), '--db', str(self.path), '--watch', str(self.watch),
                               '--catalog', str(catalog or self.catalog), *args], capture_output=True)

    def task(self, key):
        return core['one'](self.db, key)

    def expire(self, key):
        self.db.execute("UPDATE wake SET lease_until=0,retry_at=0 WHERE task_id=? AND delivery='leased'", (key,))

    def claims(self, key=None):
        return [dict(r) for r in self.db.execute('SELECT * FROM model_claim WHERE ? IS NULL OR task_id=? ORDER BY rowid', (key, key))]

    def batches(self, key=None):
        return [dict(r) for r in self.db.execute('SELECT * FROM model_claim_batch WHERE ? IS NULL OR task_id=? ORDER BY rowid', (key, key))]

    def set_route(self, key, seg, harness, model, effort, now=None):
        return self.mut(key, 'model/set', dict(segment=seg, harness=harness, model=model, effort=effort),
                        source='track-ui', now=now or self.tick())

    def hook(self, key, line, term, session, at, hook='Stop', extra=None):
        data = dict(hook=hook, ts=dt.datetime.fromtimestamp(at, dt.timezone.utc).isoformat(), eid=f'{at}{hook}',
                    handle=term, session=session, extra=extra or dict(bg=0), kw_lines=[line] if line else [])
        with core['transaction'](self.db):
            core['consume'](self.db, data, 'hook-20261206.jsonl')

    def dispatch(self, key, require=True):
        rev = self.task(key)['rev']
        request = 'req-'+uuid.uuid4().hex[:10]
        self.command('dispatch', '--task', key, '--expect-rev', str(rev), '--request', request, *(['--require-route'] if require else []))
        term, session = 'term-'+uuid.uuid4().hex[:8], 'sess-'+uuid.uuid4().hex[:8]
        self.command('receipt', '--task', key, '--expect-rev', str(rev+1), '--request', request, '--term', term, '--session', session)
        return request, term, session

    def to_review(self, key):
        rev = self.task(key)['rev']
        leased = self.db.execute("SELECT 1 FROM wake WHERE task_id=? AND reason='ready' AND condition_key=? AND delivery='leased'",
                                 (key, str(rev))).fetchone()
        if not leased:
            self.claim()
        request, term, session = self.dispatch(key)
        self.hook(key, 'DONE '+key, term, session, self.tick())
        self.assertEqual(self.task(key)['state'], 'review')
        return request, term, session

    def advance(self, key, to):
        with core['transaction'](self.db):
            return core['segment_advance'](self.db, key, self.task(key)['rev'], to, self.tick())

    def legacy(self, key, project='demo'):
        """Old-data exception (§8): an unlabeled ready task whose wake was claimed before 002."""
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
            VALUES (?,?,?,'ready','dispatcher','派工','fixture',100,100)""", (key, project, key))
        self.db.execute("""INSERT INTO wake(task_id,reason,condition_key,delivery,batch_id,leased_at,lease_until,retry_at,attempts)
            VALUES (?,'ready','1','leased','old',100,200,200,1)""", (key,))

    def row(self, rows, key, reason='ready'):
        return next(r for r in rows if r['task'] == key and r['reason'] == reason)

    # ---- tests ---------------------------------------------------------
    def test_r1_r2_r3_snapshot_and_resend(self):
        key = self.registered('demo', catalog=self.missing)
        self.assertEqual(self.db.execute('SELECT count(*) FROM task_model WHERE task_id=?', (key,)).fetchone()[0], 0)
        ui_rev = self.task(key)['ui_rev']
        route = self.row(self.claim(), key)['route']
        self.assertEqual((route['mode'], route['segment'], route['status'], route['label']), ('new', 'spec', 'locked', 'Claude·opus·high'))
        spec = dict(self.db.execute("SELECT * FROM task_model WHERE task_id=? AND segment='spec'", (key,)).fetchone())
        self.assertEqual((spec['model'], spec['effort'], spec['origin'], spec['default_rule']), ('opus', 'high', 'default', 'global#1'))
        claims = self.claims(key)
        self.assertEqual([(c['status'], c['segment'], c['condition_key']) for c in claims], [('locked', 'spec', '2')])
        self.assertEqual(len(self.batches(key)), 1)
        self.assertEqual(self.db.execute("SELECT count(*) FROM event WHERE task_id=? AND source='tt-default'", (key,)).fetchone()[0], 1)
        self.assertEqual(self.task(key)['ui_rev'], ui_rev)
        # R2: a later setting does not touch the locked snapshot.
        self.set_route(key, 'spec', 'claude-code', 'sonnet', 'medium')
        self.expire(key)
        second = self.row(self.claim(), key)
        self.assertEqual((second['route']['model'], second['route']['effort']), ('opus', 'high'))
        self.assertEqual(len(self.batches(key)), 2)
        out = self.cli('track', 'model', 'batch', second['batch'])
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(json.loads(out.stdout)[0]['route']['model'], 'opus')
        # R3: two more resends.
        for _ in range(2):
            self.expire(key)
            self.claim()
        self.assertEqual(len(self.claims(key)), 1)
        self.assertEqual(len(self.batches(key)), 4)

    def test_r4_concurrent_event_sources(self):
        key = self.registered('demo')
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: self.cli('event-source', '--route'), range(2)))
        self.assertEqual([r.returncode for r in results], [0, 0])
        outputs = [r.stdout for r in results if r.stdout]
        self.assertEqual(len(outputs), 1)
        self.assertEqual(json.loads(outputs[0])[0]['task'], key)
        self.assertEqual((len(self.claims(key)), len(self.batches(key))), (1, 1))

    def test_r5_blocked_then_fixed(self):
        key = self.registered('demo')
        broken = self.root/'broken.json'
        broken.write_text('{"schema": "tracking-task.model-catalog/1"')
        os.chmod(broken, 0o600)

        def poll(catalog):
            result = self.cli('event-source', '--route', catalog=catalog)
            self.assertEqual((result.returncode, result.stderr), (0, b''))
            return json.loads(result.stdout)[0]['route'] if result.stdout else None
        first = poll(broken)
        self.assertEqual((first['status'], first['error'], first['error_changed']), ('blocked', 'catalog_invalid', True))
        self.assertIsNone(poll(broken))
        self.expire(key)
        second = poll(broken)
        self.assertEqual((second['status'], second['error_changed']), ('blocked', False))
        self.assertIsNone(poll(self.catalog))
        self.expire(key)
        third = poll(self.catalog)
        self.assertEqual((third['status'], third['mode'], third['label']), ('locked', 'new', 'Claude·opus·high'))
        self.assertEqual([c['status'] for c in self.claims(key)], ['locked'])

    def test_r6_unavailable_then_dispatch(self):
        key = self.registered('demo')
        self.set_route(key, 'spec', 'agy', 'gemini-2.5-pro', 'high', now=T_AFTER)
        route = self.row(self.claim(now=T0+100), key)['route']
        self.assertEqual((route['status'], route['error']), ('blocked', 'unavailable'))
        before = list(self.db.iterdump())
        refused = self.cli('track', 'dispatch', '--task', key, '--expect-rev', '2', '--request', 'req-r6', '--require-route')
        self.assertEqual((refused.returncode, refused.stdout), (4, b''))
        self.assertEqual(json.loads(refused.stderr)['error'], 'route_not_locked')
        self.assertEqual(before, list(self.db.iterdump()))
        route = self.row(self.claim(now=T_AFTER), key)['route']
        self.assertEqual((route['status'], route['cli_model']), ('locked', 'gemini-2.5-pro-high'))
        done = self.cli('track', 'dispatch', '--task', key, '--expect-rev', '2', '--request', 'req-r6', '--require-route')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual([c['run_id'] for c in self.claims(key)], ['req-r6'])

    def test_r7_seven_fields(self):
        key = self.registered('demo')
        result = self.cli('event-source')
        self.assertEqual(result.returncode, 0, result.stderr)
        row = json.loads(result.stdout)[0]
        self.assertEqual(set(row), {'batch', 'task', 'project', 'rev', 'reason', 'next', 'evidence'})
        self.assertEqual([c['status'] for c in self.claims(key)], ['locked'])

    def test_r8_empty_rounds(self):
        for catalog in (self.missing, self.catalog):
            for extra in ([], ['--route']):
                result = self.cli('event-source', *extra, catalog=catalog)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b'', b''))

    def test_r9_resume_uses_run_snapshot(self):
        key = self.registered('demo')
        locked = self.row(self.claim(), key)['route']
        request, term, session = self.dispatch(key)
        folder = self.root/'briefs/demo'
        folder.mkdir(parents=True)
        (folder/('handoff-'+key+'.md')).write_text('交接')
        with patch.dict(core['consume'].__globals__, ROOT=self.root):
            self.hook(key, 'SAVED '+key, term, session, self.tick())
            self.hook(key, '', term, session, self.tick(), hook='Notification', extra=dict(notification_type='idle_prompt'))
            self.set_route(key, 'spec', 'claude-code', 'claude-sonnet-4-6', 'low')
            count = len(self.claims())
            resume = self.row(self.claim(), key, 'resume')['route']
        self.assertEqual((resume['mode'], resume['segment']), ('run', 'spec'))
        self.assertEqual({k: resume[k] for k in ('harness', 'model', 'effort', 'cli_model', 'launch_args')},
                         {k: locked[k] for k in ('harness', 'model', 'effort', 'cli_model', 'launch_args')})
        self.assertEqual(len(self.claims()), count)

    def test_r10_legacy(self):
        self.legacy('old-1')
        route = self.row(self.claim(), 'old-1')['route']
        self.assertEqual(route['mode'], 'legacy')
        self.assertEqual(self.claims(), [])

    def test_r11_advance(self):
        key = self.registered('demo')
        self.to_review(key)
        rev = self.task(key)['rev']
        args = ('model', 'advance', key, '--expect-rev', str(rev), '--to', 'dev')
        first = self.cli('track', *args)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(json.loads(first.stdout), dict(id=key, rev=rev+1, segment='dev', state='ready'))
        t = self.task(key)
        self.assertEqual((t['state'], t['rev'], t['segment'], t['term']), ('ready', rev+1, 'dev', None))
        again = self.cli('track', *args)
        self.assertEqual((again.returncode, json.loads(again.stdout)), (0, json.loads(first.stdout)))
        self.assertEqual(self.row(self.claim(), key)['route']['segment'], 'dev')
        self.assertEqual(sorted(c['segment'] for c in self.claims(key)), ['dev', 'spec'])
        invalid = self.cli('track', 'model', 'advance', key, '--expect-rev', str(rev+1), '--to', 'ship')
        self.assertEqual((invalid.returncode, invalid.stdout), (4, b''))
        self.assertEqual(json.loads(invalid.stderr)['error'], 'advance_invalid')

    def test_r12_rows_without_model(self):
        review = self.registered('demo')
        self.to_review(review)
        carded = self.registered('alpha')
        self.command('open-card', '--task', carded, '--expect-rev', str(self.task(carded)['rev']), '--card', 'c1', '--scope', 'push-r1',
                     now=self.clock)
        waiting, = self.drafts('beta')
        self.db.execute("INSERT INTO wake(task_id,reason,condition_key,delivery,retry_at) VALUES (?,'fold','v1','pending',1)", (review,))
        fold = dict(task_id=review, reason='fold', condition_key='v1', attempts=0)
        self.assertEqual(core['routing']['route_for'](self.db, core['catalog_module'], fold, None, T0)['mode'], 'none')
        preview = self.claim(readonly=True, now=self.clock+14400)
        count = len(self.claims())
        rows = self.claim(now=self.clock+14400)
        reasons = {(r['task'], r['reason']) for r in rows}
        self.assertTrue({(review, 'review'), (carded, 'card-overdue'), (waiting, 'DRAFT_READY')} <= reasons)
        self.assertIn((review, 'fold'), {(r['task'], r['reason']) for r in preview})
        for r in rows + preview:
            self.assertEqual(r['route']['mode'], 'none', r)
        self.assertEqual(len(self.claims()), count)

    def test_r13_delivery_route(self):
        key = self.registered('demo')
        received = {}

        class Hook(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                received['body'] = self.rfile.read(int(self.headers['Content-Length']))
                received['signature'] = self.headers['X-Tracker-Signature']
                self.send_response(204)
                self.end_headers()
        server = HTTPServer(('127.0.0.1', 0), Hook)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        delivery = load('delivery')
        secret = b'fixture-secret-not-real'
        config = (urlsplit(f'http://127.0.0.1:{server.server_port}/hook'), secret)
        delivery['post'](self.db, core, config, self.tick(), route=True, catalog=str(self.catalog))
        payload = json.loads(received['body'])
        self.assertTrue(payload['items'])
        self.assertTrue(all('route' in item for item in payload['items']))
        self.assertEqual(self.row([dict(i, task=i['task']) for i in payload['items']], key)['route']['status'], 'locked')
        expected = 'sha256='+hmac.new(secret, received['body'], hashlib.sha256).hexdigest()
        self.assertTrue(hmac.compare_digest(received['signature'], expected))

    def test_r14_readonly_preview(self):
        b = self.registered('demo')
        self.claim()
        self.set_route(b, 'spec', 'claude-code', 'sonnet', 'medium')
        a, c = self.registered('demo', 'demo')
        self.set_route(c, 'spec', 'agy', 'gemini-2.5-pro', 'high', now=T_AFTER)
        with core['transaction'](self.db):
            core['refresh'](self.db, self.tick())
        self.legacy('old-d')
        tables = [r[0] for r in self.db.execute("SELECT name FROM sqlite_schema WHERE type='table'")]
        counts = {t: self.db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in tables}
        dump = list(self.db.iterdump())
        result = self.cli('event-source', '--readonly', '--route')
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = json.loads(result.stdout)
        ra, rb, rc, rd = (self.row(rows, k)['route'] for k in (a, b, c, 'old-d'))
        self.assertEqual((ra['mode'], ra['status'], ra['model'], ra['effort']), ('preview', 'locked', 'opus', 'high'))
        self.assertEqual((rb['mode'], rb['model'], rb['effort']), ('preview', 'opus', 'high'))
        self.assertEqual((rc['mode'], rc['status'], rc['error'], rc['error_changed']), ('preview', 'blocked', 'unavailable', False))
        self.assertEqual(rd['mode'], 'legacy')
        self.assertEqual(counts, {t: self.db.execute(f'SELECT count(*) FROM "{t}"').fetchone()[0] for t in tables})
        self.assertEqual(dump, list(self.db.iterdump()))

    def test_r15_shadow_route_exclusive(self):
        result = self.cli('event-source', '--shadow', '--route')
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b'')

    def test_r16_second_segment_dependencies(self):
        p = self.registered('demo')
        self.claim()
        s, term, session = self.dispatch(p)
        for child, needs in (('child-c', 'DONE'), ('child-c2', 'READY-LOCAL')):
            self.db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
                VALUES (?,'demo',?,'waiting','dispatcher','等待','fixture',100,100)""", (child, child))
            self.db.execute('INSERT INTO dep VALUES (?,?,?,?)', (child, p, needs, s))
        self.hook(p, 'DONE '+p, term, session, self.tick())
        self.assertEqual((self.task('child-c')['state'], self.task('child-c2')['state'], self.task(p)['state']),
                         ('ready', 'waiting', 'review'))
        self.advance(p, 'dev')
        self.claim()
        d, _, _ = self.dispatch(p)
        self.assertEqual(self.task(p)['state'], 'running')
        deps = dict(self.db.execute('SELECT child,scope FROM dep WHERE parent=?', (p,)).fetchall())
        self.assertEqual(deps, {'child-c': s, 'child-c2': d})
        self.assertIsNone(self.db.execute("SELECT 1 FROM unmet WHERE child='child-c'").fetchone())
        self.assertEqual(self.task('child-c')['state'], 'ready')

    def test_r17_draft_register_cli(self):
        editing = self.mut(None, 'create', dict(project='demo', title='草稿'))['id']
        unclaimed, = self.drafts('demo')

        def register(key, version):
            return self.cli('track', 'draft', 'register', key, '--version', str(version))

        def refused(result, code, exit_code):
            self.assertEqual((result.returncode, result.stdout), (exit_code, b''), result.stderr)
            error = json.loads(result.stderr)
            self.assertEqual((error['error'], set(error)), (code, {'error', 'message', 'detail'}))
        before = list(self.db.iterdump())
        refused(register(editing, 1), 'not_consumed', 4)
        refused(register(unclaimed, 1), 'not_consumed', 4)
        self.claim(route=False)
        self.mut(unclaimed, 'draft/ack', dict(version=1), source='track-ui')
        middle = list(self.db.iterdump())
        refused(register(unclaimed, 2), 'version', 5)
        self.assertEqual(middle, list(self.db.iterdump()))
        self.assertNotEqual(before, middle)
        ui_rev = self.task(unclaimed)['ui_rev']
        ok = register(unclaimed, 1)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        out = json.loads(ok.stdout)
        self.assertEqual(set(out), {'id', 'rev', 'ui_rev', 'state', 'segment', 'ready_version', 'changed'})
        self.assertEqual((out['state'], out['segment'], out['rev'], out['ui_rev'], out['changed']), ('ready', 'spec', 2, ui_rev+1, True))
        events = self.db.execute("SELECT source,evidence_ref FROM event WHERE task_id=? AND kind='ui_draft_register'", (unclaimed,)).fetchall()
        self.assertEqual([tuple(e) for e in events], [('track-ui', 'draft → ready v1')])
        self.assertEqual(self.db.execute('SELECT status FROM task_draft WHERE task_id=?', (unclaimed,)).fetchone()[0], 'consumed')
        self.assertEqual(self.db.execute("SELECT delivery FROM wake WHERE task_id=? AND reason='DRAFT_READY'", (unclaimed,)).fetchone()[0], 'acked')
        again = json.loads(register(unclaimed, 1).stdout)
        self.assertEqual((again['changed'], again['ui_rev']), (False, ui_rev+1))
        self.assertEqual(len(self.db.execute("SELECT 1 FROM event WHERE task_id=? AND kind='ui_draft_register'", (unclaimed,)).fetchall()), 1)
        # ⑧ the next refresh queues the spec segment's ready wake.
        with core['transaction'](self.db):
            core['refresh'](self.db, self.tick())
        self.assertEqual(self.db.execute("SELECT delivery FROM wake WHERE task_id=? AND reason='ready' AND condition_key='2'",
                                         (unclaimed,)).fetchone()[0], 'pending')
        # ⑥ paused drafts can be registered; the ready wake waits for resume.
        paused, = self.drafts('demo')
        self.claim(route=False)
        self.mut(paused, 'draft/ack', dict(version=1), source='track-ui')
        self.mut(paused, 'pause', {})
        self.assertEqual(register(paused, 1).returncode, 0)
        with core['transaction'](self.db):
            core['refresh'](self.db, self.tick())
        self.assertIsNone(self.db.execute("SELECT 1 FROM wake WHERE task_id=? AND reason='ready'", (paused,)).fetchone())
        self.mut(paused, 'resume', {})
        with core['transaction'](self.db):
            core['refresh'](self.db, self.tick())
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM wake WHERE task_id=? AND reason='ready' AND condition_key='2'",
                                             (paused,)).fetchone())
        # ⑦ a new draft version of a registered task is only a content update.
        d = self.mut(unclaimed, 'draft/save', dict(body=store['TEMPLATE']+'第二版。\n'))
        self.mut(unclaimed, 'draft/ready', dict(draft_rev=d['draft_rev'], body_hash=d['body_hash']))
        self.claim(route=False)
        self.mut(unclaimed, 'draft/ack', dict(version=2), source='track-ui')
        state = (self.task(unclaimed)['state'], self.task(unclaimed)['rev'])
        refused(register(unclaimed, 2), 'register_invalid', 4)
        self.assertEqual((self.task(unclaimed)['state'], self.task(unclaimed)['rev']), state)

    def test_r18_three_segments(self):
        key = self.registered('demo', routes=dict(spec=None, dev=dict(harness='claude-code', model='sonnet', effort='medium'), ship=None))

        def locked_segments():
            routes = store['read'](self.db, key, catalog_path=self.catalog)['routes']
            return {seg: (r['locked'], r['snapshot'] is not None) for seg, r in routes.items()}
        keys = []
        self.claim()
        keys.append(str(self.task(key)['rev']))
        self.assertEqual(locked_segments(), dict(spec=(True, True), dev=(False, False), ship=(False, False)))
        self.set_route(key, 'spec', 'claude-code', 'claude-sonnet-4-6', 'high')
        self.to_review(key)
        self.advance(key, 'dev')
        self.claim()
        keys.append(str(self.task(key)['rev']))
        self.assertEqual(locked_segments(), dict(spec=(False, True), dev=(True, True), ship=(False, False)))
        self.set_route(key, 'ship', 'claude-code', 'sonnet', 'low')
        self.to_review(key)
        self.advance(key, 'ship')
        self.claim()
        keys.append(str(self.task(key)['rev']))
        self.assertEqual(locked_segments(), dict(spec=(False, True), dev=(False, True), ship=(True, True)))
        claims = [c for c in self.claims(key) if c['status'] == 'locked']
        self.assertEqual([(c['segment'], c['model'], c['effort']) for c in claims],
                         [('spec', 'opus', 'high'), ('dev', 'sonnet', 'medium'), ('ship', 'sonnet', 'low')])
        self.assertEqual([c['condition_key'] for c in claims], keys)
        self.assertEqual(len(set(keys)), 3)

    def test_r19_unlabeled_task_is_dev(self):
        self.db.execute("""INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
            VALUES ('old-r19','demo','舊任務','ready','dispatcher','派工','fixture',100,100)""")
        route = self.row(self.claim(), 'old-r19')['route']
        self.assertEqual((route['mode'], route['segment'], route['model'], route['effort']), ('new', 'dev', 'opus', 'medium'))
        dev = self.db.execute("SELECT model,effort,default_rule FROM task_model WHERE task_id='old-r19' AND segment='dev'").fetchone()
        self.assertEqual(tuple(dev), ('opus', 'medium', 'global#1'))
        self.assertIsNone(self.task('old-r19')['segment'])


if __name__ == '__main__':
    unittest.main()
