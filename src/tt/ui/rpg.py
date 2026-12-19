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
import sqlite3
import tempfile
import threading
import time
import unicodedata
from urllib.parse import parse_qsl
import uuid

from . import dbconn, store as store_module

# Static tables live in rpg_data.py; every name is re-exported here so ``rpg.<NAME>`` keeps working.
from .rpg_data import (  # noqa: F401
    SCHEMA_VERSION, SKILL_SCHEMA_VERSION, MAX_LEVEL, PARAGON_STEP_XP, DEFAULT_ASSIST_BONUS_PCT, HEX_COLOR_RE,
    PROJECT_ID_RE, TASK_ID_RE, SKILL_ID_RE, VFX_PRESET_RE, COMPLEXITY_RE, _PATHLIKE_RE, _FORBIDDEN_TEXT_CATS,
    JOB_TIER_THRESHOLDS, CLASS_ORDER, VALID_CLASSES, LOADOUT_SLOTS, VALID_LOADOUT_SLOTS, VALID_SLOT_HINTS,
    BODY_STYLES, HAIR_STYLES, HEADWEAR_STYLES, TOP_STYLES, BOTTOM_STYLES, WEAPON_STYLES, AURA_STYLES, PAPERDOLL_ENUMS,
    PAPERDOLL_COLOR_KEYS, PAPERDOLL_KEYS, CLASSES, DEFAULT_STARTER_COSMETICS, DEFAULT_PREFS, _USER_PREF_KEYS,
    TIER_XP_REWARDS, TIER_GOLD_REWARDS, TIER_CRYSTAL_REWARDS, TIER_RADIUS, MONSTER_SPECIES_LIST, MONSTER_SPECIES,
    _SPECIES_BY_TIER, VALID_AFFIXES, DELIVERY_PRIMITIVES, VALID_DELIVERY_PRIMITIVES, SKILL_EFFECTS,
    VALID_SKILL_EFFECTS, _DELIVERY_PARAM_BOUNDS, _EFFECT_PARAM_BOUNDS, _DELIVERY_INT_PARAMS, _EFFECT_INT_PARAMS,
    _VFX_KEYS, _SKILL_TOP_KEYS, BUILTIN_SKILLS, BUILTIN_SKILLS_BY_ID, _PROJECT_ACCENT_PALETTE, _FAIL_KEYWORDS,
    _DEP_KEYWORDS, _HIGH_STAGES, _SCHEMA_DDL, REQUEST_ID_RE, WILD_BOSS_MIN_TIER, WILD_KILL_SPECIES, STAGE_ORDER,
    _CI_FAILED_VALUES, _TEST_HINT_RE, _REVIEW_HINT_RE, _PLAN_HINT_RE, _RPG_TABLES, BUSY_BACKOFF_SEC,
)

_SKILLS_FILE_LOCK = threading.Lock()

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
    found = {
        r[0]
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'rpg_%'"
        ).fetchall()
    }
    return _RPG_TABLES <= found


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


def _lower(value) -> str:
    return str(value if value is not None else '').strip().lower()


def _signal_on(value) -> bool:
    """A dependency / failure signal that arrives as a list or as a plain flag: an empty list is "nothing"."""
    return len(value) > 0 if isinstance(value, (list, tuple)) else bool(value)


