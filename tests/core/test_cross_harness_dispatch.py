"""PR-2D tests: built-in presets/adapters, cross-harness routing/dispatch, offline fake CLIs,
non-author review relay, single-harness degradation, quota fallback + tt.handoff.v1,
dispatch_mode=manual|propose|auto, os.killpg group cleanup, shell=False injection defense,
store.scan() zero-write rejection, parallel/slot/orca degradation, and track route / rpc."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

from ttenv import BIN, EXAMPLES, SRC, load  # noqa: E402

import tt.core_ops as ops  # noqa: E402
import tt.handoff as handoff_mod  # noqa: E402
import tt.migrate as migrate  # noqa: E402
import tt.paths as paths  # noqa: E402
from tt.harnesses import adapters, dispatcher, hooks, registry, spi  # noqa: E402


def _make_secrets():
    return dict(
        sk='sk-' + 'testsecret1234567890',
        pw='password' + '=topsecret99',
        bearer='Bearer ' + 'AbCdEf1234567890',
        ghp='ghp_' + 'AbCdEf1234567890',
        mail='dev' + '@' + 'example.invalid',
    )


def _open_db(path):
    core = load('track')
    db = core['connect'](path)
    migrate.ensure_task_parallel(path)
    migrate.ensure_ai_native(path)
    return db


def _write_exe(path, body):
    path.write_text('#!' + sys.executable + '\n' + body, encoding='utf-8')
    path.chmod(0o700)
    return path


class CrossHarnessDispatchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.home = self.root / 'home'
        (self.home / '.config' / 'tt').mkdir(parents=True, mode=0o700)
        self.ws = self.root / 'workspace'
        self.ws.mkdir(mode=0o700)
        (self.ws / 'AGENTS.md').write_text('# Workspace Rules\nRun tests.\n', encoding='utf-8')
        sdir = self.ws / '.agents' / 'skills' / 'code-review'
        sdir.mkdir(parents=True)
        (sdir / 'SKILL.md').write_text('# Code Review Skill\n', encoding='utf-8')

        self.db_path = self.root / 'tasks.sqlite3'
        self.db = _open_db(self.db_path)
        self.addCleanup(self.db.close)

        # Synthetic catalog with claude-code, codex, agy and fallback chain.
        self.catalog_path = self.root / 'catalog.json'
        cat_data = json.loads((EXAMPLES / 'model-catalog.example.json').read_text(encoding='utf-8'))
        for h in cat_data['harnesses']:
            h['allowed_projects'] = None
            h['unavailable_until'] = None
            for m in h['models']:
                m['unavailable_until'] = None
        cat_data['defaults'] = {
            'dev': [{'harness': 'claude-code', 'model': 'opus', 'effort': 'medium'}],
            'spec': [{'harness': 'agy', 'model': 'gemini-4-carbon', 'effort': 'medium'}],
            'ship': [{'harness': 'claude-code', 'model': 'sonnet', 'effort': 'medium'}],
        }
        cat_data['routing'] = {
            'fallback': {
                'dev': [{'harness': 'codex', 'model': 'gpt-6.2-sol', 'effort': 'medium'},
                        {'harness': 'agy', 'model': 'gemini-4-carbon', 'effort': 'medium'}],
                'spec': [{'harness': 'claude-code', 'model': 'opus', 'effort': 'medium'}],
                'ship': [{'harness': 'codex', 'model': 'gpt-6.2-sol', 'effort': 'medium'}],
            },
            'quota': {
                'ttl_seconds': 900,
                'timeout_seconds': 5,
                'low_below': 0.25,
                'exhausted_below': 0.10,
                'switch_on': ['exhausted'],
                'on_unknown': 'keep',
                'adapters': {'claude-code': 'claude', 'codex': 'codex', 'agy': 'agy'},
                'pools': {'agy': {'gemini-4-carbon': 'gemini'}},
            },
        }
        self.catalog_path.write_text(json.dumps(cat_data), encoding='utf-8')
        self.catalog_path.chmod(0o600)

        self.fake_ok = _write_exe(self.root / 'fake_cli.py', """
import json, os, sys
marker = os.environ.get('TT_MARKER_FILE')
if marker:
    with open(marker, 'a', encoding='utf-8') as f:
        f.write('executed\\n')
stdin_data = '' if sys.stdin.isatty() else sys.stdin.read()
handoff_content = None
for i, arg in enumerate(sys.argv):
    if arg in ('--message-file', '--prompt-file') and i + 1 < len(sys.argv):
        with open(sys.argv[i + 1], 'r', encoding='utf-8') as hf:
            handoff_content = hf.read()
