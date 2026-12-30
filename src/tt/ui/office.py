"""Office World externalized preferences and real event-driven handoff feed.

Stores user office preferences (camera, display, audio, boss avatar) outside Git
(default ``~/.config/tt/office.json``, overridable via ``TT_OFFICE_PREFS_PATH``)
using atomic 0600 writes, strict schema validation, sensitive-data scanning, and
optional UUID request_id idempotency.

Provides read-only ``list_handoffs`` over SQLite ``event`` joined with ``task``,
preferring structured ``office_handoff`` rows while gracefully inferring courier
transitions for CLI and merge events without double-emitting paired Studio rows.
"""
import contextlib
import copy
import errno
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
import unicodedata
from urllib.error import HTTPError
from urllib.parse import parse_qsl, urlsplit
from urllib.request import Request, urlopen
import uuid

from .. import model_dispatch
from . import dbconn, sense as sense_module, store as store_module

SCHEMA_VERSION = 1
PACK_SCHEMA_VERSION = 1
HEX_COLOR_RE = re.compile(r'^#[0-9a-fA-F]{6}$')
RGBA_COLOR_RE = re.compile(r'^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d{1,3})\s*\)$')
PACK_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{1,39}$')
FLOOR_KEY_RE = re.compile(r'^[0-9]$')
ENV_VAR_RE = re.compile(r'^[A-Z][A-Z0-9_]{1,63}$')
PROJECT_CODE_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
MAX_EXTERNAL_PACKS = 32
MAX_PACK_JSON_BYTES = 128 * 1024
MAX_PACK_ASSET_BYTES = 8 * 1024 * 1024
MAX_FLOOR_PACKS = 16
MAX_CARDS_PER_ROOM = 12
DEFAULT_OFFICE_TYPE = 'software-hq'
DEFAULT_DECISION_LIMIT = 100
MAX_DECISION_LIMIT = 200
VALID_DECISION_STATUSES = frozenset({'active', 'all', 'superseded', 'archived'})
VALID_BOT_TALK_ROLES = frozenset({'dispatcher', 'dev', 'spec', 'review', 'sre', 'boss', 'generic'})
VALID_RELAY_MODES = frozenset({'none', 'cw_mail_orca', 'cli', 'webhook', 'api'})
VALID_CARD_WIDGETS = frozenset({
    'kpi_strip',
    'metric_bars',
    'task_list',
    'decision_feed',
    'quick_dispatch',
    'live_stream',
    'action_bar',
    'status_matrix',
})
VALID_PACK_ROOM_KEYS = frozenset({
    'boss', 'war', 'commander', 'review', 'sre', 'lounge', 'balcony', 'pod', 'dev',
})
VALID_CARD_ACTIONS = frozenset({
    'focus_camera', 'send_boss', 'open_boss_hud', 'open_tv', 'open_decisions',
})
PACK_ASSET_MIMES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
}
_BOT_TALK_KEYS = frozenset({
    'message', 'project', 'target_role', 'stage', 'agent_id', 'agent_name', 'priority', 'request_id',
})
_RELAY_TEMPLATE_RE = re.compile(r'\{(message|task_id|project|role)\}')
_RELAY_BOUND_FLAG_RE = re.compile(r'--?[A-Za-z0-9][A-Za-z0-9._-]*')
_RELAY_DETAIL_RE = re.compile(r'[A-Za-z0-9_.=-]{0,48}')
RELAY_OUTCOME_KIND = 'office_relay'
_RELAY_OUTCOME_BACKOFF = (0, 0.05, 0.1, 0.2, 0.4, 0.8)
_LOOPBACK_HOSTS = frozenset({'127.0.0.1', 'localhost', '::1'})
BOT_TALK_REPLY = '收到，馬上處理！'
YT_VIDEO_ID_RE = re.compile(r'^[A-Za-z0-9_-]{11}$')
YT_PLAYLIST_ID_RE = re.compile(r'^[A-Za-z0-9_-]{10,64}$')
YT_ALLOWED_HOSTS = frozenset({
    'www.youtube.com',
    'youtube.com',
    'm.youtube.com',
    'youtu.be',
    'music.youtube.com',
    'www.youtube-nocookie.com',
})
_YT_SECRET_PREFIX_RE = re.compile(r'^(?:sk-|ghp_|github_pat_)', re.I)

HAIR_STYLES = frozenset({
    'short', 'part', 'ponytail', 'bun', 'curly',
    'spiky', 'bob', 'buzz', 'wavy', 'side_swept',
})
TOP_STYLES = frozenset({
    'hoodie', 'shirt', 'blazer', 'sweater', 'vest', 'lab_coat',
})
ACCESSORIES = frozenset({
    'none', 'glasses', 'round_glasses', 'headphones',
    'cap', 'beanie', 'tie', 'badge',
})
PANTS_STYLES = frozenset({'slacks', 'jeans', 'chinos', 'shorts'})
SHOE_STYLES = frozenset({'sneakers', 'dress', 'canvas', 'slippers'})
SIGN_STYLES = frozenset({'neon', 'metallic', 'holo'})
VALID_CHARACTER_IDS = ()
_VALID_CHARACTER_ID_SET = frozenset(VALID_CHARACTER_IDS)
LOCAL_SKIN_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,39}$')
MAX_LOCAL_SKINS = 64
MAX_LOCAL_SKINS_JSON_BYTES = 256 * 1024
_AGENT_ID_RE = re.compile(r'^[A-Za-z0-9:._#/-]{1,80}$')
MAX_AGENT_CHARACTERS = 64
MAX_HIDDEN_EMPTY_PROJECTS = 200
_FORBIDDEN_TEXT_CATS = frozenset({'Cc', 'Cf', 'Zl', 'Zp'})
_PATHLIKE_RE = re.compile(r'/\S|\\|\.\.')

MIN_ZOOM = 0.45
MAX_ZOOM = 2.0
MIN_VOLUME = 0.0
MAX_VOLUME = 1.0
MAX_REQUEST_CACHE = 256
DEFAULT_HANDOFF_LIMIT = 30
MAX_HANDOFF_LIMIT = 100

VALID_DIRECTIONS = frozenset({'dispatch', 'advance', 'rework', 'ship'})
VALID_STATES = frozenset({
    'draft', 'waiting', 'ready', 'claiming', 'running',
    'saved', 'review', 'decision', 'blocked', 'closed',
})

DEFAULT_CAMERA = {
    'follow_boss': True,
    'default_zoom': 1.15,
    'minimap_open': True,
}
DEFAULT_DISPLAY = {
    'active_projects_only': False,
    'show_path_preview': True,
    'hidden_empty_projects': [],
}
DEFAULT_AUDIO = {
    'sfx_enabled': False,
    'bgm_enabled': False,
    'sfx_volume': 0.6,
    'bgm_volume': 0.35,
}
DEFAULT_BOSS_AVATAR = {
    'skin': '#f4c7a1',
    'hair_style': 'part',
    'hair_color': '#1e1b18',
    'top_style': 'blazer',
    'top_color': '#5b21b6',
    'pants_style': 'slacks',
    'pants_color': '#1e1b4b',
    'shoe_style': 'dress',
    'shoe_color': '#451a03',
    'accessory': 'tie',
    'character_id': '',
}
DEFAULT_AGENT_CHARACTERS = {}
DEFAULT_COMPANY_SIGN = {
    'name': 'DEV STUDIO HQ',
    'subtitle': 'SOFTWARE FACTORY',
    'color': '#38bdf8',
    'style': 'neon',
}
DEFAULT_LOUNGE_TV = {
    'url': '',
    'video_id': '',
    'playlist_id': '',
    'enabled': False,
    'muted': True,
}
DEFAULT_FLOOR_PACKS = {}
DEFAULT_PREFS = {
    'camera': DEFAULT_CAMERA,
    'display': DEFAULT_DISPLAY,
    'audio': DEFAULT_AUDIO,
    'boss_avatar': DEFAULT_BOSS_AVATAR,
    'agent_characters': DEFAULT_AGENT_CHARACTERS,
    'company_sign': DEFAULT_COMPANY_SIGN,
    'lounge_tv': DEFAULT_LOUNGE_TV,
    'office_type': DEFAULT_OFFICE_TYPE,
    'floor_packs': DEFAULT_FLOOR_PACKS,
}

_TOP_KEYS = frozenset({
    'camera', 'display', 'audio', 'boss_avatar',
    'agent_characters', 'company_sign', 'lounge_tv',
    'office_type', 'floor_packs', 'request_id',
})
_CAMERA_KEYS = frozenset(DEFAULT_CAMERA)
_DISPLAY_KEYS = frozenset(DEFAULT_DISPLAY)
_AUDIO_KEYS = frozenset(DEFAULT_AUDIO)
_AVATAR_KEYS = frozenset(DEFAULT_BOSS_AVATAR)
_COMPANY_SIGN_KEYS = frozenset(DEFAULT_COMPANY_SIGN)
_LOUNGE_TV_KEYS = frozenset(DEFAULT_LOUNGE_TV)
_AVATAR_COLOR_KEYS = frozenset({'skin', 'hair_color', 'top_color', 'pants_color', 'shoe_color'})
_AVATAR_ENUMS = {
    'hair_style': HAIR_STYLES,
    'top_style': TOP_STYLES,
    'pants_style': PANTS_STYLES,
    'shoe_style': SHOE_STYLES,
    'accessory': ACCESSORIES,
}

_STAGE_ORDER = {
    'boss': 0,
    'dispatch': 1,
    'triage': 1,
    'assign': 1,
    'intake': 1,
    'spec': 2,
    'research': 2,
    'dev': 3,
    'draft': 3,
    'execute': 3,
    'produce': 4,
    'test': 4,
    'review': 5,
    'approve': 5,
    'deploy': 6,
    'sre': 6,
    'done': 7,
    'publish': 7,
}

_HANDOFF_EVENT_KINDS = (
    'office_handoff',
    'task_add',
    'task_created',
    'add',
    'dispatch',
    'ai_intake',
    'ui_create',
    'ui_draft_register',
    'set-state',
    'state_change',
    'progress',
    'ui_task_state',
    'segment-advance',
    'claim',
    'ai_claim',
    'PLAN-READY',
    'READY-LOCAL',
    'SAVED',
    'BLOCKED',
    'closed',
    'DONE',
    'MERGED',
    'merged',
    'auto_close_parent',
)

_SHIP_KINDS = frozenset({'closed', 'DONE', 'MERGED', 'merged', 'auto_close_parent'})
_DISPATCH_KINDS = frozenset({
    'task_add', 'task_created', 'add', 'dispatch',
    'ai_intake', 'ui_create', 'ui_draft_register',
})
_ARROW_RE = re.compile(
    r'\b(draft|waiting|ready|claiming|running|saved|review|decision|blocked|closed)\s*(?:->|→)\s*'
    r'(draft|waiting|ready|claiming|running|saved|review|decision|blocked|closed)\b',
    re.I,
)

_LOCK = threading.Lock()
_REQUEST_CACHE = {}


def default_prefs_path(explicit=None):
    """Resolve externalized office.json path (explicit -> TT_OFFICE_PREFS_PATH -> ~/.config/tt/office.json)."""
    if explicit:
        return Path(explicit).expanduser()
    env_val = os.environ.get('TT_OFFICE_PREFS_PATH')
    if env_val:
        return Path(env_val).expanduser()
    return Path.home() / '.config' / 'tt' / 'office.json'


def prefs_stat_sig(path=None):
    """Cheap stat signature for office.json (None when absent) for SSE change detection."""
    target = default_prefs_path(path)
    try:
        st = target.stat()
    except OSError:
        return None
    return f'{st.st_mtime_ns}:{st.st_size}:{st.st_ino}'


def default_prefs():
    """Return a fresh deep copy of normalized default Office preferences."""
    return {
        'ok': True,
        'version': SCHEMA_VERSION,
        'camera': copy.deepcopy(DEFAULT_CAMERA),
        'display': copy.deepcopy(DEFAULT_DISPLAY),
        'audio': copy.deepcopy(DEFAULT_AUDIO),
        'boss_avatar': copy.deepcopy(DEFAULT_BOSS_AVATAR),
        'agent_characters': {},
        'company_sign': copy.deepcopy(DEFAULT_COMPANY_SIGN),
        'lounge_tv': copy.deepcopy(DEFAULT_LOUNGE_TV),
        'office_type': DEFAULT_OFFICE_TYPE,
        'floor_packs': {},
    }


def _canonical_youtube_url(video_id, playlist_id=''):
    if not video_id:
        return ''
    base = f'https://www.youtube.com/watch?v={video_id}'
    return f'{base}&list={playlist_id}' if playlist_id else base


def parse_youtube_target(raw_url):
    """Strictly parse a YouTube HTTPS URL or bare 11-char video ID into (video_id, playlist_id).

    Rejects any non-YouTube host, non-HTTPS scheme (javascript:, data:, http:), userinfo,
    custom port, malformed path, or invalid video/playlist ID with HTTP 400 (invalid_lounge_tv).
    """
    if not isinstance(raw_url, str) or len(raw_url) > 512:
        raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 網址或影片 ID 格式不正確')
    if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in raw_url):
        raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 網址不可包含控制字元')
    cleaned = raw_url.strip()
    if cleaned == '':
        return '', ''
    if YT_VIDEO_ID_RE.fullmatch(cleaned):
        return cleaned, ''

    try:
        parts = urlsplit(cleaned)
        port = parts.port
    except ValueError:
        raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 網址格式不正確')

    if parts.scheme.lower() != 'https':
        raise store_module.Error(400, 'invalid_lounge_tv', '僅支援標準 HTTPS YouTube 網址或 11 碼影片 ID')
    if parts.username is not None or parts.password is not None or port is not None:
        raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 網址不可包含帳號資訊或自訂連接埠')
    host = (parts.hostname or '').lower()
    if host not in YT_ALLOWED_HOSTS:
        raise store_module.Error(400, 'invalid_lounge_tv', '僅支援官方 YouTube 網域（youtube.com / youtu.be）')
    if '\\' in parts.path or '..' in parts.path:
        raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 路徑格式不正確')

    qdict = {}
    for k, v in parse_qsl(parts.query, keep_blank_values=True):
        if k in ('v', 'list') and k in qdict and qdict[k] != v:
            raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 網址參數重複或衝突')
        qdict.setdefault(k, v)

    segs = [s for s in parts.path.split('/') if s]
    if host == 'youtu.be':
        if len(segs) != 1:
            raise store_module.Error(400, 'invalid_lounge_tv', 'youtu.be 短網址格式不正確')
        video_id = segs[0]
    elif segs == ['watch']:
        video_id = qdict.get('v', '')
    elif len(segs) == 2 and segs[0] in ('live', 'shorts', 'embed'):
        video_id = segs[1]
    else:
        raise store_module.Error(400, 'invalid_lounge_tv', '僅支援 watch、live、shorts、embed 或 youtu.be 影片網址')

    if not YT_VIDEO_ID_RE.fullmatch(video_id):
        raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 影片 ID 格式錯誤（須為 11 碼）')

    playlist_id = ''
    raw_list = qdict.get('list', '')
    if 'list' in qdict and raw_list != '':
        if not YT_PLAYLIST_ID_RE.fullmatch(raw_list):
            raise store_module.Error(400, 'invalid_lounge_tv', 'YouTube 播放清單 ID 格式錯誤')
        playlist_id = raw_list

    return video_id, playlist_id


