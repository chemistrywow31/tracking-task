"""Model catalog: locate, check, validate and query the local harness/model/effort list.

Loaded once by ui/store.py (store['catalog']); other modules receive it from there.
Every query takes `now` (epoch seconds) so tests control time.
"""
import copy
import datetime as dt
from tt import compat
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time
import uuid

from . import paths
SCHEMA = paths.profile.get('catalog_schema', 'tracking-task.model-catalog/1')
SEGMENTS = ('spec', 'dev', 'ship')
SEGMENT_NAMES = {'spec': '規格', 'dev': '開發', 'ship': '交付'}
OFFICIAL = paths.catalog
EXAMPLE = Path(__file__).resolve().parents[2]/'examples/model-catalog.example.json'
FIXTURE = Path(__file__).resolve().parents[2]/'fixtures/catalog.sample.json'
ENV = 'TT_MODEL_CATALOG'
LEGACY_ENV = 'GG_TRACKING_MODEL_CATALOG'
MAX_BYTES = 256*1024
TPE = dt.timezone(dt.timedelta(hours=8))

HARNESS_ID = re.compile(r'[a-z][a-z0-9-]{0,63}')
MODEL_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}')
EFFORT_ID = re.compile(r'[a-z][a-z0-9_-]{0,31}')
PROJECT_ID = re.compile(r'[A-Za-z0-9_-]{1,64}')
ZONED = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})')

MESSAGES = {
    'catalog_missing': '找不到模型目錄',
    'catalog_permission': '模型目錄權限不符（須為本人擁有的一般檔、不可為 symlink、群組與其他人不可寫）',
    'catalog_invalid': '模型目錄格式錯誤',
    'catalog_exists': '模型目錄已存在，不覆寫',
    'catalog_version_not_newer': '新版號必須大於現行版號（加 --force 可略過）',
}


class CatalogError(Exception):
    def __init__(self, code, message=None, detail=None):
        super().__init__(message or MESSAGES.get(code, code))
        self.code = code
        self.message = message or MESSAGES.get(code, code)
        self.detail = detail or {}

    def payload(self):
        return dict(code=self.code, message=self.message, detail=self.detail)


def locate(explicit=None):
    """CLI --catalog, then TT_MODEL_CATALOG / GG_TRACKING_MODEL_CATALOG, then the official path."""
    value = explicit or os.environ.get(ENV) or os.environ.get(LEGACY_ENV) or OFFICIAL
    return Path(value).expanduser().absolute()


def hint(path):
    """Display form of a path that never exposes the home directory or temp folders."""
    path = Path(path)
    try:
        return '~/'+str(path.relative_to(Path.home()))
    except ValueError:
        return '…/'+path.name


def zoned(value):
    if not isinstance(value, str) or not ZONED.fullmatch(value):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else None


def taipei(value):
    """'2026-12-08T14:04:00+08:00' -> '2026-12-08 14:04' (Taipei)."""
    parsed = zoned(value)
    return parsed.astimezone(TPE).strftime('%Y-%m-%d %H:%M') if parsed else str(value)


class _Invalid(Exception):
    def __init__(self, path, reason):
        super().__init__(reason)
        self.path = path
        self.reason = reason


def _need(condition, path, reason):
    if not condition:
        raise _Invalid(path, reason)


def _validate(data):
    _need(isinstance(data, dict), '', '頂層須為物件')
    _need(data.get('schema') == SCHEMA, '/schema', 'schema 不符')
    version = data.get('catalog_version')
    _need(isinstance(version, str) and 1 <= len(version) <= 64, '/catalog_version', 'catalog_version 須為 1–64 字')
    harnesses = data.get('harnesses')
    _need(isinstance(harnesses, list), '/harnesses', 'harnesses 須為陣列')
    seen = set()
    for hi, h in enumerate(harnesses):
        hp = f'/harnesses/{hi}'
        _need(isinstance(h, dict), hp, 'harness 須為物件')
        _need(isinstance(h.get('id'), str) and HARNESS_ID.fullmatch(h['id']), hp+'/id', 'harness id 格式不符')
        _need(h['id'] not in seen, hp+'/id', 'harness id 重複')
        seen.add(h['id'])
        for field in ('label', 'short'):
            _need(isinstance(h.get(field), str) and h[field], hp+'/'+field, field+' 須為字串')
        _common(h, hp)
        allowed = h.get('allowed_projects')
        _need(allowed is None or (isinstance(allowed, list) and all(
            isinstance(p, str) and PROJECT_ID.fullmatch(p) for p in allowed)), hp+'/allowed_projects', 'allowed_projects 格式不符')
        launch = h.get('launch')
        _need(isinstance(launch, dict), hp+'/launch', 'launch 須為物件')
        lm, le = launch.get('model'), launch.get('effort')
        _need(isinstance(lm, list) and all(isinstance(s, str) for s in lm) and
              sum('{cli_model}' in s for s in lm) == 1, hp+'/launch/model', 'launch.model 須恰有一個 {cli_model}')
        _need(isinstance(le, list) and all(isinstance(s, str) for s in le) and
              (not le or sum('{cli_effort}' in s for s in le) == 1), hp+'/launch/effort', 'launch.effort 須為空或恰有一個 {cli_effort}')
        notes = h.get('notes', [])
        _need(isinstance(notes, list) and all(isinstance(n, str) for n in notes), hp+'/notes', 'notes 須為字串陣列')
        models = h.get('models')
        _need(isinstance(models, list), hp+'/models', 'models 須為陣列')
        mseen = set()
        for mi, m in enumerate(models):
            mp = f'{hp}/models/{mi}'
            _need(isinstance(m, dict), mp, 'model 須為物件')
            _need(isinstance(m.get('id'), str) and MODEL_ID.fullmatch(m['id']), mp+'/id', 'model id 格式不符')
            _need(m['id'] not in mseen, mp+'/id', 'model id 重複')
            mseen.add(m['id'])
            _need(isinstance(m.get('label'), str) and m['label'], mp+'/label', 'label 須為字串')
            _need(m.get('resolves_to') is None or isinstance(m['resolves_to'], str), mp+'/resolves_to', 'resolves_to 須為字串或 null')
            _common(m, mp)
            efforts = m.get('efforts')
            _need(isinstance(efforts, list) and efforts, mp+'/efforts', 'efforts 至少一筆')
            eseen = set()
            for ei, e in enumerate(efforts):
                ep = f'{mp}/efforts/{ei}'
                _need(isinstance(e, dict), ep, 'effort 須為物件')
                _need(isinstance(e.get('id'), str) and EFFORT_ID.fullmatch(e['id']), ep+'/id', 'effort id 格式不符')
                _need(e['id'] not in eseen, ep+'/id', 'effort id 重複')
                eseen.add(e['id'])
                _need(isinstance(e.get('cli_model'), str) and e['cli_model'], ep+'/cli_model', 'cli_model 須為字串')
                if le:
                    _need(isinstance(e.get('cli_effort'), str) and e['cli_effort'], ep+'/cli_effort', 'cli_effort 須為字串')
                else:
                    _need(e.get('cli_effort') is None, ep+'/cli_effort', 'launch.effort 為空時 cli_effort 須為 null')
                _need(isinstance(e.get('verified'), bool), ep+'/verified', 'verified 須為布林')
                _need(isinstance(e.get('source'), str), ep+'/source', 'source 須為字串')
        for mi, m in enumerate(models):
            _deprecation_fields(h, m, f'{hp}/models/{mi}')
    defaults = data.get('defaults')
    _need(isinstance(defaults, dict), '/defaults', 'defaults 須為物件')
    glob = defaults.get('global')
    _need(isinstance(glob, dict), '/defaults/global', 'defaults.global 須為物件')
    for seg in SEGMENTS:
        _candidates(data, glob.get(seg), f'/defaults/global/{seg}')
    projects = defaults.get('projects', {})
    _need(isinstance(projects, dict), '/defaults/projects', 'defaults.projects 須為物件')
    for project, segs in projects.items():
        pp = '/defaults/projects/'+project
        _need(PROJECT_ID.fullmatch(project) is not None, pp, '專案代號格式不符')
        _need(isinstance(segs, dict) and set(segs) <= set(SEGMENTS), pp, '段須為 spec、dev、ship 的子集')
        for seg, cands in segs.items():
            _candidates(data, cands, f'{pp}/{seg}')
    if 'routing' in data:
        _validate_routing(data, data['routing'])


