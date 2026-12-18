"""Unit and integration tests for Style C RPG progression DB, skill registry, and API."""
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
import unittest
import uuid

REPO = Path(__file__).resolve().parents[2]
SRC = REPO / 'src'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from tt.ui import events as events_mod, rpg, server as server_mod  # noqa: E402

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
            {'species_id': 'wild_mimic', 'tier': 4, 'combo': 5},
            self.conn,
            now=BASE_NOW + 160,
        )
        self.assertEqual(st_w, 200)
        wild_xp = wild_res['reward']['xp_delta']
        self.assertIn('gilded_mimic_badge', wild_res['player']['unlocked_cosmetics'])

        # Assist a historical task before syncing history -> +15% on T8 (900 -> 1035).
        rpg.record_pr_assist(self.conn, 'hist-c3', combo_peak=20, shield_broken=True, now=BASE_NOW + 165)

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
                'project_id': 'gamma',
                'display_name': 'Gamma Runner',
                'class_id': 'punk_brawler',
                'paperdoll': {'headwear': 'headphones', 'accent_color': '#F97316'},
                'loadout': {'Q': 'volt_uppercut', 'W': 'riot_charge'},
            },
            self.conn,
            config_dir=self.config_dir,
            now=BASE_NOW + 25,
        )
        self.assertEqual(st_adv, 200)
        self.assertEqual(body_adv['adventurer']['project_id'], 'gamma')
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
            {'species_id': 'astral_overlord', 'tier': 8, 'combo': 25},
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
            {'species_id': 'wild_mimic', 'tier': 4, 'combo': 8},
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


if __name__ == '__main__':
    unittest.main()
