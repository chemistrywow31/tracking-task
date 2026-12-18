"""Style C Modern Urban Magitech HD-2D RPG progression, skill registry, and API backend.

Self-contained SQLite persistence and HTTP-agnostic GET/POST handlers for the
RPG mode. Additive schema (``rpg_*`` tables only) never mutates real tracker
tables (``task``, ``event``, ``card``, ``milestone``, ``dep``, ``wake``).
"""
from __future__ import annotations

import contextlib
import copy
import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import threading
import time
import unicodedata
from urllib.parse import parse_qsl
import uuid

from . import store as store_module

SCHEMA_VERSION = 1
SKILL_SCHEMA_VERSION = 1

MAX_LEVEL = 99
PARAGON_STEP_XP = 250_000
DEFAULT_ASSIST_BONUS_PCT = 15

HEX_COLOR_RE = re.compile(r'^#[0-9a-fA-F]{6}$')
PROJECT_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
TASK_ID_RE = re.compile(r'^[A-Za-z0-9_.:@#/-]{1,128}$')
SKILL_ID_RE = re.compile(r'^[a-z][a-z0-9_]{1,47}$')
VFX_PRESET_RE = re.compile(r'^[a-z][a-z0-9_]{1,31}$')
COMPLEXITY_RE = re.compile(r'(?:^|[|,\s\[\(])(?:complexity\s*=\s*)?(C[0-3])(?:$|[|,\s\]\)])', re.I)
_PATHLIKE_RE = re.compile(r'/\S|\\|\.\.')
_FORBIDDEN_TEXT_CATS = frozenset({'Cc', 'Cf', 'Zl', 'Zp', 'So'})

_SKILLS_FILE_LOCK = threading.Lock()

# ------------------------------------------------------------------ progression & classes

JOB_TIER_THRESHOLDS = (
    (1, 1, 14),
    (2, 15, 34),
    (3, 35, 59),
    (4, 60, 84),
    (5, 85, 99),
)

CLASS_ORDER = (
    'street_blade',
    'arcane_gent',
    'neon_gunslinger',
    'holo_mage',
    'punk_brawler',
    'void_reaper',
)
VALID_CLASSES = frozenset(CLASS_ORDER)

LOADOUT_SLOTS = ('Q', 'W', 'E', 'R', 'Space')
VALID_LOADOUT_SLOTS = frozenset(LOADOUT_SLOTS)
VALID_SLOT_HINTS = frozenset((*LOADOUT_SLOTS, 'any'))

# 7-layer Style C Modern Urban Paper-Doll enums (zero medieval armor).
BODY_STYLES = frozenset({'athletic', 'slim', 'broad', 'tall'})
HAIR_STYLES = frozenset({
    'dreadlocks', 'neon_spiky', 'high_ponytail', 'sleek_parted',
    'messy_bun', 'bob_cut', 'undercut', 'buzz',
})
HEADWEAR_STYLES = frozenset({
    'none', 'fedora', 'punk_beanie', 'cyber_goggles', 'headphones',
    'sunglasses', 'monocle', 'mask', 'halo_crown',
})
TOP_STYLES = frozenset({
    'black_suit', 'punk_leather', 'rune_trench', 'street_hoodie',
    'denim_vest', 'techwear_parka', 'sweater_vest', 'awakened_coat',
})
BOTTOM_STYLES = frozenset({
    'ripped_jeans_boots', 'suit_slacks_shoes', 'cargo_sneakers',
    'leather_boots', 'pleated_boots', 'tactical_pants',
})
WEAPON_STYLES = frozenset({
    'neon_katana', 'runic_rapier', 'dual_revolvers',
    'holo_grimoire', 'power_gauntlets', 'plasma_scythe',
})
AURA_STYLES = frozenset({
    'auto', 'none', 'aura_ring_cyan', 'orbit_cards',
    'aura_ring_gold', 'holo_wings', 'orbit_blades',
})

PAPERDOLL_ENUMS = {
    'body_style': BODY_STYLES,
    'hair_style': HAIR_STYLES,
    'headwear': HEADWEAR_STYLES,
    'top_style': TOP_STYLES,
    'bottom_style': BOTTOM_STYLES,
    'weapon_style': WEAPON_STYLES,
    'aura_style': AURA_STYLES,
}
PAPERDOLL_COLOR_KEYS = frozenset({
    'skin_color', 'hair_color', 'top_color', 'bottom_color', 'accent_color', 'weapon_glow',
})
PAPERDOLL_KEYS = frozenset(PAPERDOLL_ENUMS) | PAPERDOLL_COLOR_KEYS

CLASSES = {
    'street_blade': {
        'id': 'street_blade',
        'name': 'Street Blade',
        'name_zh': '街頭刃客',
        'archetype': 'melee_assassin',
        'weapon_style': 'neon_katana',
        'accent_color': '#38bdf8',
        'ranks': (
            {'tier': 1, 'min_level': 1, 'max_level': 14, 'title': 'Alley Ronin', 'title_zh': '巷弄浪刃', 'aura': 'none'},
            {'tier': 2, 'min_level': 15, 'max_level': 34, 'title': 'Neon Duelist', 'title_zh': '霓虹決鬥者', 'aura': 'aura_ring_cyan'},
            {'tier': 3, 'min_level': 35, 'max_level': 59, 'title': 'Circuit Blademaster', 'title_zh': '迴路劍豪', 'aura': 'orbit_blades'},
            {'tier': 4, 'min_level': 60, 'max_level': 84, 'title': 'Phantom Overdrive', 'title_zh': '幻影超頻刃', 'aura': 'aura_ring_gold'},
            {'tier': 5, 'min_level': 85, 'max_level': 99, 'title': 'Astral Edge Sovereign', 'title_zh': '星霓覺醒劍帝', 'aura': 'holo_wings'},
        ),
        'default_paperdoll': {
            'body_style': 'athletic',
            'skin_color': '#f0c4a0',
            'hair_style': 'neon_spiky',
            'hair_color': '#0ea5e9',
            'headwear': 'cyber_goggles',
            'top_style': 'techwear_parka',
            'top_color': '#1e293b',
            'bottom_style': 'ripped_jeans_boots',
            'bottom_color': '#0f172a',
            'weapon_style': 'neon_katana',
            'accent_color': '#38bdf8',
            'weapon_glow': '#22d3ee',
            'aura_style': 'auto',
        },
        'default_loadout': {
            'Q': 'neon_slash',
            'W': 'flash_step_cut',
            'E': 'guild_rally_banner',
            'R': 'overdrive_blade_storm',
            'Space': 'guild_dash',
        },
    },
    'arcane_gent': {
        'id': 'arcane_gent',
        'name': 'Arcane Gent',
        'name_zh': '秘術紳士',
        'archetype': 'tactical_caster',
        'weapon_style': 'runic_rapier',
        'accent_color': '#f59e0b',
        'ranks': (
            {'tier': 1, 'min_level': 1, 'max_level': 14, 'title': 'Backstreet Trickster', 'title_zh': '暗街詭牌手', 'aura': 'none'},
            {'tier': 2, 'min_level': 15, 'max_level': 34, 'title': 'Runic Broker', 'title_zh': '符文仲介紳士', 'aura': 'aura_ring_cyan'},
            {'tier': 3, 'min_level': 35, 'max_level': 59, 'title': 'Velvet Arcanist', 'title_zh': '絲絨秘術師', 'aura': 'orbit_cards'},
            {'tier': 4, 'min_level': 60, 'max_level': 84, 'title': 'Gilded Grandmaster', 'title_zh': '鎏金大魔導紳士', 'aura': 'aura_ring_gold'},
            {'tier': 5, 'min_level': 85, 'max_level': 99, 'title': 'Sovereign of Sigils', 'title_zh': '聖印覺醒大公', 'aura': 'holo_wings'},
        ),
        'default_paperdoll': {
            'body_style': 'tall',
            'skin_color': '#ecc19c',
            'hair_style': 'sleek_parted',
            'hair_color': '#27272a',
            'headwear': 'fedora',
            'top_style': 'black_suit',
            'top_color': '#312e81',
            'bottom_style': 'suit_slacks_shoes',
            'bottom_color': '#1e1b4b',
            'weapon_style': 'runic_rapier',
            'accent_color': '#f59e0b',
            'weapon_glow': '#fbbf24',
            'aura_style': 'auto',
        },
        'default_loadout': {
            'Q': 'sigil_card_fan',
            'W': 'velvet_arc_chain',
            'E': 'guild_rally_banner',
            'R': 'grand_ledger_domain',
            'Space': 'guild_dash',
        },
    },
    'neon_gunslinger': {
        'id': 'neon_gunslinger',
        'name': 'Neon Gunslinger',
        'name_zh': '霓虹槍手',
        'archetype': 'ranged_marksman',
        'weapon_style': 'dual_revolvers',
        'accent_color': '#f43f5e',
        'ranks': (
            {'tier': 1, 'min_level': 1, 'max_level': 14, 'title': 'Rooftop Deadeye', 'title_zh': '天台狙擊手', 'aura': 'none'},
            {'tier': 2, 'min_level': 15, 'max_level': 34, 'title': 'Pulse Trigger', 'title_zh': '脈衝快槍手', 'aura': 'aura_ring_cyan'},
            {'tier': 3, 'min_level': 35, 'max_level': 59, 'title': 'Railgun Maverick', 'title_zh': '磁軌遊俠', 'aura': 'orbit_blades'},
            {'tier': 4, 'min_level': 60, 'max_level': 84, 'title': 'Starlight Desperado', 'title_zh': '星光雙槍客', 'aura': 'aura_ring_gold'},
            {'tier': 5, 'min_level': 85, 'max_level': 99, 'title': 'Hypernova Marksman', 'title_zh': '超新星覺醒神槍', 'aura': 'holo_wings'},
        ),
        'default_paperdoll': {
            'body_style': 'slim',
            'skin_color': '#e8b896',
            'hair_style': 'high_ponytail',
            'hair_color': '#be123c',
            'headwear': 'sunglasses',
            'top_style': 'rune_trench',
            'top_color': '#27272a',
            'bottom_style': 'leather_boots',
            'bottom_color': '#18181b',
            'weapon_style': 'dual_revolvers',
            'accent_color': '#f43f5e',
            'weapon_glow': '#fb7185',
            'aura_style': 'auto',
        },
        'default_loadout': {
            'Q': 'rail_piercer',
            'W': 'seeker_salvo',
            'E': 'guild_rally_banner',
            'R': 'auto_turret_drop',
            'Space': 'guild_dash',
        },
    },
    'holo_mage': {
        'id': 'holo_mage',
        'name': 'Holo Mage',
        'name_zh': '全息魔導',
        'archetype': 'prism_controller',
        'weapon_style': 'holo_grimoire',
        'accent_color': '#2dd4bf',
        'ranks': (
            {'tier': 1, 'min_level': 1, 'max_level': 14, 'title': 'Prism Caster', 'title_zh': '稜鏡術士', 'aura': 'none'},
            {'tier': 2, 'min_level': 15, 'max_level': 34, 'title': 'Signal Weaver', 'title_zh': '訊號編織師', 'aura': 'aura_ring_cyan'},
            {'tier': 3, 'min_level': 35, 'max_level': 59, 'title': 'Synth Archmage', 'title_zh': '合成大魔導', 'aura': 'orbit_cards'},
            {'tier': 4, 'min_level': 60, 'max_level': 84, 'title': 'Chromatic Oracle', 'title_zh': '虹彩神諭師', 'aura': 'aura_ring_gold'},
            {'tier': 5, 'min_level': 85, 'max_level': 99, 'title': 'Celestial Holo-Seraph', 'title_zh': '天界全息覺醒者', 'aura': 'holo_wings'},
        ),
        'default_paperdoll': {
            'body_style': 'slim',
            'skin_color': '#f3ccb0',
            'hair_style': 'messy_bun',
            'hair_color': '#14b8a6',
            'headwear': 'headphones',
            'top_style': 'awakened_coat',
            'top_color': '#134e4a',
            'bottom_style': 'pleated_boots',
            'bottom_color': '#0f172a',
            'weapon_style': 'holo_grimoire',
            'accent_color': '#2dd4bf',
            'weapon_glow': '#5eead4',
            'aura_style': 'auto',
        },
        'default_loadout': {
            'Q': 'prism_cascade',
            'W': 'gravity_well_grid',
            'E': 'guild_rally_banner',
            'R': 'holo_clone_prism',
            'Space': 'guild_dash',
        },
    },
    'punk_brawler': {
        'id': 'punk_brawler',
        'name': 'Punk Brawler',
        'name_zh': '龐克格鬥家',
        'archetype': 'vanguard_breaker',
        'weapon_style': 'power_gauntlets',
        'accent_color': '#f97316',
        'ranks': (
            {'tier': 1, 'min_level': 1, 'max_level': 14, 'title': 'Underground Scrapper', 'title_zh': '地下街拳手', 'aura': 'none'},
            {'tier': 2, 'min_level': 15, 'max_level': 34, 'title': 'Volt Striker', 'title_zh': '伏特重拳手', 'aura': 'aura_ring_cyan'},
            {'tier': 3, 'min_level': 35, 'max_level': 59, 'title': 'Riot Breaker', 'title_zh': '暴走破盾者', 'aura': 'orbit_blades'},
            {'tier': 4, 'min_level': 60, 'max_level': 84, 'title': 'Thunder Juggernaut', 'title_zh': '雷鳴狂戰士', 'aura': 'aura_ring_gold'},
            {'tier': 5, 'min_level': 85, 'max_level': 99, 'title': 'Apex Kinetic Titan', 'title_zh': '極限動能覺醒王', 'aura': 'holo_wings'},
        ),
        'default_paperdoll': {
            'body_style': 'broad',
            'skin_color': '#d89b72',
            'hair_style': 'dreadlocks',
            'hair_color': '#1c1917',
            'headwear': 'punk_beanie',
            'top_style': 'punk_leather',
            'top_color': '#431407',
            'bottom_style': 'cargo_sneakers',
            'bottom_color': '#292524',
            'weapon_style': 'power_gauntlets',
            'accent_color': '#f97316',
            'weapon_glow': '#fb923c',
            'aura_style': 'auto',
        },
        'default_loadout': {
            'Q': 'volt_uppercut',
            'W': 'riot_charge',
            'E': 'guild_rally_banner',
            'R': 'seismic_amp_slam',
            'Space': 'guild_dash',
        },
    },
    'void_reaper': {
        'id': 'void_reaper',
        'name': 'Void Reaper',
        'name_zh': '虛空收割者',
        'archetype': 'rift_skirmisher',
        'weapon_style': 'plasma_scythe',
        'accent_color': '#a855f7',
        'ranks': (
            {'tier': 1, 'min_level': 1, 'max_level': 14, 'title': 'Nightfall Stalker', 'title_zh': '夜幕潛行者', 'aura': 'none'},
            {'tier': 2, 'min_level': 15, 'max_level': 34, 'title': 'Rift Harvester', 'title_zh': '裂隙收割者', 'aura': 'aura_ring_cyan'},
            {'tier': 3, 'min_level': 35, 'max_level': 59, 'title': 'Eclipse Executioner', 'title_zh': '蝕月處刑官', 'aura': 'orbit_blades'},
            {'tier': 4, 'min_level': 60, 'max_level': 84, 'title': 'Abyssal Phantom', 'title_zh': '深淵幻滅使', 'aura': 'aura_ring_gold'},
            {'tier': 5, 'min_level': 85, 'max_level': 99, 'title': 'Singularity Seraph', 'title_zh': '奇點覺醒死神', 'aura': 'holo_wings'},
        ),
        'default_paperdoll': {
            'body_style': 'tall',
            'skin_color': '#e2c2ad',
            'hair_style': 'undercut',
            'hair_color': '#581c87',
            'headwear': 'mask',
            'top_style': 'street_hoodie',
            'top_color': '#1e1b4b',
            'bottom_style': 'tactical_pants',
            'bottom_color': '#09090b',
            'weapon_style': 'plasma_scythe',
            'accent_color': '#a855f7',
            'weapon_glow': '#c084fc',
            'aura_style': 'auto',
        },
        'default_loadout': {
            'Q': 'crescent_reap',
            'W': 'rift_lance',
            'E': 'guild_rally_banner',
            'R': 'singularity_wraith',
            'Space': 'guild_dash',
        },
    },
}

