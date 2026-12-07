"""§8 K series: routing validation, deprecation, catalog versions and catalog writes (Stage C)."""
import contextlib
import copy
import datetime as dt
import json
import os
from pathlib import Path
import runpy
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
import uuid
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
ROOT = SRC/'tt'
TRACK = BIN/'track'
store = load('store')
cat_mod = store['catalog']
CatalogError = cat_mod['CatalogError']
EXAMPLE = EXAMPLES/'model-catalog.example.json'
FIXTURE = FIXTURES/'catalog.sample.json'
ROUTING_FIXTURE = FIXTURES/'model-catalog-routing.json'
T0 = int(dt.datetime.fromisoformat('2026-12-06T18:00:00+08:00').timestamp())
TPE = dt.timezone(dt.timedelta(hours=8))
SEGS = ('spec', 'dev', 'ship')


def link(harness, model=None, effort=None):
    return dict(harness=harness, model=model, effort=effort)


# Spec §2.2 routing block verbatim: the safe factory values ("出廠變體"). Built literally, not from the example file.
SAFE_ROUTING = {
    "parallel": {"spec": "parallel", "dev": "auto", "ship": "serial"},
    "fallback": {"global": {"spec": [], "dev": [], "ship": []}, "projects": {}},
    "link_defaults": {
        "claude-code": {"spec": {"model": "opus", "effort": "high"}, "dev": {"model": "opus", "effort": "medium"},
                        "ship": {"model": "opus", "effort": "medium"}},
        "codex": {"spec": {"model": "gpt-6.2-sol", "effort": "high"}, "dev": {"model": "gpt-6.2-sol", "effort": "medium"},
                  "ship": {"model": "gpt-6.2-sol", "effort": "medium"}},
        "agy": {"spec": {"model": "claude-opus-5-5", "effort": "high"}, "dev": {"model": "claude-opus-5-5", "effort": "medium"},
                "ship": {"model": "claude-opus-5-5", "effort": "medium"}},
    },
    "quota": {
        "ttl_seconds": 900, "timeout_seconds": 20, "low_below": 0.25, "exhausted_below": 0.10,
        "switch_on": ["exhausted"], "on_unknown": "switch", "on_unknown_by_harness": {},
        "adapters": {"claude-code": "claude", "codex": "codex", "agy": "agy", "grok": None, "gemini-cli": None},
        "cli_paths": {},
        "pools": {"agy": {
            "gemini-4-neon": "gemini", "gemini-4-carbon": "gemini", "gemini-4-hydrogen": "gemini",
            "gemini-pro-orchestrator-neon": "gemini", "gemini-pro-orchestrator": "gemini",
            "gemini-pro-orchestrator-argon": "gemini", "claude-opus-5-5": "claude-gpt", "claude-sonnet-5-5": "claude-gpt"}},
    },
}
FOUR = [link('claude-code'), link('codex'), link('agy'), link('grok')]
# §2.6.2, §2.7.2, §2.8.2 built-in values (catalog without `routing`).
BUILTIN = {
    "parallel": {"spec": "parallel", "dev": "auto", "ship": "serial"},
    "fallback": {"global": {"spec": [], "dev": [], "ship": []}, "projects": {}},
    "link_defaults": {},
    "quota": {"ttl_seconds": 900, "timeout_seconds": 20, "low_below": 0.25, "exhausted_below": 0.10,
              "switch_on": ["exhausted"], "on_unknown": "switch", "on_unknown_by_harness": {},
              "adapters": {"claude-code": "claude", "codex": "codex", "agy": "agy", "grok": None},
              "cli_paths": {}, "pools": {}},
}


def model_of(data, harness, model):
    h = next(x for x in data['harnesses'] if x['id'] == harness)
    return next(m for m in h['models'] if m['id'] == model)


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.data = json.loads(ROUTING_FIXTURE.read_text())

    def write(self, data=None, name='c.json', raw=None):
        path = self.dir/name
        if raw is None:
            raw = json.dumps(self.data if data is None else data, ensure_ascii=False).encode()
        path.write_bytes(raw if isinstance(raw, bytes) else raw.encode())
        os.chmod(path, 0o600)
        return path

    def load(self, data=None, **kw):
        return cat_mod['load'](self.write(data, **kw))

    def invalid(self, data):
        with self.assertRaises(CatalogError) as failure:
            self.load(data)
        self.assertEqual(failure.exception.code, 'catalog_invalid')
        return failure.exception.detail['path']


