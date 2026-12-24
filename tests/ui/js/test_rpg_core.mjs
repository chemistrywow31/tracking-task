// Unit tests for tt RPG World core modules: world/walkmask/A*, 3-layer anti-stacking physics,
// deep longevity progression, 7-layer paper-doll composer, and dual-track RPG simulator.
// Run directly: node --test tests/ui/js/test_rpg_core.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FOOT_CLEARANCE,
  HABITAT_IDS,
  NAV_CELL,
  NAV_COLS,
  NAV_ROWS,
  STATION_IDS,
  WILDERNESS_HABITATS,
  WORLD_H,
  WORLD_STATIONS,
  WORLD_W,
  WORLD_ZONES,
  createProceduralWorld,
  decodeWalkmaskRle,
  encodeWalkmaskRle,
  exportWalkmaskJson,
  findNearestWalkablePoint,
  findPath,
  getHabitatAt,
  getStation,
  getZoneAt,
  hasLineOfSight,
  isPointWalkable,
  loadWalkmask,
} from '../../../src/tt/ui/static/rpg/rpg-world.js';
import {
  CombatRingAllocator,
  canStandAt,
  countOverlappingPairs,
  moveWithWallSlide,
  resolveEntitySeparation,
} from '../../../src/tt/ui/static/rpg/rpg-physics.js';
import {
  CLASS_IDS,
  JOB_TIERS,
  MAX_LEVEL,
  MODERN_CLASSES,
  MONSTER_CATALOG,
  MONSTER_SPECIES_IDS,
  PARAGON_XP_STEP,
  TASK_STAGE_ORDER,
  applyServerClassification,
  classifyTaskToMonster,
  cumulativeXpForLevel,
  getJobTier,
  getRankForClass,
  levelFromTotalXp,
  resolveTaskSense,
  stageProgress,
  xpForLevel,
} from '../../../src/tt/ui/static/rpg/rpg-progression.js';
import {
  BOTTOM_STYLES,
  HAIR_STYLES,
  HEADWEAR_STYLES,
  PAPERDOLL_LAYER_ORDER,
  TOP_STYLES,
  WEAPON_STYLES,
  applyLuminanceTintToBuffer,
  composePaperdollLayers,
  createTintCache,
  drawPaperdollFallback,
  generateProjectPaperdoll,
  getAwakeningOverlays,
  normalizePaperdoll,
} from '../../../src/tt/ui/static/rpg/rpg-paperdoll.js';
import {
  createRpgSim,
  deriveTaskStage,
} from '../../../src/tt/ui/static/rpg/rpg-sim.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RPG_DIR = resolve(__dirname, '../../../src/tt/ui/static/rpg');
const ASSETS_DIR = resolve(__dirname, '../../../src/tt/ui/static/assets/rpg');