DEFAULT_STARTER_COSMETICS = (
    'fedora', 'punk_beanie', 'cyber_goggles', 'headphones',
    'black_suit', 'street_hoodie', 'punk_leather', 'techwear_parka',
    'ripped_jeans_boots', 'suit_slacks_shoes', 'cargo_sneakers',
    'neon_katana', 'runic_rapier', 'dual_revolvers',
)

DEFAULT_PREFS = {
    'camera_zoom': 1.0,
    'sfx_enabled': True,
    'bgm_enabled': False,
    'sfx_volume': 0.65,
    'bgm_volume': 0.35,
    'show_damage_numbers': True,
    'show_minimap': True,
    'follow_player': True,
    'possessed_project_id': None,
}
_USER_PREF_KEYS = frozenset(DEFAULT_PREFS)

# ------------------------------------------------------------------ monsters (8 tiers, 16 species)

TIER_XP_REWARDS = {
    1: 15,
    2: 35,
    3: 65,
    4: 110,
    5: 180,
    6: 320,
    7: 550,
    8: 900,
}
TIER_GOLD_REWARDS = {
    1: 12,
    2: 28,
    3: 55,
    4: 95,
    5: 160,
    6: 290,
    7: 500,
    8: 850,
}
TIER_CRYSTAL_REWARDS = {
    1: 1,
    2: 2,
    3: 4,
    4: 7,
    5: 12,
    6: 22,
    7: 38,
    8: 65,
}
TIER_RADIUS = {
    1: 14,
    2: 17,
    3: 20,
    4: 24,
    5: 28,
    6: 33,
    7: 38,
    8: 42,
}

MONSTER_SPECIES_LIST = (
    {'id': 'crystal_slime', 'tier': 1, 'name': 'Crystal Slime', 'name_zh': '結晶史萊姆', 'habitat': 'crystal_grove', 'wild_only': False},
    {'id': 'glitch_wisp', 'tier': 1, 'name': 'Glitch Wisp', 'name_zh': '錯頻精靈', 'habitat': 'crystal_grove', 'wild_only': False},
    {'id': 'rift_goblin', 'tier': 2, 'name': 'Rift Goblin', 'name_zh': '裂隙哥布林', 'habitat': 'crystal_grove', 'wild_only': False},
    {'id': 'brass_sapper', 'tier': 2, 'name': 'Brass Sapper', 'name_zh': '黃銅爆破兵', 'habitat': 'crystal_grove', 'wild_only': False},
    {'id': 'rune_skeleton', 'tier': 3, 'name': 'Rune Skeleton', 'name_zh': '符文骸骨', 'habitat': 'rune_ruins', 'wild_only': False},
    {'id': 'crystal_wolf', 'tier': 3, 'name': 'Crystal Wolf', 'name_zh': '結晶蒼狼', 'habitat': 'rune_ruins', 'wild_only': False},
    {'id': 'obsidian_golem', 'tier': 4, 'name': 'Obsidian Golem', 'name_zh': '黑曜魔像', 'habitat': 'rune_ruins', 'wild_only': False},
    {'id': 'shadow_twinblade', 'tier': 4, 'name': 'Shadow Twinblade', 'name_zh': '影刃雙劍客', 'habitat': 'rune_ruins', 'wild_only': False},
    {'id': 'abyssal_knight', 'tier': 5, 'name': 'Abyssal Knight', 'name_zh': '深淵騎士', 'habitat': 'rift_bridge', 'wild_only': False},
    {'id': 'void_warlock', 'tier': 5, 'name': 'Void Warlock', 'name_zh': '虛空術士', 'habitat': 'rift_bridge', 'wild_only': False},
    {'id': 'thunder_wyvern', 'tier': 6, 'name': 'Thunder Wyvern', 'name_zh': '雷霆飛龍', 'habitat': 'obsidian_wastes', 'wild_only': False},
    {'id': 'inferno_mech', 'tier': 6, 'name': 'Inferno Mech', 'name_zh': '煉獄機甲', 'habitat': 'obsidian_wastes', 'wild_only': False},
    {'id': 'void_dragon', 'tier': 7, 'name': 'Void Dragon', 'name_zh': '虛空巨龍', 'habitat': 'obsidian_wastes', 'wild_only': False},
    {'id': 'crimson_archduke', 'tier': 7, 'name': 'Crimson Archduke', 'name_zh': '緋紅大公', 'habitat': 'obsidian_wastes', 'wild_only': False},
    {'id': 'astral_overlord', 'tier': 8, 'name': 'Astral Overlord', 'name_zh': '星界霸主', 'habitat': 'abyssal_altar', 'wild_only': False},
    {'id': 'wild_mimic', 'tier': 8, 'name': 'Wild Mimic', 'name_zh': '霓虹寶箱怪', 'habitat': 'abyssal_altar', 'wild_only': True},
)
MONSTER_SPECIES = {sp['id']: sp for sp in MONSTER_SPECIES_LIST}
_SPECIES_BY_TIER = {}
for _sp in MONSTER_SPECIES_LIST:
    _SPECIES_BY_TIER.setdefault(_sp['tier'], []).append(_sp)

VALID_AFFIXES = frozenset({'sealed', 'cursed', 'enraged', 'wild_arena'})

# ------------------------------------------------------------------ skill registry (Schema v1)

DELIVERY_PRIMITIVES = (
    'melee_arc',
    'line_pierce',
    'projectile_homing',
    'chain_jump',
    'aoe_ground',
    'dash_strike',
    'aura_buff',
    'summon_unit',
)
VALID_DELIVERY_PRIMITIVES = frozenset(DELIVERY_PRIMITIVES)

SKILL_EFFECTS = (
    'damage',
    'shield_break',
    'knockback',
    'stun',
    'burn_dot',
    'ally_haste',
    'boss_mark',
)
VALID_SKILL_EFFECTS = frozenset(SKILL_EFFECTS)

_DELIVERY_PARAM_BOUNDS = {
    'arc_deg': (15, 360),
    'radius_px': (8, 420),
    'width_px': (8, 240),
    'speed_px_s': (40, 2400),
    'max_targets': (1, 20),
    'jumps': (1, 10),
    'duration_ms': (100, 20000),
    'dash_px': (24, 420),
    'count': (1, 8),
}
_EFFECT_PARAM_BOUNDS = {
    'power': (0.1, 10.0),
    'duration_ms': (100, 20000),
    'force': (10, 600),
    'ticks': (1, 20),
    'bonus_pct': (5, 100),
}
_DELIVERY_INT_PARAMS = frozenset({'arc_deg', 'radius_px', 'width_px', 'speed_px_s', 'max_targets', 'jumps', 'duration_ms', 'dash_px', 'count'})
_EFFECT_INT_PARAMS = frozenset({'duration_ms', 'force', 'ticks', 'bonus_pct'})
_VFX_KEYS = frozenset({'preset', 'color', 'hit_stop_ms', 'screen_shake'})
_SKILL_TOP_KEYS = frozenset({
    'id', 'name', 'name_zh', 'description', 'class_id', 'unlock_level',
    'slot_hint', 'cooldown_ms', 'range_px', 'delivery', 'effects', 'vfx', 'source',
})

