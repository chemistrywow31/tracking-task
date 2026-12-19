"""Declarative harness configuration loader and SPI adapter registry.

Config precedence (strictly separated from credentials):
  1. explicit path (--harnesses)
  2. $TT_HARNESSES_CONFIG
  3. local.json["harnesses_config"]
  4. ~/.config/tt/harnesses.json
  5. local.json["harnesses"]
  6. built-in neutral defaults (zero user paths, zero credentials, loopback HTTP disabled)

All file reads use O_NOFOLLOW + fstat (regular file, owner UID, mode & 0o022 == 0, <= 256 KiB).
"""
from __future__ import annotations

from tt import compat
import errno
import json
import os
from pathlib import Path
import re
import stat
from typing import Any, Dict, Mapping, Optional, Tuple

from .. import paths
from . import spi

SCHEMA = 'tracking-task.harnesses/1'
MAX_CONFIG_BYTES = 256 * 1024
DISPATCH_MODES = ('manual', 'propose', 'auto')
NOTIFIER_KINDS = ('sse_broadcast', 'file_inbox', 'webhook', 'orca_mail', 'memory')
OUTPUT_FORMATS = ('json', 'json_last_line', 'ndjson', 'text')
ENV_NAME_RE = re.compile(r'[A-Z_][A-Z0-9_]{0,63}')

# Keys that must NEVER appear in declarative harnesses config (credentials stay in separate 0600 files).
FORBIDDEN_CREDENTIAL_KEYS = frozenset((
    'api_key', 'apikey', 'secret', 'webhook_secret', 'hook_token', 'bearer_token',
    'token', 'password', 'passwd', 'private_key', 'authorization', 'credentials',
    'client_secret', 'access_token', 'refresh_token',
))
# Model and reasoning effort belong in model-catalog.json / runtime route, never hardbound here.
FORBIDDEN_ADAPTER_KEYS = frozenset(('model', 'effort', 'reasoning_effort', 'cli_model', 'copy_to_tool_dirs'))

ALLOWED_TOP_KEYS = frozenset((
    'schema', 'dispatch_mode', 'default_substrate', 'role_policies', 'slot_pools',
    'adapters', 'notifiers', 'hook_http', 'rules_projection', 'guardrails',
))
ALLOWED_ADAPTER_KEYS = frozenset((
    'preset', 'enabled', 'cli_path', 'transports', 'substrate', 'timeout_sec',
    'env_allowlist', 'argv', 'resume_argv', 'output_format', 'event_map',
    'rules_projection', 'guardrails',
))

# Default native-to-canonical event mapping (None = explicitly ignored noise event).
DEFAULT_EVENT_MAP: Dict[str, Optional[str]] = {
    'session_started': 'session_started',
    'sessionstart': 'session_started',
    'session.started': 'session_started',
    'thread.started': 'session_started',
    'progress': 'progress',
    'heartbeat': 'progress',
    'checkpoint': 'progress',
    'turn.progress': 'progress',
    'completed': 'completed',
    'complete': 'completed',
    'stop': 'completed',
    'subagentstop': 'completed',
    'afteragent': 'completed',
    'turn.completed': 'completed',
    'session.idle': 'completed',
    'sessionend': 'completed',
    'blocked': 'blocked',
    'stuck': 'blocked',
    'turn.failed': 'blocked',
    'session.error': 'blocked',
    'error': 'blocked',
    'decision_needed': 'decision_needed',
    'decision': 'decision_needed',
    'notification': 'decision_needed',
    'approval_required': 'decision_needed',
    'quota_limited': 'quota_limited',
    'rate_limited': 'quota_limited',
    'quota_exhausted': 'quota_limited',
    '429': 'quota_limited',
    'noop': None,
    'debug': None,
    'typing': None,
    'precompact': None,
}

