"""Externalized dynamic pipeline blueprints: presets, strict validation, atomic storage, and CLI.

Stores user-defined pipeline blueprints and per-project bindings outside Git
(default ``~/.config/tt/pipelines.json``, overridable via ``TT_PIPELINES_PATH``)
using atomic 0600 writes and sensitive-data scanning.
"""
import argparse
import copy
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import unicodedata
import uuid

from .. import paths as paths_module
from ..model_config import STAGE_KEY_RE, select_pipeline
from . import projects as projects_module, store as store_module

SCHEMA_VERSION = 1
DEFAULT_PIPELINE_ID = 'software-factory'

PIPELINE_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,39}$')
PROJECT_SLUG_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')

RESERVED_IDS = frozenset({
    'all', 'none', 'null', 'new', 'api', 'static', 'undefined',
    'default', 'custom', 'builtin', 'system',
})
VALID_THEMES = frozenset({'factory', 'office'})
VALID_ROOMS = frozenset({'exec_suite', 'multi_desk', 'studio_lab', 'review_gallery', 'publish_gate'})
VALID_STAFFING = frozenset({'singleton', 'per_project', 'terminal'})
VALID_STATE_HINTS = frozenset({'running', 'review', 'closed'})
MIN_STAGES = 3
MAX_STAGES = 8
MIN_WEIGHT = 0.7
MAX_WEIGHT = 2.2
MAX_KEYWORDS = 32
MAX_FAST_TRACKS = 8
MAX_REQUEST_CACHE = 256

_BLUEPRINT_KEYS = frozenset({
    'id', 'name', 'description', 'theme', 'stages', 'sensing', 'fast_tracks', 'builtin',
})
_STAGE_KEYS = frozenset({
    'key', 'label', 'short_label', 'room', 'staffing', 'state_hint',
    'shelf_label', 'short_shelf_label', 'keywords', 'weight',
})
_SENSING_KEYS = frozenset({'worktree_roles', 'pr_ci'})
_MUTATE_ACTIONS = frozenset({'upsert_pipeline', 'delete_pipeline', 'bind_project'})