BUILTIN_SKILLS = (
    # --- street_blade (Lv.1 / Lv.15 / Lv.45)
    {
        'id': 'neon_slash',
        'name': 'Neon Slash',
        'name_zh': '霓虹居合斬',
        'description': 'Wide crescent plasma katana sweep that knocks back front-line foes.',
        'class_id': 'street_blade',
        'unlock_level': 1,
        'slot_hint': 'Q',
        'cooldown_ms': 1600,
        'range_px': 96,
        'delivery': {'type': 'melee_arc', 'arc_deg': 125, 'radius_px': 92, 'max_targets': 4},
        'effects': [
            {'type': 'damage', 'power': 1.35},
            {'type': 'knockback', 'force': 130},
        ],
        'vfx': {'preset': 'neon_arc', 'color': '#38bdf8', 'hit_stop_ms': 40, 'screen_shake': 2.5},
        'source': 'builtin',
    },
    {
        'id': 'flash_step_cut',
        'name': 'Flash Step Cut',
        'name_zh': '瞬閃破盾斬',
        'description': 'High-velocity blink dash that cleaves enemy shields cleanly.',
        'class_id': 'street_blade',
        'unlock_level': 15,
        'slot_hint': 'W',
        'cooldown_ms': 4200,
        'range_px': 210,
        'delivery': {'type': 'dash_strike', 'dash_px': 190, 'width_px': 44, 'max_targets': 5},
        'effects': [
            {'type': 'damage', 'power': 1.75},
            {'type': 'shield_break', 'power': 2.0},
        ],
        'vfx': {'preset': 'cyber_dash', 'color': '#22d3ee', 'hit_stop_ms': 55, 'screen_shake': 4.0},
        'source': 'builtin',
    },
    {
        'id': 'overdrive_blade_storm',
        'name': 'Overdrive Blade Storm',
        'name_zh': '超頻星刃風暴',
        'description': 'Deploys a holographic katana dome scorching and stunning all targets inside.',
        'class_id': 'street_blade',
        'unlock_level': 45,
        'slot_hint': 'R',
        'cooldown_ms': 11000,
        'range_px': 160,
        'delivery': {'type': 'aoe_ground', 'radius_px': 136, 'duration_ms': 2200, 'max_targets': 10},
        'effects': [
            {'type': 'damage', 'power': 2.8},
            {'type': 'burn_dot', 'power': 0.55, 'duration_ms': 3000, 'ticks': 6},
            {'type': 'stun', 'duration_ms': 900},
        ],
        'vfx': {'preset': 'holo_storm', 'color': '#0ea5e9', 'hit_stop_ms': 75, 'screen_shake': 6.5},
        'source': 'builtin',
    },
    # --- arcane_gent (Lv.1 / Lv.15 / Lv.45)
    {
        'id': 'sigil_card_fan',
        'name': 'Sigil Card Fan',
        'name_zh': '秘印飛牌扇',
        'description': 'Launches gilded homing rune cards that mark priority bosses.',
        'class_id': 'arcane_gent',
        'unlock_level': 1,
        'slot_hint': 'Q',
        'cooldown_ms': 1900,
        'range_px': 260,
        'delivery': {'type': 'projectile_homing', 'speed_px_s': 640, 'count': 3, 'max_targets': 3},
        'effects': [
            {'type': 'damage', 'power': 1.2},
            {'type': 'boss_mark', 'bonus_pct': 20, 'duration_ms': 5000},
        ],
        'vfx': {'preset': 'gold_cards', 'color': '#f59e0b', 'hit_stop_ms': 25, 'screen_shake': 1.5},
        'source': 'builtin',
    },
    {
        'id': 'velvet_arc_chain',
        'name': 'Velvet Arc Chain',
        'name_zh': '絲絨雷印連鎖',
        'description': 'Arcane lightning bounces between nearby monsters and stuns them.',
        'class_id': 'arcane_gent',
        'unlock_level': 15,
        'slot_hint': 'W',
        'cooldown_ms': 4600,
        'range_px': 240,
        'delivery': {'type': 'chain_jump', 'jumps': 4, 'radius_px': 140, 'max_targets': 5},
        'effects': [
            {'type': 'damage', 'power': 1.6},
            {'type': 'stun', 'duration_ms': 800},
        ],
        'vfx': {'preset': 'amber_chain', 'color': '#fbbf24', 'hit_stop_ms': 35, 'screen_shake': 3.0},
        'source': 'builtin',
    },
    {
        'id': 'grand_ledger_domain',
        'name': 'Grand Ledger Domain',
        'name_zh': '鎏金契約領域',
        'description': 'Projects an ornate floor rune ring hastening allies and shattering enemy shields.',
        'class_id': 'arcane_gent',
        'unlock_level': 45,
        'slot_hint': 'R',
        'cooldown_ms': 12500,
        'range_px': 220,
        'delivery': {'type': 'aura_buff', 'radius_px': 190, 'duration_ms': 6000, 'max_targets': 12},
        'effects': [
            {'type': 'ally_haste', 'bonus_pct': 30, 'duration_ms': 6000},
            {'type': 'shield_break', 'power': 2.4},
        ],
        'vfx': {'preset': 'sigil_domain', 'color': '#f59e0b', 'hit_stop_ms': 50, 'screen_shake': 4.5},
        'source': 'builtin',
    },
    # --- neon_gunslinger (Lv.1 / Lv.15 / Lv.45)
    {
        'id': 'rail_piercer',
        'name': 'Rail Piercer',
        'name_zh': '磁軌貫穿彈',
        'description': 'High-caliber magitech slug piercing straight through armor lines.',
        'class_id': 'neon_gunslinger',
        'unlock_level': 1,
        'slot_hint': 'Q',
        'cooldown_ms': 2000,
        'range_px': 340,
        'delivery': {'type': 'line_pierce', 'width_px': 26, 'speed_px_s': 1100, 'max_targets': 6},
        'effects': [
            {'type': 'damage', 'power': 1.45},
            {'type': 'shield_break', 'power': 1.6},
        ],
        'vfx': {'preset': 'crimson_beam', 'color': '#f43f5e', 'hit_stop_ms': 35, 'screen_shake': 3.5},
        'source': 'builtin',
    },
    {
        'id': 'seeker_salvo',
        'name': 'Seeker Salvo',
        'name_zh': '追蹤電漿齊射',
        'description': 'Twin revolvers unleash plasma seekers that ignite targets over time.',
        'class_id': 'neon_gunslinger',
        'unlock_level': 15,
        'slot_hint': 'W',
        'cooldown_ms': 4800,
        'range_px': 310,
        'delivery': {'type': 'projectile_homing', 'speed_px_s': 760, 'count': 5, 'max_targets': 5},
        'effects': [
            {'type': 'damage', 'power': 1.7},
            {'type': 'burn_dot', 'power': 0.5, 'duration_ms': 3200, 'ticks': 4},
        ],
        'vfx': {'preset': 'rose_salvo', 'color': '#fb7185', 'hit_stop_ms': 30, 'screen_shake': 3.0},
        'source': 'builtin',
    },
    {
        'id': 'auto_turret_drop',
        'name': 'Auto-Turret Drop',
        'name_zh': '全息機砲空投',
        'description': 'Summons a compact street-tech turret that paints and hammers bosses.',
        'class_id': 'neon_gunslinger',
        'unlock_level': 45,
        'slot_hint': 'R',
        'cooldown_ms': 13000,
        'range_px': 200,
        'delivery': {'type': 'summon_unit', 'duration_ms': 9000, 'radius_px': 220, 'count': 1},
        'effects': [
            {'type': 'damage', 'power': 2.5},
            {'type': 'boss_mark', 'bonus_pct': 25, 'duration_ms': 7000},
        ],
        'vfx': {'preset': 'turret_beacon', 'color': '#f43f5e', 'hit_stop_ms': 45, 'screen_shake': 4.0},
        'source': 'builtin',
    },
    # --- holo_mage (Lv.1 / Lv.15 / Lv.45)
    {
        'id': 'prism_cascade',
        'name': 'Prism Cascade',
        'name_zh': '稜鏡折射脈衝',
        'description': 'Refracts chromatic energy across linked monsters with trailing burn.',
        'class_id': 'holo_mage',
        'unlock_level': 1,
        'slot_hint': 'Q',
        'cooldown_ms': 2100,
        'range_px': 270,
        'delivery': {'type': 'chain_jump', 'jumps': 4, 'radius_px': 150, 'max_targets': 5},
        'effects': [
            {'type': 'damage', 'power': 1.3},
            {'type': 'burn_dot', 'power': 0.45, 'duration_ms': 2800, 'ticks': 4},
        ],
        'vfx': {'preset': 'teal_prism', 'color': '#2dd4bf', 'hit_stop_ms': 25, 'screen_shake': 2.0},
        'source': 'builtin',
    },
    {
        'id': 'gravity_well_grid',
        'name': 'Gravity Well Grid',
        'name_zh': '重力網格塌縮',
        'description': 'Drops a wireframe magitech zone that cracks shields and locks enemies.',
        'class_id': 'holo_mage',
        'unlock_level': 15,
        'slot_hint': 'W',
        'cooldown_ms': 5600,
        'range_px': 260,
        'delivery': {'type': 'aoe_ground', 'radius_px': 128, 'duration_ms': 2600, 'max_targets': 8},
        'effects': [
            {'type': 'damage', 'power': 1.85},
            {'type': 'stun', 'duration_ms': 1100},
            {'type': 'shield_break', 'power': 1.8},
        ],
        'vfx': {'preset': 'holo_grid', 'color': '#14b8a6', 'hit_stop_ms': 50, 'screen_shake': 4.5},
        'source': 'builtin',
    },
    {
        'id': 'holo_clone_prism',
        'name': 'Holo Clone Prism',
        'name_zh': '全息共鳴分身',
        'description': 'Projects a luminous synth-clone that fires beams and hastens party attacks.',
        'class_id': 'holo_mage',
        'unlock_level': 45,
        'slot_hint': 'R',
        'cooldown_ms': 13500,
        'range_px': 210,
        'delivery': {'type': 'summon_unit', 'duration_ms': 8500, 'radius_px': 210, 'count': 1},
        'effects': [
            {'type': 'damage', 'power': 2.4},
            {'type': 'ally_haste', 'bonus_pct': 25, 'duration_ms': 6000},
        ],
        'vfx': {'preset': 'holo_clone', 'color': '#5eead4', 'hit_stop_ms': 40, 'screen_shake': 3.5},
        'source': 'builtin',
    },
    # --- punk_brawler (Lv.1 / Lv.15 / Lv.45)
    {
        'id': 'volt_uppercut',
        'name': 'Volt Uppercut',
        'name_zh': '伏特昇龍拳',
        'description': 'Charged runic gauntlet strike launching and briefly stunning enemies.',
        'class_id': 'punk_brawler',
        'unlock_level': 1,
        'slot_hint': 'Q',
        'cooldown_ms': 1750,
        'range_px': 84,
        'delivery': {'type': 'melee_arc', 'arc_deg': 105, 'radius_px': 80, 'max_targets': 4},
        'effects': [
            {'type': 'damage', 'power': 1.4},
            {'type': 'knockback', 'force': 190},
            {'type': 'stun', 'duration_ms': 700},
        ],
        'vfx': {'preset': 'volt_smash', 'color': '#f97316', 'hit_stop_ms': 50, 'screen_shake': 4.0},
        'source': 'builtin',
    },
    {
        'id': 'riot_charge',
        'name': 'Riot Charge',
        'name_zh': '暴走破盾衝鋒',
        'description': 'Kinetic shoulder rush that blasts through guards and shatters shields.',
        'class_id': 'punk_brawler',
        'unlock_level': 15,
        'slot_hint': 'W',
        'cooldown_ms': 4400,
        'range_px': 200,
        'delivery': {'type': 'dash_strike', 'dash_px': 180, 'width_px': 56, 'max_targets': 6},
        'effects': [
            {'type': 'damage', 'power': 1.75},
            {'type': 'shield_break', 'power': 2.3},
            {'type': 'knockback', 'force': 220},
        ],
        'vfx': {'preset': 'kinetic_rush', 'color': '#fb923c', 'hit_stop_ms': 60, 'screen_shake': 5.5},
        'source': 'builtin',
    },
    {
        'id': 'seismic_amp_slam',
        'name': 'Seismic Amp Slam',
        'name_zh': '重低音震地擊',
        'description': 'Smashes runic gauntlets into the pavement for a massive shockwave ring.',
        'class_id': 'punk_brawler',
        'unlock_level': 45,
        'slot_hint': 'R',
        'cooldown_ms': 11500,
        'range_px': 140,
        'delivery': {'type': 'aoe_ground', 'radius_px': 152, 'duration_ms': 1500, 'max_targets': 12},
        'effects': [
            {'type': 'damage', 'power': 2.75},
            {'type': 'stun', 'duration_ms': 1300},
            {'type': 'knockback', 'force': 260},
        ],
        'vfx': {'preset': 'amp_quake', 'color': '#ea580c', 'hit_stop_ms': 85, 'screen_shake': 8.0},
        'source': 'builtin',
    },
    # --- void_reaper (Lv.1 / Lv.15 / Lv.45)
    {
        'id': 'crescent_reap',
        'name': 'Crescent Reap',
        'name_zh': '虛空新月斬',
        'description': 'Plasma scythe cleave inflicting lingering rift burn across a broad arc.',
        'class_id': 'void_reaper',
        'unlock_level': 1,
        'slot_hint': 'Q',
        'cooldown_ms': 1850,
        'range_px': 108,
        'delivery': {'type': 'melee_arc', 'arc_deg': 145, 'radius_px': 104, 'max_targets': 5},
        'effects': [
            {'type': 'damage', 'power': 1.4},
            {'type': 'burn_dot', 'power': 0.5, 'duration_ms': 3000, 'ticks': 5},
        ],
        'vfx': {'preset': 'void_crescent', 'color': '#a855f7', 'hit_stop_ms': 45, 'screen_shake': 3.0},
        'source': 'builtin',
    },
    {
        'id': 'rift_lance',
        'name': 'Rift Lance',
        'name_zh': '裂隙貫穿槍',
        'description': 'Fires a piercing dark-energy lance that breaks shields and marks bosses.',
        'class_id': 'void_reaper',
        'unlock_level': 15,
        'slot_hint': 'W',
        'cooldown_ms': 5000,
        'range_px': 320,
        'delivery': {'type': 'line_pierce', 'width_px': 34, 'speed_px_s': 960, 'max_targets': 6},
        'effects': [
            {'type': 'damage', 'power': 1.8},
            {'type': 'shield_break', 'power': 1.9},
            {'type': 'boss_mark', 'bonus_pct': 20, 'duration_ms': 6000},
        ],
        'vfx': {'preset': 'rift_beam', 'color': '#c084fc', 'hit_stop_ms': 45, 'screen_shake': 4.0},
        'source': 'builtin',
    },
    {
        'id': 'singularity_wraith',
        'name': 'Singularity Wraith',
        'name_zh': '奇點幽影召喚',
        'description': 'Summons a spectral rift drone that orbits targets with burn and stun pulses.',
        'class_id': 'void_reaper',
        'unlock_level': 45,
        'slot_hint': 'R',
        'cooldown_ms': 13000,
        'range_px': 220,
        'delivery': {'type': 'summon_unit', 'duration_ms': 8500, 'radius_px': 185, 'count': 1},
        'effects': [
            {'type': 'damage', 'power': 2.6},
            {'type': 'burn_dot', 'power': 0.6, 'duration_ms': 3500, 'ticks': 5},
            {'type': 'stun', 'duration_ms': 900},
        ],
        'vfx': {'preset': 'void_wraith', 'color': '#9333ea', 'hit_stop_ms': 60, 'screen_shake': 5.5},
        'source': 'builtin',
    },
    # --- universal Guild skills (2)
    {
        'id': 'guild_dash',
        'name': 'Phase Dash',
        'name_zh': '相位閃步',
        'description': 'Universal magitech phase step that dodges hazards and shoves nearby threats.',
        'class_id': 'universal',
        'unlock_level': 1,
        'slot_hint': 'Space',
        'cooldown_ms': 2200,
        'range_px': 150,
        'delivery': {'type': 'dash_strike', 'dash_px': 140, 'width_px': 38, 'max_targets': 3},
        'effects': [
            {'type': 'knockback', 'force': 110},
        ],
        'vfx': {'preset': 'phase_step', 'color': '#38bdf8', 'hit_stop_ms': 15, 'screen_shake': 1.5},
        'source': 'builtin',
    },
    {
        'id': 'guild_rally_banner',
        'name': 'Guild Rally Beacon',
        'name_zh': '公會集結信標',
        'description': 'Plants a holographic guild banner granting ally haste and boss focus mark.',
        'class_id': 'universal',
        'unlock_level': 1,
        'slot_hint': 'E',
        'cooldown_ms': 8500,
        'range_px': 220,
        'delivery': {'type': 'aura_buff', 'radius_px': 210, 'duration_ms': 7000, 'max_targets': 16},
        'effects': [
            {'type': 'ally_haste', 'bonus_pct': 20, 'duration_ms': 7000},
            {'type': 'boss_mark', 'bonus_pct': 15, 'duration_ms': 7000},
        ],
        'vfx': {'preset': 'guild_beacon', 'color': '#eab308', 'hit_stop_ms': 25, 'screen_shake': 2.0},
        'source': 'builtin',
    },
)
BUILTIN_SKILLS_BY_ID = {sk['id']: sk for sk in BUILTIN_SKILLS}

# ------------------------------------------------------------------ errors & helpers


class RPGError(Exception):
    """Structured API error converted to (status, payload) by route handlers."""

    def __init__(self, status: int, code: str, message: str, **fields):
        super().__init__(message)
        self.status = status
        self.payload = dict(ok=False, code=code, message=message, **fields)


def _require(condition, status: int = 400, code: str = 'invalid', message: str = 'Invalid request', **fields):
    if not condition:
        raise RPGError(status, code, message, **fields)


def _now_ts(now=None) -> int:
    return int(time.time()) if now is None else int(now)


def _iso_utc(ts=None) -> str:
    val = time.time() if ts is None else float(ts)
    dt = datetime.datetime.fromtimestamp(val, datetime.timezone.utc)
    return dt.strftime('%Y-%m-%dT%H:%M:%SZ')


def _parse_ts(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        fval = float(value)
        return fval if math.isfinite(fval) else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            fval = float(text)
            return fval if math.isfinite(fval) else None
        except ValueError:
            pass
        iso = text[:-1] + '+00:00' if text.endswith(('Z', 'z')) else text
        try:
            dt = datetime.datetime.fromisoformat(iso)
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return dt.timestamp()
    return None


def _is_int(value) -> bool:
    return type(value) is int


def _is_finite_number(value) -> bool:
    return (not isinstance(value, bool)) and isinstance(value, (int, float)) and math.isfinite(float(value))


def _scan_sensitive(obj) -> list[dict]:
    text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
    return store_module.scan(text)


def _validate_clean_text(value, *, min_len: int, max_len: int, field: str, allow_pathlike: bool = False) -> str:
    _require(isinstance(value, str), 400, 'invalid', f'{field} must be a string')
    if any(unicodedata.category(ch) in _FORBIDDEN_TEXT_CATS for ch in value):
        raise RPGError(400, 'invalid', f'{field} contains forbidden control or symbol characters')
    cleaned = value.strip()
    _require(min_len <= len(cleaned) <= max_len, 400, 'invalid',
             f'{field} length must be between {min_len} and {max_len}')
    if not allow_pathlike and _PATHLIKE_RE.search(cleaned):
        raise RPGError(400, 'invalid', f'{field} must not contain path-like sequences')
    issues = _scan_sensitive(cleaned)
    if issues:
        raise RPGError(422, 'sensitive', f'{field} contains sensitive data', issues=issues)
    return cleaned


def _fetch_all(conn: sqlite3.Connection, sql: str, params=()) -> list[dict]:
    cur = conn.execute(sql, params)
    if cur.description is None:
        return []
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, tuple(row))) for row in cur.fetchall()]


def _fetch_one(conn: sqlite3.Connection, sql: str, params=()) -> dict | None:
    cur = conn.execute(sql, params)
    if cur.description is None:
        return None
    row = cur.fetchone()
    if row is None:
        return None
    cols = [c[0] for c in cur.description]
    return dict(zip(cols, tuple(row)))


def _has_table(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone()
    return row is not None


def _all_rpg_tables_exist(conn: sqlite3.Connection) -> bool:
    required = {
        'rpg_adventurers',
        'rpg_xp_ledger',
        'rpg_bestiary_kills',
        'rpg_player_profile',
        'rpg_assist_marks',
    }
    found = {
        r[0]
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'rpg_%'"
        ).fetchall()
    }
    return required <= found


@contextlib.contextmanager
def _write_tx(conn: sqlite3.Connection):
    if conn.in_transaction:
        sp = 'rpg_sp_' + uuid.uuid4().hex[:8]
        conn.execute(f'SAVEPOINT {sp}')
        try:
            yield
            conn.execute(f'RELEASE SAVEPOINT {sp}')
        except BaseException:
            conn.execute(f'ROLLBACK TO SAVEPOINT {sp}')
            conn.execute(f'RELEASE SAVEPOINT {sp}')
            raise
    elif conn.isolation_level is None:
        conn.execute('BEGIN IMMEDIATE')
        try:
            yield
            conn.execute('COMMIT')
        except BaseException:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
            raise
    else:
        try:
            yield
            conn.commit()
        except BaseException:
            conn.rollback()
            raise


# ------------------------------------------------------------------ progression math


def xp_for_level(level: int) -> int:
    """XP needed to advance from ``level`` to ``level + 1`` (for level >= 1)."""
    if not _is_int(level) or level < 1:
        raise ValueError('level must be an integer >= 1')
    return int(80 * (level ** 1.65))