out = {
    'type': 'turn.completed',
    'canonical_event': 'completed',
    'session_id': 'fake-sess-01',
    'summary': 'offline fake run ok',
    'argv': sys.argv[1:],
    'stdin_len': len(stdin_data),
    'handoff_loaded': handoff_content is not None,
    'leaked_secret_env': os.environ.get('TT_UNLISTED_SECRET'),
    'verification': {
        'verified_checks': [{'kind': 'unit', 'cmd': 'fake-test', 'exit_code': 0}],
        'not_run': [{'check': 'live_net', 'reason': 'offline sandbox'}],
        'findings': {'high': [], 'advisory': [{'summary': 'minor style note', 'code': 'style'}]},
    },
}
print(json.dumps(out))
""")

    def _write_harnesses_cfg(self, data, name='harnesses.json'):
        p = self.root / name
        p.write_text(json.dumps(data), encoding='utf-8')
        p.chmod(0o600)
        return p

    def _seed_task(self, tid='t-1', *, project='demo', state='ready', segment='dev', new_project=True, now=1000):
        return ops.intake(self.db, dict(
            task_id=tid, project=project, title=f'Task {tid}', segment=segment,
            state=state, new_project=new_project,
        ), now=now, catalog_path=self.catalog_path)

    def _run_track(self, *cli_args, stdin_text=None):
        env = dict(os.environ, HOME=str(self.home), TT_TEST_SANDBOX='1')
        proc = subprocess.run(
            [str(BIN / 'track'), '--db', str(self.db_path), '--catalog', str(self.catalog_path), *cli_args],
            input=stdin_text, text=True, capture_output=True, env=env, timeout=15,
        )
        return proc

    def test_all_mainstream_presets_projection_guardrails_and_examples(self):
        expected = {'claude', 'codex', 'agy', 'gemini', 'opencode', 'cursor', 'aider', 'shell', 'orca', 'webhook'}
        self.assertEqual(set(adapters.list_presets()), expected)

        # Verify alias resolution and projection invariants on every preset.
        self.assertEqual(adapters.canonical_preset_id('claude-code'), 'claude')
        self.assertEqual(adapters.canonical_preset_id('gemini-cli'), 'gemini')
        self.assertEqual(adapters.canonical_preset_id('generic-shell'), 'shell')

        reg = registry.HarnessRegistry()
        for pid in sorted(expected):
            preset = adapters.get_preset(pid)
            self.assertIsNotNone(preset)
            self.assertFalse(preset['rules_projection']['copy_to_tool_dirs'])
            self.assertEqual(preset['rules_projection']['rules_path'], 'AGENTS.md')
            self.assertEqual(preset['rules_projection']['skills_root'], '.agents/skills')
            self.assertFalse(set(preset) & registry.FORBIDDEN_ADAPTER_KEYS)
            ad = reg.get_adapter(pid)
            self.assertIsInstance(ad, spi.HarnessAdapter)
            caps = ad.capabilities()
            self.assertFalse(caps['rules_projection']['copy_to_tool_dirs'])

        # Claude Code native alias mapping (CLAUDE.md + .claude/skills) without copying duplicate files.
        cc = reg.get_adapter('claude-code')
        self.assertIsInstance(cc, adapters.ClaudeCodeAdapter)
        nmap = cc.native_projection_map()
        self.assertEqual(nmap['rules_path'], 'CLAUDE.md')
        self.assertEqual(nmap['skills_root'], '.claude/skills')
        self.assertFalse(nmap['copy_to_tool_dirs'])
        proj = cc.project_rules_and_skills(str(self.ws))
        self.assertEqual(proj.rules_path, 'AGENTS.md')
        self.assertEqual([s.name for s in proj.skills], ['code-review'])
        self.assertEqual(sorted(p.name for p in self.ws.iterdir()), ['.agents', 'AGENTS.md'])

        # Symlinked presets.json rejected via O_NOFOLLOW.
        sym_presets = self.root / 'sym-presets.json'
        os.symlink(adapters.PRESETS_PATH, sym_presets)
        with self.assertRaises(spi.SpiError) as ctx:
            adapters.load_presets(sym_presets)
        self.assertEqual(ctx.exception.code, 'symlink_rejected')

        # Orca is optional (disabled by default); Webhook is offline by default and refuses dispatch/hooks.
        orca_p = adapters.get_preset('orca')
        self.assertTrue(orca_p['optional'])
        self.assertFalse(orca_p['default_enabled'])
        wh = reg.get_adapter('webhook')
        self.assertTrue(wh.capabilities()['offline_by_default'])
        with self.assertRaises(spi.SpiError) as ctx:
            wh.build_launch_plan({'packet_id': 'p1', 'task': {'id': 't1'}}, {})
        self.assertEqual(ctx.exception.code, 'dispatch_unsupported')
        with self.assertRaises(spi.SpiError) as ctx:
            wh.normalize_hook('completed', {'task_id': 't1'}, {})
        self.assertEqual(ctx.exception.code, 'webhook_disabled')

        # Thin stateless guardrail adapters (agy, claude exit-2, codex execpolicy, grok config.toml ask).
        self.assertEqual(reg.get_guardrail('agy-hooks').evaluate('edit', {'decision': 'ask'}).decision, 'ask')
        cc_deny = reg.get_guardrail('claude-exit2').normalize_report({'exit_code': 2})
        self.assertEqual(cc_deny.decision, 'deny')
        self.assertEqual(cc_deny.severity, 'high')
        self.assertTrue(cc_deny.blocks)
        cx_ask = reg.get_guardrail('codex-execpolicy').normalize_report({'policy': 'prompt', 'reason_code': 'net', 'summary': 'ask'})
        self.assertEqual(cx_ask.decision, 'ask')
        cx_deny = reg.get_guardrail('codex-execpolicy').normalize_report({'policy': 'forbidden', 'reason_code': 'rm', 'summary': 'deny'})
        self.assertEqual(cx_deny.decision, 'deny')
        grok_def = reg.get_guardrail('grok-config').evaluate('shell_cmd', {})
        self.assertEqual(grok_def.decision, 'ask')

        # Open-source examples validate cleanly.
        ex_cfg = json.loads((EXAMPLES / 'harnesses.example.json').read_text(encoding='utf-8'))
        validated = registry.validate_config(ex_cfg)
        self.assertEqual(validated['dispatch_mode'], 'propose')
        self.assertFalse(validated['rules_projection']['copy_to_tool_dirs'])
        for jf in sorted((EXAMPLES / 'hooks').glob('*.json')):
            parsed = json.loads(jf.read_text(encoding='utf-8'))
            self.assertIsInstance(parsed, dict)
            spi.scan_object_recursive(parsed, jf.name)

    def test_non_author_review_relay_claude_to_codex_and_codex_notify(self):
        self._seed_task('rev-1', now=1000)
        ops.claim_task(self.db, dict(
            task_id='rev-1', expect_rev=1,
            actor=dict(harness='claude-code', model='opus', effort='medium', role='author', session_id='cc-s1'),
        ), now=1100, catalog_path=self.catalog_path)
        ops.complete(self.db, dict(
            task_id='rev-1', expect_rev=2, run_id='rev-1-r1', outcome='review',
            evidence=dict(checks=[dict(kind='unit', cmd='test', exit_code=0)]),
        ), now=1200, catalog_path=self.catalog_path)

        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'propose',
            'role_policies': {
                'reviewer': {
                    'distinct_from_roles': ['author'],
                    'preferred_harnesses': ['claude', 'codex', 'agy'],
                    'readonly_hint': True,
                }
            },
            'adapters': {
                'claude': {'preset': 'claude', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'codex': {'preset': 'codex', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'agy': {'preset': 'agy', 'enabled': True, 'cli_path': str(self.fake_ok)},
            },
        })

        # Even though 'claude' is first in preferred_harnesses, author was 'claude-code' (same family) -> must pick codex!
        resp = dispatcher.route_task(
            self.db, dict(task_id='rev-1', role='reviewer', cwd=str(self.ws)),
            now=1300, catalog_path=self.catalog_path, harnesses_path=cfg_path,
        )
        self.assertTrue(resp['ok'])
        self.assertEqual(resp['op'], 'route')
        res = resp['result']
        self.assertEqual(res['action'], 'propose')
        self.assertFalse(res['executed'])
        self.assertTrue(res['proposed'])
        self.assertEqual(res['route']['harness'], 'codex')
        self.assertFalse(res['route']['degraded'])
        self.assertIn('claude-code', res['route']['excluded_by_distinct_role'])
        self.assertTrue(res['route']['handoff_first'])
        self.assertIsNotNone(res['handoff_packet_id'])
        self.assertTrue(handoff_mod.verify_packet(res['handoff_packet']))
        self.assertIsNotNone(res['outbox_id'])
        self.assertEqual(res['launch_plan']['argv'][0], str(self.fake_ok))

        # Verify Codex notify hook normalization maps agent-turn-complete + thread-id cleanly.
        cx = adapters.create_adapter('codex')
        ev = cx.normalize_hook('notify', {
            'type': 'agent-turn-complete',
            'thread-id': 'thr-99',
            'turn-id': 'trn-7',
            'last-assistant-message': 'Review complete with zero high issues.',
            'not_run': [{'check': 'e2e', 'reason': 'offline'}],
            'findings': {'high': [], 'advisory': ['Consider docstring']},
        }, {'task_id': 'rev-1'})
        self.assertEqual(ev.canonical_event, 'completed')
        self.assertEqual(ev.external_session_id, 'thr-99')
        self.assertEqual(ev.verification.to_dict()['not_run'][0]['check'], 'e2e')
        self.assertFalse(ev.verification.has_blocking_findings)

    def test_single_harness_degraded_fallback_warning(self):
        self._seed_task('single-1', now=1000)
        ops.claim_task(self.db, dict(
            task_id='single-1', expect_rev=1,
            actor=dict(harness='claude-code', model='opus', effort='medium', role='author'),
        ), now=1100, catalog_path=self.catalog_path)
        ops.complete(self.db, dict(
            task_id='single-1', expect_rev=2, run_id='single-1-r1', outcome='review',
            evidence=dict(checks=[dict(kind='unit', cmd='test', exit_code=0)]),
        ), now=1200, catalog_path=self.catalog_path)

        # Only claude-code is enabled -> reviewer must degrade with explicit single_harness_fallback warning.
        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'propose',
            'adapters': {
                'claude-code': {'preset': 'claude', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'codex': {'preset': 'codex', 'enabled': False},
            },
        })
        resp = dispatcher.route_task(
            self.db, dict(task_id='single-1', role='reviewer', cwd=str(self.ws)),
            now=1300, catalog_path=self.catalog_path, harnesses_path=cfg_path,
        )
        self.assertTrue(resp['ok'])
        self.assertIn('single_harness_fallback', resp['warnings'])
        self.assertEqual(resp['result']['route']['harness'], 'claude-code')
        self.assertTrue(resp['result']['route']['degraded'])
        self.assertEqual(resp['result']['route']['degraded_reason'], 'only_author_harness_available')
        self.assertNotIn('claude-code', resp['result']['handoff_packet']['to']['exclude_harnesses'])

    def test_quota_exhausted_auto_switches_fallback_and_attaches_handoff(self):
        self._seed_task('q-1', now=1000)
        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'propose',
            'adapters': {
                'claude-code': {'preset': 'claude', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'codex': {'preset': 'codex', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'agy': {'preset': 'agy', 'enabled': True, 'cli_path': str(self.fake_ok)},
            },
        })
        # Report claude-code quota exhaustion via unified hook ingress.
        hres = hooks.ingest_hook(
            self.db, 'claude-code', '429',
            {'state': 'exhausted', 'cooldown_sec': 1800, 'summary': 'claude rate limited'},
            now=1200, config_path=cfg_path,
        )
        self.assertEqual(hres['status'], 'applied')

        resp = dispatcher.route_task(
            self.db, dict(task_id='q-1', role='author', cwd=str(self.ws)),
            now=1250, catalog_path=self.catalog_path, harnesses_path=cfg_path,
        )
        self.assertTrue(resp['ok'])
        rt = resp['result']['route']
        self.assertEqual(rt['status'], 'locked')
        self.assertEqual(rt['harness'], 'codex')
        self.assertTrue(rt['fallback_used'])
        self.assertTrue(rt['quota_switched'])
        self.assertTrue(rt['handoff_first'])
        self.assertIn('quota_fallback_switched', resp['warnings'])
        self.assertTrue(resp['result']['handoff_packet_created'])
        pkt = resp['result']['handoff_packet']
        self.assertEqual(pkt['schema'], 'tt.handoff.v1')
        self.assertEqual(pkt['to']['preferred_harness'], 'codex')
        self.assertTrue(handoff_mod.verify_packet(pkt))
        # Outbox proposal priority escalated to P0 due to quota switch, and zero subprocess executed.
        self.assertFalse(resp['result']['executed'])
        ob = self.db.execute('SELECT priority, kind FROM notification_outbox WHERE id=?', (resp['result']['outbox_id'],)).fetchone()
        self.assertEqual(tuple(ob), ('P0', 'route_proposal'))

    def test_dispatch_modes_manual_propose_auto_guardrails(self):
        self._seed_task('m-1', now=1000)
        marker = self.root / 'ran.marker'
        base_adapters = {
            'codex': {
                'preset': 'codex', 'enabled': True, 'cli_path': str(self.fake_ok),
                'env_allowlist': ['PATH', 'HOME', 'LANG', 'TT_MARKER_FILE'],
            }
        }

        with mock.patch.dict(os.environ, {'TT_MARKER_FILE': str(marker), 'TT_UNLISTED_SECRET': 'never-pass-this'}):
            # 1. manual: computes plan only, zero writes, zero execution.
            cfg_manual = self._write_harnesses_cfg({'schema': registry.SCHEMA, 'dispatch_mode': 'manual', 'adapters': base_adapters}, 'm.json')
            r_man = dispatcher.route_task(
                self.db, dict(task_id='m-1', role='dev', cwd=str(self.ws)),
                now=1100, catalog_path=self.catalog_path, harnesses_path=cfg_manual,
            )
            self.assertEqual(r_man['result']['action'], 'plan')
            self.assertFalse(r_man['result']['executed'])
            self.assertFalse(r_man['result']['proposed'])
            self.assertFalse(marker.exists())
            self.assertEqual(self.db.execute('SELECT count(*) FROM notification_outbox').fetchone()[0], 0)

            # Explicit execute without packet_id or confirm=True is refused!
            with self.assertRaises(ops.OpError) as ctx:
                dispatcher.route_task(
                    self.db, dict(task_id='m-1', action='execute', cwd=str(self.ws)),
                    now=1110, catalog_path=self.catalog_path, harnesses_path=cfg_manual,
                )
            self.assertEqual(ctx.exception.code, 'confirmation_required')
            self.assertFalse(marker.exists())

            # 2. propose (default): generates tt.handoff.v1 + outbox, STILL does not execute!
            cfg_prop = self._write_harnesses_cfg({'schema': registry.SCHEMA, 'dispatch_mode': 'propose', 'adapters': base_adapters}, 'p.json')
            r_prop = dispatcher.route_task(
                self.db, dict(task_id='m-1', role='dev', cwd=str(self.ws)),
                now=1200, catalog_path=self.catalog_path, harnesses_path=cfg_prop,
            )
            self.assertEqual(r_prop['result']['action'], 'propose')
            self.assertFalse(r_prop['result']['executed'])
            self.assertTrue(r_prop['result']['proposed'])
            self.assertFalse(marker.exists())
            pkt_id = r_prop['result']['handoff_packet_id']
            self.assertIsNotNone(pkt_id)

            # Confirm execution via packet_id -> runs fake CLI strictly outside BEGIN IMMEDIATE!
            r_exec = dispatcher.route_task(
                self.db, dict(action='execute', packet_id=pkt_id, cwd=str(self.ws)),
                now=1250, catalog_path=self.catalog_path, harnesses_path=cfg_prop,
            )
            self.assertTrue(r_exec['result']['executed'])
            self.assertTrue(marker.exists())
            ex = r_exec['result']['execution']
            self.assertEqual(ex['exit_code'], 0)
            self.assertFalse(ex['timed_out'])
            self.assertEqual(ex['outcome']['session_id'], 'fake-sess-01')
            self.assertEqual(ex['outcome']['verification']['not_run'][0]['check'], 'live_net')
            self.assertEqual(len(ex['outcome']['verification']['findings']['high']), 0)
            self.assertEqual(len(ex['outcome']['verification']['findings']['advisory']), 1)
            # Handoff packet marked consumed by recorded session.
            prow = self.db.execute('SELECT consumed_at, consumed_by_session FROM handoff_packet WHERE packet_id=?', (pkt_id,)).fetchone()
            self.assertEqual(prow['consumed_at'], 1250)
            self.assertEqual(prow['consumed_by_session'], ex['session_key'])

            # 3. auto: executes automatically when explicitly configured.
            marker.unlink()
            cfg_auto = self._write_harnesses_cfg({'schema': registry.SCHEMA, 'dispatch_mode': 'auto', 'adapters': base_adapters}, 'a.json')
            r_auto = dispatcher.route_task(
                self.db, dict(task_id='m-1', role='dev', cwd=str(self.ws)),
                now=1300, catalog_path=self.catalog_path, harnesses_path=cfg_auto,
            )
            self.assertTrue(r_auto['result']['executed'])
            self.assertTrue(marker.exists())

    def test_os_killpg_timeout_reaps_entire_process_group(self):
        self._seed_task('to-1', now=1000)
        pids_file = self.root / 'pids.json'
        sleeper = _write_exe(self.root / 'fake_sleeper.py', """