BUILTIN_PIPELINES = (
    {
        'id': 'software-factory',
        'name': '軟體工程產線',
        'theme': 'factory',
        'builtin': True,
        'sensing': {'worktree_roles': True, 'pr_ci': True},
        'fast_tracks': ['C0', 'C1'],
        'stages': [
            {
                'key': 'dispatch',
                'label': '總指揮派工',
                'short_label': '派工',
                'room': 'exec_suite',
                'staffing': 'singleton',
                'state_hint': 'running',
                'shelf_label': '待派工貨架',
                'short_shelf_label': '待派工',
                'keywords': ['派工', '受理', '分流', '分派', 'dispatch', 'triage', 'assign'],
            },
            {
                'key': 'spec',
                'label': '指揮官室',
                'short_label': '規劃',
                'room': 'exec_suite',
                'staffing': 'singleton',
                'state_hint': 'running',
                'shelf_label': '待切分貨架',
                'short_shelf_label': '待切分',
                'keywords': ['規劃', '規格', '調研', '設計', '拆刀', '盤點', '藍圖', 'spec', 'plan'],
            },
            {
                'key': 'dev',
                'label': '專案開發線',
                'short_label': '開發',
                'room': 'multi_desk',
                'staffing': 'per_project',
                'state_hint': 'running',
                'shelf_label': '待開發貨架',
                'short_shelf_label': '待開發',
                'keywords': ['開發', '實作', '修復', '重構', '編碼', '切版', '實裝', 'implement', 'build', 'code', 'fix'],
            },
            {
                'key': 'test',
                'label': '測試台',
                'short_label': '測試',
                'room': 'studio_lab',
                'staffing': 'singleton',
                'state_hint': 'running',
                'shelf_label': '待測試貨架',
                'short_shelf_label': '待測試',
                'keywords': ['測試', '實測', '驗證', '驗收', '煙霧', '截圖', '回歸', 'ci', 'pytest', 'vitest', 'unittest', 'smoke', 'e2e'],
            },
            {
                'key': 'review',
                'label': '審查關',
                'short_label': '審查',
                'room': 'review_gallery',
                'staffing': 'singleton',
                'state_hint': 'review',
                'shelf_label': '待審查貨架',
                'short_shelf_label': '待審查',
                'keywords': ['審查', '審核', '架構審', '獨立審', 'review', '終審'],
            },
            {
                'key': 'deploy',
                'label': 'SRE 部署',
                'short_label': '部署',
                'room': 'studio_lab',
                'staffing': 'singleton',
                'state_hint': 'running',
                'shelf_label': '待部署貨架',
                'short_shelf_label': '待部署',
                'keywords': [
                    '部署', '上線', '發布', '維運', '重啟', '巡檢', '事故', '憑證',
                    'sre', 'deploy', 'release', 'rollout', 'ops',
                ],
            },
            {
                'key': 'done',
                'label': '出貨口',
                'short_label': '交付',
                'room': 'publish_gate',
                'staffing': 'terminal',
                'state_hint': 'closed',
                'shelf_label': '',
                'short_shelf_label': '',
                'keywords': [],
            },
        ],
    },
    {
        'id': 'content-studio',
        'name': '內容影音工作坊',
        'theme': 'factory',
        'builtin': True,
        'sensing': {'worktree_roles': False, 'pr_ci': False},
        'fast_tracks': [],
        'stages': [
            {
                'key': 'research',
                'label': '選題調研',
                'short_label': '選題',
                'room': 'exec_suite',
                'staffing': 'singleton',
                'state_hint': 'running',
                'shelf_label': '待選題貨架',
                'short_shelf_label': '待選題',
                'keywords': ['選題', '調研', '企劃', '靈感', '研究', 'research', 'topic'],
            },
            {
                'key': 'draft',
                'label': '腳本撰寫',
                'short_label': '撰寫',
                'room': 'multi_desk',
                'staffing': 'per_project',
                'state_hint': 'running',
                'shelf_label': '待撰寫貨架',
                'short_shelf_label': '待撰寫',
                'keywords': ['腳本', '撰寫', '初稿', '文案', '大綱', 'draft', 'script'],
            },
            {
                'key': 'produce',
                'label': '剪輯後製',
                'short_label': '後製',
                'room': 'studio_lab',
                'staffing': 'per_project',
                'state_hint': 'running',
                'shelf_label': '待後製貨架',
                'short_shelf_label': '待後製',
                'keywords': ['剪輯', '後製', '配音', '字幕', '封面', '拍攝', 'produce', 'edit'],
            },
            {
                'key': 'approve',
                'label': '校稿終審',
                'short_label': '審核',
                'room': 'review_gallery',
                'staffing': 'singleton',
                'state_hint': 'review',
                'shelf_label': '待審核貨架',
                'short_shelf_label': '待審核',
                'keywords': ['校稿', '終審', '審核', '複查', 'approve', 'proofread'],
            },
            {
                'key': 'publish',
                'label': '上架發布',
                'short_label': '發布',
                'room': 'publish_gate',
                'staffing': 'terminal',
                'state_hint': 'closed',
                'shelf_label': '',
                'short_shelf_label': '',
                'keywords': [],
            },
        ],
    },
    {
        'id': 'ops-desk',
        'name': '輕量營運作業流',
        'theme': 'factory',
        'builtin': True,
        'sensing': {'worktree_roles': False, 'pr_ci': False},
        'fast_tracks': [],
        'stages': [
            {
                'key': 'intake',
                'label': '收件分派',
                'short_label': '收件',
                'room': 'exec_suite',
                'staffing': 'singleton',
                'state_hint': 'running',
                'shelf_label': '待收件貨架',
                'short_shelf_label': '待收件',
                'keywords': ['收件', '分派', '受理', '評估', 'intake', 'triage'],
            },
            {
                'key': 'execute',
                'label': '專案執行',
                'short_label': '執行',
                'room': 'multi_desk',
                'staffing': 'per_project',
                'state_hint': 'running',
                'shelf_label': '待執行貨架',
                'short_shelf_label': '待執行',
                'keywords': ['執行', '處理', '跟進', '作業', 'execute', 'handle'],
            },
            {
                'key': 'done',
                'label': '完成歸檔',
                'short_label': '歸檔',
                'room': 'publish_gate',
                'staffing': 'terminal',
                'state_hint': 'closed',
                'shelf_label': '',
                'short_shelf_label': '',
                'keywords': [],
            },
        ],
    },
)

