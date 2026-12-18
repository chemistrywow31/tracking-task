"""Thin built-in HarnessAdapter and stateless GuardrailAdapter implementations for mainstream harnesses."""
from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any, Dict, List, Mapping, Optional, Tuple

from ... import handoff as handoff_mod
from .. import registry, spi

RATE_LIMIT_RE = re.compile(r'(?i)\b(?:429|rate[_ -]?limit(?:ed)?|quota[_ -]?exhausted|too many requests|usage limit)\b')
HEX64_RE = re.compile(r'^[a-f0-9]{64}$')
SPEC_SHA_LINE_RE = re.compile(r'\b(?:spec_sha|packet_sha256)=[a-f0-9]{64}\b')
DIGEST_KEYS = frozenset(('packet_sha256', 'group_spec_sha256', 'sha256'))
MAX_OUTPUT_BYTES = 256 * 1024


def _scan_packet_safe(obj: Any, field: str = 'packet', *, depth: int = 0) -> None:
    """Recursively strip and full-scan packet fields; exempt verified 64-hex SHA-256 digest fields only."""
    if depth > 24:
        raise spi.SpiError('invalid_input', f'{field} exceeds nesting depth limit.', detail=dict(field=field))
    if isinstance(obj, str):
        probe = SPEC_SHA_LINE_RE.sub('packet_sha256=<sha256>', obj.strip())
        spi.assert_secret_free(probe, field)
        return
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            if not isinstance(k, str):
                raise spi.SpiError('invalid_input', f'{field} keys must be strings.')
            spi.assert_secret_free(k, f'{field}.<key>')
            if k in DIGEST_KEYS and isinstance(v, str) and HEX64_RE.fullmatch(v):
                continue
            _scan_packet_safe(v, f'{field}.{k}' if len(k) <= 48 else field, depth=depth + 1)
        return
    if isinstance(obj, (list, tuple)):
        for item in obj:
            _scan_packet_safe(item, field, depth=depth + 1)


def _assert_prompt_secret_free(text: str, field: str = 'launch_plan.prompt_text') -> str:
    stripped = text.strip()
    if not stripped:
        return ''
    probe = SPEC_SHA_LINE_RE.sub('spec_sha=<sha256>', stripped)
    spi.assert_secret_free(probe, field)
    return stripped


def _render_prompt_text(packet: Mapping[str, Any]) -> str:
    if not isinstance(packet, Mapping) or not packet:
        return ''
    if packet.get('schema') == handoff_mod.SCHEMA and packet.get('task'):
        text = handoff_mod.render_packet(dict(packet), 'prompt')
    else:
        _scan_packet_safe(packet, 'packet')
        text = spi.canonical_json(dict(packet))
    return _assert_prompt_secret_free(text, 'launch_plan.prompt_text')


def _parse_json_lines(raw_text: str) -> List[dict]:
    objs: List[dict] = []
    for line in raw_text.splitlines():
        s = line.strip()
        if not s or not s.startswith('{'):
            continue
        try:
            obj = json.loads(s)
        except ValueError:
            continue
        if isinstance(obj, dict):
            objs.append(obj)
    return objs


def _extract_verification_and_guardrail(objs: List[dict]) -> Tuple[spi.VerificationReport, Optional[spi.GuardrailVerdict]]:
    ver = spi.VerificationReport()
    gr = None
    for obj in reversed(objs):
        src = obj.get('verification') if isinstance(obj.get('verification'), dict) else obj.get('evidence')
        if isinstance(src, dict) or 'not_run' in obj or 'findings' in obj:
            merged = dict(src) if isinstance(src, dict) else {}
            if 'not_run' in obj and 'not_run' not in merged:
                merged['not_run'] = obj['not_run']
            if 'findings' in obj and 'findings' not in merged:
                merged['findings'] = obj['findings']
            if 'verified_checks' in obj and 'verified_checks' not in merged:
                merged['verified_checks'] = obj['verified_checks']
            ver = spi.VerificationReport.from_raw(merged)
            break
    for obj in reversed(objs):
        if isinstance(obj.get('guardrail'), dict):
            gr = spi.GuardrailVerdict.from_raw(obj['guardrail'])
            break
    return ver, gr


def _safe_session_id(val: Any) -> Optional[str]:
    if isinstance(val, str) and val.strip():
        return spi.check_text(val, 256, 'session_id')
    return None


