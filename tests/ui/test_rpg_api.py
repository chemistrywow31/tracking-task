"""Unit and integration tests for Style C RPG progression DB, skill registry, and API."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock
import uuid

REPO = Path(__file__).resolve().parents[2]
SRC = REPO / 'src'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from tt import migrate  # noqa: E402
from tt.ui import dbconn, events as events_mod, projects, rpg, server as server_mod, store as store_mod  # noqa: E402

SCHEMA_SQL = (SRC / 'tt' / 'schema.sql').read_text(encoding='utf-8')
BASE_NOW = 1_800_000_000


def _make_tt_db(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path))
    conn.executescript(SCHEMA_SQL)
    # Apply 001..002 style priority/segment columns if not present in base schema.
    cols = {r[1] for r in conn.execute('PRAGMA table_info(task)').fetchall()}
    if 'priority' not in cols:
        conn.execute('ALTER TABLE task ADD COLUMN priority INTEGER NOT NULL DEFAULT 2')
    if 'segment' not in cols:
        conn.execute("ALTER TABLE task ADD COLUMN segment TEXT NOT NULL DEFAULT 'dev'")
    conn.commit()
    return conn


def _add_task(conn: sqlite3.Connection, task_id: str, project: str, state: str, last_at: int, **extra) -> None:
    row = {
        'id': task_id,
        'project': project,
        'title': f'Task {task_id}',
        'state': state,
        'driver': 'dispatcher',
        'next_action': 'continue',
        'last_action': 'updated',
        'last_at': last_at,
        'check_at': last_at + 86400,
        'priority': 2,
        'segment': 'dev',
    }
    row.update(extra)
    cols = ','.join(row)
    placeholders = ','.join('?' * len(row))
    conn.execute(f'INSERT INTO task({cols}) VALUES ({placeholders})', tuple(row.values()))


def _set_state(conn: sqlite3.Connection, task_id: str, state: str) -> None:
    conn.execute('UPDATE task SET state=? WHERE id=?', (state, task_id))
    conn.commit()


def _snapshot_non_rpg_tables(conn: sqlite3.Connection) -> dict:
    tables = [
        r[0]
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'rpg_%' ORDER BY name"
        ).fetchall()
    ]
    return {
        t: sorted(map(tuple, conn.execute(f'SELECT * FROM "{t}"').fetchall()), key=repr)
        for t in tables
    }


class RpgSchemaAndProgressionTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-test-')
        self.addCleanup(self.tmpdir.cleanup)
        self.db_path = Path(self.tmpdir.name) / 'tasks.sqlite3'
        self.config_dir = Path(self.tmpdir.name) / 'config'
        self.config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    def test_schema_creation_and_idempotency(self):
        conn = _make_tt_db(self.db_path)
        self.addCleanup(conn.close)
        before = _snapshot_non_rpg_tables(conn)

        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        rpg.ensure_rpg_schema(conn, now=BASE_NOW + 500)

        tables = {
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'rpg_%'").fetchall()
        }
        self.assertEqual(
            tables,
            {
                'rpg_adventurers',
                'rpg_xp_ledger',
                'rpg_bestiary_kills',
                'rpg_player_profile',
                'rpg_assist_marks',
            },
        )
        # Verify exact required columns on every RPG table.
        expected_cols = {
            'rpg_adventurers': {
                'project_id', 'display_name', 'class_id', 'level', 'xp', 'paragon_level',
                'paperdoll_json', 'loadout_json', 'kills_total', 'c3_kills', 'streak_count',
                'gold', 'crystals', 'updated_at',
            },
            'rpg_xp_ledger': {
                'source_key', 'target_type', 'target_id', 'xp_delta', 'gold_delta',
                'crystal_delta', 'monster_species', 'monster_tier', 'note', 'created_at',
            },
            'rpg_bestiary_kills': {
                'species_id', 'tier', 'kill_count', 'assisted_count',
                'first_killed_at', 'last_killed_at',
            },
            'rpg_player_profile': {
                'id', 'name', 'class_id', 'level', 'xp', 'paragon_level', 'gold',
                'crystals', 'paperdoll_json', 'loadout_json', 'unlocked_cosmetics_json',
                'prefs_json', 'updated_at',
            },
            'rpg_assist_marks': {
                'task_id', 'combo_peak', 'shield_broken', 'bonus_pct', 'marked_at',
            },
        }
        for tbl, want_cols in expected_cols.items():
            got_cols = {r[1] for r in conn.execute(f'PRAGMA table_info({tbl})').fetchall()}
            self.assertEqual(got_cols, want_cols, msg=f'column mismatch on {tbl}')

        # Singleton player profile preserves original activated_at across re-runs.
        row = conn.execute('SELECT id, level, xp, prefs_json FROM rpg_player_profile').fetchall()
        self.assertEqual(len(row), 1)
        self.assertEqual(row[0][0], 1)
        self.assertEqual(row[0][1], 1)
        self.assertEqual(row[0][2], 0)
        prefs = json.loads(row[0][3])
        self.assertEqual(prefs['activated_at_ts'], BASE_NOW)
        self.assertEqual(_snapshot_non_rpg_tables(conn), before)

    def test_schema_works_with_autocommit_and_active_transaction(self):
        conn = sqlite3.connect(':memory:', isolation_level=None)
        self.addCleanup(conn.close)
        conn.execute('CREATE TABLE task(id TEXT PRIMARY KEY, project TEXT NOT NULL, state TEXT NOT NULL)')
        conn.execute("INSERT INTO task VALUES ('tx-task-1', 'alpha', 'running')")
        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        conn.execute('BEGIN')
        rpg.ensure_rpg_schema(conn, now=BASE_NOW + 10)
        res = rpg.record_pr_assist(conn, 'tx-task-1', combo_peak=7, shield_broken=True, now=BASE_NOW + 15)
        self.assertTrue(res['ok'])
        conn.execute('COMMIT')
        row = conn.execute('SELECT combo_peak, shield_broken FROM rpg_assist_marks WHERE task_id=?', ('tx-task-1',)).fetchone()
        self.assertEqual(row, (7, 1))

    def test_readonly_connection_get_before_and_after_schema(self):
        rw = _make_tt_db(self.db_path)
        _add_task(rw, 't1', 'alpha', 'running', BASE_NOW - 100, handoff_ref='complexity=C2')
        rw.commit()
        rw.close()

        ro = sqlite3.connect(self.db_path.resolve().as_uri() + '?mode=ro', uri=True)
        self.addCleanup(ro.close)
        for path in ('/api/rpg/state', '/api/rpg/bestiary', '/api/rpg/leaderboard', '/api/rpg/skills'):
            status, body = rpg.handle_rpg_get(path, {}, ro, config_dir=self.config_dir, now=BASE_NOW)
            self.assertEqual(status, 200, msg=f'failed readonly GET {path}: {body}')
            self.assertTrue(body['ok'])

        # Initialize schema, then verify readonly GET reads persisted data cleanly.
        rw2 = sqlite3.connect(str(self.db_path))
        rpg.ensure_rpg_schema(rw2, now=BASE_NOW)
        rpg.record_wild_kill(rw2, 'crystal_slime', 1, combo=3, now=BASE_NOW + 5)
        rw2.close()

        status, body = rpg.handle_rpg_get('/api/rpg/state', {}, ro, config_dir=self.config_dir, now=BASE_NOW + 10)
        self.assertEqual(status, 200)
        self.assertGreater(body['player']['xp'], 0)
        self.assertEqual(body['bestiary']['total_kills'], 1)

    def test_xp_curve_and_paragon_math(self):
        self.assertEqual(rpg.xp_for_level(1), 80)
        self.assertEqual(rpg.xp_for_level(15), 6976)
        self.assertEqual(rpg.xp_for_level(60), 68713)
        self.assertEqual(rpg.xp_for_level(85), 122076)
        self.assertEqual(rpg.xp_for_level(99), 156995)

        for bad in (0, -5, True, '10', 1.5):
            with self.assertRaises(ValueError):
                rpg.xp_for_level(bad)

        # Level boundaries
        p1 = rpg.compute_progression(0)
        self.assertEqual((p1['level'], p1['paragon_level'], p1['xp_in_level']), (1, 0, 0))
        p1_edge = rpg.compute_progression(79)
        self.assertEqual((p1_edge['level'], p1_edge['xp_in_level'], p1_edge['xp_for_next_level']), (1, 79, 80))
        p2 = rpg.compute_progression(80)
        self.assertEqual((p2['level'], p2['paragon_level'], p2['xp_in_level']), (2, 0, 0))

        for target_lvl in (14, 15, 34, 35, 59, 60, 84, 85, 99):
            needed = rpg.total_xp_for_level(target_lvl)
            prog = rpg.compute_progression(needed)
            self.assertEqual(prog['level'], target_lvl)
            self.assertEqual(prog['xp_in_level'], 0)
            self.assertEqual(prog['paragon_level'], 0)
            self.assertEqual(prog['awakened'], target_lvl >= 85)

        # Paragon overflow above Lv.99 every 250,000 XP
        base_99 = rpg.TOTAL_XP_FOR_MAX_LEVEL
        near_p1 = rpg.compute_progression(base_99 + 249_999)
        self.assertEqual((near_p1['level'], near_p1['paragon_level'], near_p1['xp_in_level']), (99, 0, 249_999))
        at_p1 = rpg.compute_progression(base_99 + 250_000)
        self.assertEqual((at_p1['level'], at_p1['paragon_level'], at_p1['xp_in_level']), (99, 1, 0))
        at_p3 = rpg.compute_progression(base_99 + 750_000 + 12_345)
        self.assertEqual((at_p3['level'], at_p3['paragon_level'], at_p3['xp_in_level']), (99, 3, 12_345))
        self.assertEqual(at_p3['xp_for_next_level'], 250_000)

    def test_six_classes_by_five_tiers_thirty_ranks(self):
        expected_classes = {
            'street_blade', 'arcane_gent', 'neon_gunslinger',
            'holo_mage', 'punk_brawler', 'void_reaper',
        }
        self.assertEqual(set(rpg.CLASSES), expected_classes)

        all_titles = set()
        all_titles_zh = set()
        tier_samples = ((1, 1), (14, 1), (15, 2), (34, 2), (35, 3), (59, 3), (60, 4), (84, 4), (85, 5), (99, 5))
        for cid in rpg.CLASS_ORDER:
            cls = rpg.CLASSES[cid]
            self.assertEqual(len(cls['ranks']), 5)
            for lvl, want_tier in tier_samples:
                rank = rpg.get_job_rank(cid, lvl)
                self.assertEqual(rank['tier'], want_tier)
                self.assertEqual(rank['awakened'], want_tier == 5)
                if want_tier == 5:
                    self.assertEqual(rank['aura'], 'holo_wings')
            for r in cls['ranks']:
                all_titles.add(r['title'])
                all_titles_zh.add(r['title_zh'])
                self.assertIn(r['aura'], rpg.AURA_STYLES)

            # Default paperdoll & loadout must pass strict validation.
            doll = rpg._validate_paperdoll_patch(cls['default_paperdoll'])
            self.assertEqual(set(doll), rpg.PAPERDOLL_KEYS)
            loadout = rpg._validate_loadout_patch(cls['default_loadout'], set(rpg.BUILTIN_SKILLS_BY_ID))
            self.assertEqual(set(loadout), set(rpg.LOADOUT_SLOTS))

        self.assertEqual(len(all_titles), 30)
        self.assertEqual(len(all_titles_zh), 30)

        # Canonical Wave 0 / Wave 1B 7-layer paper-doll enums match 1:1.
        self.assertEqual(
            rpg.HAIR_STYLES,
            {'dreadlocks', 'neon_spiky', 'high_ponytail', 'sleek_parted', 'messy_bun', 'bob_cut', 'undercut', 'buzz'},
        )
        self.assertEqual(
            rpg.HEADWEAR_STYLES,
            {'none', 'fedora', 'punk_beanie', 'cyber_goggles', 'headphones', 'sunglasses', 'monocle', 'mask', 'halo_crown'},
        )
        self.assertEqual(
            rpg.TOP_STYLES,
            {'black_suit', 'punk_leather', 'rune_trench', 'street_hoodie', 'denim_vest', 'techwear_parka', 'sweater_vest', 'awakened_coat'},
        )
        self.assertEqual(
            rpg.BOTTOM_STYLES,
            {'ripped_jeans_boots', 'suit_slacks_shoes', 'cargo_sneakers', 'leather_boots', 'pleated_boots', 'tactical_pants'},
        )
        self.assertEqual(
            rpg.WEAPON_STYLES,
            {'neon_katana', 'runic_rapier', 'dual_revolvers', 'holo_grimoire', 'power_gauntlets', 'plasma_scythe'},
        )
        self.assertEqual(
            rpg.AURA_STYLES,
            {'auto', 'none', 'aura_ring_cyan', 'orbit_cards', 'aura_ring_gold', 'holo_wings', 'orbit_blades'},
        )


class RpgMonsterAndSkillTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-skill-test-')
        self.addCleanup(self.tmpdir.cleanup)
        self.config_dir = Path(self.tmpdir.name) / 'config'
        self.config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)

    def test_sixteen_canonical_species_and_eight_tiers(self):
        self.assertEqual(len(rpg.MONSTER_SPECIES), 16)
        expected_by_tier = {
            1: {'crystal_slime', 'glitch_wisp'},
            2: {'rift_goblin', 'brass_sapper'},
            3: {'rune_skeleton', 'crystal_wolf'},
            4: {'obsidian_golem', 'shadow_twinblade'},
            5: {'abyssal_knight', 'void_warlock'},
            6: {'thunder_wyvern', 'inferno_mech'},
            7: {'void_dragon', 'crimson_archduke'},
            8: {'astral_overlord', 'wild_mimic'},
        }
        by_tier = {}
        for sp in rpg.MONSTER_SPECIES_LIST:
            by_tier.setdefault(sp['tier'], set()).add(sp['id'])
        self.assertEqual(by_tier, expected_by_tier)
        self.assertTrue(rpg.MONSTER_SPECIES['wild_mimic']['wild_only'])
        self.assertFalse(rpg.MONSTER_SPECIES['astral_overlord']['wild_only'])
        self.assertEqual(
            rpg.TIER_XP_REWARDS,
            {1: 15, 2: 35, 3: 65, 4: 110, 5: 180, 6: 320, 7: 550, 8: 900},
        )
        radii = [rpg.TIER_RADIUS[t] for t in range(1, 9)]
        self.assertEqual(radii[0], 14)
        self.assertEqual(radii[-1], 42)
        self.assertEqual(radii, sorted(radii))

    def test_deterministic_monster_classifier_and_affixes(self):
        cases = [
            ({'id': 'c0-low', 'title': 'fix typo', 'complexity': 'C0', 'priority': 2}, 1, 15),
            ({'id': 'c0-p0', 'title': 'urgent typo', 'complexity': 'C0', 'priority': 0}, 2, 35),
            ({'id': 'c1-std', 'title': 'add endpoint', 'complexity': 'C1', 'priority': 2}, 3, 65),
            ({'id': 'c1-grp', 'title': 'multi endpoint', 'complexity': 'C1', 'priority': 2, 'subtask_count': 4}, 4, 110),
            ({'id': 'c2-std', 'title': 'refactor engine', 'handoff_ref': 'complexity=C2|stage=dev', 'priority': 2}, 5, 180),
            ({'id': 'c2-p0', 'title': '[C2] hotfix engine', 'priority': 0}, 6, 320),
            ({'id': 'c3-std', 'title': 'architecture rewrite', 'complexity': 'C3', 'priority': 2}, 7, 550),
            ({'id': 'c3-boss', 'title': 'C3 epic release', 'complexity': 'C3', 'priority': 0, 'is_epic': True, 'segment': 'deploy'}, 8, 900),
        ]
        for task, want_tier, want_xp in cases:
            m1 = rpg.classify_task_monster(task, now=BASE_NOW)
            m2 = rpg.classify_task_monster(task, now=BASE_NOW)
            self.assertEqual(m1, m2)
            self.assertEqual(m1['tier'], want_tier, msg=f'task={task}')
            self.assertEqual(m1['xp_reward'], want_xp)
            self.assertIn(m1['species_id'], rpg.MONSTER_SPECIES)
            self.assertEqual(m1['radius'], rpg.TIER_RADIUS[want_tier])
            self.assertGreater(m1['gold_reward'], 0)
            self.assertGreater(m1['crystal_reward'], 0)

        # Affixes: sealed, cursed, enraged, wild_arena
        affixed = rpg.classify_task_monster(
            {
                'id': 'affix-1',
                'title': 'complex blocked',
                'complexity': 'C2',
                'state': 'waiting',
                'unmet': [{'parent': 'p0'}],
                'ci_failed': True,
                'stalled': True,
                'is_wild': True,
            },
            now=BASE_NOW,
        )
        self.assertEqual(set(affixed['affixes']), {'sealed', 'cursed', 'enraged', 'wild_arena'})

        overdue_idle = rpg.classify_task_monster(
            {
                'id': 'idle-1',
                'title': 'stalled run',
                'complexity': 'C1',
                'state': 'running',
                'term_idle': 1,
                'check_at': BASE_NOW - 120,
                'last_action': 'CI failed on build',
            },
            now=BASE_NOW,
        )
        self.assertIn('cursed', overdue_idle['affixes'])
        self.assertIn('enraged', overdue_idle['affixes'])
        self.assertNotIn('sealed', overdue_idle['affixes'])

    def test_builtin_skills_coverage_and_validation(self):
        self.assertEqual(len(rpg.BUILTIN_SKILLS), 20)

        by_class = {}
        deliveries_seen = set()
        effects_seen = set()
        for sk in rpg.BUILTIN_SKILLS:
            ok, norm, errs = rpg.validate_skill_spec(sk)
            self.assertTrue(ok, msg=f'builtin skill {sk["id"]} invalid: {errs}')
            self.assertIsNotNone(norm)
            by_class.setdefault(sk['class_id'], []).append(sk['unlock_level'])
            deliveries_seen.add(sk['delivery']['type'])
            for eff in sk['effects']:
                effects_seen.add(eff['type'])

        for cid in rpg.CLASS_ORDER:
            self.assertEqual(sorted(by_class[cid]), [1, 15, 45], msg=f'class {cid} unlock levels')
        self.assertEqual(len(by_class['universal']), 2)
        self.assertEqual(deliveries_seen, set(rpg.DELIVERY_PRIMITIVES))
        self.assertEqual(effects_seen, set(rpg.SKILL_EFFECTS))

    def test_custom_plugin_hot_loading_and_malformed_rejection(self):
        skills_file = self.config_dir / 'rpg-skills.json'

        # Missing file returns 20 built-ins cleanly with zero warnings.
        cat0 = rpg.load_skill_catalog(skills_file)
        self.assertEqual(cat0['builtin_count'], 20)
        self.assertEqual(cat0['custom_count'], 0)
        self.assertEqual(cat0['warnings'], [])

        # Corrupt JSON never crashes.
        skills_file.write_text('{not valid json', encoding='utf-8')
        cat_bad = rpg.load_skill_catalog(skills_file)
        self.assertEqual(cat_bad['builtin_count'], 20)
        self.assertEqual(cat_bad['custom_count'], 0)
        self.assertEqual(len(cat_bad['warnings']), 1)
        self.assertEqual(cat_bad['warnings'][0]['code'], 'parse_error')

        # Mix of valid custom skill, invalid delivery, built-in collision, and duplicate ID.
        plugin_doc = {
            'schema_version': 1,
            'skills': [
                {
                    'id': 'cyber_meteor',
                    'name': 'Cyber Meteor',
                    'name_zh': '賽博隕星',
                    'description': 'Drops a neon crystal meteor.',
                    'class_id': 'holo_mage',
                    'unlock_level': 20,
                    'slot_hint': 'R',
                    'cooldown_ms': 9000,
                    'range_px': 280,
                    'delivery': {'type': 'aoe_ground', 'radius_px': 140, 'duration_ms': 1500},
                    'effects': [{'type': 'damage', 'power': 2.5}, {'type': 'stun', 'duration_ms': 900}],
                    'vfx': {'preset': 'meteor_drop', 'color': '#38bdf8', 'hit_stop_ms': 60, 'screen_shake': 6.0},
                },
                {
                    'id': 'broken_delivery',
                    'name': 'Broken Skill',
                    'delivery': 'teleport_nuclear',
                    'effects': ['damage'],
                },
                {
                    'id': 'neon_slash',
                    'name': 'Hijack Builtin',
                    'delivery': 'melee_arc',
                    'effects': ['damage'],
                },
                {
                    'id': 'cyber_meteor',
                    'name': 'Duplicate Meteor',
                    'delivery': 'aoe_ground',
                    'effects': ['damage'],
                },
            ],
        }
        skills_file.write_text(json.dumps(plugin_doc), encoding='utf-8')
        cat = rpg.load_skill_catalog(skills_file)
        self.assertEqual(cat['builtin_count'], 20)
        self.assertEqual(cat['custom_count'], 1)
        self.assertEqual(cat['total_count'], 21)
        self.assertEqual([w['code'] for w in cat['warnings']], ['invalid_skill', 'builtin_collision', 'duplicate_id'])
        custom_ids = [s['id'] for s in cat['skills'] if s['source'] == 'custom']
        self.assertEqual(custom_ids, ['cyber_meteor'])

    def test_validate_skill_spec_rejects_emoji_and_sensitive(self):
        ok_emo, _, errs_emo = rpg.validate_skill_spec({
            'id': 'bad_emoji_skill',
            'name': 'Star ' + chr(0x1F525),
            'delivery': 'melee_arc',
            'effects': ['damage'],
        })
        self.assertFalse(ok_emo)
        self.assertTrue(errs_emo)

        fake_email = 'pilot' + '@' + 'example.test'
        ok_pii, _, errs_pii = rpg.validate_skill_spec({
            'id': 'bad_pii_skill',
            'name': 'Clean Name',
            'description': 'contact ' + fake_email,
            'delivery': 'melee_arc',
            'effects': ['damage'],
        })
        self.assertFalse(ok_pii)
        self.assertTrue(any('sensitive' in e for e in errs_pii))


class RpgSyncAssistAndApiTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-api-test-')
        self.addCleanup(self.tmpdir.cleanup)
        self.db_path = Path(self.tmpdir.name) / 'tasks.sqlite3'
        self.config_dir = Path(self.tmpdir.name) / 'config'
        self.config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.conn = _make_tt_db(self.db_path)
        self.addCleanup(self.conn.close)

        # Historical closed tasks (before BASE_NOW activation)
        _add_task(self.conn, 'hist-c1', 'alpha', 'closed', BASE_NOW - 7200, handoff_ref='complexity=C1')
        _add_task(self.conn, 'hist-c3', 'beta', 'closed', BASE_NOW - 3600, handoff_ref='complexity=C3', priority=0, segment='deploy')
        # Active open task
        _add_task(self.conn, 'live-open', 'alpha', 'running', BASE_NOW + 60, handoff_ref='complexity=C2')
        # Newly shipped task after activation
        _add_task(self.conn, 'live-ship', 'alpha', 'closed', BASE_NOW + 120, handoff_ref='complexity=C2')
        self.conn.commit()
        rpg.ensure_rpg_schema(self.conn, now=BASE_NOW)

    def test_default_fresh_lv1_and_idempotent_ship_xp_with_assist_bonus(self):
        before_tt = _snapshot_non_rpg_tables(self.conn)

        # A closed task takes no assist mark (S4): the mark is stamped while live-ship is still open.
        st_closed, body_closed = rpg.handle_rpg_post(
            '/api/rpg/assist', {'task_id': 'live-ship', 'combo_peak': 12, 'shield_broken': True}, self.conn, now=BASE_NOW + 80,
        )
        self.assertEqual((st_closed, body_closed['code']), (409, 'task_closed'))
        _set_state(self.conn, 'live-ship', 'running')

        # Record assist on live-ship before syncing its Ship XP (+15% bonus).
        st_a1, body_a1 = rpg.handle_rpg_post(
            '/api/rpg/assist',
            {'task_id': 'live-ship', 'combo_peak': 12, 'shield_broken': True},
            self.conn,
            now=BASE_NOW + 90,
        )
        self.assertEqual(st_a1, 200)
        self.assertEqual(body_a1['assist']['bonus_pct'], 15)
        self.assertTrue(body_a1['assist']['shield_broken'])

        # Second assist with lower combo preserves peak combo and shield_broken.
        st_a2, body_a2 = rpg.handle_rpg_post(
            '/api/rpg/assist',
            {'task_id': 'live-ship', 'combo_peak': 4, 'shield_broken': False},
            self.conn,
            now=BASE_NOW + 95,
        )
        self.assertEqual(st_a2, 200)
        self.assertEqual(body_a2['assist']['combo_peak'], 12)
        self.assertTrue(body_a2['assist']['shield_broken'])
        _set_state(self.conn, 'live-ship', 'closed')  # the task ships

        # Default sync ignores historical tasks (pre-activation) and credits only live-ship.
        res1 = rpg.sync_shipped_tasks_xp(self.conn, include_historical=False, now=BASE_NOW + 150)
        self.assertEqual(res1['awarded_count'], 1)
        self.assertEqual(res1['skipped_pre_activation'], 2)
        self.assertEqual(res1['skipped_existing'], 0)
        # C2 = T5 (180 XP) + 15% assist = 207 XP
        self.assertEqual(res1['total_xp_awarded'], 207)
        self.assertTrue(res1['awarded'][0]['assisted'])
        self.assertEqual(res1['awarded'][0]['source_key'], 'ship:live-ship')

        # Re-running live sync is 100% idempotent.
        res2 = rpg.sync_shipped_tasks_xp(self.conn, include_historical=False, now=BASE_NOW + 160)
        self.assertEqual(res2['awarded_count'], 0)
        self.assertEqual(res2['skipped_existing'], 1)
        self.assertEqual(res2['skipped_pre_activation'], 2)

        # Verify state: alpha leveled up from 207 XP (Lv.1->2 needs 80), beta still Lv.1 (0 XP).
        st, state = rpg.handle_rpg_get('/api/rpg/state', {}, self.conn, now=BASE_NOW + 170)
        self.assertEqual(st, 200)
        advs = {a['project_id']: a for a in state['adventurers']}
        self.assertEqual(advs['alpha']['xp'], 207)
        self.assertEqual(advs['alpha']['level'], 2)
        self.assertEqual(advs['alpha']['kills_total'], 1)
        self.assertEqual(state['world_summary']['pending_historical_ships'], 2)
        self.assertGreater(state['player']['xp'], 0)  # Guild Master assist share

        # Bestiary recorded assisted kill.
        st_b, bestiary = rpg.handle_rpg_get('/api/rpg/bestiary', {}, self.conn, now=BASE_NOW + 170)
        self.assertEqual(st_b, 200)
        self.assertEqual(bestiary['total_species'], 16)
        self.assertEqual(bestiary['total_kills'], 1)
        self.assertEqual(bestiary['total_assists'], 1)

        # Real tt tables are completely untouched!
        self.assertEqual(_snapshot_non_rpg_tables(self.conn), before_tt)

    def test_retroactive_history_sync_double_sync_and_clean_reset(self):
        before_tt = _snapshot_non_rpg_tables(self.conn)

        # Live ship first + one wild kill so reset must preserve both.
        rpg.sync_shipped_tasks_xp(self.conn, include_historical=False, now=BASE_NOW + 150)
        st_w, wild_res = rpg.handle_rpg_post(
            '/api/rpg/wild-kill',
            {'species_id': 'wild_mimic', 'tier': 8, 'combo': 5},
            self.conn,
            now=BASE_NOW + 160,
        )
        self.assertEqual(st_w, 200)
        wild_xp = wild_res['reward']['xp_delta']
        self.assertIn('gilded_mimic_badge', wild_res['player']['unlocked_cosmetics'])

        # A task that already shipped takes no mark (S4) ...
        with self.assertRaises(rpg.RPGError) as closed_mark:
            rpg.record_pr_assist(self.conn, 'hist-c3', combo_peak=20, shield_broken=True, now=BASE_NOW + 165)
        self.assertEqual((closed_mark.exception.status, closed_mark.exception.payload['code']), (409, 'task_closed'))
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM rpg_assist_marks').fetchone()[0], 0)
        # ... so the mark is stamped while it was still open: +15% on T8 (900 -> 1035) once history is synced.
        _set_state(self.conn, 'hist-c3', 'running')
        rpg.record_pr_assist(self.conn, 'hist-c3', combo_peak=20, shield_broken=True, now=BASE_NOW + 165)
        _set_state(self.conn, 'hist-c3', 'closed')

        # One-click POST /api/rpg/sync-history
        st_s1, s1 = rpg.handle_rpg_post('/api/rpg/sync-history', {}, self.conn, now=BASE_NOW + 200)
        self.assertEqual(st_s1, 200)
        self.assertEqual(s1['awarded_count'], 2)
        # hist-c1 (T3 = 65) + hist-c3 (T8 = 900 * 1.15 = 1035) = 1100
        self.assertEqual(s1['total_xp_awarded'], 1100)

        # Double sync is 100% idempotent.
        st_s2, s2 = rpg.handle_rpg_post('/api/rpg/sync-history', {}, self.conn, now=BASE_NOW + 210)
        self.assertEqual(st_s2, 200)
        self.assertEqual(s2['awarded_count'], 0)
        self.assertEqual(s2['skipped_existing'], 3)

        # Verify leaderboard ranks beta (1035 XP, 1 C3 kill) above alpha (180 + 65 = 245 XP).
        st_lb, lb = rpg.handle_rpg_get('/api/rpg/leaderboard', {'limit': '10', 'ledger_limit': '10'}, self.conn)
        self.assertEqual(st_lb, 200)
        self.assertEqual(lb['adventurers'][0]['project_id'], 'beta')
        self.assertEqual(lb['adventurers'][0]['xp'], 1035)
        self.assertEqual(lb['adventurers'][0]['c3_kills'], 1)
        self.assertEqual(lb['adventurers'][1]['project_id'], 'alpha')
        self.assertEqual(lb['adventurers'][1]['xp'], 245)

        # Cleanly revert historical-only entries via POST /api/rpg/reset-history-sync.
        st_r1, r1 = rpg.handle_rpg_post('/api/rpg/reset-history-sync', {}, self.conn, now=BASE_NOW + 250)
        self.assertEqual(st_r1, 200)
        self.assertEqual(r1['reverted_tasks'], 2)
        self.assertGreaterEqual(r1['reverted_count'], 2)

        # Alpha retains live-ship (180 XP), beta returns to 0 XP / Lv.1, player retains exact wild_xp!
        st_after, state_after = rpg.handle_rpg_get('/api/rpg/state', {}, self.conn, now=BASE_NOW + 260)
        self.assertEqual(st_after, 200)
        advs = {a['project_id']: a for a in state_after['adventurers']}
        self.assertEqual(advs['alpha']['xp'], 180)
        self.assertEqual(advs['alpha']['kills_total'], 1)
        self.assertEqual(advs['beta']['xp'], 0)
        self.assertEqual(advs['beta']['level'], 1)
        self.assertEqual(advs['beta']['c3_kills'], 0)
        self.assertEqual(state_after['player']['xp'], wild_xp)
        self.assertFalse(state_after['prefs']['historical_synced'])
        self.assertEqual(state_after['world_summary']['pending_historical_ships'], 2)

        # Resetting a second time is an idempotent no-op.
        st_r2, r2 = rpg.handle_rpg_post('/api/rpg/reset-history-sync', {}, self.conn, now=BASE_NOW + 270)
        self.assertEqual(st_r2, 200)
        self.assertEqual(r2['reverted_count'], 0)

        # Re-syncing history again restores exact same XP!
        st_s3, s3 = rpg.handle_rpg_post('/api/rpg/sync-history', {}, self.conn, now=BASE_NOW + 280)
        self.assertEqual(st_s3, 200)
        self.assertEqual(s3['awarded_count'], 2)
        self.assertEqual(s3['total_xp_awarded'], 1100)

        # Real tt tables NEVER mutated!
        self.assertEqual(_snapshot_non_rpg_tables(self.conn), before_tt)

    def test_player_adventurer_and_custom_skill_endpoints_and_validation(self):
        # 1. Add a custom skill via POST /api/rpg/skills/custom
        custom_payload = {
            'id': 'neon_nova_burst',
            'name': 'Neon Nova Burst',
            'name_zh': '霓虹新星爆裂',
            'description': 'Unleashes an expanding ring of synth light.',
            'class_id': 'holo_mage',
            'unlock_level': 1,
            'slot_hint': 'R',
            'cooldown_ms': 6000,
            'range_px': 180,
            'delivery': {'type': 'aoe_ground', 'radius_px': 130, 'duration_ms': 1200},
            'effects': [
                {'type': 'damage', 'power': 2.1},
                {'type': 'shield_break', 'power': 1.5},
            ],
            'vfx': {'preset': 'nova_ring', 'color': '#2DD4BF', 'hit_stop_ms': 45, 'screen_shake': 4.0},
        }
        st_c, body_c = rpg.handle_rpg_post(
            '/api/rpg/skills/custom',
            custom_payload,
            self.conn,
            config_dir=self.config_dir,
            now=BASE_NOW + 10,
        )
        self.assertEqual(st_c, 201)
        self.assertTrue(body_c['created'])
        self.assertEqual(body_c['skill']['vfx']['color'], '#2dd4bf')
        self.assertEqual(body_c['catalog']['total_count'], 21)

        # Verify file permissions are 0600 on rpg-skills.json.
        skills_path = self.config_dir / 'rpg-skills.json'
        self.assertTrue(skills_path.is_file())
        self.assertEqual(stat.S_IMODE(skills_path.stat().st_mode), 0o600)

        # Updating same custom skill returns 200 with created=False.
        custom_payload['cooldown_ms'] = 5500
        st_u, body_u = rpg.handle_rpg_post(
            '/api/rpg/skills/custom',
            {'skill': custom_payload},
            self.conn,
            config_dir=self.config_dir,
            now=BASE_NOW + 15,
        )
        self.assertEqual(st_u, 200)
        self.assertFalse(body_u['created'])
        self.assertEqual(body_u['skill']['cooldown_ms'], 5500)

        # Cannot overwrite a built-in skill (409).
        st_col, body_col = rpg.handle_rpg_post(
            '/api/rpg/skills/custom',
            {'id': 'neon_slash', 'name': 'Fake', 'delivery': 'melee_arc', 'effects': ['damage']},
            self.conn,
            config_dir=self.config_dir,
        )
        self.assertEqual(st_col, 409)
        self.assertEqual(body_col['code'], 'builtin_collision')

        # GET /api/rpg/skills filters work and reject bad filters.
        st_f, body_f = rpg.handle_rpg_get(
            '/api/rpg/skills',
            {'class_id': 'holo_mage', 'delivery': 'aoe_ground'},
            self.conn,
            config_dir=self.config_dir,
        )
        self.assertEqual(st_f, 200)
        self.assertEqual({s['id'] for s in body_f['skills']}, {'gravity_well_grid', 'neon_nova_burst'})
        st_bf, _ = rpg.handle_rpg_get('/api/rpg/skills', {'class_id': 'paladin'}, self.conn, config_dir=self.config_dir)
        self.assertEqual(st_bf, 400)

        # 2. Customize Guild Master via POST /api/rpg/player (including equipping custom skill!).
        st_p, body_p = rpg.handle_rpg_post(
            '/api/rpg/player',
            {
                'name': 'Captain Neon',
                'class_id': 'holo_mage',
                'paperdoll': {
                    'hair_style': 'dreadlocks',
                    'headwear': 'fedora',
                    'top_style': 'black_suit',
                    'top_color': '#1E293B',
                    'bottom_style': 'ripped_jeans_boots',
                    'weapon_style': 'holo_grimoire',
                    'aura_style': 'aura_ring_gold',
                },
                'loadout': {'R': 'neon_nova_burst', 'Space': 'guild_dash'},
                'prefs': {'camera_zoom': 1.25, 'sfx_enabled': False, 'possessed_project_id': 'alpha'},
            },
            self.conn,
            config_dir=self.config_dir,
            now=BASE_NOW + 20,
        )
        self.assertEqual(st_p, 200)
        self.assertEqual(body_p['player']['name'], 'Captain Neon')
        self.assertEqual(body_p['player']['class_id'], 'holo_mage')
        self.assertEqual(body_p['player']['paperdoll']['top_color'], '#1e293b')
        self.assertEqual(body_p['player']['loadout']['R'], 'neon_nova_burst')
        self.assertEqual(body_p['player']['prefs']['camera_zoom'], 1.25)
        self.assertEqual(body_p['player']['prefs']['activated_at_ts'], BASE_NOW)

        # 3. Customize a project adventurer via POST /api/rpg/adventurer.
        st_adv, body_adv = rpg.handle_rpg_post(
            '/api/rpg/adventurer',
            {
                'project_id': 'beta',
                'display_name': 'Beta Runner',
                'class_id': 'punk_brawler',
                'paperdoll': {'headwear': 'headphones', 'accent_color': '#F97316'},
                'loadout': {'Q': 'volt_uppercut', 'W': 'riot_charge'},
            },
            self.conn,
            config_dir=self.config_dir,
            now=BASE_NOW + 25,
        )
        self.assertEqual(st_adv, 200)
        self.assertEqual(body_adv['adventurer']['project_id'], 'beta')
        self.assertEqual(body_adv['adventurer']['class_id'], 'punk_brawler')
        self.assertEqual(body_adv['adventurer']['paperdoll']['accent_color'], '#f97316')

        # 4. Strict validation rejections (abuse/corruption prevention).
        bad_requests = [
            ('/api/rpg/player', {'xp': 999999}, 400),
            ('/api/rpg/player', {'prefs': {'activated_at_ts': 0}}, 400),
            ('/api/rpg/player', {'prefs': {'historical_synced': True}}, 400),
            ('/api/rpg/player', {'class_id': 'medieval_knight'}, 400),
            ('/api/rpg/player', {'paperdoll': {'top_style': 'plate_armor'}}, 400),
            ('/api/rpg/player', {'paperdoll': {'top_color': 'red'}}, 400),
            ('/api/rpg/player', {'loadout': {'Z': 'neon_slash'}}, 400),
            ('/api/rpg/player', {'loadout': {'Q': 'nonexistent_skill'}}, 400),
            ('/api/rpg/player', {'name': 'bad' + chr(0x1F680)}, 400),
            ('/api/rpg/player', {'name': '../etc/passwd'}, 400),
            ('/api/rpg/adventurer', {'project_id': 'gamma', 'level': 99}, 400),
            ('/api/rpg/adventurer', {'project_id': 'bad/project'}, 400),
            ('/api/rpg/assist', {'task_id': 'live-open', 'bonus_pct': 500}, 400),
            ('/api/rpg/assist', {'task_id': 'live-open', 'combo_peak': 5000}, 400),
            ('/api/rpg/assist', {'task_id': 'live-open', 'combo_peak': True}, 400),
            ('/api/rpg/assist', {'task_id': '../escape'}, 400),
            ('/api/rpg/wild-kill', {'species_id': 'fake_dragon', 'tier': 1}, 400),
            ('/api/rpg/wild-kill', {'species_id': 'crystal_slime', 'tier': 9}, 400),
            ('/api/rpg/wild-kill', {'species_id': 'crystal_slime', 'tier': 1, 'combo': 500}, 400),
            ('/api/rpg/wild-kill', {'species_id': 'crystal_slime', 'tier': 1, 'combo': True}, 400),
            ('/api/rpg/sync-history', {'tasks': []}, 400),
            ('/api/rpg/reset-history-sync', {'force': True}, 400),
            ('/api/rpg/unknown', {}, 404),
        ]
        for path, payload, want_status in bad_requests:
            st_err, body_err = rpg.handle_rpg_post(path, payload, self.conn, config_dir=self.config_dir)
            self.assertEqual(st_err, want_status, msg=f'{path} {payload} -> {st_err} {body_err}')
            self.assertFalse(body_err['ok'])

        # 5. Sensitive payload rejection (422) constructed dynamically to keep repo clean.
        fake_secret = 'sk-' + 'a1b2c3d4e5f6g7h8'
        st_sec, body_sec = rpg.handle_rpg_post(
            '/api/rpg/player',
            {'name': fake_secret},
            self.conn,
            config_dir=self.config_dir,
        )
        self.assertEqual(st_sec, 422)
        self.assertEqual(body_sec['code'], 'sensitive')

        # 6. Unknown GET route returns 404, query string & list-valued query params work, bad limit -> 400.
        st_404, _ = rpg.handle_rpg_get('/api/rpg/nope', {}, self.conn)
        self.assertEqual(st_404, 404)
        st_lim, _ = rpg.handle_rpg_get('/api/rpg/leaderboard', {'limit': '999'}, self.conn)
        self.assertEqual(st_lim, 400)
        st_qs, body_qs = rpg.handle_rpg_get('/api/rpg/leaderboard', 'limit=5&ledger_limit=5', self.conn)
        self.assertEqual(st_qs, 200)
        self.assertTrue(body_qs['ok'])
        st_ql, body_ql = rpg.handle_rpg_get('/api/rpg/leaderboard', {'limit': ['5']}, self.conn)
        self.assertEqual(st_ql, 200)
        self.assertTrue(body_ql['ok'])

        # 7. Non-dict POST payload rejected with 400.
        for bad_body in (None, [], 'hello', 123):
            st_nd, body_nd = rpg.handle_rpg_post('/api/rpg/player', bad_body, self.conn)
            self.assertEqual(st_nd, 400)
            self.assertFalse(body_nd['ok'])

    def test_explicit_tasks_iso_timestamps_wild_t8_and_shorthand_skill(self):
        # Verify ISO-8601 Z timestamps (Python 3.9 compatible) and explicit tasks arg.
        tasks = [
            {
                'id': 'iso-hist',
                'project': 'delta',
                'title': 'Historical ISO task',
                'state': 'closed',
                'complexity': 'C1',
                'shipped_at': '2020-01-01T00:00:00Z',
            },
            {
                'id': 'iso-live',
                'project': 'delta',
                'title': 'Live ISO task',
                'state': 'closed',
                'complexity': 'C3',
                'priority': 0,
                'shipped_at': '2035-06-15T12:30:00Z',
            },
            {
                'id': 'iso-live-t6',
                'project': 'delta',
                'title': '[C2] P0 boss task',
                'state': 'closed',
                'priority': 0,
                'shipped_at': '2035-06-15T12:35:00Z',
            },
        ]
        res_live = rpg.sync_shipped_tasks_xp(self.conn, tasks=tasks, include_historical=False, now=BASE_NOW + 30)
        self.assertEqual(res_live['awarded_count'], 2)
        self.assertEqual(res_live['skipped_pre_activation'], 1)
        # T8 (900) + T6 (320) = 1220; both T6 and T8 count toward c3_kills (monster_tier >= 6).
        self.assertEqual(res_live['total_xp_awarded'], 1220)
        st_s, state_s = rpg.handle_rpg_get('/api/rpg/state', {}, self.conn, now=BASE_NOW + 35)
        self.assertEqual(st_s, 200)
        delta_adv = {a['project_id']: a for a in state_s['adventurers']}['delta']
        self.assertEqual(delta_adv['c3_kills'], 2)

        res_hist = rpg.sync_shipped_tasks_xp(self.conn, tasks=tasks, include_historical=True, now=BASE_NOW + 40)
        self.assertEqual(res_hist['awarded_count'], 1)
        self.assertEqual(res_hist['skipped_existing'], 2)
        self.assertEqual(res_hist['total_xp_awarded'], 65)

        # Wild T8 kill unlocks cosmic_crown_aura and levels up the Guild Master.
        st_w, wbody = rpg.handle_rpg_post(
            '/api/rpg/wild-kill',
            {'species_id': 'wild_mimic', 'tier': 8, 'combo': 25},
            self.conn,
            now=BASE_NOW + 50,
        )
        self.assertEqual(st_w, 200)
        self.assertIn('cosmic_crown_aura', wbody['player']['unlocked_cosmetics'])
        self.assertGreaterEqual(wbody['player']['level'], 2)

        # Shorthand custom skill spec (string delivery + string effects) validates cleanly.
        ok, norm, errs = rpg.validate_skill_spec({
            'id': 'pulse_chain_lite',
            'name': 'Pulse Chain Lite',
            'delivery': 'chain_jump',
            'effects': ['damage', 'stun'],
        })
        self.assertTrue(ok, msg=f'shorthand failed: {errs}')
        self.assertEqual(norm['delivery'], {'type': 'chain_jump'})
        self.assertEqual(norm['effects'], [{'type': 'damage', 'power': 1.0}, {'type': 'stun', 'power': 1.0}])

        # Float for integer-only delivery/effect params or out-of-range bounds are rejected.
        ok_bad, _, errs_bad = rpg.validate_skill_spec({
            'id': 'bad_bounds',
            'name': 'Bad Bounds',
            'delivery': {'type': 'chain_jump', 'jumps': 2.5},
            'effects': [{'type': 'damage', 'power': 99.0}],
        })
        self.assertFalse(ok_bad)
        self.assertGreaterEqual(len(errs_bad), 2)

        # Env var override for default_skills_path.
        custom_env = str(self.config_dir / 'env-skills.json')
        prev = os.environ.get('TT_RPG_SKILLS_PATH')
        os.environ['TT_RPG_SKILLS_PATH'] = custom_env
        try:
            self.assertEqual(rpg.default_skills_path(), Path(custom_env))
        finally:
            if prev is None:
                os.environ.pop('TT_RPG_SKILLS_PATH', None)
            else:
                os.environ['TT_RPG_SKILLS_PATH'] = prev


class RpgServerHttpTests(unittest.TestCase):
    """End-to-end HTTP tests hitting real server.py on an ephemeral port."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-http-')
        self.addCleanup(self.tmpdir.cleanup)
        self.db_path = Path(self.tmpdir.name) / 'tasks.sqlite3'
        self.skills_path = Path(self.tmpdir.name) / 'rpg-skills.json'
        self.hub_path = Path(self.tmpdir.name) / 'hub.sqlite3'
        self.pipe_path = Path(self.tmpdir.name) / 'pipelines.json'
        self.office_prefs_path = Path(self.tmpdir.name) / 'office.json'

        conn = _make_tt_db(self.db_path)
        now = int(time.time())
        _add_task(
            conn, 'alpha-c0', 'alpha', 'running', now - 120,
            title='[C0] Fix typo', priority=3, handoff_ref='complexity=C0|stage=dev',
        )
        _add_task(
            conn, 'beta-c2', 'beta', 'running', now - 300,
            title='[C2] Build feature API', priority=1, handoff_ref='complexity=C2|stage=dev',
        )
        _add_task(
            conn, 'gamma-c3', 'gamma', 'review', now - 600,
            title='[C3] Core architecture overhaul', priority=0, segment='ship',
            handoff_ref='complexity=C3|stage=review',
        )
        _add_task(
            conn, 'alpha-hist', 'alpha', 'closed', now - 86400 * 3,
            title='[C1] Historical shipped feature', priority=1,
            handoff_ref='complexity=C1|stage=ship',
        )
        _add_task(
            conn, 'gamma-hist', 'gamma', 'closed', now - 86400 * 2,
            title='[C3] Historical shipped epic', priority=0,
            handoff_ref='complexity=C3|stage=ship',
        )
        conn.commit()
        conn.close()

        self.srv = server_mod.bind(0)
        self.srv.database = str(self.db_path)
        self.srv.hub_db = str(self.hub_path)
        self.srv.pipelines_path = str(self.pipe_path)
        self.srv.office_prefs_path = str(self.office_prefs_path)
        self.srv.rpg_skills_path = str(self.skills_path)
        self.srv.static_dir = server_mod.STATIC
        self.srv.csrf = 'csrf-' + uuid.uuid4().hex
        self.srv.catalog_path = str(REPO / 'fixtures' / 'catalog.sample.json')
        self.srv.stop_event = threading.Event()
        self.srv.events_hub = events_mod.Hub(
            self.srv.database, self.srv.stop_event, tick=0.05,
            hub_db=self.srv.hub_db, pipelines_path=self.srv.pipelines_path,
            office_prefs_path=self.srv.office_prefs_path,
        ).start()
        server_mod.live(self.srv)
        self.thread = threading.Thread(
            target=self.srv.serve_forever, kwargs=dict(poll_interval=0.05), daemon=True,
        )
        self.thread.start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.addCleanup(server_mod.stop_live, self.srv)

    def _request(self, method, path, body=None, csrf=False, host_override=None):
        host = host_override or f'127.0.0.1:{self.srv.server_port}'
        headers = {'Host': host}
        if csrf:
            headers.update({
                'Origin': 'http://' + host,
                'X-CSRF-Token': self.srv.csrf,
                'Content-Type': 'application/json',
            })
        elif body is not None:
            headers['Content-Type'] = 'application/json'
        conn = http.client.HTTPConnection('127.0.0.1', self.srv.server_port, timeout=10)
        try:
            raw_body = None if body is None else json.dumps(body)
            conn.request(method, path, raw_body, headers)
            resp = conn.getresponse()
            raw = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            ctype = hdrs.get('content-type', '')
            parsed = json.loads(raw) if raw and ctype.startswith('application/json') else raw
            return resp.status, hdrs, parsed
        finally:
            conn.close()

    def test_shell_and_all_75_rpg_static_assets_and_security(self):
        # 1. Shell index.html includes navRpg, rpgView, and versioned rpg.css link.
        st_idx, _, raw_idx = self._request('GET', '/?view=rpg')
        self.assertEqual(st_idx, 200)
        html = raw_idx.decode('utf-8')
        self.assertIn('id="navRpg"', html)
        self.assertIn('魔導公會', html)
        self.assertIn('id="rpgView"', html)
        asset_ver = self.srv.asset_ver
        self.assertIn(f'/static/rpg/rpg.css?v={asset_ver}', html)

        # 2. Core JS, CSS (with ?v=<asset_ver>), manifest.json, walkmask.json, and world_map_night.png.
        core_urls = [
            (f'/static/rpg/rpg.css?v={asset_ver}', 'text/css; charset=utf-8'),
            ('/static/rpg/rpg-view.js', 'text/javascript; charset=utf-8'),
            ('/static/rpg/rpg-render.js', 'text/javascript; charset=utf-8'),
            ('/static/assets/rpg/manifest.json', 'application/json; charset=utf-8'),
            ('/static/assets/rpg/walkmask.json', 'application/json; charset=utf-8'),
            ('/static/assets/rpg/world_map_night.png', 'image/png'),
        ]
        for url, expected_ct in core_urls:
            st, hdrs, body = self._request('GET', url)
            self.assertEqual(st, 200, url)
            self.assertEqual(hdrs.get('content-type'), expected_ct, url)
            self.assertEqual(hdrs.get('cache-control'), 'no-cache', url)  # static: kept, revalidated by ETag (PR-4b)
            self.assertEqual(hdrs.get('content-security-policy'), server_mod.CSP, url)
            self.assertEqual(hdrs.get('x-content-type-options'), 'nosniff', url)
            self.assertEqual(hdrs.get('x-asset-version'), asset_ver, url)
            self.assertTrue(body, url)

            st_h, hdrs_h, body_h = self._request('HEAD', url)
            self.assertEqual(st_h, 200, f'HEAD {url}')
            self.assertEqual(body_h, b'')
            self.assertEqual(hdrs_h.get('x-asset-version'), asset_ver)

        # 3. Verify EVERY mask (9), paper-doll (47), and monster (18) PNG on disk returns 200 OK.
        rpg_assets_root = server_mod.STATIC / 'assets' / 'rpg'
        mask_pngs = sorted((rpg_assets_root / 'masks').glob('*.png'))
        doll_pngs = sorted((rpg_assets_root / 'paperdoll').glob('*.png'))
        mon_pngs = sorted((rpg_assets_root / 'monsters').glob('*.png'))
        self.assertEqual(len(mask_pngs), 9)
        self.assertEqual(len(doll_pngs), 47)
        self.assertEqual(len(mon_pngs), 18)

        for png in (*mask_pngs, *doll_pngs, *mon_pngs):
            rel = png.relative_to(rpg_assets_root).as_posix()
            url = f'/static/assets/rpg/{rel}'
            st, hdrs, body = self._request('GET', url)
            self.assertEqual(st, 200, url)
            self.assertEqual(hdrs.get('content-type'), 'image/png', url)
            self.assertTrue(body.startswith(b'\x89PNG\r\n\x1a\n'), url)

        # 4. Path traversal, unknown query params, fragments, and bad extensions are rejected.
        for bad in (
            '/static/rpg/../app.js',
            '/static/rpg/%2e%2e/app.js',
            '/static/rpg/rpg.css?evil=1',
            '/static/rpg/rpg.css#frag',
            '/static/assets/rpg/../../app.js',
            '/static/assets/rpg/secret.py',
        ):
            st_b, _, _ = self._request('GET', bad)
            self.assertIn(st_b, (400, 403, 404), bad)

    def test_all_rpg_get_and_post_http_endpoints(self):
        # 1. GET /api/rpg/state, /skills, /leaderboard, /bestiary
        st, _, state = self._request('GET', '/api/rpg/state')
        self.assertEqual(st, 200)
        self.assertTrue(state['ok'])
        self.assertEqual(state['player']['level'], 1)
        self.assertGreaterEqual(state['world_summary']['active_monster_count'], 3)
        self.assertGreaterEqual(state['world_summary']['pending_historical_ships'], 2)

        st, _, skills = self._request('GET', '/api/rpg/skills')
        self.assertEqual(st, 200)
        self.assertTrue(skills['ok'])
        self.assertGreaterEqual(len(skills['skills']), 20)

        st, _, skills_f = self._request('GET', '/api/rpg/skills?delivery=melee_arc')
        self.assertEqual(st, 200)
        self.assertTrue(all(s['delivery']['type'] == 'melee_arc' for s in skills_f['skills']))

        st, _, lb = self._request('GET', '/api/rpg/leaderboard?limit=10&ledger_limit=10')
        self.assertEqual(st, 200)
        self.assertTrue(lb['ok'])

        st, _, bestiary = self._request('GET', '/api/rpg/bestiary')
        self.assertEqual(st, 200)
        self.assertEqual(bestiary['total_species'], 16)

        # 2. Security: POST without CSRF or with bad Host rejected with 403.
        self.assertEqual(self._request('POST', '/api/rpg/player', {'name': 'Hacker'}, csrf=False)[0], 403)
        self.assertEqual(self._request('GET', '/api/rpg/state', host_override='evil.test')[0], 403)

        # 3. POST /api/rpg/player (wardrobe persistence)
        st, _, p_res = self._request(
            'POST',
            '/api/rpg/player',
            {
                'class_id': 'arcane_gent',
                'paperdoll': {
                    'hair_style': 'dreadlocks',
                    'headwear': 'fedora',
                    'top_style': 'black_suit',
                    'bottom_style': 'ripped_jeans_boots',
                },
            },
            csrf=True,
        )
        self.assertEqual(st, 200)
        self.assertEqual(p_res['player']['paperdoll']['hair_style'], 'dreadlocks')
        self.assertEqual(p_res['player']['paperdoll']['headwear'], 'fedora')

        # 4. POST /api/rpg/adventurer
        st, _, a_res = self._request(
            'POST',
            '/api/rpg/adventurer',
            {'project_id': 'alpha', 'display_name': 'Alpha Runner', 'class_id': 'street_blade'},
            csrf=True,
        )
        self.assertEqual(st, 200)
        self.assertEqual(a_res['adventurer']['display_name'], 'Alpha Runner')

        # 5. POST /api/rpg/assist
        st, _, as_res = self._request(
            'POST',
            '/api/rpg/assist',
            {'task_id': 'gamma-c3', 'combo_peak': 14, 'shield_broken': True},
            csrf=True,
        )
        self.assertEqual(st, 200)
        self.assertEqual(as_res['assist']['bonus_pct'], 15)

        # 6. POST /api/rpg/wild-kill
        st, _, wk_res = self._request(
            'POST',
            '/api/rpg/wild-kill',
            {'species_id': 'wild_mimic', 'tier': 8, 'combo': 8},
            csrf=True,
        )
        self.assertEqual(st, 200)
        self.assertGreater(wk_res['player']['xp'], 0)
        self.assertGreater(wk_res['player']['crystals'], 0)

        # 7. POST /api/rpg/sync-history (credits historical, idempotent on replay) & reset-history-sync
        st, _, syn1 = self._request('POST', '/api/rpg/sync-history', {'include_historical': True}, csrf=True)
        self.assertEqual(st, 200)
        self.assertEqual(syn1['awarded_count'], 2)
        self.assertGreater(syn1['total_xp_awarded'], 0)

        st, _, syn2 = self._request('POST', '/api/rpg/sync-history', {'include_historical': True}, csrf=True)
        self.assertEqual(st, 200)
        self.assertEqual(syn2['awarded_count'], 0)

        st, _, rst = self._request('POST', '/api/rpg/reset-history-sync', {}, csrf=True)
        self.assertEqual(st, 200)
        self.assertEqual(rst['reverted_tasks'], 2)

        # 8. POST /api/rpg/skills/custom -> 201, appears in GET /api/rpg/skills, equippable on Q
        st, _, sk_res = self._request(
            'POST',
            '/api/rpg/skills/custom',
            {
                'id': 'http_prism_lance',
                'name': 'HTTP Prism Lance',
                'name_zh': '稜鏡光槍',
                'class_id': 'universal',
                'slot_hint': 'Q',
                'cooldown_ms': 3200,
                'range_px': 260,
                'delivery': {'type': 'line_pierce', 'width_px': 36},
                'effects': [{'type': 'damage', 'power': 1.6}, {'type': 'shield_break', 'power': 1.8}],
                'vfx': {'preset': 'beam', 'color': '#00e5ff', 'hit_stop_ms': 40, 'screen_shake': 4.0},
            },
            csrf=True,
        )
        self.assertEqual(st, 201)
        self.assertEqual(sk_res['skill']['id'], 'http_prism_lance')

        st, _, skills_after = self._request('GET', '/api/rpg/skills')
        self.assertEqual(st, 200)
        self.assertIn('http_prism_lance', {s['id'] for s in skills_after['skills']})

        st, _, eq_res = self._request('POST', '/api/rpg/player', {'loadout': {'Q': 'http_prism_lance'}}, csrf=True)
        self.assertEqual(st, 200)
        self.assertEqual(eq_res['player']['loadout']['Q'], 'http_prism_lance')