BUILTIN_PIPELINE_IDS = frozenset(p['id'] for p in BUILTIN_PIPELINES)

_LOCK = threading.Lock()
_REQUEST_CACHE = {}


def default_pipelines_path(explicit=None, *, state_root=None, fixtures=False, env=None, home=None):
    """Resolve externalized pipelines.json path via explicit -> TT_PIPELINES_PATH -> resolve_config_dir."""
    if explicit:
        return Path(explicit).expanduser()
    environ = os.environ if env is None else env
    env_val = environ.get('TT_PIPELINES_PATH')
    if env_val:
        return Path(env_val).expanduser()
    from .. import model_config_store

    return (
        model_config_store.resolve_config_dir(
            state_root=state_root, fixtures=fixtures, env=env, home=home
        )
        / 'pipelines.json'
    )


def pipelines_stat_sig(path=None):
    """Cheap stat signature for pipelines.json (None when absent) for SSE change detection."""
    target = default_pipelines_path(path)
    try:
        st = target.stat()
    except OSError:
        return None
    return f'{st.st_mtime_ns}:{st.st_size}:{st.st_ino}'


def _has_control_chars(text):
    return any(unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp') for ch in text)


def _check_clean_text(value, label, min_len, max_len, errors, *, forbid_path=False):
    if not isinstance(value, str):
        errors.append(f'{label}須為字串')
        return ''
    text = value.strip()
    if len(text) < min_len or len(text) > max_len:
        if min_len == 0:
            errors.append(f'{label}最多 {max_len} 字')
        else:
            errors.append(f'{label}長度須為 {min_len}..{max_len} 字')
        return text
    if _has_control_chars(text):
        errors.append(f'{label}不可包含換行或控制字元')
    if forbid_path and projects_module.PATHLIKE.search(text):
        errors.append(f'{label}不可填寫電腦資料夾路徑')
    return text


def _inspect_blueprint(raw):
    """Validate and normalize a blueprint dict; returns (normalized_or_none, errors, sensitive_issues)."""
    errors = []
    sensitive = []

    if not isinstance(raw, dict):
        return None, ['流水線藍圖必須是 JSON 物件'], []

    unknown_top = sorted(set(raw) - _BLUEPRINT_KEYS)
    if unknown_top:
        errors.append(f'包含不支援的頂層欄位：{", ".join(unknown_top)}')

    raw_id = raw.get('id')
    if not isinstance(raw_id, str) or not PIPELINE_ID_RE.fullmatch(raw_id):
        errors.append('藍圖 id 須以小寫英數字開頭，僅限小寫英文、數字、底線與連字號（1..40 字）')
        pid = ''
    elif raw_id in RESERVED_IDS:
        errors.append(f'藍圖 id「{raw_id}」為系統保留字，請更換代號')
        pid = raw_id
    else:
        pid = raw_id

    name = _check_clean_text(raw.get('name'), '藍圖名稱', 1, 40, errors, forbid_path=True)

    desc = None
    if 'description' in raw and raw['description'] is not None:
        desc = _check_clean_text(raw['description'], '藍圖簡介', 0, 160, errors, forbid_path=True)

    if 'builtin' in raw and raw['builtin'] is not None and type(raw['builtin']) is not bool:
        errors.append('builtin 須為布林值')

    raw_theme = raw.get('theme', 'factory')
    if raw_theme is None:
        theme = 'factory'
    elif isinstance(raw_theme, str) and raw_theme in VALID_THEMES:
        theme = raw_theme
    else:
        errors.append('theme 須為 factory 或 office')
        theme = 'factory'

    raw_sensing = raw.get('sensing')
    sensing = {'worktree_roles': False, 'pr_ci': False}
    if raw_sensing is not None:
        if not isinstance(raw_sensing, dict):
            errors.append('sensing 須為物件')
        else:
            extra_s = sorted(set(raw_sensing) - _SENSING_KEYS)
            if extra_s:
                errors.append(f'sensing 包含不支援的欄位：{", ".join(extra_s)}')
            for sk in ('worktree_roles', 'pr_ci'):
                if sk in raw_sensing:
                    val = raw_sensing[sk]
                    if type(val) is not bool:
                        errors.append(f'sensing.{sk} 須為布林值')
                    else:
                        sensing[sk] = val

    raw_ft = raw.get('fast_tracks', [])
    fast_tracks = []
    if raw_ft is not None:
        if not isinstance(raw_ft, list):
            errors.append('fast_tracks 須為字串陣列')
        elif len(raw_ft) > MAX_FAST_TRACKS:
            errors.append(f'fast_tracks 最多 {MAX_FAST_TRACKS} 項')
        else:
            seen_ft = set()
            for idx, item in enumerate(raw_ft):
                if not isinstance(item, str) or not (1 <= len(item.strip()) <= 16) or _has_control_chars(item.strip()):
                    errors.append(f'fast_tracks[{idx}] 須為 1..16 字有效字串')
                else:
                    tok = item.strip()
                    if tok not in seen_ft:
                        seen_ft.add(tok)
                        fast_tracks.append(tok)

    raw_stages = raw.get('stages')
    norm_stages = []
    if not isinstance(raw_stages, list):
        errors.append('stages 須為陣列')
    else:
        if not (MIN_STAGES <= len(raw_stages) <= MAX_STAGES):
            errors.append(f'流水線站點數量須介於 {MIN_STAGES} 至 {MAX_STAGES} 站之間（目前為 {len(raw_stages)} 站）')
        seen_keys = set()
        non_terminal_count = 0
        last_idx = len(raw_stages) - 1
        for idx, st in enumerate(raw_stages):
            prefix = f'第 {idx + 1} 站'
            if not isinstance(st, dict):
                errors.append(f'{prefix}須為物件')
                continue
            extra_st = sorted(set(st) - _STAGE_KEYS)
            if extra_st:
                errors.append(f'{prefix}包含不支援的欄位：{", ".join(extra_st)}')

            skey = st.get('key')
            if not isinstance(skey, str) or not STAGE_KEY_RE.fullmatch(skey):
                errors.append(f'{prefix} key 須以小寫英數字開頭，僅限小寫英文、數字、底線與連字號（1..25 字）')
                skey = ''
            elif skey in seen_keys:
                errors.append(f'{prefix} key「{skey}」重複，每站代號不可重複')
            else:
                seen_keys.add(skey)

            slabel = _check_clean_text(st.get('label'), f'{prefix}名稱 label', 1, 16, errors, forbid_path=True)
            sshort = _check_clean_text(st.get('short_label'), f'{prefix}簡稱 short_label', 1, 6, errors, forbid_path=True)

            sroom = st.get('room')
            if not isinstance(sroom, str) or sroom not in VALID_ROOMS:
                errors.append(f'{prefix} room 須為 {", ".join(sorted(VALID_ROOMS))} 之一')

            sstaff = st.get('staffing')
            if not isinstance(sstaff, str) or sstaff not in VALID_STAFFING:
                errors.append(f'{prefix} staffing 須為 singleton、per_project 或 terminal')
            else:
                if sstaff != 'terminal':
                    non_terminal_count += 1
                if idx == last_idx and sstaff != 'terminal':
                    errors.append('最後一站的 staffing 必須為 terminal')
                elif idx != last_idx and sstaff == 'terminal':
                    errors.append(f'{prefix}非最終站，staffing 不可為 terminal')

            shint = st.get('state_hint')
            if not isinstance(shint, str) or shint not in VALID_STATE_HINTS:
                errors.append(f'{prefix} state_hint 須為 running、review 或 closed')

            shelf_short = ''
            if 'short_shelf_label' in st and st['short_shelf_label'] is not None:
                shelf_short = _check_clean_text(st['short_shelf_label'], f'{prefix}貨架簡稱', 0, 6, errors, forbid_path=True)

            shelf_lbl = ''
            if 'shelf_label' in st and st['shelf_label'] is not None:
                shelf_lbl = _check_clean_text(st['shelf_label'], f'{prefix}貨架名稱', 0, 16, errors, forbid_path=True)
            elif shelf_short and sstaff != 'terminal':
                candidate = shelf_short if shelf_short.endswith('貨架') else f'{shelf_short}貨架'
                shelf_lbl = candidate[:16]

            keywords = []
            if 'keywords' in st and st['keywords'] is not None:
                raw_kw = st['keywords']
                if not isinstance(raw_kw, list):
                    errors.append(f'{prefix} keywords 須為字串陣列')
                elif len(raw_kw) > MAX_KEYWORDS:
                    errors.append(f'{prefix} keywords 最多 {MAX_KEYWORDS} 項')
                else:
                    seen_kw = set()
                    for kidx, kw in enumerate(raw_kw):
                        if not isinstance(kw, str) or not (1 <= len(kw.strip()) <= 32) or _has_control_chars(kw.strip()):
                            errors.append(f'{prefix} keywords[{kidx}] 須為 1..32 字有效字串')
                        else:
                            clean_kw = kw.strip()
                            if clean_kw not in seen_kw:
                                seen_kw.add(clean_kw)
                                keywords.append(clean_kw)

            stage_obj = {
                'key': skey,
                'label': slabel,
                'short_label': sshort,
                'room': sroom,
                'staffing': sstaff,
                'state_hint': shint,
                'shelf_label': '' if sstaff == 'terminal' else shelf_lbl,
                'short_shelf_label': '' if sstaff == 'terminal' else shelf_short,
                'keywords': keywords,
            }

            if 'weight' in st and st['weight'] is not None:
                w = st['weight']
                if isinstance(w, bool) or not isinstance(w, (int, float)) or not math.isfinite(float(w)):
                    errors.append(f'{prefix} weight 須為有限數字')
                elif not (MIN_WEIGHT <= float(w) <= MAX_WEIGHT):
                    errors.append(f'{prefix} weight 須介於 {MIN_WEIGHT} 至 {MAX_WEIGHT} 之間')
                else:
                    stage_obj['weight'] = round(float(w), 3)

            norm_stages.append(stage_obj)

        if len(raw_stages) >= MIN_STAGES and non_terminal_count < 1:
            errors.append('流水線必須至少包含 1 個非 terminal 工作站')

    normalized = {
        'id': pid,
        'name': name,
        'theme': theme,
        'builtin': False,
        'sensing': sensing,
        'fast_tracks': fast_tracks,
        'stages': norm_stages,
    }
    if desc:
        normalized['description'] = desc

    # Scan full serialized JSON to guarantee zero secrets/PII can enter persisted config.
    serialized = json.dumps(normalized, ensure_ascii=False, indent=2)
    sensitive = store_module.scan(serialized)
    if sensitive:
        kinds = '、'.join(sorted({hit['type'] for hit in sensitive}))
        errors.append(f'藍圖內容含有敏感資料（{kinds}），請移除後再送出')

    if errors:
        return None, errors, sensitive
    return normalized, [], []


def validate_blueprint(raw):
    """Validate a pipeline blueprint dict and return ``(ok, errors)`` in Traditional Chinese."""
    normalized, errors, _ = _inspect_blueprint(raw)
    return (normalized is not None and not errors), errors


def normalize_blueprint(raw):
    """Validate and return normalized blueprint dict, or raise ``store.Error`` (400/422)."""
    normalized, errors, sensitive = _inspect_blueprint(raw)
    if sensitive and len(errors) == 1:
        raise store_module.Error(422, 'sensitive', errors[0], errors=errors, issues=sensitive)
    if errors or normalized is None:
        status = 422 if sensitive else 400
        code = 'sensitive' if sensitive else 'invalid_blueprint'
        raise store_module.Error(status, code, '；'.join(errors), errors=errors)
    return normalized


def _read_store_file(target):
    """Read custom pipelines and project bindings from disk gracefully (missing/corrupt -> empty)."""
    try:
        raw = json.loads(target.read_text(encoding='utf-8'))
        if (not isinstance(raw, dict) or not isinstance(raw.get('pipelines', []), list)
                or not isinstance(raw.get('project_bindings', {}), dict)):
            raise TypeError('invalid pipeline configuration')
        return raw, None
    except FileNotFoundError:
        return {}, None
    except (OSError, TypeError, ValueError):
        return {}, 'Could not read pipelines.json, using built-in pipelines.'


def _merge_state(stored):
    """Merge built-in presets with validated custom pipelines and sanitized project bindings."""
    by_id = {p['id']: copy.deepcopy(p) for p in BUILTIN_PIPELINES}
    custom = {}
    for entry in stored.get('pipelines') or ():
        norm, errs, _ = _inspect_blueprint(entry)
        if errs or norm is None:
            continue
        pid = norm['id']
        if pid == DEFAULT_PIPELINE_ID or pid in custom:
            continue  # Golden baseline software-factory is strictly immutable.
        custom[pid] = dict(norm)
        norm['builtin'] = pid in BUILTIN_PIPELINE_IDS
        by_id[pid] = norm

    merged = list(by_id.values())
    default, _ = select_pipeline({'pipelines': merged, 'default_pipeline': stored.get('default_pipeline')})
    bindings = {}
    for proj, pid in sorted((stored.get('project_bindings') or {}).items()):
        if not isinstance(proj, str) or not PROJECT_SLUG_RE.fullmatch(proj):
            continue
        if proj.lower() in projects_module.RESERVED:
            continue
        if isinstance(pid, str):
            pid = pid.strip().lower()
        if isinstance(pid, str) and pid in by_id and pid != default['id']:
            bindings[proj] = pid

    return {
        'version': SCHEMA_VERSION,
        'default_pipeline': default['id'],
        'pipelines': merged,
        'project_bindings': bindings,
    }, list(custom.values())


def load_pipeline_state(path=None):
    """Shared blueprint snapshot without UI profile enrichment."""
    stored, warning = _read_store_file(default_pipelines_path(path))
    state, _ = _merge_state(stored)
    if warning:
        state['warning'] = warning
    return state


def resolve_dispatcher_identity(profile=None):
    """Derive public-safe (dispatcher_name, dispatcher_label) from local config 'driver'."""
    data = profile
    if data is None:
        try:
            data = paths_module.load_profile()
        except (OSError, ValueError):
            data = {}
    raw = data.get('driver') if isinstance(data, dict) else None
    name = ''
    if isinstance(raw, str):
        cand = ' '.join(raw.splitlines()).strip()
        if (
            cand
            and not _has_control_chars(cand)
            and not projects_module.PATHLIKE.search(cand)
            and not store_module.scan(cand)
        ):
            name = cand[:32]
    if not name:
        return '', '總指揮'
    label = name if name.endswith('總指揮') else f'{name} 總指揮'
    return name, label


def _configured_factory_projects():
    """Public-safe list of project slugs explicitly declared in factory.toml or local profile repositories."""
    slugs = {}
    try:
        from .. import config as config_module
        cfg = config_module.load_factory_config()
        for raw_slug in (cfg.projects or {}):
            slug = str(raw_slug or '').strip()
            if slug and PROJECT_SLUG_RE.fullmatch(slug) and not store_module.scan(slug):
                slugs.setdefault(slug.lower(), slug)
    except (OSError, ValueError, RuntimeError, AttributeError, ImportError):
        slugs = slugs
    try:
        repos = projects_module.repositories()
        for raw_slug in repos:
            slug = str(raw_slug or '').strip()
            if slug and PROJECT_SLUG_RE.fullmatch(slug) and not store_module.scan(slug):
                slugs.setdefault(slug.lower(), slug)
    except (OSError, ValueError, RuntimeError, AttributeError):
        slugs = slugs
    return sorted(slugs.values(), key=lambda s: (s.lower(), s))


def load_pipelines(path=None):
    """Load merged built-in presets, custom pipelines, and project bindings."""
    state = load_pipeline_state(path)
    dispatcher_name, dispatcher_label = resolve_dispatcher_identity()
    return {
        'ok': True,
        **state,
        'configured_projects': _configured_factory_projects(),
        'builtin_ids': [p['id'] for p in BUILTIN_PIPELINES],
        'dispatcher_name': dispatcher_name,
        'dispatcher_label': dispatcher_label,
    }


def _write_atomic(target, payload_obj):
    """Scan serialized JSON for secrets/PII, write temp file 0600, fsync, and os.replace."""
    text = json.dumps(payload_obj, ensure_ascii=False, indent=2) + '\n'
    issues = store_module.scan(text)
    if issues:
        raise store_module.Error(422, 'sensitive', '流水線設定含敏感資料，請移除後再儲存', issues=issues)

    parent = target.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w',
            encoding='utf-8',
            dir=str(parent),
            prefix='.pipelines-',
            suffix='.tmp',
            delete=False,
        ) as fh:
            tmp_path = fh.name
            os.chmod(tmp_path, 0o600)
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _validate_request_id(data):
    raw = data.get('request_id')
    if raw is None:
        return None
    try:
        store_module.require(
            isinstance(raw, str) and str(uuid.UUID(raw)) == raw,
            400, 'invalid', '請求識別碼格式錯誤',
        )
    except ValueError:
        raise store_module.Error(400, 'invalid', '請求識別碼格式錯誤')
    return raw