class PresetHarnessAdapter(registry.DeclarativeHarnessAdapter):
    """Thin preset-backed HarnessAdapter (no hardcoded model/effort, no cross-dir file copying)."""

    preset_id: str = 'shell'

    def __init__(self, harness_id: str, preset: Mapping[str, Any], user_config: Optional[Mapping[str, Any]] = None):
        merged: Dict[str, Any] = dict(preset)
        if user_config:
            for k, v in user_config.items():
                if k == 'event_map' and isinstance(v, Mapping):
                    em = dict(merged.get('event_map') or {})
                    em.update(v)
                    merged['event_map'] = em
                elif v is not None:
                    merged[k] = v
        super().__init__(harness_id, merged)
        self.preset_id = str(preset.get('_preset_id') or self.preset_id)
        self._preset = dict(preset)
        self._user_config = dict(user_config or {})

    def capabilities(self) -> dict:
        base = super().capabilities()
        proj_cfg = dict(self._preset.get('rules_projection') or {})
        rules_proj: Dict[str, Any] = dict(
            rules_path=spi.COMMON_RULES_FILE,
            skills_root=spi.COMMON_SKILLS_DIR,
            copy_to_tool_dirs=False,
        )
        if isinstance(proj_cfg.get('native_alias'), Mapping):
            rules_proj['native_alias'] = dict(proj_cfg['native_alias'])
        base.update(
            preset_id=self.preset_id,
            label=self._preset.get('label', self.harness_id),
            kind=self._preset.get('kind', 'harness'),
            supports_resume=bool(self._cfg.get('resume_argv')),
            supports_mcp=bool(self._preset.get('supports_mcp', True)),
            supports_dispatch=bool(self._preset.get('supports_dispatch', True)),
            optional=bool(self._preset.get('optional', False)),
            offline_by_default=bool(self._preset.get('offline_by_default', False)),
            rules_projection=rules_proj,
            guardrail=dict(self._preset.get('guardrail') or {'kind': 'thin', 'decisions': list(spi.GUARDRAIL_DECISIONS)}),
            quota=dict(self._preset.get('quota') or {}),
        )
        return base

    def project_rules_and_skills(self, workspace_root: str) -> spi.RuleSkillProjection:
        """Read-only O_NOFOLLOW discovery of AGENTS.md + .agents/skills/<name>/SKILL.md (never copies)."""
        return spi.discover_common_projection(workspace_root)

    def _resolve_template(self, resume_session: Optional[str]) -> Tuple[List[str], bool]:
        user_tpl = self._user_config.get('resume_argv') if resume_session else self._user_config.get('argv')
        if user_tpl:
            return list(user_tpl), True
        preset_tpl = self._cfg.get('resume_argv') if (resume_session and self._cfg.get('resume_argv')) else self._cfg.get('argv')
        if preset_tpl:
            return list(preset_tpl), False
        raise spi.SpiError('adapter_argv_missing', f'Adapter "{self.harness_id}" requires an explicit argv template.')

    def build_launch_plan(
        self,
        packet: dict,
        route: dict,
        *,
        resume_session: Optional[str] = None,
        workspace_root: Optional[str] = None,
    ) -> spi.LaunchPlan:
        if not self._preset.get('supports_dispatch', True):
            raise spi.SpiError('dispatch_unsupported', f'Adapter "{self.harness_id}" does not support direct process dispatch.')
        if not isinstance(packet, Mapping) or not isinstance(route, Mapping):
            raise spi.SpiError('invalid_input', 'packet and route must be objects.')
        _scan_packet_safe(packet, 'packet')
        spi.scan_object_recursive(dict(route), 'route')

        tpl, is_custom_tpl = self._resolve_template(resume_session)
        cli_path = self._cfg.get('cli_path')
        if cli_path and (not is_custom_tpl or not Path(tpl[0]).is_absolute()):
            tpl[0] = cli_path

        task_id = str((packet.get('task') or {}).get('id') or route.get('task_id') or '')
        pkt_id = str(packet.get('packet_id') or '')
        cli_model = str(route.get('cli_model') or route.get('model') or '')
        effort = str(route.get('effort') or '')
        handoff_file = route.get('handoff_file')
        if resume_session is not None:
            resume_session = spi.check_text(resume_session, 256, 'resume_session')

        subs = {
            '{task_id}': task_id,
            '{session_id}': resume_session or '',
            '{cli_model}': cli_model,
            '{effort}': effort,
        }
        if handoff_file is not None:
            subs['{handoff_file}'] = spi.check_text(str(handoff_file), 1024, 'handoff_file')

        had_model_ph = any('{cli_model}' in tok for tok in tpl)
        had_effort_ph = any('{effort}' in tok for tok in tpl)

        argv: List[str] = []
        for tok in tpl:
            val = tok
            for ph, repl in subs.items():
                if ph in val:
                    val = val.replace(ph, repl)
            if '\0' in val:
                raise spi.SpiError('invalid_input', 'Launch argument contains NUL byte.')
            argv.append(val)

        # Apply runtime route launch_args (from model-catalog) OR preset model/effort flags, never hardbound defaults.
        if not is_custom_tpl:
            launch_args = route.get('launch_args')
            if isinstance(launch_args, list) and launch_args:
                for tok in launch_args:
                    if not isinstance(tok, str) or '\0' in tok:
                        raise spi.SpiError('invalid_input', 'route.launch_args entries must be NUL-free strings.')
                    argv.append(tok)
            else:
                if cli_model and not had_model_ph:
                    for tok in (self._preset.get('model_args') or []):
                        argv.append(tok.replace('{cli_model}', cli_model))
                if effort and not had_effort_ph:
                    for tok in (self._preset.get('effort_args') or []):
                        argv.append(tok.replace('{effort}', effort))

        prompt_text = _render_prompt_text(packet)
        if not is_custom_tpl and self._preset.get('prompt_delivery') == 'arg' and prompt_text:
            pflag = self._preset.get('prompt_flag')
            if pflag:
                argv.extend([str(pflag), prompt_text])
            else:
                argv.append(prompt_text)

        projection = (
            self.project_rules_and_skills(workspace_root)
            if workspace_root is not None
            else spi.RuleSkillProjection()
        )
        return spi.LaunchPlan(
            harness=self.harness_id,
            argv=tuple(argv),
            env_allowlist=tuple(self._cfg.get('env_allowlist') or ('PATH', 'HOME', 'LANG')),
            prompt_text='' if (not is_custom_tpl and self._preset.get('prompt_delivery') == 'arg') else prompt_text,
            handoff_ref=pkt_id or None,
            timeout_sec=int(self._cfg.get('timeout_sec') or 1800),
            projection=projection,
        )

    def _detect_rate_limit(self, stdout_text: str, stderr_text: str, objs: List[dict]) -> Optional[dict]:
        for obj in reversed(objs):
            if isinstance(obj.get('quota_signal'), dict):
                return dict(obj['quota_signal'])
            ev_type = str(obj.get('type') or obj.get('canonical_event') or '').lower()
            err_msg = str(obj.get('error') or obj.get('message') or obj.get('summary') or '')
            if ev_type == 'quota_limited' or RATE_LIMIT_RE.search(err_msg):
                return dict(state='exhausted', pool='default', detail_code='rate_limited')
        if self._preset.get('quota', {}).get('passive_hook_429') and RATE_LIMIT_RE.search(stderr_text):
            return dict(state='exhausted', pool='default', detail_code='rate_limited')
        return None

    def parse_output(self, stdout_bytes: bytes, stderr_bytes: bytes, exit_code: int) -> spi.RunOutcome:
        full_out = (stdout_bytes or b'').decode('utf-8', 'replace').strip()
        full_err = (stderr_bytes or b'').decode('utf-8', 'replace').strip()
        if full_out and spi.has_sensitive_data(SPEC_SHA_LINE_RE.sub('packet_sha256=<sha256>', full_out)):
            raise spi.SpiError('sensitive_input', 'stdout contains sensitive data.', http_status=422, detail=dict(field='stdout'))
        if full_err and spi.has_sensitive_data(SPEC_SHA_LINE_RE.sub('packet_sha256=<sha256>', full_err)):
            raise spi.SpiError('sensitive_input', 'stderr contains sensitive data.', http_status=422, detail=dict(field='stderr'))
        raw_out = full_out[:MAX_OUTPUT_BYTES]
        raw_err = full_err[:MAX_OUTPUT_BYTES]
        objs = _parse_json_lines(raw_out)
        for obj in objs:
            _scan_packet_safe(obj, 'output')
        ver, gr = _extract_verification_and_guardrail(objs)
        quota_sig = self._detect_rate_limit(raw_out, raw_err, objs)

        sid = None
        summary = ''
        ev = None
        for obj in objs:
            cand_sid = obj.get('session_id') or obj.get('thread_id') or obj.get('thread-id') or obj.get('chat_id')
            if cand_sid and sid is None:
                sid = _safe_session_id(cand_sid)
        for obj in reversed(objs):
            if obj.get('canonical_event') in spi.CANONICAL_EVENTS:
                ev = obj['canonical_event']
            if not summary:
                for key in ('summary', 'result', 'message', 'last_assistant_message'):
                    if isinstance(obj.get(key), str) and obj[key].strip():
                        summary = spi.strip_control_chars(obj[key]).strip()[:2000]
                        break
            if ev and summary:
                break

        if quota_sig is not None and (exit_code != 0 or ev in (None, 'blocked', 'quota_limited')):
            ev = 'quota_limited'
        if ev is None:
            ev = 'completed' if exit_code == 0 else 'blocked'
        if not summary:
            summary = spi.scrub_log_text(raw_out.strip() or raw_err.strip() or f'exit={exit_code}', limit=500)
        return spi.RunOutcome(
            canonical_event=ev,
            summary=summary,
            session_id=sid,
            quota_signal=quota_sig,
            verification=ver,
            guardrail=gr,
            exit_code=int(exit_code),
        )