def _normalize_loaded_lounge_tv(raw_section):
    out = copy.deepcopy(DEFAULT_LOUNGE_TV)
    if not isinstance(raw_section, dict):
        return out
    if type(raw_section.get('enabled')) is bool:
        out['enabled'] = raw_section['enabled']
    if type(raw_section.get('muted')) is bool:
        out['muted'] = raw_section['muted']

    raw_url = raw_section.get('url')
    raw_vid = raw_section.get('video_id')
    raw_pl = raw_section.get('playlist_id')

    vid = ''
    pl = ''
    if isinstance(raw_url, str) and raw_url.strip():
        try:
            vid, pl = parse_youtube_target(raw_url)
        except store_module.Error:
            vid, pl = '', ''
    if not vid and isinstance(raw_vid, str) and YT_VIDEO_ID_RE.fullmatch(raw_vid.strip()):
        vid = raw_vid.strip()
    if not pl and vid and isinstance(raw_pl, str) and YT_PLAYLIST_ID_RE.fullmatch(raw_pl.strip()):
        pl = raw_pl.strip()

    out['video_id'] = vid
    out['playlist_id'] = pl if vid else ''
    out['url'] = _canonical_youtube_url(vid, out['playlist_id']) if vid else ''
    if not vid:
        out['enabled'] = False
    return out


def _scrub_valid_yt_ids_for_scan(obj):
    if not isinstance(obj, dict) or not isinstance(obj.get('lounge_tv'), dict):
        return obj
    tv_copy = dict(obj['lounge_tv'])
    raw_url = tv_copy.get('url')
    if isinstance(raw_url, str) and raw_url.strip():
        try:
            vid, pl = parse_youtube_target(raw_url)
        except store_module.Error:
            vid, pl = '', ''
        if vid and not _YT_SECRET_PREFIX_RE.match(vid):
            masked = raw_url
            if pl and not _YT_SECRET_PREFIX_RE.match(pl):
                masked = masked.replace(pl, 'YT_PL_ID')
            masked = masked.replace(vid, 'YT_VID_ID')
            tv_copy['url'] = masked
    raw_pl = tv_copy.get('playlist_id')
    if isinstance(raw_pl, str) and YT_PLAYLIST_ID_RE.fullmatch(raw_pl) and not _YT_SECRET_PREFIX_RE.match(raw_pl):
        tv_copy['playlist_id'] = 'YT_PL_ID'
    raw_vid = tv_copy.get('video_id')
    if isinstance(raw_vid, str) and YT_VIDEO_ID_RE.fullmatch(raw_vid):
        tv_copy['video_id'] = 'YT_VID_ID'
    out = dict(obj)
    out['lounge_tv'] = tv_copy
    return out


def _validate_lounge_tv_patch(raw_section):
    store_module.require(
        isinstance(raw_section, dict),
        400, 'invalid_lounge_tv', 'lounge_tv 須為 JSON 物件',
    )
    extra = sorted(set(raw_section) - _LOUNGE_TV_KEYS)
    store_module.require(
        not extra,
        400, 'invalid_lounge_tv', f'lounge_tv 包含不支援的欄位：{", ".join(extra)}',
    )
    cleaned = {}
    if 'enabled' in raw_section:
        store_module.require(type(raw_section['enabled']) is bool, 400, 'invalid_lounge_tv', 'lounge_tv.enabled 須為布林值')
        cleaned['enabled'] = raw_section['enabled']
    if 'muted' in raw_section:
        store_module.require(type(raw_section['muted']) is bool, 400, 'invalid_lounge_tv', 'lounge_tv.muted 須為布林值')
        cleaned['muted'] = raw_section['muted']

    if 'url' in raw_section:
        vid, pl = parse_youtube_target(raw_section['url'])
        if 'video_id' in raw_section:
            raw_vid = raw_section['video_id']
            store_module.require(isinstance(raw_vid, str), 400, 'invalid_lounge_tv', 'lounge_tv.video_id 格式錯誤')
            v_trim = raw_vid.strip()
            store_module.require(v_trim == vid, 400, 'invalid_lounge_tv', 'lounge_tv.video_id 與網址解析結果不符')
        if 'playlist_id' in raw_section:
            raw_pl = raw_section['playlist_id']
            store_module.require(isinstance(raw_pl, str), 400, 'invalid_lounge_tv', 'lounge_tv.playlist_id 格式錯誤')
            p_trim = raw_pl.strip()
            if p_trim != '':
                store_module.require(
                    bool(vid) and bool(YT_PLAYLIST_ID_RE.fullmatch(p_trim)),
                    400, 'invalid_lounge_tv', 'lounge_tv.playlist_id 格式錯誤',
                )
                if pl:
                    store_module.require(p_trim == pl, 400, 'invalid_lounge_tv', 'lounge_tv.playlist_id 與網址不符')
                pl = p_trim
        cleaned['video_id'] = vid
        cleaned['playlist_id'] = pl if vid else ''
        cleaned['url'] = _canonical_youtube_url(vid, cleaned['playlist_id']) if vid else ''
        if not vid and 'enabled' not in cleaned:
            cleaned['enabled'] = False
    else:
        if 'video_id' in raw_section:
            raw_vid = raw_section['video_id']
            store_module.require(isinstance(raw_vid, str), 400, 'invalid_lounge_tv', 'lounge_tv.video_id 格式錯誤')
            v_trim = raw_vid.strip()
            store_module.require(
                v_trim == '' or bool(YT_VIDEO_ID_RE.fullmatch(v_trim)),
                400, 'invalid_lounge_tv', 'lounge_tv.video_id 須為 11 碼 YouTube 影片 ID',
            )
            cleaned['video_id'] = v_trim
            if v_trim == '':
                cleaned['playlist_id'] = ''
                cleaned['url'] = ''
                if 'enabled' not in cleaned:
                    cleaned['enabled'] = False
        if 'playlist_id' in raw_section:
            raw_pl = raw_section['playlist_id']
            store_module.require(isinstance(raw_pl, str), 400, 'invalid_lounge_tv', 'lounge_tv.playlist_id 格式錯誤')
            p_trim = raw_pl.strip()
            store_module.require(
                p_trim == '' or bool(YT_PLAYLIST_ID_RE.fullmatch(p_trim)),
                400, 'invalid_lounge_tv', 'lounge_tv.playlist_id 格式錯誤',
            )
            cleaned['playlist_id'] = p_trim
    return cleaned


def _is_finite_number(value):
    return (not isinstance(value, bool)) and isinstance(value, (int, float)) and math.isfinite(float(value))


def _normalize_loaded_section(raw_section, defaults, validators):
    out = copy.deepcopy(defaults)
    if not isinstance(raw_section, dict):
        return out
    for key, validator in validators.items():
        if key in raw_section:
            ok, norm = validator(raw_section[key])
            if ok:
                out[key] = norm
    return out


def _val_bool(v):
    return (True, v) if type(v) is bool else (False, None)


def _val_range(lo, hi):
    def _check(v):
        if _is_finite_number(v) and lo <= float(v) <= hi:
            return True, round(float(v), 3)
        return False, None
    return _check


def _val_hex(v):
    if isinstance(v, str) and HEX_COLOR_RE.fullmatch(v):
        return True, v.lower()
    return False, None


def _val_enum(allowed):
    def _check(v):
        if isinstance(v, str) and v in allowed:
            return True, v
        return False, None
    return _check


def _val_character_id(v, known_skin_ids=None):
    if v is None or v == '':
        return True, ''
    allowed = _VALID_CHARACTER_ID_SET if known_skin_ids is None else (_VALID_CHARACTER_ID_SET | known_skin_ids)
    if isinstance(v, str) and v in allowed:
        return True, v
    return False, None


def _is_valid_agent_id(key):
    if not isinstance(key, str) or not _AGENT_ID_RE.fullmatch(key):
        return False
    if '..' in key or key.startswith('/'):
        return False
    return True


def _normalize_loaded_agent_characters(raw_section, known_skin_ids=None):
    if not isinstance(raw_section, dict):
        return {}
    out = {}
    for key, val in raw_section.items():
        if len(out) >= MAX_AGENT_CHARACTERS:
            break
        if not _is_valid_agent_id(key):
            continue
        ok, norm = _val_character_id(val, known_skin_ids=known_skin_ids)
        if ok and norm:
            out[key] = norm
    return out


def _validate_agent_characters_patch(raw_section, known_skin_ids=None):
    store_module.require(
        isinstance(raw_section, dict),
        400, 'invalid', 'agent_characters 須為 JSON 物件',
    )
    store_module.require(
        len(raw_section) <= MAX_AGENT_CHARACTERS,
        400, 'invalid', f'agent_characters 單次更新不可超過 {MAX_AGENT_CHARACTERS} 筆',
    )
    cleaned = {}
    for key, val in raw_section.items():
        store_module.require(
            _is_valid_agent_id(key),
            400, 'invalid', 'agent_characters 包含不合法的員工識別碼',
        )
        ok, norm = _val_character_id(val, known_skin_ids=known_skin_ids)
        store_module.require(
            ok,
            400, 'invalid', f'agent_characters.{key} 角色代碼不正確',
        )
        cleaned[key] = norm
    return cleaned


def _val_sign_text(min_len, max_len, reject_pathlike=True):
    def _check(v):
        if not isinstance(v, str):
            return False, None
        if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in v):
            return False, None
        cleaned = v.strip()
        if not (min_len <= len(cleaned) <= max_len):
            return False, None
        if reject_pathlike and _PATHLIKE_RE.search(cleaned):
            return False, None
        return True, cleaned
    return _check


def _is_valid_hidden_project_id(item):
    if not isinstance(item, str):
        return False, None
    if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in item):
        return False, None
    cleaned = item.strip()
    if not cleaned or not PROJECT_CODE_RE.fullmatch(cleaned):
        return False, None
    if sense_module._SECRET_RE.search(cleaned):
        return False, None
    return True, cleaned.lower()


def _val_hidden_empty_projects(v):
    if not isinstance(v, list) or len(v) > MAX_HIDDEN_EMPTY_PROJECTS:
        return False, None
    out = []
    seen = set()
    for item in v:
        ok, low = _is_valid_hidden_project_id(item)
        if not ok:
            return False, None
        if low not in seen:
            seen.add(low)
            out.append(low)
    return True, out


def _normalize_loaded_hidden_empty_projects(raw_val):
    if not isinstance(raw_val, list):
        return []
    out = []
    seen = set()
    for item in raw_val:
        if len(out) >= MAX_HIDDEN_EMPTY_PROJECTS:
            break
        ok, low = _is_valid_hidden_project_id(item)
        if ok and low not in seen:
            seen.add(low)
            out.append(low)
    return out


_CAMERA_VALIDATORS = {
    'follow_boss': _val_bool,
    'default_zoom': _val_range(MIN_ZOOM, MAX_ZOOM),
    'minimap_open': _val_bool,
}
_DISPLAY_VALIDATORS = {
    'active_projects_only': _val_bool,
    'show_path_preview': _val_bool,
    'hidden_empty_projects': _val_hidden_empty_projects,
}
_AUDIO_VALIDATORS = {
    'sfx_enabled': _val_bool,
    'bgm_enabled': _val_bool,
    'sfx_volume': _val_range(MIN_VOLUME, MAX_VOLUME),
    'bgm_volume': _val_range(MIN_VOLUME, MAX_VOLUME),
}
_AVATAR_VALIDATORS = {
    'skin': _val_hex,
    'hair_style': _val_enum(HAIR_STYLES),
    'hair_color': _val_hex,
    'top_style': _val_enum(TOP_STYLES),
    'top_color': _val_hex,
    'pants_style': _val_enum(PANTS_STYLES),
    'pants_color': _val_hex,
    'shoe_style': _val_enum(SHOE_STYLES),
    'shoe_color': _val_hex,
    'accessory': _val_enum(ACCESSORIES),
    'character_id': _val_character_id,
}
_COMPANY_SIGN_VALIDATORS = {
    'name': _val_sign_text(1, 28, reject_pathlike=True),
    'subtitle': _val_sign_text(0, 36, reject_pathlike=True),
    'color': _val_hex,
    'style': _val_enum(SIGN_STYLES),
}


def _normalize_loaded_office_type(raw_val, known_ids=None):
    if isinstance(raw_val, str):
        cleaned = raw_val.strip().lower()
        if PACK_ID_RE.fullmatch(cleaned):
            if known_ids is None or cleaned in known_ids:
                return cleaned
    return DEFAULT_OFFICE_TYPE


def _normalize_loaded_floor_packs(raw_section, known_ids=None):
    if not isinstance(raw_section, dict):
        return {}
    out = {}
    for key, val in raw_section.items():
        if len(out) >= MAX_FLOOR_PACKS:
            break
        k = str(key).strip()
        if not FLOOR_KEY_RE.fullmatch(k):
            continue
        if isinstance(val, str):
            pid = val.strip().lower()
            if pid and PACK_ID_RE.fullmatch(pid):
                if known_ids is None or pid in known_ids:
                    out[k] = pid
    return out


def _validate_office_type_patch(raw_val, known_ids):
    store_module.require(
        isinstance(raw_val, str),
        400, 'invalid_office_type', 'office_type 須為字串',
    )
    cleaned = raw_val.strip().lower()
    store_module.require(
        bool(PACK_ID_RE.fullmatch(cleaned)) and cleaned in known_ids,
        400, 'invalid_office_type', '不支援或尚未安裝的辦公室類型',
    )
    return cleaned


def _validate_floor_packs_patch(raw_section, known_ids):
    store_module.require(
        isinstance(raw_section, dict),
        400, 'invalid_floor_packs', 'floor_packs 須為 JSON 物件',
    )
    store_module.require(
        len(raw_section) <= MAX_FLOOR_PACKS,
        400, 'invalid_floor_packs', f'floor_packs 不可超過 {MAX_FLOOR_PACKS} 筆',
    )
    cleaned = {}
    for key, val in raw_section.items():
        store_module.require(
            isinstance(key, str) and bool(FLOOR_KEY_RE.fullmatch(key)),
            400, 'invalid_floor_packs', 'floor_packs 樓層鍵須為 0–9 數字字串',
        )
        if val is None or val == '':
            cleaned[key] = ''
            continue
        store_module.require(
            isinstance(val, str),
            400, 'invalid_floor_packs', f'floor_packs.{key} 格式錯誤',
        )
        pid = val.strip().lower()
        store_module.require(
            bool(PACK_ID_RE.fullmatch(pid)) and pid in known_ids,
            400, 'invalid_floor_packs', f'floor_packs.{key} 指定的辦公室類型不存在',
        )
        cleaned[key] = pid
    return cleaned