import json, os, subprocess, sys, time
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
with open(os.environ['TT_PIDS_FILE'], 'w', encoding='utf-8') as f:
    json.dump({'parent': os.getpid(), 'child': child.pid}, f)
time.sleep(60)
""")
        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {
                'codex': {
                    'preset': 'codex', 'enabled': True, 'cli_path': str(sleeper),
                    'env_allowlist': ['PATH', 'HOME', 'LANG', 'TT_PIDS_FILE'],
                }
            },
        })
        with mock.patch.dict(os.environ, {'TT_PIDS_FILE': str(pids_file)}):
            resp = dispatcher.route_task(
                self.db, dict(task_id='to-1', role='dev', cwd=str(self.ws), timeout_sec=0.4),
                now=1400, catalog_path=self.catalog_path, harnesses_path=cfg_path,
            )
        self.assertTrue(resp['ok'])
        ex = resp['result']['execution']
        self.assertTrue(ex['timed_out'])
        self.assertEqual(ex['outcome']['canonical_event'], 'blocked')
        self.assertIsNotNone(resp['result']['outbox_id'])

        # Wait briefly and verify BOTH parent and spawned grandchild are completely dead!
        self.assertTrue(pids_file.exists())
        pids = json.loads(pids_file.read_text(encoding='utf-8'))
        deadline = time.monotonic() + 2.0
        for label in ('parent', 'child'):
            pid = pids[label]
            alive = True
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                    time.sleep(0.05)
                except ProcessLookupError:
                    alive = False
                    break
            self.assertFalse(alive, f'{label} pid {pid} survived os.killpg timeout cleanup')

    def test_shell_false_injection_defense_and_env_allowlist(self):
        self._seed_task('inj-1', now=1000)
        pwned = self.root / 'pwned.txt'
        capture_file = self.root / 'captured.json'
        cap_cli = _write_exe(self.root / 'fake_capture.py', """