def _make_full_tt_db(path: Path) -> None:
    """A database migrated the way a real install is: the enriched task read (complexity, stage, pr_ci,
    live_state, unmet_deps) works on it, which the bare schema of ``_make_tt_db`` does not allow."""
    conn = sqlite3.connect(str(path))
    conn.executescript(SCHEMA_SQL)
    conn.commit()
    conn.close()
    migrate.ensure_migrated(path)
    projects.apply_004(path)
    migrate.ensure_req_groups(path)


def _add_full_task(conn, task_id, project, title, state, priority, segment, last_at, **extra):
    row = {
        'id': task_id, 'project': project, 'title': title, 'state': state, 'driver': 'dispatcher',
        'next_action': 'continue', 'last_action': 'updated', 'last_at': last_at, 'check_at': last_at + 86400,
        'priority': priority, 'segment': segment, 'runner': 'unknown', 'handoff_ref': '', 'wait_for': '',
    }
    row.update(extra)
    conn.execute(f"INSERT INTO task({','.join(row)}) VALUES ({','.join('?' * len(row))})", tuple(row.values()))


def _ledger_rows(conn, like='%'):
    return conn.execute('SELECT COUNT(*) FROM rpg_xp_ledger WHERE source_key LIKE ?', (like,)).fetchone()[0]