_CUMULATIVE_LEVEL_XP = [0] * (MAX_LEVEL + 1)
for _lvl in range(1, MAX_LEVEL):
    _CUMULATIVE_LEVEL_XP[_lvl + 1] = _CUMULATIVE_LEVEL_XP[_lvl] + xp_for_level(_lvl)
TOTAL_XP_FOR_MAX_LEVEL = _CUMULATIVE_LEVEL_XP[MAX_LEVEL]


def total_xp_for_level(level: int) -> int:
    """Total cumulative XP required to reach ``level`` (1..99)."""
    if not _is_int(level) or not (1 <= level <= MAX_LEVEL):
        raise ValueError(f'level must be an integer between 1 and {MAX_LEVEL}')
    return _CUMULATIVE_LEVEL_XP[level]


def job_tier_for_level(level: int) -> int:
    """Map adventurer/player level (1..99+) to job evolution tier (1..5)."""
    if not _is_int(level) or level < 1:
        raise ValueError('level must be an integer >= 1')
    if level >= 85:
        return 5
    for tier, lo, hi in JOB_TIER_THRESHOLDS:
        if lo <= level <= hi:
            return tier
    return 5


def get_job_rank(class_id: str, level: int) -> dict:
    """Return the named Job Evolution Rank metadata for ``(class_id, level)``."""
    if class_id not in CLASSES:
        raise ValueError(f'unknown class_id: {class_id}')
    tier = job_tier_for_level(level)
    rank = dict(CLASSES[class_id]['ranks'][tier - 1])
    rank['class_id'] = class_id
    rank['class_name'] = CLASSES[class_id]['name']
    rank['class_name_zh'] = CLASSES[class_id]['name_zh']
    rank['awakened'] = tier >= 5
    return rank


def compute_progression(total_xp: int) -> dict:
    """Derive ``(level, paragon_level, xp_in_level, xp_for_next_level, ...)`` from total XP."""
    if not _is_int(total_xp):
        raise ValueError('total_xp must be an integer')
    safe_xp = max(0, total_xp)
    if safe_xp >= TOTAL_XP_FOR_MAX_LEVEL:
        overflow = safe_xp - TOTAL_XP_FOR_MAX_LEVEL
        paragon = overflow // PARAGON_STEP_XP
        xp_in_level = overflow % PARAGON_STEP_XP
        xp_next = PARAGON_STEP_XP
        level = MAX_LEVEL
    else:
        lo, hi = 1, MAX_LEVEL
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if _CUMULATIVE_LEVEL_XP[mid] <= safe_xp:
                lo = mid
            else:
                hi = mid - 1
        level = lo
        paragon = 0
        xp_in_level = safe_xp - _CUMULATIVE_LEVEL_XP[level]
        xp_next = xp_for_level(level)
    tier = job_tier_for_level(level)
    return {
        'level': level,
        'xp': safe_xp,
        'paragon_level': paragon,
        'xp_in_level': xp_in_level,
        'xp_for_next_level': xp_next,
        'xp_progress': round(xp_in_level / xp_next, 4) if xp_next > 0 else 0.0,
        'job_tier': tier,
        'awakened': tier >= 5,
    }


def _class_for_project(project_id: str) -> str:
    digest = hashlib.sha256(project_id.encode('utf-8')).digest()
    return CLASS_ORDER[digest[0] % len(CLASS_ORDER)]


_PROJECT_ACCENT_PALETTE = (
    '#38bdf8', '#f59e0b', '#f43f5e', '#2dd4bf', '#f97316', '#a855f7', '#22c55e', '#ec4899',
)


def default_paperdoll_for_class(class_id: str, seed: str = '') -> dict:
    cls = CLASSES.get(class_id, CLASSES['street_blade'])
    doll = copy.deepcopy(cls['default_paperdoll'])
    if seed:
        digest = hashlib.sha256(seed.encode('utf-8')).digest()
        accent = _PROJECT_ACCENT_PALETTE[digest[1] % len(_PROJECT_ACCENT_PALETTE)]
        doll['accent_color'] = accent
        doll['weapon_glow'] = accent
    return doll


def default_loadout_for_class(class_id: str) -> dict:
    cls = CLASSES.get(class_id, CLASSES['street_blade'])
    return copy.deepcopy(cls['default_loadout'])


def _unlock_cosmetics_for_state(current: list[str], level: int, *, wild_mimic_killed: bool = False, t8_killed: bool = False) -> list[str]:
    unlocked = list(dict.fromkeys(current or list(DEFAULT_STARTER_COSMETICS)))
    milestones = (
        (level >= 15, ('rune_trench', 'aura_ring_cyan')),
        (level >= 35, ('sunglasses', 'orbit_cards', 'orbit_blades', 'denim_vest')),
        (level >= 60, ('monocle', 'mask', 'aura_ring_gold', 'awakened_coat')),
        (level >= 85, ('halo_crown', 'holo_wings')),
        (wild_mimic_killed, ('gilded_mimic_badge',)),
        (t8_killed, ('cosmic_crown_aura',)),
    )
    for cond, items in milestones:
        if cond:
            for item in items:
                if item not in unlocked:
                    unlocked.append(item)
    return unlocked


# ------------------------------------------------------------------ monster classifier


_FAIL_KEYWORDS = ('fail', 'failed', 'error', 'reject', 'blocked', 'ci_fail', '失敗', '退回', '阻斷')
_DEP_KEYWORDS = ('dep', 'wait', '前置', '依賴', 'upstream')
_HIGH_STAGES = frozenset({'architect', 'elder', 'deploy', 'ship', 'release'})


def _extract_complexity(task: dict) -> str | None:
    explicit = task.get('complexity')
    if isinstance(explicit, str) and explicit.strip().upper() in ('C0', 'C1', 'C2', 'C3'):
        return explicit.strip().upper()
    for field in ('handoff_ref', 'title', 'next_action'):
        raw = task.get(field)
        if isinstance(raw, str) and raw:
            m = COMPLEXITY_RE.search(raw)
            if m:
                return m.group(1).upper()
    return None


def classify_task_monster(task: dict, *, now: int | None = None) -> dict:
    """Deterministically classify a task into 1..8 monster tier, canonical species, rewards, and affixes."""
    if not isinstance(task, dict):
        raise ValueError('task must be a dict')

    task_id = str(task.get('id') or '')
    title = str(task.get('title') or '')
    state = str(task.get('state') or '').strip().lower()
    priority = task.get('priority')
    prio = priority if _is_int(priority) and 0 <= priority <= 3 else 2
    stage = str(task.get('segment') or task.get('stage') or '').strip().lower()
    wait_for = str(task.get('wait_for') or '').strip().lower()
    last_action = str(task.get('last_action') or '').strip().lower()
    handoff_ref = str(task.get('handoff_ref') or '').strip().lower()

    complexity = _extract_complexity(task)
    if complexity == 'C0':
        base_tier = 1
    elif complexity == 'C1':
        base_tier = 3
    elif complexity == 'C2':
        base_tier = 5
    elif complexity == 'C3':
        base_tier = 7
    else:
        if prio == 0:
            base_tier, complexity = 4, 'C2'
        elif prio == 1:
            base_tier, complexity = 3, 'C1'
        elif prio == 2:
            base_tier, complexity = 2, 'C0'
        else:
            base_tier, complexity = 1, 'C0'

    subtasks = 0
    for key in ('subtask_count', 'children_count'):
        v = task.get(key)
        if _is_int(v) and v > 0:
            subtasks = max(subtasks, v)
    group_size = task.get('group_size')
    if _is_int(group_size) and group_size > 1:
        subtasks = max(subtasks, group_size - 1)

    retries = 0
    for key in ('retry_count', 'retries', 'attempts'):
        v = task.get(key)
        if _is_int(v) and v > 0:
            retries = max(retries, v)

    bonus = 0
    if subtasks >= 3 or bool(task.get('is_epic')) or bool(task.get('is_parent')):
        bonus += 1
    if subtasks >= 8:
        bonus += 1
    if prio == 0 and _extract_complexity(task) is not None:
        bonus += 1
    if retries >= 3:
        bonus += 1
    if complexity == 'C3' and stage in _HIGH_STAGES:
        bonus += 1

    tier = max(1, min(8, base_tier + bonus))

    affixes = []
    unmet = task.get('unmet')
    has_unmet = (isinstance(unmet, (list, tuple)) and len(unmet) > 0) or (_is_int(unmet) and unmet > 0)
    if (
        state == 'waiting'
        or has_unmet
        or bool(task.get('has_unmet_deps'))
        or bool(task.get('blocked_by'))
        or any(k in wait_for for k in _DEP_KEYWORDS)
    ):
        affixes.append('sealed')

    if (
        state == 'blocked'
        or bool(task.get('ci_failed'))
        or bool(task.get('review_failed'))
        or retries >= 2
        or any(k in last_action or k in handoff_ref for k in _FAIL_KEYWORDS)
    ):
        affixes.append('cursed')

    check_at = _parse_ts(task.get('check_at'))
    overdue = (
        now is not None
        and state not in ('closed', 'draft', '')
        and check_at is not None
        and check_at > 0
        and check_at <= float(now)
    )
    if (
        bool(task.get('stalled'))
        or (state in ('running', 'claiming', 'saved') and (task.get('term_idle') == 1 or task.get('runner') == 'idle'))
        or overdue
        or retries >= 4
    ):
        affixes.append('enraged')

    is_wild = bool(task.get('is_wild')) or bool(task.get('wild'))
    if is_wild:
        affixes.append('wild_arena')

    explicit_species = task.get('species_id')
    if isinstance(explicit_species, str) and explicit_species in MONSTER_SPECIES:
        species = MONSTER_SPECIES[explicit_species]
    else:
        candidates = _SPECIES_BY_TIER[tier]
        if not is_wild:
            non_wild = [sp for sp in candidates if not sp['wild_only']]
            if non_wild:
                candidates = non_wild
        seed = f'{task_id}:{title}:{tier}'.encode('utf-8')
        idx = hashlib.sha256(seed).digest()[0] % len(candidates)
        species = candidates[idx]

    return {
        'species_id': species['id'],
        'species_name': species['name'],
        'species_name_zh': species['name_zh'],
        'habitat': species['habitat'],
        'tier': tier,
        'complexity': complexity,
        'xp_reward': TIER_XP_REWARDS[tier],
        'gold_reward': TIER_GOLD_REWARDS[tier],
        'crystal_reward': TIER_CRYSTAL_REWARDS[tier],
        'radius': TIER_RADIUS[tier],
        'affixes': affixes,
    }


# ------------------------------------------------------------------ schema & DB bootstrap

_SCHEMA_DDL = (
    """CREATE TABLE IF NOT EXISTS rpg_adventurers (
        project_id TEXT PRIMARY KEY,
        display_name TEXT,
        class_id TEXT NOT NULL,
        level INTEGER NOT NULL DEFAULT 1,
        xp INTEGER NOT NULL DEFAULT 0,
        paragon_level INTEGER NOT NULL DEFAULT 0,
        paperdoll_json TEXT NOT NULL,
        loadout_json TEXT NOT NULL,
        kills_total INTEGER NOT NULL DEFAULT 0,
        c3_kills INTEGER NOT NULL DEFAULT 0,
        streak_count INTEGER NOT NULL DEFAULT 0,
        gold INTEGER NOT NULL DEFAULT 0,
        crystals INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS rpg_xp_ledger (
        source_key TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        xp_delta INTEGER NOT NULL,
        gold_delta INTEGER NOT NULL DEFAULT 0,
        crystal_delta INTEGER NOT NULL DEFAULT 0,
        monster_species TEXT,
        monster_tier INTEGER,
        note TEXT,
        created_at TEXT NOT NULL
    )""",
    """CREATE INDEX IF NOT EXISTS idx_rpg_xp_ledger_target
       ON rpg_xp_ledger(target_type, target_id, created_at)""",
    """CREATE INDEX IF NOT EXISTS idx_rpg_xp_ledger_created
       ON rpg_xp_ledger(created_at DESC)""",
    """CREATE TABLE IF NOT EXISTS rpg_bestiary_kills (
        species_id TEXT PRIMARY KEY,
        tier INTEGER NOT NULL,
        kill_count INTEGER NOT NULL DEFAULT 0,
        assisted_count INTEGER NOT NULL DEFAULT 0,
        first_killed_at TEXT,
        last_killed_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS rpg_player_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        class_id TEXT NOT NULL,
        level INTEGER NOT NULL DEFAULT 1,
        xp INTEGER NOT NULL DEFAULT 0,
        paragon_level INTEGER NOT NULL DEFAULT 0,
        gold INTEGER NOT NULL DEFAULT 0,
        crystals INTEGER NOT NULL DEFAULT 0,
        paperdoll_json TEXT NOT NULL,
        loadout_json TEXT NOT NULL,
        unlocked_cosmetics_json TEXT NOT NULL,
        prefs_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS rpg_assist_marks (
        task_id TEXT PRIMARY KEY,
        combo_peak INTEGER NOT NULL DEFAULT 0,
        shield_broken INTEGER NOT NULL DEFAULT 0,
        bonus_pct INTEGER NOT NULL DEFAULT 15,
        marked_at TEXT NOT NULL
    )""",
)


def _default_player_prefs(now_ts: int) -> dict:
    prefs = copy.deepcopy(DEFAULT_PREFS)
    prefs['activated_at'] = _iso_utc(now_ts)
    prefs['activated_at_ts'] = now_ts
    prefs['historical_synced'] = False
    return prefs


def ensure_rpg_schema(conn: sqlite3.Connection, *, now: int | None = None) -> None:
    """Create RPG tables idempotently and seed the singleton player profile."""
    ts = _now_ts(now)
    iso = _iso_utc(ts)
    with _write_tx(conn):
        for stmt in _SCHEMA_DDL:
            conn.execute(stmt)
        default_class = 'arcane_gent'
        conn.execute(
            """INSERT OR IGNORE INTO rpg_player_profile(
                id, name, class_id, level, xp, paragon_level, gold, crystals,
                paperdoll_json, loadout_json, unlocked_cosmetics_json, prefs_json, updated_at
            ) VALUES (1, ?, ?, 1, 0, 0, 0, 0, ?, ?, ?, ?, ?)""",
            (
                'Guild Master',
                default_class,
                json.dumps(default_paperdoll_for_class(default_class), ensure_ascii=False),
                json.dumps(default_loadout_for_class(default_class), ensure_ascii=False),
                json.dumps(list(DEFAULT_STARTER_COSMETICS), ensure_ascii=False),
                json.dumps(_default_player_prefs(ts), ensure_ascii=False),
                iso,
            ),
        )


