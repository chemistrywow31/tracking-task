"""Effective model selection is independent of SQLite, UI state and the filesystem."""

import json
import sqlite3
import unittest
from contextlib import closing
from copy import deepcopy

from ttenv import EXAMPLES

from tt import model_config as models
from tt.ui.pipelines import BUILTIN_PIPELINES

BASE = {'runner': 'runner-a', 'model': 'model-a', 'effort': 'medium'}
SECOND = {'runner': 'runner-b', 'model': 'model-b', 'effort': 'high'}
THIRD = {'runner': 'runner-c', 'model': 'model-c', 'effort': 'default'}
LEGACY = {'harness': 'runner-c', 'model': 'model-c', 'effort': 'default'}
PIPELINES = {
    'pipelines': BUILTIN_PIPELINES,
    'project_bindings': {'ops': 'ops-desk', 'media': 'content-studio'},
}


class ModelSelectionTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            'version': 1,
            'revision': 7,
            'default': {**BASE, 'fallback': [SECOND]},
            'stages': {'review': {'effort': 'max', 'fallback': [THIRD]}},
        }

    def resolve(self, stage='review', **kwargs):
        return models.resolve_effective_model_config(
            self.config, pipelines=PIPELINES, stage_key=stage, **kwargs
        )

    def test_precedence_and_field_level_inheritance(self):
        before = deepcopy(self.config)
        for stage, default, scoped, expected, chain, primary, backup in (
            ('dev', {}, {}, BASE, [SECOND], 'global.default', 'global.default'),
            ('review', {}, {}, {**BASE, 'effort': 'max'}, [THIRD], 'global.stage', 'global.stage'),
            (
                'review',
                {'model': 'local'},
                {'effort': 'low', 'fallback': None},
                {**BASE, 'model': 'local', 'effort': 'low'},
                [THIRD],
                'task_override',
                'global.stage',
            ),
            (
                'review',
                {'fallback': [SECOND]},
                {'fallback': None},
                {**BASE, 'effort': 'max'},
                [SECOND],
                'global.stage',
                'task_override',
            ),
            (
                'review',
                {'fallback': [SECOND]},
                {'fallback': []},
                {**BASE, 'effort': 'max'},
                [],
                'global.stage',
                'task_override',
            ),
            (
                'dev',
                {'fallback': []},
                {'model': 'other'},
                {**BASE, 'model': 'other'},
                [],
                'task_override',
                'task_override',
            ),
        ):
            with self.subTest(stage=stage, default=default, scoped=scoped):
                override = {'mode': 'override', 'default': default, 'stages': {stage: scoped}}
                out = self.resolve(stage, task_override=override)
                self.assertEqual(out['effective_model'], expected)
                self.assertEqual(out['effective_fallback'], chain)
                self.assertEqual(out['sources'], {'primary': primary, 'fallback': backup})
                self.assertEqual(
                    out['source'], 'task_override' if 'task_override' in (primary, backup) else 'global'
                )
                self.assertEqual(out['mode'], 'override')
        self.assertEqual(self.config, before)

    def test_ultra_global_task_and_receipt(self):
        self.config['default']['effort'] = 'ultra'
        self.assertEqual(self.resolve('dev')['effective_model']['effort'], 'ultra')
        override = {'mode': 'override', 'stages': {'review': {'effort': 'ultra'}}}
        out = self.resolve(task_override=override)
        self.assertEqual(out['effective_model'], {**BASE, 'effort': 'ultra'})
        self.assertEqual(out['sources']['primary'], 'task_override')
        receipt = {
            **out['effective_model'],
            'status': 'adopted',
            'stage_key': 'review',
            'config_revision': out['config_revision'],
        }
        current = self.resolve(task_override=override, execution_receipt=receipt)
        self.assertEqual(current['execution_status'], 'adopted')
        self.assertEqual(current['execution_receipt'], receipt)

    def test_ultra_legacy_sqlite_primary_and_fallback(self):
        with closing(sqlite3.connect(':memory:')) as db:
            db.row_factory = sqlite3.Row
            links = json.dumps([{**LEGACY, 'effort': 'ultra'}])
            fallback = db.execute('SELECT ? AS links', (links,)).fetchone()
            for origin, rule in [
                ('ui', None),
                ('cli', None),
                ('retarget', None),
                ('default', 'retarget:base'),
            ]:
                row = db.execute(
                    "SELECT 'runner-b' AS harness, 'model-b' AS model, 'ultra' AS effort, "
                    '? AS origin, ? AS default_rule',
                    (origin, rule),
                ).fetchone()
                out = self.resolve(legacy_model=row, legacy_fallback=fallback)
                self.assertEqual(out['effective_model'], {**SECOND, 'effort': 'ultra'})
                self.assertEqual(out['effective_fallback'], [{**THIRD, 'effort': 'ultra'}])
                self.assertEqual(out['sources'], {'primary': 'legacy_task', 'fallback': 'legacy_task'})
                self.assertEqual(out['diagnostics'], [])
                hints = models.format_worker_launch_hints(out)
                self.assertEqual(hints['argv'][-2:], ['--effort', 'ultra'])
                self.assertEqual(hints['fallback'][0][-2:], ['--effort', 'ultra'])

    def test_legacy_bridge_human_only_and_reset(self):
        fallback = {'links': json.dumps([{**LEGACY, 'harness': 'runner-b'}, LEGACY])}
        for origin, rule in [('ui', None), ('cli', None), ('retarget', None), ('default', 'retarget:base')]:
            row = {**LEGACY, 'origin': origin, 'default_rule': rule}
            resolved = self.resolve(legacy_model=row, legacy_fallback=fallback)
            self.assertEqual(resolved['effective_model'], THIRD)
            self.assertEqual(resolved['effective_fallback'], [{**THIRD, 'runner': 'runner-b'}])
            self.assertEqual(resolved['sources'], {'primary': 'legacy_task', 'fallback': 'legacy_task'})
            self.assertEqual(resolved['source'], 'task_override')
            self.assertEqual(resolved['mode'], 'override')
            reset = self.resolve(
                legacy_model=row, legacy_fallback=fallback, task_override={'mode': 'inherit'}
            )
            self.assertEqual(reset, self.resolve())
            modern = self.resolve(
                legacy_model=row,
                legacy_fallback=fallback,
                task_override={'mode': 'override', 'stages': {'dev': SECOND}},
            )
            self.assertEqual(modern['source'], 'global')
        default = {**LEGACY, 'origin': 'default', 'default_rule': 'factory'}
        self.assertEqual(self.resolve(legacy_model=default), self.resolve())
        chain_only = self.resolve(legacy_model=default, legacy_fallback={'links': '[]'})
        self.assertEqual(chain_only['effective_fallback'], [])
        self.assertEqual(chain_only['sources'], {'primary': 'global.stage', 'fallback': 'legacy_task'})
        invalid = self.resolve(
            legacy_model={**LEGACY, 'origin': 'cli', 'model': 'x;bad'}, legacy_fallback={'links': '{'}
        )
        self.assertEqual(invalid['source'], 'global')
        self.assertEqual(
            [d['code'] for d in invalid['diagnostics']], ['invalid_legacy_model', 'invalid_legacy_fallback']
        )

    def test_stage_priority_unknown_and_terminal(self):
        self.assertEqual(self.resolve('test', ledger_stage='deploy', segment='spec')['stage_key'], 'test')
        self.assertEqual(self.resolve(None, ledger_stage='deploy', segment='spec')['stage_key'], 'deploy')
        for project, segment, expected in [
            ('', 'ship', 'review'),
            ('ops', 'dev', 'execute'),
            ('media', 'spec', 'research'),
            ('media', 'ship', 'approve'),
        ]:
            self.assertEqual(self.resolve(None, segment=segment, project=project)['stage_key'], expected)
        unknown = self.resolve('review', project='ops', task_override={'mode': 'override', 'default': THIRD})
        self.assertEqual(unknown['effective_model'], BASE)
        self.assertEqual(unknown['effective_fallback'], [SECOND])
        self.assertEqual(unknown['source'], 'global')
        self.assertEqual(unknown['diagnostics'][0]['code'], 'unknown_stage')
        for result in (
            unknown,
            self.resolve('done'),
            self.resolve(closed=True),
            self.resolve('publish', project='media'),
        ):
            self.assertFalse(result['dispatchable'])
            self.assertEqual(models.format_worker_launch_hints(result), {'argv': [], 'fallback': []})

    def test_schema_and_untrusted_values(self):
        self.assertIsNone(models.STAGE_KEY_RE.match('dev!'))
        self.assertIsNone(models.STAGE_KEY_RE.search('!dev'))
        with self.assertRaises(ValueError):
            models.normalize_task_override({'mode': 'override', 'stages': []})
        for field, value in [
            ('version', True),
            ('version', 2),
            ('revision', -1),
            ('revision', False),
            ('extra', 'x'),
            ('stages', None),
            ('stages', {'bad key': {}}),
            ('default', {'runner': 'partial'}),
        ]:
            with self.assertRaises(ValueError):
                models.normalize_global_config({**self.config, field: value})
        for field, values in [
            ('effort', ['unknown', True, 'auto', 'High']),
            ('runner', ['a' * 65, None, '--flag', 'x y', 'a/b']),
            ('model', ['x' * 129, 'x\n', 'x\u200c', '', 7, *('x' + c for c in ';|&$`<>*(){}"\\')]),
            ('fallback', [[SECOND] * 9, [None], [dict(SECOND, extra='x')], [dict(SECOND, model='x;')], {}]),
        ]:
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    models.normalize_task_override({'mode': 'override', 'default': {field: value}})
        for effort in ('default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'):
            self.assertEqual(
                models.normalize_task_override({'mode': 'override', 'default': {'effort': effort}})[
                    'default'
                ],
                {'effort': effort},
            )
        for invalid in [{}, {'mode': 'unknown'}, {'mode': 'inherit', 'stages': {'dev': {'effort': 'bad'}}}]:
            with self.assertRaises(ValueError):
                models.normalize_task_override(invalid)

    def test_order_dedup_and_safe_argv(self):
        self.config['default']['fallback'] = [BASE, THIRD, SECOND, THIRD, SECOND]
        out = self.resolve('dev')
        self.assertEqual(out['effective_fallback'], [THIRD, SECOND])
        self.assertEqual(
            models.format_worker_launch_hints(out),
            {
                'argv': ['--runner', 'runner-a', '--model', 'model-a', '--effort', 'medium'],
                'fallback': [
                    ['--runner', 'runner-c', '--model', 'model-c'],
                    ['--runner', 'runner-b', '--model', 'model-b', '--effort', 'high'],
                ],
            },
        )
        out = self.resolve('dev', task_override={'mode': 'override', 'default': THIRD})
        self.assertEqual(out['effective_fallback'], [SECOND])
        for field in ('runner', 'model'):
            for marker in ('auto', 'DEFAULT', 'x;bad'):
                spec = {**BASE, field: marker}
                self.assertFalse(models.is_concrete_model_spec(spec))
                out.update(effective_model=spec, effective_fallback=[spec])
                self.assertEqual(models.format_worker_launch_hints(out), {'argv': [], 'fallback': []})
        sample = json.loads((EXAMPLES / 'models.json.example').read_text(encoding='utf-8'))
        self.assertEqual(models.normalize_global_config(sample), sample)
        self.assertEqual(
            models.format_worker_launch_hints(
                models.resolve_effective_model_config(sample, pipelines=PIPELINES, stage_key='dev')
            )['argv'],
            [],
        )

    def test_receipts_only_apply_to_matching_configuration(self):
        out = self.resolve()
        self.assertIsNone(out['execution_receipt'])
        self.assertEqual(out['execution_status'], 'configured')
        for status in ('dispatched', 'adopted', 'fallback_used', 'unsupported'):
            receipt = {
                'status': status,
                'config_revision': out['config_revision'],
                'stage_key': 'review',
                **(THIRD if status == 'fallback_used' else out['effective_model']),
            }
            current = self.resolve(execution_receipt=receipt)
            self.assertEqual(current['execution_status'], status)
            self.assertEqual(current['execution_receipt'], receipt)
        self.config['revision'] += 1
        stale = self.resolve(execution_receipt=receipt)
        self.assertEqual(stale['execution_status'], 'configured')
        self.assertEqual(stale['execution_receipt'], receipt)
        self.assertEqual(stale['diagnostics'][0]['code'], 'historical_receipt')
        with self.assertRaises(ValueError):
            self.resolve(execution_receipt={**receipt, 'status': 'adopted', 'model': 'default'})

    def test_catalog_has_public_suggestions_and_complete_runners(self):
        suggestions = models.default_catalog_suggestions()
        codex_items = [item for item in suggestions if item['runner'] == 'codex']
        self.assertTrue(codex_items)
        self.assertEqual(
            codex_items[0],
            {
                'runner': 'codex',
                'model': 'gpt-5.4',
                'efforts': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            },
        )
        by_runner = {}
        for item in suggestions:
            by_runner.setdefault(item['runner'], []).append(item['model'])
        self.assertIn('claude-opus-4-6', by_runner['claude-code'])
        self.assertIn('claude-sonnet-4-6', by_runner['claude-code'])
        self.assertIn('gemini-2.5-pro', by_runner['agy'])
        self.assertIn('gemini-2.5-pro', by_runner['gemini-cli'])
        self.assertIn('grok-3', by_runner['grok'])
        all_models = {item['model'] for item in suggestions}
        for legacy_codename in ('gpt-6.3-astra', 'gpt-6.2-sol', 'gemini-4-neon', 'claude-opus-5-5', 'fable'):
            self.assertNotIn(legacy_codename, all_models)
        # Returning a fresh copy: mutating suggestions must not affect subsequent calls.
        suggestions[0]['efforts'].append('mutated')
        self.assertNotIn('mutated', models.default_catalog_suggestions()[0]['efforts'])

    def test_translate_orca_launch_and_fallback_launches(self):
        cases = (
            (
                {'runner': 'agy', 'model': 'gemini-2.5-pro', 'effort': 'medium'},
                {
                    'agent': 'antigravity',
                    'model': 'gemini-2.5-pro',
                    'effort': 'medium',
                    'cli_args': ['--agent', 'antigravity', '--model', 'gemini-2.5-pro', '--effort', 'medium'],
                },
            ),
            (
                {'runner': 'claude-code', 'model': 'claude-opus-4-6', 'effort': 'high'},
                {
                    'agent': 'claude',
                    'model': 'claude-opus-4-6',
                    'effort': 'high',
                    'cli_args': ['--agent', 'claude', '--model', 'claude-opus-4-6', '--effort', 'high'],
                },
            ),
            (
                {'runner': 'codex', 'model': 'gpt-5.4', 'effort': 'high'},
                {
                    'agent': 'codex',
                    'model': 'gpt-5.4',
                    'effort': 'high',
                    'cli_args': ['--agent', 'codex', '--model', 'gpt-5.4', '--effort', 'high'],
                },
            ),
            (
                {'runner': 'codex', 'model': 'custom-local-model-v1', 'effort': 'xhigh'},
                {
                    'agent': 'codex',
                    'model': 'custom-local-model-v1',
                    'effort': 'xhigh',
                    'cli_args': ['--agent', 'codex', '--model', 'custom-local-model-v1', '--effort', 'xhigh'],
                },
            ),
            (
                {'runner': 'gemini-cli', 'model': 'gemini-2.5-pro', 'effort': 'default'},
                {
                    'agent': 'gemini',
                    'model': 'gemini-2.5-pro',
                    'effort': 'default',
                    'cli_args': ['--agent', 'gemini', '--model', 'gemini-2.5-pro'],
                },
            ),
            (
                {'runner': 'grok', 'model': 'grok-3', 'effort': 'high'},
                {
                    'agent': 'grok',
                    'model': 'grok-3',
                    'effort': 'high',
                    'cli_args': ['--agent', 'grok', '--model', 'grok-3', '--effort', 'high'],
                },
            ),
            (
                {'runner': 'auto', 'model': 'gpt-5.4', 'effort': 'high'},
                {
                    'agent': 'auto',
                    'model': 'gpt-5.4',
                    'effort': 'high',
                    'cli_args': [],
                },
            ),
            (
                {'runner': 'codex', 'model': 'default', 'effort': 'high'},
                {
                    'agent': 'codex',
                    'model': 'default',
                    'effort': 'high',
                    'cli_args': ['--agent', 'codex'],
                },
            ),
            (
                {'runner': 'codex', 'model': 'auto', 'effort': 'high'},
                {
                    'agent': 'codex',
                    'model': 'auto',
                    'effort': 'high',
                    'cli_args': ['--agent', 'codex'],
                },
            ),
            (
                {'runner': 'unknown-runner', 'model': 'foo', 'effort': 'high'},
                {
                    'agent': 'auto',
                    'model': 'foo',
                    'effort': 'high',
                    'cli_args': [],
                },
            ),
        )
        for spec, expected in cases:
            with self.subTest(spec=spec):
                self.assertEqual(models.translate_orca_launch(spec), expected)

        cfg = {
            'version': 1,
            'revision': 2,
            'default': {
                'runner': 'codex',
                'model': 'gpt-5.4',
                'effort': 'high',
                'fallback': [
                    {'runner': 'agy', 'model': 'gemini-2.5-pro', 'effort': 'medium'},
                    {'runner': 'claude-code', 'model': 'claude-opus-4-6', 'effort': 'default'},
                ],
            },
            'stages': {},
        }
        resolved = models.resolve_effective_model_config(cfg, pipelines=PIPELINES, stage_key='dev')
        self.assertEqual(
            resolved['orca_launch'],
            {
                'agent': 'codex',
                'model': 'gpt-5.4',
                'effort': 'high',
                'cli_args': ['--agent', 'codex', '--model', 'gpt-5.4', '--effort', 'high'],
            },
        )
        self.assertEqual(
            resolved['fallback_launches'],
            [
                {
                    'agent': 'antigravity',
                    'model': 'gemini-2.5-pro',
                    'effort': 'medium',
                    'cli_args': ['--agent', 'antigravity', '--model', 'gemini-2.5-pro', '--effort', 'medium'],
                },
                {
                    'agent': 'claude',
                    'model': 'claude-opus-4-6',
                    'effort': 'default',
                    'cli_args': ['--agent', 'claude', '--model', 'claude-opus-4-6'],
                },
            ],
        )