// The hand-painted world the guild really runs on (walkmask.json), decoded fresh for each caller
function loadPaintedWorld() {
  return loadWalkmask(JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8')));
}

// One open task shaped like a row of /api/tasks: every row carries `unmet: []` and `unmet_deps: []`
function apiTask(id, project, extra = {}) {
  return {
    id,
    project,
    title: `[C1] ${id}`,
    state: 'running',
    priority: 2,
    complexity: 'C1',
    stage: 'dev',
    unmet: [],
    unmet_deps: [],
    pr_ci: null,
    live_state: 'live',
    wait_for: '',
    ...extra,
  };
}

const RPG_FILES = [
  'rpg-world.js',
  'rpg-physics.js',
  'rpg-progression.js',
  'rpg-paperdoll.js',
  'rpg-skills.js',
  'rpg-sim.js',
];

// ============================================================================
// 1. Static Red-Line Hygiene Guards
// ============================================================================

test('all 6 RPG modules satisfy zero-URL, zero-innerHTML, zero-emoji red lines', () => {
  const emojiRe = /\p{So}/u;
  for (const file of RPG_FILES) {
    const src = readFileSync(resolve(RPG_DIR, file), 'utf8');
    assert.equal(/https?:\/\//i.test(src), false, `${file} must contain zero external URLs`);
    assert.equal(/innerHTML/i.test(src), false, `${file} must contain zero innerHTML`);
    assert.equal(emojiRe.test(src), false, `${file} must contain zero Unicode So emoji`);
  }
});

// ============================================================================
// 2. Fixed 2048x1280 World Schema, 4px Walkmask RLE & 8-Dir A* + Funnel
// ============================================================================

test('world schema exports exact dimensions, 6 zones, 9 stations, 5 habitats & RLE round-trip', () => {
  assert.equal(WORLD_W, 2048);
  assert.equal(WORLD_H, 1280);
  assert.equal(NAV_CELL, 4);
  assert.equal(NAV_COLS, 512);
  assert.equal(NAV_ROWS, 320);
  assert.equal(WORLD_ZONES.length, 6);
  assert.equal(STATION_IDS.length, 9); // PR-R3 added the Emergency Bounty Beacon
  assert.ok(STATION_IDS.includes('emergency_beacon'));
  assert.equal(HABITAT_IDS.length, 5);

  const world = createProceduralWorld();
  assert.equal(world.grid.length, NAV_COLS * NAV_ROWS);
  assert.ok(world.blockedPolygons.length >= 10);

  // Every station stand point and habitat center must be walkable with r=8 clearance
  for (const stId of STATION_IDS) {
    const st = WORLD_STATIONS[stId];
    assert.equal(
      canStandAt(world, st.standX, st.standY, DEFAULT_FOOT_CLEARANCE),
      true,
      `Station ${stId} stand point (${st.standX},${st.standY}) must be walkable`,
    );
    assert.ok(getZoneAt(world, st.standX, st.standY), `Station ${stId} must map to a zone`);
  }
  for (const habId of HABITAT_IDS) {
    const h = WILDERNESS_HABITATS[habId];
    assert.equal(
      canStandAt(world, h.cx, h.cy, DEFAULT_FOOT_CLEARANCE),
      true,
      `Habitat ${habId} center (${h.cx},${h.cy}) must be walkable`,
    );
    assert.equal(getHabitatAt(world, h.cx, h.cy)?.id, habId);
  }

  // RLE JSON export/import round-trip matches every single 4px cell
  const exported = exportWalkmaskJson(world);
  const reloaded = loadWalkmask(exported);
  assert.equal(reloaded.source, 'walkmask_json');
  assert.equal(reloaded.grid.length, world.grid.length);
  for (let i = 0; i < world.grid.length; i += 1) {
    if (reloaded.grid[i] !== world.grid[i]) {
      assert.fail(`Walkmask mismatch at cell index ${i}`);
    }
  }

  // String & flat RLE decoder compatibility
  const smallGrid = new Uint8Array([1, 1, 1, 0, 0, 1]);
  const rle = encodeWalkmaskRle(smallGrid);
  assert.deepEqual(Array.from(decodeWalkmaskRle(rle, 6, 1, 1)), [1, 1, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(decodeWalkmaskRle('1:3,0:2,1:1', 6, 1, 1)), [1, 1, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(decodeWalkmaskRle([1, 3, 0, 2, 1, 1], 6, 1, 1)), [1, 1, 1, 0, 0, 1]);
});

test('8-dir A* + LOS funnel string-pulling connects all stations and habitats with zero wall bleed', () => {
  const world = createProceduralWorld();
  const anchors = [
    ...STATION_IDS.map((id) => ({ id, x: WORLD_STATIONS[id].standX, y: WORLD_STATIONS[id].standY })),
    ...HABITAT_IDS.map((id) => ({ id, x: WILDERNESS_HABITATS[id].cx, y: WILDERNESS_HABITATS[id].cy })),
  ];

  // Cross-map routes spanning Citadel -> Guild -> Trial Sanctuary -> Rift Bridge -> Abyssal Altar
  const pairs = [
    ['citadel_gate', 'bounty_board'],
    ['bounty_board', 'crystal_grove'],
    ['bounty_board', 'obsidian_wastes'],
    ['bounty_board', 'abyssal_altar'],
    ['obsidian_wastes', 'trial_anvil'],
    ['abyssal_altar', 'elder_spire'],
    ['elder_spire', 'reward_counter'],
    ['reward_counter', 'airship_dock'],
    ['tavern_lounge', 'rift_bridge'],
    ['rune_ruins', 'abyssal_altar'],
  ];

  const byId = new Map(anchors.map((a) => [a.id, a]));
  for (const [fromId, toId] of pairs) {
    const start = byId.get(fromId);
    const goal = byId.get(toId);
    const path = findPath(world, start, goal, { clearance: DEFAULT_FOOT_CLEARANCE });
    assert.ok(path.length > 0, `Expected walkable path from ${fromId} to ${toId}`);

    const last = path[path.length - 1];
    assert.ok(Math.hypot(last.x - goal.x, last.y - goal.y) <= 6, `Path ${fromId}->${toId} must reach goal`);

    // Verify every waypoint and continuous segment maintains clearance with 0 wall clipping!
    let prev = start;
    for (const wp of path) {
      assert.equal(
        canStandAt(world, wp.x, wp.y, DEFAULT_FOOT_CLEARANCE),
        true,
        `Waypoint (${wp.x.toFixed(1)},${wp.y.toFixed(1)}) on ${fromId}->${toId} clipped wall`,
      );
      assert.equal(
        hasLineOfSight(world, prev.x, prev.y, wp.x, wp.y, DEFAULT_FOOT_CLEARANCE - 0.5),
        true,
        `Segment on ${fromId}->${toId} lost LOS clearance`,
      );
      prev = wp;
    }
  }

  // Nearest walkable snap recovers cleanly from inside the blocked Rift River
  const snapped = findNearestWalkablePoint(world, 1340, 200, DEFAULT_FOOT_CLEARANCE);
  assert.ok(snapped, 'Expected valid walkable snap outside Rift River');
  assert.equal(canStandAt(world, snapped.x, snapped.y, DEFAULT_FOOT_CLEARANCE), true);
});

// ============================================================================
// 3. Layer 1 Wall-Slide, Layer 2 Combat Ring Slots, Layer 3 Boids Separation
// ============================================================================

test('Layer 1: moveWithWallSlide slides smoothly along angled riverbanks with 0 wall penetrations', () => {
  const world = createProceduralWorld();

  // Approach angled western edge of North Rift River from crystal_grove (1180, 220) heading east-southeast
  let x = 1180;
  let y = 220;
  let sawSlide = false;
  for (let step = 0; step < 60; step += 1) {
    const res = moveWithWallSlide(world, x, y, 6, 2.5, DEFAULT_FOOT_CLEARANCE);
    assert.equal(canStandAt(world, res.x, res.y, DEFAULT_FOOT_CLEARANCE), true, 'Wall-slide must never clip into river');
    if (res.collided && res.slid && res.moved) sawSlide = true;
    x = res.x;
    y = res.y;
  }
  assert.equal(sawSlide, true, 'Expected smooth tangent wall-slide along angled Rift Riverbank');

  // Pushing straight into outer border wall never escapes map bounds
  const edgeStart = { x: 48, y: 640 };
  const edgeRes = moveWithWallSlide(world, edgeStart.x, edgeStart.y, -120, 0, DEFAULT_FOOT_CLEARANCE);
  assert.equal(canStandAt(world, edgeRes.x, edgeRes.y, DEFAULT_FOOT_CLEARANCE), true);
  assert.ok(edgeRes.x >= 32 + DEFAULT_FOOT_CLEARANCE - 0.5);
});

test('Layer 2: CombatRingAllocator cleanly encircles T7 Dragon Boss with 0 attacker overlaps', () => {
  const world = createProceduralWorld();
  const allocator = new CombatRingAllocator();
  const dragon = {
    id: 'boss_dragon_1',
    x: WILDERNESS_HABITATS.obsidian_wastes.cx,
    y: WILDERNESS_HABITATS.obsidian_wastes.cy,
    radius: MONSTER_CATALOG.void_dragon.radius, // 38px
  };

  const attackers = [];
  for (let i = 0; i < 10; i += 1) {
    const attackerId = `hero_${i}`;
    const slot = allocator.acquireSlot(
      world,
      dragon,
      attackerId,
      { x: dragon.x - 100 + i * 20, y: dragon.y + 80 },
      { attackerRadius: 16, footRadius: DEFAULT_FOOT_CLEARANCE, mode: 'melee' },
    );
    assert.ok(slot, `Expected valid melee ring slot for ${attackerId}`);
    assert.equal(canStandAt(world, slot.x, slot.y, DEFAULT_FOOT_CLEARANCE), true, 'Assigned slot must be walkable');

    const distToBoss = Math.hypot(slot.x - dragon.x, slot.y - dragon.y);
    assert.ok(distToBoss >= dragon.radius + 16, `Slot too close to dragon (${distToBoss.toFixed(1)})`);
    attackers.push({ id: attackerId, x: slot.x, y: slot.y, radius: 16, slotIndex: slot.slotIndex });
  }

  // All 10 attackers have distinct slot indices & zero overlapping pairs!
  const uniqueSlots = new Set(attackers.map((a) => a.slotIndex));
  assert.equal(uniqueSlots.size, 10);
  assert.equal(countOverlappingPairs([dragon, ...attackers]), 0, 'Encircling attackers must have 0 overlaps');

  // Blocked walkmask filtering: monster near North Rift River bank filters blocked slots cleanly
  const riverAdjPt = findNearestWalkablePoint(world, 1218, 220, DEFAULT_FOOT_CLEARANCE);
  const edgeMonster = { id: 'edge_mob', x: riverAdjPt.x, y: riverAdjPt.y, radius: 22 };
  const filteredSlots = allocator.computeRingSlots(world, edgeMonster, {
    attackerRadius: 16,
    footRadius: DEFAULT_FOOT_CLEARANCE,
  });
  assert.ok(filteredSlots.length > 0, 'Expected available open-side slots near riverbank');
  for (const s of filteredSlots) {
    assert.equal(canStandAt(world, s.x, s.y, DEFAULT_FOOT_CLEARANCE), true);
  }
});

test('Layer 3: spawning 30 monsters + 8 heroes in the same habitat converges to 0 overlapping pairs', () => {
  const world = createProceduralWorld();
  const hab = WILDERNESS_HABITATS.obsidian_wastes;
  const entities = [];

  // Spawn 30 monsters (radius 14..38) densely packed near habitat center
  const radii = [14, 15, 17, 18, 20, 21, 23, 26, 31, 38];
  for (let i = 0; i < 30; i += 1) {
    const r = radii[i % radii.length];
    entities.push({
      id: `mob_${i}`,
      x: hab.cx + ((i % 6) - 2.5) * 14,
      y: hab.cy + (Math.floor(i / 6) - 2.5) * 14,
      radius: r,
      footRadius: Math.min(DEFAULT_FOOT_CLEARANCE, r * 0.4),
      alive: true,
    });
  }

  // Spawn 8 heroes (radius 16) right on top of the monster cluster
  for (let i = 0; i < 8; i += 1) {
    entities.push({
      id: `hero_${i}`,
      x: hab.cx + (i - 3.5) * 10,
      y: hab.cy + ((i % 2) ? 8 : -8),
      radius: 16,
      footRadius: DEFAULT_FOOT_CLEARANCE,
      alive: true,
    });
  }

  const initialOverlaps = countOverlappingPairs(entities);
  assert.ok(initialOverlaps > 50, `Expected heavy initial crowding, got ${initialOverlaps}`);

  // Step separation physics until convergence
  for (let frame = 0; frame < 140; frame += 1) {
    resolveEntitySeparation(entities, world, 1 / 60, { iterations: 5, minGap: 1.0 });
  }

  const finalOverlaps = countOverlappingPairs(entities);
  assert.equal(finalOverlaps, 0, `Expected 0 overlapping pairs after convergence, got ${finalOverlaps}`);

  for (const e of entities) {
    assert.equal(
      canStandAt(world, e.x, e.y, e.footRadius),
      true,
      `Entity ${e.id} pushed outside walkable bounds (${e.x.toFixed(1)},${e.y.toFixed(1)})`,
    );
  }
});

// ============================================================================
// 4. Deep Longevity Progression, 6x5 Modern Classes & 16 Monster Species
// ============================================================================

test('progression math matches xpForLevel(L) = floor(80 * L^1.65), Paragon, 30 ranks & 16 species', () => {
  for (const L of [1, 2, 10, 14, 15, 34, 35, 59, 60, 84, 85, 99]) {
    assert.equal(xpForLevel(L), Math.floor(80 * Math.pow(L, 1.65)));
  }

  assert.equal(levelFromTotalXp(0).level, 1);
  assert.equal(levelFromTotalXp(79).level, 1);
  assert.equal(levelFromTotalXp(80).level, 2);

  // Lv.99 + Paragon overflow (PARAGON_XP_STEP = 250000 aligned with Wave 1A)
  assert.equal(PARAGON_XP_STEP, 250000);
  const cap99 = cumulativeXpForLevel(MAX_LEVEL);
  const at99 = levelFromTotalXp(cap99);
  assert.equal(at99.level, 99);
  assert.equal(at99.paragon, 0);

  const atParagon3 = levelFromTotalXp(cap99 + PARAGON_XP_STEP * 3 + 500);
  assert.equal(atParagon3.level, 99);
  assert.equal(atParagon3.paragon, 3);
  assert.equal(atParagon3.currentXp, 500);

  // 5 job evolution tiers
  assert.equal(JOB_TIERS.length, 5);
  assert.equal(getJobTier(1), 1);
  assert.equal(getJobTier(14), 1);
  assert.equal(getJobTier(15), 2);
  assert.equal(getJobTier(35), 3);
  assert.equal(getJobTier(60), 4);
  assert.equal(getJobTier(85), 5);

  // 6 classes x 5 ranks = 30 distinct named ranks
  assert.equal(CLASS_IDS.length, 6);
  const allTitles = new Set();
  for (const cid of CLASS_IDS) {
    assert.equal(MODERN_CLASSES[cid].ranks.length, 5);
    for (const lvl of [1, 15, 35, 60, 85]) {
      const rank = getRankForClass(cid, lvl);
      allTitles.add(rank.title);
    }
  }
  assert.equal(allTitles.size, 30);

  // 16 canonical monster species aligned 1:1 with Wave 0 assets & Wave 1A rpg.py
  const expectedSpecies = [
    ['crystal_slime', 1, 'crystal_grove', 15, 12, 1],
    ['glitch_wisp', 1, 'crystal_grove', 15, 12, 1],
    ['rift_goblin', 2, 'crystal_grove', 35, 28, 2],
    ['brass_sapper', 2, 'crystal_grove', 35, 28, 2],
    ['rune_skeleton', 3, 'rune_ruins', 65, 55, 4],
    ['crystal_wolf', 3, 'rune_ruins', 65, 55, 4],
    ['obsidian_golem', 4, 'rune_ruins', 110, 95, 7],
    ['shadow_twinblade', 4, 'rune_ruins', 110, 95, 7],
    ['abyssal_knight', 5, 'rift_bridge', 180, 160, 12],
    ['void_warlock', 5, 'rift_bridge', 180, 160, 12],
    ['thunder_wyvern', 6, 'obsidian_wastes', 320, 290, 22],
    ['inferno_mech', 6, 'obsidian_wastes', 320, 290, 22],
    ['void_dragon', 7, 'obsidian_wastes', 550, 500, 38],
    ['crimson_archduke', 7, 'obsidian_wastes', 550, 500, 38],
    ['astral_overlord', 8, 'abyssal_altar', 900, 850, 65],
    ['wild_mimic', 8, 'abyssal_altar', 900, 850, 65],
  ];
  assert.equal(MONSTER_SPECIES_IDS.length, 16);
  for (const [id, tier, habitat, xp, gold, crystal] of expectedSpecies) {
    const sp = MONSTER_CATALOG[id];
    assert.ok(sp, `Missing canonical species ${id}`);
    assert.equal(sp.tier, tier);
    assert.equal(sp.habitat, habitat);
    assert.equal(sp.xpReward, xp);
    assert.equal(sp.goldReward, gold);
    assert.equal(sp.crystalReward, crystal);
  }
  assert.equal(MONSTER_CATALOG.crystal_slime.radius, 14);
  assert.equal(MONSTER_CATALOG.astral_overlord.radius, 42);
  assert.equal(MONSTER_CATALOG.wild_mimic.isWildSpecial, true);
  assert.equal(MONSTER_CATALOG.wild_mimic.radius, 18);

  // Deterministic task classifier with affixes
  const c3Sealed = classifyTaskToMonster({
    id: 'task_arch_1',
    title: 'C3 Dragon Migration',
    priority: 0,
    risk_tier: 'C3',
    state: 'waiting',
    after: ['dep_1'],
    ci_status: 'failed',
    overdue: true,
  });
  assert.equal(c3Sealed.speciesId, 'void_dragon');
  assert.equal(c3Sealed.tier, 7);
  assert.ok(c3Sealed.affixes.includes('sealed'));
  assert.ok(c3Sealed.affixes.includes('cursed'));
  assert.ok(c3Sealed.affixes.includes('enraged'));
});

// ============================================================================
// 5. 7-Layer Modern Urban Paper-Doll Composer & Luminance Tint Cache
// ============================================================================

test('paper-doll catalogs, 5-tier level awakening unlocks, 7-layer output & luminance tint cache', () => {
  assert.equal(HAIR_STYLES.length, 8);
  assert.equal(HEADWEAR_STYLES.length, 8);
  assert.equal(TOP_STYLES.length, 8);
  assert.equal(BOTTOM_STYLES.length, 6);
  assert.equal(WEAPON_STYLES.length, 6);
  assert.equal(PAPERDOLL_LAYER_ORDER.length, 7);

  // 5-tier awakening auto-unlocks
  assert.deepEqual(getAwakeningOverlays(1), []);
  assert.deepEqual(getAwakeningOverlays(15), ['aura_ring_cyan']);
  assert.deepEqual(getAwakeningOverlays(35), ['aura_ring_cyan', 'orbit_cards']);
  assert.deepEqual(getAwakeningOverlays(60), ['aura_ring_gold', 'orbit_cards']);
  assert.deepEqual(getAwakeningOverlays(85), ['aura_ring_gold', 'holo_wings', 'orbit_blades']);

  // Deterministic generation & safe normalization
  const a = generateProjectPaperdoll('project-alpha', 'arcane_gent');
  const b = generateProjectPaperdoll('project-alpha', 'arcane_gent');
  assert.deepEqual(a, b);
  assert.equal(a.weaponStyle, 'runic_rapier');

  const safe = normalizePaperdoll({ hairStyle: 'invalid_medieval_helm', topColor: 'not-a-hex' });
  assert.ok(HAIR_STYLES.includes(safe.hairStyle));
  assert.match(safe.topColor, /^#[0-9a-f]{6}$/);

  // Wave 1A skin_color alias alongside skinTone / skin_tone
  const fromSnake = normalizePaperdoll({
    skin_color: '#6b3e22',
    hair_style: 'dreadlocks',
    top_style: 'black_suit',
    bottom_style: 'suit_slacks_shoes',
    weapon_style: 'runic_rapier',
  });
  assert.equal(fromSnake.skinTone, '#6b3e22');
  assert.equal(fromSnake.hairStyle, 'dreadlocks');
  assert.equal(fromSnake.topStyle, 'black_suit');

  const composed = composePaperdollLayers(a, 90, { pose: 'attack' });
  assert.equal(composed.layers.length, 7);
  assert.equal(composed.awakeningTier, 5);
  assert.ok(composed.layers[0].assets.includes('paperdoll/awakening/holo_wings'));
  assert.ok(composed.layers[6].frontOverlays.includes('paperdoll/awakening/orbit_blades'));

  // Luminance-preserving tint keeps ink outline dark while recoloring midtones
  const pixels = new Uint8ClampedArray([
    10, 10, 10, 255,     // deep ink outline
    128, 128, 128, 255,  // neutral midtone
    250, 250, 250, 255,  // specular highlight
    0, 0, 0, 0,          // transparent
  ]);
  const tinted = applyLuminanceTintToBuffer(pixels, '#00e5ff', 0.9);
  assert.ok(tinted[0] < 25 && tinted[1] < 40, 'Ink outline must remain dark');
  assert.ok(tinted[6] > 200 && tinted[4] < 40, 'Midtone should tint strongly toward cyan');
  assert.ok(tinted[8] > 210 && tinted[9] > 235, 'Specular highlight must remain bright');
  assert.equal(tinted[15], 0, 'Transparent pixel alpha must stay 0');

  // LRU cache & fallback draw
  const cache = createTintCache(16);
  let computes = 0;
  const v1 = cache.getOrCompute('top/black_suit', '#00e5ff', 0.85, () => { computes += 1; return 'img1'; });
  const v2 = cache.getOrCompute('top/black_suit', '#00e5ff', 0.85, () => { computes += 1; return 'img2'; });
  assert.equal(v1, 'img1');
  assert.equal(v2, 'img1');
  assert.equal(computes, 1);

  const calls = [];
  const mockCtx = {
    save: () => calls.push('save'),
    restore: () => calls.push('restore'),
    translate: () => {},
    scale: () => {},
    beginPath: () => {},
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: () => {},
    ellipse: () => {},
    fillRect: () => {},
    fill: () => calls.push('fill'),
    stroke: () => calls.push('stroke'),
  };
  assert.equal(drawPaperdollFallback(mockCtx, a, { x: 100, y: 100, level: 85 }), true);
  assert.ok(calls.includes('save') && calls.includes('restore') && calls.includes('fill'));
});

// ============================================================================
// 6. Dual-Track Safety, Real-Task Lifecycle, Controls & Demo Scenario
// ============================================================================

test('dual-track safety: wild monster dies & emits reward; real PR monster shield breaks & NEVER dies from player', () => {
  const wildKills = [];
  const bossMarks = [];
  const sim = createRpgSim({
    seed: 42,
    callbacks: {
      onWildKill: (ev) => wildKills.push(ev),
      onBossMark: (ev) => bossMarks.push(ev),
    },
  });

  // Verify wild arena maintains 4..7 wild monsters on startup
  const initialWild = [...sim.monsters.values()].filter((m) => m.track === 'wild');
  assert.ok(initialWild.length >= 4 && initialWild.length <= 7);

  // 1. Place player next to a killable wild crystal slime and kill it!
  const wildSlime = sim.spawnWildMonster('crystal_slime', 'crystal_grove', { x: 920, y: 210 });
  sim.player.x = wildSlime.x - 36;
  sim.player.y = wildSlime.y;

  const startCrystals = sim.player.crystals;
  for (let i = 0; i < 15 && wildSlime.alive; i += 1) {
    sim.setPlayerInput({ aimX: wildSlime.x, aimY: wildSlime.y });
    sim.triggerPrimaryAttack();
    for (let s = 0; s < 4; s += 1) sim.step(0.1);
  }
  assert.equal(wildSlime.alive, false, 'Wild monster must be killable by player');
  assert.ok(wildKills.some((k) => k.monsterId === wildSlime.id), 'onWildKill callback must fire for killed wild slime');
  assert.ok(sim.player.crystals > startCrystals, 'Killing wild monster must award crystals');

  // Also kill a Golden Treasure Mimic and verify mimic bonus tracking
  const mimic = sim.spawnWildMonster('wild_mimic', 'crystal_grove', { x: 930, y: 220 });
  sim.player.x = mimic.x - 36;
  sim.player.y = mimic.y;
  for (let i = 0; i < 20 && mimic.alive; i += 1) {
    sim.setPlayerInput({ aimX: mimic.x, aimY: mimic.y });
    sim.triggerPrimaryAttack();
    for (let s = 0; s < 4; s += 1) sim.step(0.1);
  }
  assert.equal(mimic.alive, false, 'Golden Treasure Mimic must be killable');
  assert.equal(sim.stats.mimicKills, 1);
  assert.ok(wildKills.some((k) => k.monsterId === mimic.id && k.isMimic === true));

  // 2. Sync a real unfinished PR task & hammer it: the shield breaks, the stage-progress health never moves (D2-A)
  sim.syncTasks([
    { id: 'pr_real_99', project: 'core', title: 'C3 Core Engine Upgrade', state: 'running', risk_tier: 'C3', priority: 0 },
  ]);
  const realMobId = sim.realTaskToMonsterId.get('pr_real_99');
  const realMob = sim.monsters.get(realMobId);
  assert.ok(realMob && realMob.track === 'real');
  // dev is the second of six stages: five of the six health segments still stand
  const stageHp = Math.round(realMob.maxHp * 5 / 6);
  assert.deepEqual([realMob.stageIndex, realMob.hp], [1, stageHp], 'health is the stage progress from the first frame');

  // One hit that leaves the shield standing earns no mark (D5-A)
  sim.player.x = realMob.x - 44;
  sim.player.y = realMob.y;
  sim.setPlayerInput({ aimX: realMob.x, aimY: realMob.y });
  sim.triggerPrimaryAttack();
  for (let s = 0; s < 10; s += 1) sim.step(0.1);
  assert.ok(realMob.shieldHp > 0 && realMob.shieldHp < realMob.maxShieldHp, 'the first hit only dents the shield');
  assert.deepEqual([bossMarks.length, realMob.bossMark, sim.bossMarkedTaskIds.size], [0, null, 0], 'a hit that breaks nothing stamps nothing');

  let sawShieldShatter = false;
  let marksAtBreak = null;
  for (let i = 0; i < 85; i += 1) {
    // Keep player positioned near real PR monster so every attack lands cleanly
    sim.player.x = realMob.x - 44;
    sim.player.y = realMob.y;
    sim.setPlayerInput({ aimX: realMob.x, aimY: realMob.y });
    sim.castSlot('R');
    sim.castSlot('Q');
    sim.castSlot('W');
    sim.triggerPrimaryAttack();
    for (let s = 0; s < 10; s += 1) sim.step(0.1);
    const evs = sim.drainEvents();
    if (evs.vfx.some((v) => v.type === 'shield_shatter')) sawShieldShatter = true;
    // the mark arrives with the break, not a hit earlier
    if (realMob.shieldHp > 0) assert.equal(bossMarks.length, 0, `no mark while the shield stands (round ${i})`);
    else if (marksAtBreak === null) marksAtBreak = bossMarks.length;
    assert.equal(realMob.hp, stageHp, `the stage health does not move under fire (round ${i})`);
  }

  assert.equal(realMob.shieldHp, 0, 'Player attacks must break real PR Noise Shield');
  assert.equal(sawShieldShatter, true, 'Breaking Noise Shield must emit shield_shatter VFX');
  assert.equal(realMob.alive, true, 'Real PR monster MUST remain alive despite player attacks');
  assert.equal(realMob.hp, stageHp, `Real PR health is the stage progress, never faked to 1, got ${realMob.hp}`);
  assert.equal(marksAtBreak, 1, 'the break itself stamps the mark');
  assert.equal(bossMarks.length, 1, 'Breaking the shield stamps the +15% boss_mark callback exactly once');
  assert.equal(bossMarks[0].bonusPct, 15);
  assert.deepEqual([bossMarks[0].taskId, realMob.bossMark.bonusPct], ['pr_real_99', 15]);
});

test('full real-task stage lifecycle (plan -> dev -> sealed/unseal -> test/cursed -> review -> c3 -> ship) & controls', () => {
  const shipRewards = [];
  const levelUps = [];
  const sim = createRpgSim({
    seed: 99,
    enableWildSpawner: false,
    callbacks: {
      onShipReward: (ev) => shipRewards.push(ev),
      onLevelUp: (ev) => levelUps.push(ev),
    },
  });

  // Verify stage derivation helper
  assert.equal(deriveTaskStage({ state: 'draft' }), 'plan');
  assert.equal(deriveTaskStage({ state: 'running' }), 'dev');
  assert.equal(deriveTaskStage({ state: 'running', testing: true }), 'test');
  assert.equal(deriveTaskStage({ state: 'review', risk_tier: 'C1' }), 'review');
  assert.equal(deriveTaskStage({ state: 'review', risk_tier: 'C3', needs_architect: true }), 'c3');
  assert.equal(deriveTaskStage({ state: 'closed' }), 'ship');

  // Stage 1: plan with --after blocked dependency ('sealed')
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'waiting', risk_tier: 'C3', priority: 0, after: ['dep_0'] },
  ]);
  assert.equal(sim.bountyScrolls.length, 1, 'Demon Overlord must fly glowing bounty scroll on task spawn');
  const hero = sim.heroes.get('phoenix');
  const mob = sim.monsters.get(sim.realTaskToMonsterId.get('t_life'));
  assert.ok(mob.affixes.includes('sealed'));
  assert.equal(hero.state, 'grab_bounty');

  // Stage 2: dev while still sealed -> hero attack blocked (0 damage)
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'running', risk_tier: 'C3', priority: 0, sealed: true },
  ]);
  assert.equal(hero.state, 'fighting');
  const hpBeforeSealed = mob.hp;
  hero.x = mob.x - 52;
  hero.y = mob.y;
  sim.step(0.05);
  assert.equal(mob.hp, hpBeforeSealed, 'Sealed monster must be invulnerable to autonomous hero attacks');

  // Dependency clears -> barrier shatter VFX fires!
  sim.drainEvents();
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'running', risk_tier: 'C3', priority: 0, sealed: false },
  ]);
  const unsealEvs = sim.drainEvents();
  assert.ok(unsealEvs.vfx.some((v) => v.type === 'shield_shatter' && v.kind === 'seal_break'));

  // Player breaks the boss's shield: that, and only that, stamps boss_mark (+15% Ship assist bonus)
  sim.player.x = mob.x - 42;
  sim.player.y = mob.y;
  sim.setPlayerInput({ aimX: mob.x, aimY: mob.y });
  sim.triggerPrimaryAttack();
  assert.equal(sim.bossMarkedTaskIds.has('t_life'), false, 'one hit on a standing shield is no assist');
  for (let i = 0; i < 120 && mob.shieldHp > 0; i += 1) {
    sim.player.x = mob.x - 42;
    sim.player.y = mob.y;
    sim.setPlayerInput({ aimX: mob.x, aimY: mob.y });
    sim.castSlot('R');
    sim.castSlot('Q');
    sim.castSlot('W');
    sim.triggerPrimaryAttack();
    for (let s = 0; s < 10; s += 1) sim.step(0.1);
  }
  assert.equal(mob.shieldHp, 0, 'the Guild Master broke the shield');
  assert.equal(sim.bossMarkedTaskIds.has('t_life'), true);

  // Stage 3: test -> hero carries Loot Chest to Trial Anvil
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'running', risk_tier: 'C3', priority: 0, stage: 'test' },
  ]);
  assert.equal(hero.state, 'carry_test');
  assert.equal(hero.carryingChest, true);

  // CI fails -> cursed affix activates & hero drops chest and returns to combat!
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'running', risk_tier: 'C3', priority: 0, stage: 'test', ci_status: 'failed' },
  ]);
  assert.ok(mob.affixes.includes('cursed'));
  assert.equal(hero.state, 'fighting');
  assert.equal(hero.carryingChest, false);

  // Stage 4: review -> Appraisal Desk
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'review', risk_tier: 'C3', priority: 0, stage: 'review' },
  ]);
  assert.equal(hero.state, 'carry_review');

  // Stage 5: C3 -> Elder's High Spire
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'review', risk_tier: 'C3', priority: 0, stage: 'c3' },
  ]);
  assert.equal(hero.state, 'carry_c3');

  // Inspect with F key next to monster & near bounty_board station, plus click-to-move & Hero Possession
  sim.player.x = mob.x - 45;
  sim.player.y = mob.y;
  const inspected = sim.interactNearest();
  assert.equal(inspected.kind, 'monster');
  assert.equal(inspected.taskId, 't_life');

  sim.player.x = WORLD_STATIONS.bounty_board.standX;
  sim.player.y = WORLD_STATIONS.bounty_board.standY;
  const inspectedStation = sim.interactNearest();
  assert.equal(inspectedStation.kind, 'station');
  assert.equal(inspectedStation.stationId, 'bounty_board');

  sim.setPlayerInput({ clickTarget: { x: WORLD_STATIONS.reward_counter.standX, y: WORLD_STATIONS.reward_counter.standY } });
  assert.ok(sim.player.path.length > 0, 'Click target must compute A* path');
  for (let i = 0; i < 20; i += 1) sim.step(0.05);

  const possessRes = sim.possessHero('phoenix');
  assert.equal(possessRes.ok, true);
  assert.equal(sim.controlledId, 'phoenix');
  // The hero has been fighting on its own (it stops and strikes now), so its Q may still be cooling down
  sim.skillEngine.cooldowns.clear();
  const heroCast = sim.castSlot('Q');
  assert.equal(heroCast.ok, true, 'Possessed hero must cast its class Q skill');
  sim.setPlayerInput({ moveX: 1, moveY: 0 });
  sim.step(0.1);
  sim.setPlayerInput({ moveX: 0, moveY: 0 });
  sim.possessHero('player');
  assert.equal(sim.controlledId, 'player');

  // Stage 6: ship (deployed: true) -> +15% bonus, Level-Up pillar, Airship departs!
  sim.drainEvents();
  sim.syncTasks([
    { id: 't_life', project: 'phoenix', title: 'C3 Phoenix Deploy', state: 'closed', risk_tier: 'C3', priority: 0, stage: 'ship', deployed: true },
  ]);
  const shipEvs = sim.drainEvents();
  assert.equal(shipRewards.length, 1);
  assert.equal(shipRewards[0].assistBonusApplied, true);
  assert.equal(shipRewards[0].deployed, true);
  assert.ok(hero.level > 1, 'Shipping C3 task must level up Lv.1 hero');
  assert.ok(levelUps.length >= 1);
  assert.ok(shipEvs.vfx.some((v) => v.type === 'level_up_pillar'), 'Level-up must emit level_up_pillar VFX');
  assert.equal(sim.airship.state, 'departing', 'Deployed ship must trigger Airship departure');
});