def _ensure_adventurer_row(conn: sqlite3.Connection, project_id: str, iso: str) -> dict:
    existing = _fetch_one(conn, 'SELECT * FROM rpg_adventurers WHERE project_id=?', (project_id,))
    if existing is not None:
        return existing
    cls_id = _class_for_project(project_id)
    doll = default_paperdoll_for_class(cls_id, seed=project_id)
    loadout = default_loadout_for_class(cls_id)
    conn.execute(
        """INSERT OR IGNORE INTO rpg_adventurers(
            project_id, display_name, class_id, level, xp, paragon_level,
            paperdoll_json, loadout_json, kills_total, c3_kills, streak_count,
            gold, crystals, updated_at
        ) VALUES (?, ?, ?, 1, 0, 0, ?, ?, 0, 0, 0, 0, 0, ?)""",
        (
            project_id,
            project_id,
            cls_id,
            json.dumps(doll, ensure_ascii=False),
            json.dumps(loadout, ensure_ascii=False),
            iso,
        ),
    )
    return _fetch_one(conn, 'SELECT * FROM rpg_adventurers WHERE project_id=?', (project_id,))


# ------------------------------------------------------------------ validation helpers


def _validate_paperdoll_patch(raw, base: dict | None = None) -> dict:
    _require(isinstance(raw, dict), 400, 'invalid', 'paperdoll must be an object')
    extra = sorted(set(raw) - PAPERDOLL_KEYS)
    _require(not extra, 400, 'invalid', f'unsupported paperdoll fields: {", ".join(extra)}')
    merged = copy.deepcopy(base) if base is not None else {}
    for key, val in raw.items():
        if key in PAPERDOLL_ENUMS:
            _require(isinstance(val, str) and val in PAPERDOLL_ENUMS[key], 400, 'invalid',
                     f'invalid paperdoll.{key}')
            merged[key] = val
        elif key in PAPERDOLL_COLOR_KEYS:
            _require(isinstance(val, str) and HEX_COLOR_RE.fullmatch(val), 400, 'invalid',
                     f'paperdoll.{key} must be a #rrggbb hex color')
            merged[key] = val.lower()
    return merged


def _validate_loadout_patch(raw, valid_skill_ids: set[str], base: dict | None = None) -> dict:
    _require(isinstance(raw, dict), 400, 'invalid', 'loadout must be an object')
    extra = sorted(set(raw) - VALID_LOADOUT_SLOTS)
    _require(not extra, 400, 'invalid', f'unsupported loadout slots: {", ".join(extra)}')
    merged = copy.deepcopy(base) if base is not None else {}
    for slot, skill_id in raw.items():
        _require(isinstance(skill_id, str) and skill_id in valid_skill_ids, 400, 'invalid',
                 f'unknown skill_id for slot {slot}')
        merged[slot] = skill_id
    return merged


def _validate_prefs_patch(raw, current: dict) -> dict:
    _require(isinstance(raw, dict), 400, 'invalid', 'prefs must be an object')
    extra = sorted(set(raw) - _USER_PREF_KEYS)
    _require(not extra, 400, 'invalid', f'unsupported prefs fields: {", ".join(extra)}')
    merged = copy.deepcopy(current)
    for key, val in raw.items():
        if key == 'camera_zoom':
            _require(_is_finite_number(val) and 0.45 <= float(val) <= 2.0, 400, 'invalid',
                     'prefs.camera_zoom must be between 0.45 and 2.0')
            merged[key] = round(float(val), 3)
        elif key in ('sfx_volume', 'bgm_volume'):
            _require(_is_finite_number(val) and 0.0 <= float(val) <= 1.0, 400, 'invalid',
                     f'prefs.{key} must be between 0.0 and 1.0')
            merged[key] = round(float(val), 3)
        elif key in ('sfx_enabled', 'bgm_enabled', 'show_damage_numbers', 'show_minimap', 'follow_player'):
            _require(type(val) is bool, 400, 'invalid', f'prefs.{key} must be boolean')
            merged[key] = val
        elif key == 'possessed_project_id':
            if val is None or val == '':
                merged[key] = None
            else:
                _require(isinstance(val, str) and PROJECT_ID_RE.fullmatch(val), 400, 'invalid',
                         'prefs.possessed_project_id format is invalid')
                merged[key] = val
    return merged


# ------------------------------------------------------------------ extensible skill registry


def default_skills_path(config_path=None) -> Path:
    """Resolve custom plugin skills JSON path (explicit -> TT_RPG_SKILLS_PATH -> ~/.config/tt/rpg-skills.json)."""
    if config_path is not None:
        p = Path(config_path).expanduser()
        if p.suffix.lower() == '.json':
            return p
        return p / 'rpg-skills.json'
    env_val = os.environ.get('TT_RPG_SKILLS_PATH')
    if env_val:
        return Path(env_val).expanduser()
    return Path.home() / '.config' / 'tt' / 'rpg-skills.json'


def validate_skill_spec(spec) -> tuple[bool, dict | None, list[str]]:
    """Deterministically validate and normalize a declarative Schema v1 skill definition.

    Returns ``(ok, normalized_skill_or_none, errors)``.
    """
    errors: list[str] = []
    if not isinstance(spec, dict):
        return False, None, ['skill spec must be a JSON object']

    extra_top = sorted(set(spec) - _SKILL_TOP_KEYS)
    if extra_top:
        errors.append(f'unsupported top-level keys: {", ".join(extra_top)}')

    skill_id = spec.get('id')
    if not isinstance(skill_id, str) or not SKILL_ID_RE.fullmatch(skill_id):
        errors.append('id must match ^[a-z][a-z0-9_]{1,47}$')

    raw_name = spec.get('name')
    name = None
    try:
        name = _validate_clean_text(raw_name, min_len=1, max_len=48, field='name')
    except RPGError as exc:
        errors.append(exc.payload['message'])

    name_zh = ''
    if 'name_zh' in spec and spec['name_zh'] is not None:
        try:
            name_zh = _validate_clean_text(spec['name_zh'], min_len=0, max_len=48, field='name_zh')
        except RPGError as exc:
            errors.append(exc.payload['message'])

    description = ''
    if 'description' in spec and spec['description'] is not None:
        try:
            description = _validate_clean_text(spec['description'], min_len=0, max_len=200, field='description')
        except RPGError as exc:
            errors.append(exc.payload['message'])

    class_id = spec.get('class_id', 'universal')
    if not isinstance(class_id, str) or (class_id != 'universal' and class_id not in VALID_CLASSES):
        errors.append('class_id must be a valid class or "universal"')

    unlock_level = spec.get('unlock_level', 1)
    if not _is_int(unlock_level) or not (1 <= unlock_level <= MAX_LEVEL):
        errors.append(f'unlock_level must be an integer between 1 and {MAX_LEVEL}')

    slot_hint = spec.get('slot_hint', 'any')
    if not isinstance(slot_hint, str) or slot_hint not in VALID_SLOT_HINTS:
        errors.append('slot_hint must be one of Q, W, E, R, Space, or any')

    cooldown_ms = spec.get('cooldown_ms', 3000)
    if not _is_int(cooldown_ms) or not (200 <= cooldown_ms <= 60000):
        errors.append('cooldown_ms must be an integer between 200 and 60000')

    range_px = spec.get('range_px', 140)
    if not _is_int(range_px) or not (16 <= range_px <= 640):
        errors.append('range_px must be an integer between 16 and 640')

    # Delivery primitive
    raw_delivery = spec.get('delivery')
    delivery_norm = None
    if isinstance(raw_delivery, str):
        if raw_delivery not in VALID_DELIVERY_PRIMITIVES:
            errors.append(f'unknown delivery primitive: {raw_delivery}')
        else:
            delivery_norm = {'type': raw_delivery}
    elif isinstance(raw_delivery, dict):
        d_type = raw_delivery.get('type')
        if not isinstance(d_type, str) or d_type not in VALID_DELIVERY_PRIMITIVES:
            errors.append('delivery.type must be a supported delivery primitive')
        else:
            extra_d = sorted(set(raw_delivery) - {'type'} - set(_DELIVERY_PARAM_BOUNDS))
            if extra_d:
                errors.append(f'unsupported delivery params: {", ".join(extra_d)}')
            else:
                delivery_norm = {'type': d_type}
                for p_name, p_val in raw_delivery.items():
                    if p_name == 'type':
                        continue
                    lo, hi = _DELIVERY_PARAM_BOUNDS[p_name]
                    if p_name in _DELIVERY_INT_PARAMS:
                        if not _is_int(p_val) or not (lo <= p_val <= hi):
                            errors.append(f'delivery.{p_name} must be an integer between {lo} and {hi}')
                        else:
                            delivery_norm[p_name] = p_val
                    elif not _is_finite_number(p_val) or not (lo <= float(p_val) <= hi):
                        errors.append(f'delivery.{p_name} must be between {lo} and {hi}')
                    else:
                        delivery_norm[p_name] = round(float(p_val), 2)
    else:
        errors.append('delivery must be a delivery primitive name or object')

    # Composable effects
    raw_effects = spec.get('effects')
    effects_norm: list[dict] = []
    if not isinstance(raw_effects, list) or not (1 <= len(raw_effects) <= 6):
        errors.append('effects must be a non-empty list of 1 to 6 effects')
    else:
        for idx, eff in enumerate(raw_effects):
            if isinstance(eff, str):
                if eff not in VALID_SKILL_EFFECTS:
                    errors.append(f'effects[{idx}] unknown effect: {eff}')
                else:
                    effects_norm.append({'type': eff, 'power': 1.0})
            elif isinstance(eff, dict):
                e_type = eff.get('type')
                if not isinstance(e_type, str) or e_type not in VALID_SKILL_EFFECTS:
                    errors.append(f'effects[{idx}].type must be a supported effect')
                    continue
                extra_e = sorted(set(eff) - {'type'} - set(_EFFECT_PARAM_BOUNDS))
                if extra_e:
                    errors.append(f'effects[{idx}] unsupported params: {", ".join(extra_e)}')
                    continue
                e_clean = {'type': e_type}
                for p_name, p_val in eff.items():
                    if p_name == 'type':
                        continue
                    lo, hi = _EFFECT_PARAM_BOUNDS[p_name]
                    if p_name in _EFFECT_INT_PARAMS:
                        if not _is_int(p_val) or not (lo <= p_val <= hi):
                            errors.append(f'effects[{idx}].{p_name} must be an integer between {lo} and {hi}')
                        else:
                            e_clean[p_name] = p_val
                    elif not _is_finite_number(p_val) or not (lo <= float(p_val) <= hi):
                        errors.append(f'effects[{idx}].{p_name} must be between {lo} and {hi}')
                    else:
                        e_clean[p_name] = round(float(p_val), 3)
                effects_norm.append(e_clean)
            else:
                errors.append(f'effects[{idx}] must be an effect name or object')

    # Optional VFX preset block
    raw_vfx = spec.get('vfx')
    vfx_norm = {'preset': 'neon_arc', 'color': '#38bdf8', 'hit_stop_ms': 30, 'screen_shake': 2.0}
    if raw_vfx is not None:
        if not isinstance(raw_vfx, dict):
            errors.append('vfx must be an object')
        else:
            extra_v = sorted(set(raw_vfx) - _VFX_KEYS)
            if extra_v:
                errors.append(f'unsupported vfx keys: {", ".join(extra_v)}')
            if 'preset' in raw_vfx:
                p = raw_vfx['preset']
                if not isinstance(p, str) or not VFX_PRESET_RE.fullmatch(p):
                    errors.append('vfx.preset must match ^[a-z][a-z0-9_]{1,31}$')
                else:
                    vfx_norm['preset'] = p
            if 'color' in raw_vfx:
                c = raw_vfx['color']
                if not isinstance(c, str) or not HEX_COLOR_RE.fullmatch(c):
                    errors.append('vfx.color must be a #rrggbb hex color')
                else:
                    vfx_norm['color'] = c.lower()
            if 'hit_stop_ms' in raw_vfx:
                hs = raw_vfx['hit_stop_ms']
                if not _is_int(hs) or not (0 <= hs <= 250):
                    errors.append('vfx.hit_stop_ms must be an integer between 0 and 250')
                else:
                    vfx_norm['hit_stop_ms'] = hs
            if 'screen_shake' in raw_vfx:
                sh = raw_vfx['screen_shake']
                if not _is_finite_number(sh) or not (0.0 <= float(sh) <= 20.0):
                    errors.append('vfx.screen_shake must be between 0 and 20')
                else:
                    vfx_norm['screen_shake'] = round(float(sh), 2)

    if _scan_sensitive(spec):
        errors.append('skill spec contains sensitive data')

    if errors:
        return False, None, errors

    normalized = {
        'id': skill_id,
        'name': name,
        'name_zh': name_zh or name,
        'description': description,
        'class_id': class_id,
        'unlock_level': unlock_level,
        'slot_hint': slot_hint,
        'cooldown_ms': cooldown_ms,
        'range_px': range_px,
        'delivery': delivery_norm,
        'effects': effects_norm,
        'vfx': vfx_norm,
        'source': 'custom',
    }
    return True, normalized, []


def _read_custom_skills(path: Path) -> tuple[list[dict], list[dict]]:
    if not path.exists():
        return [], []
    if not path.is_file():
        return [], [{'index': None, 'skill_id': None, 'code': 'not_a_file', 'errors': ['skills config path is not a regular file']}]
    try:
        raw = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        return [], [{'index': None, 'skill_id': None, 'code': 'parse_error', 'errors': [f'failed to parse skills JSON: {exc}']}]

    if isinstance(raw, list):
        entries = raw
    elif isinstance(raw, dict):
        ver = raw.get('schema_version', SKILL_SCHEMA_VERSION)
        if ver != SKILL_SCHEMA_VERSION:
            return [], [{'index': None, 'skill_id': None, 'code': 'unsupported_version',
                         'errors': [f'unsupported schema_version: {ver}']}]
        entries = raw.get('skills', [])
        if not isinstance(entries, list):
            return [], [{'index': None, 'skill_id': None, 'code': 'invalid_root',
                         'errors': ['skills field must be a JSON array']}]
    else:
        return [], [{'index': None, 'skill_id': None, 'code': 'invalid_root',
                     'errors': ['skills JSON root must be an object or array']}]

    custom: list[dict] = []
    warnings: list[dict] = []
    seen_custom: set[str] = set()
    for idx, entry in enumerate(entries):
        raw_id = entry.get('id') if isinstance(entry, dict) else None
        ok, norm, errs = validate_skill_spec(entry)
        if not ok or norm is None:
            warnings.append({'index': idx, 'skill_id': raw_id, 'code': 'invalid_skill', 'errors': errs})
            continue
        if norm['id'] in BUILTIN_SKILLS_BY_ID:
            warnings.append({
                'index': idx,
                'skill_id': norm['id'],
                'code': 'builtin_collision',
                'errors': [f'custom skill id "{norm["id"]}" conflicts with a built-in skill'],
            })
            continue
        if norm['id'] in seen_custom:
            warnings.append({
                'index': idx,
                'skill_id': norm['id'],
                'code': 'duplicate_id',
                'errors': [f'duplicate custom skill id "{norm["id"]}"'],
            })
            continue
        seen_custom.add(norm['id'])
        custom.append(norm)
    return custom, warnings


def load_skill_catalog(config_path=None) -> dict:
    """Load and merge built-in skills with optional custom plugin JSON without ever crashing."""
    target = default_skills_path(config_path)
    custom, warnings = _read_custom_skills(target)
    builtins = [copy.deepcopy(sk) for sk in BUILTIN_SKILLS]
    merged = builtins + custom
    return {
        'ok': True,
        'schema_version': SKILL_SCHEMA_VERSION,
        'delivery_primitives': list(DELIVERY_PRIMITIVES),
        'effect_types': list(SKILL_EFFECTS),
        'slots': list(LOADOUT_SLOTS),
        'builtin_count': len(builtins),
        'custom_count': len(custom),
        'total_count': len(merged),
        'skills': merged,
        'warnings': warnings,
    }