DEFAULT_CONFIG: Dict[str, Any] = {
    'schema': SCHEMA,
    'dispatch_mode': 'propose',
    'default_substrate': 'local-process',
    'role_policies': {
        'author': {'prefer_segment': 'dev'},
        'reviewer': {'distinct_from_roles': ['author'], 'readonly_hint': True},
        'spec': {'prefer_segment': 'spec'},
        'fixer': {'prefer_segment': 'dev'},
    },
    'slot_pools': {'global_max': 8, 'pools': {}},
    'adapters': {},
    'notifiers': [{'id': 'sse', 'kind': 'sse_broadcast', 'enabled': True}],
    'hook_http': {'enabled': False, 'token_file': None, 'max_bytes': 65536},
    'rules_projection': {
        'rules_path': spi.COMMON_RULES_FILE,
        'skills_root': spi.COMMON_SKILLS_DIR,
        'copy_to_tool_dirs': False,
    },
    'guardrails': {'mode': 'thin', 'decisions': list(spi.GUARDRAIL_DECISIONS)},
}


def parse_strict_json(raw: bytes, *, max_bytes: int = MAX_CONFIG_BYTES, code: str = 'invalid_json') -> dict:
    if len(raw) > max_bytes:
        raise spi.SpiError('input_too_large', f'JSON payload exceeds {max_bytes} bytes.', http_status=413)
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        raise spi.SpiError(code, 'Payload is not valid UTF-8.', http_status=400) from None

    def no_dups(pairs):
        keys = [k for k, _ in pairs]
        if len(keys) != len(set(keys)):
            raise spi.SpiError(code, 'JSON object contains duplicate keys.', http_status=400)
        return dict(pairs)

    try:
        data = json.loads(text, object_pairs_hook=no_dups)
    except spi.SpiError:
        raise
    except ValueError:
        raise spi.SpiError(code, 'Payload is not valid JSON.', http_status=400) from None
    if not isinstance(data, dict):
        raise spi.SpiError(code, 'Top-level JSON payload must be an object.', http_status=400)
    return data


def _read_config_file(path: Path) -> dict:
    """Open config file with O_NOFOLLOW, verify regular file / owner UID / non-group-world writable."""
    try:
        fd = os.open(str(path), os.O_RDONLY | compat.O_NOFOLLOW)
    except FileNotFoundError:
        raise spi.SpiError('config_missing', 'Harnesses configuration file not found.', exit_code=3) from None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise spi.SpiError('config_unsafe', 'Symlink configuration file is not allowed.', exit_code=4) from None
        raise spi.SpiError('config_permission', 'Unable to open harnesses configuration file.', exit_code=3) from None
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or (info.st_mode & 0o022):
            raise spi.SpiError('config_permission', 'Unsafe harnesses configuration permissions or ownership.', exit_code=4)
        if info.st_size > MAX_CONFIG_BYTES:
            raise spi.SpiError('config_invalid', 'Harnesses configuration exceeds 256 KiB.', exit_code=4)
        raw = stream.read(MAX_CONFIG_BYTES + 1)
    return parse_strict_json(raw, max_bytes=MAX_CONFIG_BYTES, code='config_invalid')


def _reject_credential_keys(obj: Any, path: str = 'config', *, depth: int = 0) -> None:
    if depth > 24:
        raise spi.SpiError('config_invalid', 'Configuration exceeds maximum nesting depth.')
    if isinstance(obj, dict):
        for k, v in obj.items():
            if not isinstance(k, str):
                raise spi.SpiError('config_invalid', 'Configuration keys must be strings.')
            low = k.strip().lower()
            if low in FORBIDDEN_CREDENTIAL_KEYS:
                safe_path = spi.scrub_log_text(path, limit=120)
                raise spi.SpiError(
                    'credential_in_config',
                    f'Credential field "{low}" is forbidden in harnesses config; keep secrets in a 0600 file.',
                    http_status=422,
                    detail=dict(field=f'{safe_path}.{low}'),
                )
            safe_k = '<redacted>' if spi.has_sensitive_data(k) else (k if len(k) <= 48 else '<key>')
            _reject_credential_keys(v, f'{path}.{safe_k}', depth=depth + 1)
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _reject_credential_keys(item, f'{path}[{idx}]', depth=depth + 1)