class RoutingCatalogTests(Base):
    def test_k1_load_and_routing_config(self):
        example = cat_mod['load'](EXAMPLE)
        fixture = cat_mod['load'](FIXTURE)
        routing = cat_mod['load'](ROUTING_FIXTURE)
        expected = json.loads(FIXTURE.read_text())
        expected['routing'] = copy.deepcopy(SAFE_ROUTING)
        expected['routing']['fallback']['global'] = copy.deepcopy(FOUR)
        expected['routing']['quota']['adapters']['grok'] = 'grok'
        self.assertEqual(json.loads(ROUTING_FIXTURE.read_text()), expected)
        # Example: brief values (dev-only chain, grok adapter on, Claude keep), everything else as §2.2.
        cfg = cat_mod['routing_config'](example)
        self.assertEqual(cfg['fallback']['global'], {'spec': [], 'dev': FOUR, 'ship': []})
        self.assertEqual(cfg['quota']['adapters']['grok'], 'grok')
        self.assertEqual(cfg['quota']['on_unknown_by_harness'], {'claude-code': 'keep'})
        self.assertEqual(cfg['quota']['cli_paths'], {})
        # Factory variant: routing fixture with the §2.2 safe routing block put back.
        factory = copy.deepcopy(self.data)
        factory['routing'] = copy.deepcopy(SAFE_ROUTING)
        cfg = cat_mod['routing_config'](self.load(factory))
        self.assertEqual(cfg['fallback']['global'], {'spec': [], 'dev': [], 'ship': []})
        self.assertIsNone(cfg['quota']['adapters']['grok'])
        self.assertEqual(cfg['quota']['cli_paths'], {})
        cfg = cat_mod['routing_config'](routing)
        self.assertEqual(cfg['fallback']['global'], {seg: FOUR for seg in SEGS})
        self.assertEqual(cfg['quota']['adapters']['grok'], 'grok')
        self.assertEqual(cat_mod['routing_config'](fixture), BUILTIN)
        self.assertEqual(cat_mod['routing_config'](None), BUILTIN)

    def test_example_switches_dev_only(self):
        cat = cat_mod['load'](EXAMPLE)
        for project in ('demo', 'tracking'):
            chains = {seg: cat_mod['chain_for'](None, cat, None, project, seg) for seg in SEGS}
            self.assertEqual(chains['spec'], dict(links=[], chain_source='global'))
            self.assertEqual(chains['ship'], dict(links=[], chain_source='global'))
            self.assertEqual(chains['dev'], dict(links=FOUR, chain_source='global'))
        # Untagged tasks count as dev; a catalog without routing has no chain at all.
        self.assertEqual(cat_mod['chain_for'](None, cat, None, 'demo', None)['links'], FOUR)
        self.assertEqual(cat_mod['chain_for'](None, cat_mod['load'](FIXTURE), None, 'demo', 'dev'),
                         dict(links=[], chain_source='none'))

    def test_k2_routing_validation(self):
        def variant(change):
            data = copy.deepcopy(self.data)
            change(data['routing'])
            return data

        def set_global(value):
            return lambda r: r['fallback'].__setitem__('global', value)

        bad = [
            (lambda r: r['fallback']['global'][1].__setitem__('harness', 'nope'), '/routing/fallback/global/1/harness'),
            (lambda r: r['fallback']['global'][3].__setitem__('harness', 'agy'), '/routing/fallback/global/3/harness'),
            (lambda r: r['quota'].__setitem__('low_below', 0.05), '/routing/quota/low_below'),
            (lambda r: r['quota'].__setitem__('switch_on', ['low']), '/routing/quota/switch_on'),
            (set_global({'dev': [link('nope')]}), '/routing/fallback/global/dev/0/harness'),
            (set_global({'spec': [link('agy'), link('agy', 'claude-opus-5-5', 'high')]}),
             '/routing/fallback/global/spec/1/harness'),
            (set_global({'review': []}), '/routing/fallback/global/review'),
            (set_global('x'), '/routing/fallback/global'),
            (lambda r: r['quota'].__setitem__('cli_paths', {'agy': 'relative/agy'}), '/routing/quota/cli_paths/agy'),
        ]
        for index, (change, path) in enumerate(bad, 1):
            with self.subTest(variant=index):
                self.assertEqual(self.invalid(variant(change)), path)
        cat = self.load(variant(set_global({'spec': [link('claude-code')], 'dev': [link('claude-code')]})))
        self.assertEqual(cat_mod['routing_config'](cat)['fallback']['global'],
                         {'spec': [link('claude-code')], 'dev': [link('claude-code')], 'ship': []})
        cat = self.load(variant(lambda r: r['fallback'].__setitem__('projects', {'demo': {'spec': [link('agy')]}})))
        self.assertEqual(cat_mod['routing_config'](cat)['fallback']['projects']['demo'],
                         {'spec': [link('agy')], 'dev': [], 'ship': []})
        self.assertEqual(cat_mod['chain_for'](None, cat, None, 'demo', 'dev'), dict(links=[], chain_source='project'))
        self.assertEqual(cat_mod['chain_for'](None, cat, None, 'tracking', 'dev'), dict(links=FOUR, chain_source='global'))

    def deprecated_sonnet(self):
        data = copy.deepcopy(self.data)
        model_of(data, 'claude-code', 'sonnet').update(deprecated=True, replaced_by='opus')
        return data

    def test_k3_deprecated(self):
        data = self.deprecated_sonnet()
        cat = self.load(data)
        self.assertEqual(cat['warnings'], [])
        check = cat_mod['selectable'](cat, 'claude-code', 'sonnet', 'medium', 'demo', T0)
        self.assertTrue(check['selectable'])
        self.assertEqual(check['warnings'], [dict(code='deprecated', model='sonnet', replaced_by='opus')])
        self.assertEqual(cat_mod['selectable'](cat, 'claude-code', 'opus', 'medium', 'demo', T0)['warnings'], [])
        referenced = copy.deepcopy(data)
        referenced['defaults']['global']['dev'][0]['model'] = 'sonnet'
        cat = self.load(referenced)
        self.assertIn(dict(code='deprecated_ref', path='/defaults/global/dev/0', model='sonnet', replaced_by='opus'),
                      cat['warnings'])
        resolved = cat_mod['resolve_default'](cat, 'demo', 'dev', T0)
        self.assertEqual((resolved['model'], resolved['warnings'][0]['code']), ('sonnet', 'deprecated'))
        chained = copy.deepcopy(data)
        model_of(chained, 'claude-code', 'fable').update(deprecated=True)
        model_of(chained, 'claude-code', 'sonnet')['replaced_by'] = 'fable'
        self.assertEqual(self.invalid(chained), '/harnesses/0/models/1/replaced_by')
        dates = copy.deepcopy(data)
        model_of(dates, 'claude-code', 'sonnet').update(deprecated_since='2026-12-06', remove_after='2026-12-01')
        self.assertEqual(self.invalid(dates), '/harnesses/0/models/1/remove_after')

    def test_k4_versions(self):
        key = cat_mod['version_key']
        self.assertGreater(key('2026-12-06.2'), key('2026-12-06.1'))
        self.assertGreater(key('2026-12-07.1'), key('2026-12-06.9'))
        self.assertGreater(key('2026-12-06.10'), key('2026-12-06.9'))
        self.assertIsNone(key('abc'))
        self.assertIsNone(key('2026-12-06.0'))
        bump = cat_mod['bump_version']
        self.assertEqual(bump('2026-12-06.1', T0), '2026-12-06.2')
        self.assertEqual(bump('2026-12-05.3', T0), '2026-12-06.1')
        self.assertEqual(bump('v1', T0), '2026-12-06.1')
        # Taipei date, not UTC: 2026-12-07 00:30 Taipei is still 12-06 in UTC.
        late = int(dt.datetime.fromisoformat('2026-12-07T00:30:00+08:00').timestamp())
        self.assertEqual(bump('2026-12-06.4', late), '2026-12-07.1')

    def test_k9_payload(self):
        cat = self.load(self.deprecated_sonnet())
        out = cat_mod['payload'](cat, 'demo', T0)
        claude = next(h for h in out['harnesses'] if h['id'] == 'claude-code')
        sonnet = next(m for m in claude['models'] if m['id'] == 'sonnet')
        self.assertEqual((sonnet['deprecated'], sonnet['replaced_by'], sonnet['selectable']), (True, 'opus', True))
        opus = next(m for m in claude['models'] if m['id'] == 'opus')
        self.assertEqual((opus['deprecated'], opus['replaced_by'], opus['deprecated_since'], opus['remove_after']),
                         (False, None, None, None))
        self.assertLessEqual({'id', 'label', 'verified', 'source', 'resolves_to', 'unavailable_until', 'unavailable_reason',
                              'selectable', 'blocked_code', 'efforts'}, set(sonnet))
        self.assertEqual(out['routing'], cat_mod['routing_config'](cat))
        self.assertEqual(out['routing']['fallback']['global'], {seg: FOUR for seg in SEGS})
        self.assertEqual(out['warnings'], [])
        self.assertEqual(out['catalog_version'], '2026-12-06.1')