test('live SRE deploy staging: open deploy/sre/ship tasks stage the Airship with blocked detection, closing deploy task launches Airship', () => {
  // 1. classifyTaskToMonster stage normalization, deployStaging & deployed rules
  const openDeploy = classifyTaskToMonster({ id: 'dep_1', project: 'alpha', title: 'Update gateway', state: 'running', stage: 'deploy' });
  assert.equal(openDeploy.stage, 'deploy');
  assert.equal(openDeploy.deployStaging, true);
  assert.equal(openDeploy.deployed, false);

  const openSre = classifyTaskToMonster({ id: 'dep_2', project: 'sre', title: 'Rotate node cert', state: 'running', stage: 'sre' });
  assert.equal(openSre.stage, 'deploy');
  assert.equal(openSre.deployStaging, true);
  assert.equal(openSre.deployed, false);

  const openShip = classifyTaskToMonster({ id: 'dep_3', project: 'alpha', title: 'Prep release', state: 'ready', stage: 'ship' });
  assert.equal(openShip.stage, 'deploy');
  assert.equal(openShip.deployStaging, true);
  assert.equal(openShip.deployed, false);

  const openLiveDeploy = classifyTaskToMonster({ id: 'dep_4', project: 'alpha', title: 'Rollout service', state: 'running', live_stage: 'deploy' });
  assert.equal(openLiveDeploy.deployStaging, true);
  assert.equal(openLiveDeploy.deployed, false);

  const closedDeployNoKw = classifyTaskToMonster({ id: 'dep_5', project: 'alpha', title: 'Update gateway config', state: 'closed', stage: 'deploy' });
  assert.equal(closedDeployNoKw.deployStaging, false);
  assert.equal(closedDeployNoKw.deployed, true, 'closing stage=deploy task must set deployed=true even without deploy keyword in title');

  const closedSreNoKw = classifyTaskToMonster({ id: 'dep_6', project: 'sre', title: 'Node maintenance', state: 'closed', stage: 'sre' });
  assert.equal(closedSreNoKw.deployStaging, false);
  assert.equal(closedSreNoKw.deployed, true);

  const closedOrdinary = classifyTaskToMonster({ id: 'ord_1', project: 'alpha', title: 'Refactor helper', state: 'closed', stage: 'done' });
  assert.equal(closedOrdinary.deployStaging, false);
  assert.equal(closedOrdinary.deployed, false);

  // 2. deriveTaskStage preserves deploy for open deploy/sre/ship/live_stage tasks and ships on closed
  assert.equal(deriveTaskStage({ state: 'running', stage: 'deploy' }), 'deploy');
  assert.equal(deriveTaskStage({ state: 'running', stage: 'sre' }), 'deploy');
  assert.equal(deriveTaskStage({ state: 'running', stage: 'ship' }), 'deploy');
  assert.equal(deriveTaskStage({ state: 'running', live_stage: 'deploy' }), 'deploy');
  assert.equal(deriveTaskStage({ state: 'closed', stage: 'deploy' }), 'ship');

  // 3. RpgSim Airship staging lifecycle: docked -> staging -> stagingBlocked -> departing -> docked
  const shipRewards = [];
  const sim = createRpgSim({
    seed: 4972,
    enableWildSpawner: false,
    callbacks: { onShipReward: (ev) => shipRewards.push(ev) },
  });
  assert.equal(sim.airship.state, 'docked');
  assert.equal(sim.airship.stagingCount, 0);
  assert.equal(sim.airship.stagingBlocked, false);

  sim.syncTasks([
    { id: 'sre_open_1', project: 'alpha', title: 'Alpha Prod Rollout', state: 'running', stage: 'deploy' },
  ]);
  assert.equal(sim.airship.state, 'staging');
  assert.equal(sim.airship.stagingCount, 1);
  assert.equal(sim.airship.stagingBlocked, false);
  assert.equal(sim.airship.stagingTitle, 'Alpha Prod Rollout');
  assert.equal(sim.heroes.get('alpha').state, 'carry_deploy');

  // Second blocked deploy task increments stagingCount & flips stagingBlocked = true
  sim.syncTasks([
    { id: 'sre_open_1', project: 'alpha', title: 'Alpha Prod Rollout', state: 'running', stage: 'deploy' },
    { id: 'sre_blk_1', project: 'sre', title: 'Proxy Restart Blocked', state: 'blocked', stage: 'deploy' },
  ]);
  assert.equal(sim.airship.state, 'staging');
  assert.equal(sim.airship.stagingCount, 2);
  assert.equal(sim.airship.stagingBlocked, true);

  // Closing the deploy task sets deployed=true and launches Airship departing!
  sim.syncTasks([
    { id: 'sre_open_1', project: 'alpha', title: 'Alpha Prod Rollout', state: 'closed', stage: 'deploy' },
  ]);
  assert.equal(shipRewards.length, 1);
  assert.equal(shipRewards[0].deployed, true);
  assert.equal(sim.airship.state, 'departing', 'closing deploy task must launch Airship');
  assert.equal(sim.airship.stagingCount, 0);
  assert.equal(sim.airship.stagingBlocked, false);

  // Stepping past departure timer returns Airship cleanly to docked
  for (let i = 0; i < 60; i += 1) sim.step(0.1);
  assert.equal(sim.airship.state, 'docked');
  assert.equal(sim.airship.stagingCount, 0);
});