def derive_task_stage(task: dict) -> str:
    """Where a task stands: one of ``STAGE_ORDER``, or ``'ship'`` once it is closed.

    The same rule, line for line, as ``deriveTaskStage`` in ``static/rpg/rpg-sim.js``: the boss bar this feeds
    and the station a hero walks to must never disagree.
    """
    state = _lower(task.get('state'))
    if state in ('closed', 'done', 'shipped'):
        return 'ship'
    if _lower(task.get('live_stage')) in ('deploy', 'sre', 'ship'):
        return 'deploy'
    explicit = _lower(task.get('stage'))
    if explicit in ('done', 'shipped'):
        return 'ship'
    if explicit in ('deploy', 'sre', 'ship'):
        return 'deploy'
    if explicit in ('c3', 'architect', 'elder'):
        return 'c3'
    if explicit == 'review':
        return 'review'
    if explicit in ('test', 'ci'):
        return 'test'
    if explicit in ('dev', 'build'):
        return 'dev'
    if explicit in ('plan', 'spec'):
        return 'plan'
    if state in ('draft', 'waiting', 'ready'):
        return 'plan'
    if state == 'decision':
        return 'c3'
    if state == 'review':
        risk = str(task.get('risk_tier') or task.get('riskTier') or '').upper()
        return 'c3' if risk == 'C3' or task.get('needs_architect') or task.get('c3_gate') else 'review'
    segment = str(task.get('segment') or '')
    if task.get('testing') or _TEST_HINT_RE.search(segment) or _TEST_HINT_RE.search(str(task.get('last_action') or '')):
        return 'test'
    if _REVIEW_HINT_RE.search(segment):
        return 'review'
    if _PLAN_HINT_RE.search(segment) and state == 'running':
        return 'plan'
    return 'dev'


def stage_progress(stage: str) -> dict:
    """Six-segment progress of a stage: its index in ``STAGE_ORDER`` and the share of the boss bar still
    standing (plan 1.0 ... deploy 1/6, ship 0.0). An unknown stage counts as the first one."""
    if stage == 'ship':
        return {'stage_index': len(STAGE_ORDER) - 1, 'stage_hp_ratio': 0.0}
    index = STAGE_ORDER.index(stage) if stage in STAGE_ORDER else 0
    return {'stage_index': index, 'stage_hp_ratio': round((len(STAGE_ORDER) - index) / len(STAGE_ORDER), 4)}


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
    """Deterministically classify a task into 1..8 monster tier, canonical species, rewards, affixes and stage.

    This is the one classification that counts: Ship XP is settled from it, and ``/api/rpg/state`` hands it
    to the page (``world_summary.active_monsters``), which shows it instead of classifying on its own.
    """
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

    # Affixes follow the fields the tracker really sends on a task row (unmet_deps, live_state, pr_ci, state),
    # exactly as classifyTaskToMonster in static/rpg/rpg-progression.js reads them. A row that carries none of
    # them (a raw table row, a hand-built task) falls back on the older text and timing heuristics.
    live_state = _lower(task.get('live_state'))
    sensed = any(key in task for key in ('unmet_deps', 'live_state', 'pr_ci'))
    unmet_deps = task.get('unmet_deps')
    has_dep_list = isinstance(unmet_deps, (list, tuple))

    affixes = []
    if (
        (has_dep_list and len(unmet_deps) > 0)
        # The dependency list decides when the row has one: a `queued` left over from an older sensing pass
        # must not seal a monster whose dependencies are all met.
        or (not has_dep_list and live_state == 'queued')
        or _signal_on(task.get('unmet'))
        or bool(task.get('has_unmet_deps'))
        or _signal_on(task.get('blocked_by'))
        or (not sensed and (state == 'waiting' or any(k in wait_for for k in _DEP_KEYWORDS)))
    ):
        affixes.append('sealed')

    if (
        _lower(task.get('pr_ci')) in _CI_FAILED_VALUES
        or bool(task.get('ci_failed'))
        or bool(task.get('review_failed'))
        or retries >= 2
        or (not sensed and any(k in last_action or k in handoff_ref for k in _FAIL_KEYWORDS))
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
        state == 'blocked'
        or live_state in ('stalled', 'starved')
        or bool(task.get('stalled'))
        or retries >= 4
        or (not sensed and (
            (state in ('running', 'claiming', 'saved') and (task.get('term_idle') == 1 or task.get('runner') == 'idle'))
            or overdue
        ))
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

    stage_name = derive_task_stage(task)
    return {
        'species_id': species['id'],
        'species_name': species['name'],
        'species_name_zh': species['name_zh'],
        'habitat': species['habitat'],
        'tier': tier,
        'complexity': complexity,
        'xp_reward': TIER_XP_REWARDS[tier],
        'reward_xp': TIER_XP_REWARDS[tier],
        'gold_reward': TIER_GOLD_REWARDS[tier],
        'crystal_reward': TIER_CRYSTAL_REWARDS[tier],
        'radius': TIER_RADIUS[tier],
        'affixes': affixes,
        # Somebody waits for the owner to decide. Not an affix: it changes nothing in combat.
        'awaiting_decision': state == 'decision' or wait_for == 'owner',
        'stage': stage_name,
        **stage_progress(stage_name),
    }


# ------------------------------------------------------------------ schema & DB bootstrap


def _default_player_prefs(now_ts: int) -> dict:
    prefs = copy.deepcopy(DEFAULT_PREFS)
    prefs['activated_at'] = _iso_utc(now_ts)
    prefs['activated_at_ts'] = now_ts
    prefs['historical_synced'] = False
    return prefs


def _seed_player_profile(conn: sqlite3.Connection, ts: int) -> None:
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
            _iso_utc(ts),
        ),
    )


