"""Pure schema v1 model selection. Callers supply a merged pipeline snapshot and legacy rows."""

import hashlib
import json
import re

STAGE_KEY_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,24}$')
_RUNNER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
_MODEL = re.compile(r'[A-Za-z0-9][A-Za-z0-9_./:+-]{0,127}')
_EFFORTS = ('default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')
_MARKERS = ('auto', 'default')
_FIELDS = {'runner', 'model', 'effort'}

ORCA_AGENT_MAP = {
    'agy': 'antigravity',
    'claude-code': 'claude',
    'codex': 'codex',
    'gemini-cli': 'gemini',
    'grok': 'grok',
    'auto': 'auto',
}

_CODEX_SIX_EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max', 'ultra')
_CLAUDE_EFFORTS = ('low', 'medium', 'high', 'xhigh', 'max')

BUILTIN_CATALOG_SUGGESTIONS = (
    {'runner': 'claude-code', 'model': 'opus', 'efforts': list(_CLAUDE_EFFORTS)},
    {'runner': 'claude-code', 'model': 'sonnet', 'efforts': list(_CLAUDE_EFFORTS)},
    {'runner': 'claude-code', 'model': 'fable', 'efforts': list(_CLAUDE_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6.3-astra', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6.2-sol', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6.2-astra', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6.1-terra', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6.1-sol', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6-astra', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6-sol', 'efforts': list(_CODEX_SIX_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-6-luna', 'efforts': list(_CLAUDE_EFFORTS)},
    {'runner': 'codex', 'model': 'gpt-5.6-luna', 'efforts': list(_CLAUDE_EFFORTS)},
    {'runner': 'agy', 'model': 'gemini-4-neon', 'efforts': ['low', 'medium', 'high', 'xhigh']},
    {'runner': 'agy', 'model': 'gemini-4-carbon', 'efforts': ['low', 'medium', 'high']},
    {'runner': 'agy', 'model': 'gemini-4-hydrogen', 'efforts': ['low', 'medium', 'high', 'xhigh']},
    {'runner': 'agy', 'model': 'gemini-pro-orchestrator-neon', 'efforts': ['default']},
    {'runner': 'agy', 'model': 'gemini-pro-orchestrator', 'efforts': ['default']},
    {'runner': 'agy', 'model': 'gemini-pro-orchestrator-argon', 'efforts': ['default']},
    {'runner': 'agy', 'model': 'claude-opus-5-5', 'efforts': ['low', 'medium', 'high']},
    {'runner': 'agy', 'model': 'claude-sonnet-5-5', 'efforts': ['low', 'medium', 'high']},
    {'runner': 'gemini-cli', 'model': 'auto', 'efforts': ['default']},
    {'runner': 'gemini-cli', 'model': 'gemini-2.5-pro', 'efforts': ['default']},
    {'runner': 'gemini-cli', 'model': 'gemini-3.5-flash', 'efforts': ['default']},
    {'runner': 'gemini-cli', 'model': 'gemini-3.1-flash-lite', 'efforts': ['default']},
)


def default_catalog_suggestions():
    """Return a fresh copy of the canonical portable catalog suggestions."""
    return [
        {'runner': item['runner'], 'model': item['model'], 'efforts': list(item['efforts'])}
        for item in BUILTIN_CATALOG_SUGGESTIONS
    ]


def translate_orca_launch(spec):
    """Deterministically translate a model spec to Orca dispatch agent and CLI flags.

    Never guesses an unmapped runner, never emits `--agent auto`, and only emits
    `--effort` when a concrete `--model` is also present.
    """
    runner = spec.get('runner', 'auto') if isinstance(spec, dict) else 'auto'
    model = spec.get('model', 'default') if isinstance(spec, dict) else 'default'
    effort = spec.get('effort', 'default') if isinstance(spec, dict) else 'default'
    runner_str = runner.strip() if isinstance(runner, str) else ''
    model_str = model.strip() if isinstance(model, str) else ''
    effort_str = effort.strip() if isinstance(effort, str) else ''
    norm_model = model_str or 'default'
    norm_effort = effort_str or 'default'
    agent = ORCA_AGENT_MAP.get(runner_str.lower())
    if not agent or agent == 'auto':
        return {
            'agent': 'auto',
            'model': norm_model,
            'effort': norm_effort,
            'cli_args': [],
        }
    cli_args = ['--agent', agent]
    if model_str and model_str.lower() not in _MARKERS:
        cli_args.extend(['--model', model_str])
        if effort_str and effort_str.lower() not in _MARKERS:
            cli_args.extend(['--effort', effort_str])
    return {
        'agent': agent,
        'model': norm_model,
        'effort': norm_effort,
        'cli_args': cli_args,
    }


def select_pipeline(state, project='', normalized_project=''):
    """Return (blueprint, bound) from a validated snapshot, baseline first."""
    by_id = {p['id']: p for p in state['pipelines']}
    bindings = state.get('project_bindings', {})
    pid = bindings.get((project or '').strip()) or bindings.get(normalized_project)
    if pid in by_id:
        return by_id[pid], True
    default = state.get('default_pipeline')
    key = default.strip().lower() if isinstance(default, str) else None
    return by_id.get(key, state['pipelines'][0]), False


def default_model_config():
    return {
        'version': 1,
        'revision': 0,
        'stages': {},
        'default': {'runner': 'auto', 'model': 'default', 'effort': 'medium', 'fallback': []},
    }


def _object(value, allowed=None, required=()):
    if (
        not isinstance(value, dict)
        or (allowed is not None and value.keys() - allowed)
        or set(required) - value.keys()
    ):
        raise ValueError('invalid model configuration fields')


def _check(value, pattern, field):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError(f'invalid {field}')
    return value


def _primary(spec):
    result = {}
    for key, pattern in (('runner', _RUNNER), ('model', _MODEL)):
        if key in spec:
            value = _check(spec[key], pattern, key)
            result[key] = value.lower() if value.lower() in _MARKERS else value
    if 'effort' in spec:
        if spec['effort'] not in _EFFORTS:
            raise ValueError('invalid effort')
        result['effort'] = spec['effort']
    return result


def _chain(items, primary=None):
    if not isinstance(items, list) or len(items) > 8:
        raise ValueError('fallback must contain at most eight candidates')
    chain = []
    for item in items:
        _object(item, _FIELDS, _FIELDS)
        link = _primary(item)
        if link != primary and link not in chain:
            chain.append(link)
    return chain


def _rule(value, *, complete=False):
    _object(value, _FIELDS | {'fallback'}, _FIELDS if complete else ())
    rule = _primary(value)
    if value.get('fallback') is not None:
        rule['fallback'] = _chain(value['fallback'], rule)
    elif complete:
        rule['fallback'] = []
    return rule


def _stages(stages):
    _object(stages)
    return {_check(k, STAGE_KEY_RE, 'stage key'): _rule(v) for k, v in stages.items()}


def normalize_global_config(value):
    fields = {'version', 'revision', 'default', 'stages'}
    _object(value, fields, fields)
    if type(value['version']) is not int or value['version'] != 1:
        raise ValueError('unsupported model configuration version')
    if type(value['revision']) is not int or value['revision'] < 0:
        raise ValueError('invalid revision')
    return {
        'version': 1,
        'revision': value['revision'],
        'default': _rule(value['default'], complete=True),
        'stages': _stages(value['stages']),
    }


def normalize_task_override(value):
    _object(value, {'mode', 'default', 'stages'}, {'mode'})
    default = _rule(value.get('default', {}))
    stages = _stages(value.get('stages', {}))
    if value['mode'] == 'inherit':
        return {'mode': 'inherit'}
    if value['mode'] != 'override':
        raise ValueError('invalid override mode')
    return {'mode': 'override', 'default': default, 'stages': stages}


def is_concrete_model_spec(spec):
    """Only a validated, explicit runner and model identify an executable choice."""
    if not isinstance(spec, dict):
        return False
    try:
        primary = _primary(spec)
    except ValueError:
        return False
    return all(primary.get(k) and primary[k] not in _MARKERS for k in ('runner', 'model'))


def normalize_execution_receipt(value):
    """Receipts describe a particular resolution, never an unversioned task."""
    _object(
        value,
        _FIELDS | {'status', 'config_revision', 'stage_key', 'recorded_at', 'reason'},
        {'status', 'config_revision', 'stage_key'},
    )
    if value['status'] not in ('dispatched', 'adopted', 'fallback_used', 'unsupported'):
        raise ValueError('invalid receipt status')
    _check(value['config_revision'], _RUNNER, 'config revision')
    _check(value['stage_key'], STAGE_KEY_RE, 'stage key')
    if 'reason' in value:
        _check(value['reason'], _MODEL, 'reason code')
    if 'recorded_at' in value and (type(value['recorded_at']) is not int or value['recorded_at'] < 0):
        raise ValueError('invalid receipt timestamp')
    if value['status'] in ('adopted', 'fallback_used') and not is_concrete_model_spec(value):
        raise ValueError('missing executed model')
    return {**value, **_primary(value)}


def _legacy_spec(row):
    return {
        'runner': row['harness'],
        'model': row.get('model') or 'default',
        'effort': row.get('effort') or 'default',
    }


def _legacy_rule(model, fallback, diagnostics):
    """Accept the selected segment's SQLite rows, including historical retarget provenance."""
    rule = {}
    if model is not None:
        try:
            row = dict(model)
        except (ValueError, TypeError):
            diagnostics.append({'code': 'invalid_legacy_model'})
            row = {}
        origin = row.get('origin')
        retarget = origin == 'default' and str(row.get('default_rule')).startswith('retarget:')
        if origin in ('ui', 'cli', 'retarget') or retarget:
            try:
                rule.update(_primary(_legacy_spec(row)))
            except (KeyError, ValueError):
                diagnostics.append({'code': 'invalid_legacy_model'})
    if fallback is not None:
        try:
            links = fallback if isinstance(fallback, list) else dict(fallback)['links']
            if isinstance(links, str):
                links = json.loads(links)
            if not isinstance(links, list) or len(links) > 8:
                raise ValueError('invalid links')
            rule['fallback'] = _chain([_legacy_spec(link) for link in links])
        except (KeyError, TypeError, ValueError, RecursionError):
            diagnostics.append({'code': 'invalid_legacy_fallback'})
    return rule


def _segment_stage(segment, stages):
    active = [s for s in stages if s['staffing'] != 'terminal']
    key = {'ship': 'review', 'spec': 'spec', 'dev': 'dev'}.get(segment)
    if any(s['key'] == key for s in active):
        return key
    if segment == 'spec':
        return active[0]['key']
    if segment == 'dev':
        return next((s['key'] for s in active if s['staffing'] == 'per_project'), active[0]['key'])
    if segment == 'ship':
        return next((s['key'] for s in active if s['state_hint'] == 'review'), active[-1]['key'])
    return None


def resolve_effective_model_config(
    global_config,
    *,
    pipelines,
    project='',
    normalized_project='',
    stage_key=None,
    ledger_stage=None,
    segment=None,
    closed=False,
    task_override=None,
    legacy_model=None,
    legacy_fallback=None,
    execution_receipt=None,
    diagnostics=(),
):
    """Resolve the next dispatch. Pass a trusted stage first, then ledger stage and segment.

    An absent override allows legacy rows. A persisted inherit marker suppresses them.
    config_revision identifies the effective choice independently of receipt writes.
    """
    config = normalize_global_config(global_config)
    task = normalize_task_override(task_override) if task_override is not None else None
    pipeline, _ = select_pipeline(pipelines, project, normalized_project)
    stages = pipeline['stages']
    stage = stage_key or ledger_stage or _segment_stage(segment, stages)
    selected = next((s for s in stages if s['key'] == stage), None)
    warnings = list(diagnostics)
    layers = [('global.default', config['default'])]
    if selected is None:
        warnings.append({'code': 'unknown_stage', 'message': 'Unknown stage. Using global default.'})
        if not isinstance(stage, str) or not STAGE_KEY_RE.fullmatch(stage):
            stage = None
    else:
        layers.append(('global.stage', config['stages'].get(stage, {})))
        if task is None:
            layers.append(('legacy_task', _legacy_rule(legacy_model, legacy_fallback, warnings)))
        elif task['mode'] == 'override':
            layers.extend(
                [('task_override', task['default']), ('task_override', task['stages'].get(stage, {}))]
            )

    primary, fallback, sources = {}, [], {}
    for source, rule in layers:
        fields = _FIELDS.intersection(rule)
        if fields:
            primary.update({k: rule[k] for k in fields})
            sources['primary'] = source
        if 'fallback' in rule:
            fallback = rule['fallback']
            sources['fallback'] = source
    fallback = [link for link in fallback if link != primary]
    overridden = any(v in ('legacy_task', 'task_override') for v in sources.values())
    mode = task['mode'] if task else ('override' if overridden else 'inherit')
    identity = [config['revision'], pipeline['id'], stage, primary, fallback, sources, mode]
    revision = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:24]
    dispatchable = not closed and selected is not None and selected['staffing'] != 'terminal'
    status = 'configured'
    receipt = None
    if execution_receipt is not None:
        receipt = normalize_execution_receipt(execution_receipt)
        if receipt['config_revision'] == revision and receipt['stage_key'] == stage:
            status = receipt['status']
        else:
            warnings.append({'code': 'historical_receipt'})
    orca_launch = translate_orca_launch(primary)
    fallback_launches = [translate_orca_launch(link) for link in fallback]
    return {
        'stage_key': stage,
        'pipeline_id': pipeline['id'],
        'effective_model': primary,
        'effective_fallback': fallback,
        'orca_launch': orca_launch,
        'fallback_launches': fallback_launches,
        'source': 'task_override' if overridden else 'global',
        'sources': sources,
        'mode': mode,
        'config_revision': revision,
        'execution_status': status,
        'execution_receipt': receipt,
        'diagnostics': warnings,
        'dispatchable': dispatchable,
    }


def format_worker_launch_hints(resolved):
    """Return separate argv tokens for the primary and ordered concrete alternatives."""

    def argv(spec):
        if not is_concrete_model_spec(spec):
            return []
        args = ['--runner', spec['runner'], '--model', spec['model']]
        if spec.get('effort', 'default') != 'default':
            args.extend(['--effort', spec['effort']])
        return args

    if not resolved['dispatchable']:
        return {'argv': [], 'fallback': []}
    return {
        'argv': argv(resolved['effective_model']),
        'fallback': [args for link in resolved['effective_fallback'] if (args := argv(link))],
    }