test('interactive Demo Scenario executes all 6 phases end-to-end without errors', () => {
  const sim = createRpgSim({ seed: 7 });
  const startRes = sim.startDemoScenario();
  assert.equal(startRes.active, true);
  assert.equal(startRes.phase, 1);

  let sawLevelPillar = false;
  let sawEvolutionPillar = false;
  let sawUltDim = false;
  let sawSealBreak = false;

  // Advance 18 seconds at 20Hz (360 steps)
  for (let i = 0; i < 360; i += 1) {
    sim.step(0.05);
    const evs = sim.drainEvents();
    for (const v of evs.vfx) {
      if (v.type === 'level_up_pillar') {
        sawLevelPillar = true;
        if (v.evolved) sawEvolutionPillar = true;
      }
      if (v.type === 'ult_dim') sawUltDim = true;
      if (v.type === 'shield_shatter' && v.kind === 'seal_break') sawSealBreak = true;
    }
  }

  const snap = sim.getSnapshot();
  assert.equal(snap.demo.completed, true);
  assert.equal(snap.demo.phase, 6);
  assert.ok(snap.stats.tasksShipped >= 3);
  assert.equal(sawSealBreak, true, 'Demo must demonstrate sealed barrier shatter');
  assert.equal(sawUltDim, true, 'Demo must showcase Ultimate ult_dim VFX');
  assert.equal(sawLevelPillar, true, 'Demo must trigger Level-Up pillar VFX');
  assert.equal(sawEvolutionPillar, true, 'Demo must trigger Tier 2 Job Evolution pillar VFX on C3 ship');
});

// ============================================================================
// PR-R1: affixes follow the real /api/tasks fields (P0-1, P0-2)
// ============================================================================