def _read_prefs_file(target, packs_dir=None, skins_dir=None, known_skins=None):
    """Read and normalize office.json safely (missing or corrupt file falls back to defaults)."""
    base = default_prefs()
    if not target.is_file():
        return base
    try:
        raw = json.loads(target.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return base
    if not isinstance(raw, dict):
        return base
    known_ids = _known_pack_ids(packs_dir)
    if known_skins is None:
        known_skins = _known_skin_ids(skins_dir)
    avatar_validators = {
        **_AVATAR_VALIDATORS,
        'character_id': lambda v: _val_character_id(v, known_skin_ids=known_skins),
    }
    raw_display = raw.get('display')
    display_norm = _normalize_loaded_section(raw_display, DEFAULT_DISPLAY, _DISPLAY_VALIDATORS)
    if isinstance(raw_display, dict) and 'hidden_empty_projects' in raw_display:
        display_norm['hidden_empty_projects'] = _normalize_loaded_hidden_empty_projects(
            raw_display.get('hidden_empty_projects'),
        )
    return {
        'ok': True,
        'version': SCHEMA_VERSION,
        'camera': _normalize_loaded_section(raw.get('camera'), DEFAULT_CAMERA, _CAMERA_VALIDATORS),
        'display': display_norm,
        'audio': _normalize_loaded_section(raw.get('audio'), DEFAULT_AUDIO, _AUDIO_VALIDATORS),
        'boss_avatar': _normalize_loaded_section(raw.get('boss_avatar'), DEFAULT_BOSS_AVATAR, avatar_validators),
        'agent_characters': _normalize_loaded_agent_characters(raw.get('agent_characters'), known_skin_ids=known_skins),
        'company_sign': _normalize_loaded_section(raw.get('company_sign'), DEFAULT_COMPANY_SIGN, _COMPANY_SIGN_VALIDATORS),
        'lounge_tv': _normalize_loaded_lounge_tv(raw.get('lounge_tv')),
        'office_type': _normalize_loaded_office_type(raw.get('office_type'), known_ids),
        'floor_packs': _normalize_loaded_floor_packs(raw.get('floor_packs'), known_ids),
    }


def load_prefs(path=None, packs_dir=None, skins_dir=None):
    """Load normalized Office preferences from disk (missing/corrupt falls back to defaults)."""
    return _read_prefs_file(default_prefs_path(path), packs_dir=packs_dir, skins_dir=skins_dir)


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


def _validate_patch_section(section_name, raw_section, allowed_keys, validators):
    store_module.require(
        isinstance(raw_section, dict),
        400, 'invalid', f'{section_name} 須為 JSON 物件',
    )
    extra = sorted(set(raw_section) - allowed_keys)
    store_module.require(
        not extra,
        400, 'invalid', f'{section_name} 包含不支援的欄位：{", ".join(extra)}',
    )
    cleaned = {}
    for key, val in raw_section.items():
        ok, norm = validators[key](val)
        if not ok:
            raise store_module.Error(400, 'invalid', f'{section_name}.{key} 格式或範圍錯誤')
        cleaned[key] = norm
    return cleaned


def _write_atomic(target, payload_obj):
    """Scan serialized JSON for secrets/PII, write temp file 0600, fsync, and os.replace."""
    text = json.dumps(payload_obj, ensure_ascii=False, indent=2) + '\n'
    scan_text = json.dumps(_scrub_valid_yt_ids_for_scan(payload_obj), ensure_ascii=False, indent=2) + '\n'
    issues = store_module.scan(scan_text)
    if issues:
        raise store_module.Error(422, 'sensitive', '辦公室設定含敏感資料，請移除後再儲存', issues=issues)

    parent = target.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w',
            encoding='utf-8',
            dir=str(parent),
            prefix='.office-',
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


def update_prefs(path, payload, packs_dir=None, skins_dir=None):
    """Merge partial Office preferences onto current config, validate strictly, and persist atomically."""
    store_module.require(isinstance(payload, dict), 400, 'invalid', '請求格式錯誤')

    # Reject sensitive payloads with 422 before schema/enum rejection.
    raw_scan = store_module.scan(json.dumps(_scrub_valid_yt_ids_for_scan(payload), ensure_ascii=False))
    if raw_scan:
        raise store_module.Error(422, 'sensitive', '辦公室設定含敏感資料，請移除後再送出', issues=raw_scan)

    extra_top = sorted(set(payload) - _TOP_KEYS)
    store_module.require(
        not extra_top,
        400, 'invalid', f'包含不支援的頂層欄位：{", ".join(extra_top)}',
    )
    req_id = _validate_request_id(payload)

    target = default_prefs_path(path)
    known_skins = (
        _known_skin_ids(skins_dir)
        if ('boss_avatar' in payload or 'agent_characters' in payload or target.is_file())
        else None
    )
    avatar_validators = (
        {**_AVATAR_VALIDATORS, 'character_id': lambda v: _val_character_id(v, known_skin_ids=known_skins)}
        if known_skins is not None
        else _AVATAR_VALIDATORS
    )

    patch = {}
    section_specs = (
        ('camera', _CAMERA_KEYS, _CAMERA_VALIDATORS),
        ('display', _DISPLAY_KEYS, _DISPLAY_VALIDATORS),
        ('audio', _AUDIO_KEYS, _AUDIO_VALIDATORS),
        ('boss_avatar', _AVATAR_KEYS, avatar_validators),
        ('company_sign', _COMPANY_SIGN_KEYS, _COMPANY_SIGN_VALIDATORS),
    )
    for sec_name, allowed_keys, validators in section_specs:
        if sec_name in payload:
            patch[sec_name] = _validate_patch_section(sec_name, payload[sec_name], allowed_keys, validators)
    if 'lounge_tv' in payload:
        patch['lounge_tv'] = _validate_lounge_tv_patch(payload['lounge_tv'])
    agent_char_patch = None
    if 'agent_characters' in payload:
        agent_char_patch = _validate_agent_characters_patch(payload['agent_characters'], known_skin_ids=known_skins)

    office_type_patch = None
    floor_packs_patch = None
    if 'office_type' in payload or 'floor_packs' in payload:
        known_ids = _known_pack_ids(packs_dir)
        if 'office_type' in payload:
            office_type_patch = _validate_office_type_patch(payload['office_type'], known_ids)
        if 'floor_packs' in payload:
            floor_packs_patch = _validate_floor_packs_patch(payload['floor_packs'], known_ids)

    resolved_key = str(target.resolve())
    fingerprint = {k: v for k, v in payload.items() if k != 'request_id'}
    signature = store_module.digest(json.dumps(['office/prefs', fingerprint], sort_keys=True, ensure_ascii=False))

    with _LOCK:
        if req_id is not None:
            cache_key = (resolved_key, req_id)
            prev_sig = _REQUEST_CACHE.get(cache_key)
            if prev_sig is not None:
                store_module.require(prev_sig == signature, 409, 'request_reused', '操作識別碼已使用')
                snap = _read_prefs_file(target, packs_dir=packs_dir, skins_dir=skins_dir, known_skins=known_skins)
                snap['replayed'] = True
                return snap

        current = _read_prefs_file(target, packs_dir=packs_dir, skins_dir=skins_dir, known_skins=known_skins)
        for sec_name, changes in patch.items():
            current[sec_name].update(changes)
        if agent_char_patch is not None:
            merged_chars = dict(current.get('agent_characters') or {})
            for aid, cid in agent_char_patch.items():
                if not cid:
                    merged_chars.pop(aid, None)
                else:
                    merged_chars[aid] = cid
            store_module.require(
                len(merged_chars) <= MAX_AGENT_CHARACTERS,
                400, 'invalid', f'agent_characters 總數不可超過 {MAX_AGENT_CHARACTERS} 筆',
            )
            current['agent_characters'] = merged_chars
        if office_type_patch is not None:
            current['office_type'] = office_type_patch
        if floor_packs_patch is not None:
            merged_fp = dict(current.get('floor_packs') or {})
            for fk, pid in floor_packs_patch.items():
                if not pid:
                    merged_fp.pop(fk, None)
                else:
                    merged_fp[fk] = pid
            store_module.require(
                len(merged_fp) <= MAX_FLOOR_PACKS,
                400, 'invalid_floor_packs', f'floor_packs 總數不可超過 {MAX_FLOOR_PACKS} 筆',
            )
            current['floor_packs'] = merged_fp
        if 'lounge_tv' in patch:
            tv = current['lounge_tv']
            if not tv.get('video_id'):
                tv['url'] = ''
                tv['playlist_id'] = ''
                tv['enabled'] = False
            else:
                tv['url'] = _canonical_youtube_url(tv['video_id'], tv.get('playlist_id', ''))

        persisted = {
            'version': SCHEMA_VERSION,
            'camera': current['camera'],
            'display': current['display'],
            'audio': current['audio'],
            'boss_avatar': current['boss_avatar'],
            'agent_characters': current['agent_characters'],
            'company_sign': current['company_sign'],
            'lounge_tv': current['lounge_tv'],
            'office_type': current['office_type'],
            'floor_packs': current['floor_packs'],
        }
        _write_atomic(target, persisted)

        if req_id is not None:
            _record_request((resolved_key, req_id), signature)

        return _read_prefs_file(target, packs_dir=packs_dir, skins_dir=skins_dir, known_skins=known_skins)


def _clean_stage(value):
    text = str(value or '').strip().lower()
    if text and sense_module.is_valid_stage_slug(text):
        return text
    return ''


def _clean_state(value):
    text = str(value or '').strip().lower()
    return text if text in VALID_STATES else ''


def _parse_office_tags(evidence_ref):
    text = str(evidence_ref or '')
    idx = text.find('office=1')
    if idx < 0:
        return None
    tags = {}
    for part in text[idx:].split('|'):
        seg = part.strip()
        if not seg or '=' not in seg:
            continue
        k, v = seg.split('=', 1)
        tags[k.strip()] = v.strip()
    if tags.get('office') != '1':
        return None
    return tags


def _infer_direction(from_stage, to_stage, from_state, to_state, kind=''):
    kind_l = str(kind or '').strip().lower()
    if to_state == 'closed' or to_stage == 'done' or kind in _SHIP_KINDS:
        return 'ship'
    if kind_l in _DISPATCH_KINDS:
        return 'dispatch'
    if from_state == 'closed' and to_state and to_state != 'closed':
        return 'rework'
    if from_state == 'review' and to_state in ('ready', 'running', 'waiting', 'blocked'):
        return 'rework'
    if to_state in ('blocked', 'waiting') and from_state in ('running', 'review', 'claiming'):
        return 'rework'
    if from_stage in _STAGE_ORDER and to_stage in _STAGE_ORDER:
        if _STAGE_ORDER[to_stage] < _STAGE_ORDER[from_stage]:
            return 'rework'
    if from_state in ('', 'draft', 'waiting') and to_state == 'ready':
        return 'dispatch'
    return 'advance'


def _stage_for_state(state_val, task_stage, task_segment):
    if state_val == 'closed':
        return 'done'
    if state_val == 'review':
        return 'review'
    if state_val == 'draft':
        return 'spec'
    if task_stage and task_stage not in ('done', 'review'):
        return task_stage
    if task_segment == 'spec':
        return 'spec'
    return 'dev'


def _build_handoff_item(row):
    task_kv = sense_module.parse_handoff_ref(row['handoff_ref'])
    parent_raw = (task_kv.get('parent') or '').strip()
    parent_id = '' if not parent_raw or parent_raw.lower() in ('none', 'null', '-') else sense_module._scrub(parent_raw, limit=128)
    task_stage = _clean_stage(task_kv.get('stage'))
    task_segment = str(row['segment'] or '').strip().lower()
    task_state = _clean_state(row['state'])

    kind = str(row['kind'] or '').strip()
    kind_l = kind.lower()
    ev_ref = str(row['evidence_ref'] or '').strip()
    tags = _parse_office_tags(ev_ref)

    if tags is not None:
        from_stage = _clean_stage(tags.get('from_stage', ''))
        to_stage = _clean_stage(tags.get('to_stage', ''))
        from_state = _clean_state(tags.get('from_state', ''))
        to_state = _clean_state(tags.get('to_state', ''))
        raw_dir = str(tags.get('dir') or '').strip().lower()
        direction = raw_dir if raw_dir in VALID_DIRECTIONS else _infer_direction(
            from_stage, to_stage, from_state, to_state, kind=kind,
        )
        note = str(tags.get('note') or '').strip()
        if note:
            raw_summary = note
        elif from_state and to_state:
            raw_summary = f'{from_state}->{to_state} ({from_stage or "?"}->{to_stage or "?"})'
        elif direction == 'dispatch' and to_stage:
            raw_summary = f'dispatch -> {to_stage}'
        else:
            raw_summary = f'{from_stage or "?"}->{to_stage or "?"}'
    else:
        ev_kv = sense_module.parse_handoff_ref(ev_ref)
        ev_stage = _clean_stage(ev_kv.get('stage'))
        m_arrow = _ARROW_RE.search(ev_ref)

        if kind in _SHIP_KINDS:
            from_state = m_arrow.group(1).lower() if m_arrow else ('review' if kind in ('MERGED', 'merged') else '')
            to_state = 'closed'
            if from_state == 'review' or kind in ('MERGED', 'merged') or task_segment == 'ship':
                from_stage = 'review'
            elif task_stage and task_stage != 'done':
                from_stage = task_stage
            elif task_segment == 'spec':
                from_stage = 'spec'
            else:
                from_stage = 'dev'
            to_stage = 'done'
            direction = 'ship'
        elif kind_l in _DISPATCH_KINDS:
            from_state = ''
            if m_arrow:
                to_state = m_arrow.group(2).lower()
            elif kind_l == 'dispatch':
                to_state = 'running'
            elif task_state in ('draft', 'waiting', 'ready', 'running') and kind_l in ('add', 'task_created'):
                to_state = task_state
            else:
                to_state = 'ready'
            from_stage = 'boss'
            if ev_stage and ev_stage != 'done':
                to_stage = ev_stage
            elif ' spec ' in f' {ev_ref.lower()} ' or task_stage == 'spec' or task_segment == 'spec':
                to_stage = 'spec'
            elif task_stage and task_stage != 'done':
                to_stage = task_stage
            else:
                to_stage = 'dev'
            direction = 'dispatch'
        else:
            if m_arrow:
                from_state = m_arrow.group(1).lower()
                to_state = m_arrow.group(2).lower()
            elif kind == 'segment-advance':
                from_state, to_state = 'review', 'ready'
            elif kind_l in ('claim', 'ai_claim'):
                from_state, to_state = 'ready', 'running'
            elif kind in ('PLAN-READY', 'READY-LOCAL'):
                from_state, to_state = 'running', 'review'
            elif kind == 'SAVED':
                from_state, to_state = 'running', 'saved'
            elif kind == 'BLOCKED':
                from_state, to_state = 'running', 'blocked'
            else:
                from_state = ''
                to_state = task_state or 'running'

            if kind in ('PLAN-READY', 'segment-advance'):
                from_stage, to_stage = 'spec', 'dev'
            else:
                from_stage = _stage_for_state(
                    from_state,
                    'review' if from_state == 'review' else task_stage,
                    task_segment,
                )
                if ev_stage and to_state != 'closed':
                    to_stage = ev_stage
                else:
                    to_stage = _stage_for_state(to_state, task_stage, task_segment)
            direction = _infer_direction(from_stage, to_stage, from_state, to_state, kind=kind)

        raw_summary = ev_ref if ev_ref else f'{kind}: {from_stage}->{to_stage}'

    return {
        'id': int(row['rowid']),
        'task_id': sense_module._scrub(row['task_id'], limit=128),
        'project': sense_module._scrub(row['project'] or '', limit=64),
        'title': sense_module._scrub(row['title'] or '', limit=120),
        'priority': int(row['priority']) if row['priority'] is not None else 2,
        'from_stage': from_stage,
        'to_stage': to_stage,
        'from_state': from_state,
        'to_state': to_state,
        'direction': direction,
        'parent_id': parent_id,
        'happened_at': int(row['happened_at'] or 0),
        'summary': sense_module._scrub(raw_summary, limit=160),
    }


def list_handoffs(db_path, since=0, limit=DEFAULT_HANDOFF_LIMIT, now=None):
    """Read-only chronological courier handoff feed from SQLite event + task tables.

    `now` is the server clock the rows' `happened_at` was written with, so a client can tell how old a row is
    without trusting its own clock.
    """
    store_module.require(
        type(since) is int and since >= 0,
        400, 'invalid', 'since 須為大於或等於 0 的整數',
    )
    store_module.require(
        type(limit) is int and 1 <= limit <= MAX_HANDOFF_LIMIT,
        400, 'invalid', f'limit 須介於 1 至 {MAX_HANDOFF_LIMIT} 之間',
    )

    kind_placeholders = ','.join('?' * len(_HANDOFF_EVENT_KINDS))
    with contextlib.closing(store_module.connection(db_path, True)) as db:
        db.execute('BEGIN')
        latest_row = db.execute('SELECT coalesce(max(rowid), 0) FROM event').fetchone()
        latest_id = int(latest_row[0]) if latest_row and latest_row[0] is not None else 0

        task_cols = {r[0] for r in db.execute("SELECT name FROM pragma_table_info('task')")}
        prio_expr = 't.priority' if 'priority' in task_cols else '2'
        seg_expr = 't.segment' if 'segment' in task_cols else 'NULL'

        order_dir = 'DESC' if since == 0 else 'ASC'
        sql = f"""
            SELECT e.rowid, e.source, e.event_key, e.task_id, e.kind, e.happened_at, e.evidence_ref,
                   t.project, t.title, t.state, {prio_expr} AS priority, {seg_expr} AS segment, t.handoff_ref
            FROM event e
            LEFT JOIN task t ON t.id = e.task_id
            WHERE e.rowid > ?
              AND e.task_id IS NOT NULL
              AND e.task_id != ''
              AND (e.kind IN ({kind_placeholders}) OR coalesce(e.evidence_ref, '') LIKE '%office=1|%')
              AND (
                e.kind = 'office_handoff'
                OR NOT EXISTS (
                  SELECT 1 FROM event oh
                  WHERE oh.source = e.source
                    AND oh.event_key = e.event_key || ':office-handoff'
                    AND oh.kind = 'office_handoff'
                )
              )
            ORDER BY e.rowid {order_dir}
            LIMIT ?
        """
        rows_ = db.execute(sql, (since, *_HANDOFF_EVENT_KINDS, limit)).fetchall()

    if since == 0:
        rows_ = list(reversed(rows_))

    return {
        'ok': True,
        'latest_id': latest_id,
        'now': int(time.time()) if now is None else int(now),
        'handoffs': [_build_handoff_item(r) for r in rows_],
    }


# ============================================================================
# Wave B: Pluggable Office Packs (Schema v1), DecisionStoreAdapter &
#         Zero-Lock-In 5-Mode AgentRelayAdapter
# ============================================================================

BUILTIN_OFFICE_PACKS = (
    {
        'version': PACK_SCHEMA_VERSION,
        'id': 'software-hq',
        'name': '軟體工程旗艦總部',
        'description': '預設全能研發總部：戰略規劃、開放式工程師工位、審查設計室與 SRE 玻璃機房。',
        'builtin': True,
        'theme_accent': '#38bdf8',
        'counter_labels': ['進行', '待辦', '卡住'],
        'zone_tints': {},
        'rooms': {
            'boss': {
                'label': '老闆室',
                'role': 'boss',
                'subtitle': '高維度戰情指揮與決策核心',
                'accent': '#e6b84c',
                'cards': [
                    {'type': 'kpi_strip', 'title': '全公司即時概況', 'metrics': ['working', 'queued', 'blocked', 'couriers']},
                    {'type': 'status_matrix', 'title': '各專案健康矩陣', 'source': 'projects'},
                    {'type': 'decision_feed', 'title': '核心決策記憶', 'limit': 4},
                    {'type': 'action_bar', 'title': '總控捷徑', 'actions': ['open_boss_hud', 'open_decisions', 'focus_camera']},
                ],
            },
            'war': {
                'label': '戰略會議室',
                'role': 'commander',
                'subtitle': '總指揮受理派工與指揮官規格切 PR 聯合作戰室',
                'accent': '#38bdf8',
                'cards': [
                    {'type': 'kpi_strip', 'title': '作戰室即時指標', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'metric_bars', 'title': '各階段產線負載', 'source': 'stages'},
                    {'type': 'task_list', 'title': '派工與規劃任務清單', 'buckets': ['working', 'queued', 'blocked'], 'limit': 6},
                    {'type': 'quick_dispatch', 'title': '總指揮受理派工', 'stage': 'dispatch', 'placeholder': '輸入新需求交由總指揮受理分流…'},
                    {'type': 'quick_dispatch', 'title': '指揮官快速派發規格', 'stage': 'spec', 'placeholder': '輸入規格或切 PR 項目，派發至指揮官…'},
                    {'type': 'decision_feed', 'title': '架構與交付決策', 'limit': 4},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_decisions', 'open_boss_hud']},
                ],
            },
            'review': {
                'label': '審查設計室',
                'role': 'review',
                'subtitle': '程式碼審查、測試驗收與設計品質把關',
                'accent': '#f59e0b',
                'cards': [
                    {'type': 'kpi_strip', 'title': '審查品質指標', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'metric_bars', 'title': '任務優先度分佈', 'source': 'priority'},
                    {'type': 'task_list', 'title': '待審與驗收清單', 'buckets': ['working', 'queued', 'blocked'], 'limit': 6},
                    {'type': 'decision_feed', 'title': '測試與審查準則', 'category': 'test_review', 'limit': 3},
                    {'type': 'live_stream', 'title': '送審與退件紀錄', 'limit': 6},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_decisions']},
                ],
            },
            'sre': {
                'label': 'SRE 玻璃機房',
                'role': 'sre',
                'subtitle': '持續交付、系統健康度與異常告警監控',
                'accent': '#34d399',
                'cards': [
                    {'type': 'kpi_strip', 'title': '機房與交付指標', 'metrics': ['working', 'queued', 'blocked', 'projects']},
                    {'type': 'status_matrix', 'title': '全專案部署狀態矩陣', 'source': 'projects'},
                    {'type': 'metric_bars', 'title': '專案負載分佈', 'source': 'projects'},
                    {'type': 'task_list', 'title': '交付與告警任務', 'buckets': ['working', 'queued', 'blocked'], 'limit': 5},
                    {'type': 'live_stream', 'title': '即時交付與交接流', 'limit': 6},
                    {'type': 'quick_dispatch', 'title': '建立維運／交付任務', 'stage': 'dev', 'placeholder': '輸入維運檢查或部署項目…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_boss_hud']},
                ],
            },
            'pod': {
                'label': '專案工位',
                'role': 'dev',
                'subtitle': '開放式專案開發工作站與即時數位計數器',
                'accent': '#38bdf8',
                'cards': [
                    {'type': 'kpi_strip', 'title': '工位即時負載', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'task_list', 'title': '本專案任務清單', 'buckets': ['working', 'queued', 'blocked'], 'limit': 8},
                    {'type': 'live_stream', 'title': '專案收發紀錄', 'limit': 5},
                    {'type': 'quick_dispatch', 'title': '快速派單至此專案', 'stage': 'dev', 'placeholder': '輸入開發任務標題，立即派出收發小弟…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss']},
                ],
            },
            'lounge': {
                'label': '休憩電視區',
                'role': 'lounge',
                'subtitle': '手沖咖啡吧、劇院電視牆與收發櫃檯',
                'accent': '#fbbf24',
                'cards': [
                    {'type': 'kpi_strip', 'title': '中庭狀態', 'metrics': ['agents', 'couriers', 'working', 'queued']},
                    {'type': 'live_stream', 'title': '全公司最新收發動態', 'limit': 6},
                    {'type': 'action_bar', 'title': '中庭捷徑', 'actions': ['open_tv', 'focus_camera', 'send_boss']},
                ],
            },
            'balcony': {
                'label': '景觀陽台',
                'role': 'lounge',
                'subtitle': '高空天際線露台與靈感放風區',
                'accent': '#fbbf24',
                'cards': [
                    {'type': 'kpi_strip', 'title': '陽台概況', 'metrics': ['agents', 'working', 'queued']},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss']},
                ],
            },
        },
    },
    {
        'version': PACK_SCHEMA_VERSION,
        'id': 'creative-studio',
        'name': '內容創作與自媒體工作室',
        'description': '專為內容團隊、影片腳本與設計製程打造的暖色工坊：選題策劃、創作工位、審稿設計與發布排程。',
        'builtin': True,
        'theme_accent': '#f59e0b',
        'counter_labels': ['製作', '排程', '待修'],
        'zone_tints': {
            'war': 'rgba(245, 158, 11, 0.14)',
            'review': 'rgba(251, 191, 36, 0.10)',
            'sre': 'rgba(217, 119, 6, 0.18)',
        },
        'rooms': {
            'boss': {
                'label': '主編總控室',
                'role': 'boss',
                'subtitle': '內容方向定調、選題拍板與頻道節奏總覽',
                'accent': '#f59e0b',
                'cards': [
                    {'type': 'kpi_strip', 'title': '工作室製片概況', 'metrics': ['working', 'queued', 'blocked', 'couriers']},
                    {'type': 'status_matrix', 'title': '各頻道／系列健康度', 'source': 'projects'},
                    {'type': 'decision_feed', 'title': '品牌調性與內容準則', 'limit': 4},
                    {'type': 'action_bar', 'title': '主編捷徑', 'actions': ['open_boss_hud', 'open_decisions', 'focus_camera']},
                ],
            },
            'war': {
                'label': '選題策劃室',
                'role': 'commander',
                'subtitle': '爆款選題發想、腳本大綱與排期策略',
                'accent': '#f59e0b',
                'cards': [
                    {'type': 'kpi_strip', 'title': '策劃室節奏', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'metric_bars', 'title': '內容製程分佈', 'source': 'stages'},
                    {'type': 'decision_feed', 'title': '選題與風格決策', 'limit': 4},
                    {'type': 'task_list', 'title': '待策劃與選題池', 'buckets': ['working', 'queued', 'blocked'], 'limit': 6},
                    {'type': 'quick_dispatch', 'title': '快速提案新選題', 'stage': 'spec', 'placeholder': '輸入新企劃、腳本或專題標題…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_decisions']},
                ],
            },
            'review': {
                'label': '審稿設計室',
                'role': 'review',
                'subtitle': '視覺封面、文案潤飾與成片終審',
                'accent': '#fb923c',
                'cards': [
                    {'type': 'kpi_strip', 'title': '審稿進度', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'metric_bars', 'title': '稿件緊急度分佈', 'source': 'priority'},
                    {'type': 'task_list', 'title': '待審稿與視覺校對', 'buckets': ['working', 'queued', 'blocked'], 'limit': 6},
                    {'type': 'decision_feed', 'title': '設計與審稿準則', 'limit': 3},
                    {'type': 'live_stream', 'title': '審稿與修訂動態', 'limit': 6},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_decisions']},
                ],
            },
            'sre': {
                'label': '發布排程中控',
                'role': 'sre',
                'subtitle': '多平台排程上片、素材封存與發布監控',
                'accent': '#f59e0b',
                'cards': [
                    {'type': 'kpi_strip', 'title': '發布中控指標', 'metrics': ['working', 'queued', 'blocked', 'projects']},
                    {'type': 'status_matrix', 'title': '各系列發布排程矩陣', 'source': 'projects'},
                    {'type': 'metric_bars', 'title': '各頻道產能負載', 'source': 'projects'},
                    {'type': 'live_stream', 'title': '近期發布與交接流', 'limit': 6},
                    {'type': 'quick_dispatch', 'title': '新增發布排程任務', 'stage': 'dev', 'placeholder': '輸入待上架素材或發布排程項目…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_boss_hud']},
                ],
            },
            'pod': {
                'label': '創作者工位',
                'role': 'dev',
                'subtitle': '剪輯、撰稿與設計製作專區',
                'accent': '#f59e0b',
                'cards': [
                    {'type': 'kpi_strip', 'title': '創作工位負載', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'task_list', 'title': '製作中與排程清單', 'buckets': ['working', 'queued', 'blocked'], 'limit': 8},
                    {'type': 'live_stream', 'title': '稿件收發紀錄', 'limit': 5},
                    {'type': 'quick_dispatch', 'title': '快速派發創作任務', 'stage': 'dev', 'placeholder': '輸入腳本、剪輯或封面製作需求…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss']},
                ],
            },
            'lounge': {
                'label': '靈感休憩區',
                'role': 'lounge',
                'subtitle': '咖啡靈感角、影音觀摩電視與交流空間',
                'accent': '#fbbf24',
                'cards': [
                    {'type': 'kpi_strip', 'title': '靈感區動態', 'metrics': ['agents', 'couriers', 'working', 'queued']},
                    {'type': 'live_stream', 'title': '工作室即時動態', 'limit': 6},
                    {'type': 'action_bar', 'title': '休憩捷徑', 'actions': ['open_tv', 'focus_camera', 'send_boss']},
                ],
            },
            'balcony': {
                'label': '景觀陽台',
                'role': 'lounge',
                'subtitle': '城市夜景露台與創意發想角',
                'accent': '#fbbf24',
                'cards': [
                    {'type': 'kpi_strip', 'title': '陽台概況', 'metrics': ['agents', 'working', 'queued']},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss']},
                ],
            },
        },
    },
    {
        'version': PACK_SCHEMA_VERSION,
        'id': 'ops-command',
        'name': '營運商務與客服指揮中心',
        'description': '面向商務營運、工單調度與 SLA 品保的即時指揮空間：營運戰情、業務工位、品保稽核與 SLA 調度。',
        'builtin': True,
        'theme_accent': '#34d399',
        'counter_labels': ['處理', '排隊', '升級'],
        'zone_tints': {
            'war': 'rgba(52, 211, 153, 0.10)',
            'sre': 'rgba(16, 185, 129, 0.14)',
        },
        'rooms': {
            'boss': {
                'label': '營運總控室',
                'role': 'boss',
                'subtitle': '跨線 SLA 監控、升級核決與營運決策中心',
                'accent': '#34d399',
                'cards': [
                    {'type': 'kpi_strip', 'title': '營運總覽指標', 'metrics': ['working', 'queued', 'blocked', 'couriers']},
                    {'type': 'status_matrix', 'title': '各業務線健康矩陣', 'source': 'projects'},
                    {'type': 'decision_feed', 'title': '營運 SOP 與決策規則', 'limit': 4},
                    {'type': 'action_bar', 'title': '營運捷徑', 'actions': ['open_boss_hud', 'open_decisions', 'focus_camera']},
                ],
            },
            'war': {
                'label': '營運戰情室',
                'role': 'commander',
                'subtitle': '跨部門調度、異常分流與資源配置',
                'accent': '#34d399',
                'cards': [
                    {'type': 'kpi_strip', 'title': '戰情即時指標', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'status_matrix', 'title': '各業務線 SLA 矩陣', 'source': 'projects'},
                    {'type': 'metric_bars', 'title': '工單階段負載分佈', 'source': 'stages'},
                    {'type': 'decision_feed', 'title': '營運與升級決策', 'limit': 4},
                    {'type': 'quick_dispatch', 'title': '快速分派營運工單', 'stage': 'spec', 'placeholder': '輸入異常通報或營運調度項目…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_decisions', 'open_boss_hud']},
                ],
            },
            'review': {
                'label': '品保稽核室',
                'role': 'review',
                'subtitle': '服務品質抽檢、合規複核與客訴回訪',
                'accent': '#2dd4bf',
                'cards': [
                    {'type': 'kpi_strip', 'title': '品保稽核指標', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'metric_bars', 'title': '案件優先等級分佈', 'source': 'priority'},
                    {'type': 'task_list', 'title': '待稽核與複檢清單', 'buckets': ['working', 'queued', 'blocked'], 'limit': 6},
                    {'type': 'decision_feed', 'title': '合規與品保準則', 'limit': 3},
                    {'type': 'live_stream', 'title': '稽核與退件紀錄', 'limit': 6},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_decisions']},
                ],
            },
            'sre': {
                'label': 'SLA 調度中控',
                'role': 'sre',
                'subtitle': '服務水準監測、排隊水位與異常升級中樞',
                'accent': '#10b981',
                'cards': [
                    {'type': 'kpi_strip', 'title': 'SLA 即時水位', 'metrics': ['working', 'queued', 'blocked', 'projects']},
                    {'type': 'status_matrix', 'title': '各線 SLA 與異常矩陣', 'source': 'projects'},
                    {'type': 'metric_bars', 'title': '各業務線佇列水位', 'source': 'projects'},
                    {'type': 'task_list', 'title': '升級與緊急工單', 'buckets': ['blocked', 'working', 'queued'], 'limit': 6},
                    {'type': 'live_stream', 'title': '即時調度與結案流', 'limit': 6},
                    {'type': 'quick_dispatch', 'title': '建立 SLA 緊急調度', 'stage': 'dev', 'placeholder': '輸入須優先處理的 SLA 項目…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss', 'open_boss_hud']},
                ],
            },
            'pod': {
                'label': '業務工位',
                'role': 'dev',
                'subtitle': '第一線商務與客服工單處理專區',
                'accent': '#34d399',
                'cards': [
                    {'type': 'kpi_strip', 'title': '業務線即時負荷', 'metrics': ['working', 'queued', 'blocked', 'agents']},
                    {'type': 'task_list', 'title': '處理中與排隊工單', 'buckets': ['working', 'queued', 'blocked'], 'limit': 8},
                    {'type': 'live_stream', 'title': '工單流轉紀錄', 'limit': 5},
                    {'type': 'quick_dispatch', 'title': '派單至此業務線', 'stage': 'dev', 'placeholder': '輸入工單或商務跟進事項…'},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss']},
                ],
            },
            'lounge': {
                'label': '休憩咖啡區',
                'role': 'lounge',
                'subtitle': '值班輪休咖啡吧與即時看板區',
                'accent': '#34d399',
                'cards': [
                    {'type': 'kpi_strip', 'title': '休憩區概況', 'metrics': ['agents', 'couriers', 'working', 'queued']},
                    {'type': 'live_stream', 'title': '指揮中心最新流轉', 'limit': 6},
                    {'type': 'action_bar', 'title': '中庭捷徑', 'actions': ['open_tv', 'focus_camera', 'send_boss']},
                ],
            },
            'balcony': {
                'label': '景觀陽台',
                'role': 'lounge',
                'subtitle': '高空露台輪休透氣區',
                'accent': '#fbbf24',
                'cards': [
                    {'type': 'kpi_strip', 'title': '陽台概況', 'metrics': ['agents', 'working', 'queued']},
                    {'type': 'action_bar', 'title': '快速操作', 'actions': ['focus_camera', 'send_boss']},
                ],
            },
        },
    },
)