def _common(item, path):
    _need(isinstance(item.get('verified'), bool), path+'/verified', 'verified 須為布林')
    _need(isinstance(item.get('source'), str), path+'/source', 'source 須為字串')
    until = item.get('unavailable_until')
    _need(until is None or zoned(until) is not None, path+'/unavailable_until', 'unavailable_until 須為帶時區的 ISO-8601 或 null')
    reason = item.get('unavailable_reason')
    _need(reason is None or isinstance(reason, str), path+'/unavailable_reason', 'unavailable_reason 須為字串或 null')


def _candidates(data, cands, path):
    _need(isinstance(cands, list) and cands, path, '候選須為非空陣列')
    for ci, c in enumerate(cands):
        cp = f'{path}/{ci}'
        _need(isinstance(c, dict) and all(isinstance(c.get(k), str) for k in ('harness', 'model', 'effort')), cp, '候選格式不符')
        _need(_lookup(data, c['harness'], c['model'], c['effort'])[2] is not None, cp, '候選指到目錄內不存在的項目')


def _lookup(data, harness, model, effort):
    h = next((x for x in data['harnesses'] if x['id'] == harness), None)
    m = next((x for x in h['models'] if x['id'] == model), None) if h else None
    e = next((x for x in m['efforts'] if x['id'] == effort), None) if m else None
    return h, m, e


def parse(raw, path=None):
    """§2.1 size/JSON checks and §2.3 validation of raw bytes. Returns the data. Raises CatalogError."""
    shown = dict(path_hint=hint(path)) if path is not None else {}
    if len(raw) > MAX_BYTES:
        raise CatalogError('catalog_invalid', '模型目錄超過 256 KiB', dict(path='', **shown))
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeError, ValueError):
        raise CatalogError('catalog_invalid', '模型目錄不是有效的 UTF-8 JSON', dict(path='', **shown))
    try:
        _validate(data)
    except _Invalid as exc:
        raise CatalogError('catalog_invalid', '模型目錄格式錯誤：'+exc.reason+('（'+exc.path+'）' if exc.path else ''),
                           dict(path=exc.path, **shown))
    return data