def _create_schema(conn: sqlite3.Connection, ts: int) -> None:
    for stmt in _SCHEMA_DDL:
        conn.execute(stmt)
    _seed_player_profile(conn, ts)


def _schema_present(conn: sqlite3.Connection) -> bool:
    """Read-only probe: the five tables and the singleton profile row are all there."""
    return _all_rpg_tables_exist(conn) and conn.execute(
        'SELECT 1 FROM rpg_player_profile WHERE id=1').fetchone() is not None


# Database files whose RPG schema this process has already committed. The first write to a file runs the
# idempotent DDL inside its own transaction; every later one skips it, so a POST takes the write lock once.
_SCHEMA_READY: set = set()
_SCHEMA_READY_LOCK = threading.Lock()


def _schema_cache_key(conn: sqlite3.Connection):
    """(real path, device, inode) of the main database file; None for a memory or temporary database, which
    is never remembered. A file that is replaced gets a new inode, hence a new key."""
    try:
        row = next((r for r in conn.execute('PRAGMA database_list').fetchall() if r[1] == 'main'), None)
        path = row[2] if row else ''
        if not path:
            return None
        st = os.stat(path)
        return (os.path.realpath(path), st.st_dev, st.st_ino)
    except (sqlite3.Error, OSError):
        return None


def _forget_schema(conn: sqlite3.Connection) -> None:
    key = _schema_cache_key(conn)
    if key is not None:
        with _SCHEMA_READY_LOCK:
            _SCHEMA_READY.discard(key)


def _run_write(conn: sqlite3.Connection, ts: int, body):
    """Run ``body()`` in ONE write transaction, schema included, with the backoff every UI write path uses.

    A lock error leaves nothing behind: either ``BEGIN IMMEDIATE`` never started, or ``_write_tx`` rolled the
    transaction back (a busy ``COMMIT`` included). ``body`` starts from scratch on each attempt, so a retry
    can never post twice. When every attempt is busy the last error is re-raised as it is: the HTTP layer
    answers 503 with ``Retry-After``.

    Called inside a transaction the caller opened, it makes one attempt in a savepoint: the outcome is the
    caller's, and nothing here may roll their work back or assume it will be committed.
    """
    nested = conn.in_transaction
    last_exc = None
    healed = False
    for delay in ((0,) if nested else BUSY_BACKOFF_SEC):
        if delay:
            time.sleep(delay)
        key = None if nested else _schema_cache_key(conn)
        with _SCHEMA_READY_LOCK:
            known = key is not None and key in _SCHEMA_READY
        try:
            with _write_tx(conn):
                if not known:
                    _create_schema(conn, ts)  # idempotent: IF NOT EXISTS + INSERT OR IGNORE
                result = body()
        except sqlite3.OperationalError as exc:
            if not nested and conn.in_transaction:
                conn.rollback()
            last_exc = exc
            if dbconn.busy(exc):
                continue
            if known and not healed and 'no such table: rpg_' in str(exc):
                # The tables were dropped behind a remembered file: forget it and build them again.
                healed = True
                _forget_schema(conn)
                continue
            raise
        if key is not None:
            with _SCHEMA_READY_LOCK:
                _SCHEMA_READY.add(key)
        return result
    raise last_exc