BUILTIN_PACK_IDS = tuple(p['id'] for p in BUILTIN_OFFICE_PACKS)
_BUILTIN_PACK_ID_SET = frozenset(BUILTIN_PACK_IDS)


def default_packs_dir(explicit=None):
    """Resolve user Office Packs directory (explicit -> TT_OFFICE_PACKS_DIR -> ~/.config/tt/office-packs)."""
    if explicit:
        return Path(explicit).expanduser()
    env_val = os.environ.get('TT_OFFICE_PACKS_DIR')
    if env_val:
        return Path(env_val).expanduser()
    return Path.home() / '.config' / 'tt' / 'office-packs'


def _clean_short_text(raw, min_len=0, max_len=120):
    if not isinstance(raw, str):
        return None
    if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in raw):
        return None
    text = raw.strip()
    if not (min_len <= len(text) <= max_len):
        return None
    return text


def _validate_rel_image_path(rel_path):
    """Validate a safe relative image path inside a pack directory (no traversal, hidden files, or non-images)."""
    if not isinstance(rel_path, str):
        return None
    cleaned = rel_path.strip()
    if (
        not cleaned
        or len(cleaned) > 160
        or '\\' in cleaned
        or '\x00' in cleaned
        or '..' in cleaned
        or cleaned.startswith('/')
        or cleaned.endswith('/')
        or '//' in cleaned
    ):
        return None
    segments = cleaned.split('/')
    for seg in segments:
        if (
            not seg
            or seg in ('.', '..')
            or seg.startswith('.')
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in seg)
        ):
            return None
    suffix = Path(segments[-1]).suffix.lower()
    if suffix not in PACK_ASSET_MIMES:
        return None
    return cleaned