def load(path=None):
    """Read and validate. Returns {path, sha256, catalog_version, data, warnings}. Raises CatalogError."""
    path = locate(path)
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise CatalogError('catalog_missing', detail=dict(path_hint=hint(path)))
    except OSError:
        raise CatalogError('catalog_permission', detail=dict(path_hint=hint(path)))
    if (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o022):
        raise CatalogError('catalog_permission', detail=dict(path_hint=hint(path)))
    if info.st_size > MAX_BYTES:
        raise CatalogError('catalog_invalid', '模型目錄超過 256 KiB', dict(path='', path_hint=hint(path)))
    try:
        fd = os.open(path, os.O_RDONLY | compat.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            raw = stream.read(MAX_BYTES+1)
    except OSError:
        raise CatalogError('catalog_permission', detail=dict(path_hint=hint(path)))
    data = parse(raw, path)
    return dict(path=str(path), sha256=hashlib.sha256(raw).hexdigest(), catalog_version=data['catalog_version'], data=data,
                warnings=ref_warnings(data))


def harness(cat, harness_id):
    return next((h for h in cat['data']['harnesses'] if h['id'] == harness_id), None)


def lookup(cat, harness_id, model, effort):
    return _lookup(cat['data'], harness_id, model, effort)


def _until_blocked(item, now):
    until = item.get('unavailable_until')
    return until is not None and now < zoned(until).timestamp()


def _harness_block(h, project, now):
    if not h['verified']:
        return 'unverified', None
    if _until_blocked(h, now):
        return 'unavailable', h['unavailable_until']
    if project is not None and h.get('allowed_projects') is not None and project not in h['allowed_projects']:
        return 'harness_not_allowed', None
    return None, None


def _model_block(h, m, project, now):
    if not h['verified'] or not m['verified']:
        return 'unverified', None
    if _until_blocked(h, now):
        return 'unavailable', h['unavailable_until']
    if _until_blocked(m, now):
        return 'unavailable', m['unavailable_until']
    if project is not None and h.get('allowed_projects') is not None and project not in h['allowed_projects']:
        return 'harness_not_allowed', None
    return None, None


def selectable(cat, harness_id, model, effort, project, now):
    """{'selectable', 'code', 'until', 'message'}; project None ignores allowed_projects."""
    h, m, e = lookup(cat, harness_id, model, effort)
    if h is None:
        code, until = 'harness_unknown', None
    elif m is None:
        code, until = 'model_unknown', None
    elif e is None:
        code, until = 'effort_unknown', None
    elif not e['verified']:
        code, until = 'unverified', None
    else:
        code, until = _model_block(h, m, project, now)
    return dict(selectable=code is None, code=code, until=until,
                message=None if code is None else reason_text(cat, code, harness_id, model, effort, until, project),
                warnings=deprecation_warnings(m))


def reason_text(cat, code, harness_id, model, effort, until=None, project=None):
    h, m, e = lookup(cat, harness_id, model, effort) if cat else (None, None, None)
    name = (m['label'] if m else model) if code != 'harness_not_allowed' else (h['label'] if h else harness_id)
    if code == 'harness_unknown':
        return f'目錄沒有此廠牌：{harness_id}'
    if code == 'model_unknown':
        return f'目錄沒有此模型：{model}'
    if code == 'effort_unknown':
        return f'目錄沒有此強度：{effort}'
    if code == 'unverified':
        return f'{label(cat, harness_id, model, effort)} 未驗證'
    if code == 'unavailable':
        return f'{name} 在 {taipei(until)} 前不可用'
    if code == 'harness_not_allowed':
        allowed = '、'.join(h.get('allowed_projects') or []) if h else ''
        return f'{name} 限 {allowed} 專案' if allowed else f'{name} 不開放給此專案'
    if code == 'no_models':
        return '無已驗證模型'
    if code == 'no_valid_default':
        return '無有效預設，請手動選'
    return code


def launch_args(cat, harness_id, model, effort):
    h, m, e = lookup(cat, harness_id, model, effort)
    if e is None:
        raise KeyError('unknown catalog entry')
    out = [s.replace('{cli_model}', e['cli_model']) for s in h['launch']['model']]
    if h['launch']['effort']:
        out += [s.replace('{cli_effort}', e['cli_effort']) for s in h['launch']['effort']]
    return out


RETARGET = 'retarget:'


def effective_origin(row):
    """task_model origin as a pick's provenance: a default row moved by `track model retarget` (default_rule
    'retarget:<rule>') no longer holds its rule's model, so it reads as 'cli'. The stored origin stays 'default'
    (rule 3 in deps.py counts only ui/cli rows). The single provenance entry point: the UI and the claim go through it;
    only deps rule 3 reads the raw origin."""
    if row['origin'] == 'default' and (row['default_rule'] or '').startswith(RETARGET):
        return 'cli'
    return row['origin']


def label(cat, harness_id, model, effort):
    """'Claude·opus·high'; raw ids when the catalog is unavailable or the entry is gone."""
    if harness_id is None:
        return '未設定'
    h = harness(cat, harness_id) if cat else None
    if h is None:
        return '·'.join((harness_id, model, effort))
    return '·'.join([h['short'], model] + ([] if effort == 'default' else [effort]))


def resolve_default(cat, project, segment, now):
    """§2.4. {harness, model, effort, rule, skipped} or {error:'no_valid_default', message, skipped}."""
    defaults = cat['data']['defaults']
    skipped = []
    lists = []
    proj = defaults.get('projects', {}).get(project, {}) if project else {}
    if segment in proj:
        lists.append(('project:'+project, proj[segment]))
    lists.append(('global', defaults['global'][segment]))
    for rule, cands in lists:
        for index, c in enumerate(cands, 1):
            check = selectable(cat, c['harness'], c['model'], c['effort'], project, now)
            if check['selectable']:
                return dict(harness=c['harness'], model=c['model'], effort=c['effort'],
                            rule=f'{rule}#{index}', skipped=skipped, warnings=check['warnings'])
            skipped.append(dict(candidate=dict(c, rule=f'{rule}#{index}'), code=check['code']))
    return dict(error='no_valid_default', message=SEGMENT_NAMES[segment]+'段無有效預設：'+
                '；'.join(f"{label(cat, s['candidate']['harness'], s['candidate']['model'], s['candidate']['effort'])} {s['code']}"
                         for s in skipped), skipped=skipped)


def default_view(cat, project, segment, now):
    d = resolve_default(cat, project, segment, now)
    if 'error' in d:
        return d
    return dict(harness=d['harness'], model=d['model'], effort=d['effort'],
                label=label(cat, d['harness'], d['model'], d['effort']), rule=d['rule'])


def payload(cat, project, now):
    """Normalized output shared by GET /api/catalog and `track model catalog`."""
    harnesses = []
    for h in cat['data']['harnesses']:
        code, _ = _harness_block(h, project, now)
        models = []
        for m in h['models']:
            mcode, _ = _model_block(h, m, project, now)
            efforts = []
            for e in m['efforts']:
                check = selectable(cat, h['id'], m['id'], e['id'], project, now)
                efforts.append(dict(id=e['id'], verified=e['verified'], source=e['source'], cli_model=e['cli_model'],
                                    selectable=check['selectable'], blocked_code=check['code']))
            if mcode is None and not any(x['selectable'] for x in efforts):
                mcode = 'unverified'
            models.append(dict(id=m['id'], label=m['label'], verified=m['verified'], source=m['source'],
                               resolves_to=m.get('resolves_to'), unavailable_until=m.get('unavailable_until'),
                               unavailable_reason=m.get('unavailable_reason'), selectable=mcode is None,
                               blocked_code=mcode, efforts=efforts, deprecated=m.get('deprecated') is True,
                               replaced_by=m.get('replaced_by'), deprecated_since=m.get('deprecated_since'),
                               remove_after=m.get('remove_after')))
        if code is None and not h['models']:
            code = 'no_models'
        elif code is None and not any(x['selectable'] for x in models):
            code = 'unverified'
        harnesses.append(dict(id=h['id'], label=h['label'], short=h['short'], verified=h['verified'], source=h['source'],
                              cli_version=h.get('cli_version'), notes=h.get('notes', []),
                              allowed_projects=h.get('allowed_projects'), unavailable_until=h.get('unavailable_until'),
                              unavailable_reason=h.get('unavailable_reason'), selectable=code is None,
                              blocked_code=code, models=models))
    return dict(status='ok', catalog_version=cat['catalog_version'], sha256=cat['sha256'], path_hint=hint(cat['path']),
                harnesses=harnesses, defaults={seg: default_view(cat, project, seg, now) for seg in SEGMENTS},
                warnings=cat.get('warnings', ref_warnings(cat['data'])), routing=routing_config(cat))


# ---------------------------------------------------------------- Stage C: routing, deprecation, versions, writes

PARALLEL_MODES = ('parallel', 'serial', 'auto')
ON_UNKNOWN = ('switch', 'keep', 'ask')
ADAPTERS = ('claude', 'codex', 'agy', 'grok')
QUOTA_STATES = ('ok', 'low', 'exhausted', 'unknown')
POOL_ID = re.compile(r'[a-z][a-z0-9-]{0,31}')
DATE = re.compile(r'\d{4}-\d{2}-\d{2}')
VERSION = re.compile(r'(\d{4}-\d{2}-\d{2})\.(\d{1,4})')
MAX_CHAIN = 8
BUILTIN_PARALLEL = {'spec': 'parallel', 'dev': 'auto', 'ship': 'serial'}
BUILTIN_QUOTA = dict(ttl_seconds=900, timeout_seconds=20, low_below=0.25, exhausted_below=0.10,
                     switch_on=['exhausted'], on_unknown='switch', on_unknown_by_harness={},
                     adapters={'claude-code': 'claude', 'codex': 'codex', 'agy': 'agy', 'grok': None},
                     cli_paths={}, pools={})


def _ptr(*parts):
    """JSON pointer from raw keys (RFC 6901 escaping)."""
    return ''.join('/'+str(p).replace('~', '~0').replace('/', '~1') for p in parts)


def _date(value):
    if not isinstance(value, str) or not DATE.fullmatch(value):
        return None
    try:
        return dt.date.fromisoformat(value)
    except ValueError:
        return None


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _integer(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _deprecation_fields(h, m, mp):
    """§2.3 deprecated / replaced_by / deprecated_since / remove_after (all optional)."""
    dep = m.get('deprecated', False)
    _need(isinstance(dep, bool), mp+'/deprecated', 'deprecated 須為布林')
    if not dep:
        for key in ('replaced_by', 'deprecated_since', 'remove_after'):
            _need(m.get(key) is None, mp+'/'+key, '未棄用的 model 不可填 '+key)
        return
    target = m.get('replaced_by')
    if target is not None:
        other = next((x for x in h['models'] if isinstance(target, str) and x['id'] == target), None)
        _need(other is not None, mp+'/replaced_by', 'replaced_by 須為同一廠牌內存在的 model')
        _need(other.get('deprecated') is not True, mp+'/replaced_by', 'replaced_by 不可指向已棄用的 model')
    since, after = m.get('deprecated_since'), m.get('remove_after')
    _need(since is None or _date(since) is not None, mp+'/deprecated_since', 'deprecated_since 須為 YYYY-MM-DD 或 null')
    _need(after is None or _date(after) is not None, mp+'/remove_after', 'remove_after 須為 YYYY-MM-DD 或 null')
    if since is not None and after is not None:
        _need(_date(after) >= _date(since), mp+'/remove_after', 'remove_after 不得早於 deprecated_since')


def _harness_ids(data):
    return {h['id'] for h in data['harnesses']}


def _chain(data, chain, path):
    _need(isinstance(chain, list) and len(chain) <= MAX_CHAIN, path, '鏈須為 0–8 個環節的陣列')
    seen = set()
    for i, link in enumerate(chain):
        lp = f'{path}/{i}'
        _need(isinstance(link, dict), lp, '環節須為物件')
        hid, model, effort = link.get('harness'), link.get('model'), link.get('effort')
        h, m, e = _lookup(data, hid, model, effort) if isinstance(hid, str) else (None, None, None)
        _need(h is not None, lp+'/harness', '環節的 harness 不存在')
        _need(hid not in seen, lp+'/harness', '同一條鏈內 harness 不可重複')
        seen.add(hid)
        _need(model is None or m is not None, lp+'/model', '環節的 model 不存在')
        if model is None:
            _need(effort is None, lp+'/effort', 'model 為 null 時 effort 須為 null')
        else:
            _need(effort is None or e is not None, lp+'/effort', '環節的 effort 不存在')


def _chain_value(data, value, path):
    """Either a chain array shared by all segments, or a {spec,dev,ship} subset of chain arrays."""
    if isinstance(value, list):
        _chain(data, value, path)
    elif isinstance(value, dict):
        for seg, chain in value.items():
            _need(seg in SEGMENTS, path+_ptr(seg), '分段鍵只能是 spec、dev、ship')
            _chain(data, chain, f'{path}/{seg}')
    else:
        _need(False, path, '備援鏈須為鏈陣列或分段物件')


def _validate_routing(data, routing):
    _need(isinstance(routing, dict), '/routing', 'routing 須為物件')
    harnesses = _harness_ids(data)
    if 'parallel' in routing:
        par = routing['parallel']
        _need(isinstance(par, dict), '/routing/parallel', 'routing.parallel 須為物件')
        for seg, mode in par.items():
            _need(seg in SEGMENTS, '/routing/parallel'+_ptr(seg), '段須為 spec、dev、ship')
            _need(mode in PARALLEL_MODES, '/routing/parallel/'+seg, '平行模式須為 parallel、serial、auto')
    if 'fallback' in routing:
        fb = routing['fallback']
        _need(isinstance(fb, dict), '/routing/fallback', 'routing.fallback 須為物件')
        if 'global' in fb:
            _chain_value(data, fb['global'], '/routing/fallback/global')
        if 'projects' in fb:
            projects = fb['projects']
            _need(isinstance(projects, dict), '/routing/fallback/projects', 'routing.fallback.projects 須為物件')
            for project, value in projects.items():
                pp = '/routing/fallback/projects'+_ptr(project)
                _need(PROJECT_ID.fullmatch(project) is not None, pp, '專案代號格式不符')
                _chain_value(data, value, pp)
    if 'link_defaults' in routing:
        ld = routing['link_defaults']
        _need(isinstance(ld, dict), '/routing/link_defaults', 'routing.link_defaults 須為物件')
        for hid, segs in ld.items():
            hp = '/routing/link_defaults'+_ptr(hid)
            _need(hid in harnesses, hp, 'link_defaults 的 harness 不存在')
            _need(isinstance(segs, dict), hp, 'link_defaults 的值須為物件')
            for seg, item in segs.items():
                _need(seg in SEGMENTS, hp+_ptr(seg), '段須為 spec、dev、ship')
                ok = (isinstance(item, dict) and isinstance(item.get('model'), str) and isinstance(item.get('effort'), str)
                      and _lookup(data, hid, item['model'], item['effort'])[2] is not None)
                _need(ok, f'{hp}/{seg}', 'link_defaults 指到目錄內不存在的項目')
    if 'quota' in routing:
        _validate_quota(data, routing['quota'], harnesses)


def _validate_quota(data, q, harnesses):
    base = '/routing/quota'
    _need(isinstance(q, dict), base, 'routing.quota 須為物件')
    if 'ttl_seconds' in q:
        _need(_integer(q['ttl_seconds']) and 60 <= q['ttl_seconds'] <= 86400, base+'/ttl_seconds', 'ttl_seconds 須為 60–86400 的整數')
    if 'timeout_seconds' in q:
        _need(_integer(q['timeout_seconds']) and 1 <= q['timeout_seconds'] <= 60, base+'/timeout_seconds',
              'timeout_seconds 須為 1–60 的整數')
    low, ex = q.get('low_below', BUILTIN_QUOTA['low_below']), q.get('exhausted_below', BUILTIN_QUOTA['exhausted_below'])
    _need(_number(low) and 0 < low < 1, base+'/low_below', 'low_below 須為 0–1 之間的數字')
    _need(_number(ex) and 0 < ex < 1, base+'/exhausted_below', 'exhausted_below 須為 0–1 之間的數字')
    _need(ex < low, base+('/low_below' if 'low_below' in q else '/exhausted_below'), '須滿足 0 < exhausted_below < low_below < 1')
    if 'switch_on' in q:
        so = q['switch_on']
        _need(isinstance(so, list) and so in (['exhausted'], ['exhausted', 'low'], ['low', 'exhausted']),
              base+'/switch_on', 'switch_on 須為 ["exhausted"] 或 ["exhausted","low"]')
    if 'on_unknown' in q:
        _need(q['on_unknown'] in ON_UNKNOWN, base+'/on_unknown', 'on_unknown 須為 switch、keep、ask')
    for key, check, message in (
            ('on_unknown_by_harness', lambda v: v in ON_UNKNOWN, '值須為 switch、keep、ask'),
            ('adapters', lambda v: v is None or v in ADAPTERS, '值須為 null 或 claude、codex、agy、grok'),
            ('cli_paths', lambda v: isinstance(v, str) and v.startswith('/') and 1 <= len(v) <= 1024 and '\0' not in v,
             '須為 / 開頭、1–1024 字、不含 NUL 的路徑'),
            ('pools', lambda v: isinstance(v, dict), '須為物件')):
        if key not in q:
            continue
        _need(isinstance(q[key], dict), f'{base}/{key}', key+' 須為物件')
        for hid, value in q[key].items():
            kp = f'{base}/{key}'+_ptr(hid)
            _need(hid in harnesses, kp, '廠牌不存在')
            _need(check(value), kp, message)
            if key == 'pools':
                h = next(x for x in data['harnesses'] if x['id'] == hid)
                models = {m['id'] for m in h['models']}
                for model, pool in value.items():
                    _need(model in models, kp+_ptr(model), 'pools 的 model 不存在')
                    _need(isinstance(pool, str) and POOL_ID.fullmatch(pool) is not None, kp+_ptr(model), '池名格式不符')


# ---- references (defaults, routing.fallback, routing.link_defaults)

def _chain_links(value, path):
    """(pointer, link) for both chain formats, pointers in the file's own format."""
    if isinstance(value, list):
        for i, link in enumerate(value):
            yield f'{path}/{i}', link
    elif isinstance(value, dict):
        for seg in SEGMENTS:
            for i, link in enumerate(value.get(seg) or []):
                yield f'{path}/{seg}/{i}', link


def references(data):
    """Every model reference: [(kind, pointer, obj)] with obj holding harness/model/effort (link_defaults: model/effort)."""
    out = []
    defaults = data.get('defaults', {})
    for seg in SEGMENTS:
        for i, c in enumerate(defaults.get('global', {}).get(seg) or []):
            out.append(('defaults', f'/defaults/global/{seg}/{i}', c, c['harness']))
    for project, segs in (defaults.get('projects') or {}).items():
        for seg in SEGMENTS:
            for i, c in enumerate(segs.get(seg) or []):
                out.append(('defaults', '/defaults/projects'+_ptr(project)+f'/{seg}/{i}', c, c['harness']))
    routing = data.get('routing') or {}
    fb = routing.get('fallback') or {}
    if 'global' in fb:
        for pointer, link in _chain_links(fb['global'], '/routing/fallback/global'):
            out.append(('fallback', pointer, link, link['harness']))
    for project, value in (fb.get('projects') or {}).items():
        for pointer, link in _chain_links(value, '/routing/fallback/projects'+_ptr(project)):
            out.append(('fallback', pointer, link, link['harness']))
    for hid, segs in (routing.get('link_defaults') or {}).items():
        for seg in SEGMENTS:
            if seg in segs:
                out.append(('link_defaults', '/routing/link_defaults'+_ptr(hid)+'/'+seg, segs[seg], hid))
    return out


def model_refs(data, harness_id, model):
    """Pointers of defaults / routing.fallback / routing.link_defaults entries naming (harness, model)."""
    return [(kind, pointer, obj) for kind, pointer, obj, hid in references(data)
            if hid == harness_id and obj.get('model') == model]


def deprecation_warnings(m):
    """[] or [{'code':'deprecated','model','replaced_by'[,'remove_after']}] for a catalog model object."""
    if not m or m.get('deprecated') is not True:
        return []
    out = dict(code='deprecated', model=m['id'], replaced_by=m.get('replaced_by'))
    if m.get('remove_after'):
        out['remove_after'] = m['remove_after']
    return [out]


def ref_warnings(data):
    """§2.3 load warnings: references to deprecated models (non-blocking)."""
    deprecated = {(h['id'], m['id']): m for h in data['harnesses'] for m in h['models'] if m.get('deprecated') is True}
    out = []
    for kind, pointer, obj, hid in references(data):
        m = deprecated.get((hid, obj.get('model')))
        if m is not None:
            out.append(dict(code='deprecated_ref', path=pointer+('/model' if kind == 'fallback' else ''),
                            model=m['id'], replaced_by=m.get('replaced_by')))
    return out


# ---- resolved routing configuration

def builtin_routing():
    """§2.6.2, §2.7.2, §2.8.2 built-in values (a catalog without `routing`)."""
    return dict(parallel=dict(BUILTIN_PARALLEL), fallback={'global': {seg: [] for seg in SEGMENTS}, 'projects': {}},
                link_defaults={}, quota=copy.deepcopy(BUILTIN_QUOTA))


def normalize_chain(value):
    """Chain array or segmented object → {'spec':[…],'dev':[…],'ship':[…]}; unlisted segments are []."""
    if isinstance(value, list):
        return {seg: copy.deepcopy(value) for seg in SEGMENTS}
    value = value or {}
    return {seg: copy.deepcopy(value.get(seg, [])) for seg in SEGMENTS}


def _raw_routing(cat):
    if not isinstance(cat, dict):
        return {}
    data = cat.get('data', cat)
    return data.get('routing') or {}


def routing_config(cat):
    """Resolved routing with built-ins filled in; fallback chains normalized to three-segment objects (§2.3)."""
    out = builtin_routing()
    routing = _raw_routing(cat)
    out['parallel'].update(routing.get('parallel') or {})
    fb = routing.get('fallback') or {}
    if 'global' in fb:
        out['fallback']['global'] = normalize_chain(fb['global'])
    out['fallback']['projects'] = {p: normalize_chain(v) for p, v in (fb.get('projects') or {}).items()}
    out['link_defaults'] = copy.deepcopy(routing.get('link_defaults') or {})
    q = routing.get('quota') or {}
    for key, value in q.items():
        if key in BUILTIN_QUOTA:
            if key == 'adapters':
                out['quota']['adapters'].update(value)
            else:
                out['quota'][key] = copy.deepcopy(value)
    return out


def chain_for(db, cat, task_id, project, segment):
    """§2.7.2 chain source: task_fallback → routing.fallback.projects[p] → routing.fallback.global → none.

    Returns {'links': [...], 'chain_source': 'task'|'project'|'global'|'none'}. segment None counts as dev.
    """
    seg = segment or 'dev'
    if db is not None and task_id is not None:
        row = db.execute('SELECT links FROM task_fallback WHERE task_id=? AND segment=?', (task_id, seg)).fetchone()
        if row is not None:
            return dict(links=json.loads(row[0]), chain_source='task')
    fb = _raw_routing(cat).get('fallback') or {}
    projects = fb.get('projects') or {}
    if project is not None and project in projects:
        return dict(links=normalize_chain(projects[project])[seg], chain_source='project')
    if 'global' in fb:
        return dict(links=normalize_chain(fb['global'])[seg], chain_source='global')
    return dict(links=[], chain_source='none')


def effective_parallel(db, task_id, segment, routing_cfg):
    """§2.6.2. routing_cfg is the loaded catalog, its raw `routing` object, or None (built-ins only)."""
    seg = segment or 'dev'
    mode = source = None
    row = db.execute('SELECT mode FROM task_parallel WHERE task_id=? AND segment=?', (task_id, seg)).fetchone()
    if row is not None:
        mode, source = row[0], 'segment'
    if mode is None:
        row = db.execute('SELECT parallel_mode FROM task WHERE id=?', (task_id,)).fetchone()
        if row is not None and row[0] is not None:
            mode, source = row[0], 'task'
    if mode is None:
        raw = (_raw_routing(routing_cfg) if isinstance(routing_cfg, dict) and 'data' in routing_cfg
               else routing_cfg or {}).get('parallel') or {}
        if raw.get(seg) is not None:
            mode, source = raw[seg], 'catalog'
        else:
            mode, source = BUILTIN_PARALLEL[seg], 'builtin'
    total, unmet = db.execute('SELECT (SELECT count(*) FROM dep WHERE child=:id) AS total, '
                              '(SELECT count(*) FROM unmet WHERE child=:id) AS unmet', dict(id=task_id)).fetchone()
    if mode == 'auto':
        value, reason = ('serial', 'auto_has_depends_on') if total > 0 else ('parallel', 'auto_no_depends_on')
    else:
        value, reason = mode, 'explicit'
    return dict(value=value, mode=mode, source=source, reason=reason, depends_on=dict(total=total, unmet=unmet))


def _first_selectable_effort(cat, h, m, project, now):
    for e in m['efforts']:
        if selectable(cat, h['id'], m['id'], e['id'], project, now)['selectable']:
            return e['id']
    return None


def resolve_link(cat, link, seg, project, now):
    """§2.7.3. Always returns {harness, model, effort, label, code, until, warnings}; code None means usable.

    The duplicate check against earlier candidates is the caller's job (it needs the candidate list).
    """
    hid, model, effort = link.get('harness'), link.get('model'), link.get('effort')

    def fail(code, model=None, effort=None, until=None):
        return dict(harness=hid, model=model, effort=effort, label=None, code=code, until=until, warnings=[])

    def check(model, effort):
        result = selectable(cat, hid, model, effort, project, now)
        return dict(harness=hid, model=model, effort=effort,
                    label=label(cat, hid, model, effort) if result['selectable'] else None,
                    code=result['code'], until=result['until'], warnings=result['warnings'])

    h = harness(cat, hid)
    if h is None:
        return fail('harness_unknown', model, effort)
    code, until = _harness_block(h, project, now)
    if code is not None:
        return fail(code, model, effort, until)
    if not h['models']:
        return fail('no_models', model, effort)
    ld = ((_raw_routing(cat).get('link_defaults') or {}).get(hid) or {}).get(seg or 'dev')
    if model is not None and effort is not None:
        return check(model, effort)
    if model is None:
        if ld:
            return check(ld['model'], ld['effort'])
        for m in h['models']:
            e = _first_selectable_effort(cat, h, m, project, now)
            if e is not None:
                return check(m['id'], e)
        first = h['models'][0]
        return check(first['id'], first['efforts'][0]['id'])
    m = next((x for x in h['models'] if x['id'] == model), None)
    if m is None:
        return fail('model_unknown', model)
    if ld and ld.get('model') == model:
        return check(model, ld['effort'])
    e = _first_selectable_effort(cat, h, m, project, now)
    return check(model, e if e is not None else m['efforts'][0]['id'])


# ---- quota cache reading (§2.8.5) — pure DB reads, never runs adapters

def _quota_cfg(cfg):
    q = dict(BUILTIN_QUOTA)
    if isinstance(cfg, dict):
        q.update(cfg.get('quota', cfg) if 'quota' in cfg else cfg)
    return q


def window_minutes(name):
    match = re.fullmatch(r'(\d+)([mhd])', name or '')
    if not match:
        return 0
    return int(match.group(1))*{'m': 1, 'h': 60, 'd': 1440}[match.group(2)]


def pick_window(windows):
    """Least remaining window; ties → later resets_at, then the longer window. None when no window has a value."""
    usable = [w for w in windows if w.get('remaining_fraction') is not None]
    if not usable:
        return None
    return min(usable, key=lambda w: (w['remaining_fraction'],
                                      -(w['resets_at'] if w.get('resets_at') is not None else float('-inf')),
                                      -window_minutes(w.get('window'))))


def classify(remaining, cfg=None):
    q = _quota_cfg(cfg)
    if remaining is None:
        return 'unknown'
    if remaining < q['exhausted_below']:
        return 'exhausted'
    if remaining < q['low_below']:
        return 'low'
    return 'ok'


def _windows(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return []
    return value if isinstance(value, list) else []


def quota_state(row, now, cfg=None):
    """Read-time state of a cache row: windows past resets_at count as 1.0 (§2.8.5).

    Returns {state, remaining_fraction, resets_at, window}. An explicit exhausted signal (stored exhausted
    while the numbers say otherwise) clears only after every window has reset.
    """
    windows = _windows(row.get('windows'))
    stored = row.get('state') or 'unknown'
    base = dict(state=stored, remaining_fraction=row.get('remaining_fraction'), resets_at=row.get('resets_at'),
                window=row.get('window_label', row.get('window')))
    passed = [i for i, w in enumerate(windows) if w.get('resets_at') is not None and w['resets_at'] <= now]
    if not windows or not passed:
        return base
    adjusted = [dict(w, remaining_fraction=1.0) if i in passed else dict(w) for i, w in enumerate(windows)]
    pick = pick_window(adjusted)
    remaining = pick['remaining_fraction'] if pick else None
    state = classify(remaining, cfg)
    explicit = stored == 'exhausted' and classify(row.get('remaining_fraction'), cfg) != 'exhausted'
    if explicit and len(passed) < len(windows):
        state = 'exhausted'
    return dict(state=state, remaining_fraction=remaining, resets_at=pick.get('resets_at') if pick else None,
                window=pick.get('window') if pick else None)


QUOTA_FIELDS = ('harness', 'pool', 'origin', 'state', 'remaining_fraction', 'resets_at', 'window', 'windows', 'source',
                'detail_code', 'observed_at', 'checked_at', 'expires_at', 'stale', 'effective_state', 'note')


def quota_view(row, now, cfg=None):
    """A quota_snapshot row as the §5.3 /api/quota entry (live: not expired)."""
    r = dict(row)
    stale = now >= r['expires_at']
    view = dict(harness=r['harness'], pool=r['pool'], origin=r['origin'], state=r['state'],
                remaining_fraction=r['remaining_fraction'], resets_at=r['resets_at'], window=r['window_label'],
                windows=_windows(r['windows']), source=r['source'], detail_code=r['detail_code'],
                observed_at=r['observed_at'], checked_at=r['checked_at'], expires_at=r['expires_at'], stale=stale,
                effective_state='unknown' if stale else quota_state(r, now, cfg)['state'], note=r['note'])
    return view


def _quota_rows(db, harness_id, pool):
    if db is None:
        return {}
    return {r['origin']: dict(r) for r in db.execute(
        'SELECT * FROM quota_snapshot WHERE harness=? AND pool=?', (harness_id, pool))}


def _no_quota(harness_id, pool, code):
    return dict(harness=harness_id, pool=pool, origin=None, state='unknown', remaining_fraction=None, resets_at=None,
                window=None, windows=[], source=None, detail_code=code, observed_at=None, checked_at=None,
                expires_at=None, stale=False, effective_state='unknown', note=None)


def quota_lookup(db, harness_id, pool, now, cfg=None, origins=('manual', 'adapter')):
    """§2.8.5: valid manual row → valid adapter row → unknown/stale (old row's source, checked_at) → unknown/no_data."""
    rows = {k: v for k, v in _quota_rows(db, harness_id, pool).items() if k in origins}
    for origin in ('manual', 'adapter'):
        r = rows.get(origin)
        if r is not None and now < r['expires_at']:
            return quota_view(r, now, cfg)
    if rows:
        latest = max(rows.values(), key=lambda r: (r['checked_at'], r['origin'] == 'manual'))
        view = quota_view(latest, now, cfg)
        view.update(state='unknown', detail_code='stale', effective_state='unknown', stale=True)
        return view
    return _no_quota(harness_id, pool, 'no_data')


def on_unknown_policy(cfg, harness_id):
    q = _quota_cfg(cfg)
    return (q.get('on_unknown_by_harness') or {}).get(harness_id) or q['on_unknown']


def candidate_quota(db, cfg, harness_id, model, now):
    """§2.7.4 quota of one candidate: {state, pool, source, checked_at, detail_code, origin, adapter, stored_state}.

    `state` is the read-time (effective) state. A null adapter ignores adapter rows: a valid manual row
    still counts, otherwise unknown/no_adapter.
    """
    q = _quota_cfg(cfg)
    adapter = (q.get('adapters') or {}).get(harness_id)
    pool = ((q.get('pools') or {}).get(harness_id) or {}).get(model, 'default') if model else 'default'
    if adapter is None:
        look = quota_lookup(db, harness_id, pool, now, q, origins=('manual',))
        if look['detail_code'] in ('stale', 'no_data'):
            look = _no_quota(harness_id, pool, 'no_adapter')
    else:
        look = quota_lookup(db, harness_id, pool, now, q)
    return dict(state=look['effective_state'], pool=pool, source=look['source'], checked_at=look['checked_at'],
                detail_code=look['detail_code'], origin=look['origin'], adapter=adapter, stored_state=look['state'])


# ---- catalog_version (§2.9.1)

def version_key(version):
    """(date, N) for 'YYYY-MM-DD.N' (N 1–9999), else None (not comparable)."""
    match = VERSION.fullmatch(version) if isinstance(version, str) else None
    if not match or _date(match.group(1)) is None or not 1 <= int(match.group(2)) <= 9999:
        return None
    return (match.group(1), int(match.group(2)))


def taipei_date(now):
    return dt.datetime.fromtimestamp(now, TPE).date()


def bump_version(version, now):
    """Same Taipei day → N+1, otherwise today.1 (also when the current version is not comparable)."""
    today = taipei_date(now).isoformat()
    key = version_key(version)
    if key is not None and key[0] == today and key[1] < 9999:
        return f'{today}.{key[1]+1}'
    return f'{today}.1'


# ---- catalog writes (§2.9.3 steps 1–6); step 7 (audit event) is the caller's

def backup_dir():
    """Resolved at call time so a temporary HOME isolates tests."""
    return paths.state/'catalog-backup'


def _read_current(target):
    """Raw bytes of the current file, None when absent; catalog_permission when lstat checks fail."""
    try:
        info = target.lstat()
    except FileNotFoundError:
        return None
    except OSError:
        raise CatalogError('catalog_permission', detail=dict(path_hint=hint(target)))
    if (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o022):
        raise CatalogError('catalog_permission', detail=dict(path_hint=hint(target)))
    try:
        fd = os.open(target, os.O_RDONLY | compat.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            return stream.read(MAX_BYTES+1)
    except OSError:
        raise CatalogError('catalog_permission', detail=dict(path_hint=hint(target)))


def _write_new(path, raw):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | compat.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())


def _fsync_dir(folder):
    fd = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _backup(raw, version):
    folder = backup_dir()
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = folder.lstat()
    if stat.S_ISLNK(info.st_mode) or info.st_uid != os.getuid():
        raise CatalogError('catalog_permission', '備份資料夾權限不符', dict(path_hint=hint(folder)))
    os.chmod(folder, 0o700)
    tag = re.sub(r'[^A-Za-z0-9._-]', '_', version) if isinstance(version, str) and version else 'none'
    path = folder/f'model-catalog.{tag}.{int(time.time())}-{uuid.uuid4().hex[:8]}.json'
    _write_new(path, raw)
    return path


def _replace(target, raw):
    tmp = target.parent/f'.model-catalog.json.{uuid.uuid4().hex}.tmp'
    try:
        _write_new(tmp, raw)
        os.replace(tmp, target)
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)
    _fsync_dir(target.parent)


def encode(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2)+'\n').encode('utf-8')


def write_catalog(path, content, op, force=False, now=None):
    """§2.9.3 steps 1–6: lock, permission check, validate, version check, backup, atomic replace, re-verify.

    content: bytes, a catalog object, or a callable(current) → object|bytes|None, run under the lock with
    current = {'raw', 'data' (deep copy or None when missing/invalid), 'version'}; None means no change.
    Version comparison (§2.9.1) applies to op 'import'/'edit' unless force. Raises CatalogError.
    Returns {path, status ('written'|'unchanged'), from_version, to_version, sha256, backup, warnings}.
    """
    target = locate(path)
    folder = target.parent
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = os.open(folder/'.model-catalog.lock', os.O_RDWR | os.O_CREAT | compat.O_NOFOLLOW, 0o600)
    try:
        compat.flock(lock)
        old_raw = _read_current(target)
        old_data = None
        if old_raw is not None:
            try:
                old_data = parse(old_raw)
            except CatalogError:
                old_data = None
        old_version = old_data['catalog_version'] if old_data else None
        if callable(content):
            content = content(dict(raw=old_raw, data=copy.deepcopy(old_data), version=old_version))
            if content is None:
                return dict(path=str(target), status='unchanged', from_version=old_version, to_version=old_version,
                            sha256=hashlib.sha256(old_raw).hexdigest() if old_raw is not None else None, backup=None,
                            warnings=ref_warnings(old_data) if old_data else [])
        raw = bytes(content) if isinstance(content, (bytes, bytearray)) else encode(content)
        new_data = parse(raw, target)
        new_version = new_data['catalog_version']
        if op in ('import', 'edit') and old_data is not None and not force:
            before, after = version_key(old_version), version_key(new_version)
            if before is None or after is None or after <= before:
                raise CatalogError('catalog_version_not_newer', detail=dict(from_version=old_version, to_version=new_version))
        backup = _backup(old_raw, old_version) if old_raw is not None else None
        _replace(target, raw)
        sha = hashlib.sha256(raw).hexdigest()
        try:
            ok = load(target)['sha256'] == sha
        except CatalogError:
            ok = False
        if not ok:
            if old_raw is not None:
                _replace(target, old_raw)
            elif os.path.lexists(target):
                os.unlink(target)
            raise CatalogError('catalog_invalid', '替換後重讀驗證失敗，已還原舊檔', dict(path='', path_hint=hint(target)))
    finally:
        os.close(lock)
    return dict(path=str(target), status='written', from_version=old_version, to_version=new_version, sha256=sha,
                backup=str(backup) if backup else None, warnings=ref_warnings(new_data))