def _record_request(cache_key, signature):
    if len(_REQUEST_CACHE) >= MAX_REQUEST_CACHE:
        oldest = next(iter(_REQUEST_CACHE))
        _REQUEST_CACHE.pop(oldest, None)
    _REQUEST_CACHE[cache_key] = signature


def mutate_pipelines(path, payload):
    """Mutate custom pipelines or project bindings atomically with optional request_id idempotency."""
    store_module.require(isinstance(payload, dict), 400, 'invalid', '請求格式錯誤')
    action = payload.get('action')
    store_module.require(
        isinstance(action, str) and action in _MUTATE_ACTIONS,
        400, 'invalid_action', '不支援的操作類型（須為 upsert_pipeline、delete_pipeline 或 bind_project）',
    )
    req_id = _validate_request_id(payload)

    target = default_pipelines_path(path)
    resolved_key = str(target.resolve())
    fingerprint = {k: v for k, v in payload.items() if k != 'request_id'}
    signature = store_module.digest(json.dumps(['pipelines', fingerprint], sort_keys=True, ensure_ascii=False))

    with _LOCK:
        if req_id is not None:
            cache_key = (resolved_key, req_id)
            prev_sig = _REQUEST_CACHE.get(cache_key)
            if prev_sig is not None:
                store_module.require(prev_sig == signature, 409, 'request_reused', '操作識別碼已使用')
                snap = load_pipelines(target)
                snap['replayed'] = True
                return snap

        stored, _ = _read_store_file(target)
        state, custom_list = _merge_state(stored)
        default_id = state['default_pipeline']
        bindings = state['project_bindings']
        by_id = {p['id']: p for p in state['pipelines']}

        if action == 'upsert_pipeline':
            store_module.require(set(payload) <= {'action', 'request_id', 'pipeline'}, 400, 'invalid', '包含不支援的欄位')
            raw_bp = payload.get('pipeline')
            norm = normalize_blueprint(raw_bp)
            if norm['id'] == DEFAULT_PIPELINE_ID:
                raise store_module.Error(
                    409, 'protected_pipeline',
                    '預設軟體工程產線（software-factory）受保護不可修改，請另存新代號',
                )
            replaced = False
            for idx, existing in enumerate(custom_list):
                if existing['id'] == norm['id']:
                    custom_list[idx] = norm
                    replaced = True
                    break
            if not replaced:
                custom_list.append(norm)

        elif action == 'delete_pipeline':
            store_module.require(set(payload) <= {'action', 'request_id', 'id', 'pipeline_id'}, 400, 'invalid', '包含不支援的欄位')
            pid = payload.get('id') if 'id' in payload else payload.get('pipeline_id')
            store_module.require(isinstance(pid, str) and bool(PIPELINE_ID_RE.fullmatch(pid)), 400, 'invalid_id', '藍圖 id 格式錯誤')
            if pid in BUILTIN_PIPELINE_IDS:
                raise store_module.Error(409, 'protected_pipeline', f'內建預設流水線「{pid}」不可刪除')
            before_len = len(custom_list)
            custom_list = [p for p in custom_list if p['id'] != pid]
            if len(custom_list) == before_len:
                raise store_module.Error(404, 'missing', f'找不到自訂流水線「{pid}」')
            # Automatically reset any project bound to the deleted pipeline back to default.
            if pid == default_id:
                default_id = DEFAULT_PIPELINE_ID
            bindings = {proj: target_id for proj, target_id in bindings.items() if target_id != pid}

        elif action == 'bind_project':
            store_module.require(set(payload) <= {'action', 'request_id', 'project', 'pipeline_id'}, 400, 'invalid', '包含不支援的欄位')
            project = payload.get('project')
            store_module.require(
                isinstance(project, str) and bool(PROJECT_SLUG_RE.fullmatch(project)),
                400, 'invalid_project', '專案代號須為 1..64 字英數字、底線或連字號',
            )
            store_module.require(
                project.lower() not in projects_module.RESERVED,
                400, 'reserved_project', '專案代號為系統保留字，不可綁定',
            )
            store_module.require(not store_module.scan(project), 422, 'sensitive', '專案代號含敏感資料')

            pid = payload.get('pipeline_id')
            if pid is None or pid == '' or pid == default_id:
                bindings.pop(project, None)
            else:
                store_module.require(
                    isinstance(pid, str) and bool(PIPELINE_ID_RE.fullmatch(pid)),
                    400, 'invalid_id', '藍圖 id 格式錯誤',
                )
                if pid not in by_id:
                    raise store_module.Error(404, 'missing', f'找不到指定的流水線藍圖「{pid}」')
                bindings[project] = pid

        persisted = {
            'version': SCHEMA_VERSION,
            'default_pipeline': default_id,
            'pipelines': custom_list,
            'project_bindings': dict(sorted(bindings.items())),
        }
        _write_atomic(target, persisted)

        if req_id is not None:
            _record_request((resolved_key, req_id), signature)

        return load_pipelines(target)