def _validate_projection_cfg(raw: Any) -> dict:
    base = dict(DEFAULT_CONFIG['rules_projection'])
    if raw is None:
        return base
    if not isinstance(raw, dict):
        raise spi.SpiError('config_invalid', 'rules_projection must be an object.')
    bad = sorted(set(raw) - {'rules_path', 'skills_root', 'copy_to_tool_dirs'})
    if bad:
        raise spi.SpiError('config_invalid', 'Unsupported rules_projection fields.', detail=dict(unknown=bad))
    if raw.get('copy_to_tool_dirs') is True:
        raise spi.SpiError('config_invalid', 'copy_to_tool_dirs cannot be enabled; use AGENTS.md + .agents/skills.')
    if raw.get('rules_path') is not None and raw['rules_path'] != spi.COMMON_RULES_FILE:
        raise spi.SpiError('config_invalid', f'rules_path must be {spi.COMMON_RULES_FILE}.')
    if raw.get('skills_root') is not None and raw['skills_root'] != spi.COMMON_SKILLS_DIR:
        raise spi.SpiError('config_invalid', f'skills_root must be {spi.COMMON_SKILLS_DIR}.')
    return base


def _validate_adapter_entry(harness_id: str, entry: Any) -> dict:
    spi.check_identifier(harness_id, 'adapters.<id>', spi.HARNESS_ID)
    if not isinstance(entry, dict):
        raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" must be an object.')
    hardbound = sorted(set(entry) & FORBIDDEN_ADAPTER_KEYS)
    if hardbound:
        raise spi.SpiError(
            'config_invalid',
            f'Adapter "{harness_id}" must not hardbind model/effort or cross-dir copy.',
            detail=dict(harness=harness_id, forbidden=hardbound),
        )
    unknown = sorted(set(entry) - ALLOWED_ADAPTER_KEYS)
    if unknown:
        raise spi.SpiError('config_invalid', f'Unknown adapter fields for "{harness_id}".', detail=dict(unknown=unknown))
    preset_ref = entry.get('preset', harness_id)
    if not isinstance(preset_ref, str) or not spi.HARNESS_ID.fullmatch(preset_ref):
        raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" has invalid preset id.')
    from . import adapters as adapters_mod
    preset = adapters_mod.get_preset(preset_ref)
    default_enabled = bool(preset.get('default_enabled', True)) if preset else True
    default_transports = list(preset.get('transports') or ['hook_cli']) if preset else ['hook_cli']
    default_substrate = str(preset.get('substrate') or 'local-process') if preset else 'local-process'
    default_timeout = int(preset.get('timeout_sec') or 1800) if preset else 1800
    default_env = list(preset.get('env_allowlist') if preset and preset.get('env_allowlist') is not None else ['PATH', 'HOME', 'LANG'])
    default_fmt = str(preset.get('output_format') or 'json') if preset else 'json'
    out: Dict[str, Any] = dict(
        preset=preset_ref,
        enabled=bool(entry.get('enabled', default_enabled)),
        cli_path=None,
        transports=default_transports,
        substrate=entry.get('substrate', default_substrate),
        timeout_sec=default_timeout,
        env_allowlist=default_env,
        argv=None,
        resume_argv=None,
        output_format=entry.get('output_format', default_fmt),
        event_map={},
        rules_projection=_validate_projection_cfg(entry.get('rules_projection')),
    )
    if out['substrate'] not in spi.SUBSTRATES:
        raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" has unsupported substrate.')
    if out['output_format'] not in OUTPUT_FORMATS:
        raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" has unsupported output_format.')
    cli_path = entry.get('cli_path')
    if cli_path is not None:
        if not (isinstance(cli_path, str) and cli_path and '\0' not in cli_path and Path(cli_path).is_absolute()):
            raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" cli_path must be an absolute path.')
        out['cli_path'] = cli_path
    if 'transports' in entry:
        tr = entry['transports']
        if not (isinstance(tr, list) and tr and all(isinstance(t, str) and t in spi.TRANSPORTS for t in tr)):
            raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" has invalid transports.')
        out['transports'] = list(dict.fromkeys(tr))
    if 'timeout_sec' in entry:
        to = entry['timeout_sec']
        if type(to) is not int or not (10 <= to <= 86400):
            raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" timeout_sec must be 10..86400.')
        out['timeout_sec'] = to
    if 'env_allowlist' in entry:
        al = entry['env_allowlist']
        if not (isinstance(al, list) and all(isinstance(v, str) and ENV_NAME_RE.fullmatch(v) for v in al)):
            raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" env_allowlist must be valid env names.')
        out['env_allowlist'] = list(dict.fromkeys(al))
    for key in ('argv', 'resume_argv'):
        if entry.get(key) is not None:
            av = entry[key]
            if not (isinstance(av, list) and av and all(isinstance(x, str) and x and '\0' not in x for x in av)):
                raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" {key} must be a non-empty string list.')
            if '..' in Path(av[0]).parts:
                raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" {key}[0] cannot contain path traversal.')
            out[key] = list(av)
    if 'event_map' in entry:
        em = entry['event_map']
        if not isinstance(em, dict):
            raise spi.SpiError('config_invalid', f'Adapter "{harness_id}" event_map must be an object.')
        norm_em: Dict[str, Optional[str]] = {}
        for rk, cv in em.items():
            rk_clean = spi.check_text(rk, 128, 'event_map.key').lower()
            if cv is not None and cv not in spi.CANONICAL_EVENTS:
                raise spi.SpiError('config_invalid', f'event_map target "{cv}" is not a canonical event.')
            norm_em[rk_clean] = cv
        out['event_map'] = norm_em
    return out