def _verify_pack_asset_exists_safe(pack_dir_resolved, rel_path):
    """Ensure rel_path exists as a regular file inside pack_dir_resolved without symlink escape."""
    cur = pack_dir_resolved
    for seg in rel_path.split('/'):
        cur = cur / seg
        if cur.is_symlink():
            return False
    try:
        st = os.lstat(cur)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return False
    if st.st_size > MAX_PACK_ASSET_BYTES:
        return False
    try:
        resolved = cur.resolve(strict=True)
    except OSError:
        return False
    return resolved.is_relative_to(pack_dir_resolved)


def _validate_card_spec(raw_card):
    if not isinstance(raw_card, dict):
        return None, 'card entry must be an object'
    ctype = raw_card.get('type')
    if not isinstance(ctype, str) or ctype not in VALID_CARD_WIDGETS:
        return None, f'unsupported card widget type: {ctype!r}'

    card = {'type': ctype}
    if 'title' in raw_card:
        title = _clean_short_text(raw_card['title'], 1, 48)
        if title is None:
            return None, 'invalid card title'
        card['title'] = title

    if 'source' in raw_card:
        src = _clean_short_text(raw_card['source'], 1, 24)
        if src not in ('stages', 'priority', 'projects', 'room', 'rooms'):
            return None, 'invalid card source'
        card['source'] = src

    if 'limit' in raw_card:
        lim = raw_card['limit']
        if type(lim) is not int or not (1 <= lim <= 24):
            return None, 'invalid card limit'
        card['limit'] = lim

    if 'category' in raw_card:
        cat = _clean_short_text(raw_card['category'], 1, 32)
        if cat is None or not re.fullmatch(r'[a-z0-9_-]{1,32}', cat):
            return None, 'invalid card category'
        card['category'] = cat

    if 'stage' in raw_card:
        stg = _clean_short_text(raw_card['stage'], 1, 24)
        if stg not in ('dispatch', 'spec', 'dev'):
            return None, 'invalid card stage'
        card['stage'] = stg

    if 'placeholder' in raw_card:
        ph = _clean_short_text(raw_card['placeholder'], 1, 80)
        if ph is None:
            return None, 'invalid card placeholder'
        card['placeholder'] = ph

    if 'metrics' in raw_card:
        raw_m = raw_card['metrics']
        if not isinstance(raw_m, list) or not (1 <= len(raw_m) <= 6):
            return None, 'invalid card metrics'
        clean_m = []
        for item in raw_m:
            if not isinstance(item, str) or not re.fullmatch(r'[a-z0-9_-]{1,24}', item):
                return None, 'invalid card metric key'
            clean_m.append(item)
        card['metrics'] = clean_m

    if 'buckets' in raw_card:
        raw_b = raw_card['buckets']
        if not isinstance(raw_b, list) or not (1 <= len(raw_b) <= 3):
            return None, 'invalid card buckets'
        clean_b = []
        for item in raw_b:
            if item not in ('working', 'queued', 'blocked'):
                return None, 'invalid card bucket'
            clean_b.append(item)
        card['buckets'] = clean_b

    if 'actions' in raw_card:
        raw_a = raw_card['actions']
        if not isinstance(raw_a, list) or not (1 <= len(raw_a) <= 6):
            return None, 'invalid card actions'
        clean_a = []
        for item in raw_a:
            if item not in VALID_CARD_ACTIONS:
                return None, f'unsupported card action: {item!r}'
            clean_a.append(item)
        card['actions'] = clean_a

    return card, None


def _validate_external_pack_manifest(raw, expected_id, pack_dir_resolved):
    if not isinstance(raw, dict):
        return None, 'pack.json root must be a JSON object'
    if type(raw.get('version')) is not int or raw.get('version') != PACK_SCHEMA_VERSION:
        return None, 'version must be 1'
    pid = raw.get('id')
    if not isinstance(pid, str) or not PACK_ID_RE.fullmatch(pid) or pid != expected_id:
        return None, 'id must match directory name and ^[a-z0-9][a-z0-9_-]{1,39}$'
    if pid in _BUILTIN_PACK_ID_SET:
        return None, 'cannot override built-in pack id'

    name = _clean_short_text(raw.get('name'), 1, 48)
    if name is None:
        return None, 'name must be 1..48 chars'

    description = ''
    if 'description' in raw and raw['description'] is not None:
        description = _clean_short_text(raw['description'], 0, 180)
        if description is None:
            return None, 'invalid description'

    theme_accent = '#38bdf8'
    if 'theme_accent' in raw and raw['theme_accent'] is not None:
        ok_hex, norm_hex = _val_hex(raw['theme_accent'])
        if not ok_hex:
            return None, 'theme_accent must be #RRGGBB hex'
        theme_accent = norm_hex

    counter_labels = ['進行', '待辦', '卡住']
    if 'counter_labels' in raw and raw['counter_labels'] is not None:
        raw_cl = raw['counter_labels']
        if not isinstance(raw_cl, list) or len(raw_cl) != 3:
            return None, 'counter_labels must be a 3-item list'
        cleaned_cl = []
        for lbl in raw_cl:
            c = _clean_short_text(lbl, 1, 8)
            if c is None:
                return None, 'counter_labels items must be 1..8 chars'
            cleaned_cl.append(c)
        counter_labels = cleaned_cl

    zone_tints = {}
    if 'zone_tints' in raw and raw['zone_tints'] is not None:
        if not isinstance(raw['zone_tints'], dict):
            return None, 'zone_tints must be an object'
        for zk, zv in raw['zone_tints'].items():
            if zk not in VALID_PACK_ROOM_KEYS:
                return None, f'invalid zone_tints room key: {zk!r}'
            if not isinstance(zv, str) or not (HEX_COLOR_RE.fullmatch(zv.strip()) or RGBA_COLOR_RE.fullmatch(zv.strip())):
                return None, f'invalid zone_tints color for {zk}'
            zone_tints[zk] = zv.strip()

    raw_rooms = raw.get('rooms')
    if not isinstance(raw_rooms, dict) or len(raw_rooms) == 0:
        return None, 'rooms must be a non-empty object'

    clean_rooms = {}
    for rk, rval in raw_rooms.items():
        if rk not in VALID_PACK_ROOM_KEYS:
            return None, f'unsupported room key: {rk!r}'
        if not isinstance(rval, dict):
            return None, f'room {rk} must be an object'
        entry = {}
        if 'label' in rval and rval['label'] is not None:
            rlbl = _clean_short_text(rval['label'], 1, 32)
            if rlbl is None:
                return None, f'invalid rooms.{rk}.label'
            entry['label'] = rlbl
        if 'subtitle' in rval and rval['subtitle'] is not None:
            rsub = _clean_short_text(rval['subtitle'], 0, 80)
            if rsub is None:
                return None, f'invalid rooms.{rk}.subtitle'
            entry['subtitle'] = rsub
        if 'role' in rval and rval['role'] is not None:
            rrole = _clean_short_text(rval['role'], 1, 24)
            if rrole is None or not re.fullmatch(r'[a-z0-9_-]{1,24}', rrole):
                return None, f'invalid rooms.{rk}.role'
            entry['role'] = rrole
        if 'accent' in rval and rval['accent'] is not None:
            ok_hex, norm_hex = _val_hex(rval['accent'])
            if not ok_hex:
                return None, f'invalid rooms.{rk}.accent'
            entry['accent'] = norm_hex
        if 'cards' in rval and rval['cards'] is not None:
            raw_cards = rval['cards']
            if not isinstance(raw_cards, list) or len(raw_cards) > MAX_CARDS_PER_ROOM:
                return None, f'rooms.{rk}.cards must be a list of at most {MAX_CARDS_PER_ROOM} cards'
            cards = []
            for raw_card in raw_cards:
                c_obj, c_err = _validate_card_spec(raw_card)
                if c_err:
                    return None, f'rooms.{rk}.cards: {c_err}'
                cards.append(c_obj)
            entry['cards'] = cards
        clean_rooms[rk] = entry

    pack_out = {
        'version': PACK_SCHEMA_VERSION,
        'id': pid,
        'name': name,
        'description': description,
        'builtin': False,
        'theme_accent': theme_accent,
        'counter_labels': counter_labels,
        'zone_tints': zone_tints,
        'rooms': clean_rooms,
    }

    for bg_key in ('background_night', 'background_day'):
        if bg_key in raw and raw[bg_key] not in (None, ''):
            rel = _validate_rel_image_path(raw[bg_key])
            if rel is None:
                return None, f'invalid {bg_key} path'
            if not _verify_pack_asset_exists_safe(pack_dir_resolved, rel):
                return None, f'{bg_key} file missing or unsafe'
            pack_out[bg_key] = rel
            pack_out[f'{bg_key}_url'] = f'/api/office/pack-asset/{pid}/{rel}'

    return pack_out, None