class CatalogWriteTests(Base):
    """K5–K8: `track model catalog …` as a subprocess with a temporary HOME, --db and --catalog."""

    def setUp(self):
        super().setUp()
        self.home = self.dir/'home'
        self.home.mkdir()
        self.target = self.dir/'conf/model-catalog.json'
        self.target.parent.mkdir()
        self.target.write_bytes(ROUTING_FIXTURE.read_bytes())
        os.chmod(self.target, 0o600)
        self.db = self.dir/'tasks.db'
        self.backups = self.home/'.local/state/tt/catalog-backup'

    def env(self, **extra):
        env = {k: v for k, v in os.environ.items() if k not in ('VISUAL', 'EDITOR', 'GG_TRACKING_MODEL_CATALOG')}
        env.update(HOME=str(self.home), **extra)
        return env

    def argv(self, *args):
        return ['--db', str(self.db), '--watch', str(self.dir/'watch'), '--catalog', str(self.target), *args]

    def run_track(self, *args, **env):
        return subprocess.run([str(TRACK), *self.argv(*args)], capture_output=True, env=self.env(**env))

    def ok(self, *args, **env):
        result = self.run_track(*args, **env)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def refused(self, code, exit_code, *args, **env):
        result = self.run_track(*args, **env)
        self.assertEqual((result.returncode, result.stdout), (exit_code, b''), result.stderr)
        error = json.loads(result.stderr)
        self.assertEqual(error['error'], code)
        return error

    def source(self, version='2026-12-06.2', name='new.json'):
        data = json.loads(ROUTING_FIXTURE.read_text())
        data['catalog_version'] = version
        path = self.dir/name
        path.write_text(json.dumps(data, ensure_ascii=False))
        return path

    def backup_files(self):
        return sorted(self.backups.glob('*.json')) if self.backups.exists() else []

    def current(self):
        return json.loads(self.target.read_text())

    def test_k5_import(self):
        old = self.target.read_bytes()
        out = self.ok('model', 'catalog', 'import', str(self.source()))
        self.assertEqual((out['status'], out['from_version'], out['to_version']), ('imported', '2026-12-06.1', '2026-12-06.2'))
        self.assertEqual(out['audit'], 'skipped:no_db')
        backups = self.backup_files()
        self.assertEqual(len(backups), 1)
        self.assertEqual(out['backup'], str(backups[0]))
        self.assertEqual(backups[0].read_bytes(), old)
        self.assertEqual(stat.S_IMODE(backups[0].stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.backups.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o600)
        self.assertEqual(self.current()['catalog_version'], '2026-12-06.2')
        before = self.target.read_bytes()
        error = self.refused('catalog_version_not_newer', 4, 'model', 'catalog', 'import', str(self.source()))
        self.assertEqual(error['detail'], dict(from_version='2026-12-06.2', to_version='2026-12-06.2'))
        self.assertEqual((self.target.read_bytes(), len(self.backup_files())), (before, 1))
        self.assertEqual(self.ok('model', 'catalog', 'import', str(self.source()), '--force')['status'], 'imported')
        self.assertEqual(len(self.backup_files()), 2)
        before = self.target.read_bytes()
        cut = self.dir/'cut.json'
        cut.write_bytes(ROUTING_FIXTURE.read_bytes()[:500])
        self.refused('catalog_invalid', 3, 'model', 'catalog', 'import', str(cut))
        self.assertEqual((self.target.read_bytes(), len(self.backup_files())), (before, 2))
        # Version check also refuses non-comparable versions.
        self.refused('catalog_version_not_newer', 4, 'model', 'catalog', 'import', str(self.source('v9', 'v9.json')))

    def test_k6_replace_failure_and_symlink(self):
        old = self.target.read_bytes()
        wrapper = ('import os, runpy, sys\n'
                   'real = os.replace\n'
                   'calls = []\n'
                   'def fake(*a, **k):\n'
                   '    calls.append(a)\n'
                   '    if len(calls) == 1:\n'
                   '        raise OSError("injected")\n'
                   '    return real(*a, **k)\n'
                   'os.replace = fake\n'
                   'sys.argv = [sys.argv[1]] + sys.argv[2:]\n'
                   'runpy.run_path(sys.argv[0], run_name="__main__")\n')
        result = subprocess.run([sys.executable, '-I', '-c', wrapper, str(TRACK),
                                 *self.argv('model', 'catalog', 'import', str(self.source()))],
                                capture_output=True, env=self.env())
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(result.stdout, b'')
        self.assertEqual(self.target.read_bytes(), old)
        self.assertEqual(list(self.target.parent.glob('.model-catalog.json.*.tmp')), [])
        real = self.dir/'real.json'
        real.write_bytes(old)
        os.chmod(real, 0o600)
        self.target.unlink()
        self.target.symlink_to(real)
        self.refused('catalog_permission', 3, 'model', 'catalog', 'import', str(self.source()))
        self.assertTrue(self.target.is_symlink())
        self.assertEqual(real.read_bytes(), old)

    def migrated_task(self):
        track = load('track')
        track['connect'](self.db).close()
        key = track['ui']['write'](self.db, None, 'create', dict(request_id=str(uuid.uuid4()), project='demo', title='K7'),
                                   catalog_path=self.target)['id']
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            row = db.execute("SELECT harness, model, effort FROM task_model WHERE task_id=? AND segment='dev'", (key,)).fetchone()
        self.assertEqual(row, ('claude-code', 'opus', 'medium'))
        return key

    def audit_events(self):
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            return db.execute("SELECT source, task_id, evidence_ref FROM event WHERE kind='ui_catalog_import' "
                              "ORDER BY rowid").fetchall()

    def test_k7_subcommands(self):
        self.migrated_task()
        versions = [self.current()['catalog_version']]
        written = []

        def write(*args):
            out = self.ok('model', 'catalog', *args)
            self.assertEqual(out['from_version'], versions[-1])
            self.assertGreater(cat_mod['version_key'](out['to_version']), cat_mod['version_key'](out['from_version']))
            self.assertEqual(self.current()['catalog_version'], out['to_version'])
            self.assertEqual(out['audit'], 'recorded')
            versions.append(out['to_version'])
            written.append(args[0])
            return out

        write('add-model', 'codex', 'gpt-6.3-sol', '--efforts', 'low,medium', '--source', 't')
        new = model_of(self.current(), 'codex', 'gpt-6.3-sol')
        self.assertEqual([(e['id'], e['cli_model'], e['cli_effort']) for e in new['efforts']],
                         [('low', 'gpt-6.3-sol', 'low'), ('medium', 'gpt-6.3-sol', 'medium')])
        self.assertEqual(new, dict(id='gpt-6.3-sol', label='gpt-6.3-sol', resolves_to=None, verified=True, source='t',
                                   unavailable_until=None, unavailable_reason=None, efforts=new['efforts']))
        write('add-model', 'agy', 'x', '--efforts', 'low', '--source', 't', '--cli-model-pattern', '{model}-{effort}')
        effort = model_of(self.current(), 'agy', 'x')['efforts'][0]
        self.assertEqual((effort['cli_model'], effort['cli_effort']), ('x-low', None))
        self.refused('model_exists', 4, 'model', 'catalog', 'add-model', 'codex', 'gpt-6.3-sol', '--efforts', 'low',
                     '--source', 't')
        self.refused('not_deprecated', 4, 'model', 'catalog', 'remove-model', 'claude-code', 'fable')
        out = write('replace-refs', 'claude-code', 'opus', 'sonnet')
        self.assertIn('/defaults/global/spec/0', out['replaced'])
        self.assertIn('/routing/link_defaults/claude-code/spec', out['replaced'])
        self.assertEqual(self.current()['defaults']['global']['spec'][0], dict(harness='claude-code', model='sonnet', effort='high'))
        self.refused('model_referenced', 4, 'model', 'catalog', 'remove-model', 'claude-code', 'sonnet')
        write('deprecate', 'claude-code', 'opus', '--replaced-by', 'sonnet')
        today = dt.datetime.now(TPE).date()
        opus = model_of(self.current(), 'claude-code', 'opus')
        self.assertEqual((opus['deprecated'], opus['replaced_by'], opus['deprecated_since'], opus['remove_after']),
                         (True, 'sonnet', today.isoformat(), (today+dt.timedelta(days=30)).isoformat()))
        self.refused('remove_too_early', 4, 'model', 'catalog', 'remove-model', 'claude-code', 'opus')
        write('deprecate', 'claude-code', 'opus', '--replaced-by', 'sonnet', '--since', '2026-01-01',
              '--remove-after', '2026-01-31')
        error = self.refused('model_in_use', 4, 'model', 'catalog', 'remove-model', 'claude-code', 'opus')
        self.assertEqual(len(error['detail']['tasks']), 1)
        write('remove-model', 'claude-code', 'opus', '--force')
        self.assertEqual([m['id'] for m in self.current()['harnesses'][0]['models']], ['sonnet', 'fable'])
        events = self.audit_events()
        self.assertEqual(len(events), len(written))
        self.assertTrue(all(source == 'track-ui' and task is None for source, task, _ in events))
        self.assertEqual([e.rsplit('op=', 1)[1] for _, _, e in events], written)
        self.assertTrue(events[0][2].startswith('2026-12-06.1 → '+versions[1]+' sha='))
        # Undeprecate and set-model round out the table; a missing model is model_unknown.
        write('undeprecate', 'claude-code', 'sonnet')
        write('set-model', 'claude-code', 'fable', '--label', 'Fable', '--unavailable-until', '2099-01-01T00:00:00+08:00')
        fable = model_of(self.current(), 'claude-code', 'fable')
        self.assertEqual((fable['label'], fable['unavailable_until']), ('Fable', '2099-01-01T00:00:00+08:00'))
        self.refused('model_unknown', 4, 'model', 'catalog', 'set-model', 'claude-code', 'nope', '--label', 'x')
        out = self.ok('model', 'catalog', 'replace-refs', 'claude-code', 'nope', 'sonnet')
        self.assertEqual((out['status'], out['replaced']), ('unchanged', []))
        self.assertEqual(len(self.audit_events()), len(written))

    def test_k8_edit(self):
        script = self.dir/'editor.py'
        script.write_text('import json, sys\n'
                          'path = sys.argv[1]\n'
                          'if sys.argv[0].endswith("bad.py"):\n'
                          '    open(path, "w").write("{bad")\n'
                          'else:\n'
                          '    data = json.load(open(path))\n'
                          '    data["catalog_version"] = "2026-12-06.2"\n'
                          '    data["harnesses"][0]["label"] = "Claude Code（編）"\n'
                          '    json.dump(data, open(path, "w"), ensure_ascii=False)\n')
        bad = self.dir/'bad.py'
        bad.write_text(script.read_text())
        editor = f'{sys.executable} -I {script}'
        out = self.ok('model', 'catalog', 'edit', EDITOR=editor)
        self.assertEqual((out['status'], out['to_version']), ('edited', '2026-12-06.2'))
        self.assertEqual(self.current()['harnesses'][0]['label'], 'Claude Code（編）')
        self.assertEqual(list(self.target.parent.glob('.model-catalog.edit-*.json')), [])
        before = self.target.read_bytes()
        error = self.refused('catalog_invalid', 3, 'model', 'catalog', 'edit', EDITOR=f'{sys.executable} -I {bad}')
        draft = Path(error['detail']['draft'])
        self.assertTrue(draft.exists())
        self.assertEqual(draft.read_text(), '{bad')
        self.assertEqual(self.target.read_bytes(), before)

    def test_validate_and_plain_catalog(self):
        out = self.ok('model', 'catalog', 'validate')
        self.assertEqual((out['status'], out['catalog_version'], out['warnings']), ('ok', '2026-12-06.1', []))
        self.refused('catalog_invalid', 3, 'model', 'catalog', 'validate', str(self.write(raw=b'{')))
        plain = self.ok('model', 'catalog', '--project', 'demo')
        self.assertEqual(plain['routing']['fallback']['global'], {seg: FOUR for seg in SEGS})
        self.assertEqual(plain['path'], str(self.target))
        self.assertFalse(self.backups.exists())


if __name__ == '__main__':
    unittest.main()