def validate_config(raw: Any) -> dict:
    """Validate and normalize a declarative harnesses configuration dict (zero credentials)."""
    if not isinstance(raw, dict):
        raise spi.SpiError('config_invalid', 'Harnesses configuration must be an object.')
    _reject_credential_keys(raw)
    spi.scan_object_recursive(raw, 'harnesses_config')
    unknown_top = sorted(set(raw) - ALLOWED_TOP_KEYS)
    if unknown_top:
        raise spi.SpiError('config_invalid', 'Unknown top-level harnesses config keys.', detail=dict(unknown=unknown_top))
    if 'schema' in raw and raw['schema'] != SCHEMA:
        raise spi.SpiError('config_invalid', f'Unsupported harnesses config schema; expected {SCHEMA}.')
    dispatch_mode = raw.get('dispatch_mode', DEFAULT_CONFIG['dispatch_mode'])
    if dispatch_mode not in DISPATCH_MODES:
        raise spi.SpiError('config_invalid', 'dispatch_mode must be manual, propose or auto.')
    default_sub = raw.get('default_substrate', DEFAULT_CONFIG['default_substrate'])
    if default_sub not in spi.SUBSTRATES:
        raise spi.SpiError('config_invalid', 'default_substrate must be a supported substrate id.')

    adapters_raw = raw.get('adapters', {})
    if not isinstance(adapters_raw, dict):
        raise spi.SpiError('config_invalid', 'adapters must be an object.')
    adapters = {hid: _validate_adapter_entry(hid, cfg) for hid, cfg in adapters_raw.items()}

    notifiers_raw = raw.get('notifiers', DEFAULT_CONFIG['notifiers'])
    if not isinstance(notifiers_raw, list):
        raise spi.SpiError('config_invalid', 'notifiers must be a list.')
    notifiers = []
    for item in notifiers_raw:
        if not isinstance(item, dict) or item.get('kind') not in NOTIFIER_KINDS:
            raise spi.SpiError('config_invalid', 'Each notifier must be an object with a supported kind.')
        nid = spi.check_identifier(item.get('id', item['kind']), 'notifiers.id', spi.HARNESS_ID)
        nobj = dict(id=nid, kind=item['kind'], enabled=bool(item.get('enabled', False)))
        if item.get('dir') is not None:
            if not (isinstance(item['dir'], str) and item['dir'] and '\0' not in item['dir']):
                raise spi.SpiError('config_invalid', 'notifier.dir must be a non-empty path string.')
            nobj['dir'] = item['dir']
        if item.get('config_env') is not None:
            if not (isinstance(item['config_env'], str) and ENV_NAME_RE.fullmatch(item['config_env'])):
                raise spi.SpiError('config_invalid', 'notifier.config_env must be a valid env var name.')
            nobj['config_env'] = item['config_env']
        notifiers.append(nobj)

    hook_http_raw = raw.get('hook_http', DEFAULT_CONFIG['hook_http'])
    if not isinstance(hook_http_raw, dict):
        raise spi.SpiError('config_invalid', 'hook_http must be an object.')
    bad_http = sorted(set(hook_http_raw) - {'enabled', 'token_file', 'max_bytes'})
    if bad_http:
        raise spi.SpiError('config_invalid', 'Unsupported hook_http fields.', detail=dict(unknown=bad_http))
    tf = hook_http_raw.get('token_file')
    if tf is not None and not (isinstance(tf, str) and tf and '\0' not in tf and Path(tf).expanduser().is_absolute()):
        raise spi.SpiError('config_invalid', 'hook_http.token_file must be an absolute path.')
    max_b = hook_http_raw.get('max_bytes', 65536)
    if type(max_b) is not int or not (1024 <= max_b <= 65536):
        raise spi.SpiError('config_invalid', 'hook_http.max_bytes must be 1024..65536.')
    hook_http = dict(enabled=bool(hook_http_raw.get('enabled', False)), token_file=tf, max_bytes=max_b)

    role_policies = raw.get('role_policies', DEFAULT_CONFIG['role_policies'])
    if not isinstance(role_policies, dict):
        raise spi.SpiError('config_invalid', 'role_policies must be an object.')
    slot_pools = raw.get('slot_pools', DEFAULT_CONFIG['slot_pools'])
    if not isinstance(slot_pools, dict):
        raise spi.SpiError('config_invalid', 'slot_pools must be an object.')

    return dict(
        schema=SCHEMA,
        dispatch_mode=dispatch_mode,
        default_substrate=default_sub,
        role_policies=dict(role_policies),
        slot_pools=dict(slot_pools),
        adapters=adapters,
        notifiers=notifiers,
        hook_http=hook_http,
        rules_projection=_validate_projection_cfg(raw.get('rules_projection')),
        guardrails=dict(mode='thin', decisions=list(spi.GUARDRAIL_DECISIONS)),
    )