def _write_json_atomic(target: Path, payload_obj: dict) -> None:
    text = json.dumps(payload_obj, ensure_ascii=False, indent=2) + '\n'
    issues = _scan_sensitive(text)
    if issues:
        raise RPGError(422, 'sensitive', 'Skill payload contains sensitive data', issues=issues)
    parent = target.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w',
            encoding='utf-8',
            dir=str(parent),
            prefix='.rpg-skills-',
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


def save_custom_skill(spec: dict, config_path=None) -> tuple[bool, dict]:
    """Validate and atomically persist a custom skill into ``rpg-skills.json``.

    Returns ``(created, normalized_skill)``.
    """
    issues = _scan_sensitive(spec)
    if issues:
        raise RPGError(422, 'sensitive', 'Skill spec contains sensitive data', issues=issues)

    ok, norm, errors = validate_skill_spec(spec)
    if not ok or norm is None:
        raise RPGError(400, 'invalid_skill', '; '.join(errors), errors=errors)
    if norm['id'] in BUILTIN_SKILLS_BY_ID:
        raise RPGError(409, 'builtin_collision', f'Cannot overwrite built-in skill "{norm["id"]}"')

    target = default_skills_path(config_path)
    with _SKILLS_FILE_LOCK:
        existing, _warnings = _read_custom_skills(target)
        updated = False
        new_list: list[dict] = []
        for item in existing:
            if item['id'] == norm['id']:
                new_list.append(norm)
                updated = True
            else:
                new_list.append(item)
        if not updated:
            new_list.append(norm)
        doc = {
            'schema_version': SKILL_SCHEMA_VERSION,
            'skills': new_list,
        }
        _write_json_atomic(target, doc)
    return (not updated), norm


# ------------------------------------------------------------------ serialization views


def _safe_json_loads(raw: str, fallback):
    try:
        val = json.loads(raw)
        return val if isinstance(val, type(fallback)) else copy.deepcopy(fallback)
    except (TypeError, ValueError):
        return copy.deepcopy(fallback)


def _format_player(row: dict) -> dict:
    cls_id = row['class_id'] if row['class_id'] in CLASSES else 'arcane_gent'
    prog = compute_progression(int(row['xp']))
    rank = get_job_rank(cls_id, prog['level'])
    return {
        'id': row['id'],
        'name': row['name'],
        'class_id': cls_id,
        'class_name': CLASSES[cls_id]['name'],
        'class_name_zh': CLASSES[cls_id]['name_zh'],
        'job_rank': rank['title'],
        'job_rank_zh': rank['title_zh'],
        'job_tier': prog['job_tier'],
        'awakened': prog['awakened'],
        'level': prog['level'],
        'xp': prog['xp'],
        'paragon_level': prog['paragon_level'],
        'xp_in_level': prog['xp_in_level'],
        'xp_for_next_level': prog['xp_for_next_level'],
        'xp_progress': prog['xp_progress'],
        'gold': int(row['gold']),
        'crystals': int(row['crystals']),
        'paperdoll': _safe_json_loads(row['paperdoll_json'], default_paperdoll_for_class(cls_id)),
        'loadout': _safe_json_loads(row['loadout_json'], default_loadout_for_class(cls_id)),
        'unlocked_cosmetics': _safe_json_loads(row['unlocked_cosmetics_json'], list(DEFAULT_STARTER_COSMETICS)),
        'prefs': _safe_json_loads(row['prefs_json'], _default_player_prefs(_now_ts())),
        'updated_at': row['updated_at'],
    }


def _format_adventurer(row: dict) -> dict:
    cls_id = row['class_id'] if row['class_id'] in CLASSES else _class_for_project(row['project_id'])
    prog = compute_progression(int(row['xp']))
    rank = get_job_rank(cls_id, prog['level'])
    return {
        'project_id': row['project_id'],
        'display_name': row['display_name'] or row['project_id'],
        'class_id': cls_id,
        'class_name': CLASSES[cls_id]['name'],
        'class_name_zh': CLASSES[cls_id]['name_zh'],
        'job_rank': rank['title'],
        'job_rank_zh': rank['title_zh'],
        'job_tier': prog['job_tier'],
        'awakened': prog['awakened'],
        'level': prog['level'],
        'xp': prog['xp'],
        'paragon_level': prog['paragon_level'],
        'xp_in_level': prog['xp_in_level'],
        'xp_for_next_level': prog['xp_for_next_level'],
        'xp_progress': prog['xp_progress'],
        'kills_total': int(row['kills_total']),
        'c3_kills': int(row['c3_kills']),
        'streak_count': int(row['streak_count']),
        'gold': int(row['gold']),
        'crystals': int(row['crystals']),
        'paperdoll': _safe_json_loads(row['paperdoll_json'], default_paperdoll_for_class(cls_id, seed=row['project_id'])),
        'loadout': _safe_json_loads(row['loadout_json'], default_loadout_for_class(cls_id)),
        'updated_at': row['updated_at'],
    }


def _load_db_tasks(conn: sqlite3.Connection) -> list[dict]:
    if not _has_table(conn, 'task'):
        return []
    cols = {r[1] for r in conn.execute('PRAGMA table_info(task)').fetchall()}
    want = [
        c for c in (
            'id', 'project', 'title', 'state', 'priority', 'segment', 'wait_for',
            'last_action', 'last_at', 'check_at', 'handoff_ref', 'term_idle', 'runner',
        )
        if c in cols
    ]
    if not want:
        return []
    return _fetch_all(conn, f'SELECT {", ".join(want)} FROM task')


def _is_shipped_task(task: dict) -> bool:
    if task.get('shipped') is True:
        return True
    state = str(task.get('state') or task.get('status') or '').strip().lower()
    return state in ('closed', 'shipped', 'done', 'merged')


def _task_shipped_ts(task: dict) -> float | None:
    for key in ('shipped_at', 'closed_at', 'last_at', 'updated_at'):
        ts = _parse_ts(task.get(key))
        if ts is not None:
            return ts
    return None


def _get_activated_ts(conn: sqlite3.Connection, fallback_now: int) -> float:
    row = _fetch_one(conn, 'SELECT prefs_json FROM rpg_player_profile WHERE id=1')
    if not row:
        return float(fallback_now)
    prefs = _safe_json_loads(row['prefs_json'], {})
    ts = _parse_ts(prefs.get('activated_at_ts'))
    if ts is not None:
        return ts
    ts = _parse_ts(prefs.get('activated_at'))
    return ts if ts is not None else float(fallback_now)


# ------------------------------------------------------------------ XP awarding & sync


def _apply_bonus_pct(base_xp: int, bonus_pct: int) -> int:
    return (base_xp * (100 + bonus_pct) + 50) // 100


def _recompute_adventurer_from_ledger(conn: sqlite3.Connection, project_id: str, iso: str) -> None:
    rows = _fetch_all(
        conn,
        """SELECT xp_delta, gold_delta, crystal_delta, monster_tier, note
           FROM rpg_xp_ledger
           WHERE target_type='adventurer' AND target_id=?""",
        (project_id,),
    )
    total_xp = max(0, sum(int(r['xp_delta']) for r in rows))
    total_gold = max(0, sum(int(r['gold_delta']) for r in rows))
    total_crystals = max(0, sum(int(r['crystal_delta']) for r in rows))
    kills = len(rows)
    c3_kills = sum(1 for r in rows if (r['monster_tier'] or 0) >= 6)
    prog = compute_progression(total_xp)
    conn.execute(
        """UPDATE rpg_adventurers
           SET level=?, xp=?, paragon_level=?, gold=?, crystals=?,
               kills_total=?, c3_kills=?, streak_count=?, updated_at=?
           WHERE project_id=?""",
        (
            prog['level'], prog['xp'], prog['paragon_level'],
            total_gold, total_crystals, kills, c3_kills, kills, iso, project_id,
        ),
    )


def _recompute_player_from_ledger(conn: sqlite3.Connection, iso: str) -> None:
    rows = _fetch_all(
        conn,
        """SELECT xp_delta, gold_delta, crystal_delta, monster_species, monster_tier
           FROM rpg_xp_ledger
           WHERE target_type='player' AND target_id='player'""",
    )
    total_xp = max(0, sum(int(r['xp_delta']) for r in rows))
    total_gold = max(0, sum(int(r['gold_delta']) for r in rows))
    total_crystals = max(0, sum(int(r['crystal_delta']) for r in rows))
    prog = compute_progression(total_xp)
    wild_mimic = any(r['monster_species'] == 'wild_mimic' for r in rows)
    t8_kill = any((r['monster_tier'] or 0) >= 8 for r in rows)
    cos = _unlock_cosmetics_for_state(
        list(DEFAULT_STARTER_COSMETICS),
        prog['level'],
        wild_mimic_killed=wild_mimic,
        t8_killed=t8_kill,
    )
    conn.execute(
        """UPDATE rpg_player_profile
           SET level=?, xp=?, paragon_level=?, gold=?, crystals=?,
               unlocked_cosmetics_json=?, updated_at=?
           WHERE id=1""",
        (
            prog['level'], prog['xp'], prog['paragon_level'],
            total_gold, total_crystals, json.dumps(cos, ensure_ascii=False), iso,
        ),
    )