def ensure_rpg_schema(conn: sqlite3.Connection, *, now: int | None = None) -> None:
    """Create RPG tables idempotently and seed the singleton player profile.

    A read-only probe first: the write lock is taken only when something is actually missing.
    """
    if _schema_present(conn):
        return
    _forget_schema(conn)
    _run_write(conn, _now_ts(now), lambda: None)


def _player_row(conn: sqlite3.Connection, ts: int) -> dict:
    """The singleton profile row, inside a write transaction. Seeds it again if it was deleted behind a
    remembered schema."""
    row = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
    if row is None:
        _seed_player_profile(conn, ts)
        row = _fetch_one(conn, 'SELECT * FROM rpg_player_profile WHERE id=1')
    return row


def _require_open_task(conn: sqlite3.Connection, task_id: str) -> None:
    """An assist mark belongs to a task that exists and is still open."""
    row = conn.execute('SELECT state FROM task WHERE id=?', (task_id,)).fetchone() if _has_table(conn, 'task') else None
    _require(row is not None, 404, 'unknown_task', 'task_id does not match any task')
    _require(not _is_shipped_task({'state': row[0]}), 409, 'task_closed', 'task is already closed')


def _require_known_project(conn: sqlite3.Connection, project_id: str) -> None:
    """An adventurer stands for a project the tracker knows: a ``project`` row, or a task of that project."""
    known = False
    if _has_table(conn, 'project'):
        known = conn.execute('SELECT 1 FROM project WHERE id=?', (project_id,)).fetchone() is not None
    if not known and _has_table(conn, 'task'):
        known = conn.execute('SELECT 1 FROM task WHERE project=? LIMIT 1', (project_id,)).fetchone() is not None
    _require(known, 404, 'unknown_project', 'project_id does not match any project')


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
    return _run_write(conn, ts, lambda: _sync_shipped_tasks_xp_tx(conn, tasks, include_historical, ts))


def _sync_shipped_tasks_xp_tx(conn: sqlite3.Connection, tasks, include_historical: bool, ts: int) -> dict:
    iso = _iso_utc(ts)
    _player_row(conn, ts)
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
    return _run_write(conn, ts, lambda: _reset_history_sync_tx(conn, ts))


def _reset_history_sync_tx(conn: sqlite3.Connection, ts: int) -> dict:
    iso = _iso_utc(ts)
    _player_row(conn, ts)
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
    request_id: str | None = None,
    now: int | None = None,
) -> dict:
    """Award player XP/crystals/gold and update bestiary for a wild/mimic kill.

    Strictly separate from real PR state (never touches ``task`` or ``event``). The reward tier is the species'
    own tier: a ``tier`` the client sends is only checked against it. With a ``request_id`` the kill is posted
    under ``wild:<request_id>``, so the same request sent again answers ``replayed`` and awards nothing more.
    """
    _require(isinstance(species_id, str) and species_id in MONSTER_SPECIES,
             400, 'invalid_species', f'unknown species_id: {species_id}')
    sp = MONSTER_SPECIES[species_id]
    _require(species_id in WILD_KILL_SPECIES, 400, 'not_wild_species',
             f'{species_id} is a boss species and never roams the wild track')
    _require(tier is None or (_is_int(tier) and tier == sp['tier']), 400, 'invalid_tier',
             f'tier does not match {species_id} (tier {sp["tier"]})')
    _require(_is_int(combo) and 1 <= combo <= 99, 400, 'invalid_combo', 'combo must be an integer 1..99')
    _require(request_id is None or (isinstance(request_id, str) and REQUEST_ID_RE.fullmatch(request_id)),
             400, 'invalid_request_id', 'request_id must match ^[A-Za-z0-9._:-]{1,64}$')
    ts = _now_ts(now)
    return _run_write(conn, ts, lambda: _record_wild_kill_tx(conn, sp, combo, request_id, ts))