def _read_json_arg(source):
    if source == '-':
        return json.loads(sys.stdin.read())
    return json.loads(Path(source).expanduser().read_text(encoding='utf-8'))


def main(argv=None):
    """CLI entrypoint: python3 -m tt.ui.pipelines list|validate|apply ..."""
    parser = argparse.ArgumentParser(prog='python3 -m tt.ui.pipelines', description='管理 tt 動態流水線藍圖')
    sub = parser.add_subparsers(dest='cmd', required=True)

    p_list = sub.add_parser('list', help='列出所有內建與自訂流水線藍圖及專案綁定')
    p_list.add_argument('--path', default=None, help='覆寫 pipelines.json 路徑')

    p_val = sub.add_parser('validate', help='驗證藍圖 JSON 檔案是否符合 Schema v1')
    p_val.add_argument('json_file', help='藍圖 JSON 檔案路徑（或 - 代表 stdin）')

    p_apply = sub.add_parser('apply', help='套用自訂藍圖 JSON 並可選擇綁定專案')
    p_apply.add_argument('json_file', help='藍圖 JSON 檔案路徑（或 - 代表 stdin）')
    p_apply.add_argument('--bind', default='', help='以逗號分隔要綁定的專案代號（例如 proj-a,proj-b）')
    p_apply.add_argument('--path', default=None, help='覆寫 pipelines.json 路徑')

    args = parser.parse_args(argv)
    try:
        if args.cmd == 'list':
            result = load_pipelines(args.path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.cmd == 'validate':
            raw = _read_json_arg(args.json_file)
            ok, errors = validate_blueprint(raw)
            out = {'ok': ok, 'errors': errors}
            if ok:
                out.update(id=raw['id'], name=raw['name'].strip(), stage_count=len(raw['stages']))
            print(json.dumps(out, ensure_ascii=False, indent=2))
            return 0 if ok else 1

        if args.cmd == 'apply':
            raw = _read_json_arg(args.json_file)
            bind_projects = [tok.strip() for tok in args.bind.split(',') if tok.strip()] if args.bind else []
            for proj in bind_projects:
                store_module.require(
                    bool(PROJECT_SLUG_RE.fullmatch(proj)) and proj.lower() not in projects_module.RESERVED,
                    400, 'invalid_project', f'無效的綁定專案代號「{proj}」',
                )
            snapshot = mutate_pipelines(args.path, {'action': 'upsert_pipeline', 'pipeline': raw})
            for proj in bind_projects:
                snapshot = mutate_pipelines(
                    args.path,
                    {'action': 'bind_project', 'project': proj, 'pipeline_id': raw['id']},
                )
            out = dict(snapshot, applied_id=raw['id'], bound_projects=bind_projects)
            print(json.dumps(out, ensure_ascii=False, indent=2))
            return 0
    except store_module.Error as exc:
        print(json.dumps(dict(ok=False, **exc.payload), ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    except (OSError, ValueError) as exc:
        print(json.dumps(dict(ok=False, code='invalid', message=str(exc)), ensure_ascii=False, indent=2), file=sys.stderr)
        return 1
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