test('PR-R1 P0-1: an empty `unmet` / `unmet_deps` list never seals a monster, and heroes can hurt it', () => {
  // The exact shape that sealed every real monster: a truthy empty array
  const plain = classifyTaskToMonster(apiTask('T-plain', 'alpha'));
  assert.deepEqual(plain.affixes, [], 'unmet: [] and unmet_deps: [] carry no affix');
  for (const empty of [{ unmet: [] }, { unmet_deps: [] }, { blocked_by: [] }, { after: [] }, { waiting_dep: [] }, { sealed: [] }]) {
    assert.equal(classifyTaskToMonster(apiTask('T-e', 'alpha', empty)).affixes.includes('sealed'), false, JSON.stringify(empty));
  }

  // The real dependency signals do seal
  assert.ok(classifyTaskToMonster(apiTask('T-dep', 'alpha', { unmet_deps: ['T-1'] })).affixes.includes('sealed'));
  // `queued` seals a row that carries no dependency list of its own ...
  assert.ok(classifyTaskToMonster(apiTask('T-q', 'alpha', { live_state: 'queued', unmet_deps: undefined })).affixes.includes('sealed'));
  // ... but where the row has the list, the list decides (PR-R2): a `queued` left over from an older sensing
  // pass does not seal a monster whose dependencies are all met
  assert.equal(classifyTaskToMonster(apiTask('T-q0', 'alpha', { live_state: 'queued' })).affixes.includes('sealed'), false);
  assert.ok(classifyTaskToMonster(apiTask('T-s', 'alpha', { sealed: true })).affixes.includes('sealed'));
  assert.equal(classifyTaskToMonster(apiTask('T-s0', 'alpha', { sealed: false })).affixes.includes('sealed'), false);
  // The older names still work for hand-built tasks and the demo
  assert.ok(classifyTaskToMonster(apiTask('T-u', 'alpha', { unmet: ['T-1'] })).affixes.includes('sealed'));
  assert.ok(classifyTaskToMonster(apiTask('T-a', 'alpha', { state: 'waiting', after: ['T-1'] })).affixes.includes('sealed'));

  // A whole factory of ordinary open tasks: not one sealed monster
  const sim = createRpgSim({ seed: 508, enableWildSpawner: false });
  const tasks = [];
  for (let i = 0; i < 10; i += 1) tasks.push(apiTask(`open-${i}`, `proj-${i % 4}`));
  sim.syncTasks(tasks);
  const real = [...sim.monsters.values()].filter((m) => m.track === 'real');
  assert.equal(real.length, 10);
  assert.equal(real.filter((m) => m.affixes.includes('sealed')).length, 0, '0 of 10 sealed');

  // ...so an autonomous hero's hit is no longer turned away
  const mob = real[0];
  const open = sim._handleSkillHit(mob, { isPlayer: false, hpDamage: 40, shieldDamage: 40 });
  assert.equal(open.blocked, false);
  assert.ok(open.appliedHpDamage + open.appliedShieldDamage > 0);
  // while a really sealed monster still shrugs it off
  sim.syncTasks([apiTask('dep-1', 'omega', { unmet_deps: ['T-1'], live_state: 'queued', state: 'waiting' })]);
  const sealedMob = sim.monsters.get(sim.realTaskToMonsterId.get('dep-1'));
  assert.ok(sealedMob.affixes.includes('sealed'));
  assert.equal(sim._handleSkillHit(sealedMob, { isPlayer: false, hpDamage: 40, shieldDamage: 40 }).blocked, true);
});

test('PR-R1 P0-2: pr_ci / live_state / state / wait_for drive cursed, enraged and the awaiting-decision flag', () => {
  const affixesOf = (extra) => classifyTaskToMonster(apiTask('T-x', 'alpha', extra)).affixes;

  // cursed: the real CI field
  assert.deepEqual(affixesOf({ pr_ci: 'fail' }), ['cursed']);
  for (const ok of ['pass', 'pending', 'none', '', null, undefined]) {
    assert.equal(affixesOf({ pr_ci: ok }).includes('cursed'), false, `pr_ci=${ok}`);
  }
  assert.deepEqual(affixesOf({ ci_status: 'failed' }), ['cursed'], 'older field still honoured');

  // enraged: blocked, stalled, starved
  assert.deepEqual(affixesOf({ live_state: 'stalled' }), ['enraged']);
  assert.deepEqual(affixesOf({ live_state: 'starved' }), ['enraged']);
  assert.deepEqual(affixesOf({ state: 'blocked', live_state: 'idle' }), ['enraged']);
  for (const calm of ['live', 'waiting', 'idle']) {
    assert.deepEqual(affixesOf({ live_state: calm }), [], `live_state=${calm}`);
  }
  // several at once, in the fixed order sealed, cursed, enraged
  assert.deepEqual(affixesOf({ unmet_deps: ['T-1'], pr_ci: 'fail', live_state: 'stalled' }), ['sealed', 'cursed', 'enraged']);

  // awaiting decision: a flag, not an affix
  assert.equal(classifyTaskToMonster(apiTask('T-d', 'alpha', { state: 'decision' })).awaitingDecision, true);
  assert.equal(classifyTaskToMonster(apiTask('T-o', 'alpha', { wait_for: 'owner' })).awaitingDecision, true);
  assert.equal(classifyTaskToMonster(apiTask('T-n', 'alpha')).awaitingDecision, false);
  assert.equal(classifyTaskToMonster(apiTask('T-w', 'alpha', { wait_for: 'T-1' })).awaitingDecision, false);
  assert.deepEqual(classifyTaskToMonster(apiTask('T-d', 'alpha', { state: 'decision' })).affixes, []);

  // The simulator carries all of it onto the monster, on creation and on every later sync
  const sim = createRpgSim({ seed: 509, enableWildSpawner: false });
  sim.syncTasks([apiTask('live-1', 'alpha')]);
  const mob = sim.monsters.get(sim.realTaskToMonsterId.get('live-1'));
  assert.deepEqual(mob.affixes, []);
  assert.equal(mob.awaitingDecision, false);
  sim.syncTasks([apiTask('live-1', 'alpha', { pr_ci: 'fail', live_state: 'stalled', wait_for: 'owner' })]);
  assert.deepEqual(mob.affixes, ['cursed', 'enraged']);
  assert.equal(mob.awaitingDecision, true);
  sim.syncTasks([apiTask('born-decision', 'beta', { state: 'decision' })]);
  const born = sim.monsters.get(sim.realTaskToMonsterId.get('born-decision'));
  assert.equal(born.awaitingDecision, true);
  sim.player.x = born.x - 40;
  sim.player.y = born.y;
  const seen = sim.interactNearest();
  assert.equal(seen.taskId, 'born-decision');
  assert.equal(seen.awaitingDecision, true, 'E on the monster reports the flag');
});

test('PR-R1 P0-2: the factory-wide /api/sense summary never stands in for one task', () => {
  // /api/sense is a summary with no per-task entries. Keys like these at its top level must mark nobody.
  const summary = {
    ok: true,
    stalled_count: 3,
    stalled: true,
    sealed: true,
    overdue: true,
    ci_status: 'failed',
    test_failed: true,
    review_rejected: true,
    pr_ci: 'fail',
    live_state: 'starved',
    stage: 'deploy',
    live_stage: 'deploy',
    deployed: true,
    needs_architect: true,
    testing: true,
  };
  assert.equal(resolveTaskSense(summary, 'T-1'), null);
  assert.equal(resolveTaskSense(summary, 'ok'), null, 'a task that shares a top-level key name gets no record');
  assert.equal(resolveTaskSense(summary, '__proto__'), null);
  assert.equal(resolveTaskSense(summary, 'constructor'), null);
  assert.equal(resolveTaskSense(null, 'T-1'), null);

  const clean = classifyTaskToMonster(apiTask('T-1', 'alpha'), summary);
  assert.deepEqual(clean.affixes, [], 'no affix leaks from the summary');
  assert.equal(clean.deployStaging, false);
  assert.equal(clean.deployed, false);
  assert.equal(deriveTaskStage({ id: 'T-1', state: 'running' }, summary), 'dev');
  assert.equal(deriveTaskStage({ id: 'T-1', state: 'review', risk_tier: 'C1' }, summary), 'review');

  const sim = createRpgSim({ seed: 510, enableWildSpawner: false });
  const tasks = [];
  for (let i = 0; i < 6; i += 1) tasks.push(apiTask(`s-${i}`, `proj-${i % 3}`));
  sim.syncTasks(tasks, summary);
  const real = [...sim.monsters.values()].filter((m) => m.track === 'real');
  assert.equal(real.filter((m) => m.affixes.length > 0).length, 0, 'the summary pollutes 0 of 6 monsters');
  assert.equal(sim.airship.state, 'docked', 'and stages no airship');

  // A real per-task record is still read, keyed by id at the top level or under `tasks`
  assert.deepEqual(resolveTaskSense({ 'T-9': { stalled: true } }, 'T-9'), { stalled: true });
  assert.deepEqual(classifyTaskToMonster(apiTask('T-9', 'alpha'), { 'T-9': { stalled: true } }).affixes, ['enraged']);
  assert.deepEqual(classifyTaskToMonster(apiTask('T-9', 'alpha'), { tasks: { 'T-9': { sealed: true } } }).affixes, ['sealed']);
  assert.deepEqual(classifyTaskToMonster(apiTask('T-8', 'alpha'), { tasks: { 'T-9': { sealed: true } } }).affixes, []);
});

// ============================================================================
// PR-R1: one coordinate system (P0-3) - the simulation reads every landmark from its world
// ============================================================================

// The guild-hall roof on the painted map, as the review probe boxed it (world pixels)
const ROOF_BOX = Object.freeze({ x0: 96, x1: 640, y0: 560, y1: 800 });
const inRoofBox = (x, y) => x >= ROOF_BOX.x0 && x <= ROOF_BOX.x1 && y >= ROOF_BOX.y0 && y <= ROOF_BOX.y1;

test('PR-R1 P0-3: rpg-sim.js holds no station coordinates of its own and the view has no after-the-fact bridge', () => {
  const simSrc = readFileSync(resolve(RPG_DIR, 'rpg-sim.js'), 'utf8');
  assert.equal(/WORLD_STATIONS/.test(simSrc), false, 'rpg-sim.js never touches the procedural station table');
  assert.ok(simSrc.includes('return getStation(this.world, stationId) || getStation(null, stationId);'));
  const viewSrc = readFileSync(resolve(RPG_DIR, 'rpg-view.js'), 'utf8');
  assert.equal(/alignActorsToWalkmask|realignMonstersToWalkmaskHabitats/.test(viewSrc), false);
  assert.ok(viewSrc.includes('sim.setWorld(world)'), 'the view hands the world to the sim and nothing more');
  const renderSrc = readFileSync(resolve(RPG_DIR, 'rpg-render.js'), 'utf8');
  assert.equal(/AMBIENT_LANDMARKS\b/.test(renderSrc), false, 'no hard-coded landmark table in the renderer');

  // No walkmask: the default layout answers, through the same lookup
  const plain = createRpgSim({ seed: 1, enableWildSpawner: false });
  assert.equal(plain.world.source, 'procedural');
  assert.deepEqual([plain._station('bounty_board').x, plain._station('bounty_board').y], [WORLD_STATIONS.bounty_board.x, WORLD_STATIONS.bounty_board.y]);
  assert.deepEqual([plain.airship.x, plain.airship.y], [WORLD_STATIONS.airship_dock.x, WORLD_STATIONS.airship_dock.y]);
  // A world that lacks a station falls back to the default one instead of crashing
  const bare = createRpgSim({ seed: 1, enableWildSpawner: false, world: { ...createProceduralWorld(), stations: {} } });
  assert.equal(bare._station('reward_counter').x, WORLD_STATIONS.reward_counter.x);
});

