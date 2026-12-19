"""Static data tables for the RPG mode: classes, monsters, rewards, built-in skills, schema DDL.

Pure data, no logic and no I/O. ``rpg.py`` re-exports every name, so ``rpg.<NAME>`` keeps working.
"""
import re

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
REQUEST_ID_RE = re.compile(r'^[A-Za-z0-9._:-]{1,64}$')
COMPLEXITY_RE = re.compile(r'(?:^|[|,\s\[\(])(?:complexity\s*=\s*)?(C[0-3])(?:$|[|,\s\]\)])', re.I)
_PATHLIKE_RE = re.compile(r'/\S|\\|\.\.')
_FORBIDDEN_TEXT_CATS = frozenset({'Cc', 'Cf', 'Zl', 'Zp', 'So'})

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

# The wild track: species the guild master may defeat for XP. Tier 6+ are bosses and only ever stand for real
# tasks; the mimic is the one wild-only special. rpg-sim.js spawns its wild population from the same rule.
WILD_BOSS_MIN_TIER = 6
WILD_KILL_SPECIES = frozenset(
    sp['id'] for sp in MONSTER_SPECIES_LIST if sp['wild_only'] or sp['tier'] < WILD_BOSS_MIN_TIER
)

# Stage segments of a task monster, in order: the six-segment boss bar. A closed task is 'ship' (defeated).
STAGE_ORDER = ('plan', 'dev', 'test', 'review', 'c3', 'deploy')
_CI_FAILED_VALUES = frozenset({'fail', 'failed', 'failure'})
_TEST_HINT_RE = re.compile(r'test|qa|ci|pytest|vitest|smoke|e2e|測試|驗證', re.IGNORECASE)
_REVIEW_HINT_RE = re.compile(r'review|audit|審查|審核', re.IGNORECASE)
_PLAN_HINT_RE = re.compile(r'spec|plan|draft|規劃|規格', re.IGNORECASE)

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

# ------------------------------------------------------------------ misc tables

_PROJECT_ACCENT_PALETTE = (
    '#38bdf8', '#f59e0b', '#f43f5e', '#2dd4bf', '#f97316', '#a855f7', '#22c55e', '#ec4899',
)

_FAIL_KEYWORDS = ('fail', 'failed', 'error', 'reject', 'blocked', 'ci_fail', '失敗', '退回', '阻斷')
_DEP_KEYWORDS = ('dep', 'wait', '前置', '依賴', 'upstream')
_HIGH_STAGES = frozenset({'architect', 'elder', 'deploy', 'ship', 'release'})

# ------------------------------------------------------------------ schema (rpg_* tables only)

_RPG_TABLES = frozenset({
    'rpg_adventurers', 'rpg_xp_ledger', 'rpg_bestiary_kills', 'rpg_player_profile', 'rpg_assist_marks',
})
# Seconds slept before each attempt at a write transaction: the ladder every UI write path uses.
BUSY_BACKOFF_SEC = (0, 0.05, 0.1, 0.2, 0.4)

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
