"""Built-in harness presets loader and thin adapter/substrate/guardrail factories."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Set

from .. import registry, spi, transports
from .builtin import (
    ADAPTER_CLASSES,
    GUARDRAIL_FACTORIES,
    AgyAdapter,
    AgyHooksGuardrail,
    AiderAdapter,
    ClaudeCodeAdapter,
    ClaudeExit2Guardrail,
    CodexAdapter,
    CodexExecPolicyGuardrail,
    CursorAdapter,
    GeminiAdapter,
    GenericShellAdapter,
    GrokConfigGuardrail,
    OpenCodeAdapter,
    PresetHarnessAdapter,
    WebhookAdapter,
)
from .substrates import (
    MAX_OUTPUT_BYTES,
    LocalProcessSubstrate,
    OrcaSubstrate,
    build_clean_env,
    kill_process_group,
    resolve_executable,
    validate_argv,
)

PRESETS_SCHEMA = 'tracking-task.harness-presets/1'
PRESETS_PATH = Path(__file__).resolve().parent.parent / 'presets.json'


def _validate_presets_doc(doc: Mapping[str, Any]) -> dict:
    if doc.get('schema') != PRESETS_SCHEMA:
        raise spi.SpiError('presets_invalid', f'Unsupported presets schema; expected {PRESETS_SCHEMA}.')
    registry._reject_credential_keys(doc, 'presets')
    spi.scan_object_recursive(doc, 'presets')
    presets = doc.get('presets')
    if not isinstance(presets, dict) or not presets:
        raise spi.SpiError('presets_invalid', 'presets.json must contain a non-empty presets map.')
    for pid, entry in presets.items():
        spi.check_identifier(pid, 'presets.<id>', spi.HARNESS_ID)
        if not isinstance(entry, dict):
            raise spi.SpiError('presets_invalid', f'Preset "{pid}" must be an object.')
        forbidden = sorted(set(entry) & registry.FORBIDDEN_ADAPTER_KEYS)
        if forbidden:
            raise spi.SpiError('presets_invalid', f'Preset "{pid}" must not hardbind model/effort or cross-dir copy.')
        proj = entry.get('rules_projection') or {}
        if proj.get('copy_to_tool_dirs') is True:
            raise spi.SpiError('presets_invalid', f'Preset "{pid}" must not enable copy_to_tool_dirs.')
        if proj.get('rules_path') != spi.COMMON_RULES_FILE or proj.get('skills_root') != spi.COMMON_SKILLS_DIR:
            raise spi.SpiError('presets_invalid', f'Preset "{pid}" must use AGENTS.md + .agents/skills.')
    return dict(doc)


@lru_cache(maxsize=4)
def _load_presets_cached(path_str: str) -> dict:
    raw = transports.read_regular_file_nofollow(
        path_str, max_bytes=registry.MAX_CONFIG_BYTES, require_owner=False, disallow_group_world_write=False
    )
    doc = registry.parse_strict_json(raw, max_bytes=registry.MAX_CONFIG_BYTES, code='presets_invalid')
    return _validate_presets_doc(doc)


def load_presets(path: Optional[Any] = None) -> dict:
    """Load and validate built-in presets.json via O_NOFOLLOW."""
    target = str(PRESETS_PATH if path is None else Path(path))
    return _load_presets_cached(target)


def canonical_preset_id(harness_or_preset: str, *, path: Optional[Any] = None) -> str:
    """Resolve alias (e.g. claude-code -> claude, gemini-cli -> gemini, generic-shell -> shell)."""
    key = spi.check_identifier(harness_or_preset, 'harness_id', spi.HARNESS_ID)
    doc = load_presets(path)
    aliases = doc.get('aliases') or {}
    return str(aliases.get(key, key))


def harness_family(harness_id: str, *, path: Optional[Any] = None) -> Set[str]:
    """Return the set of equivalent harness IDs (canonical preset + all its aliases) for exclusion checks."""
    canon = canonical_preset_id(harness_id, path=path)
    doc = load_presets(path)
    family: Set[str] = {harness_id, canon}
    preset = (doc.get('presets') or {}).get(canon)
    if isinstance(preset, Mapping):
        for alias in (preset.get('aliases') or []):
            if isinstance(alias, str):
                family.add(alias)
    for alias, target in (doc.get('aliases') or {}).items():
        if target == canon:
            family.add(alias)
    return family


def get_preset(name: str, *, path: Optional[Any] = None) -> Optional[dict]:
    """Return a copy of the preset entry for name (or alias), or None if unknown."""
    canon = canonical_preset_id(name, path=path)
    entry = (load_presets(path).get('presets') or {}).get(canon)
    if entry is None:
        return None
    out = dict(entry)
    out['_preset_id'] = canon
    return out


def list_presets(*, kind: Optional[str] = None, path: Optional[Any] = None) -> List[str]:
    presets = load_presets(path).get('presets') or {}
    if kind is None:
        return sorted(presets.keys())
    return sorted(k for k, v in presets.items() if isinstance(v, Mapping) and v.get('kind') == kind)


def create_adapter(harness_id: str, user_config: Optional[Mapping[str, Any]] = None) -> spi.HarnessAdapter:
    """Instantiate the appropriate thin HarnessAdapter from preset + user overrides."""
    hid = spi.check_identifier(harness_id, 'harness_id', spi.HARNESS_ID)
    preset_ref = (user_config or {}).get('preset') or hid
    preset = get_preset(preset_ref)
    if preset is None:
        return registry.DeclarativeHarnessAdapter(hid, user_config)
    canon = preset['_preset_id']
    cls = ADAPTER_CLASSES.get(canon, PresetHarnessAdapter)
    return cls(hid, preset, user_config)


def create_substrate(substrate_id: str, *, cli_path: Optional[str] = None, enabled: bool = False) -> spi.SubstrateAdapter:
    sid = spi.check_identifier(substrate_id, 'substrate_id', spi.HARNESS_ID)
    if sid == 'local-process':
        return LocalProcessSubstrate()
    if sid == 'orca':
        return OrcaSubstrate(cli_path=cli_path, enabled=enabled)
    raise spi.SpiError('substrate_unsupported', f'Unsupported substrate: {sid}')


def builtin_guardrails() -> Dict[str, spi.GuardrailAdapter]:
    return {gid: factory() for gid, factory in GUARDRAIL_FACTORIES.items()}


__all__ = [
    'ADAPTER_CLASSES',
    'GUARDRAIL_FACTORIES',
    'MAX_OUTPUT_BYTES',
    'PRESETS_PATH',
    'PRESETS_SCHEMA',
    'AgyAdapter',
    'AgyHooksGuardrail',
    'AiderAdapter',
    'ClaudeCodeAdapter',
    'ClaudeExit2Guardrail',
    'CodexAdapter',
    'CodexExecPolicyGuardrail',
    'CursorAdapter',
    'GeminiAdapter',
    'GenericShellAdapter',
    'GrokConfigGuardrail',
    'LocalProcessSubstrate',
    'OpenCodeAdapter',
    'OrcaSubstrate',
    'PresetHarnessAdapter',
    'WebhookAdapter',
    'build_clean_env',
    'builtin_guardrails',
    'canonical_preset_id',
    'create_adapter',
    'create_substrate',
    'get_preset',
    'harness_family',
    'kill_process_group',
    'list_presets',
    'load_presets',
    'resolve_executable',
    'validate_argv',
]