test('PR-R1 P0-3: on the painted world scrolls fly gate -> board clear of the roof, and every actor sits on painted ground', () => {
  const world = loadPaintedWorld();
  const gate = getStation(world, 'citadel_gate');
  const board = getStation(world, 'bounty_board');
  assert.deepEqual([gate.x, gate.y, board.x, board.y], [544, 432, 692, 976], 'the painted stations');

  const check = (sim, label) => {
    // Scrolls: from the painted gate to the painted board
    assert.ok(sim.bountyScrolls.length >= 4, label);
    for (const sc of sim.bountyScrolls) {
      assert.deepEqual([sc.startX, sc.startY, sc.endX, sc.endY], [544, 432, 692, 976], `${label}: scroll endpoints`);
    }
    // Stationary cast, airship and the guild master
    const dock = getStation(world, 'airship_dock');
    assert.deepEqual([sim.airship.x, sim.airship.y], [dock.x, dock.y], `${label}: airship at the painted dock`);
    const npc = (role) => sim.npcs.find((n) => n.role === role);
    assert.deepEqual([npc('clerk').x, npc('clerk').y], [768, 1048], label);
    assert.deepEqual([npc('smith').x, npc('smith').y], [784, 1104], label);
    assert.deepEqual([npc('appraiser').x, npc('appraiser').y], [960, 1052], label);
    assert.deepEqual([npc('elder').x, npc('elder').y], [1152, 1012], label);
    assert.deepEqual([npc('overlord').x, npc('overlord').y], [544, 432 - 26], label);
    // The guild master stands before the board, beside the queue the adventurers form there (V4)
    assert.ok(Math.hypot(sim.player.x - (692 - 84), sim.player.y - (976 + 62)) <= 40, `${label}: the guild master spawns before the board (${sim.player.x},${sim.player.y})`);
    assert.equal(isPointWalkable(world, sim.player.x, sim.player.y, sim.player.footRadius), true, `${label}: on walkable ground`);
    for (let slot = 0; slot < 6; slot += 1) {
      const q = sim._stationQueuePoint('bounty_board', slot);
      assert.ok(Math.hypot(q.x - sim.player.x, q.y - sim.player.y) >= 38, `${label}: queue place ${slot} is not where the guild master stands`);
    }
    assert.equal(sim.player.footRadius, world.recommendedFootClearance);
    // Heroes and monsters: legal painted ground, monsters inside their own painted habitat
    for (const h of sim.heroes.values()) {
      assert.equal(isPointWalkable(world, h.x, h.y, h.footRadius), true, `${label}: hero ${h.projectId} on walkable ground`);
      assert.equal(h.footRadius, world.recommendedFootClearance);
    }
    for (const m of sim.monsters.values()) {
      const hab = world.habitats[m.habitat];
      assert.equal(isPointWalkable(world, m.x, m.y, m.footRadius), true, `${label}: ${m.id} on walkable ground`);
      const nearest = Math.min(...hab.spawnPoints.map((sp) => Math.hypot(sp.x - m.x, sp.y - m.y)));
      assert.ok(nearest <= 46, `${label}: ${m.id} within its habitat's spawn scatter (${nearest.toFixed(1)}px)`);
      assert.deepEqual([m.homeX, m.homeY], [m.x, m.y]);
    }
  };

  const tasks = [];
  for (let i = 0; i < 8; i += 1) tasks.push(apiTask(`sc-${i}`, `proj-${i % 4}`, { complexity: ['C0', 'C1', 'C2', 'C3'][i % 4], priority: i % 3 }));

  // (a) born on the painted world
  const born = createRpgSim({ world, seed: 31 });
  born.syncTasks(tasks);
  check(born, 'born painted');

  // (b) the way the page really boots: procedural first, tasks synced, the walkmask arrives afterwards
  const late = createRpgSim({ seed: 31 });
  late.syncTasks(tasks);
  assert.equal(late.bountyScrolls[0].endX, WORLD_STATIONS.bounty_board.x, 'before the swap: procedural board');
  late.step(0.2);
  assert.equal(late.setWorld(world), true);
  assert.equal(late.setWorld(null), false);
  check(late, 'late swap');

  // The whole flight, sampled every frame: never over the roof, landing ring on the board
  const landings = [];
  let frames = 0;
  let roofFrames = 0;
  let closestToRoof = Infinity;
  while (late.bountyScrolls.length > 0 && frames < 600) {
    late.step(1 / 60);
    frames += 1;
    for (const sc of late.bountyScrolls) {
      if (inRoofBox(sc.x, sc.y)) roofFrames += 1;
      if (sc.y >= ROOF_BOX.y0 && sc.y <= ROOF_BOX.y1) closestToRoof = Math.min(closestToRoof, sc.x - ROOF_BOX.x1);
    }
    for (const v of late.drainEvents().vfx) {
      if (v.type === 'ground_ring' && v.phase === 'bounty_pinned') landings.push(v);
    }
  }
  assert.equal(late.bountyScrolls.length, 0, 'every scroll landed');
  assert.equal(roofFrames, 0, 'no scroll frame inside the roof box');
  assert.ok(closestToRoof >= 22, `the scroll glow (r=22) stays clear of the roof box, margin ${closestToRoof.toFixed(1)}px`);
  assert.equal(landings.length, tasks.length);
  for (const ring of landings) {
    assert.deepEqual([ring.x, ring.y], [692, 976], 'the landing ring is on the painted board');
    assert.equal(inRoofBox(ring.x, ring.y), false);
  }
});

test('PR-R1 P0-3: E reports the right station at all 10 painted stations (and at the 9 default ones)', () => {
  const world = loadPaintedWorld();
  const sim = createRpgSim({ world, seed: 77, enableWildSpawner: false });
  assert.equal(world.stationIds.length, 10); // nine painted in walkmask.json + the PR-R3 Emergency Bounty Beacon
  const seen = [];
  for (const id of world.stationIds) {
    const st = getStation(world, id);
    sim.player.x = st.standX;
    sim.player.y = st.standY;
    const got = sim.interactNearest(128);
    assert.equal(got.kind, 'station', `E at ${id}`);
    assert.equal(got.stationId, id, `E at ${id} reports ${got.stationId}`);
    assert.equal(got.role, st.role);
    seen.push(got.stationId);
  }
  assert.equal(new Set(seen).size, 10, 'ten different stations, no alias reported twice');
  // Far from everything: nothing
  sim.player.x = 1500;
  sim.player.y = 1200;
  assert.equal(sim.interactNearest(128).kind, 'none');

  const plain = createRpgSim({ seed: 77, enableWildSpawner: false });
  for (const id of STATION_IDS) {
    plain.player.x = WORLD_STATIONS[id].x;
    plain.player.y = WORLD_STATIONS[id].y;
    assert.equal(plain.interactNearest(128).stationId, id, `default world: E at ${id}`);
  }
});

test('PR-R1 P0-3: plan-stage heroes walk to legal ground before the painted board, read, and stay reading', () => {
  const world = loadPaintedWorld();
  const sim = createRpgSim({ world, seed: 12, enableWildSpawner: false });
  const board = getStation(world, 'bounty_board');
  const tasks = [
    apiTask('plan-draft', 'omega', { state: 'draft', stage: 'plan', live_state: 'idle' }),
    apiTask('plan-wait', 'sigma', { state: 'waiting', stage: 'plan', live_state: 'waiting' }),
    apiTask('plan-ready', 'tau', { state: 'ready', stage: 'plan', live_state: 'idle' }),
    apiTask('plan-ready-2', 'upsilon', { state: 'ready', stage: 'plan', live_state: 'idle' }),
    apiTask('plan-ready-3', 'phi', { state: 'ready', stage: 'plan', live_state: 'idle' }),
  ];
  sim.syncTasks(tasks);
  const heroes = [...sim.heroes.values()];
  assert.equal(heroes.length, 5);
  for (const h of heroes) assert.equal(h.state, 'grab_bounty');

  // Ten seconds to get there (the review budget), from the far end of the plaza
  let arrivedAt = null;
  for (let f = 0; f < 600; f += 1) {
    sim.step(1 / 60);
    if (arrivedAt === null && heroes.every((h) => h.pose === 'reading')) arrivedAt = (f + 1) / 60;
  }
  assert.ok(arrivedAt !== null && arrivedAt <= 10, `all five reading within 10s (took ${arrivedAt}s)`);

  // Ten more seconds: nobody goes back to walking on the spot, nobody stacks, everybody is on legal ground
  for (let f = 0; f < 600; f += 1) {
    sim.step(1 / 60);
    for (const h of heroes) assert.equal(h.pose, 'reading', `${h.projectId} keeps reading (frame ${f})`);
  }
  const slots = new Set();
  for (const h of heroes) {
    assert.equal(h.path.length, 0);
    assert.equal(isPointWalkable(world, h.x, h.y, h.footRadius), true, `${h.projectId} stands on walkable ground`);
    assert.ok(Math.hypot(h.x - board.x, h.y - board.y) <= 130, `${h.projectId} is at the painted board`);
    slots.add(h.errand.slotIdx);
  }
  assert.equal(slots.size, 5, 'one queue place each');
  for (let i = 0; i < heroes.length; i += 1) {
    for (let j = i + 1; j < heroes.length; j += 1) {
      assert.ok(Math.hypot(heroes[i].x - heroes[j].x, heroes[i].y - heroes[j].y) >= 34, 'heroes do not stand inside each other');
    }
  }
});

test('PR-R1 P0-3: ship reward, the claiming hero and the airship (with its SRE staging) all use the painted stations', () => {
  const world = loadPaintedWorld();
  const counter = getStation(world, 'reward_counter');
  const dock = getStation(world, 'airship_dock');
  const sim = createRpgSim({ world, seed: 4972, enableWildSpawner: false });

  // Live SRE deploy staging (Item 497 phase 2) keeps working on the painted dock
  sim.syncTasks([
    apiTask('sre-1', 'alpha', { title: 'Alpha Prod Rollout', stage: 'deploy' }),
    apiTask('sre-2', 'sre', { title: 'Proxy Restart Blocked', stage: 'deploy', state: 'blocked', live_state: 'idle' }),
  ]);
  assert.equal(sim.airship.state, 'staging');
  assert.equal(sim.airship.stagingCount, 2);
  assert.equal(sim.airship.stagingBlocked, true);
  assert.equal(sim.airship.stagingTitle, 'Alpha Prod Rollout');
  assert.deepEqual([sim.airship.x, sim.airship.y], [dock.x, dock.y]);
  const alpha = sim.heroes.get('alpha');
  assert.equal(alpha.state, 'carry_deploy');
  for (let f = 0; f < 60 * 20; f += 1) sim.step(1 / 60);
  assert.equal(alpha.pose, 'work', 'the deploy hero reaches the dock and works');
  assert.ok(Math.hypot(alpha.x - dock.standX, alpha.y - dock.standY) <= 90, 'at the painted dock');
  assert.deepEqual([sim.airship.x, sim.airship.y], [dock.x, dock.y], 'a staging airship does not drift');

  // Closing the deploy task: reward burst at the painted counter, hero claims there, airship leaves and returns
  sim.drainEvents();
  sim.syncTasks([
    apiTask('sre-1', 'alpha', { title: 'Alpha Prod Rollout', stage: 'deploy', state: 'closed' }),
    apiTask('sre-2', 'sre', { title: 'Proxy Restart Blocked', stage: 'deploy', state: 'blocked', live_state: 'idle' }),
  ]);
  const burst = sim.drainEvents().vfx.find((v) => v.type === 'ground_ring' && v.phase === 'reward_burst');
  assert.deepEqual([burst.x, burst.y], [counter.x, counter.y], 'the reward burst is on the painted counter');
  assert.equal(sim.airship.state, 'departing');
  assert.equal(sim.airship.stagingCount, 1, 'the other deploy task is still staged');
  assert.equal(alpha.state, 'claim_reward');

  let sawCelebrateAtCounter = false;
  let maxDrift = 0;
  for (let f = 0; f < 60 * 12; f += 1) {
    sim.step(1 / 60);
    maxDrift = Math.max(maxDrift, Math.hypot(sim.airship.x - dock.x, sim.airship.y - dock.y));
    if (alpha.pose === 'celebrate' && Math.hypot(alpha.x - counter.standX, alpha.y - counter.standY) <= 90) sawCelebrateAtCounter = true;
  }
  assert.ok(maxDrift > 300, 'the airship really flew off');
  assert.equal(sim.airship.state, 'staging', 'back in staging for the task still open');
  assert.deepEqual([sim.airship.x, sim.airship.y], [dock.x, dock.y], 'and back at the very dock it left');

  // The claiming hero walks to the painted counter (a second shipped task gives it time to get there)
  sim.syncTasks([
    apiTask('sre-3', 'alpha', { title: 'Second rollout', stage: 'deploy', state: 'closed' }),
    apiTask('sre-2', 'sre', { title: 'Proxy Restart Blocked', stage: 'deploy', state: 'blocked', live_state: 'idle' }),
  ]);
  assert.equal(alpha.state, 'claim_reward');
  alpha.celebrateTimer = 30;
  for (let f = 0; f < 60 * 15; f += 1) {
    sim.step(1 / 60);
    if (alpha.pose === 'celebrate' && Math.hypot(alpha.x - counter.standX, alpha.y - counter.standY) <= 90) sawCelebrateAtCounter = true;
  }
  assert.equal(sawCelebrateAtCounter, true, 'the hero celebrates at the painted counter');
});

