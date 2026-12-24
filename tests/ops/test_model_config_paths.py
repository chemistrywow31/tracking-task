"""File and process boundaries for external model configuration."""

import importlib
import multiprocessing
import os
import stat
import sys
import tempfile
import unittest
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from unittest.mock import patch

SRC = Path(__file__).resolve().parents[2] / 'src'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

store = importlib.import_module('tt.model_config_store')
models = importlib.import_module('tt.model_config')
pipelines = importlib.import_module('tt.ui.pipelines')

OVERRIDE = {'mode': 'override', 'default': {'runner': 'runner-b', 'model': 'model-b', 'fallback': []}}
INHERIT = {'mode': 'inherit'}


def _writer(args):
    root, index = args
    options = {'config_dir': root, 'expected_revision': 0, 'request_id': f'write-{index}'}
    store.save_task_override(f'job-{index}', OVERRIDE, ledger_id='one', **options)
    try:
        store.save_global_config(models.default_model_config(), **options)
    except store.RevisionConflictError:
        return 'conflict'
    return 'saved'


class ModelStorageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / 'config'
        self.global_path = self.root / 'models.json'
        self.task_path = self.root / ('task-' + 'model-overrides.json')
        self.location = {'config_dir': self.root, 'db_path': self.base / 'tasks.sqlite3'}
        self.config = models.default_model_config()

    def test_precedence_and_side_effect_free_get(self):
        state = self.base / 'state'
        with patch.dict(os.environ, {'HOME': str(self.base)}, clear=True):
            self.assertEqual(store.resolve_config_dir(), self.base / '.config' / 'tt')
            os.environ['TT_STATE_ROOT'] = str(state)
            self.assertEqual(store.resolve_config_dir(), state / 'config')
            os.environ['TT_CONFIG_DIR'] = str(self.root)
            self.assertEqual(store.resolve_config_dir(), self.root)
            self.assertEqual(store.resolve_config_dir(state), state)
            self.assertEqual(store.load_global_config(), {'config': self.config, 'diagnostics': []})
            task = store.load_task_config('a', ledger_id='example')
            self.assertEqual(
                task, {'revision': 0, 'task_override': None, 'execution_receipt': None, 'diagnostics': []}
            )
            self.assertEqual(store.get_model_config_signature(), '-|-')
            self.assertEqual(list(self.base.iterdir()), [])
        with self.assertRaises(ValueError):
            store.load_task_config('a', config_dir=self.root)

    def test_corrupt_and_invalid_documents_never_overwritten(self):
        self.root.mkdir()
        for bad in (b'{', b'\xff', b'null', b'{"version":2}', b'{"version":1,"version":1,"ledgers":{}}'):
            self.global_path.write_bytes(bad)
            self.task_path.write_bytes(bad)
            snap = store.load_global_config(self.root)
            self.assertEqual(snap['config'], self.config)
            self.assertEqual(snap['diagnostics'][0]['code'], 'invalid_model_config')
            task = store.load_task_config('a', **self.location)
            self.assertEqual(task['task_override'], INHERIT)
            bulk = store.load_task_configs(**self.location)
            self.assertEqual(store.task_config_from_snapshot(bulk, 'a'), task)
            self.assertIn(self.task_path.name, task['diagnostics'][0]['message'])
            with self.assertRaises(store.InvalidConfigError):
                store.save_global_config(
                    self.config, config_dir=self.root, expected_revision=0, request_id='new'
                )
            with self.assertRaises(store.InvalidConfigError):
                store.save_task_override(
                    'a', OVERRIDE, **self.location, expected_revision=0, request_id='new'
                )
            self.assertEqual(self.global_path.read_bytes(), bad)
            self.assertEqual(self.task_path.read_bytes(), bad)

    def test_permissions_atomic_failure_and_signature(self):
        self.root.mkdir(mode=0o755)
        lock = self.root / '.models.json.lock'
        lock.touch()
        lock.chmod(0o644)
        before = store.get_model_config_signature(self.root)
        saved = store.save_global_config(
            self.config, config_dir=self.root, expected_revision=0, request_id='one'
        )
        first = store.get_model_config_signature(self.root)
        self.assertNotEqual(first, before)
        self.assertEqual(saved['config']['revision'], 1)
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
        original = self.global_path.read_bytes()
        with (
            patch.object(store.os, 'replace', side_effect=OSError('disk unavailable')),
            self.assertRaises(OSError),
        ):
            store.save_global_config(
                saved['config'], config_dir=self.root, expected_revision=1, request_id='two'
            )
        self.assertEqual(self.global_path.read_bytes(), original)
        self.assertEqual(store.get_model_config_signature(self.root), first)
        store.save_task_override('a', OVERRIDE, **self.location, expected_revision=0, request_id='one')
        self.assertNotEqual(store.get_model_config_signature(self.root), first)
        self.assertEqual(
            {p.name for p in self.root.iterdir()},
            {'models.json', '.models.json.lock', self.task_path.name, f'.{self.task_path.name}.lock'},
        )
        for path in self.root.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertFalse(self.location['db_path'].exists())

    def test_task_isolation_receipt_and_reset(self):
        store.save_global_config(self.config, config_dir=self.root, expected_revision=0, request_id='start')
        before = self.global_path.read_bytes()
        before_stat = self.global_path.stat()
        other = {**self.location, 'db_path': self.base / 'two.sqlite3'}
        alias = {**self.location, 'db_path': self.base / 'other' / '..' / 'tasks.sqlite3'}
        saved = store.save_task_override(
            'a', OVERRIDE, **self.location, expected_revision=0, request_id='one'
        )
        self.assertEqual(saved['revision'], 1)
        self.assertEqual(store.load_task_config('a', **alias)['task_override'], saved['task_override'])
        self.assertIsNone(store.load_task_config('a', **other)['task_override'])
        self.assertIsNone(store.load_task_config('b', **self.location)['task_override'])
        store.save_task_override('a', INHERIT, **other, expected_revision=0, request_id='one')
        self.assertNotIn(str(self.base), self.task_path.read_text(encoding='utf-8'))
        task = store.load_task_config('a', **self.location)
        config = store.load_global_config(self.root)['config']

        def resolve(entry):
            return models.resolve_effective_model_config(
                config,
                pipelines={'pipelines': pipelines.BUILTIN_PIPELINES},
                stage_key='dev',
                task_override=entry['task_override'],
                execution_receipt=entry['execution_receipt'],
                legacy_model={'origin': 'ui', 'harness': 'old', 'model': 'old', 'effort': 'high'},
            )

        effective = resolve(task)
        self.assertEqual(effective['effective_model']['model'], 'model-b')
        receipt = {
            'status': 'adopted',
            'stage_key': 'dev',
            'config_revision': effective['config_revision'],
            **effective['effective_model'],
        }
        store.save_execution_receipt('a', receipt, **self.location, expected_revision=1, request_id='two')
        self.assertEqual(resolve(store.load_task_config('a', **alias))['execution_status'], 'adopted')
        store.save_task_override('a', INHERIT, **self.location, expected_revision=2, request_id='three')
        reset = resolve(store.load_task_config('a', **self.location))
        self.assertEqual(reset['source'], 'global')
        self.assertEqual(reset['effective_model']['model'], 'default')
        self.assertEqual(reset['execution_status'], 'configured')
        self.assertEqual(reset['execution_receipt'], receipt)
        self.assertIsNone(store.load_task_config('a', **other)['execution_receipt'])
        self.assertEqual(self.global_path.read_bytes(), before)
        self.assertEqual(self.global_path.stat().st_ino, before_stat.st_ino)
        self.assertEqual(store.load_global_config(self.root)['config']['revision'], 1)

    def test_receipt_alone_does_not_create_override_or_global_file(self):
        receipt = {'status': 'dispatched', 'stage_key': 'dev', 'config_revision': 'initial'}
        options = {**self.location, 'request_id': 'dispatch', 'expected_revision': 0}
        store.save_execution_receipt('a', receipt, **options)
        self.assertFalse(self.global_path.exists())
        task = store.load_task_config('a', **self.location)
        self.assertIsNone(task['task_override'])
        self.assertEqual(task['execution_receipt'], receipt)
        self.assertTrue(store.save_execution_receipt('a', receipt, **options)['replayed'])
        with self.assertRaises(store.RevisionConflictError):
            store.save_task_override('a', INHERIT, **options)
        self.assertFalse(self.global_path.exists())

    def test_global_updates_flow_through_reset_but_not_override(self):
        store.save_task_override('a', OVERRIDE, **self.location, expected_revision=0, request_id='set')

        def effective(task_id):
            entry = store.load_task_config(task_id, **self.location)
            return models.resolve_effective_model_config(
                store.load_global_config(self.root)['config'],
                pipelines={'pipelines': pipelines.BUILTIN_PIPELINES},
                stage_key='dev',
                task_override=entry['task_override'],
                legacy_model=(
                    {'origin': 'cli', 'harness': 'legacy', 'model': 'legacy'} if task_id == 'a' else None
                ),
            )

        for revision, model in enumerate(('first', 'second')):
            config = store.load_global_config(self.root)['config']
            config['default'].update(runner='global', model=model)
            store.save_global_config(
                config, config_dir=self.root, expected_revision=revision, request_id=model
            )
            self.assertEqual(effective('b')['effective_model']['model'], model)
            self.assertEqual(effective('a')['effective_model']['model'], 'model-b')
        store.save_task_override('a', INHERIT, **self.location, expected_revision=1, request_id='restore')
        self.assertEqual(effective('a'), effective('b'))
        self.assertEqual(effective('a')['effective_model']['model'], 'second')

    def test_persistent_replay_conflict_and_separate_namespaces(self):
        options = {'expected_revision': 0, 'request_id': 'request-1', 'config_dir': self.root}
        store.save_global_config(self.config, **options)
        store.save_task_override('a', OVERRIDE, ledger_id='one', **options)
        before = store.get_model_config_signature(self.root)
        self.assertTrue(store.save_global_config(self.config, **options)['replayed'])
        self.assertTrue(store.save_task_override('a', OVERRIDE, ledger_id='one', **options)['replayed'])
        self.assertEqual(before, store.get_model_config_signature(self.root))
        for request_id in ('request-1', 'request-2'):
            options['request_id'] = request_id
            with self.assertRaises(store.RevisionConflictError):
                store.save_task_override('a', INHERIT, ledger_id='one', **options)
            with self.assertRaises(store.RevisionConflictError):
                store.save_global_config({**self.config, 'stages': {'dev': {'effort': 'low'}}}, **options)
        self.assertEqual(before, store.get_model_config_signature(self.root))
        with self.assertRaises(ValueError):
            store.save_task_override('a', INHERIT, ledger_id='one', **{**options, 'expected_revision': True})

    def test_sensitive_values_do_not_reach_disk(self):
        secret = 'sk-' + 'q' * 16
        self.config['default']['model'] = secret
        with self.assertRaises(ValueError):
            store.save_global_config(self.config, config_dir=self.root, expected_revision=0, request_id='bad')
        with self.assertRaises(ValueError):
            store.save_task_override(
                'a',
                {'mode': 'override', 'default': {'model': secret}},
                **self.location,
                expected_revision=0,
                request_id='bad',
            )
        with self.assertRaises(ValueError):
            store.save_execution_receipt(
                'a',
                {'status': 'unsupported', 'reason': secret, 'config_revision': '1', 'stage_key': 'dev'},
                **self.location,
                expected_revision=0,
                request_id='bad',
            )
        self.assertFalse(self.global_path.exists())
        self.assertFalse(self.task_path.exists())
        with self.assertRaises(ValueError):
            store.save_task_override('a', INHERIT, **self.location, expected_revision=0, request_id=secret)
        self.assertFalse(self.root.exists())

    def test_process_writers_do_not_lose_updates_or_share_revisions(self):
        with ProcessPoolExecutor(max_workers=4, mp_context=multiprocessing.get_context('spawn')) as workers:
            results = list(workers.map(_writer, [(self.root, i) for i in range(12)]))
        self.assertEqual(results.count('saved'), 1)
        self.assertEqual(results.count('conflict'), 11)
        snapshot = store.load_task_configs(ledger_id='one', config_dir=self.root)
        self.assertEqual(set(snapshot['tasks']), {f'job-{i}' for i in range(12)})
        for i in range(12):
            entry = store.save_task_override(
                f'job-{i}',
                OVERRIDE,
                config_dir=self.root,
                ledger_id='one',
                expected_revision=0,
                request_id=f'write-{i}',
            )
            self.assertTrue(entry['replayed'])
            self.assertEqual(entry['revision'], 1)
