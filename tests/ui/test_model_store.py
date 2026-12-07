"""§8 S series: store model actions, create with routes, audit events and rollback."""
import copy
import datetime as dt
import json
import os
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
ROOT = SRC/'tt'
store = load('store')
migrate = load('migrate')
FIXTURE = FIXTURES/'catalog.sample.json'


def epoch(text):
    return int(dt.datetime.fromisoformat(text).timestamp())


T_BEFORE = epoch('2098-12-31T23:59:59+08:00')
T_AFTER = epoch('2099-01-01T00:00:00+08:00')


class ModelStoreTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.path = self.dir/'tasks.sqlite3'
        db = sqlite3.connect(self.path)
        db.executescript((ROOT/'schema.sql').read_text())
        db.commit()
        db.close()
        migrate['ensure_migrated'](self.path)
        self.catalog = self.write_catalog(json.loads(FIXTURE.read_text()))
        self.missing = self.dir/'absent.json'
        self.db = store['connection'](self.path)
        self.addCleanup(self.db.close)

    def write_catalog(self, data, name='catalog.json'):
        path = self.dir/name
        path.write_text(json.dumps(data, ensure_ascii=False))
        os.chmod(path, 0o600)
        return path

    def variant(self, change, name):
        data = json.loads(FIXTURE.read_text())
        change(data)
        return self.write_catalog(data, name)

    def create(self, project='demo', catalog=None, routes=None, request=None):
        data = dict(request_id=request or str(uuid.uuid4()), project=project, title='模型測試')
        if routes is not None:
            data['routes'] = routes
        return store['write'](self.path, None, 'create', data, catalog_path=catalog or self.catalog)

    def act(self, key, action, catalog=None, request=None, rev=None, **values):
        values['request_id'] = request or str(uuid.uuid4())
        values['expected_ui_rev'] = self.ui_rev(key) if rev is None else rev
        return store['write'](self.path, key, action, values, catalog_path=catalog or self.catalog)

    def error(self, fn, *args, **kw):
        with self.assertRaises(store['Error']) as failure:
            fn(*args, **kw)
        return failure.exception

    def ui_rev(self, key):
        return self.db.execute('SELECT ui_rev FROM task WHERE id=?', (key,)).fetchone()[0]

    def models(self, key):
        return {r['segment']: dict(r) for r in self.db.execute('SELECT * FROM task_model WHERE task_id=?', (key,))}

    def events(self, key, kind=None):
        return [dict(r) for r in self.db.execute('SELECT * FROM event WHERE task_id=? AND (? IS NULL OR kind=?) ORDER BY rowid',
                                                 (key, kind, kind))]

    def bare(self):
        """S1 precondition: a demo task created while the catalog was missing."""
        key = self.create(catalog=self.missing)['id']
        self.assertEqual(self.models(key), {})
        return key

    def test_s1_s2_s3_s4_set(self):
        key = self.bare()
        rev = self.ui_rev(key)
        request = str(uuid.uuid4())
        first = self.act(key, 'model/set', request=request, segment='dev', harness='claude-code', model='sonnet', effort='medium')
        dev = self.models(key)['dev']
        self.assertEqual((dev['harness'], dev['model'], dev['effort'], dev['origin']), ('claude-code', 'sonnet', 'medium', 'ui'))
        self.assertEqual(self.ui_rev(key), rev+1)
        events = self.events(key, 'ui_model_set')
        self.assertEqual([e['evidence_ref'] for e in events], ['dev ∅ → Claude·sonnet·medium src=ui'])
        self.assertEqual(first['routes']['dev']['label'], 'Claude·sonnet·medium')
        # S2: same value, new request: nothing changes.
        stamp = dev['updated_at']
        again = self.act(key, 'model/set', segment='dev', harness='claude-code', model='sonnet', effort='medium')
        self.assertEqual(len(self.events(key, 'ui_model_set')), 1)
        self.assertEqual(self.ui_rev(key), rev+1)
        self.assertEqual(self.models(key)['dev']['updated_at'], stamp)
        self.assertEqual(again['routes'], store['read'](self.db, key, catalog_path=self.catalog)['routes'])
        # S3: replay returns the snapshot; reuse with other values is refused.
        replay = self.act(key, 'model/set', request=request, rev=rev, segment='dev', harness='claude-code', model='sonnet', effort='medium')
        self.assertEqual(replay['id'], key)
        self.assertEqual(len(self.events(key, 'ui_model_set')), 1)
        reused = self.error(self.act, key, 'model/set', request=request, rev=rev, segment='dev', harness='claude-code',
                            model='opus', effort='medium')
        self.assertEqual((reused.status, reused.payload['code']), (409, 'request_reused'))
        # S4: stale revision.
        stale = self.error(self.act, key, 'model/set', rev=rev, segment='dev', harness='claude-code', model='opus', effort='low')
        self.assertEqual((stale.status, stale.payload['code'], stale.payload['ui_rev']), (409, 'revision', rev+1))

    def test_s5_unavailable_window(self):
        key = self.bare()
        values = dict(segment='ship', harness='agy', model='gemini-4-neon', effort='high')

        def direct(now):
            db = store['connection'](self.path)
            try:
                db.execute('BEGIN IMMEDIATE')
                data = dict(values, request_id=str(uuid.uuid4()), expected_ui_rev=self.ui_rev(key))
                result = store['mutate'](db, key, 'model/set', data, 'ui', now, catalog_path=self.catalog)
                db.commit()
                return result
            finally:
                db.close()
        before = self.error(direct, T_BEFORE)
        self.assertEqual((before.status, before.payload['code'], before.payload['until']),
                         (422, 'unavailable', '2099-01-01T00:00:00+08:00'))
        self.assertEqual(self.models(key), {})
        self.assertEqual(self.events(key, 'ui_model_set'), [])
        direct(T_AFTER)
        self.assertEqual(self.models(key)['ship']['model'], 'gemini-4-neon')

    def test_s6_unverified(self):
        def change(data):
            for m in data['harnesses'][0]['models']:
                if m['id'] == 'sonnet':
                    m['verified'] = False
        path = self.variant(change, 'unverified.json')
        key = self.bare()
        failure = self.error(self.act, key, 'model/set', catalog=path, segment='dev', harness='claude-code', model='sonnet', effort='medium')
        self.assertEqual((failure.status, failure.payload['code']), (422, 'unverified'))

    def test_s7_harness_not_allowed(self):
        key = self.bare()
        failure = self.error(self.act, key, 'model/set', segment='dev', harness='codex', model='gpt-6.2-sol', effort='medium')
        self.assertEqual((failure.status, failure.payload['code']), (422, 'harness_not_allowed'))

    def test_s8_s9_reset_and_defaults(self):
        key = self.bare()
        self.act(key, 'model/set', segment='dev', harness='claude-code', model='sonnet', effort='medium')
        self.act(key, 'model/defaults', force=False)
        models = self.models(key)
        self.assertEqual((models['dev']['model'], models['dev']['origin']), ('sonnet', 'ui'))
        self.assertEqual({s: (m['model'], m['effort'], m['origin']) for s, m in models.items() if s != 'dev'},
                         {'spec': ('opus', 'high', 'default'), 'ship': ('opus', 'medium', 'default')})
        self.act(key, 'model/reset', segment='dev')
        dev = self.models(key)['dev']
        self.assertEqual((dev['model'], dev['origin'], dev['default_rule']), ('opus', 'default', 'global#1'))
        self.assertEqual(len(self.events(key, 'ui_model_reset')), 1)
        self.assertEqual(self.events(key, 'ui_model_reset')[0]['evidence_ref'],
                         'dev Claude·sonnet·medium → Claude·opus·medium（global#1） src=ui')
        rev = self.ui_rev(key)
        self.act(key, 'model/reset', segment='dev')
        self.assertEqual(self.ui_rev(key), rev)

    def test_s10_defaults_all_or_nothing(self):
        def change(data):
            data['defaults']['global']['ship'] = [dict(harness='codex', model='gpt-6.2-sol', effort='medium')]
        path = self.variant(change, 'noship.json')
        key = self.bare()
        rev = self.ui_rev(key)
        failure = self.error(self.act, key, 'model/defaults', catalog=path, force=False)
        self.assertEqual((failure.status, failure.payload['code'], failure.payload['segments']), (422, 'no_valid_default', ['ship']))
        self.assertEqual(self.models(key), {})
        self.assertEqual(self.ui_rev(key), rev)

    def test_s11_create_routes(self):
        # ① all defaults
        request = str(uuid.uuid4())
        first = self.create(request=request)
        key = first['id']
        models = self.models(key)
        self.assertEqual({m['origin'] for m in models.values()}, {'default'})
        self.assertEqual(len(models), 3)
        self.assertEqual(self.db.execute('SELECT segment FROM task WHERE id=?', (key,)).fetchone()[0], 'spec')
        defaults = [e for e in self.events(key) if e['source'] == 'tt-default']
        self.assertEqual([e['event_key'] for e in defaults], [request+':model'])
        self.assertEqual(self.ui_rev(key), 1)
        self.assertEqual(self.create(request=request), first)
        # ② catalog missing: task created, no models, detail reports the status.
        second = self.create(catalog=self.missing)
        self.assertEqual(set(second), set(first))
        self.assertEqual(self.models(second['id']), {})
        detail = store['read'](self.db, second['id'], catalog_path=self.missing)
        self.assertEqual(detail['catalog_status'], 'catalog_missing')
        # ③ explicit unavailable segment rolls everything back.
        count = self.db.execute('SELECT count(*) FROM task').fetchone()[0]
        neon = dict(spec=dict(harness='agy', model='gemini-4-neon', effort='high'), dev=None, ship=None)
        db = store['connection'](self.path)
        try:
            db.execute('BEGIN IMMEDIATE')
            with self.assertRaises(store['Error']) as failure:
                store['mutate'](db, None, 'create', dict(request_id=str(uuid.uuid4()), project='demo', title='x', routes=neon),
                                'ui', T_BEFORE, catalog_path=self.catalog)
            db.rollback()
        finally:
            db.close()
        self.assertEqual((failure.exception.status, failure.exception.payload['code']), (422, 'unavailable'))
        self.assertEqual(self.db.execute('SELECT count(*) FROM task').fetchone()[0], count)
        # ④ explicit dev segment
        sonnet = dict(spec=None, dev=dict(harness='claude-code', model='sonnet', effort='medium'), ship=None)
        fourth = self.create(routes=sonnet)['id']
        self.assertEqual(self.ui_rev(fourth), 2)
        self.assertEqual(len([e for e in self.events(fourth) if e['source'] == 'ui']), 2)
        self.assertEqual(self.models(fourth)['dev']['origin'], 'ui')
        # ⑤ explicit segment while the catalog is missing
        request = str(uuid.uuid4())
        fifth = self.error(self.create, catalog=self.missing, routes=sonnet, request=request)
        self.assertEqual((fifth.status, fifth.payload['code']), (503, 'catalog_missing'))
        self.assertIsNone(self.db.execute('SELECT 1 FROM task WHERE id=?', ('draft-'+request,)).fetchone())
        self.assertIsNone(self.db.execute('SELECT 1 FROM event WHERE event_key LIKE ?', (request+'%',)).fetchone())

    def test_s12_broken_catalog(self):
        key = self.bare()
        broken = self.dir/'broken.json'
        broken.write_text('{"schema":')
        os.chmod(broken, 0o600)
        rev = self.ui_rev(key)
        failure = self.error(self.act, key, 'model/set', catalog=broken, segment='dev', harness='claude-code', model='opus', effort='low')
        self.assertEqual((failure.status, failure.payload['code']), (503, 'catalog_invalid'))
        self.assertEqual(self.models(key), {})
        self.assertEqual(self.ui_rev(key), rev)

    def test_routes_shape(self):
        key = self.create()['id']
        detail = store['read'](self.db, key, catalog_path=self.catalog)
        for seg, route in detail['routes'].items():
            self.assertEqual(set(route) - {'history'}, set(store['ROUTE_KEYS']))
            self.assertEqual(len(store['ROUTE_KEYS']), 12)
        listed = store['read'](self.db, catalog_path=self.catalog)['tasks'][0]
        self.assertEqual(set(listed['routes']['spec']), set(store['ROUTE_KEYS']))
        self.assertEqual(listed['segment'], 'spec')
        missing = store['read'](self.db, key, catalog_path=self.missing)
        self.assertEqual(missing['routes']['spec']['label'], 'claude-code·opus·high')
        self.assertIsNone(missing['routes']['spec']['selectable'])


if __name__ == '__main__':
    unittest.main()
