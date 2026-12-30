"""§8 C series: catalog loading, validation, selectability and defaults."""
import copy
import datetime as dt
import json
import os
from pathlib import Path
import tempfile
import unittest
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
ROOT = SRC/'tt'
store = load('store')
cat_mod = store['catalog']
CatalogError = cat_mod['CatalogError']
EXAMPLE = EXAMPLES/'model-catalog.example.json'
FIXTURE = FIXTURES/'catalog.sample.json'


def epoch(text):
    return int(dt.datetime.fromisoformat(text).timestamp())


T_BEFORE = epoch('2098-12-31T23:59:59+08:00')
T_AFTER = epoch('2099-01-01T00:00:00+08:00')
T0 = epoch('2026-12-06T18:00:00+08:00')


class CatalogTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.data = json.loads(FIXTURE.read_text())

    def write(self, data=None, name='c.json', raw=None):
        path = self.dir/name
        path.write_text(raw if raw is not None else json.dumps(data if data is not None else self.data, ensure_ascii=False))
        os.chmod(path, 0o600)
        return path

    def load(self, data=None, **kw):
        return cat_mod['load'](self.write(data, **kw))

    def code(self, path):
        with self.assertRaises(CatalogError) as failure:
            cat_mod['load'](path)
        return failure.exception

    def test_c1_load_example_and_fixture(self):
        for path in (EXAMPLE, self.write()):
            cat = cat_mod['load'](path)
            self.assertEqual(cat['catalog_version'], '2026-12-06.1')
            self.assertRegex(cat['sha256'], r'^[0-9a-f]{64}$')

    def test_c2_missing(self):
        self.assertEqual(self.code(self.dir/'absent.json').code, 'catalog_missing')

    def test_c3_permission(self):
        loose = self.write(name='loose.json')
        os.chmod(loose, 0o666)
        self.assertEqual(self.code(loose).code, 'catalog_permission')
        target = self.write(name='target.json')
        link = self.dir/'link.json'
        link.symlink_to(target)
        self.assertEqual(self.code(link).code, 'catalog_permission')

    def test_c4_invalid(self):
        truncated = self.write(raw=FIXTURE.read_text()[:500], name='cut.json')
        self.assertEqual(self.code(truncated).code, 'catalog_invalid')
        data = copy.deepcopy(self.data)
        data['defaults']['global']['dev'][0]['model'] = 'opuss'
        failure = self.code(self.write(data, name='typo.json'))
        self.assertEqual(failure.code, 'catalog_invalid')
        self.assertEqual(failure.detail['path'], '/defaults/global/dev/0')

    def test_c5_unavailable_until(self):
        cat = self.load()
        before = cat_mod['selectable'](cat, 'agy', 'gemini-2.5-pro', 'high', 'demo', T_BEFORE)
        self.assertEqual((before['selectable'], before['code'], before['until']),
                         (False, 'unavailable', '2099-01-01T00:00:00+08:00'))
        self.assertTrue(cat_mod['selectable'](cat, 'agy', 'gemini-2.5-pro', 'high', 'demo', T_AFTER)['selectable'])

    def test_c6_agy_selectable(self):
        cat = self.load()
        for model, effort in [('gemini-2.5-flash', 'medium'),
                              ('claude-opus-4-6', 'high'), ('claude-sonnet-4-6', 'low')]:
            self.assertTrue(cat_mod['selectable'](cat, 'agy', model, effort, 'demo', T0)['selectable'], model)

    def test_c7_codex_projects(self):
        cat = self.load()
        self.assertEqual(cat_mod['selectable'](cat, 'codex', 'gpt-5.4', 'medium', 'demo', T0)['code'], 'harness_not_allowed')
        self.assertTrue(cat_mod['selectable'](cat, 'codex', 'gpt-5.4', 'medium', 'tracking', T0)['selectable'])

    def test_c8_grok(self):
        cat = self.load()
        grok = next(h for h in cat_mod['payload'](cat, 'demo', T0)['harnesses'] if h['id'] == 'grok')
        self.assertEqual((grok['selectable'], grok['blocked_code']), (True, None))
        self.assertEqual(cat_mod['selectable'](cat, 'grok', 'x', 'y', 'demo', T0)['code'], 'model_unknown')
        data = copy.deepcopy(self.data)
        next(h for h in data['harnesses'] if h['id'] == 'grok')['models'] = []
        empty_grok = next(h for h in cat_mod['payload'](self.load(data), 'demo', T0)['harnesses'] if h['id'] == 'grok')
        self.assertEqual((empty_grok['selectable'], empty_grok['blocked_code']), (False, 'no_models'))

    def test_c9_defaults(self):
        cat = self.load()
        for seg, effort in zip(('spec', 'dev', 'ship'), ('high', 'medium', 'medium')):
            d = cat_mod['resolve_default'](cat, 'demo', seg, T0)
            self.assertEqual((d['harness'], d['model'], d['effort'], d['rule']), ('claude-code', 'opus', effort, 'global#1'))
        self.assertEqual(cat_mod['resolve_default'](cat, 'tracking', 'spec', T0)['rule'], 'global#1')
        for seg in ('dev', 'ship'):
            d = cat_mod['resolve_default'](cat, 'tracking', seg, T0)
            self.assertEqual((d['harness'], d['model'], d['effort'], d['rule']),
                             ('codex', 'gpt-5.4', 'medium', 'project:tracking#1'))

    def test_c10_unverified_falls_back(self):
        data = copy.deepcopy(self.data)
        codex = data['harnesses'][1]
        effort = next(e for m in codex['models'] if m['id'] == 'gpt-5.4' for e in m['efforts'] if e['id'] == 'medium')
        effort['verified'] = False
        d = cat_mod['resolve_default'](self.load(data), 'tracking', 'dev', T0)
        self.assertEqual(d['rule'], 'global#1')
        self.assertIn('unverified', [s['code'] for s in d['skipped']])

    def test_c11_no_valid_default(self):
        data = copy.deepcopy(self.data)
        data['defaults']['global']['spec'] = [dict(harness='agy', model='gemini-2.5-pro', effort='high')]
        d = cat_mod['resolve_default'](self.load(data), 'demo', 'spec', T_BEFORE)
        self.assertEqual(d['error'], 'no_valid_default')
        self.assertEqual([s['code'] for s in d['skipped']], ['unavailable'])

    def test_c12_launch_args(self):
        cat = self.load()
        self.assertEqual(cat_mod['launch_args'](cat, 'claude-code', 'opus', 'high'), ['--model', 'opus', '--effort', 'high'])
        self.assertEqual(cat_mod['launch_args'](cat, 'agy', 'gemini-2.5-flash', 'medium'), ['--model', 'gemini-2.5-flash-medium'])
        self.assertEqual(cat_mod['launch_args'](cat, 'codex', 'gpt-5.4', 'medium'),
                         ['-m', 'gpt-5.4', '-c', 'model_reasoning_effort=medium'])

    def test_c13_fixture_matches_example(self):
        example = json.loads(EXAMPLE.read_text())
        fixture = json.loads(FIXTURE.read_text())
        self.assertIn('routing', example)
        self.assertNotIn('routing', fixture)
        del example['routing']
        pointer = fixture['harnesses'][2]['models'][0]
        self.assertEqual((fixture['harnesses'][2]['id'], pointer['id']), ('agy', 'gemini-2.5-pro'))
        self.assertEqual(example['harnesses'][2]['models'][0]['unavailable_until'], '2026-12-08T14:04:00+08:00')
        self.assertEqual(pointer['unavailable_until'], '2099-01-01T00:00:00+08:00')
        self.assertNotEqual(example, fixture)
        pointer['unavailable_until'] = '2026-12-08T14:04:00+08:00'
        self.assertEqual(example, fixture)

    def test_labels(self):
        cat = self.load()
        self.assertEqual(cat_mod['label'](cat, 'claude-code', 'opus', 'high'), 'Claude·opus·high')
        self.assertEqual(cat_mod['label'](cat, 'gemini-cli', 'auto', 'default'), 'Gemini·auto')
        self.assertEqual(cat_mod['label'](None, 'claude-code', 'opus', 'high'), 'claude-code·opus·high')


if __name__ == '__main__':
    unittest.main()
