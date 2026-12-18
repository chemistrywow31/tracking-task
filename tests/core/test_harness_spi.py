"""PR-2C SPI & declarative registry tests: protocols, config precedence, credential isolation,
AGENTS.md/.agents/skills projection, thin guardrails, and not_run + high/advisory contracts."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from ttenv import SRC, load  # noqa: E402,F401

import tt.harnesses as harnesses  # noqa: E402
from tt.harnesses import registry, spi  # noqa: E402


def _make_secrets():
    return dict(
        sk='sk-' + 'testsecret1234567890',
        pem='-----BEGIN ' + 'PRIVATE KEY-----',
        mail='dev' + '@' + 'example.invalid',
        pw='password' + '=topsecret99',
        bearer='Bearer ' + 'AbCdEf1234567890',
        ghp='ghp_' + 'AbCdEf1234567890',
    )


class DummySubstrate:
    substrate_id = 'local-process'

    def probe_occupancy(self, now):
        return spi.SubstrateSnapshot(substrate_id=self.substrate_id, observed_at=now, active_sessions=())

    def start(self, plan, *, cwd):
        return spi.StartedSession(substrate_id=self.substrate_id, handle='proc-1', pid=12345)

    def send_handoff(self, handle, packet_ref, prompt_text):
        return spi.DeliveryReceipt(handle=handle, packet_ref=packet_ref, delivered_at=1000, ok=True)

    def stop(self, handle, *, force=False):
        return None


class HarnessSpiAndRegistryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.home = self.root / 'home'
        (self.home / '.config' / 'tt').mkdir(parents=True, mode=0o700)

    def _write_json(self, path, data, mode=0o600):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding='utf-8')
        path.chmod(mode)
        return path

    def test_protocol_conformance_and_registry(self):
        adapter = registry.DeclarativeHarnessAdapter('claude-code', {
            'transports': ['hook_cli', 'cli_stdio'],
            'argv': ['/usr/bin/env', 'demo', '--task', '{task_id}', '--model', '{cli_model}'],
            'resume_argv': ['/usr/bin/env', 'demo', '--resume', '{session_id}'],
        })
        self.assertIsInstance(adapter, spi.HarnessAdapter)
        sub = DummySubstrate()
        self.assertIsInstance(sub, spi.SubstrateAdapter)
        gr = spi.ThinGuardrailAdapter('thin-check')
        self.assertIsInstance(gr, spi.GuardrailAdapter)
        proj = spi.CommonRuleProjection()
        self.assertIsInstance(proj, spi.RuleProjectionAdapter)

        reg = registry.HarnessRegistry()
        reg.register_adapter(adapter)
        reg.register_substrate(sub)
        reg.register_guardrail(gr)
        self.assertIs(reg.get_adapter('claude-code'), adapter)
        self.assertIs(reg.get_substrate('local-process'), sub)
        self.assertIs(reg.get_guardrail('thin-check'), gr)
        self.assertIn('claude-code', reg.list_adapters())

        plan = adapter.build_launch_plan(
            {'packet_id': 'pkt_01', 'task': {'id': 'task-a'}},
            {'cli_model': 'sonnet', 'effort': 'medium'},
        )
        self.assertEqual(plan.argv, ('/usr/bin/env', 'demo', '--task', 'task-a', '--model', 'sonnet'))
        self.assertFalse(plan.projection.copy_to_tool_dirs)
        self.assertEqual(plan.projection.rules_path, 'AGENTS.md')
        self.assertEqual(plan.projection.skills_root, '.agents/skills')

        resume_plan = adapter.build_launch_plan(
            {'packet_id': 'pkt_01', 'task': {'id': 'task-a'}},
            {'cli_model': 'sonnet'},
            resume_session='sess-99',
        )
        self.assertEqual(resume_plan.argv, ('/usr/bin/env', 'demo', '--resume', 'sess-99'))

    def test_config_precedence_harnesses_json_then_local_json_then_builtin(self):
        local_prof = {
            'harnesses': {
                'schema': registry.SCHEMA,
                'dispatch_mode': 'manual',
                'adapters': {'codex': {'transports': ['hook_cli']}},
            }
        }
        # 1. Built-in default when neither harnesses.json nor local.json["harnesses"] exists.
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop('TT_HARNESSES_CONFIG', None)
            cfg_def, src_def = registry.load_config(profile={}, home=self.home)
        self.assertEqual(src_def, 'builtin_default')
        self.assertEqual(cfg_def['dispatch_mode'], 'propose')
        self.assertEqual(cfg_def['default_substrate'], 'local-process')
        self.assertFalse(cfg_def['hook_http']['enabled'])

        # 2. Falls back to local.json["harnesses"] when ~/.config/tt/harnesses.json is absent.
        cfg_local, src_local = registry.load_config(profile=local_prof, home=self.home)
        self.assertEqual(src_local, 'local_json')
        self.assertEqual(cfg_local['dispatch_mode'], 'manual')
        self.assertIn('codex', cfg_local['adapters'])

        # 3. ~/.config/tt/harnesses.json takes priority over local.json["harnesses"].
        hjson = self._write_json(self.home / '.config' / 'tt' / 'harnesses.json', {
            'schema': registry.SCHEMA,
            'dispatch_mode': 'propose',
            'adapters': {'claude-code': {'transports': ['hook_cli', 'file_inbox']}},
        })
        cfg_file, src_file = registry.load_config(profile=local_prof, home=self.home)
        self.assertEqual(src_file, 'harnesses_json')
        self.assertEqual(cfg_file['dispatch_mode'], 'propose')
        self.assertIn('claude-code', cfg_file['adapters'])
        self.assertNotIn('codex', cfg_file['adapters'])

        # 4. Explicit path overrides harnesses.json.
        exp = self._write_json(self.root / 'explicit.json', {
            'schema': registry.SCHEMA,
            'dispatch_mode': 'auto',
            'adapters': {'agy': {'transports': ['hook_cli']}},
        })
        cfg_exp, src_exp = registry.load_config(path=exp, profile=local_prof, home=self.home)
        self.assertEqual(src_exp, 'explicit')
        self.assertEqual(cfg_exp['dispatch_mode'], 'auto')
        self.assertIn('agy', cfg_exp['adapters'])
        hjson.unlink()

    def test_config_security_credentials_symlink_perms_duplicate_keys_and_no_model_lock(self):
        secs = _make_secrets()
        # Reject forbidden credential keys in config and never echo secret parent keys in error message/detail.
        for bad_key in ('api_key', 'secret', 'hook_token', 'webhook_secret', 'password', 'token'):
            with self.assertRaises(spi.SpiError) as ctx:
                registry.validate_config({'schema': registry.SCHEMA, 'role_policies': {bad_key: 'placeholder'}})
            self.assertEqual(ctx.exception.code, 'credential_in_config')

        with self.assertRaises(spi.SpiError) as ctx:
            registry.validate_config({'schema': registry.SCHEMA, 'role_policies': {secs['sk']: {'token': secs['pw']}}})
        self.assertEqual(ctx.exception.code, 'credential_in_config')
        self.assertNotIn(secs['sk'], ctx.exception.safe_message())
        self.assertNotIn(secs['sk'], json.dumps(ctx.exception.safe_detail()))
        self.assertNotIn(secs['pw'], ctx.exception.safe_message())
        self.assertNotIn(secs['pw'], json.dumps(ctx.exception.safe_detail()))

        # Reject sensitive values (including space-padded!) in config.
        padded_sk = (' ' * 9000) + secs['sk']
        with self.assertRaises(spi.SpiError) as ctx:
            registry.validate_config({'schema': registry.SCHEMA, 'role_policies': {'note': padded_sk}})
        self.assertEqual(ctx.exception.code, 'sensitive_input')

        # Reject hardbinding model/effort or cross-directory copying in adapter config.
        for bad_adapter in (
            {'model': 'opus'},
            {'effort': 'high'},
            {'reasoning_effort': 'high'},
            {'copy_to_tool_dirs': True},
            {'rules_projection': {'copy_to_tool_dirs': True}},
            {'rules_projection': {'rules_path': 'CLAUDE.md'}},
        ):
            with self.assertRaises(spi.SpiError) as ctx:
                registry.validate_config({'schema': registry.SCHEMA, 'adapters': {'claude-code': bad_adapter}})
            self.assertEqual(ctx.exception.code, 'config_invalid')

        # Reject symlink ~/.config/tt/harnesses.json via O_NOFOLLOW.
        real_cfg = self._write_json(self.root / 'real.json', {'schema': registry.SCHEMA})
        link_cfg = self.home / '.config' / 'tt' / 'harnesses.json'
        os.symlink(real_cfg, link_cfg)
        with self.assertRaises(spi.SpiError) as ctx:
            registry.load_config(profile={}, home=self.home)
        self.assertEqual(ctx.exception.code, 'config_unsafe')
        link_cfg.unlink()

        # Reject group/world-writable config file.
        writable = self._write_json(self.root / 'writable.json', {'schema': registry.SCHEMA}, mode=0o666)
        with self.assertRaises(spi.SpiError) as ctx:
            registry.load_config(path=writable, profile={}, home=self.home)
        self.assertEqual(ctx.exception.code, 'config_permission')

        # Reject duplicate JSON keys.
        dup_file = self.root / 'dup.json'
        dup_file.write_text('{"dispatch_mode":"propose","dispatch_mode":"manual"}', encoding='utf-8')
        dup_file.chmod(0o600)
        with self.assertRaises(spi.SpiError) as ctx:
            registry.load_config(path=dup_file, profile={}, home=self.home)
        self.assertEqual(ctx.exception.code, 'config_invalid')

    def test_architect_a_rule_and_skill_projection_common_denominator_nofollow(self):
        ws = self.root / 'workspace'
        ws.mkdir()
        (ws / 'AGENTS.md').write_text('# Repo rules\nFollow tests.\n', encoding='utf-8')
        skill_dir = ws / '.agents' / 'skills' / 'review-check'
        skill_dir.mkdir(parents=True)
        (skill_dir / 'SKILL.md').write_text('# Review Skill\n', encoding='utf-8')

        proj = spi.CommonRuleProjection().project_rules_and_skills(str(ws))
        self.assertEqual(proj.rules_path, 'AGENTS.md')
        self.assertEqual(proj.skills_root, '.agents/skills')
        self.assertFalse(proj.copy_to_tool_dirs)
        self.assertEqual([s.name for s in proj.skills], ['review-check'])
        self.assertEqual(proj.skills[0].path, '.agents/skills/review-check/SKILL.md')
        self.assertEqual(len(proj.skills[0].sha256), 64)
        # Ensure zero extra tool-specific directories or .worklog were created.
        self.assertEqual(sorted(p.name for p in ws.iterdir()), ['.agents', 'AGENTS.md'])

        # Reject symlinked SKILL.md via O_NOFOLLOW.
        outside = self.root / 'outside.md'
        outside.write_text('secret', encoding='utf-8')
        bad_skill = ws / '.agents' / 'skills' / 'evil-skill'
        bad_skill.mkdir(parents=True)
        os.symlink(outside, bad_skill / 'SKILL.md')
        with self.assertRaises(spi.SpiError) as ctx:
            spi.discover_common_projection(str(ws))
        self.assertEqual(ctx.exception.code, 'projection_unsafe')

        # Reject copy_to_tool_dirs=True at dataclass level.
        with self.assertRaises(spi.SpiError):
            spi.RuleSkillProjection(copy_to_tool_dirs=True)

    def test_architect_b_thin_guardrail_allow_ask_deny_stateless(self):
        secs = _make_secrets()
        gr = spi.ThinGuardrailAdapter('thin-sec')
        for dec, expect_blocks in (('allow', False), ('ask', False), ('deny', True)):
            v = gr.evaluate('run_check', {'decision': dec, 'reason_code': f'policy_{dec}', 'summary': f'checked {dec}'})
            self.assertEqual(v.decision, dec)
            self.assertEqual(v.blocks, expect_blocks)
            d = v.to_dict()
            self.assertEqual(d['decision'], dec)

        # Reject invalid guardrail decision.
        with self.assertRaises(spi.SpiError) as ctx:
            spi.GuardrailVerdict.from_raw({'decision': 'lock_worklog', 'reason_code': 'bad', 'summary': 'nope'})
        self.assertEqual(ctx.exception.code, 'invalid_input')

        # Reject space-padded secret in guardrail summary or metadata.
        with self.assertRaises(spi.SpiError) as ctx:
            gr.evaluate('edit', {'decision': 'ask', 'summary': (' ' * 9000) + secs['pw']})
        self.assertEqual(ctx.exception.code, 'sensitive_input')

    def test_architect_c_verification_not_run_and_high_vs_advisory(self):
        secs = _make_secrets()
        # Explicit not_run + advisory only -> non-blocking.
        rep_adv = spi.VerificationReport.from_raw({
            'verified_checks': [{'kind': 'unit', 'cmd': 'unittest', 'exit_code': 0}],
            'not_run': [{'check': 'e2e', 'reason': 'offline sandbox'}],
            'findings': {'high': [], 'advisory': [{'summary': 'Consider splitting helper', 'code': 'style'}]},
        })
        self.assertFalse(rep_adv.has_blocking_findings)
        d = rep_adv.to_dict()
        self.assertEqual(d['not_run'], [{'check': 'e2e', 'reason': 'offline sandbox'}])
        self.assertEqual(len(d['findings']['high']), 0)
        self.assertEqual(len(d['findings']['advisory']), 1)
        self.assertFalse(d['blocking'])

        # Blocking high finding -> blocking=True.
        rep_high = spi.VerificationReport.from_raw({
            'not_run': [],
            'findings': [
                {'severity': 'high', 'summary': 'Missing O_NOFOLLOW check', 'code': 'sec_symlink'},
                {'severity': 'advisory', 'summary': 'Minor naming nit'},
            ],
        })
        self.assertTrue(rep_high.has_blocking_findings)
        self.assertTrue(rep_high.to_dict()['blocking'])
        self.assertEqual(len(rep_high.to_dict()['findings']['high']), 1)
        self.assertEqual(len(rep_high.to_dict()['findings']['advisory']), 1)

        # Unknown severity rejected.
        with self.assertRaises(spi.SpiError) as ctx:
            spi.VerificationReport.from_raw({'findings': [{'severity': 'medium', 'summary': 'invalid bucket'}]})
        self.assertEqual(ctx.exception.code, 'invalid_input')

        # Space-padded secrets in not_run / findings rejected via strip-before-scan.
        for bad in (
            {'not_run': [{'check': 'e2e', 'reason': (' ' * 9000) + secs['sk']}]},
            {'findings': {'high': [(' ' * 9000) + secs['bearer']]}},
            {'findings': {'advisory': [{'summary': (' ' * 9000) + secs['mail']}]}},
        ):
            with self.assertRaises(spi.SpiError) as ctx:
                spi.VerificationReport.from_raw(bad)
            self.assertEqual(ctx.exception.code, 'sensitive_input')

        # parse_output returns RunOutcome carrying VerificationReport (not_run + high/advisory).
        adapter = registry.DeclarativeHarnessAdapter('codex')
        out_line = json.dumps({
            'canonical_event': 'completed',
            'session_id': 'thread-42',
            'summary': 'done',
            'verification': {
                'not_run': [{'check': 'integration', 'reason': 'no network'}],
                'findings': {'high': [], 'advisory': ['Nitpick']},
            },
        }).encode('utf-8')
        outcome = adapter.parse_output(out_line + b'\n', b'', 0)
        self.assertEqual(outcome.canonical_event, 'completed')
        self.assertEqual(outcome.session_id, 'thread-42')
        self.assertEqual(outcome.verification.to_dict()['not_run'][0]['check'], 'integration')
        self.assertFalse(outcome.verification.has_blocking_findings)


if __name__ == '__main__':
    unittest.main()
