// Unit tests for tt RPG World core modules: world/walkmask/A*, 3-layer anti-stacking physics,
// deep longevity progression, 7-layer paper-doll composer, and dual-track RPG simulator.
// Run directly: node --test tests/ui/js/test_rpg_core.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  getZoneAt,
  hasLineOfSight,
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
  classifyTaskToMonster,
  cumulativeXpForLevel,
  getJobTier,
  getRankForClass,
  levelFromTotalXp,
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

test('world schema exports exact dimensions, 6 zones, 8 stations, 5 habitats & RLE round-trip', () => {
  assert.equal(WORLD_W, 2048);
  assert.equal(WORLD_H, 1280);
  assert.equal(NAV_CELL, 4);
  assert.equal(NAV_COLS, 512);
  assert.equal(NAV_ROWS, 320);
  assert.equal(WORLD_ZONES.length, 6);
  assert.equal(STATION_IDS.length, 8);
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

  // 2. Sync a real unfinished PR task & hammer it all the way to the HP=1 safety floor!
  sim.syncTasks([
    { id: 'pr_real_99', project: 'core', title: 'C3 Core Engine Upgrade', state: 'running', risk_tier: 'C3', priority: 0 },
  ]);
  const realMobId = sim.realTaskToMonsterId.get('pr_real_99');
  const realMob = sim.monsters.get(realMobId);
  assert.ok(realMob && realMob.track === 'real');

  let sawShieldShatter = false;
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
  }

  assert.equal(realMob.shieldHp, 0, 'Player attacks must break real PR Noise Shield');
  assert.equal(sawShieldShatter, true, 'Breaking Noise Shield must emit shield_shatter VFX');
  assert.equal(realMob.alive, true, 'Real PR monster MUST remain alive despite player attacks');
  assert.equal(realMob.hp, 1, `Real PR monster HP MUST clamp cleanly at 1 under heavy player burst, got ${realMob.hp}`);
  assert.equal(bossMarks.length, 1, 'Player attacks must stamp +15% boss_mark callback');
  assert.equal(bossMarks[0].bonusPct, 15);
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

  // Player stamps boss_mark (+15% Ship assist bonus)
  sim.player.x = mob.x - 42;
  sim.player.y = mob.y;
  sim.setPlayerInput({ aimX: mob.x, aimY: mob.y });
  sim.triggerPrimaryAttack();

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