def load_config(*, path: Optional[Any] = None, profile: Optional[Mapping[str, Any]] = None,
                home: Optional[Any] = None) -> Tuple[dict, str]:
    """Load and validate harnesses config with documented precedence. Returns (config_dict, source_label)."""
    prof = paths.profile if profile is None else profile
    home_dir = Path(home).expanduser() if home is not None else Path.home()

    explicit = path or paths.env_get('TT_HARNESSES_CONFIG')
    if explicit:
        cfg_path = Path(explicit).expanduser()
        return validate_config(_read_config_file(cfg_path)), 'explicit'

    prof_file = prof.get('harnesses_config') if isinstance(prof, Mapping) else None
    if prof_file:
        cfg_path = Path(prof_file).expanduser()
        if not cfg_path.is_absolute():
            raise spi.SpiError('config_invalid', 'local.json harnesses_config must be an absolute path.')
        return validate_config(_read_config_file(cfg_path)), 'profile_file'

    default_file = home_dir / '.config' / 'tt' / 'harnesses.json'
    try:
        default_file.lstat()
        has_default_file = True
    except FileNotFoundError:
        has_default_file = False
    except OSError:
        raise spi.SpiError('config_permission', 'Unable to stat harnesses.json.', exit_code=4) from None
    if has_default_file:
        return validate_config(_read_config_file(default_file)), 'harnesses_json'

    inline = prof.get('harnesses') if isinstance(prof, Mapping) else None
    if inline is not None:
        return validate_config(inline), 'local_json'

    return validate_config(DEFAULT_CONFIG), 'builtin_default'


# ---------------------------------------------------------------- Declarative Adapter & Registry