class ClaudeCodeAdapter(PresetHarnessAdapter):
    """Claude Code adapter: stream-json output, SessionStart/Stop hooks, CLAUDE.md/.claude/skills alias (no copy)."""

    preset_id = 'claude'

    def native_projection_map(self) -> dict:
        return dict(
            rules_path='CLAUDE.md',
            skills_root='.claude/skills',
            source_rules_path=spi.COMMON_RULES_FILE,
            source_skills_root=spi.COMMON_SKILLS_DIR,
            copy_to_tool_dirs=False,
        )


class CodexAdapter(PresetHarnessAdapter):
    """OpenAI Codex CLI adapter: notify hook normalization & codex exec --json NDJSON stream."""

    preset_id = 'codex'

    def normalize_hook(self, raw_event: str, payload: dict, meta: dict) -> Optional[spi.CanonicalHookEvent]:
        body = dict(payload or {})
        if raw_event.strip().lower() == 'notify':
            ntype = str(body.get('type') or '').lower()
            if 'last-assistant-message' in body and 'summary' not in body:
                body['summary'] = body['last-assistant-message']
            if ntype in ('agent-turn-complete', 'turn.completed'):
                raw_event = 'turn.completed'
            elif ntype in ('turn.failed', 'agent-turn-failed'):
                raw_event = 'quota_limited' if RATE_LIMIT_RE.search(str(body.get('summary') or '')) else 'turn.failed'
            elif ntype == 'thread.started':
                raw_event = 'thread.started'
        return super().normalize_hook(raw_event, body, meta)

    def parse_output(self, stdout_bytes: bytes, stderr_bytes: bytes, exit_code: int) -> spi.RunOutcome:
        outcome = super().parse_output(stdout_bytes, stderr_bytes, exit_code)
        raw_out = (stdout_bytes or b'')[:MAX_OUTPUT_BYTES].decode('utf-8', 'replace')
        objs = _parse_json_lines(raw_out)
        for obj in reversed(objs):
            otype = str(obj.get('type') or '')
            if otype == 'turn.failed':
                err_txt = str(obj.get('error') or obj.get('message') or outcome.summary)
                ev = 'quota_limited' if RATE_LIMIT_RE.search(err_txt) else 'blocked'
                qsig = dict(state='exhausted', pool='default', detail_code='rate_limited') if ev == 'quota_limited' else outcome.quota_signal
                return spi.RunOutcome(
                    canonical_event=ev,
                    summary=outcome.summary,
                    session_id=outcome.session_id,
                    quota_signal=qsig,
                    verification=outcome.verification,
                    guardrail=outcome.guardrail,
                    exit_code=outcome.exit_code,
                )
        return outcome