// ============================================================================
// PR-R1: monsters walk home, heroes stop and strike (P1-1), wild XP belongs to the guild master (P1-3a)
// ============================================================================

test('PR-R1 P1-1: a monster pushed out of its habitat walks back; nothing ever teleports it', () => {
  const world = loadPaintedWorld();
  const sim = createRpgSim({ world, seed: 61 });
  const viewSrc = readFileSync(resolve(RPG_DIR, 'rpg-view.js'), 'utf8');
  assert.equal(/m\.x = sp\.x|m\.homeX = sp\.x/.test(viewSrc), false, 'the view moves no monster');

  const wild = [...sim.monsters.values()].filter((m) => m.track === 'wild');
  assert.ok(wild.length >= 4);
  for (const m of wild) {
    const hab = world.habitats[m.habitat];
    const home = { x: m.homeX, y: m.homeY };
    // 1.5 habitat radii from the centre, on whatever ground is there (the review probe's exact push)
    m.x = hab.cx + hab.radius * 1.5;
    m.y = hab.cy;
    const pushed = { x: m.x, y: m.y };
    const maxStep = m.speed * (1 / 60) * 1.05 + 0.01;

    sim.step(1 / 60);
    sim.step(1 / 60);
    const twoFrames = Math.hypot(m.x - pushed.x, m.y - pushed.y);
    assert.ok(twoFrames < 20, `${m.id}: 2 frames moved ${twoFrames.toFixed(2)}px, not a 220px snap`);

    let prev = { x: m.x, y: m.y };
    let seconds = 0;
    while (m.returningHome && seconds < 25) {
      sim._stepMonsters(1 / 60);
      const stepLen = Math.hypot(m.x - prev.x, m.y - prev.y);
      assert.ok(stepLen <= maxStep, `${m.id}: one frame moved ${stepLen.toFixed(2)}px (walking pace is ${maxStep.toFixed(2)})`);
      prev = { x: m.x, y: m.y };
      seconds += 1 / 60;
    }
    assert.equal(m.returningHome, false, `${m.id}: home again after ${seconds.toFixed(1)}s`);
    assert.deepEqual([m.homeX, m.homeY], [home.x, home.y], 'its home did not move');
    assert.ok(Math.hypot(m.x - home.x, m.y - home.y) <= Math.max(20, m.radius) + 1);
    assert.equal(isPointWalkable(world, m.x, m.y, m.footRadius), true);
  }

  // Inside the leash nothing happens: no march home for an ordinary stroll
  const calm = wild[0];
  calm.x = calm.homeX + 30;
  calm.y = calm.homeY;
  sim._stepMonsters(1 / 60);
  assert.equal(calm.returningHome, false);
});

test('PR-R1 P1-1: a hero in striking distance plants its feet and attacks instead of shuffling after the ring slot', () => {
  const world = loadPaintedWorld();
  const sim = createRpgSim({ world, seed: 23, enableWildSpawner: false });
  sim.syncTasks([
    apiTask('dev-melee', 'alpha', { complexity: 'C2', priority: 1 }),
    apiTask('dev-boss', 'gamma', { complexity: 'C3', priority: 0 }),
    apiTask('dev-small', 'delta', { complexity: 'C0', priority: 3 }),
  ]);
  const fighters = [...sim.heroes.values()];
  assert.equal(fighters.length, 3);
  for (const h of fighters) assert.equal(h.state, 'fighting');
  const mobOf = (h) => sim.monsters.get(h.assignedMonsterId);
  // D2-A: an adventurer's blows wear the shield (down to the quarter left for the Guild Master) and nothing else
  const shieldFloor = (m) => Math.round(m.maxShieldHp * 0.25);
  const stageHp = new Map(fighters.map((h) => [h.id, mobOf(h).hp]));
  for (const h of fighters) assert.deepEqual(mobOf(h).affixes, [], 'an ordinary dev task is not sealed');
  for (const h of fighters) assert.equal(mobOf(h).shieldHp, mobOf(h).maxShieldHp, 'a full shield before the fight');

  // Let everybody reach their monster
  for (let f = 0; f < 60 * 25; f += 1) sim.step(1 / 60);
  for (const h of fighters) assert.equal(h.engaged, true, `${h.projectId} is in striking distance`);

  // Then watch 12 seconds of the fight
  const before = new Map(fighters.map((h) => [h.id, mobOf(h).shieldHp]));
  const walked = new Map(fighters.map((h) => [h.id, 0]));
  const walkFrames = new Map(fighters.map((h) => [h.id, 0]));
  const attacks = new Map(fighters.map((h) => [h.id, 0]));
  const lastCd = new Map(fighters.map((h) => [h.id, h.attackCooldown]));
  for (let f = 0; f < 60 * 12; f += 1) {
    const pos = new Map(fighters.map((h) => [h.id, { x: h.x, y: h.y }]));
    sim.step(1 / 60);
    for (const h of fighters) {
      // Distance covered on foot. A dash-strike skill (one frame, far beyond walking pace) is an attack, not a shuffle.
      const moved = Math.hypot(h.x - pos.get(h.id).x, h.y - pos.get(h.id).y);
      if (moved <= h.speed * (1 / 60) * 1.5) walked.set(h.id, walked.get(h.id) + moved);
      if (h.pose === 'walk') walkFrames.set(h.id, walkFrames.get(h.id) + 1);
      if (h.attackCooldown > lastCd.get(h.id)) attacks.set(h.id, attacks.get(h.id) + 1);
      lastCd.set(h.id, h.attackCooldown);
    }
  }
  for (const h of fighters) {
    const m = mobOf(h);
    assert.ok(attacks.get(h.id) >= 8, `${h.projectId} attacked ${attacks.get(h.id)} times in 12s (cooldown 1.05s)`);
    assert.ok(m.shieldHp < before.get(h.id) || m.shieldHp === shieldFloor(m), `${h.projectId} really wears its monster's shield`);
    assert.ok(m.shieldHp < m.maxShieldHp && m.shieldHp >= shieldFloor(m) && m.shieldHp > 0, `${h.projectId} never breaks the shield itself (${m.shieldHp}/${m.maxShieldHp})`);
    assert.equal(m.hp, stageHp.get(h.id), `${h.projectId}'s blows do not move the stage health`);
    assert.equal(sim.bossMarkedTaskIds.has(m.taskId), false, 'an adventurer earns no assist mark');
    assert.ok(walkFrames.get(h.id) <= 60 * 12 * 0.25, `${h.projectId} walked ${walkFrames.get(h.id)} of 720 frames`);
    assert.ok(walked.get(h.id) <= 260, `${h.projectId} walked ${walked.get(h.id).toFixed(0)}px in 12s of fighting`);
  }

  // Hysteresis: a small drift of the target does not break the stance, a long one does
  const h = fighters[0];
  const m = mobOf(h);
  m.heldTimer = 0;
  // measured from the hero's ring place, as the sim does (where it happens to stand may already be a few px out)
  const place = sim.ringAllocator.acquireSlot(sim.world, m, h.id, { x: h.x, y: h.y }, {
    attackerRadius: h.radius,
    footRadius: h.footRadius,
    mode: h.combatStyle,
  });
  const ring = Math.hypot(place.x - m.x, place.y - m.y);
  h.engaged = true;
  h.x = m.x - (ring + 14);
  h.y = m.y;
  sim._stepHeroes(1 / 60);
  assert.equal(h.engaged, true, 'a 14px drift keeps the hero planted');
  h.x = m.x - 400;
  sim._stepHeroes(1 / 60);
  assert.equal(h.engaged, false, 'a target far out of reach makes the hero walk again');
});

test('PR-R1 P1-3a: wild-kill XP is credited to the guild master even while a hero is possessed', () => {
  const kills = [];
  const sim = createRpgSim({ seed: 42, enableWildSpawner: false, callbacks: { onWildKill: (ev) => kills.push(ev) } });
  sim.syncTasks([apiTask('own-1', 'alpha')]);
  const hero = sim.heroes.get('alpha');
  assert.equal(sim.possessHero('alpha').ok, true);
  const slime = sim.spawnWildMonster('crystal_slime', 'crystal_grove', { x: 920, y: 210 });
  const playerXp = sim.player.totalXp;
  const heroXp = hero.totalXp;
  sim._handleWildMonsterDeath(slime);
  assert.equal(kills.length, 1);
  assert.equal(sim.player.totalXp, playerXp + slime.xpReward, 'the guild master gets the XP, as the backend ledger records it');
  assert.equal(hero.totalXp, heroXp, 'the possessed hero keeps only its own ship XP');
});

// ============================================================================
// PR-R2: the server's classification is the only one that counts (P1-4, D2-A)
// ============================================================================

const SRC_DIR = resolve(__dirname, '../../../src');