def _read_pack_json_safe(pack_json_path):
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(str(pack_json_path), flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return None, 'pack.json symlink not allowed'
        return None, 'pack.json unreadable'
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            return None, 'pack.json is not a regular file'
        if fst.st_size > MAX_PACK_JSON_BYTES:
            return None, f'pack.json exceeds {MAX_PACK_JSON_BYTES} bytes'
        with os.fdopen(fd, 'rb') as fh:
            fd = -1
            raw_bytes = fh.read(MAX_PACK_JSON_BYTES + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(raw_bytes) > MAX_PACK_JSON_BYTES:
        return None, f'pack.json exceeds {MAX_PACK_JSON_BYTES} bytes'
    try:
        text = raw_bytes.decode('utf-8')
    except UnicodeDecodeError:
        return None, 'pack.json is not valid UTF-8'
    if store_module.scan(text):
        return None, 'pack.json contains sensitive data'
    try:
        data = json.loads(text)
    except ValueError:
        return None, 'pack.json is not valid JSON'
    return data, None


def list_office_packs(packs_dir=None):
    """Return built-in Office Packs plus safely auto-discovered external packs from packs_dir."""
    packs = [copy.deepcopy(p) for p in BUILTIN_OFFICE_PACKS]
    errors = []

    root = default_packs_dir(packs_dir)
    if root.exists() and root.is_dir() and not root.is_symlink():
        try:
            root_resolved = root.resolve(strict=True)
            entries = sorted(os.scandir(root_resolved), key=lambda e: e.name)
        except OSError:
            entries = []
            root_resolved = None

        discovered = 0
        for entry in entries:
            if discovered >= MAX_EXTERNAL_PACKS:
                break
            name = entry.name
            if name.startswith('.'):
                continue
            if entry.is_symlink():
                errors.append({'pack_id': sense_module._scrub(name, limit=48), 'error': 'pack symlink not allowed'})
                continue
            if not entry.is_dir(follow_symlinks=False):
                continue
            if not PACK_ID_RE.fullmatch(name):
                errors.append({'pack_id': sense_module._scrub(name, limit=48), 'error': 'invalid pack_id directory name'})
                continue
            try:
                pack_dir_resolved = Path(entry.path).resolve(strict=True)
            except OSError:
                continue
            if root_resolved is None or not pack_dir_resolved.is_relative_to(root_resolved):
                errors.append({'pack_id': name, 'error': 'pack directory escapes root'})
                continue
            pack_json = pack_dir_resolved / 'pack.json'
            if not pack_json.exists() and not pack_json.is_symlink():
                continue
            raw_data, read_err = _read_pack_json_safe(pack_json)
            if read_err:
                errors.append({'pack_id': name, 'error': read_err})
                continue
            manifest, val_err = _validate_external_pack_manifest(raw_data, name, pack_dir_resolved)
            if val_err:
                errors.append({'pack_id': name, 'error': val_err})
                continue
            packs.append(manifest)
            discovered += 1

    return {
        'ok': True,
        'version': PACK_SCHEMA_VERSION,
        'builtin_ids': list(BUILTIN_PACK_IDS),
        'packs': packs,
        'errors': errors,
    }


def _known_pack_ids(packs_dir=None):
    listing = list_office_packs(packs_dir=packs_dir)
    return frozenset(p['id'] for p in listing['packs'])


def resolve_pack_asset(pack_id, rel_path, packs_dir=None):
    """Safely load a pack image asset (.png/.jpg/.jpeg/.webp <= 8 MiB) with O_NOFOLLOW containment."""
    store_module.require(
        isinstance(pack_id, str) and bool(PACK_ID_RE.fullmatch(pack_id)),
        400, 'invalid', '不合法的擴充包識別碼',
    )
    if not isinstance(rel_path, str) or not rel_path:
        raise store_module.Error(400, 'invalid', '不合法的資源路徑')
    store_module.require(
        '\\' not in rel_path and '\x00' not in rel_path and '..' not in rel_path
        and not rel_path.startswith('/') and not rel_path.endswith('/') and '//' not in rel_path,
        400, 'invalid', '不合法的資源路徑',
    )
    segments = rel_path.split('/')
    for seg in segments:
        store_module.require(
            bool(seg) and seg not in ('.', '..')
            and not any(ord(ch) < 32 or ord(ch) == 127 for ch in seg),
            400, 'invalid', '不合法的資源路徑',
        )
        store_module.require(not seg.startswith('.'), 403, 'forbidden', '禁止存取隱藏檔案')

    suffix = Path(segments[-1]).suffix.lower()
    mime = PACK_ASSET_MIMES.get(suffix)
    store_module.require(mime is not None, 403, 'forbidden', '不支援的擴充包圖片格式')

    root = default_packs_dir(packs_dir)
    if not root.exists() or not root.is_dir():
        raise store_module.Error(404, 'missing', '找不到資源')
    store_module.require(not root.is_symlink(), 403, 'forbidden', '禁止存取連結路徑')
    root_resolved = root.resolve(strict=True)

    pack_dir = root_resolved / pack_id
    store_module.require(not pack_dir.is_symlink(), 403, 'forbidden', '禁止存取連結路徑')
    if not pack_dir.exists() or not pack_dir.is_dir():
        raise store_module.Error(404, 'missing', '找不到資源')
    pack_resolved = pack_dir.resolve(strict=True)
    store_module.require(pack_resolved.is_relative_to(root_resolved), 403, 'forbidden', '禁止存取路徑')

    cur = pack_resolved
    for seg in segments:
        cur = cur / seg
        store_module.require(not cur.is_symlink(), 403, 'forbidden', '禁止存取連結路徑')

    try:
        st = os.lstat(cur)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.ENAMETOOLONG):
            raise store_module.Error(404, 'missing', '找不到資源')
        raise
    store_module.require(not stat.S_ISLNK(st.st_mode), 403, 'forbidden', '禁止存取連結路徑')
    if not stat.S_ISREG(st.st_mode):
        raise store_module.Error(404, 'missing', '找不到資源')

    resolved = cur.resolve(strict=True)
    store_module.require(resolved.is_relative_to(pack_resolved), 403, 'forbidden', '禁止存取路徑')

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(str(cur), flags)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EACCES, errno.EPERM):
            raise store_module.Error(403, 'forbidden', '禁止存取連結路徑')
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            raise store_module.Error(404, 'missing', '找不到資源')
        raise
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            raise store_module.Error(404, 'missing', '找不到資源')
        store_module.require(fst.st_size <= MAX_PACK_ASSET_BYTES, 413, 'too_large', '圖片檔案超過 8 MiB 上限')
        with os.fdopen(fd, 'rb') as fh:
            fd = -1
            data = fh.read(MAX_PACK_ASSET_BYTES + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    store_module.require(len(data) <= MAX_PACK_ASSET_BYTES, 413, 'too_large', '圖片檔案超過 8 MiB 上限')
    return data, mime


def _escape_sql_like(text):
    return text.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')


def _parse_tags_json(raw):
    if not raw or not isinstance(raw, str):
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    out = []
    for item in parsed[:24]:
        clean = sense_module._scrub(str(item), limit=48)
        if clean:
            out.append(clean)
    return out


def list_decisions(hub_path=None, q='', category='', scope='', status='active', limit=DEFAULT_DECISION_LIMIT):
    """Read-only DecisionStoreAdapter over optional Hub SQLite decisions table."""
    store_module.require(isinstance(q, str) and len(q) <= 120, 400, 'invalid', '搜尋關鍵字過長或格式錯誤')
    store_module.require(isinstance(category, str) and len(category) <= 48, 400, 'invalid', 'category 格式錯誤')
    store_module.require(isinstance(scope, str) and len(scope) <= 64, 400, 'invalid', 'scope 格式錯誤')
    store_module.require(
        isinstance(status, str) and status in VALID_DECISION_STATUSES,
        400, 'invalid', 'status 須為 active、all、superseded 或 archived',
    )
    store_module.require(
        type(limit) is int and 1 <= limit <= MAX_DECISION_LIMIT,
        400, 'invalid', f'limit 須介於 1 至 {MAX_DECISION_LIMIT} 之間',
    )

    q_clean = q.strip()
    cat_clean = category.strip()
    scope_clean = scope.strip()

    empty_resp = {
        'ok': True,
        'available': False,
        'total': 0,
        'categories': [],
        'scopes': [],
        'decisions': [],
    }

    resolved = sense_module.hub_db_path(hub_path)
    if not resolved.is_file():
        return empty_resp

    uri = resolved.resolve().as_uri() + '?mode=ro'
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=1.5)
    except sqlite3.Error:
        return empty_resp

    conn.row_factory = sqlite3.Row
    try:
        with contextlib.closing(conn) as db:
            has_table = db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='decisions'"
            ).fetchone()
            if not has_table:
                return empty_resp

            cols = {r[1] for r in db.execute('PRAGMA table_info(decisions)').fetchall()}

            def col_expr(name, default_sql="''"):
                return name if name in cols else f'{default_sql} AS {name}'

            select_cols = ', '.join([
                col_expr('id'),
                col_expr('policy_code'),
                col_expr('category', "'general'"),
                col_expr('scope', "'global'"),
                col_expr('topic'),
                col_expr('decision'),
                col_expr('when_trigger'),
                col_expr('principle'),
                col_expr('default_action'),
                col_expr('authority', "'decide_and_notify'"),
                col_expr('exceptions'),
                col_expr('status', "'active'"),
                col_expr('hit_count', '0'),
                col_expr('last_hit_at', 'NULL'),
                col_expr('created_at', '0'),
                col_expr('updated_at', '0'),
                col_expr('tags_json', "'[]'"),
            ])

            facet_where = []
            facet_args = []
            if status != 'all' and 'status' in cols:
                facet_where.append('status = ?')
                facet_args.append(status)
            facet_clause = (' WHERE ' + ' AND '.join(facet_where)) if facet_where else ''

            categories = []
            if 'category' in cols:
                categories = [
                    sense_module._scrub(r[0], limit=48)
                    for r in db.execute(
                        f"SELECT DISTINCT category FROM decisions{facet_clause} ORDER BY category ASC",
                        tuple(facet_args),
                    ).fetchall()
                    if r[0]
                ]
            scopes = []
            if 'scope' in cols:
                scopes = [
                    sense_module._scrub(r[0], limit=64)
                    for r in db.execute(
                        f"SELECT DISTINCT scope FROM decisions{facet_clause} ORDER BY scope ASC",
                        tuple(facet_args),
                    ).fetchall()
                    if r[0]
                ]

            where = list(facet_where)
            args = list(facet_args)
            if cat_clean and 'category' in cols:
                where.append('category = ?')
                args.append(cat_clean)
            if scope_clean and 'scope' in cols:
                where.append('scope = ?')
                args.append(scope_clean)
            if q_clean:
                like_pat = f'%{_escape_sql_like(q_clean.lower())}%'
                search_fields = [
                    f for f in ('policy_code', 'topic', 'decision', 'when_trigger', 'principle', 'default_action', 'tags_json')
                    if f in cols
                ]
                if search_fields:
                    or_expr = ' OR '.join(f"lower(coalesce({f}, '')) LIKE ? ESCAPE '\\'" for f in search_fields)
                    where.append(f'({or_expr})')
                    args.extend([like_pat] * len(search_fields))

            where_sql = (' WHERE ' + ' AND '.join(where)) if where else ''
            total_row = db.execute(f'SELECT count(*) FROM decisions{where_sql}', tuple(args)).fetchone()
            total = int(total_row[0]) if total_row else 0

            order_parts = []
            if 'policy_code' in cols:
                order_parts.append("CASE WHEN coalesce(policy_code, '') != '' THEN 0 ELSE 1 END")
                order_parts.append('policy_code ASC')
            if 'hit_count' in cols:
                order_parts.append('coalesce(hit_count, 0) DESC')
            if 'updated_at' in cols:
                order_parts.append('coalesce(updated_at, 0) DESC')
            order_sql = (' ORDER BY ' + ', '.join(order_parts)) if order_parts else ''

            rows_ = db.execute(
                f'SELECT {select_cols} FROM decisions{where_sql}{order_sql} LIMIT ?',
                tuple(args) + (limit,),
            ).fetchall()

            def _safe_ts(val, allow_none=False):
                if val is None or val == '':
                    return None if allow_none else 0
                if isinstance(val, (int, float)):
                    return int(val)
                s = str(val).strip()
                if s.lstrip('-').isdigit():
                    return int(s)
                return sense_module._scrub(s, limit=48)

            items = []
            for r in rows_:
                try:
                    hit_cnt = int(r['hit_count'] or 0)
                except (TypeError, ValueError):
                    hit_cnt = 0
                items.append({
                    'id': sense_module._scrub(r['id'], limit=128),
                    'policy_code': sense_module._scrub(r['policy_code'], limit=32),
                    'category': sense_module._scrub(r['category'] or 'general', limit=48),
                    'scope': sense_module._scrub(r['scope'] or 'global', limit=64),
                    'topic': sense_module._scrub(r['topic'], limit=180),
                    'decision': sense_module._scrub(r['decision'], limit=400),
                    'when_trigger': sense_module._scrub(r['when_trigger'], limit=240),
                    'principle': sense_module._scrub(r['principle'], limit=280),
                    'default_action': sense_module._scrub(r['default_action'], limit=280),
                    'authority': sense_module._scrub(r['authority'] or 'decide_and_notify', limit=40),
                    'exceptions': sense_module._scrub(r['exceptions'], limit=240),
                    'status': sense_module._scrub(r['status'] or 'active', limit=24),
                    'hit_count': hit_cnt,
                    'last_hit_at': _safe_ts(r['last_hit_at'], allow_none=True),
                    'created_at': _safe_ts(r['created_at']),
                    'updated_at': _safe_ts(r['updated_at']),
                    'tags': _parse_tags_json(r['tags_json']),
                })

            return {
                'ok': True,
                'available': True,
                'total': total,
                'categories': categories,
                'scopes': scopes,
                'decisions': items,
            }
    except sqlite3.Error:
        return empty_resp


def default_relay_config_path(explicit=None):
    """Resolve optional AgentRelayAdapter config path (explicit -> TT_OFFICE_RELAY_PATH -> ~/.config/tt/relay.json)."""
    if explicit:
        return Path(explicit).expanduser()
    env_val = os.environ.get('TT_OFFICE_RELAY_PATH')
    if env_val:
        return Path(env_val).expanduser()
    return Path.home() / '.config' / 'tt' / 'relay.json'