class AgyAdapter(PresetHarnessAdapter):
    """Antigravity (agy) adapter: model-id carries effort (no --effort), dual quota pools."""

    preset_id = 'agy'


class GeminiAdapter(PresetHarnessAdapter):
    """Gemini CLI adapter: -p prompt arg + stream-json output."""

    preset_id = 'gemini'


class OpenCodeAdapter(PresetHarnessAdapter):
    """OpenCode adapter: opencode run --format json + session.idle/session.error hooks."""

    preset_id = 'opencode'


class CursorAdapter(PresetHarnessAdapter):
    """Cursor CLI adapter: agent -p --output-format stream-json."""

    preset_id = 'cursor'


class AiderAdapter(PresetHarnessAdapter):
    """Aider adapter: --message-file {handoff_file} --yes-always --no-auto-commits."""

    preset_id = 'aider'


class GenericShellAdapter(PresetHarnessAdapter):
    """Generic declarative argv adapter (strictly shell=False, never shell string execution)."""

    preset_id = 'shell'


class WebhookAdapter(PresetHarnessAdapter):
    """Explicit-config-only offline-by-default webhook bridge (never dispatches local processes)."""

    preset_id = 'webhook'

    def __init__(self, harness_id: str, preset: Mapping[str, Any], user_config: Optional[Mapping[str, Any]] = None):
        cfg = dict(user_config or {})
        if 'enabled' not in cfg:
            cfg['enabled'] = False
        super().__init__(harness_id, preset, cfg)

    def normalize_hook(self, raw_event: str, payload: dict, meta: dict) -> Optional[spi.CanonicalHookEvent]:
        if not self._cfg.get('enabled', False):
            raise spi.SpiError('webhook_disabled', 'Webhook adapter is offline by default; enable explicitly in config.')
        return super().normalize_hook(raw_event, payload, meta)