class DeclarativeHarnessAdapter:
    """Generic HarnessAdapter backed by declarative config without hardbinding model/effort."""

    def __init__(self, harness_id: str, config: Optional[Mapping[str, Any]] = None):
        self.harness_id = spi.check_identifier(harness_id, 'harness_id', spi.HARNESS_ID)
        self._cfg = dict(config or {})
        self._event_map: Dict[str, Optional[str]] = dict(DEFAULT_EVENT_MAP)
        for k, v in (self._cfg.get('event_map') or {}).items():
            self._event_map[k.lower()] = v

    def capabilities(self) -> dict:
        transports = list(self._cfg.get('transports') or ['hook_cli'])
        return dict(
            harness_id=self.harness_id,
            supports_resume=bool(self._cfg.get('resume_argv')),
            supports_hooks=True,
            supports_json_stream=self._cfg.get('output_format') in ('json', 'json_last_line', 'ndjson'),
            supports_mcp=True,
            transports=transports,
            rules_projection=dict(
                rules_path=spi.COMMON_RULES_FILE,
                skills_root=spi.COMMON_SKILLS_DIR,
                copy_to_tool_dirs=False,
            ),
            guardrails=dict(mode='thin', decisions=list(spi.GUARDRAIL_DECISIONS)),
        )

    def normalize_hook(self, raw_event: str, payload: dict, meta: dict) -> Optional[spi.CanonicalHookEvent]:
        raw_clean = spi.check_text(raw_event, 128, 'raw_event')
        key = raw_clean.lower()
        canonical = self._event_map.get(key)
        if key not in self._event_map:
            # Explicit payload canonical_event hint only when raw_event isn't mapped.
            hint = payload.get('canonical_event') if isinstance(payload, dict) else None
            if isinstance(hint, str) and hint in spi.CANONICAL_EVENTS:
                canonical = hint
            else:
                return None
        if canonical is None:
            return None

        task_id = meta.get('task_id') or payload.get('task_id') or payload.get('task')
        run_id = meta.get('run_id') or payload.get('run_id') or payload.get('run')
        ext_sess = (
            meta.get('session_id')
            or payload.get('external_session_id')
            or payload.get('session_id')
            or payload.get('thread_id')
            or payload.get('thread-id')
        )
        native_id = payload.get('native_event_id') or payload.get('event_id') or payload.get('turn-id') or payload.get('turn_id')
        occ = payload.get('occurred_at')
        if occ is not None and (type(occ) is not int or occ < 0):
            raise spi.SpiError('invalid_input', 'occurred_at must be a non-negative integer.', detail=dict(field='occurred_at'))

        summary = payload.get('summary') or payload.get('message') or payload.get('last_assistant_message')
        if summary is not None:
            if not isinstance(summary, str):
                raise spi.SpiError('invalid_input', 'summary must be a string.', detail=dict(field='summary'))
            summary = spi.assert_secret_free(summary, 'summary')
            summary = spi.strip_control_chars(summary).strip()[:2000] or None

        blocker_code = payload.get('blocker_code') or payload.get('reason_code')
        if blocker_code is not None:
            blocker_code = spi.check_identifier(blocker_code, 'blocker_code', spi.REASON_CODE)

        ev_raw = payload.get('evidence') if isinstance(payload.get('evidence'), dict) else {}
        ver_src = dict(ev_raw)
        if 'not_run' in payload and 'not_run' not in ver_src:
            ver_src['not_run'] = payload['not_run']
        if 'findings' in payload and 'findings' not in ver_src:
            ver_src['findings'] = payload['findings']
        if 'verified_checks' in payload and 'verified_checks' not in ver_src:
            ver_src['verified_checks'] = payload['verified_checks']
        if isinstance(payload.get('verification'), dict):
            ver_src.update(payload['verification'])
        verification = spi.VerificationReport.from_raw(ver_src)

        guardrail = spi.GuardrailVerdict.from_raw(payload.get('guardrail')) if payload.get('guardrail') is not None else None
        quota_sig = payload.get('quota_signal') if isinstance(payload.get('quota_signal'), dict) else None
        if canonical == 'quota_limited' and quota_sig is None:
            quota_sig = {
                k: payload[k]
                for k in ('state', 'pool', 'remaining_fraction', 'resets_at', 'cooldown_sec', 'detail_code')
                if k in payload
            }
        decision = payload.get('decision') if isinstance(payload.get('decision'), dict) else None

        safe_meta = {}
        if isinstance(payload.get('metadata'), dict):
            spi.scan_object_recursive(payload['metadata'], 'metadata')
            safe_meta = dict(payload['metadata'])

        return spi.CanonicalHookEvent(
            harness=self.harness_id,
            raw_event=raw_clean,
            canonical_event=canonical,
            task_id=spi.check_identifier(task_id, 'task_id', spi.IDENTIFIER) if task_id is not None else None,
            run_id=spi.check_identifier(run_id, 'run_id', spi.RUN_ID_RE) if run_id is not None else None,
            external_session_id=spi.check_text(ext_sess, 256, 'external_session_id') if ext_sess is not None else None,
            native_event_id=spi.check_text(native_id, 128, 'native_event_id') if native_id is not None else None,
            occurred_at=occ,
            summary=summary,
            blocker_code=blocker_code,
            decision=decision,
            quota_signal=quota_sig,
            evidence=dict(ev_raw) if ev_raw else None,
            verification=verification,
            guardrail=guardrail,
            metadata=safe_meta,
        )

    def build_launch_plan(self, packet: dict, route: dict, *, resume_session: Optional[str] = None) -> spi.LaunchPlan:
        """Pure function constructing safe argv from declarative templates and runtime route."""
        template = (self._cfg.get('resume_argv') if resume_session and self._cfg.get('resume_argv')
                    else self._cfg.get('argv'))
        if not template:
            exe = self._cfg.get('cli_path') or self.harness_id
            template = [exe]
        task_id = str((packet.get('task') or {}).get('id') or '')
        pkt_id = str(packet.get('packet_id') or '')
        subs = {
            '{handoff_file}': pkt_id,
            '{task_id}': task_id,
            '{session_id}': resume_session or '',
            '{cli_model}': str(route.get('cli_model') or route.get('model') or ''),
            '{effort}': str(route.get('effort') or ''),
        }
        argv = []
        for token in template:
            val = token
            for placeholder, repl in subs.items():
                if placeholder in val:
                    val = val.replace(placeholder, repl)
            if '\0' in val:
                raise spi.SpiError('invalid_input', 'Launch argument contains NUL byte.')
            argv.append(val)
        return spi.LaunchPlan(
            harness=self.harness_id,
            argv=tuple(argv),
            env_allowlist=tuple(self._cfg.get('env_allowlist') or ('PATH', 'HOME', 'LANG')),
            prompt_text='',
            handoff_ref=pkt_id or None,
            timeout_sec=int(self._cfg.get('timeout_sec') or 1800),
            projection=spi.RuleSkillProjection(),
        )

    def parse_output(self, stdout_bytes: bytes, stderr_bytes: bytes, exit_code: int) -> spi.RunOutcome:
        raw_out = (stdout_bytes or b'')[:MAX_CONFIG_BYTES].decode('utf-8', 'replace')
        raw_err = (stderr_bytes or b'')[:MAX_CONFIG_BYTES].decode('utf-8', 'replace')
        parsed = None
        for line in reversed([ln.strip() for ln in raw_out.splitlines() if ln.strip()]):
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    parsed = obj
                    break
            except ValueError:
                continue
        if parsed is not None:
            spi.scan_object_recursive(parsed, 'output')
            ver = spi.VerificationReport.from_raw(parsed.get('verification') or parsed.get('evidence'))
            gr = spi.GuardrailVerdict.from_raw(parsed.get('guardrail')) if parsed.get('guardrail') is not None else None
            ev = parsed.get('canonical_event')
            if ev not in spi.CANONICAL_EVENTS:
                ev = 'completed' if exit_code == 0 else 'blocked'
            summ = spi.strip_control_chars(str(parsed.get('summary') or '')).strip()[:2000]
            sid = parsed.get('session_id')
            return spi.RunOutcome(
                canonical_event=ev,
                summary=summ,
                session_id=spi.check_text(sid, 256, 'session_id') if isinstance(sid, str) and sid.strip() else None,
                quota_signal=parsed.get('quota_signal') if isinstance(parsed.get('quota_signal'), dict) else None,
                verification=ver,
                guardrail=gr,
                exit_code=int(exit_code),
            )
        summary = spi.scrub_log_text(raw_out.strip() or raw_err.strip() or f'exit={exit_code}', limit=500)
        return spi.RunOutcome(
            canonical_event='completed' if exit_code == 0 else 'blocked',
            summary=summary,
            exit_code=int(exit_code),
        )