def _load_relay_config(relay_config_path=None):
    target = default_relay_config_path(relay_config_path)
    if not target.is_file() or target.is_symlink():
        return None
    try:
        st = target.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_PACK_JSON_BYTES:
            return None
        parsed = json.loads(target.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _resolve_relay_route(cfg, project, target_role, hub_path=None):
    if isinstance(cfg, dict):
        routes = cfg.get('routes')
        if isinstance(routes, dict):
            if project and isinstance(routes.get(project), dict):
                return routes[project]
            role_key = f'role:{target_role}'
            if isinstance(routes.get(role_key), dict):
                return routes[role_key]
        if isinstance(cfg.get('default'), dict):
            return cfg['default']
        if isinstance(cfg.get('mode'), str):
            return cfg
        return {'mode': 'none'}

    # Auto-detect convenience when relay.json is absent: gracefully use cw_mail_orca if available outside sandbox.
    in_sandbox = os.environ.get('TT_TEST_SANDBOX') == '1' and not os.environ.get('CW_MAIL_BIN')
    if (
        not in_sandbox
        and sense_module.hub_db_path(hub_path).is_file()
        and sense_module.resolve_binary('CW_MAIL_BIN', 'cw-mail') is not None
    ):
        return {'mode': 'cw_mail_orca'}
    return {'mode': 'none'}


def _validate_relay_url(raw_url):
    """Allow strictly https:// URLs or loopback http://(127.0.0.1|localhost|::1) URLs with no userinfo."""
    if not isinstance(raw_url, str) or not (1 <= len(raw_url) <= 512):
        return None
    if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in raw_url):
        return None
    cleaned = raw_url.strip()
    try:
        parts = urlsplit(cleaned)
        _ = parts.port
    except ValueError:
        return None
    if parts.username is not None or parts.password is not None:
        return None
    scheme = parts.scheme.lower()
    host = (parts.hostname or '').lower()
    if not host:
        return None
    if scheme == 'https':
        return cleaned
    if scheme == 'http' and host in _LOOPBACK_HOSTS:
        return cleaned
    return None


def _build_relay_argv(raw_cmd, subs):
    """Substitute the relay placeholders into a CLI argv so that no substituted value can become an option.

    Returns ``(argv, None)`` or ``(None, reason)``; nothing is started on a refusal.

    - The executable (``raw_cmd[0]``) takes no placeholder at all.
    - After a literal ``--`` argument the target CLI reads positional arguments only, so any value is safe.
    - Ahead of it, a placeholder is accepted inside ``--flag={placeholder}`` (the value stays attached to its
      flag), or in an argument whose substituted text does not begin with ``-``. Everything else is refused:
      a value such as ``--exec=x`` standing in an argv of its own would be read as an option.
    """
    if _RELAY_TEMPLATE_RE.search(raw_cmd[0]):
        return None, 'invalid_command'
    argv = [raw_cmd[0]]
    positional_only = False
    for part in raw_cmd[1:]:
        first = _RELAY_TEMPLATE_RE.search(part)
        if first is None:
            argv.append(part)
            # Only a "--" written in the template counts, never one that came out of a substitution
            positional_only = positional_only or part == '--'
            continue
        resolved = _RELAY_TEMPLATE_RE.sub(lambda m: subs[m.group(1)], part)
        if not positional_only:
            eq = part.find('=')
            bound = 0 < eq < first.start() and _RELAY_BOUND_FLAG_RE.fullmatch(part[:eq]) is not None
            if not bound and resolved.lstrip().startswith('-'):
                return None, 'flag_like_argument'
        argv.append(resolved)
    return argv, None


def _record_relay_outcome(db_path, task_id, *, mode, target, ok, detail=''):
    """Write what a queued relay finally did into the task's event log. True when the row was stored.

    Called from the relay's background thread, so it never raises: a busy database is retried a few times and
    any other failure (task gone, database closed or removed) is dropped. The row is a plain ``event`` insert,
    which moves ``data_rev`` and so reaches open pages through the ``changed`` stream; the task row itself is
    left alone. ``detail`` is a short fixed summary (``exit=1``, ``http=502``, ``timeout``, an exception class
    name): anything else is replaced, so command output, headers and keys cannot end up in the database.
    """
    try:
        safe_detail = str(detail or '')
        if not _RELAY_DETAIL_RE.fullmatch(safe_detail):
            safe_detail = 'error'
        fields = [
            f"relay={'delivered' if ok else 'failed'}",
            f'mode={sense_module._scrub(mode, limit=24)}',
        ]
        safe_target = sense_module._scrub(target, limit=80)
        if safe_target:
            fields.append(f'target={safe_target}')
        safe_detail = sense_module._scrub(safe_detail, limit=120)
        if safe_detail:
            fields.append(f'detail={safe_detail}')
        evidence = sense_module._scrub(' '.join(fields), limit=240)
        event_key = f'{RELAY_OUTCOME_KIND}:{uuid.uuid4()}'
        for delay in _RELAY_OUTCOME_BACKOFF:
            time.sleep(delay)
            db = store_module.connection(db_path, readonly=False)
            try:
                db.execute('BEGIN IMMEDIATE')
                now = int(time.time())
                db.execute(
                    """INSERT INTO event(source, event_key, task_id, run_id, kind, happened_at, seen_at, evidence_ref)
                       VALUES ('ui', ?, ?, NULL, ?, ?, ?, ?)""",
                    (event_key, str(task_id), RELAY_OUTCOME_KIND, now, now, evidence),
                )
                db.commit()
                return True
            except sqlite3.OperationalError as exc:
                if not dbconn.busy(exc):
                    return False
            finally:
                db.close()
        return False
    except Exception:
        return False


def _relay_subprocess_worker(db_path, task_id, mode, target, argv, timeout, env=None):
    """Background body of the ``cli`` and ``cw_mail_orca`` relays: run the command, then record the result."""
    ok, detail = False, ''
    try:
        # The command's output is discarded unread: nothing it prints can reach the event log
        proc = subprocess.run(
            argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, shell=False, timeout=timeout, env=env,
        )
        ok = proc.returncode == 0
        detail = '' if ok else f'exit={proc.returncode}'
    except subprocess.TimeoutExpired:
        detail = 'timeout'
    except Exception as exc:  # OSError (missing binary), SubprocessError, ValueError (bad argv): never escapes
        detail = type(exc).__name__
    _record_relay_outcome(db_path, task_id, mode=mode, target=target, ok=ok, detail=detail)


def _relay_http_worker(db_path, task_id, mode, target, url, body_bytes, headers, timeout):
    """Background body of the ``webhook`` and ``api`` relays: POST once, then record the HTTP result."""
    ok, detail = False, ''
    try:
        req = Request(url, data=body_bytes, headers=headers, method='POST')
        with urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, 'status', 0) or 0)
        ok = 200 <= status < 300
        detail = f'http={status}'
    except HTTPError as exc:
        detail = f'http={exc.code}'
        with contextlib.suppress(Exception):
            exc.close()  # the error body is dropped unread
    except Exception as exc:  # URLError, TimeoutError, OSError, ValueError, http.client errors: never escapes
        timed_out = isinstance(exc, TimeoutError) or isinstance(getattr(exc, 'reason', None), TimeoutError)
        detail = 'timeout' if timed_out else type(exc).__name__
    _record_relay_outcome(db_path, task_id, mode=mode, target=target, ok=ok, detail=detail)


def _start_relay_thread(name, worker, *args):
    threading.Thread(target=worker, args=args, name=name, daemon=True).start()


def _run_agent_relay(db_path, task_id, project, target_role, message, hub_path=None, relay_config_path=None, *, model_options=None):
    """Execute pluggable non-blocking 5-mode AgentRelayAdapter; never raises or blocks HTTP response.

    A relay that runs on a background thread answers ``queued``: nothing is known yet about the delivery.
    The thread writes the real result (``delivered`` / ``failed``) into the task's event log when it ends.
    """
    try:
        cfg = _load_relay_config(relay_config_path)
        route = _resolve_relay_route(cfg, project, target_role, hub_path=hub_path)
        mode = str(route.get('mode') or 'none').strip().lower()
        if mode not in VALID_RELAY_MODES:
            return {'mode': 'none', 'status': 'skipped', 'target': '', 'reason': 'invalid_mode'}

        if mode == 'none':
            return {'mode': 'none', 'status': 'task_only', 'target': ''}

        resolved = model_dispatch.resolve_task_effective_model(db_path, task_id, **(model_options or {}))
        if mode == 'cw_mail_orca':
            raw_recipient = route.get('recipient')
            recipient = raw_recipient if isinstance(raw_recipient, str) else ''
            if recipient:
                try:
                    recipient = sense_module._validate_ui_mail_recipient(recipient)
                except ValueError as exc:
                    return {
                        'mode': 'cw_mail_orca',
                        'status': 'skipped',
                        'target': recipient.strip(),
                        'reason': 'invalid_recipient',
                        'detail': str(exc),
                    }
                if os.environ.get('TT_TEST_SANDBOX') == '1' and not os.environ.get('CW_MAIL_BIN'):
                    return {'mode': 'cw_mail_orca', 'status': 'skipped', 'target': recipient, 'reason': 'sandbox'}
                resolved_hub = sense_module.hub_db_path(hub_path)
                if not resolved_hub.is_file():
                    return {'mode': 'cw_mail_orca', 'status': 'skipped', 'target': recipient, 'reason': 'hub_missing'}
                mail_bin = sense_module.resolve_binary('CW_MAIL_BIN', 'cw-mail')
                if mail_bin is None:
                    return {'mode': 'cw_mail_orca', 'status': 'skipped', 'target': recipient, 'reason': 'mail_unavailable'}
                subject = f'[tt 辦公室交辦] {task_id} ({project}): {sense_module._scrub(message, limit=60)}'
                body = f'任務：{task_id}（{project} / {target_role}）\n交辦內容：{sense_module._scrub(message, limit=300)}'
                body = model_dispatch.inject_model_context_into_body(body, resolved)
                argv = [
                    str(mail_bin), 'send',
                    '--from', 'ui:tt',
                    '--to', recipient,
                    '--task-id', str(task_id),
                    '--subject', subject,
                    '--body', body,
                    '--scope', f'project:{project.lower()}',
                    '--wake', '--json',
                ]
                env = dict(os.environ)
                env['CW_HUB_DB'] = str(resolved_hub)

                _start_relay_thread(
                    'tt-office-relay-mail', _relay_subprocess_worker,
                    db_path, task_id, 'cw_mail_orca', recipient, argv, 15, env,
                )
                return {'mode': 'cw_mail_orca', 'status': 'queued', 'target': recipient}

            res = sense_module.trigger_instant_relay(db_path, hub_path=hub_path, task_id=task_id, model_options=model_options)
            out = {
                'mode': 'cw_mail_orca',
                'status': str(res.get('relay_status') or 'skipped'),
                'target': str(res.get('target_bot') or ''),
            }
            if res.get('reason'):
                out['reason'] = str(res['reason'])
            return out

        if mode == 'cli':
            raw_cmd = route.get('command')
            if not isinstance(raw_cmd, list) or len(raw_cmd) == 0 or len(raw_cmd) > 32:
                return {'mode': 'cli', 'status': 'skipped', 'target': '', 'reason': 'invalid_command'}
            if not all(isinstance(part, str) and '\x00' not in part for part in raw_cmd):
                return {'mode': 'cli', 'status': 'skipped', 'target': '', 'reason': 'invalid_command'}
            if not raw_cmd[0].strip():
                return {'mode': 'cli', 'status': 'skipped', 'target': '', 'reason': 'invalid_command'}

            subs = {
                'message': message,
                'task_id': str(task_id),
                'project': project,
                'role': target_role,
            }
            argv, refused = _build_relay_argv(raw_cmd, subs)
            if refused == 'invalid_command':
                return {'mode': 'cli', 'status': 'skipped', 'target': '', 'reason': 'invalid_command'}
            target_label = sense_module._scrub(Path(raw_cmd[0]).name, limit=48)
            if refused:
                return {'mode': 'cli', 'status': 'skipped', 'target': target_label, 'reason': refused}
            timeout_raw = route.get('timeout', 15)
            timeout = float(timeout_raw) if _is_finite_number(timeout_raw) and 1 <= float(timeout_raw) <= 60 else 15.0

            _start_relay_thread(
                'tt-office-relay-cli', _relay_subprocess_worker,
                db_path, task_id, 'cli', target_label, argv, timeout,
                dict(os.environ, TT_MODEL_CONTEXT=model_dispatch.build_relay_model_block(resolved)),
            )
            return {'mode': 'cli', 'status': 'queued', 'target': target_label}

        if mode == 'webhook':
            if any(k in route for k in ('token', 'secret', 'authorization', 'api_key')):
                return {'mode': 'webhook', 'status': 'skipped', 'target': '', 'reason': 'inline_secret_forbidden'}
            url = _validate_relay_url(route.get('url'))
            if not url:
                return {'mode': 'webhook', 'status': 'skipped', 'target': '', 'reason': 'invalid_url'}
            headers = {'Content-Type': 'application/json; charset=utf-8'}
            auth_env = route.get('auth_env')
            if auth_env is not None and auth_env != '':
                if not isinstance(auth_env, str) or not ENV_VAR_RE.fullmatch(auth_env):
                    return {'mode': 'webhook', 'status': 'skipped', 'target': '', 'reason': 'invalid_auth_env'}
                tok = os.environ.get(auth_env, '').strip()
                if tok:
                    headers['Authorization'] = f'Bearer {tok}'
            timeout_raw = route.get('timeout', 8)
            timeout = float(timeout_raw) if _is_finite_number(timeout_raw) and 1 <= float(timeout_raw) <= 15 else 8.0
            body_bytes = json.dumps({
                'task_id': str(task_id),
                'project': project,
                'target_role': target_role,
                'message': message,
                'source': 'tt-office',
                'model_context': model_dispatch.build_relay_model_block(resolved),
            }, ensure_ascii=False).encode('utf-8')
            parsed = urlsplit(url)
            # Scheme and host only: a webhook path often carries its own secret, and this label is shown in the
            # page and kept in the event log
            safe_target = f'{parsed.scheme}://{parsed.netloc}'

            _start_relay_thread(
                'tt-office-relay-webhook', _relay_http_worker,
                db_path, task_id, 'webhook', safe_target, url, body_bytes, headers, timeout,
            )
            return {'mode': 'webhook', 'status': 'queued', 'target': safe_target}

        if mode == 'api':
            if any(k in route for k in ('api_key', 'token', 'secret', 'authorization')):
                return {'mode': 'api', 'status': 'skipped', 'target': '', 'reason': 'inline_secret_forbidden'}
            base_url = _validate_relay_url(route.get('base_url'))
            if not base_url:
                return {'mode': 'api', 'status': 'skipped', 'target': '', 'reason': 'invalid_base_url'}
            model = _clean_short_text(route.get('model'), 1, 100)
            if not model:
                return {'mode': 'api', 'status': 'skipped', 'target': '', 'reason': 'invalid_model'}
            provider = str(route.get('provider') or 'openai').strip().lower()
            if provider not in ('openai', 'anthropic', 'ollama'):
                return {'mode': 'api', 'status': 'skipped', 'target': '', 'reason': 'invalid_provider'}
            headers = {'Content-Type': 'application/json; charset=utf-8'}
            api_key_env = route.get('api_key_env')
            api_key = ''
            if api_key_env is not None and api_key_env != '':
                if not isinstance(api_key_env, str) or not ENV_VAR_RE.fullmatch(api_key_env):
                    return {'mode': 'api', 'status': 'skipped', 'target': '', 'reason': 'invalid_api_key_env'}
                api_key = os.environ.get(api_key_env, '').strip()

            base_trim = base_url.rstrip('/')
            prompt_text = model_dispatch.inject_model_context_into_body(
                f'Task {task_id} ({project}/{target_role}): {message}', resolved)
            if provider == 'anthropic':
                endpoint = base_trim if base_trim.endswith('/messages') else f'{base_trim}/v1/messages'
                if api_key:
                    headers['x-api-key'] = api_key
                headers['anthropic-version'] = '2023-06-01'
                req_body = {
                    'model': model,
                    'max_tokens': 256,
                    'messages': [{'role': 'user', 'content': prompt_text}],
                }
            elif provider == 'ollama':
                endpoint = base_trim if base_trim.endswith('/api/generate') else f'{base_trim}/api/generate'
                req_body = {'model': model, 'prompt': prompt_text, 'stream': False}
            else:
                endpoint = base_trim if base_trim.endswith('/chat/completions') else f'{base_trim}/chat/completions'
                if api_key:
                    headers['Authorization'] = f'Bearer {api_key}'
                req_body = {
                    'model': model,
                    'messages': [
                        {'role': 'system', 'content': 'Acknowledge the assigned task concisely.'},
                        {'role': 'user', 'content': prompt_text},
                    ],
                    'max_tokens': 256,
                }
            timeout_raw = route.get('timeout', 15)
            timeout = float(timeout_raw) if _is_finite_number(timeout_raw) and 1 <= float(timeout_raw) <= 20 else 15.0
            body_bytes = json.dumps(req_body, ensure_ascii=False).encode('utf-8')

            api_target = f'{provider}:{model}'
            _start_relay_thread(
                'tt-office-relay-api', _relay_http_worker,
                db_path, task_id, 'api', api_target, endpoint, body_bytes, headers, timeout,
            )
            return {'mode': 'api', 'status': 'queued', 'target': api_target}

        return {'mode': 'none', 'status': 'task_only', 'target': ''}
    except Exception:
        return {'mode': 'none', 'status': 'skipped', 'target': '', 'reason': 'error'}