class RpgInputHardeningTests(unittest.TestCase):
    """S1-S4: what a client may claim about a wild kill, an assist mark and an adventurer."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-s14-')
        self.addCleanup(self.tmpdir.cleanup)
        self.db_path = Path(self.tmpdir.name) / 'tasks.sqlite3'
        self.conn = _make_tt_db(self.db_path)
        self.addCleanup(self.conn.close)
        _add_task(self.conn, 'open-1', 'alpha', 'running', BASE_NOW + 10, handoff_ref='complexity=C2')
        _add_task(self.conn, 'closed-1', 'alpha', 'closed', BASE_NOW - 3600, handoff_ref='complexity=C1')
        self.conn.commit()
        rpg.ensure_rpg_schema(self.conn, now=BASE_NOW)
        self.before_tt = _snapshot_non_rpg_tables(self.conn)

    def _post(self, path, payload, now=BASE_NOW + 100):
        return rpg.handle_rpg_post(path, payload, self.conn, now=now)

    def _player(self):
        return dict(zip(('xp', 'gold', 'crystals', 'cosmetics'), self.conn.execute(
            'SELECT xp, gold, crystals, unlocked_cosmetics_json FROM rpg_player_profile WHERE id=1').fetchone()))

    def test_s1_wild_kill_reward_tier_is_the_species_own_tier(self):
        # A slime claiming to be a T8: refused, and nothing is paid
        for bad_tier in (8, 2, 0, 9, -1, '1', 1.0, True):
            st, body = self._post('/api/rpg/wild-kill', {'species_id': 'crystal_slime', 'tier': bad_tier})
            self.assertEqual((st, body['code']), (400, 'invalid_tier'), msg=f'tier={bad_tier!r}')
        self.assertEqual(_ledger_rows(self.conn), 0)
        self.assertEqual(self._player()['xp'], 0)
        self.assertNotIn('cosmic_crown_aura', self._player()['cosmetics'])

        # No tier sent: the species table decides (T1 slime = 15 XP * 0.5 -> 8)
        st, body = self._post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'})
        self.assertEqual(st, 200)
        self.assertEqual((body['reward']['tier'], body['reward']['xp_delta']), (1, 8))
        # The right tier sent: same reward, never more
        st, body = self._post('/api/rpg/wild-kill', {'species_id': 'crystal_slime', 'tier': 1})
        self.assertEqual((st, body['reward']['tier'], body['reward']['xp_delta']), (200, 1, 8))
        self.assertEqual(
            self.conn.execute('SELECT DISTINCT monster_tier FROM rpg_xp_ledger').fetchall(), [(1,)])
        self.assertEqual(self.conn.execute(
            "SELECT tier FROM rpg_bestiary_kills WHERE species_id='crystal_slime'").fetchone()[0], 1)
        # Every wild species pays by its own tier
        for species_id in sorted(rpg.WILD_KILL_SPECIES):
            st, body = self._post('/api/rpg/wild-kill', {'species_id': species_id})
            self.assertEqual((st, body['reward']['tier']), (200, rpg.MONSTER_SPECIES[species_id]['tier']), msg=species_id)
        self.assertEqual(_snapshot_non_rpg_tables(self.conn), self.before_tt)

    def test_s2_wild_kill_refuses_boss_species(self):
        self.assertEqual(rpg.WILD_KILL_SPECIES, frozenset({
            'crystal_slime', 'glitch_wisp', 'rift_goblin', 'brass_sapper', 'rune_skeleton', 'crystal_wolf',
            'obsidian_golem', 'shadow_twinblade', 'abyssal_knight', 'void_warlock', 'wild_mimic',
        }))
        bosses = sorted(set(rpg.MONSTER_SPECIES) - rpg.WILD_KILL_SPECIES)
        self.assertEqual(bosses, ['astral_overlord', 'crimson_archduke', 'inferno_mech', 'thunder_wyvern', 'void_dragon'])
        for species_id in bosses:
            for payload in ({'species_id': species_id}, {'species_id': species_id, 'tier': rpg.MONSTER_SPECIES[species_id]['tier']}):
                st, body = self._post('/api/rpg/wild-kill', payload)
                self.assertEqual((st, body['code']), (400, 'not_wild_species'), msg=str(payload))
        self.assertEqual(_ledger_rows(self.conn), 0)
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM rpg_bestiary_kills').fetchone()[0], 0)
        self.assertNotIn('cosmic_crown_aura', self._player()['cosmetics'])
        # The mimic is the T8 of the wild track and still pays as one
        st, body = self._post('/api/rpg/wild-kill', {'species_id': 'wild_mimic'})
        self.assertEqual((st, body['reward']['tier']), (200, 8))
        self.assertIn('cosmic_crown_aura', body['player']['unlocked_cosmetics'])

    def test_s3_wild_kill_request_id_is_idempotent(self):
        rid = str(uuid.uuid4())
        kill = {'species_id': 'crystal_wolf', 'tier': 3, 'combo': 4, 'request_id': rid}
        st1, first = self._post('/api/rpg/wild-kill', kill, now=BASE_NOW + 100)
        self.assertEqual((st1, first['replayed'], first['source_key']), (200, False, f'wild:{rid}'))
        after_first = self._player()

        # The same request again (a lost answer, a retried 503): 200, replayed, and not one point more
        for attempt in range(3):
            st, again = self._post('/api/rpg/wild-kill', kill, now=BASE_NOW + 200 + attempt)
            self.assertEqual((st, again['replayed']), (200, True))
            self.assertEqual(again['reward'], first['reward'])
            self.assertEqual(again['source_key'], first['source_key'])
            self.assertEqual(again['player']['xp'], first['player']['xp'])
            self.assertEqual(again['bestiary_entry']['kill_count'], 1)
        self.assertEqual(self._player(), after_first)
        self.assertEqual(_ledger_rows(self.conn), 1)

        # A different id is a different kill and adds up normally
        st2, second = self._post('/api/rpg/wild-kill', dict(kill, request_id=str(uuid.uuid4())))
        self.assertEqual((st2, second['replayed']), (200, False))
        self.assertEqual(second['player']['xp'], first['player']['xp'] + first['reward']['xp_delta'])
        self.assertEqual(second['bestiary_entry']['kill_count'], 2)
        self.assertEqual(_ledger_rows(self.conn), 2)
        # No id at all keeps working, each post its own kill
        for _ in range(2):
            st, body = self._post('/api/rpg/wild-kill', {'species_id': 'crystal_wolf', 'combo': 4})
            self.assertEqual((st, body['replayed']), (200, False))
        self.assertEqual(_ledger_rows(self.conn), 4)

        # The id is spent: another kill under it is a conflict, not a silent replay
        for other in (dict(kill, species_id='crystal_slime', tier=1), dict(kill, combo=9)):
            st, body = self._post('/api/rpg/wild-kill', other)
            self.assertEqual((st, body['code']), (409, 'request_conflict'), msg=str(other))
        # Malformed ids never reach the ledger
        for bad in ('', 'a b', 'x' * 65, 'semi;colon', '../up', None, 7, ['a']):
            st, body = self._post('/api/rpg/wild-kill', dict(kill, request_id=bad))
            self.assertEqual((st, body['code']), (400, 'invalid_request_id'), msg=repr(bad))
        self.assertEqual(_ledger_rows(self.conn), 4)
        self.assertEqual(self._player()['xp'], sum(
            r[0] for r in self.conn.execute("SELECT xp_delta FROM rpg_xp_ledger WHERE target_type='player'")))
        self.assertEqual(_snapshot_non_rpg_tables(self.conn), self.before_tt)

    def test_s4_assist_needs_an_open_task_and_an_adventurer_a_known_project(self):
        mark = {'combo_peak': 9, 'shield_broken': True}
        st, body = self._post('/api/rpg/assist', dict(mark, task_id='no-such-task-zzz'))
        self.assertEqual((st, body['code']), (404, 'unknown_task'))
        st, body = self._post('/api/rpg/assist', dict(mark, task_id='closed-1'))
        self.assertEqual((st, body['code']), (409, 'task_closed'))
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM rpg_assist_marks').fetchone()[0], 0)
        st, body = self._post('/api/rpg/assist', dict(mark, task_id='open-1'))
        self.assertEqual((st, body['assist']['task_id']), (200, 'open-1'))
        # A mark nobody could place is a bonus nobody gets: closed-1 syncs at its plain reward
        res = rpg.sync_shipped_tasks_xp(self.conn, include_historical=True, now=BASE_NOW + 300)
        self.assertEqual([(a['task_id'], a['assisted'], a['xp_delta']) for a in res['awarded']], [('closed-1', False, 65)])
        self.assertEqual(_ledger_rows(self.conn, 'assist:%'), 0)

        # Adventurers: only for a project the tracker has
        for ghost in ('ghost_project_x', 'player', 'Alpha'):
            st, body = self._post('/api/rpg/adventurer', {'project_id': ghost, 'display_name': 'Ghost'})
            self.assertEqual((st, body['code']), (404, 'unknown_project'), msg=ghost)
        self.assertEqual(self.conn.execute(
            "SELECT project_id FROM rpg_adventurers ORDER BY project_id").fetchall(), [('alpha',)])
        st, body = self._post('/api/rpg/adventurer', {'project_id': 'alpha', 'display_name': 'Alpha Runner'})
        self.assertEqual((st, body['adventurer']['display_name']), (200, 'Alpha Runner'))
        st, lb = rpg.handle_rpg_get('/api/rpg/leaderboard', {}, self.conn)
        self.assertEqual((st, [a['project_id'] for a in lb['adventurers']]), (200, ['alpha']))
        # A project registered in the `project` table counts before it has any task
        self.conn.execute('CREATE TABLE project (id TEXT PRIMARY KEY NOT NULL)')
        self.conn.execute("INSERT INTO project(id) VALUES ('registered-only')")
        self.conn.commit()
        st, body = self._post('/api/rpg/adventurer', {'project_id': 'registered-only'})
        self.assertEqual((st, body['adventurer']['project_id']), (200, 'registered-only'))

    def test_task_table_missing_means_no_task_and_no_project(self):
        bare = sqlite3.connect(':memory:', isolation_level=None)
        self.addCleanup(bare.close)
        st, body = rpg.handle_rpg_post('/api/rpg/assist', {'task_id': 'any-1'}, bare)
        self.assertEqual((st, body['code']), (404, 'unknown_task'))
        st, body = rpg.handle_rpg_post('/api/rpg/adventurer', {'project_id': 'any'}, bare)
        self.assertEqual((st, body['code']), (404, 'unknown_project'))
        # A refused request leaves nothing behind, not even the tables it would have needed
        self.assertFalse(rpg._all_rpg_tables_exist(bare))
        rpg.ensure_rpg_schema(bare, now=BASE_NOW)
        self.assertEqual(bare.execute('SELECT COUNT(*) FROM rpg_adventurers').fetchone()[0], 0)
        self.assertEqual(bare.execute('SELECT COUNT(*) FROM rpg_assist_marks').fetchone()[0], 0)


class RpgClassificationTests(unittest.TestCase):
    """The classification /api/rpg/state hands to the page: real signal fields, six stage segments."""

    def setUp(self):
        self.ROW = {
            'id': 'T-x', 'project': 'alpha', 'title': '[C1] T-x', 'state': 'running', 'priority': 2,
            'complexity': 'C1', 'stage': 'dev', 'unmet': [], 'unmet_deps': [], 'pr_ci': None,
            'live_state': 'live', 'wait_for': '',
        }

    def _affixes(self, **extra):
        return rpg.classify_task_monster(dict(self.ROW, **extra), now=BASE_NOW)['affixes']

    def test_affixes_follow_the_real_signal_fields(self):
        self.assertEqual(self._affixes(), [])
        # sealed: the dependency list decides when the row has one
        self.assertEqual(self._affixes(unmet_deps=['T-1']), ['sealed'])
        self.assertEqual(self._affixes(unmet_deps=['T-1'], live_state='queued', state='waiting'), ['sealed'])
        self.assertEqual(self._affixes(live_state='queued'), [], 'a stale queued with an empty list is not sealed')
        self.assertEqual(self._affixes(state='waiting', live_state='waiting', wait_for='upstream dep'), [])
        row_without_list = {k: v for k, v in self.ROW.items() if k != 'unmet_deps'}
        self.assertEqual(rpg.classify_task_monster(dict(row_without_list, live_state='queued'))['affixes'], ['sealed'])
        # cursed: the CI field
        for failed in ('fail', 'failed', 'failure', 'FAIL'):
            self.assertEqual(self._affixes(pr_ci=failed), ['cursed'], msg=failed)
        for fine in ('pass', 'pending', 'conflict', 'merged', 'unknown', '', None):
            self.assertEqual(self._affixes(pr_ci=fine), [], msg=repr(fine))
        # free text on a sensed row never curses it (only the raw-row fallback reads text)
        self.assertEqual(self._affixes(last_action='unblocked after error triage', handoff_ref='stall_reason=blocked'), [])
        # enraged: blocked, stalled, starved
        self.assertEqual(self._affixes(state='blocked', live_state='idle'), ['enraged'])
        self.assertEqual(self._affixes(live_state='stalled'), ['enraged'])
        self.assertEqual(self._affixes(live_state='starved'), ['enraged'])
        for calm in ('live', 'waiting', 'idle'):
            self.assertEqual(self._affixes(live_state=calm), [], msg=calm)
        self.assertEqual(self._affixes(unmet_deps=['T-1'], pr_ci='fail', live_state='stalled'), ['sealed', 'cursed', 'enraged'])
        # awaiting decision: a flag, not an affix
        for extra, want in (({'state': 'decision'}, True), ({'wait_for': 'owner'}, True), ({}, False), ({'wait_for': 'T-1'}, False)):
            got = rpg.classify_task_monster(dict(self.ROW, **extra))
            self.assertEqual((got['awaiting_decision'], got['affixes']), (want, []), msg=str(extra))
        # a raw table row (no sensing fields) keeps the older heuristics
        raw = {'id': 'raw-1', 'title': 'raw', 'state': 'waiting', 'wait_for': 'upstream'}
        self.assertEqual(rpg.classify_task_monster(raw)['affixes'], ['sealed'])

    def test_six_stage_segments(self):
        self.assertEqual(rpg.STAGE_ORDER, ('plan', 'dev', 'test', 'review', 'c3', 'deploy'))
        self.assertEqual([rpg.stage_progress(st) for st in rpg.STAGE_ORDER], [
            {'stage_index': 0, 'stage_hp_ratio': 1.0},
            {'stage_index': 1, 'stage_hp_ratio': 0.8333},
            {'stage_index': 2, 'stage_hp_ratio': 0.6667},
            {'stage_index': 3, 'stage_hp_ratio': 0.5},
            {'stage_index': 4, 'stage_hp_ratio': 0.3333},
            {'stage_index': 5, 'stage_hp_ratio': 0.1667},
        ])
        self.assertEqual(rpg.stage_progress('ship'), {'stage_index': 5, 'stage_hp_ratio': 0.0})
        self.assertEqual(rpg.stage_progress('nonsense'), {'stage_index': 0, 'stage_hp_ratio': 1.0})
        cases = [
            ({'stage': 'spec', 'state': 'ready'}, 'plan'),
            ({'stage': 'plan'}, 'plan'),
            ({'stage': '', 'state': 'draft'}, 'plan'),
            ({'stage': 'dev'}, 'dev'),
            ({'stage': 'build'}, 'dev'),
            ({'stage': ''}, 'dev'),
            ({'stage': 'test'}, 'test'),
            ({'stage': 'ci'}, 'test'),
            ({'stage': '', 'segment': 'qa-pass'}, 'test'),
            ({'stage': '', 'last_action': 'pytest green'}, 'test'),
            ({'stage': 'review'}, 'review'),
            ({'stage': '', 'state': 'review'}, 'review'),
            ({'stage': '', 'segment': 'audit'}, 'review'),
            ({'stage': 'architect'}, 'c3'),
            ({'stage': 'c3'}, 'c3'),
            ({'stage': '', 'state': 'decision'}, 'c3'),
            ({'stage': '', 'state': 'review', 'risk_tier': 'C3'}, 'c3'),
            ({'stage': 'deploy'}, 'deploy'),
            ({'stage': 'sre'}, 'deploy'),
            ({'stage': 'dev', 'live_stage': 'sre'}, 'deploy'),
            ({'stage': 'dev', 'state': 'closed'}, 'ship'),
            ({'stage': 'done'}, 'ship'),
        ]
        for extra, want in cases:
            row = dict(self.ROW, **extra)
            self.assertEqual(rpg.derive_task_stage(row), want, msg=str(extra))
            got = rpg.classify_task_monster(row)
            self.assertEqual(got['stage'], want)
            self.assertEqual({k: got[k] for k in ('stage_index', 'stage_hp_ratio')}, rpg.stage_progress(want))
        got = rpg.classify_task_monster(self.ROW)
        self.assertEqual(got['reward_xp'], got['xp_reward'])


class RpgWriteRetryAndSchemaOnceTests(unittest.TestCase):
    """A6: every RPG write runs in one transaction behind the site-wide busy backoff; DDL once per file."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-retry-')
        self.addCleanup(self.tmpdir.cleanup)
        self.db_path = Path(self.tmpdir.name) / 'tasks.sqlite3'
        seed = _make_tt_db(self.db_path)
        _add_task(seed, 'open-1', 'alpha', 'running', BASE_NOW + 10, handoff_ref='complexity=C2')
        seed.commit()
        seed.close()
        self.addCleanup(self._forget)

    def _forget(self):
        with rpg._SCHEMA_READY_LOCK:
            rpg._SCHEMA_READY.clear()

    def _patch_backoff_sleep(self, real=False):
        """Record the backoff sleeps of rpg.py, and only of rpg.py: the process-wide ``time.sleep`` (other
        threads use it) is left alone. With ``real`` the sleep still happens."""
        slept = []

        def sleep(sec):
            slept.append(sec)
            if real:
                time.sleep(sec)

        shim = types.SimpleNamespace(**{k: getattr(time, k) for k in dir(time) if not k.startswith('__')})
        shim.sleep = sleep
        patcher = mock.patch.object(rpg, 'time', shim)
        patcher.start()
        self.addCleanup(patcher.stop)
        return slept

    def _server_conn(self):
        """A write connection opened the way the UI server opens one per POST."""
        conn = store_mod.connection(str(self.db_path), False)
        self.addCleanup(conn.close)
        return conn

    def _hold_write_lock(self, seconds):
        """Hold the write lock from another connection for ``seconds``; returns once the lock is taken."""
        taken, release = threading.Event(), threading.Event()

        def run():
            other = sqlite3.connect(str(self.db_path), isolation_level=None, timeout=5)
            try:
                other.execute('BEGIN IMMEDIATE')
                taken.set()
                release.wait(seconds)
                other.execute('COMMIT')
            finally:
                other.close()

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.assertTrue(taken.wait(5))
        self.addCleanup(thread.join, 10)
        self.addCleanup(release.set)
        return release

    def test_a_busy_database_is_waited_out_and_the_write_lands_exactly_once(self):
        conn = self._server_conn()
        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        self._hold_write_lock(0.45)  # longer than one 0.25 s connect timeout: the first attempt must fail
        started = time.monotonic()
        res = rpg.record_wild_kill(conn, 'crystal_slime', combo=2, now=BASE_NOW + 5)
        waited = time.monotonic() - started
        self.assertTrue(res['ok'])
        self.assertGreater(waited, 0.3, 'it really had to wait for the lock')
        self.assertEqual(_ledger_rows(conn), 1)
        self.assertEqual(conn.execute('SELECT xp FROM rpg_player_profile').fetchone()[0], res['reward']['xp_delta'])
        self.assertEqual(conn.execute('SELECT kill_count FROM rpg_bestiary_kills').fetchone()[0], 1)

    def test_every_write_entry_point_waits_out_a_busy_database(self):
        conn = self._server_conn()
        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        writes = [
            ('/api/rpg/wild-kill', {'species_id': 'glitch_wisp'}),
            ('/api/rpg/assist', {'task_id': 'open-1', 'combo_peak': 3}),
            ('/api/rpg/player', {'name': 'Busy Master'}),
            ('/api/rpg/adventurer', {'project_id': 'alpha', 'display_name': 'Busy Runner'}),
            ('/api/rpg/sync-history', {'include_historical': True}),
            ('/api/rpg/reset-history-sync', {}),
        ]
        for path, payload in writes:
            release = self._hold_write_lock(0.3)
            st, body = rpg.handle_rpg_post(path, payload, conn, now=BASE_NOW + 9)
            release.set()
            self.assertEqual((st, body.get('ok')), (200, True), msg=f'{path}: {body}')
        self.assertEqual(conn.execute('SELECT name FROM rpg_player_profile').fetchone()[0], 'Busy Master')
        self.assertEqual(conn.execute('SELECT display_name FROM rpg_adventurers').fetchone()[0], 'Busy Runner')

    def test_a_database_busy_past_the_whole_backoff_raises_busy_and_writes_nothing(self):
        conn = self._server_conn()
        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        release = self._hold_write_lock(30)
        sleeps = self._patch_backoff_sleep(real=True)
        with self.assertRaises(sqlite3.OperationalError) as caught:
            rpg.handle_rpg_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'}, conn, now=BASE_NOW + 5)
        self.assertTrue(dbconn.busy(caught.exception), 'the error the HTTP layer turns into 503 + Retry-After')
        self.assertEqual(sleeps, [0.05, 0.1, 0.2, 0.4], 'the same ladder as every other UI write path')
        self.assertFalse(conn.in_transaction)
        release.set()
        time.sleep(0.05)
        self.assertEqual(_ledger_rows(conn), 0)
        self.assertEqual(conn.execute('SELECT xp FROM rpg_player_profile').fetchone()[0], 0)

    def test_a_busy_error_inside_the_transaction_is_rolled_back_before_the_retry(self):
        conn = self._server_conn()
        real_tx = rpg._record_wild_kill_tx
        calls = []

        def flaky(*args):
            result = real_tx(*args)  # every row of the kill is written ...
            calls.append(1)
            if len(calls) <= 2:
                raise sqlite3.OperationalError('database is locked')  # ... then the commit finds the file busy
            return result

        sleeps = self._patch_backoff_sleep()
        with mock.patch.object(rpg, '_record_wild_kill_tx', flaky):
            res = rpg.record_wild_kill(conn, 'crystal_wolf', combo=5, request_id='retry-1', now=BASE_NOW + 5)
        self.assertEqual((len(calls), sleeps), (3, [0.05, 0.1]))
        self.assertEqual(res['replayed'], False, 'the rolled-back attempts left no row to replay')
        self.assertEqual(_ledger_rows(conn), 1)
        self.assertEqual(conn.execute('SELECT xp FROM rpg_player_profile').fetchone()[0], res['reward']['xp_delta'])
        self.assertEqual(conn.execute('SELECT kill_count FROM rpg_bestiary_kills').fetchone()[0], 1)

        # An error that is not lock contention is not retried and is not swallowed
        boom = []

        def broken(*args):
            boom.append(1)
            raise sqlite3.OperationalError('no such column: nope')

        with mock.patch.object(rpg, '_record_wild_kill_tx', broken), self.assertRaises(sqlite3.OperationalError):
            rpg.record_wild_kill(conn, 'crystal_wolf', now=BASE_NOW + 6)
        self.assertEqual((len(boom), sleeps), (1, [0.05, 0.1]), 'one attempt, no further sleep')
        self.assertEqual(_ledger_rows(conn), 1)

    def test_inside_a_callers_transaction_there_is_one_attempt_and_the_caller_keeps_control(self):
        conn = self._server_conn()
        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        conn.execute('BEGIN IMMEDIATE')
        rpg.record_wild_kill(conn, 'crystal_slime', now=BASE_NOW + 1)
        attempts = []

        def always_busy(*args):
            attempts.append(1)
            raise sqlite3.OperationalError('database is locked')

        slept = self._patch_backoff_sleep()
        with mock.patch.object(rpg, '_record_wild_kill_tx', always_busy), self.assertRaises(sqlite3.OperationalError):
            rpg.record_wild_kill(conn, 'crystal_slime', now=BASE_NOW + 2)
        self.assertEqual((len(attempts), slept), (1, []))
        self.assertTrue(conn.in_transaction, 'the caller still owns its transaction')
        self.assertEqual(_ledger_rows(conn), 1, 'and the work it did before is still there')
        conn.execute('ROLLBACK')
        self.assertEqual(_ledger_rows(conn), 0)

    def _traced_post(self, path, payload):
        conn = store_mod.connection(str(self.db_path), False)
        statements = []
        conn.set_trace_callback(statements.append)
        try:
            st, body = rpg.handle_rpg_post(path, payload, conn, now=BASE_NOW + 20)
        finally:
            conn.set_trace_callback(None)
            conn.close()
        return st, body, statements

    def test_schema_ddl_runs_once_per_database_file_and_a_post_takes_the_write_lock_once(self):
        key_conn = self._server_conn()
        key = rpg._schema_cache_key(key_conn)
        self.assertEqual(key[0], os.path.realpath(self.db_path))
        self.assertNotIn(key, rpg._SCHEMA_READY)

        # First write on a fresh file: tables and the kill in ONE transaction
        st, _, first = self._traced_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'})
        self.assertEqual(st, 200)
        self.assertEqual(sum(1 for q in first if q.startswith('BEGIN IMMEDIATE')), 1)
        self.assertEqual(sum(1 for q in first if q.lstrip().startswith('CREATE TABLE')), 5)
        self.assertIn(key, rpg._SCHEMA_READY)

        # Every later POST: no DDL, no schema probe, one BEGIN IMMEDIATE and one COMMIT
        for path, payload in (
            ('/api/rpg/wild-kill', {'species_id': 'crystal_slime'}),
            ('/api/rpg/assist', {'task_id': 'open-1'}),
            ('/api/rpg/player', {'name': 'Once'}),
            ('/api/rpg/adventurer', {'project_id': 'alpha'}),
            ('/api/rpg/sync-history', {}),
            ('/api/rpg/reset-history-sync', {}),
        ):
            st, body, trace = self._traced_post(path, payload)
            self.assertEqual(st, 200, msg=f'{path}: {body}')
            self.assertEqual([q for q in trace if q.startswith(('BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT'))],
                             ['BEGIN IMMEDIATE', 'COMMIT'], msg=path)
            self.assertEqual([q for q in trace if 'CREATE ' in q or 'INSERT OR IGNORE INTO rpg_player_profile' in q], [], msg=path)
            self.assertEqual([q for q in trace if "name LIKE 'rpg_%'" in q], [], msg=f'{path}: schema probe skipped')

        # A new process (nothing remembered) runs the idempotent DDL once more on its first write: an index
        # that went missing is back, and the data is untouched
        other = sqlite3.connect(str(self.db_path))
        self.addCleanup(other.close)
        other.execute('DROP INDEX idx_rpg_xp_ledger_created')
        other.commit()
        rows_before = _ledger_rows(other)
        self._forget()
        st, _, trace = self._traced_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'})
        self.assertEqual(st, 200)
        self.assertEqual(sum(1 for q in trace if q.startswith('BEGIN IMMEDIATE')), 1)
        self.assertEqual(other.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name LIKE 'idx_rpg_%'").fetchone()[0], 2)
        self.assertEqual(_ledger_rows(other), rows_before + 1)
        st, _, trace = self._traced_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'})
        self.assertEqual((st, [q for q in trace if 'CREATE ' in q]), (200, []))

        # A memory database has no file to remember
        mem = sqlite3.connect(':memory:', isolation_level=None)
        self.addCleanup(mem.close)
        self.assertIsNone(rpg._schema_cache_key(mem))
        rpg.record_wild_kill(mem, 'crystal_slime', now=BASE_NOW)
        self.assertEqual(len(rpg._SCHEMA_READY), 1)

    def test_a_schema_built_inside_a_callers_transaction_is_not_remembered(self):
        conn = self._server_conn()
        conn.execute('BEGIN')
        rpg.ensure_rpg_schema(conn, now=BASE_NOW)
        rpg.record_wild_kill(conn, 'crystal_slime', now=BASE_NOW + 1)
        self.assertEqual(len(rpg._SCHEMA_READY), 0)
        conn.execute('ROLLBACK')  # the caller changed its mind: the tables are gone again
        self.assertFalse(rpg._all_rpg_tables_exist(conn))
        st, body = rpg.handle_rpg_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'}, conn, now=BASE_NOW + 2)
        self.assertEqual((st, body['bestiary_entry']['kill_count']), (200, 1))

    def test_tables_dropped_or_file_replaced_behind_the_mark_are_rebuilt_by_the_next_write(self):
        st, _, _ = self._traced_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'})
        self.assertEqual((st, len(rpg._SCHEMA_READY)), (200, 1))

        # 1. Somebody drops the RPG tables (a manual reset): the next POST rebuilds them and still lands
        other = sqlite3.connect(str(self.db_path))
        for table in sorted(rpg._RPG_TABLES):
            other.execute(f'DROP TABLE {table}')
        other.commit()
        st, body, trace = self._traced_post('/api/rpg/wild-kill', {'species_id': 'crystal_wolf', 'request_id': 'after-drop'})
        self.assertEqual((st, body['replayed'], body['bestiary_entry']['kill_count']), (200, False, 1), msg=str(body))
        self.assertEqual(sum(1 for q in trace if q.lstrip().startswith('CREATE TABLE')), 5)
        self.assertEqual(_ledger_rows(other), 1)
        # ... a read sees it too, and so does a read that comes first after a drop
        for table in sorted(rpg._RPG_TABLES):
            other.execute(f'DROP TABLE {table}')
        other.commit()
        st, state = rpg.handle_rpg_get('/api/rpg/state', {}, other, now=BASE_NOW + 30)
        self.assertEqual((st, state['player']['xp']), (200, 0))
        self.assertTrue(rpg._all_rpg_tables_exist(other))

        # 2. Only the profile row is deleted: it is seeded again, the write still answers
        other.execute('DELETE FROM rpg_player_profile')
        other.commit()
        st, body, _ = self._traced_post('/api/rpg/player', {'name': 'Reborn'})
        self.assertEqual((st, body['player']['name'], body['player']['level']), (200, 'Reborn', 1))
        other.execute('DELETE FROM rpg_player_profile')
        other.commit()
        st, body, _ = self._traced_post('/api/rpg/wild-kill', {'species_id': 'crystal_slime'})
        self.assertEqual((st, body['player']['xp']), (200, body['reward']['xp_delta']))
        other.close()

        # 3. The database file itself is replaced: a new file, built from scratch
        self.db_path.unlink()
        fresh = _make_tt_db(self.db_path)
        _add_task(fresh, 'open-1', 'alpha', 'running', BASE_NOW + 10)
        fresh.commit()
        fresh.close()
        st, body, _ = self._traced_post('/api/rpg/assist', {'task_id': 'open-1'})
        self.assertEqual((st, body['assist']['task_id']), (200, 'open-1'), msg=str(body))


def _boot_rpg_server(case, db_path, tmp):
    srv = server_mod.bind(0)
    srv.database = str(db_path)
    srv.hub_db = str(Path(tmp) / 'hub.sqlite3')
    srv.pipelines_path = str(Path(tmp) / 'pipelines.json')
    srv.office_prefs_path = str(Path(tmp) / 'office.json')
    srv.rpg_skills_path = str(Path(tmp) / 'rpg-skills.json')
    srv.static_dir = server_mod.STATIC
    srv.csrf = 'csrf-' + uuid.uuid4().hex
    srv.catalog_path = str(REPO / 'fixtures' / 'catalog.sample.json')
    srv.stop_event = threading.Event()
    srv.events_hub = events_mod.Hub(
        srv.database, srv.stop_event, tick=0.05,
        hub_db=srv.hub_db, pipelines_path=srv.pipelines_path, office_prefs_path=srv.office_prefs_path,
    ).start()
    server_mod.live(srv)
    thread = threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
    thread.start()
    case.addCleanup(srv.server_close)
    case.addCleanup(srv.shutdown)
    case.addCleanup(server_mod.stop_live, srv)
    return srv


def _http(srv, method, path, body=None, csrf=True, timeout=30):
    host = f'127.0.0.1:{srv.server_port}'
    headers = {'Host': host}
    if body is not None:
        headers['Content-Type'] = 'application/json'
        if csrf:
            headers.update({'Origin': 'http://' + host, 'X-CSRF-Token': srv.csrf})
    conn = http.client.HTTPConnection('127.0.0.1', srv.server_port, timeout=timeout)
    try:
        conn.request(method, path, None if body is None else json.dumps(body), headers)
        resp = conn.getresponse()
        raw = resp.read()
        hdrs = {k.lower(): v for k, v in resp.getheaders()}
        parsed = json.loads(raw) if raw and hdrs.get('content-type', '').startswith('application/json') else raw
        return resp.status, hdrs, parsed
    finally:
        conn.close()


class RpgServerHardeningHttpTests(unittest.TestCase):
    """PR-R2 over real HTTP, on a fully migrated database (the enriched task path the live server takes)."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix='tt-rpg-http2-')
        self.addCleanup(self.tmpdir.cleanup)
        self.db_path = Path(self.tmpdir.name) / 'tasks.sqlite3'
        _make_full_tt_db(self.db_path)
        now = int(time.time())
        conn = sqlite3.connect(str(self.db_path))

        def add(*args, **kwargs):
            _add_full_task(conn, *args, **kwargs)

        add('alpha-c0-copy', 'alpha', '[C0] copy tweak', 'running', 3, 'dev', now - 90,
            handoff_ref='complexity=C0|stage=dev')
        add('alpha-stale-q', 'alpha', '[C1] stale queued', 'ready', 2, 'dev', now - 100,
            handoff_ref='complexity=C1|stage=dev|live_state=queued')
        add('alpha-stalled', 'alpha', '[C1] stalled worker', 'running', 2, 'dev', now - 110,
            handoff_ref='complexity=C1|stage=dev|live_state=stalled')
        add('beta-c1-api', 'beta', '[C1] query cache endpoint', 'ready', 2, 'dev', now - 180,
            handoff_ref='complexity=C1|stage=dev')
        add('beta-c2-dep', 'beta', '[C2] rune route lock', 'waiting', 1, 'dev', now - 240,
            wait_for='beta-c1-api', handoff_ref='complexity=C2|stage=dev|after=beta-c1-api')
        conn.execute("INSERT INTO dep(child, parent, needs, scope) VALUES ('beta-c2-dep', 'beta-c1-api', 'merged', 'beta')")
        add('beta-owner', 'beta', '[C1] needs the owner', 'decision', 2, 'dev', now - 250,
            wait_for='owner', handoff_ref='complexity=C1')
        add('delta-c2-fail', 'delta', '[C2] regression fix', 'running', 1, 'dev', now - 300,
            last_action='pytest_failed', handoff_ref='complexity=C2|stage=test|pr_ci=fail')
        add('gamma-c3-boss', 'gamma', '[C3] core architecture final review', 'running', 0, 'ship', now - 60,
            handoff_ref='complexity=C3|stage=review')
        add('gamma-c3-ship', 'gamma', '[C3] release train', 'review', 1, 'ship', now - 70,
            handoff_ref='complexity=C3|stage=deploy')
        add('alpha-hist-1', 'alpha', '[C1] shipped long ago', 'closed', 1, 'ship', now - 86400 * 5,
            handoff_ref='complexity=C1|stage=ship')
        # Its complexity is only stated in next_action, which the raw fallback rows do not carry
        add('zeta-hist-c3', 'zeta', 'shipped core rewrite', 'closed', 2, 'ship', now - 86400 * 4,
            next_action='complexity=C3')
        conn.commit()
        self.before_tt = self._non_rpg_digest(conn)
        conn.close()
        self.addCleanup(lambda: rpg._SCHEMA_READY.clear())
        self.srv = _boot_rpg_server(self, self.db_path, self.tmpdir.name)

    @staticmethod
    def _non_rpg_digest(conn):
        snap = _snapshot_non_rpg_tables(conn)
        return {table: hashlib.sha256(repr(rows).encode('utf-8')).hexdigest() for table, rows in snap.items()}

    def _db(self):
        conn = sqlite3.connect(str(self.db_path), timeout=10)
        self.addCleanup(conn.close)
        return conn

    def test_state_carries_the_authoritative_classification_and_stage_progress(self):
        st, hdrs, state = _http(self.srv, 'GET', '/api/rpg/state')
        self.assertEqual((st, hdrs.get('cache-control')), (200, 'no-store'))
        summary = state['world_summary']
        self.assertEqual(summary['stage_order'], ['plan', 'dev', 'test', 'review', 'c3', 'deploy'])
        got = {
            m['task_id']: (m['species_id'], m['tier'], m['habitat'], m['reward_xp'], m['affixes'],
                           m['awaiting_decision'], m['stage'], m['stage_index'], m['stage_hp_ratio'])
            for m in summary['active_monsters']
        }
        self.assertEqual(sorted(got), [
            'alpha-c0-copy', 'alpha-stale-q', 'alpha-stalled', 'beta-c1-api', 'beta-c2-dep', 'beta-owner',
            'delta-c2-fail', 'gamma-c3-boss', 'gamma-c3-ship',
        ])
        # The boss the page used to call T7 / +550: the server's T8 / +900 is the one both sides now show
        self.assertEqual(got['gamma-c3-boss'], ('astral_overlord', 8, 'abyssal_altar', 900, [], False, 'review', 3, 0.5))
        self.assertEqual(got['gamma-c3-ship'][1:], (8, 'abyssal_altar', 900, [], False, 'deploy', 5, 0.1667))
        self.assertEqual(got['beta-c2-dep'][4:], (['sealed'], False, 'dev', 1, 0.8333))
        self.assertEqual(got['delta-c2-fail'][4:], (['cursed'], False, 'test', 2, 0.6667))
        self.assertEqual(got['alpha-stalled'][4:], (['enraged'], False, 'dev', 1, 0.8333))
        self.assertEqual(got['alpha-stale-q'][4:], ([], False, 'dev', 1, 0.8333), 'queued with no open dependency is not sealed')
        self.assertEqual(got['beta-owner'][4:], ([], True, 'c3', 4, 0.3333))
        self.assertEqual(got['alpha-c0-copy'][1:4], (1, 'crystal_grove', 15))
        for m in summary['active_monsters']:
            species = rpg.MONSTER_SPECIES[m['species_id']]
            self.assertEqual((m['tier'], m['habitat']), (species['tier'], species['habitat']))
            self.assertEqual(m['reward_xp'], m['xp_reward'])
            self.assertEqual(m['reward_xp'], rpg.TIER_XP_REWARDS[m['tier']])
            self.assertTrue(set(m['affixes']) <= rpg.VALID_AFFIXES)
            self.assertEqual(m['stage_index'], rpg.STAGE_ORDER.index(m['stage']))
        # What /api/tasks sends for the same rows classifies to the very same record: one truth, two readers
        st, _, feed = _http(self.srv, 'GET', '/api/tasks')
        self.assertEqual(st, 200)
        for row in feed['tasks']:
            if row['id'] in got:
                record = rpg.classify_task_monster(row)
                self.assertEqual((record['affixes'], record['stage'], record['awaiting_decision']),
                                 (got[row['id']][4], got[row['id']][6], got[row['id']][5]), msg=row['id'])

    def test_a_busy_task_load_is_a_503_never_a_silent_downgrade_to_raw_rows(self):
        real_read = store_mod.read
        mode = {'error': None, 'times': 0, 'raised': 0}

        def read(db, key=None, view='tasks', **kwargs):
            if mode['error'] is not None and mode['times'] > 0 and view == 'tasks' and key is None:
                mode['times'] -= 1
                mode['raised'] += 1
                raise mode['error']
            return real_read(db, key, view, **kwargs)

        def busy_for(times):
            mode.update(error=sqlite3.OperationalError('database is locked'), times=times, raised=0)

        with mock.patch.object(store_mod, 'read', read):
            # Lock contention while loading the enriched rows, past the whole backoff ladder:
            # 503 + Retry-After, on the read and on the sync
            busy_for(99)
            st, hdrs, body = _http(self.srv, 'GET', '/api/rpg/state')
            self.assertEqual((st, hdrs.get('retry-after'), body['code']), (503, '1', 'busy'))
            self.assertEqual(hdrs.get('cache-control'), 'no-store')
            self.assertEqual(mode['raised'], len(rpg.BUSY_BACKOFF_SEC), 'one load per step of the ladder')
            busy_for(99)
            st, hdrs, body = _http(self.srv, 'POST', '/api/rpg/sync-history', {'include_historical': True})
            self.assertEqual((st, hdrs.get('retry-after'), body['code']), (503, '1', 'busy'))
            self.assertEqual(mode['raised'], len(rpg.BUSY_BACKOFF_SEC))
            db = self._db()
            if rpg._all_rpg_tables_exist(db):
                self.assertEqual(_ledger_rows(db, 'ship:%'), 0, 'nothing was settled from fallback rows')

            # The lock clears: settled once, from the enriched rows (C3 -> T8), under ship:<task_id> for good
            # A lock that clears within the ladder is simply waited out, and the rows are the enriched ones
            busy_for(2)
            st, _, state = _http(self.srv, 'GET', '/api/rpg/state')
            self.assertEqual((st, mode['raised']), (200, 2))
            boss = next(m for m in state['world_summary']['active_monsters'] if m['task_id'] == 'gamma-c3-boss')
            self.assertEqual((boss['tier'], boss['stage']), (8, 'review'))
            busy_for(2)
            st, _, synced = _http(self.srv, 'POST', '/api/rpg/sync-history', {'include_historical': True})
            self.assertEqual((st, mode['raised']), (200, 2))
            tiers = {a['task_id']: a['tier'] for a in synced['awarded']}
            self.assertEqual(tiers, {'alpha-hist-1': 3, 'zeta-hist-c3': 8})
            self.assertEqual(db.execute(
                "SELECT monster_tier, xp_delta FROM rpg_xp_ledger WHERE source_key='ship:zeta-hist-c3'").fetchone(), (8, 900))
            # (the raw rows would have said T2: this is the tier the old fallback would have frozen in)
            raw_row = next(t for t in rpg._load_db_tasks(db) if t['id'] == 'zeta-hist-c3')
            self.assertEqual(rpg.classify_task_monster(raw_row)['tier'], 2)

            # A database that simply lacks the enriched tables is still served from the plain rows
            mode.update(error=sqlite3.OperationalError('no such table: task_draft'), times=99, raised=0)
            st, _, state = _http(self.srv, 'GET', '/api/rpg/state')
            self.assertEqual((st, mode['raised']), (200, 1), 'not lock contention: no retry, plain rows')
            self.assertEqual(state['world_summary']['active_monster_count'], 9)

    def test_s1_to_s4_over_http_keep_the_outer_guards(self):
        def post(path, body, **kwargs):
            return _http(self.srv, 'POST', path, body, **kwargs)

        # S1 / S2
        st, hdrs, body = post('/api/rpg/wild-kill', {'species_id': 'crystal_slime', 'tier': 8})
        self.assertEqual((st, body['code'], hdrs.get('cache-control')), (400, 'invalid_tier', 'no-store'))
        st, _, body = post('/api/rpg/wild-kill', {'species_id': 'astral_overlord', 'tier': 8})
        self.assertEqual((st, body['code']), (400, 'not_wild_species'))
        # S3
        rid = str(uuid.uuid4())
        kill = {'species_id': 'rune_skeleton', 'tier': 3, 'combo': 6, 'request_id': rid}
        st, hdrs, first = post('/api/rpg/wild-kill', kill)
        self.assertEqual((st, first['replayed'], hdrs.get('cache-control')), (200, False, 'no-store'))
        st, _, again = post('/api/rpg/wild-kill', kill)
        self.assertEqual((st, again['replayed'], again['player']['xp']), (200, True, first['player']['xp']))
        st, _, other = post('/api/rpg/wild-kill', dict(kill, request_id=str(uuid.uuid4())))
        self.assertEqual((st, other['replayed'], other['player']['xp']), (200, False, 2 * first['player']['xp']))
        # S4
        st, _, body = post('/api/rpg/assist', {'task_id': 'no-such-task-zzz'})
        self.assertEqual((st, body['code']), (404, 'unknown_task'))
        st, _, body = post('/api/rpg/assist', {'task_id': 'alpha-hist-1'})
        self.assertEqual((st, body['code']), (409, 'task_closed'))
        st, _, body = post('/api/rpg/assist', {'task_id': 'gamma-c3-boss', 'combo_peak': 12, 'shield_broken': True})
        self.assertEqual((st, body['assist']['task_id']), (200, 'gamma-c3-boss'))
        st, _, body = post('/api/rpg/adventurer', {'project_id': 'ghost_project_x'})
        self.assertEqual((st, body['code']), (404, 'unknown_project'))
        st, _, body = post('/api/rpg/adventurer', {'project_id': 'gamma', 'display_name': 'Gamma Runner'})
        self.assertEqual((st, body['adventurer']['display_name']), (200, 'Gamma Runner'))
        # The outer guards are untouched: CSRF, Host, body size
        self.assertEqual(post('/api/rpg/wild-kill', kill, csrf=False)[0], 403)
        st, _, body = post('/api/rpg/player', {'name': 'x' * 300000})
        self.assertEqual(st, 413)
        db = self._db()
        self.assertEqual(_ledger_rows(db, 'wild:%'), 2)
        self.assertEqual(self._non_rpg_digest(db), self.before_tt)

    def test_concurrent_mixed_writes_lose_nothing_and_post_nothing_twice(self):
        readers, writers, rounds = 6, 8, 30
        stop = threading.Event()
        lock = threading.Lock()
        writes, reads, errors = [], [], []

        def reader(idx):
            paths = ('/api/rpg/state', '/api/tasks', '/api/rpg/leaderboard', '/api/rpg/bestiary')
            n = 0
            while not stop.is_set():
                path = paths[(idx + n) % len(paths)]
                try:
                    st, _, _ = _http(self.srv, 'GET', path)
                except Exception as exc:  # noqa: BLE001
                    with lock:
                        errors.append(repr(exc))
                    return
                with lock:
                    reads.append((path, st))
                n += 1

        def writer(idx):
            mine = []  # request ids this writer already had accepted
            for j in range(rounds):
                kind = ('wild', 'wild', 'assist', 'replay', 'player', 'wild', 'adventurer', 'sync')[(idx + j) % 8]
                if kind == 'replay' and not mine:
                    kind = 'wild'
                if kind == 'wild':
                    rid = str(uuid.uuid4())
                    path, body = '/api/rpg/wild-kill', {
                        'species_id': ('crystal_slime', 'rift_goblin', 'crystal_wolf', 'wild_mimic')[(idx + j) % 4],
                        'combo': 1 + (j % 9), 'request_id': rid,
                    }
                elif kind == 'replay':
                    path, body = '/api/rpg/wild-kill', mine[-1]
                elif kind == 'assist':
                    path, body = '/api/rpg/assist', {'task_id': ('gamma-c3-boss', 'delta-c2-fail')[j % 2], 'combo_peak': j}
                elif kind == 'player':
                    path, body = '/api/rpg/player', {'prefs': {'camera_zoom': 1.0 + (j % 5) / 10}}
                elif kind == 'adventurer':
                    path, body = '/api/rpg/adventurer', {'project_id': ('alpha', 'beta', 'gamma', 'delta')[j % 4], 'display_name': f'W{idx}-{j}'}
                else:
                    path, body = '/api/rpg/sync-history', {'include_historical': False}
                try:
                    st, _, res = _http(self.srv, 'POST', path, body)
                except Exception as exc:  # noqa: BLE001
                    with lock:
                        errors.append(repr(exc))
                    continue
                if kind == 'wild' and st == 200:
                    mine.append(body)
                with lock:
                    writes.append((kind, st, res if isinstance(res, dict) else {}))

        r_threads = [threading.Thread(target=reader, args=(i,), daemon=True) for i in range(readers)]
        w_threads = [threading.Thread(target=writer, args=(i,), daemon=True) for i in range(writers)]
        started = time.monotonic()
        for t in r_threads + w_threads:
            t.start()
        for t in w_threads:
            t.join(180)
        stop.set()
        for t in r_threads:
            t.join(30)
        elapsed = time.monotonic() - started

        self.assertEqual(errors, [])
        self.assertEqual(len(writes), writers * rounds)
        w_status = [st for _, st, _ in writes]
        busy_writes = w_status.count(503)
        r_status = [st for _, st in reads]
        busy_reads = sorted(path for path, st in reads if st == 503)
        self.assertEqual([st for st in w_status + r_status if st >= 500 and st != 503], [], 'never a 500')
        self.assertEqual(sorted(set(w_status) - {200, 503}), [], 'every write is a 200 (or, at worst, a 503)')
        self.assertLessEqual(busy_writes / len(writes), 0.005, f'{busy_writes} x 503 out of {len(writes)} writes')
        self.assertEqual(sorted(set(r_status) - {200, 503}), [])
        self.assertLessEqual((busy_writes + len(busy_reads)) / (len(writes) + len(reads)), 0.005,
                             f'503 on {busy_writes} writes and on reads of {busy_reads}')

        db = self._db()
        fresh_kills = [res for kind, st, res in writes if kind == 'wild' and st == 200]
        replays = [res for kind, st, res in writes if kind == 'replay' and st == 200]
        self.assertTrue(all(res['replayed'] is False for res in fresh_kills))
        self.assertTrue(replays and all(res['replayed'] is True for res in replays))
        awarded = sum(res['awarded_count'] for kind, st, res in writes if kind == 'sync' and st == 200)
        self.assertEqual(awarded, 0)
        # The ledger holds exactly one row per accepted, non-replayed kill: nothing lost, nothing doubled
        self.assertEqual(_ledger_rows(db, 'wild:%'), len(fresh_kills))
        self.assertEqual(_ledger_rows(db), len(fresh_kills))
        self.assertEqual(
            {r[0] for r in db.execute('SELECT source_key FROM rpg_xp_ledger')},
            {res['source_key'] for res in fresh_kills},
        )
        xp, gold, crystals = db.execute('SELECT xp, gold, crystals FROM rpg_player_profile').fetchone()
        self.assertEqual((xp, gold, crystals), tuple(db.execute(
            'SELECT SUM(xp_delta), SUM(gold_delta), SUM(crystal_delta) FROM rpg_xp_ledger').fetchone()))
        self.assertEqual(xp, sum(res['reward']['xp_delta'] for res in fresh_kills))
        self.assertEqual(db.execute('SELECT SUM(kill_count) FROM rpg_bestiary_kills').fetchone()[0], len(fresh_kills))
        self.assertEqual(self._non_rpg_digest(db), self.before_tt, 'no non-RPG table changed')
        print(
            f'\n[rpg stress] {readers} readers + {writers} writers x {rounds}: {len(writes)} writes in {elapsed:.2f}s -> '
            f'200={w_status.count(200)} 503={busy_writes} 500=0 | reads {len(reads)}: 200={r_status.count(200)} '
            f'503={len(busy_reads)} {busy_reads or ""} | ledger rows={_ledger_rows(db)} = fresh kills={len(fresh_kills)} '
            f'(replays={len(replays)})',
            file=sys.stderr,
        )


if __name__ == '__main__':
    unittest.main()