import json, os, sys
cap = os.environ.get('TT_CAPTURE_FILE')
if cap:
    with open(cap, 'w', encoding='utf-8') as f:
        json.dump({'argv': sys.argv[1:], 'leaked': os.environ.get('TT_UNLISTED_SECRET')}, f)
print(json.dumps({'canonical_event': 'completed', 'session_id': 'cap-1', 'summary': 'captured safely'}))
""")
        payload = f"$(touch {pwned}); touch {pwned} && `touch {pwned}` | cat"
        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {
                'gemini-cli': {
                    'preset': 'gemini', 'enabled': True, 'cli_path': str(cap_cli),
                    'env_allowlist': ['PATH', 'HOME', 'LANG', 'TT_CAPTURE_FILE'],
                }
            },
        })
        with mock.patch.dict(os.environ, {'TT_UNLISTED_SECRET': 'must-not-leak', 'TT_CAPTURE_FILE': str(capture_file)}):
            resp = dispatcher.route_task(
                self.db, dict(
                    task_id='inj-1', role='dev', cwd=str(self.ws),
                    next_instruction=payload,
                ),
                now=1500, catalog_path=self.catalog_path, harnesses_path=cfg_path,
            )
        self.assertTrue(resp['ok'])
        self.assertTrue(resp['result']['executed'])
        self.assertFalse(pwned.exists(), 'Shell metacharacters must never be executed')
        captured = json.loads(capture_file.read_text(encoding='utf-8'))
        self.assertIsNone(captured['leaked'])
        self.assertIn('-p', captured['argv'])
        p_idx = captured['argv'].index('-p')
        self.assertIn(payload, captured['argv'][p_idx + 1])

        # Also test Aider --message-file {handoff_file} materialization & cleanup.
        aider_cfg = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {
                'aider': {'preset': 'aider', 'enabled': True, 'cli_path': str(self.fake_ok)},
            },
        }, 'aider.json')
        r_aid = dispatcher.route_task(
            self.db, dict(task_id='inj-1', role='dev', cwd=str(self.ws), next_instruction=payload),
            now=1550, catalog_path=self.catalog_path, harnesses_path=aider_cfg,
        )
        self.assertTrue(r_aid['result']['execution']['handoff_file_used'])
        self.assertFalse(pwned.exists())

    def test_store_scan_rejects_padded_secrets_with_zero_writes(self):
        self._seed_task('sec-1', now=1000)
        secs = _make_secrets()
        leaky_cli = _write_exe(self.root / 'fake_leaky.py', f"""