ADAPTER_CLASSES = {
    'claude': ClaudeCodeAdapter,
    'codex': CodexAdapter,
    'agy': AgyAdapter,
    'gemini': GeminiAdapter,
    'opencode': OpenCodeAdapter,
    'cursor': CursorAdapter,
    'aider': AiderAdapter,
    'shell': GenericShellAdapter,
    'webhook': WebhookAdapter,
}


# ---------------------------------------------------------------- Thin Stateless Guardrail Adapters

class AgyHooksGuardrail(spi.ThinGuardrailAdapter):
    """Thin adapter for Antigravity .agents/hooks.json (allow/ask/deny only, no .worklog)."""

    config_path = '.agents/hooks.json'

    def __init__(self):
        super().__init__('agy-hooks')


class ClaudeExit2Guardrail(spi.ThinGuardrailAdapter):
    """Thin adapter for Claude Code settings / PreToolUse exit-2 hook (exit 2 -> deny/high)."""

    config_path = '.claude/settings.json'

    def __init__(self):
        super().__init__('claude-exit2')

    def normalize_report(self, raw_report: dict) -> spi.GuardrailVerdict:
        if not isinstance(raw_report, Mapping):
            raise spi.SpiError('invalid_input', 'raw_report must be an object.')
        if 'exit_code' in raw_report and 'decision' not in raw_report:
            ec = raw_report.get('exit_code')
            dec = 'deny' if ec == 2 else ('allow' if ec == 0 else 'ask')
            mapped = dict(raw_report)
            mapped.pop('exit_code', None)
            mapped['decision'] = dec
            mapped.setdefault('reason_code', 'claude_exit2_deny' if ec == 2 else 'claude_hook_' + dec)
            mapped.setdefault('summary', f'Claude PreToolUse hook exited with {ec}')
            return super().normalize_report(mapped)
        return super().normalize_report(dict(raw_report))


class CodexExecPolicyGuardrail(spi.ThinGuardrailAdapter):
    """Thin adapter for Codex execpolicy (.codex/rules: allow | prompt -> ask | forbidden -> deny)."""

    config_path = '.codex/rules'

    def __init__(self):
        super().__init__('codex-execpolicy')

    def normalize_report(self, raw_report: dict) -> spi.GuardrailVerdict:
        if not isinstance(raw_report, Mapping):
            raise spi.SpiError('invalid_input', 'raw_report must be an object.')
        mapped = dict(raw_report)
        pol = str(mapped.pop('policy', mapped.get('decision', ''))).lower()
        if pol == 'forbidden':
            mapped['decision'] = 'deny'
        elif pol == 'prompt':
            mapped['decision'] = 'ask'
        elif pol == 'allow':
            mapped['decision'] = 'allow'
        return super().normalize_report(mapped)


class GrokConfigGuardrail(spi.ThinGuardrailAdapter):
    """Thin adapter for Grok config.toml ask policy (stateless allow/ask/deny, default ask)."""

    config_path = '~/.grok/config.toml'

    def __init__(self):
        super().__init__('grok-config')

    def evaluate(self, action: str, context: dict) -> spi.GuardrailVerdict:
        ctx = dict(context) if isinstance(context, Mapping) else {}
        ctx.setdefault('decision', 'ask')
        return super().evaluate(action, ctx)


GUARDRAIL_FACTORIES = {
    'agy-hooks': AgyHooksGuardrail,
    'claude-exit2': ClaudeExit2Guardrail,
    'codex-execpolicy': CodexExecPolicyGuardrail,
    'grok-config': GrokConfigGuardrail,
}