def dispatch_bot_talk(db_path, data, hub_path=None, relay_config_path=None, *, model_options=None):
    """Fire-and-forget RPG dialogue task creation + pluggable 5-mode AgentRelayAdapter."""
    store_module.require(isinstance(data, dict), 400, 'invalid', '請求格式錯誤')
    extra = sorted(set(data) - _BOT_TALK_KEYS)
    store_module.require(not extra, 400, 'invalid', f'包含不支援的欄位：{", ".join(extra)}')

    raw_msg = data.get('message')
    store_module.require(isinstance(raw_msg, str), 400, 'invalid_message', '請輸入交辦內容')
    store_module.require(
        not any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in raw_msg),
        400, 'invalid_message', '交辦內容不可包含控制字元',
    )
    message = raw_msg.strip()
    store_module.require(1 <= len(message) <= 500, 400, 'invalid_message', '交辦內容須為 1 至 500 字')
    if sense_module._SECRET_RE.search(message) or store_module.scan(message):
        raise store_module.Error(400, 'sensitive', '交辦內容包含敏感資料，請移除後再送出')

    raw_proj = data.get('project')
    if raw_proj is None or raw_proj == '':
        project = 'general'
    else:
        store_module.require(isinstance(raw_proj, str), 400, 'invalid_project', '專案代號格式錯誤')
        project = raw_proj.strip()
        store_module.require(
            bool(PROJECT_CODE_RE.fullmatch(project)),
            400, 'invalid_project', '專案代號須為 1–64 字英數字、底線或連字號',
        )
        if sense_module._SECRET_RE.search(project) or store_module.scan(project):
            raise store_module.Error(400, 'sensitive', '專案代號包含敏感資料')

    raw_role = data.get('target_role')
    if raw_role is None or raw_role == '':
        target_role = 'dev'
    else:
        store_module.require(isinstance(raw_role, str), 400, 'invalid_role', '目標角色格式錯誤')
        target_role = raw_role.strip().lower()
        store_module.require(
            target_role in VALID_BOT_TALK_ROLES,
            400, 'invalid_role', '不支援的目標角色',
        )

    agent_name = ''
    for field_name in ('agent_id', 'agent_name'):
        val = data.get(field_name)
        if val is None or val == '':
            continue
        store_module.require(isinstance(val, str), 400, 'invalid', f'{field_name} 格式錯誤')
        store_module.require(
            len(val) <= 80 and not any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in val),
            400, 'invalid', f'{field_name} 長度超過 80 字或含控制字元',
        )
        if sense_module._SECRET_RE.search(val) or store_module.scan(val):
            raise store_module.Error(400, 'sensitive', f'{field_name} 包含敏感資料')
        if field_name == 'agent_name':
            agent_name = sense_module._scrub(val, limit=80)

    priority = data.get('priority', 1)
    store_module.require(type(priority) is int and 0 <= priority <= 3, 400, 'invalid_priority', '優先度須為 P0–P3')

    raw_stage = data.get('stage')
    if raw_stage is None or raw_stage == '':
        if target_role == 'dispatcher':
            stage = 'dispatch'
        elif target_role in ('spec', 'boss'):
            stage = 'spec'
        else:
            stage = 'dev'
    else:
        store_module.require(isinstance(raw_stage, str), 400, 'invalid_stage', '起始階段格式錯誤')
        stage = raw_stage.strip().lower()
        store_module.require(
            stage in ('dispatch', 'spec', 'dev'),
            400, 'invalid_stage', '起始階段須為 dispatch、spec 或 dev',
        )

    req_id = _validate_request_id(data) or str(uuid.uuid4())
    title = sense_module._scrub(message, limit=120)
    who = agent_name or target_role
    next_action = sense_module._scrub(f'辦公室口頭交辦（{who}）：{message}', limit=240)

    status, created = sense_module.dispatch_studio_task(
        db_path,
        {
            'request_id': req_id,
            'project': project,
            'title': title,
            'priority': priority,
            'stage': stage,
            'next_action': next_action,
            'wake': False,
        },
        source='ui',
    )

    if status == 200 or created.get('replayed'):
        return 200, {
            'ok': True,
            'replayed': True,
            'task_id': created['id'],
            'project': created['project'],
            'target_role': target_role,
            'stage': created.get('stage') or stage,
            'bot_reply': BOT_TALK_REPLY,
            'relay': {'mode': 'none', 'status': 'replayed', 'target': ''},
        }

    task_id = created['id']
    relay_info = _run_agent_relay(
        db_path,
        task_id=task_id,
        project=project,
        target_role=target_role,
        message=message,
        hub_path=hub_path,
        relay_config_path=relay_config_path, model_options=model_options,
    )
    return 201, {
        'ok': True,
        'task_id': task_id,
        'project': project,
        'target_role': target_role,
        'stage': created.get('stage') or stage,
        'bot_reply': BOT_TALK_REPLY,
        'relay': relay_info,
    }


def default_skins_dir(explicit=None):
    """Resolve optional local Office skins root outside Git (~/.local/share/tt/office-skins)."""
    if explicit is not None:
        return Path(explicit).expanduser()
    env = os.environ.get('TT_OFFICE_SKINS_DIR', '').strip()
    if env:
        return Path(env).expanduser()
    return Path.home() / '.local' / 'share' / 'tt' / 'office-skins'


def _clean_skin_text(raw, max_len=64):
    if not isinstance(raw, str):
        return ''
    if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in raw):
        return ''
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > max_len:
        return ''
    return cleaned


def _clean_skin_relpath(raw, *, require_png=False):
    if not isinstance(raw, str):
        return None
    rel = raw.strip()
    if (
        not rel or '\\' in rel or '\x00' in rel or '..' in rel
        or rel.startswith('/') or rel.endswith('/') or '//' in rel
    ):
        return None
    segments = rel.split('/')
    for seg in segments:
        if (
            not seg or seg in ('.', '..') or seg.startswith('.')
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in seg)
        ):
            return None
    if require_png and Path(segments[-1]).suffix.lower() != '.png':
        return None
    return '/'.join(segments)


def _verify_safe_local_subpath(root, base_resolved, rel_path, *, expect_dir=False):
    cur = root
    for seg in rel_path.split('/'):
        cur = cur / seg
        if cur.is_symlink():
            return False
    try:
        st = os.lstat(cur)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return False
    if expect_dir:
        if not stat.S_ISDIR(st.st_mode):
            return False
    else:
        if not stat.S_ISREG(st.st_mode) or st.st_size > MAX_PACK_ASSET_BYTES:
            return False
    try:
        resolved = cur.resolve(strict=True)
    except OSError:
        return False
    return resolved.is_relative_to(base_resolved)


def list_local_skins(skins_dir=None):
    """Read optional local custom skins from <skins_dir>/custom/skins.json (returns {'skins': []} when absent)."""
    root = default_skins_dir(skins_dir)
    if not root.exists() or root.is_symlink() or not root.is_dir():
        return {'skins': []}
    try:
        base_resolved = root.resolve(strict=True)
    except OSError:
        return {'skins': []}

    custom_dir = root / 'custom'
    manifest_path = custom_dir / 'skins.json'
    if custom_dir.is_symlink() or manifest_path.is_symlink():
        return {'skins': []}
    try:
        st = os.lstat(manifest_path)
    except OSError:
        return {'skins': []}
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size > MAX_LOCAL_SKINS_JSON_BYTES:
        return {'skins': []}
    try:
        if not manifest_path.resolve(strict=True).is_relative_to(base_resolved):
            return {'skins': []}
        raw = json.loads(manifest_path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {'skins': []}

    raw_list = raw.get('skins') if isinstance(raw, dict) else (raw if isinstance(raw, list) else None)
    if not isinstance(raw_list, list):
        return {'skins': []}

    skins = []
    seen = set()
    for item in raw_list:
        if len(skins) >= MAX_LOCAL_SKINS:
            break
        if not isinstance(item, dict):
            continue
        raw_id = item.get('id')
        if not isinstance(raw_id, str):
            continue
        cid = raw_id.strip()
        if not LOCAL_SKIN_ID_RE.fullmatch(cid) or cid in seen:
            continue
        label = _clean_skin_text(item.get('label'), max_len=64)
        if not label:
            continue
        preview_rel = _clean_skin_relpath(item.get('preview'), require_png=True)
        if not preview_rel or not _verify_safe_local_subpath(root, base_resolved, preview_rel, expect_dir=False):
            continue
        sprites_rel = _clean_skin_relpath(item.get('sprites_dir') or 'custom/special', require_png=False)
        chair_rel = _clean_skin_relpath(item.get('chair_actions_dir') or 'custom/chair_actions', require_png=False)
        if not sprites_rel or not chair_rel:
            continue

        entry = {
            'id': cid,
            'label': label,
            'series': _clean_skin_text(item.get('series'), max_len=48) or 'Custom',
            'subtitle': _clean_skin_text(item.get('subtitle'), max_len=64),
            'preview': f'/assets/local-skins/{preview_rel}',
            'sprites_base': f'/assets/local-skins/{sprites_rel}',
            'chair_actions_base': f'/assets/local-skins/{chair_rel}',
        }
        label_en = _clean_skin_text(item.get('label_en'), max_len=64)
        if label_en:
            entry['label_en'] = label_en
        subtitle_en = _clean_skin_text(item.get('subtitle_en'), max_len=64)
        if subtitle_en:
            entry['subtitle_en'] = subtitle_en
        raw_pal = item.get('palette')
        if isinstance(raw_pal, dict):
            pal = {}
            for pk in ('hair', 'top', 'accent', 'bottom'):
                pv = raw_pal.get(pk)
                if isinstance(pv, str) and HEX_COLOR_RE.fullmatch(pv.strip()):
                    pal[pk] = pv.strip().lower()
            if pal:
                entry['palette'] = pal
        seen.add(cid)
        skins.append(entry)

    return {'skins': skins}


def _known_skin_ids(skins_dir=None):
    return frozenset(s['id'] for s in list_local_skins(skins_dir=skins_dir).get('skins', ()))


def resolve_local_skin_asset(rel_path, skins_dir=None):
    """Read a whitelisted .png file from <skins_dir> with strict realpath/symlink/traversal guards."""
    store_module.require(
        isinstance(rel_path, str) and bool(rel_path)
        and '\\' not in rel_path and '\x00' not in rel_path and '..' not in rel_path
        and not rel_path.startswith('/') and not rel_path.endswith('/') and '//' not in rel_path,
        400, 'invalid', '不合法的皮膚資源路徑',
    )
    segments = rel_path.split('/')
    for seg in segments:
        store_module.require(
            bool(seg) and seg not in ('.', '..')
            and not any(ord(ch) < 32 or ord(ch) == 127 for ch in seg),
            400, 'invalid', '不合法的皮膚資源路徑',
        )
        store_module.require(not seg.startswith('.'), 403, 'forbidden', '禁止存取隱藏檔案')

    suffix = Path(segments[-1]).suffix.lower()
    store_module.require(suffix == '.png', 403, 'forbidden', '僅允許載入 PNG 圖檔')

    root = default_skins_dir(skins_dir)
    if root.is_symlink():
        raise store_module.Error(403, 'forbidden', '禁止存取連結路徑')
    if not root.exists() or not root.is_dir():
        raise store_module.Error(404, 'missing', '找不到皮膚資源')
    try:
        base_resolved = root.resolve(strict=True)
    except OSError:
        raise store_module.Error(404, 'missing', '找不到皮膚資源')

    cur = root
    for seg in segments:
        cur = cur / seg
        store_module.require(not cur.is_symlink(), 403, 'forbidden', '禁止存取連結路徑')

    try:
        st = os.lstat(cur)
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR, errno.ENAMETOOLONG):
            raise store_module.Error(404, 'missing', '找不到皮膚資源')
        raise
    store_module.require(not stat.S_ISLNK(st.st_mode), 403, 'forbidden', '禁止存取連結路徑')
    if not stat.S_ISREG(st.st_mode):
        raise store_module.Error(404, 'missing', '找不到皮膚資源')

    resolved = cur.resolve(strict=True)
    store_module.require(resolved.is_relative_to(base_resolved), 403, 'forbidden', '禁止存取路徑')

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(str(cur), flags)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.EACCES, errno.EPERM):
            raise store_module.Error(403, 'forbidden', '禁止存取連結路徑')
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            raise store_module.Error(404, 'missing', '找不到皮膚資源')
        raise
    try:
        fst = os.fstat(fd)
        if not stat.S_ISREG(fst.st_mode):
            raise store_module.Error(404, 'missing', '找不到皮膚資源')
        store_module.require(fst.st_size <= MAX_PACK_ASSET_BYTES, 413, 'too_large', '皮膚資源過大')
        with os.fdopen(fd, 'rb') as fh:
            fd = -1
            data = fh.read()
    finally:
        if fd >= 0:
            os.close(fd)
    return data, 'image/png'