def _wild_kill_view(conn: sqlite3.Connection, source_key: str, reward: dict, prof: dict, replayed: bool) -> dict:
    species_id = reward['species_id']
    bestiary_row = _fetch_one(conn, 'SELECT * FROM rpg_bestiary_kills WHERE species_id=?', (species_id,))
    return {
        'ok': True,
        'replayed': replayed,
        'source_key': source_key,
        'reward': reward,
        'player': _format_player(prof),
        'bestiary_entry': {
            'species_id': species_id,
            'tier': int(bestiary_row['tier']),
            'kill_count': int(bestiary_row['kill_count']),
            'assisted_count': int(bestiary_row['assisted_count']),
            'first_killed_at': bestiary_row['first_killed_at'],
            'last_killed_at': bestiary_row['last_killed_at'],
        },
    }


def _record_wild_kill_tx(conn: sqlite3.Connection, sp: dict, combo: int, request_id: str | None, ts: int) -> dict:
    iso = _iso_utc(ts)
    species_id, use_tier = sp['id'], sp['tier']
    note = f'wild_kill:combo={combo}'
    prof = _player_row(conn, ts)

    if request_id is not None:
        source_key = f'wild:{request_id}'
        seen = _fetch_one(conn, 'SELECT * FROM rpg_xp_ledger WHERE source_key=?', (source_key,))
        if seen is not None:
            # Same request again (its first answer was lost, or the client retried a 503): nothing is added.
            _require(seen['monster_species'] == species_id and seen['note'] == note,
                     409, 'request_conflict', 'request_id was already used for a different kill')
            reward = {
                'species_id': species_id,
                'tier': int(seen['monster_tier']),
                'combo': combo,
                'xp_delta': int(seen['xp_delta']),
                'gold_delta': int(seen['gold_delta']),
                'crystal_delta': int(seen['crystal_delta']),
            }
            return _wild_kill_view(conn, source_key, reward, prof, True)
    else:
        source_key = f'wild:{ts}:{uuid.uuid4().hex[:12]}'

    combo_mult = 1.0 + min(combo - 1, 20) * 0.02
    is_mimic = species_id == 'wild_mimic'
    xp_delta = max(5, int(round(TIER_XP_REWARDS[use_tier] * 0.5 * combo_mult)))
    gold_delta = max(4, int(round(TIER_GOLD_REWARDS[use_tier] * (1.5 if is_mimic else 0.6) * combo_mult)))
    crystal_delta = max(1, int(round(TIER_CRYSTAL_REWARDS[use_tier] * (2.0 if is_mimic else 0.75) * combo_mult)))

    conn.execute(
        """INSERT INTO rpg_xp_ledger(
            source_key, target_type, target_id, xp_delta, gold_delta, crystal_delta,
            monster_species, monster_tier, note, created_at
        ) VALUES (?, 'player', 'player', ?, ?, ?, ?, ?, ?, ?)""",
        (source_key, xp_delta, gold_delta, crystal_delta, species_id, use_tier, note, iso),
    )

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

    reward = {
        'species_id': species_id,
        'tier': use_tier,
        'combo': combo,
        'xp_delta': xp_delta,
        'gold_delta': gold_delta,
        'crystal_delta': crystal_delta,
    }
    return _wild_kill_view(conn, source_key, reward, _player_row(conn, ts), False)