// Run the real backend classifier (rpg.py) over task rows: the records /api/rpg/state would send for them
function serverClassify(tasks) {
  const code = [
    'import json, sys',
    'from tt.ui import rpg',
    'tasks = json.load(sys.stdin)',
    'out = []',
    'for t in tasks:',
    '    m = rpg.classify_task_monster(t, now=1800000000)',
    '    m["task_id"] = t["id"]',
    '    out.append(m)',
    'json.dump(dict(records=out, wild=sorted(rpg.WILD_KILL_SPECIES), stage_order=list(rpg.STAGE_ORDER),',
    '    species={s["id"]: dict(tier=s["tier"], habitat=s["habitat"], xp=rpg.TIER_XP_REWARDS[s["tier"]],',
    '        gold=rpg.TIER_GOLD_REWARDS[s["tier"]], crystal=rpg.TIER_CRYSTAL_REWARDS[s["tier"]]) for s in rpg.MONSTER_SPECIES_LIST}), sys.stdout)',
  ].join('\n');
  const run = spawnSync('python3', ['-B', '-c', code], {
    input: JSON.stringify(tasks),
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: SRC_DIR, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(run.status, 0, `python3 classifier failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

// Rows shaped like /api/tasks, covering every real signal the classification reads
const SIGNAL_ROWS = [
  apiTask('gamma-c3-boss', 'gamma', { title: '[C3] core architecture final review', priority: 0, complexity: 'C3', stage: 'review', segment: 'ship' }),
  apiTask('beta-c2-dep', 'beta', { title: '[C2] rune route lock', priority: 1, complexity: 'C2', state: 'waiting', unmet_deps: ['beta-c1-api'], live_state: 'queued', wait_for: 'beta-c1-api' }),
  apiTask('delta-c2-fail', 'delta', { title: '[C2] regression fix', priority: 1, complexity: 'C2', stage: 'test', pr_ci: 'fail', last_action: 'pytest_failed' }),
  apiTask('alpha-c0-copy', 'alpha', { title: '[C0] copy tweak', priority: 3, complexity: 'C0' }),
  apiTask('alpha-stale-q', 'alpha', { state: 'ready', live_state: 'queued' }),
  apiTask('alpha-stalled', 'alpha', { live_state: 'stalled' }),
  apiTask('alpha-starved', 'alpha', { live_state: 'starved', pr_ci: 'pending' }),
  apiTask('beta-blocked', 'beta', { state: 'blocked', live_state: 'idle' }),
  apiTask('beta-owner', 'beta', { state: 'decision', wait_for: 'owner', stage: '' }),
  apiTask('beta-waiting', 'beta', { state: 'waiting', live_state: 'waiting', wait_for: 'upstream review', stage: '' }),
  apiTask('gamma-deploy', 'gamma', { title: '[C3] release train', priority: 1, complexity: 'C3', stage: 'deploy', segment: 'ship' }),
  apiTask('gamma-live-sre', 'gamma', { stage: 'dev', live_stage: 'sre' }),
  apiTask('delta-spec', 'delta', { stage: 'spec', state: 'ready' }),
  apiTask('delta-arch', 'delta', { stage: 'architect', complexity: 'C3' }),
  apiTask('delta-noexplicit', 'delta', { stage: '', state: 'review' }),
  apiTask('delta-seg-test', 'delta', { stage: '', segment: 'qa-pass' }),
];

test('PR-R2 P1-4: one species / tier / reward table on both sides, and the wild track is the same set', () => {
  const server = serverClassify([]);
  assert.deepEqual(Object.keys(server.species).sort(), [...MONSTER_SPECIES_IDS].sort());
  for (const id of MONSTER_SPECIES_IDS) {
    const sp = MONSTER_CATALOG[id];
    assert.deepEqual(
      { tier: sp.tier, habitat: sp.habitat, xp: sp.xpReward, gold: sp.goldReward, crystal: sp.crystalReward },
      server.species[id],
      `${id}: the page and the server table agree`,
    );
  }
  // S2: what the sim may spawn on the wild track is exactly what /api/rpg/wild-kill accepts
  const spawnable = MONSTER_SPECIES_IDS.filter((id) => !MONSTER_CATALOG[id].isBoss).sort();
  assert.deepEqual(spawnable, server.wild);
  assert.equal(server.wild.includes('astral_overlord'), false);
  const sim = createRpgSim({ seed: 62, enableWildSpawner: true });
  for (let i = 0; i < 400; i += 1) sim.spawnWildMonster();
  sim._ensureWildPopulation(7);
  for (const m of sim.monsters.values()) {
    assert.ok(server.wild.includes(m.speciesId), `wild ${m.speciesId} is accepted by the server`);
    assert.equal(m.tier, server.species[m.speciesId].tier, 'and it reports the species tier (S1)');
  }
  assert.deepEqual(server.stage_order, [...TASK_STAGE_ORDER]);
});

test('PR-R2 P1-4: the sim shows the server classification, field for field, instead of its own', () => {
  const { records } = serverClassify(SIGNAL_ROWS);
  const byId = new Map(records.map((r) => [r.task_id, r]));

  // The drift this closes: the page said T7 / +550 for the boss the server settles as T8 / +900
  const boss = SIGNAL_ROWS[0];
  const localBoss = classifyTaskToMonster(boss);
  const serverBoss = byId.get('gamma-c3-boss');
  assert.equal(localBoss.tier, 7);
  assert.equal(localBoss.xpReward, 550);
  assert.deepEqual([serverBoss.species_id, serverBoss.tier, serverBoss.reward_xp], ['astral_overlord', 8, 900]);

  const sim = createRpgSim({ seed: 71, enableWildSpawner: false, world: loadPaintedWorld() });
  sim.syncTasks(SIGNAL_ROWS, null, { classifications: records });
  for (const row of SIGNAL_ROWS) {
    const rec = byId.get(row.id);
    const mob = sim.monsters.get(sim.realTaskToMonsterId.get(row.id));
    assert.ok(mob, row.id);
    assert.deepEqual(
      {
        species_id: mob.speciesId, tier: mob.tier, habitat: mob.habitat, reward_xp: mob.xpReward,
        gold_reward: mob.goldReward, crystal_reward: mob.crystalReward, affixes: mob.affixes,
        awaiting_decision: mob.awaitingDecision, stage_index: mob.stageIndex, stage_hp_ratio: mob.stageHpRatio,
      },
      {
        species_id: rec.species_id, tier: rec.tier, habitat: rec.habitat, reward_xp: rec.reward_xp,
        gold_reward: rec.gold_reward, crystal_reward: rec.crystal_reward, affixes: rec.affixes,
        awaiting_decision: rec.awaiting_decision, stage_index: rec.stage_index, stage_hp_ratio: rec.stage_hp_ratio,
      },
      `${row.id}: monster === /api/rpg/state record`,
    );
    assert.equal(mob.classifiedBy, 'server');
    assert.equal(mob.maxHp, MONSTER_CATALOG[rec.species_id].maxHp);
    assert.equal(rec.reward_xp, rec.xp_reward, 'both reward names are sent');
  }

  // A later sync from the task feed alone (no state with it) keeps every record
  sim.syncTasks(SIGNAL_ROWS);
  const again = sim.monsters.get(sim.realTaskToMonsterId.get('gamma-c3-boss'));
  assert.deepEqual([again.speciesId, again.tier, again.xpReward, again.classifiedBy], ['astral_overlord', 8, 900, 'server']);
});

test('PR-R2 P1-4: on the real signal fields the local fallback agrees with the server (affixes, stage, progress)', () => {
  const { records } = serverClassify(SIGNAL_ROWS);
  const want = {
    'gamma-c3-boss': [[], 'review'],
    'beta-c2-dep': [['sealed'], 'dev'],
    'delta-c2-fail': [['cursed'], 'test'],
    'alpha-c0-copy': [[], 'dev'],
    'alpha-stale-q': [[], 'dev'],
    'alpha-stalled': [['enraged'], 'dev'],
    'alpha-starved': [['enraged'], 'dev'],
    'beta-blocked': [['enraged'], 'dev'],
    'beta-owner': [[], 'c3'],
    'beta-waiting': [[], 'plan'],
    'gamma-deploy': [[], 'deploy'],
    'gamma-live-sre': [[], 'deploy'],
    'delta-spec': [[], 'plan'],
    'delta-arch': [[], 'c3'],
    'delta-noexplicit': [[], 'review'],
    'delta-seg-test': [[], 'test'],
  };
  assert.equal(records.length, Object.keys(want).length);
  for (let i = 0; i < SIGNAL_ROWS.length; i += 1) {
    const row = SIGNAL_ROWS[i];
    const rec = records[i];
    const local = classifyTaskToMonster(row);
    const stage = deriveTaskStage(row);
    assert.deepEqual([rec.affixes, rec.stage], want[row.id], `${row.id}: server`);
    assert.deepEqual([local.affixes, stage], want[row.id], `${row.id}: page`);
    assert.equal(local.awaitingDecision, rec.awaiting_decision, `${row.id}: awaiting decision`);
    assert.deepEqual(
      stageProgress(stage),
      { stageIndex: rec.stage_index, stageHpRatio: rec.stage_hp_ratio },
      `${row.id}: six-segment progress`,
    );
  }
  // The six segments: plan 0 .. deploy 5, the bar going down one sixth a stage; a shipped task has none left
  assert.deepEqual(TASK_STAGE_ORDER.map((st) => stageProgress(st)), [
    { stageIndex: 0, stageHpRatio: 1 },
    { stageIndex: 1, stageHpRatio: 0.8333 },
    { stageIndex: 2, stageHpRatio: 0.6667 },
    { stageIndex: 3, stageHpRatio: 0.5 },
    { stageIndex: 4, stageHpRatio: 0.3333 },
    { stageIndex: 5, stageHpRatio: 0.1667 },
  ]);
  assert.deepEqual(stageProgress('ship'), { stageIndex: 5, stageHpRatio: 0 });
  assert.deepEqual(stageProgress('nonsense'), { stageIndex: 0, stageHpRatio: 1 });
});

test('PR-R2 P1-4: a task with no record yet shows the local guess, then becomes the server monster in place', () => {
  const row = SIGNAL_ROWS[0];
  const { records } = serverClassify([row]);
  const sim = createRpgSim({ seed: 73, enableWildSpawner: false, world: loadPaintedWorld() });

  // Fresh from the live feed: nothing from the server yet
  sim.syncTasks([row]);
  const mob = sim.monsters.get(sim.realTaskToMonsterId.get(row.id));
  assert.deepEqual([mob.classifiedBy, mob.tier, mob.xpReward], ['local', 7, 550]);
  assert.deepEqual([mob.stageIndex, mob.stageHpRatio], [3, 0.5], 'stage progress is there from the first frame');
  assert.equal(mob.hp, Math.round(mob.maxHp / 2), 'and the health bar shows it');
  mob.shieldHp = Math.round(mob.maxShieldHp / 4);
  const at = { x: mob.x, y: mob.y, id: mob.id };

  // /api/rpg/state arrives: same monster object, same spot, the server's identity and numbers
  sim.syncTasks([row], null, { classifications: records });
  const after = sim.monsters.get(sim.realTaskToMonsterId.get(row.id));
  assert.equal(after, mob, 'not respawned');
  assert.deepEqual({ x: mob.x, y: mob.y, id: mob.id }, at, 'not moved by hand');
  assert.deepEqual([mob.classifiedBy, mob.speciesId, mob.tier, mob.habitat, mob.xpReward], ['server', 'astral_overlord', 8, 'abyssal_altar', 900]);
  assert.equal(mob.maxHp, MONSTER_CATALOG.astral_overlord.maxHp);
  assert.equal(mob.hp, Math.round(mob.maxHp * 0.5), 'health is the stage share of the new maximum');
  assert.ok(Math.abs(mob.shieldHp / mob.maxShieldHp - 0.25) < 0.01, 'the shield keeps its share');
  assert.equal(mob.radius, MONSTER_CATALOG.astral_overlord.radius);
  // its new habitat is a walk away, on its own feet
  const altar = sim.world.habitats.abyssal_altar;
  for (let i = 0; i < 2400; i += 1) sim.step(1 / 30);
  assert.ok(Math.hypot(mob.x - mob.homeX, mob.y - mob.homeY) < Math.hypot(at.x - mob.homeX, at.y - mob.homeY), 'it walked towards home');
  assert.ok(altar, 'the painted world has the altar');

  // A state snapshot that no longer lists the task does not turn it back into the local guess
  sim.syncTasks([row], null, { classifications: [] });
  assert.deepEqual([mob.classifiedBy, mob.speciesId, mob.tier, mob.xpReward], ['server', 'astral_overlord', 8, 900]);
  // while its live signals still follow the feed
  sim.syncTasks([{ ...row, pr_ci: 'fail' }]);
  assert.deepEqual(mob.affixes, ['cursed']);

  // Ship: the adventurer is paid what the server record says, not the local 550
  const paid = [];
  const shipSim = createRpgSim({ seed: 74, enableWildSpawner: false, callbacks: { onShipReward: (ev) => paid.push(ev) } });
  shipSim.syncTasks([row], null, { classifications: records });
  shipSim.syncTasks([{ ...row, state: 'closed' }]);
  assert.equal(paid.length, 1);
  assert.equal(paid[0].xpAward, 900);

  // A record the page cannot draw (unknown species) is ignored, never half-applied
  const local = classifyTaskToMonster(row);
  assert.equal(applyServerClassification(local, { species_id: 'no_such_beast', tier: 8 }), local);
  assert.equal(applyServerClassification(local, null), local);
  const partial = applyServerClassification(local, { species_id: 'void_dragon', affixes: ['cursed', 'made_up'] });
  assert.deepEqual([partial.speciesId, partial.tier, partial.xpReward, partial.affixes], ['void_dragon', 7, 550, ['cursed']]);
});