def sync_shipped_tasks_xp(
    conn: sqlite3.Connection,
    tasks: list[dict] | None = None,
    *,
    include_historical: bool = False,
    now: int | None = None,
) -> dict:
    """Idempotently award Ship XP for shipped tasks.

    When ``include_historical=False`` (default), only tasks shipped at or after
    ``rpg_player_profile.prefs_json['activated_at']`` are credited so projects
    begin fresh at Lv.1. Passing ``include_historical=True`` credits all
    historically shipped tasks using ``source_key = f"ship:{task_id}"``.
    """
    ts = _now_ts(now)
    iso = _iso_utc(ts)
    ensure_rpg_schema(conn, now=ts)

    task_list = list(tasks) if tasks is not None else _load_db_tasks(conn)
    activated_ts = _get_activated_ts(conn, ts)

    awarded: list[dict] = []
    skipped_existing = 0
    skipped_pre_activation = 0
    total_xp_awarded = 0
    total_gold_awarded = 0
    total_crystals_awarded = 0
    touched_projects: set[str] = set()
    touched_player = False

    with _write_tx(conn):
        for task in task_list:
            if not isinstance(task, dict) or not _is_shipped_task(task):
                continue
            task_id = str(task.get('id') or '').strip()
            project_id = str(task.get('project') or task.get('project_id') or '').strip()
            if not task_id or not project_id:
                continue

            source_key = f'ship:{task_id}'
            if conn.execute('SELECT 1 FROM rpg_xp_ledger WHERE source_key=?', (source_key,)).fetchone():
                skipped_existing += 1
                continue

            task_ts = _task_shipped_ts(task)
            is_historical = task_ts is not None and task_ts < activated_ts
            if is_historical and not include_historical:
                skipped_pre_activation += 1
                continue

            monster = classify_task_monster(task, now=ts)
            assist = _fetch_one(conn, 'SELECT * FROM rpg_assist_marks WHERE task_id=?', (task_id,))
            assisted = assist is not None
            bonus_pct = int(assist['bonus_pct']) if assisted else 0

            base_xp = int(monster['xp_reward'])
            xp_delta = _apply_bonus_pct(base_xp, bonus_pct) if assisted else base_xp
            gold_delta = int(monster['gold_reward'])
            crystal_delta = int(monster['crystal_reward'])

            tag = 'historical_sync' if is_historical else 'ship_live'
            note = f'{tag}:assist+{bonus_pct}%' if assisted else tag

            _ensure_adventurer_row(conn, project_id, iso)
            cur = conn.execute(
                """INSERT OR IGNORE INTO rpg_xp_ledger(
                    source_key, target_type, target_id, xp_delta, gold_delta, crystal_delta,
                    monster_species, monster_tier, note, created_at
                ) VALUES (?, 'adventurer', ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    source_key, project_id, xp_delta, gold_delta, crystal_delta,
                    monster['species_id'], monster['tier'], note, iso,
                ),
            )
            if cur.rowcount == 0:
                skipped_existing += 1
                continue

            touched_projects.add(project_id)

            # Award Guild Master assist bonus share when the player assisted this PR.
            if assisted:
                player_key = f'assist:{task_id}'
                player_xp = max(5, xp_delta - base_xp)
                player_crystals = max(1, crystal_delta // 2)
                p_cur = conn.execute(
                    """INSERT OR IGNORE INTO rpg_xp_ledger(
                        source_key, target_type, target_id, xp_delta, gold_delta, crystal_delta,
                        monster_species, monster_tier, note, created_at
                    ) VALUES (?, 'player', 'player', ?, 0, ?, ?, ?, ?, ?)""",
                    (
                        player_key, player_xp, player_crystals,
                        monster['species_id'], monster['tier'], note, iso,
                    ),
                )
                if p_cur.rowcount > 0:
                    touched_player = True

            # Update bestiary kill & assist counters.
            sp_id = monster['species_id']
            sp_tier = int(monster['tier'])
            assist_inc = 1 if assisted else 0
            conn.execute(
                """INSERT INTO rpg_bestiary_kills(
                    species_id, tier, kill_count, assisted_count, first_killed_at, last_killed_at
                ) VALUES (?, ?, 1, ?, ?, ?)
                ON CONFLICT(species_id) DO UPDATE SET
                    kill_count = kill_count + 1,
                    assisted_count = assisted_count + excluded.assisted_count,
                    first_killed_at = COALESCE(rpg_bestiary_kills.first_killed_at, excluded.first_killed_at),
                    last_killed_at = excluded.last_killed_at""",
                (sp_id, sp_tier, assist_inc, iso, iso),
            )

            total_xp_awarded += xp_delta
            total_gold_awarded += gold_delta
            total_crystals_awarded += crystal_delta
            awarded.append({
                'task_id': task_id,
                'project_id': project_id,
                'source_key': source_key,
                'species_id': sp_id,
                'tier': sp_tier,
                'base_xp': base_xp,
                'xp_delta': xp_delta,
                'gold_delta': gold_delta,
                'crystal_delta': crystal_delta,
                'assisted': assisted,
                'bonus_pct': bonus_pct,
                'historical': is_historical,
            })

        for pid in sorted(touched_projects):
            _recompute_adventurer_from_ledger(conn, pid, iso)
        if touched_player:
            _recompute_player_from_ledger(conn, iso)

        if include_historical:
            prof = _fetch_one(conn, 'SELECT prefs_json FROM rpg_player_profile WHERE id=1')
            prefs = _safe_json_loads(prof['prefs_json'], _default_player_prefs(ts)) if prof else _default_player_prefs(ts)
            prefs['historical_synced'] = True
            prefs['historical_synced_at'] = iso
            conn.execute(
                'UPDATE rpg_player_profile SET prefs_json=?, updated_at=? WHERE id=1',
                (json.dumps(prefs, ensure_ascii=False), iso),
            )

    return {
        'ok': True,
        'include_historical': bool(include_historical),
        'awarded_count': len(awarded),
        'skipped_existing': skipped_existing,
        'skipped_pre_activation': skipped_pre_activation,
        'total_xp_awarded': total_xp_awarded,
        'total_gold_awarded': total_gold_awarded,
        'total_crystals_awarded': total_crystals_awarded,
        'awarded': awarded,
    }


def reset_history_sync(conn: sqlite3.Connection, *, now: int | None = None) -> dict:
    """Cleanly revert historical-only ledger entries without disturbing post-activation or wild progress."""
    ts = _now_ts(now)
    iso = _iso_utc(ts)
    ensure_rpg_schema(conn, now=ts)

    with _write_tx(conn):
        hist_rows = _fetch_all(
            conn,
            "SELECT * FROM rpg_xp_ledger WHERE note LIKE 'historical_sync%'",
        )
        if not hist_rows:
            prof = _fetch_one(conn, 'SELECT prefs_json FROM rpg_player_profile WHERE id=1')
            prefs = _safe_json_loads(prof['prefs_json'], _default_player_prefs(ts)) if prof else _default_player_prefs(ts)
            prefs['historical_synced'] = False
            prefs.pop('historical_synced_at', None)
            conn.execute(
                'UPDATE rpg_player_profile SET prefs_json=?, updated_at=? WHERE id=1',
                (json.dumps(prefs, ensure_ascii=False), iso),
            )
            return {
                'ok': True,
                'reverted_count': 0,
                'reverted_tasks': 0,
                'xp_reverted': 0,
                'gold_reverted': 0,
                'crystals_reverted': 0,
            }

        touched_projects = set()
        touched_player = False
        species_dec: dict[str, list[int]] = {}
        xp_reverted = 0
        gold_reverted = 0
        crystals_reverted = 0
        reverted_tasks = 0

        for row in hist_rows:
            xp_reverted += int(row['xp_delta'])
            gold_reverted += int(row['gold_delta'])
            crystals_reverted += int(row['crystal_delta'])
            if row['target_type'] == 'adventurer':
                touched_projects.add(row['target_id'])
                reverted_tasks += 1
                sp = row['monster_species']
                if sp:
                    entry = species_dec.setdefault(sp, [0, 0])
                    entry[0] += 1
                    if ':assist+' in (row['note'] or ''):
                        entry[1] += 1
            elif row['target_type'] == 'player':
                touched_player = True

        conn.execute("DELETE FROM rpg_xp_ledger WHERE note LIKE 'historical_sync%'")

        for pid in sorted(touched_projects):
            _recompute_adventurer_from_ledger(conn, pid, iso)
        if touched_player:
            _recompute_player_from_ledger(conn, iso)

        for sp_id, (k_dec, a_dec) in species_dec.items():
            row = _fetch_one(conn, 'SELECT * FROM rpg_bestiary_kills WHERE species_id=?', (sp_id,))
            if not row:
                continue
            new_kills = max(0, int(row['kill_count']) - k_dec)
            new_assists = max(0, int(row['assisted_count']) - a_dec)
            if new_kills == 0 and new_assists == 0:
                conn.execute('DELETE FROM rpg_bestiary_kills WHERE species_id=?', (sp_id,))
            else:
                conn.execute(
                    'UPDATE rpg_bestiary_kills SET kill_count=?, assisted_count=? WHERE species_id=?',
                    (new_kills, new_assists, sp_id),
                )

        prof = _fetch_one(conn, 'SELECT prefs_json FROM rpg_player_profile WHERE id=1')
        prefs = _safe_json_loads(prof['prefs_json'], _default_player_prefs(ts)) if prof else _default_player_prefs(ts)
        prefs['historical_synced'] = False
        prefs.pop('historical_synced_at', None)
        conn.execute(
            'UPDATE rpg_player_profile SET prefs_json=?, updated_at=? WHERE id=1',
            (json.dumps(prefs, ensure_ascii=False), iso),
        )

    return {
        'ok': True,
        'reverted_count': len(hist_rows),
        'reverted_tasks': reverted_tasks,
        'xp_reverted': xp_reverted,
        'gold_reverted': gold_reverted,
        'crystals_reverted': crystals_reverted,
    }


def record_wild_kill(
    conn: sqlite3.Connection,
    species_id: str,
    tier: int | None = None,
    combo: int = 1,
    *,
    now: int | None = None,
) -> dict:
    """Award player XP/crystals/gold and update bestiary for a wild/mimic kill.

    Strictly separate from real PR state (never touches ``task`` or ``event``).
    """
    _require(isinstance(species_id, str) and species_id in MONSTER_SPECIES,
             400, 'invalid_species', f'unknown species_id: {species_id}')
    sp = MONSTER_SPECIES[species_id]
    use_tier = sp['tier'] if tier is None else tier
    _require(_is_int(use_tier) and 1 <= use_tier <= 8, 400, 'invalid_tier', 'tier must be an integer 1..8')
    _require(_is_int(combo) and 1 <= combo <= 99, 400, 'invalid_combo', 'combo must be an integer 1..99')

    ts = _now_ts(now)
    iso = _iso_utc(ts)
    ensure_rpg_schema(conn, now=ts)

    combo_mult = 1.0 + min(combo - 1, 20) * 0.02
    is_mimic = species_id == 'wild_mimic'
    xp_delta = max(5, int(round(TIER_XP_REWARDS[use_tier] * 0.5 * combo_mult)))
    gold_delta = max(4, int(round(TIER_GOLD_REWARDS[use_tier] * (1.5 if is_mimic else 0.6) * combo_mult)))
    crystal_delta = max(1, int(round(TIER_CRYSTAL_REWARDS[use_tier] * (2.0 if is_mimic else 0.75) * combo_mult)))
    source_key = f'wild:{ts}:{uuid.uuid4().hex[:12]}'

    with _write_tx(conn):
        conn.execute(
            """INSERT INTO rpg_xp_ledger(
                source_key, target_type, target_id, xp_delta, gold_delta, crystal_delta,
                monster_species, monster_tier, note, created_at
            ) VALUES (?, 'player', 'player', ?, ?, ?, ?, ?, ?, ?)""",
            (
                source_key, xp_delta, gold_delta, crystal_delta,
                species_id, use_tier, f'wild_kill:combo={combo}', iso,
            ),
        )

        prof = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
        new_xp = int(prof['xp']) + xp_delta
        new_gold = int(prof['gold']) + gold_delta
        new_crystals = int(prof['crystals']) + crystal_delta
        prog = compute_progression(new_xp)
        cur_cos = _safe_json_loads(prof['unlocked_cosmetics_json'], list(DEFAULT_STARTER_COSMETICS))
        new_cos = _unlock_cosmetics_for_state(
            cur_cos,
            prog['level'],
            wild_mimic_killed=is_mimic,
            t8_killed=(use_tier >= 8),
        )
        conn.execute(
            """UPDATE rpg_player_profile
               SET level=?, xp=?, paragon_level=?, gold=?, crystals=?,
                   unlocked_cosmetics_json=?, updated_at=?
               WHERE id=1""",
            (
                prog['level'], prog['xp'], prog['paragon_level'],
                new_gold, new_crystals, json.dumps(new_cos, ensure_ascii=False), iso,
            ),
        )

        conn.execute(
            """INSERT INTO rpg_bestiary_kills(
                species_id, tier, kill_count, assisted_count, first_killed_at, last_killed_at
            ) VALUES (?, ?, 1, 0, ?, ?)
            ON CONFLICT(species_id) DO UPDATE SET
                kill_count = kill_count + 1,
                first_killed_at = COALESCE(rpg_bestiary_kills.first_killed_at, excluded.first_killed_at),
                last_killed_at = excluded.last_killed_at""",
            (species_id, use_tier, iso, iso),
        )

        updated_prof = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
        bestiary_row = _fetch_one(conn, 'SELECT * FROM rpg_bestiary_kills WHERE species_id=?', (species_id,))

    return {
        'ok': True,
        'source_key': source_key,
        'reward': {
            'species_id': species_id,
            'tier': use_tier,
            'combo': combo,
            'xp_delta': xp_delta,
            'gold_delta': gold_delta,
            'crystal_delta': crystal_delta,
        },
        'player': _format_player(updated_prof),
        'bestiary_entry': {
            'species_id': species_id,
            'tier': int(bestiary_row['tier']),
            'kill_count': int(bestiary_row['kill_count']),
            'assisted_count': int(bestiary_row['assisted_count']),
            'first_killed_at': bestiary_row['first_killed_at'],
            'last_killed_at': bestiary_row['last_killed_at'],
        },
    }


def record_pr_assist(
    conn: sqlite3.Connection,
    task_id: str,
    combo_peak: int = 1,
    shield_broken: bool = False,
    *,
    now: int | None = None,
) -> dict:
    """Record a player shield-break / combo assist mark on a real PR monster.

    Never modifies real ``tt`` task status or any non-RPG table.
    """
    _require(
        isinstance(task_id, str)
        and TASK_ID_RE.fullmatch(task_id)
        and not task_id.startswith('/')
        and '..' not in task_id,
        400, 'invalid_task_id', 'task_id format is invalid',
    )
    if _scan_sensitive(task_id):
        raise RPGError(422, 'sensitive', 'task_id contains sensitive data')
    _require(_is_int(combo_peak) and 0 <= combo_peak <= 999,
             400, 'invalid_combo', 'combo_peak must be an integer 0..999')
    if isinstance(shield_broken, bool):
        sb = 1 if shield_broken else 0
    elif _is_int(shield_broken) and shield_broken in (0, 1):
        sb = shield_broken
    else:
        raise RPGError(400, 'invalid_shield_broken', 'shield_broken must be boolean or 0/1')

    ts = _now_ts(now)
    iso = _iso_utc(ts)
    ensure_rpg_schema(conn, now=ts)

    with _write_tx(conn):
        conn.execute(
            """INSERT INTO rpg_assist_marks(task_id, combo_peak, shield_broken, bonus_pct, marked_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(task_id) DO UPDATE SET
                   combo_peak = MAX(rpg_assist_marks.combo_peak, excluded.combo_peak),
                   shield_broken = MAX(rpg_assist_marks.shield_broken, excluded.shield_broken),
                   marked_at = excluded.marked_at""",
            (task_id, combo_peak, sb, DEFAULT_ASSIST_BONUS_PCT, iso),
        )
        row = _fetch_one(conn, 'SELECT * FROM rpg_assist_marks WHERE task_id=?', (task_id,))

    return {
        'ok': True,
        'assist': {
            'task_id': row['task_id'],
            'combo_peak': int(row['combo_peak']),
            'shield_broken': bool(row['shield_broken']),
            'bonus_pct': int(row['bonus_pct']),
            'marked_at': row['marked_at'],
        },
    }


# ------------------------------------------------------------------ query & state builders


def _normalize_query(query) -> dict[str, str]:
    if query is None:
        return {}
    if isinstance(query, str):
        pairs = parse_qsl(query, keep_blank_values=True)
        out = {}
        for k, v in pairs:
            if k in out:
                raise RPGError(400, 'invalid', f'duplicate query parameter: {k}')
            out[k] = v
        return out
    if isinstance(query, dict):
        out = {}
        for k, v in query.items():
            if isinstance(v, (list, tuple)):
                _require(len(v) == 1, 400, 'invalid', f'duplicate query parameter: {k}')
                out[str(k)] = str(v[0])
            else:
                out[str(k)] = '' if v is None else str(v)
        return out
    raise RPGError(400, 'invalid', 'query must be a mapping or query string')


def _parse_bounded_int(raw: str | None, default: int, lo: int, hi: int, name: str) -> int:
    if raw is None or raw == '':
        return default
    try:
        val = int(raw)
    except ValueError:
        raise RPGError(400, 'invalid', f'{name} must be an integer')
    _require(lo <= val <= hi, 400, 'invalid', f'{name} must be between {lo} and {hi}')
    return val


def _ensure_readable_schema(conn: sqlite3.Connection, now_ts: int) -> bool:
    """Return True if RPG tables exist (creating them if writable), False if read-only and absent."""
    if _all_rpg_tables_exist(conn):
        if _fetch_one(conn, 'SELECT 1 FROM rpg_player_profile WHERE id=1') is not None:
            return True
    try:
        ensure_rpg_schema(conn, now=now_ts)
        return True
    except sqlite3.OperationalError as exc:
        if 'readonly' in str(exc).lower():
            return _all_rpg_tables_exist(conn)
        raise


def _build_bestiary(conn: sqlite3.Connection, has_tables: bool) -> dict:
    rows_by_id = {}
    if has_tables:
        for r in _fetch_all(conn, 'SELECT * FROM rpg_bestiary_kills'):
            rows_by_id[r['species_id']] = r

    species_views = []
    discovered = 0
    total_kills = 0
    total_assists = 0
    for sp in MONSTER_SPECIES_LIST:
        row = rows_by_id.get(sp['id'])
        kc = int(row['kill_count']) if row else 0
        ac = int(row['assisted_count']) if row else 0
        if kc > 0:
            discovered += 1
        total_kills += kc
        total_assists += ac
        tier = sp['tier']
        species_views.append({
            'species_id': sp['id'],
            'name': sp['name'],
            'name_zh': sp['name_zh'],
            'tier': tier,
            'habitat': sp['habitat'],
            'wild_only': sp['wild_only'],
            'radius': TIER_RADIUS[tier],
            'xp_reward': TIER_XP_REWARDS[tier],
            'gold_reward': TIER_GOLD_REWARDS[tier],
            'crystal_reward': TIER_CRYSTAL_REWARDS[tier],
            'kill_count': kc,
            'assisted_count': ac,
            'discovered': kc > 0,
            'first_killed_at': row['first_killed_at'] if row else None,
            'last_killed_at': row['last_killed_at'] if row else None,
        })

    return {
        'ok': True,
        'total_species': len(species_views),
        'discovered_count': discovered,
        'total_kills': total_kills,
        'total_assists': total_assists,
        'species': species_views,
    }


def _build_leaderboard(conn: sqlite3.Connection, has_tables: bool, limit: int = 20, ledger_limit: int = 30) -> dict:
    if not has_tables:
        return {
            'ok': True,
            'adventurers': [],
            'recent_ledger': [],
            'total_adventurers': 0,
        }
    rows = _fetch_all(
        conn,
        """SELECT * FROM rpg_adventurers
           ORDER BY paragon_level DESC, level DESC, xp DESC, kills_total DESC, project_id ASC
           LIMIT ?""",
        (limit,),
    )
    total = conn.execute('SELECT COUNT(*) FROM rpg_adventurers').fetchone()[0]
    ranked = []
    for idx, row in enumerate(rows, 1):
        view = _format_adventurer(row)
        view['rank'] = idx
        ranked.append(view)
    ledger = _fetch_all(
        conn,
        """SELECT source_key, target_type, target_id, xp_delta, gold_delta, crystal_delta,
                  monster_species, monster_tier, note, created_at
           FROM rpg_xp_ledger
           ORDER BY rowid DESC
           LIMIT ?""",
        (ledger_limit,),
    )
    return {
        'ok': True,
        'total_adventurers': int(total),
        'adventurers': ranked,
        'recent_ledger': ledger,
    }


def _class_catalog_view() -> list[dict]:
    out = []
    for cid in CLASS_ORDER:
        c = CLASSES[cid]
        out.append({
            'id': c['id'],
            'name': c['name'],
            'name_zh': c['name_zh'],
            'archetype': c['archetype'],
            'weapon_style': c['weapon_style'],
            'accent_color': c['accent_color'],
            'ranks': [dict(r) for r in c['ranks']],
        })
    return out


def _build_state(conn: sqlite3.Connection, *, tasks: list[dict] | None = None, now: int | None = None) -> dict:
    ts = _now_ts(now)
    has_tables = _ensure_readable_schema(conn, ts)

    if has_tables:
        prof_row = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
    else:
        prof_row = None

    if prof_row is not None:
        player = _format_player(prof_row)
    else:
        default_cls = 'arcane_gent'
        player = _format_player({
            'id': 1,
            'name': 'Guild Master',
            'class_id': default_cls,
            'level': 1,
            'xp': 0,
            'paragon_level': 0,
            'gold': 0,
            'crystals': 0,
            'paperdoll_json': json.dumps(default_paperdoll_for_class(default_cls)),
            'loadout_json': json.dumps(default_loadout_for_class(default_cls)),
            'unlocked_cosmetics_json': json.dumps(list(DEFAULT_STARTER_COSMETICS)),
            'prefs_json': json.dumps(_default_player_prefs(ts)),
            'updated_at': _iso_utc(ts),
        })

    adv_rows = (
        _fetch_all(
            conn,
            'SELECT * FROM rpg_adventurers ORDER BY paragon_level DESC, level DESC, xp DESC, project_id ASC',
        )
        if has_tables
        else []
    )
    adventurers = [_format_adventurer(r) for r in adv_rows]
    seen_projects = {a['project_id'] for a in adventurers}

    assist_rows = _fetch_all(conn, 'SELECT * FROM rpg_assist_marks ORDER BY marked_at DESC') if has_tables else []
    assist_marks = {
        r['task_id']: {
            'task_id': r['task_id'],
            'combo_peak': int(r['combo_peak']),
            'shield_broken': bool(r['shield_broken']),
            'bonus_pct': int(r['bonus_pct']),
            'marked_at': r['marked_at'],
        }
        for r in assist_rows
    }

    bestiary = _build_bestiary(conn, has_tables)
    leaderboard = _build_leaderboard(conn, has_tables, limit=20, ledger_limit=20)

    task_list = list(tasks) if tasks is not None else _load_db_tasks(conn)
    for task in task_list:
        if not isinstance(task, dict):
            continue
        pid = str(task.get('project') or task.get('project_id') or '').strip()
        if pid and pid not in seen_projects and PROJECT_ID_RE.fullmatch(pid):
            seen_projects.add(pid)
            cls_id = _class_for_project(pid)
            adventurers.append(_format_adventurer({
                'project_id': pid,
                'display_name': pid,
                'class_id': cls_id,
                'level': 1,
                'xp': 0,
                'paragon_level': 0,
                'paperdoll_json': json.dumps(default_paperdoll_for_class(cls_id, seed=pid)),
                'loadout_json': json.dumps(default_loadout_for_class(cls_id)),
                'kills_total': 0,
                'c3_kills': 0,
                'streak_count': 0,
                'gold': 0,
                'crystals': 0,
                'updated_at': _iso_utc(ts),
            }))
    activated_ts = _parse_ts(player['prefs'].get('activated_at_ts')) or _parse_ts(player['prefs'].get('activated_at')) or float(ts)
    credited_keys = set()
    if has_tables:
        credited_keys = {
            r[0]
            for r in conn.execute("SELECT source_key FROM rpg_xp_ledger WHERE source_key LIKE 'ship:%'").fetchall()
        }

    active_monsters = []
    pending_historical = 0
    for task in task_list:
        if not isinstance(task, dict):
            continue
        tid = str(task.get('id') or '').strip()
        if not tid:
            continue
        if _is_shipped_task(task):
            t_ts = _task_shipped_ts(task)
            if f'ship:{tid}' not in credited_keys and t_ts is not None and t_ts < activated_ts:
                pending_historical += 1
        else:
            m = classify_task_monster(task, now=ts)
            m['task_id'] = tid
            m['project_id'] = str(task.get('project') or task.get('project_id') or '')
            m['assisted'] = tid in assist_marks
            active_monsters.append(m)

    world_summary = {
        'total_adventurers': len(adventurers),
        'total_kills': bestiary['total_kills'],
        'total_c3_kills': sum(a['c3_kills'] for a in adventurers),
        'bestiary_discovered': bestiary['discovered_count'],
        'bestiary_total': bestiary['total_species'],
        'active_assist_marks': len(assist_marks),
        'active_monster_count': len(active_monsters),
        'active_monsters': active_monsters,
        'historical_synced': bool(player['prefs'].get('historical_synced', False)),
        'pending_historical_ships': pending_historical,
    }

    return {
        'ok': True,
        'schema_version': SCHEMA_VERSION,
        'player': player,
        'adventurers': adventurers,
        'bestiary': bestiary,
        'leaderboard': leaderboard['adventurers'],
        'recent_ledger': leaderboard['recent_ledger'],
        'assist_marks': assist_marks,
        'prefs': player['prefs'],
        'classes': _class_catalog_view(),
        'world_summary': world_summary,
    }


# ------------------------------------------------------------------ HTTP-agnostic route handlers


def handle_rpg_get(
    path: str,
    query,
    conn: sqlite3.Connection,
    *,
    tasks: list[dict] | None = None,
    config_dir=None,
    now: int | None = None,
) -> tuple[int, dict]:
    """HTTP-agnostic GET dispatcher for ``/api/rpg/*`` routes."""
    try:
        q = _normalize_query(query)
        clean_path = (path or '').rstrip('/')

        if clean_path == '/api/rpg/state':
            _require(not q, 400, 'invalid', 'unexpected query parameters')
            return 200, _build_state(conn, tasks=tasks, now=now)

        if clean_path == '/api/rpg/skills':
            extra = sorted(set(q) - {'class_id', 'delivery'})
            _require(not extra, 400, 'invalid', f'unsupported query parameters: {", ".join(extra)}')
            cat = load_skill_catalog(config_dir)
            skills = cat['skills']
            if 'class_id' in q and q['class_id']:
                cid = q['class_id']
                _require(cid == 'universal' or cid in VALID_CLASSES, 400, 'invalid', 'invalid class_id filter')
                skills = [s for s in skills if s['class_id'] == cid]
            if 'delivery' in q and q['delivery']:
                d = q['delivery']
                _require(d in VALID_DELIVERY_PRIMITIVES, 400, 'invalid', 'invalid delivery filter')
                skills = [s for s in skills if s['delivery']['type'] == d]
            cat['skills'] = skills
            cat['filtered_count'] = len(skills)
            return 200, cat

        if clean_path == '/api/rpg/leaderboard':
            extra = sorted(set(q) - {'limit', 'ledger_limit'})
            _require(not extra, 400, 'invalid', f'unsupported query parameters: {", ".join(extra)}')
            limit = _parse_bounded_int(q.get('limit'), 20, 1, 100, 'limit')
            ledger_limit = _parse_bounded_int(q.get('ledger_limit'), 30, 1, 100, 'ledger_limit')
            has_tables = _ensure_readable_schema(conn, _now_ts(now))
            return 200, _build_leaderboard(conn, has_tables, limit=limit, ledger_limit=ledger_limit)

        if clean_path == '/api/rpg/bestiary':
            _require(not q, 400, 'invalid', 'unexpected query parameters')
            has_tables = _ensure_readable_schema(conn, _now_ts(now))
            return 200, _build_bestiary(conn, has_tables)

        return 404, {'ok': False, 'code': 'not_found', 'message': f'Unknown RPG route: {path}'}
    except RPGError as exc:
        return exc.status, exc.payload
    except store_module.Error as exc:
        return exc.status, dict(ok=False, **exc.payload)


def handle_rpg_post(
    path: str,
    payload,
    conn: sqlite3.Connection,
    *,
    tasks: list[dict] | None = None,
    config_dir=None,
    now: int | None = None,
) -> tuple[int, dict]:
    """HTTP-agnostic POST dispatcher for ``/api/rpg/*`` routes."""
    try:
        _require(isinstance(payload, dict), 400, 'invalid', 'request body must be a JSON object')
        issues = _scan_sensitive(payload)
        if issues:
            raise RPGError(422, 'sensitive', 'Request contains sensitive data', issues=issues)

        clean_path = (path or '').rstrip('/')
        ts = _now_ts(now)
        iso = _iso_utc(ts)

        if clean_path == '/api/rpg/player':
            allowed = frozenset({'name', 'class_id', 'paperdoll', 'loadout', 'prefs'})
            extra = sorted(set(payload) - allowed)
            _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
            ensure_rpg_schema(conn, now=ts)

            with _write_tx(conn):
                row = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
                name = row['name']
                cls_id = row['class_id']
                doll = _safe_json_loads(row['paperdoll_json'], default_paperdoll_for_class(cls_id))
                loadout = _safe_json_loads(row['loadout_json'], default_loadout_for_class(cls_id))
                prefs = _safe_json_loads(row['prefs_json'], _default_player_prefs(ts))

                if 'name' in payload:
                    name = _validate_clean_text(payload['name'], min_len=1, max_len=32, field='name')
                if 'class_id' in payload:
                    new_cls = payload['class_id']
                    _require(isinstance(new_cls, str) and new_cls in VALID_CLASSES,
                             400, 'invalid_class', 'unsupported class_id')
                    cls_id = new_cls
                if 'paperdoll' in payload:
                    doll = _validate_paperdoll_patch(payload['paperdoll'], base=doll)
                if 'loadout' in payload:
                    valid_ids = {s['id'] for s in load_skill_catalog(config_dir)['skills']}
                    loadout = _validate_loadout_patch(payload['loadout'], valid_ids, base=loadout)
                if 'prefs' in payload:
                    prefs = _validate_prefs_patch(payload['prefs'], prefs)

                conn.execute(
                    """UPDATE rpg_player_profile
                       SET name=?, class_id=?, paperdoll_json=?, loadout_json=?, prefs_json=?, updated_at=?
                       WHERE id=1""",
                    (
                        name, cls_id,
                        json.dumps(doll, ensure_ascii=False),
                        json.dumps(loadout, ensure_ascii=False),
                        json.dumps(prefs, ensure_ascii=False),
                        iso,
                    ),
                )
                updated = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
            return 200, {'ok': True, 'player': _format_player(updated)}

        if clean_path == '/api/rpg/adventurer':
            allowed = frozenset({'project_id', 'display_name', 'class_id', 'paperdoll', 'loadout'})
            extra = sorted(set(payload) - allowed)
            _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
            project_id = payload.get('project_id')
            _require(isinstance(project_id, str) and PROJECT_ID_RE.fullmatch(project_id),
                     400, 'invalid_project_id', 'project_id must match ^[A-Za-z0-9_-]{1,64}$')
            ensure_rpg_schema(conn, now=ts)

            with _write_tx(conn):
                row = _ensure_adventurer_row(conn, project_id, iso)
                display_name = row['display_name'] or project_id
                cls_id = row['class_id']
                doll = _safe_json_loads(row['paperdoll_json'], default_paperdoll_for_class(cls_id, seed=project_id))
                loadout = _safe_json_loads(row['loadout_json'], default_loadout_for_class(cls_id))

                if 'display_name' in payload:
                    display_name = _validate_clean_text(payload['display_name'], min_len=1, max_len=48, field='display_name')
                if 'class_id' in payload:
                    new_cls = payload['class_id']
                    _require(isinstance(new_cls, str) and new_cls in VALID_CLASSES,
                             400, 'invalid_class', 'unsupported class_id')
                    cls_id = new_cls
                if 'paperdoll' in payload:
                    doll = _validate_paperdoll_patch(payload['paperdoll'], base=doll)
                if 'loadout' in payload:
                    valid_ids = {s['id'] for s in load_skill_catalog(config_dir)['skills']}
                    loadout = _validate_loadout_patch(payload['loadout'], valid_ids, base=loadout)

                conn.execute(
                    """UPDATE rpg_adventurers
                       SET display_name=?, class_id=?, paperdoll_json=?, loadout_json=?, updated_at=?
                       WHERE project_id=?""",
                    (
                        display_name, cls_id,
                        json.dumps(doll, ensure_ascii=False),
                        json.dumps(loadout, ensure_ascii=False),
                        iso, project_id,
                    ),
                )
                updated = _fetch_one(conn, 'SELECT * FROM rpg_adventurers WHERE project_id=?', (project_id,))
            return 200, {'ok': True, 'adventurer': _format_adventurer(updated)}

        if clean_path == '/api/rpg/assist':
            allowed = frozenset({'task_id', 'combo_peak', 'shield_broken'})
            extra = sorted(set(payload) - allowed)
            _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
            _require('task_id' in payload, 400, 'missing_task_id', 'task_id is required')
            res = record_pr_assist(
                conn,
                payload['task_id'],
                combo_peak=payload.get('combo_peak', 1),
                shield_broken=payload.get('shield_broken', False),
                now=ts,
            )
            return 200, res

        if clean_path == '/api/rpg/wild-kill':
            allowed = frozenset({'species_id', 'tier', 'combo'})
            extra = sorted(set(payload) - allowed)
            _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
            _require('species_id' in payload, 400, 'missing_species_id', 'species_id is required')
            res = record_wild_kill(
                conn,
                payload['species_id'],
                tier=payload.get('tier'),
                combo=payload.get('combo', 1),
                now=ts,
            )
            return 200, res

        if clean_path == '/api/rpg/sync-history':
            allowed = frozenset({'include_historical'})
            extra = sorted(set(payload) - allowed)
            _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
            inc = payload.get('include_historical', True)
            _require(type(inc) is bool, 400, 'invalid', 'include_historical must be boolean')
            res = sync_shipped_tasks_xp(conn, tasks, include_historical=inc, now=ts)
            return 200, res

        if clean_path == '/api/rpg/reset-history-sync':
            _require(not payload, 400, 'invalid', 'reset-history-sync accepts an empty JSON object')
            res = reset_history_sync(conn, now=ts)
            return 200, res

        if clean_path == '/api/rpg/skills/custom':
            spec = payload['skill'] if ('skill' in payload and len(payload) == 1 and isinstance(payload['skill'], dict)) else payload
            created, norm = save_custom_skill(spec, config_path=config_dir)
            catalog = load_skill_catalog(config_dir)
            return (201 if created else 200), {
                'ok': True,
                'created': created,
                'skill': norm,
                'catalog': catalog,
            }

        return 404, {'ok': False, 'code': 'not_found', 'message': f'Unknown RPG route: {path}'}
    except RPGError as exc:
        return exc.status, exc.payload
    except store_module.Error as exc:
        return exc.status, dict(ok=False, **exc.payload)