class HarnessRegistry:
    """Runtime registry for HarnessAdapter, SubstrateAdapter, GuardrailAdapter, and RuleProjection."""

    def __init__(self, config: Optional[Mapping[str, Any]] = None, *, source: str = 'builtin_default'):
        from . import adapters as adapters_mod
        self.config: dict = validate_config(DEFAULT_CONFIG if config is None else config)
        self.source: str = source
        self._adapters: Dict[str, spi.HarnessAdapter] = {}
        self._substrates: Dict[str, spi.SubstrateAdapter] = {'local-process': adapters_mod.LocalProcessSubstrate()}
        self._guardrails: Dict[str, spi.GuardrailAdapter] = {'default-thin': spi.ThinGuardrailAdapter()}
        self._guardrails.update(adapters_mod.builtin_guardrails())
        self.rule_projection: spi.RuleProjectionAdapter = spi.CommonRuleProjection()

    @classmethod
    def from_environment(cls, *, path: Optional[Any] = None, profile: Optional[Mapping[str, Any]] = None,
                         home: Optional[Any] = None) -> 'HarnessRegistry':
        cfg, src = load_config(path=path, profile=profile, home=home)
        return cls(cfg, source=src)

    def register_adapter(self, adapter: spi.HarnessAdapter) -> None:
        if not isinstance(adapter, spi.HarnessAdapter):
            raise spi.SpiError('invalid_adapter', 'Adapter does not satisfy HarnessAdapter protocol.')
        hid = spi.check_identifier(adapter.harness_id, 'adapter.harness_id', spi.HARNESS_ID)
        self._adapters[hid] = adapter

    def get_adapter(self, harness_id: str) -> spi.HarnessAdapter:
        hid = spi.check_identifier(harness_id, 'harness_id', spi.HARNESS_ID)
        if hid in self._adapters:
            return self._adapters[hid]
        from . import adapters as adapters_mod
        cfg = (self.config.get('adapters') or {}).get(hid)
        return adapters_mod.create_adapter(hid, cfg)

    def list_adapters(self) -> list:
        names = set(self._adapters) | set((self.config.get('adapters') or {}).keys())
        return sorted(names)

    def register_substrate(self, substrate: spi.SubstrateAdapter) -> None:
        if not isinstance(substrate, spi.SubstrateAdapter):
            raise spi.SpiError('invalid_substrate', 'Object does not satisfy SubstrateAdapter protocol.')
        sid = spi.check_identifier(substrate.substrate_id, 'substrate_id', spi.HARNESS_ID)
        self._substrates[sid] = substrate

    def get_substrate(self, substrate_id: Optional[str] = None) -> Optional[spi.SubstrateAdapter]:
        sid = substrate_id or self.config.get('default_substrate', 'local-process')
        return self._substrates.get(sid)

    def register_guardrail(self, guardrail: spi.GuardrailAdapter) -> None:
        if not isinstance(guardrail, spi.GuardrailAdapter):
            raise spi.SpiError('invalid_guardrail', 'Object does not satisfy GuardrailAdapter protocol.')
        gid = spi.check_identifier(guardrail.guardrail_id, 'guardrail_id', spi.HARNESS_ID)
        self._guardrails[gid] = guardrail

    def get_guardrail(self, guardrail_id: str = 'default-thin') -> spi.GuardrailAdapter:
        if guardrail_id not in self._guardrails:
            raise spi.SpiError('guardrail_missing', f'Unknown guardrail adapter: {guardrail_id}')
        return self._guardrails[guardrail_id]