def record_pr_assist(
    conn: sqlite3.Connection,
    task_id: str,
    combo_peak: int = 1,
    shield_broken: bool = False,
    *,
    now: int | None = None,
) -> dict:
    """Record a player shield-break / combo assist mark on a real PR monster.

    The task must exist and still be open (404 ``unknown_task`` / 409 ``task_closed``). Never modifies real
    ``tt`` task status or any non-RPG table.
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
    return _run_write(conn, ts, lambda: _record_pr_assist_tx(conn, task_id, combo_peak, sb, ts))


def _record_pr_assist_tx(conn: sqlite3.Connection, task_id: str, combo_peak: int, sb: int, ts: int) -> dict:
    # Checked in the same transaction as the mark: a mark on a task that does not exist, or is already closed,
    # would later be paid out as a +15% bonus nobody earned.
    _require_open_task(conn, task_id)
    conn.execute(
        """INSERT INTO rpg_assist_marks(task_id, combo_peak, shield_broken, bonus_pct, marked_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
               combo_peak = MAX(rpg_assist_marks.combo_peak, excluded.combo_peak),
               shield_broken = MAX(rpg_assist_marks.shield_broken, excluded.shield_broken),
               marked_at = excluded.marked_at""",
        (task_id, combo_peak, sb, DEFAULT_ASSIST_BONUS_PCT, _iso_utc(ts)),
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


def save_player_profile(conn: sqlite3.Connection, payload: dict, *, config_dir=None, now: int | None = None) -> dict:
    """Patch the guild master's name / class / paper-doll / loadout / prefs."""
    allowed = frozenset({'name', 'class_id', 'paperdoll', 'loadout', 'prefs'})
    extra = sorted(set(payload) - allowed)
    _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
    ts = _now_ts(now)
    return _run_write(conn, ts, lambda: _save_player_profile_tx(conn, payload, config_dir, ts))


def _save_player_profile_tx(conn: sqlite3.Connection, payload: dict, config_dir, ts: int) -> dict:
    row = _player_row(conn, ts)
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
            _iso_utc(ts),
        ),
    )
    return {'ok': True, 'player': _format_player(_player_row(conn, ts))}


def save_adventurer(conn: sqlite3.Connection, payload: dict, *, config_dir=None, now: int | None = None) -> dict:
    """Patch one project adventurer's display name / class / paper-doll / loadout.

    The project must be one the tracker knows (404 ``unknown_project``): no adventurer for a made-up id.
    """
    allowed = frozenset({'project_id', 'display_name', 'class_id', 'paperdoll', 'loadout'})
    extra = sorted(set(payload) - allowed)
    _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
    project_id = payload.get('project_id')
    _require(isinstance(project_id, str) and PROJECT_ID_RE.fullmatch(project_id),
             400, 'invalid_project_id', 'project_id must match ^[A-Za-z0-9_-]{1,64}$')
    ts = _now_ts(now)
    return _run_write(conn, ts, lambda: _save_adventurer_tx(conn, payload, project_id, config_dir, ts))


def _save_adventurer_tx(conn: sqlite3.Connection, payload: dict, project_id: str, config_dir, ts: int) -> dict:
    iso = _iso_utc(ts)
    _require_known_project(conn, project_id)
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
    return {'ok': True, 'adventurer': _format_adventurer(updated)}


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
    if _schema_present(conn):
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
        'stage_order': list(STAGE_ORDER),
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

        if clean_path == '/api/rpg/player':
            return 200, save_player_profile(conn, payload, config_dir=config_dir, now=ts)

        if clean_path == '/api/rpg/adventurer':
            return 200, save_adventurer(conn, payload, config_dir=config_dir, now=ts)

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
            allowed = frozenset({'species_id', 'tier', 'combo', 'request_id'})
            extra = sorted(set(payload) - allowed)
            _require(not extra, 400, 'invalid', f'unsupported fields: {", ".join(extra)}')
            _require('species_id' in payload, 400, 'missing_species_id', 'species_id is required')
            _require('request_id' not in payload or isinstance(payload['request_id'], str),
                     400, 'invalid_request_id', 'request_id must be a string')
            res = record_wild_kill(
                conn,
                payload['species_id'],
                tier=payload.get('tier'),
                combo=payload.get('combo', 1),
                request_id=payload.get('request_id'),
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