import json
print((' ' * 9000) + json.dumps({{'canonical_event': 'completed', 'summary': 'leaked {secs["sk"]}'}}))
""")
        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {'codex': {'preset': 'codex', 'enabled': True, 'cli_path': str(leaky_cli)}},
        })

        def counts():
            return tuple(
                self.db.execute(f'SELECT count(*) FROM {tbl}').fetchone()[0]
                for tbl in ('event', 'handoff_packet', 'harness_session', 'notification_outbox')
            )

        before = counts()
        # 1. Space-padded secret in route input -> rejected BEFORE any DB write or subprocess!
        for bad_params in (
            dict(task_id='sec-1', next_instruction=(' ' * 9000) + secs['sk']),
            dict(task_id='sec-1', summary=(' ' * 9000) + secs['pw']),
            dict(task_id='sec-1', resume_session=(' ' * 9000) + secs['bearer']),
        ):
            with self.assertRaises(ops.OpError) as ctx:
                dispatcher.route_task(self.db, bad_params, now=1600, catalog_path=self.catalog_path, harnesses_path=cfg_path)
            self.assertEqual(ctx.exception.code, 'sensitive_input')
            env_str = json.dumps(ctx.exception.envelope())
            for val in secs.values():
                self.assertNotIn(val, env_str)
        self.assertEqual(counts(), before)

        # 2. Space-padded secret in fake CLI stdout -> rejected BEFORE post-exec DB writes!
        # Supply an existing clean packet so zero packets are auto-created during execute.
        pkt_resp = ops.handoff(self.db, dict(
            task_id='sec-1', expect_rev=1, target_role='dev', next_instruction='run clean check',
        ), now=1610, catalog_path=self.catalog_path)
        clean_pkt_id = pkt_resp['result']['packet_id']
        before_exec = counts()
        with self.assertRaises(ops.OpError) as ctx:
            dispatcher.route_task(
                self.db, dict(action='execute', packet_id=clean_pkt_id, cwd=str(self.ws)),
                now=1620, catalog_path=self.catalog_path, harnesses_path=cfg_path,
            )
        self.assertEqual(ctx.exception.code, 'sensitive_input')
        self.assertNotIn(secs['sk'], json.dumps(ctx.exception.envelope()))
        self.assertEqual(counts(), before_exec)

    def test_parallel_conflict_reserved_slots_and_orca_degradation(self):
        # 1. Parallel path overlap blocks auto execution without spawning CLI or writing packet!
        self._seed_task('par-a', now=1000)
        self._seed_task('par-b', new_project=False, now=1001)
        tp_cfg = {
            'domains': {'demo': {'isolated': True}},
            'areas': {},
            'resources': {'full-suite-queue': 1},
            'max_parallel': 4,
        }
        with mock.patch.object(paths, 'task_parallel_config', return_value=tp_cfg):
            from tt.ui import store
            store.scope_write(self.db, self.db.execute("SELECT * FROM task WHERE id='par-a'").fetchone(),
                              dict(revision=0, depends_known=True,
                                   touches=[{'kind': 'path', 'domain': 'demo', 'pattern': 'src/auth/**'}], resources=[]), 1010)
            store.scope_write(self.db, self.db.execute("SELECT * FROM task WHERE id='par-b'").fetchone(),
                              dict(revision=0, depends_known=True,
                                   touches=[{'kind': 'path', 'domain': 'demo', 'pattern': 'src/auth/token.py'}], resources=[]), 1011)
            self.db.commit()
            ops.claim_task(self.db, dict(task_id='par-a', expect_rev=1, actor=dict(harness='claude-code')), now=1020)

            marker = self.root / 'par.marker'
            cfg_path = self._write_harnesses_cfg({
                'schema': registry.SCHEMA,
                'dispatch_mode': 'auto',
                'adapters': {'codex': {'preset': 'codex', 'enabled': True, 'cli_path': str(self.fake_ok),
                                       'env_allowlist': ['PATH', 'HOME', 'LANG', 'TT_MARKER_FILE']}},
            }, 'par.json')
            with mock.patch.dict(os.environ, {'TT_MARKER_FILE': str(marker)}):
                with self.assertRaises(ops.OpError) as ctx:
                    dispatcher.route_task(
                        self.db, dict(task_id='par-b', role='dev', cwd=str(self.ws)),
                        now=1030, catalog_path=self.catalog_path, harnesses_path=cfg_path,
                    )
            self.assertEqual(ctx.exception.code, 'parallel_conflict')
            self.assertIn('overlap', ctx.exception.detail['blockers'])
            self.assertFalse(marker.exists())

        # 2. Reserved review seats + optional Orca degradation to local-process.
        cfg_slots = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'plan' if False else 'manual',
            'default_substrate': 'orca',
            'slot_pools': {
                'global_max': 2,
                'pools': {'dev': {'cap': 2}, 'review': {'cap': 1, 'reserved': True}},
            },
            'adapters': {
                'orca': {'preset': 'orca', 'enabled': False},
                'codex': {'preset': 'codex', 'enabled': True, 'substrate': 'orca'},
            },
        }, 'slots.json')
        # par-a already holds 1 active dev session -> with global_max=2 and 1 reserved review seat, dev has 0 free, review has 1 free!
        r_dev = dispatcher.route_task(
            self.db, dict(task_id='par-b', role='dev', action='plan', cwd=str(self.ws)),
            now=1040, catalog_path=self.catalog_path, harnesses_path=cfg_slots,
        )
        self.assertIn('orca_substrate_unavailable_fallback_local', r_dev['warnings'])
        self.assertEqual(r_dev['result']['slots']['substrate'], 'local-process')
        self.assertFalse(r_dev['result']['slots']['available'])
        self.assertEqual(r_dev['result']['slots']['reason'], 'slot_global_full')

        r_rev = dispatcher.route_task(
            self.db, dict(task_id='par-b', role='reviewer', action='plan', cwd=str(self.ws)),
            now=1040, catalog_path=self.catalog_path, harnesses_path=cfg_slots,
        )
        self.assertTrue(r_rev['result']['slots']['available'])
        self.assertEqual(r_rev['result']['slots']['pool'], 'review')

    def test_cli_track_route_and_rpc_route_envelopes(self):
        self._seed_task('cli-1', now=1000)
        cfg_path = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'propose',
            'adapters': {
                'claude-code': {'preset': 'claude', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'codex': {'preset': 'codex', 'enabled': True, 'cli_path': str(self.fake_ok)},
            },
        }, 'cli.json')

        # 1. `track route plan --task cli-1`
        p_plan = self._run_track('--harnesses', str(cfg_path), 'route', 'plan', '--task', 'cli-1', '--role', 'dev', '--cwd', str(self.ws))
        self.assertEqual(p_plan.returncode, 0, p_plan.stderr)
        d_plan = json.loads(p_plan.stdout)
        self.assertTrue(d_plan['ok'])
        self.assertEqual(d_plan['v'], 1)
        self.assertEqual(d_plan['op'], 'route')
        self.assertEqual(d_plan['result']['action'], 'plan')
        self.assertFalse(d_plan['result']['executed'])

        # 2. `track route --task cli-1` (default propose) -> produces packet_id
        p_prop = self._run_track('route', '--harnesses', str(cfg_path), '--task', 'cli-1', '--role', 'dev', '--cwd', str(self.ws))
        self.assertEqual(p_prop.returncode, 0, p_prop.stderr)
        d_prop = json.loads(p_prop.stdout)
        self.assertEqual(d_prop['result']['action'], 'propose')
        pkt_id = d_prop['result']['handoff_packet_id']
        self.assertIsNotNone(pkt_id)

        # 3. `track route run <packet_id>` -> executes fake CLI cleanly
        p_run = self._run_track('route', 'run', pkt_id, '--harnesses', str(cfg_path), '--cwd', str(self.ws))
        self.assertEqual(p_run.returncode, 0, p_run.stderr)
        d_run = json.loads(p_run.stdout)
        self.assertTrue(d_run['result']['executed'])
        self.assertEqual(d_run['result']['execution']['outcome']['canonical_event'], 'completed')

        # 4. `track rpc` with op='route' returns tt.ai.v1 envelope with req id.
        rpc_in = json.dumps(dict(id='req-route-1', op='route', action='plan', task_id='cli-1', role='reviewer', cwd=str(self.ws))) + '\n'
        p_rpc = self._run_track('--harnesses', str(cfg_path), 'rpc', stdin_text=rpc_in)
        self.assertEqual(p_rpc.returncode, 0, p_rpc.stderr)
        d_rpc = json.loads(p_rpc.stdout.strip())
        self.assertEqual(d_rpc['id'], 'req-route-1')
        self.assertTrue(d_rpc['ok'])
        self.assertEqual(d_rpc['op'], 'route')
        self.assertEqual(d_rpc['result']['action'], 'plan')

    def test_no_catalog_open_source_routing_generic_shell_and_missing_exe_zero_writes(self):
        self._seed_task('oss-1', now=1000)
        ops.claim_task(self.db, dict(
            task_id='oss-1', expect_rev=1,
            actor=dict(harness='claude-code', role='author'),
        ), now=1050)
        ops.complete(self.db, dict(
            task_id='oss-1', expect_rev=2, run_id='oss-1-r1', outcome='review',
            evidence=dict(checks=[dict(kind='unit', cmd='test', exit_code=0)]),
        ), now=1100)

        # Pure harnesses.json without model-catalog.json: claude-code authored, codex exhausted -> lands on agy!
        cfg_nocat = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'propose',
            'adapters': {
                'claude-code': {'preset': 'claude', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'codex': {'preset': 'codex', 'enabled': True, 'cli_path': str(self.fake_ok)},
                'agy': {'preset': 'agy', 'enabled': True, 'cli_path': str(self.fake_ok)},
            },
        }, 'nocat.json')
        hooks.ingest_hook(self.db, 'codex', '429', {'state': 'exhausted', 'cooldown_sec': 1800}, now=1150, config_path=cfg_nocat)

        resp = dispatcher.route_task(
            self.db, dict(task_id='oss-1', role='reviewer', cwd=str(self.ws)),
            now=1200, catalog_path=self.root / 'missing-catalog.json', harnesses_path=cfg_nocat,
        )
        self.assertTrue(resp['ok'])
        self.assertEqual(resp['result']['route']['harness'], 'agy')
        self.assertTrue(resp['result']['route']['quota_switched'])
        self.assertTrue(resp['result']['route']['handoff_first'])
        self.assertIsNone(resp['result']['route']['model'])
        self.assertIsNotNone(resp['result']['handoff_packet_id'])

        # Generic Shell preset with custom argv / resume_argv (strictly shell=False).
        shell_cfg = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {
                'my-shell': {
                    'preset': 'shell',
                    'enabled': True,
                    'argv': [str(self.fake_ok), '--prompt-file', '{handoff_file}', '--task', '{task_id}'],
                    'resume_argv': [str(self.fake_ok), '--resume', '{session_id}', '--prompt-file', '{handoff_file}'],
                }
            },
        }, 'shell.json')
        r_sh = dispatcher.route_task(
            self.db, dict(task_id='oss-1', role='fixer', resume_session='sh-sess-7', cwd=str(self.ws)),
            now=1250, catalog_path=self.root / 'missing-catalog.json', harnesses_path=shell_cfg,
        )
        self.assertTrue(r_sh['result']['executed'])
        self.assertTrue(r_sh['result']['execution']['handoff_file_used'])
        self.assertIn('sh-sess-7', r_sh['result']['launch_plan']['argv'])

        # Missing executable refuses BEFORE creating handoff_packet (zero DB writes!).
        bad_cfg = self._write_harnesses_cfg({
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {
                'agy': {'preset': 'agy', 'enabled': True, 'cli_path': str(self.root / 'does-not-exist-cli')},
            },
        }, 'badexe.json')
        before_pkts = self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0]
        with self.assertRaises(ops.OpError) as ctx:
            dispatcher.route_task(
                self.db, dict(task_id='oss-1', role='fixer', cwd=str(self.ws)),
                now=1300, catalog_path=self.root / 'missing-catalog.json', harnesses_path=bad_cfg,
            )
        self.assertEqual(ctx.exception.code, 'executable_not_found')
        self.assertEqual(self.db.execute('SELECT count(*) FROM handoff_packet').fetchone()[0], before_pkts)


if __name__ == '__main__':
    unittest.main()
