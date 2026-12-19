// Unit tests for tt RPG Extensible Skill Engine (Schema v1):
// 20 built-in skills, strict plugin validation, all 8 delivery primitives, 7 composable effects,
// VFX/SFX event emission, and runtime hot-loaded plugin execution in RpgSim.
// Run directly: node --test tests/ui/js/test_rpg_skills.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_SKILLS,
  DELIVERY_TYPES,
  EFFECT_TYPES,
  SKILL_SCHEMA_VERSION,
  SkillEngine,
  SkillRegistry,
  validateSkillSpec,
} from '../../../src/tt/ui/static/rpg/rpg-skills.js';
import { createProceduralWorld, DEFAULT_FOOT_CLEARANCE } from '../../../src/tt/ui/static/rpg/rpg-world.js';
import { canStandAt } from '../../../src/tt/ui/static/rpg/rpg-physics.js';
import { CLASS_IDS } from '../../../src/tt/ui/static/rpg/rpg-progression.js';
import { createRpgSim } from '../../../src/tt/ui/static/rpg/rpg-sim.js';

function makeCaster(overrides = {}) {
  return {
    id: 'caster_1',
    isPlayer: true,
    x: 900,
    y: 220,
    atk: 40,
    radius: 16,
    footRadius: DEFAULT_FOOT_CLEARANCE,
    facing: 1,
    aimAngle: 0,
    alive: true,
    invulnTimer: 0,
    ...overrides,
  };
}

function makeEnemy(id, x, y, overrides = {}) {
  return {
    id,
    x,
    y,
    radius: 18,
    hp: 300,
    maxHp: 300,
    shieldHp: 80,
    maxShieldHp: 80,
    alive: true,
    isBoss: false,
    stunTimer: 0,
    bossMark: null,
    ...overrides,
  };
}

// ============================================================================
// 1. Registry Coverage & Strict Validation
// ============================================================================

test('SkillRegistry loads all 20 built-in skills covering all 8 delivery primitives and 7 effects', () => {
  const reg = new SkillRegistry();
  assert.equal(BUILTIN_SKILLS.length, 20);
  assert.equal(reg.size, 20);

  const seenDeliveries = new Set();
  const seenEffects = new Set();
  for (const s of reg.list()) {
    assert.equal(s.schemaVersion, SKILL_SCHEMA_VERSION);
    seenDeliveries.add(s.delivery);
    for (const eff of s.effects) {
      seenEffects.add(eff.type);
    }
  }

  for (const d of DELIVERY_TYPES) {
    assert.equal(seenDeliveries.has(d), true, `Missing built-in skill for delivery primitive: ${d}`);
  }
  for (const e of EFFECT_TYPES) {
    assert.equal(seenEffects.has(e), true, `Missing built-in skill for effect type: ${e}`);
  }

  for (const cid of CLASS_IDS) {
    const loadout = reg.getDefaultLoadout(cid);
    for (const [slot, sid] of Object.entries(loadout)) {
      assert.equal(reg.has(sid), true, `Class ${cid} slot ${slot} references unknown skill ${sid}`);
    }
  }
});

test('strict skill validation rejects unsafe/malformed plugin specs and batch registerSkills isolates errors', () => {
  const badUrl = validateSkillSpec({
    id: 'bad_url_skill',
    name: `${'ht'}tps://invalid.example/skill`,
    delivery: 'melee_arc',
    effects: [{ type: 'damage', power: 1 }],
  });
  assert.equal(badUrl.ok, false);

  const badHtml = validateSkillSpec({
    id: 'bad_html_skill',
    name: '<img src=x>',
    delivery: 'melee_arc',
    effects: [{ type: 'damage', power: 1 }],
  });
  assert.equal(badHtml.ok, false);

  const badDelivery = validateSkillSpec({
    id: 'bad_delivery',
    name: 'Invalid',
    delivery: 'teleport_nuke',
    effects: [{ type: 'damage', power: 1 }],
  });
  assert.equal(badDelivery.ok, false);

  const reg = new SkillRegistry();
  assert.throws(() => reg.registerSkill({ id: 'BAD ID!', name: 'x', delivery: 'melee_arc', effects: [] }));

  const batch = reg.registerSkills([
    {
      id: 'plugin_spark_arc',
      name: 'Plugin Spark Arc',
      delivery: 'melee_arc',
      range: 95,
      arcDeg: 140,
      effects: [{ type: 'damage', power: 1.5 }],
      vfx: { color: '#22d3ee' },
    },
    {
      id: 'broken_plugin',
      name: 'Broken',
      delivery: 'unknown_mode',
      effects: [],
    },
  ]);
  assert.equal(batch.registered.length, 1);
  assert.equal(batch.rejected.length, 1);
  assert.equal(reg.has('plugin_spark_arc'), true);
  assert.equal(reg.has('broken_plugin'), false);
});

// ============================================================================
// 2. All 8 Delivery Primitives & 7 Composable Effects
// ============================================================================

test('Primitive 1 (melee_arc): directional arc hit, knockback, stun, shield_break & slash_arc VFX', () => {
  const world = createProceduralWorld();
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 900, y: 220 });
  const front = makeEnemy('front', 960, 220, { shieldHp: 30 });
  const behind = makeEnemy('behind', 840, 220);

  const res = engine.castSkill(caster, 'shockwave_uppercut', {
    world,
    enemies: [front, behind],
    aimX: 980,
    aimY: 220,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hits, 1);
  assert.deepEqual(res.hitTargets, ['front']);
  assert.equal(front.shieldHp, 0, 'shield_break should shatter 30 shield');
  assert.ok(front.x > 960, 'knockback should push front enemy east');
  assert.ok(front.stunTimer > 0, 'stun effect should set stunTimer');
  assert.equal(behind.hp, 300, 'Enemy behind directional arc should not be hit');

  const evs = engine.drainEvents();
  assert.ok(evs.vfx.some((v) => v.type === 'slash_arc'));
  assert.ok(evs.vfx.some((v) => v.type === 'shield_shatter'));
  assert.ok(evs.vfx.some((v) => v.type === 'damage_number'));
  assert.ok(evs.vfx.some((v) => v.type === 'hit_stop'));
  assert.ok(evs.vfx.some((v) => v.type === 'screen_shake'));
  assert.ok(evs.sfx.length >= 1);
});

test('Primitive 2 (line_pierce): piercing beam hits aligned foes, ignores off-axis & emits ult_dim', () => {
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 800, y: 220 });
  const e1 = makeEnemy('e1', 900, 220);
  const e2 = makeEnemy('e2', 1050, 225);
  const offAxis = makeEnemy('off', 920, 340);

  const res = engine.castSkill(caster, 'astral_sever', {
    enemies: [e1, e2, offAxis],
    aimX: 1120,
    aimY: 220,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hits, 2);
  assert.ok(res.hitTargets.includes('e1') && res.hitTargets.includes('e2'));
  assert.equal(offAxis.hp, 300);
  assert.ok(e1.bossMark && e1.bossMark.bonusPct === 15);

  const evs = engine.drainEvents();
  assert.ok(evs.vfx.some((v) => v.type === 'beam'));
  assert.ok(evs.vfx.some((v) => v.type === 'ult_dim'));
});

test('Primitive 3 (projectile_homing): spawns homing projectiles that track and detonate on step()', () => {
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 820, y: 220 });
  const target = makeEnemy('e_home', 990, 240, { hp: 500, shieldHp: 100 });

  const res = engine.castSkill(caster, 'tarot_barrage', {
    enemies: [target],
    aimX: 990,
    aimY: 240,
  });
  assert.equal(res.ok, true);
  assert.equal(res.spawnIds.length, 4);
  assert.equal(engine.activeProjectiles.length, 4);

  for (let i = 0; i < 60; i += 1) {
    engine.step(0.05, { enemies: [target] });
  }

  assert.equal(engine.activeProjectiles.length, 0, 'All homing cards should have reached target');
  assert.ok(target.hp < 500 || target.shieldHp < 100, 'Homing cards must deal damage upon impact');
  const evs = engine.drainEvents();
  assert.ok(evs.vfx.some((v) => v.type === 'projectile'));
});

test('Primitive 4 (chain_jump): bounces lightning across 5 nearby targets with stun & lightning_chain VFX', () => {
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 750, y: 220 });
  const enemies = [
    makeEnemy('c1', 830, 220),
    makeEnemy('c2', 910, 230),
    makeEnemy('c3', 990, 210),
    makeEnemy('c4', 1070, 230),
    makeEnemy('c5', 1140, 220),
  ];

  const res = engine.castSkill(caster, 'arc_chain_surge', {
    enemies,
    aimX: 830,
    aimY: 220,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hits, 5);
  for (const e of enemies) {
    assert.ok(e.hp < 300, `Expected ${e.id} damaged by chain lightning`);
    assert.ok(e.stunTimer > 0, `Expected ${e.id} stunned by arc_chain_surge`);
  }

  const evs = engine.drainEvents();
  const chainVfx = evs.vfx.find((v) => v.type === 'lightning_chain');
  assert.ok(chainVfx && chainVfx.points.length === 6, 'Expected caster + 5 chain vertices');
});

test('Primitive 5 (aoe_ground): delayed telegraph detonates on step() & applies burn_dot ticks', () => {
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 800, y: 220 });
  const target = makeEnemy('e_meteor', 960, 220, { hp: 800, shieldHp: 0 });

  const res = engine.castSkill(caster, 'orbital_meteor_code', {
    enemies: [target],
    aimX: 960,
    aimY: 220,
  });
  assert.equal(res.ok, true);
  assert.equal(engine.activeZones.length, 1);
  assert.equal(target.hp, 800, 'Delayed meteor should not damage before delaySec expires');

  // Step past 0.45s delay -> detonates!
  for (let i = 0; i < 12; i += 1) {
    engine.step(0.05, { enemies: [target] });
  }
  const hpAfterBlast = target.hp;
  assert.equal(engine.activeZones.length, 0);
  assert.ok(hpAfterBlast < 800, 'Detonation must damage enemy inside radius');
  assert.ok(engine.activeDots.length >= 1, 'orbital_meteor_code must apply burn_dot');

  // Step another 2.0s -> burn DoT ticks reduce HP further
  for (let i = 0; i < 40; i += 1) {
    engine.step(0.05, { enemies: [target] });
  }
  assert.ok(target.hp < hpAfterBlast, 'burn_dot must deal periodic damage over time');

  const evs = engine.drainEvents();
  assert.ok(evs.vfx.some((v) => v.type === 'ground_ring' && v.phase === 'telegraph'));
  assert.ok(evs.vfx.some((v) => v.type === 'ground_ring' && v.phase === 'detonate'));
});

test('Primitive 6 (dash_strike): invulnerable dash hits corridor enemies, emits dash_ghost & obeys wall-slide', () => {
  const world = createProceduralWorld();
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 820, y: 220 });
  const corridorMob = makeEnemy('e_dash', 910, 220);

  const res = engine.castSkill(caster, 'iaijutsu_flash', {
    world,
    enemies: [corridorMob],
    aimX: 1020,
    aimY: 220,
  });

  assert.equal(res.ok, true);
  assert.equal(res.hits, 1);
  assert.ok(caster.x > 960, 'Caster must dash forward');
  assert.ok(caster.invulnTimer > 0, 'Dash must grant brief invulnerability');
  assert.equal(canStandAt(world, caster.x, caster.y, DEFAULT_FOOT_CLEARANCE), true);

  const evs = engine.drainEvents();
  assert.equal(evs.vfx.filter((v) => v.type === 'dash_ghost').length, 3);

  // Wall safety: dashing straight toward North border wall never clips out of bounds
  const edgeCaster = makeCaster({ id: 'edge_dasher', x: 900, y: 60 });
  engine.castSkill(edgeCaster, 'backstep_vault', {
    world,
    enemies: [],
    aimX: 900,
    aimY: -200,
  });
  assert.equal(canStandAt(world, edgeCaster.x, edgeCaster.y, DEFAULT_FOOT_CLEARANCE), true);
});

test('Primitive 7 (aura_buff): grants ally_haste within radius and stamps boss_mark', () => {
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 900, y: 220 });
  const nearAlly = { id: 'ally_near', x: 980, y: 230, radius: 16, alive: true };
  const farAlly = { id: 'ally_far', x: 1500, y: 230, radius: 16, alive: true };
  const boss = makeEnemy('boss_1', 1020, 220, { isBoss: true });

  const res = engine.castSkill(caster, 'guild_rally_banner', {
    allies: [nearAlly, farAlly],
    enemies: [boss],
  });

  assert.equal(res.ok, true);
  assert.ok(engine.getSpeedMultiplier(caster.id) > 1.2);
  assert.ok(engine.getSpeedMultiplier(nearAlly.id) > 1.2);
  assert.equal(engine.getSpeedMultiplier(farAlly.id), 1);
  assert.ok(boss.bossMark && boss.bossMark.bonusPct === 15);
});

test('Primitive 8 (summon_unit): deploys autonomous drone turret that fires multiple shots and expires', () => {
  const world = createProceduralWorld();
  const engine = new SkillEngine();
  const caster = makeCaster({ x: 880, y: 220 });
  const target = makeEnemy('e_turret', 990, 220, { hp: 900, shieldHp: 0 });

  const res = engine.castSkill(caster, 'prism_drone_turret', {
    world,
    enemies: [target],
    aimX: 990,
    aimY: 220,
  });

  assert.equal(res.ok, true);
  assert.equal(engine.activeSummons.length, 1);

  for (let i = 0; i < 60; i += 1) {
    engine.step(0.05, { world, enemies: [target] });
  }
  assert.ok(engine.activeSummons[0].shotsFired >= 3, 'Drone turret must fire multiple autonomous shots');
  assert.ok(target.hp < 900);

  // Advance past 8s duration -> despawns cleanly
  for (let i = 0; i < 120; i += 1) {
    engine.step(0.05, { world, enemies: [target] });
  }
  assert.equal(engine.activeSummons.length, 0);
});

// ============================================================================
// 3. Dynamic Runtime registerSkill() Plugin Hot-Loading inside RpgSim
// ============================================================================

test('runtime registerSkill() plugin can be equipped to Q slot and executed immediately in RpgSim', () => {
  const sim = createRpgSim({ seed: 123, enableWildSpawner: false });

  // Hot-load a custom user plugin skill at runtime (mirroring /api/rpg/skills)
  const customSpec = {
    schemaVersion: 1,
    id: 'plasma_nova_chain',
    name: 'Plasma Nova Chain',
    nameZh: '電漿新星連鎖',
    classId: 'any',
    slotHint: 'Q',
    cooldownSec: 3.0,
    delivery: 'chain_jump',
    range: 260,
    jumpRange: 200,
    count: 4,
    effects: [
      { type: 'damage', power: 2.2, hits: 1 },
      { type: 'shield_break', power: 2.5 },
      { type: 'burn_dot', dps: 25, durationSec: 3.0 },
      { type: 'boss_mark', bonusPct: 15, durationSec: 15 },
    ],
    vfx: { preset: 'lightning_chain', color: '#ec4899', accent: '#38bdf8', hitStopSec: 0.06, shakeIntensity: 6 },
    sfx: 'plugin_plasma',
  };

  const registered = sim.registerSkill(customSpec);
  assert.equal(registered.id, 'plasma_nova_chain');
  assert.equal(registered.isPlugin, true);
  assert.equal(sim.setPlayerLoadout('Q', 'plasma_nova_chain'), true);

  // Spawn 3 wild targets & 1 real PR boss in range
  const w1 = sim.spawnWildMonster('crystal_slime', 'crystal_grove', { x: 900, y: 210 });
  const w2 = sim.spawnWildMonster('glitch_wisp', 'crystal_grove', { x: 960, y: 220 });
  sim.syncTasks([{ id: 'pr_plug', project: 'plug', title: 'C2 Plugin Target', state: 'running', risk_tier: 'C2' }]);
  const realMob = sim.monsters.get(sim.realTaskToMonsterId.get('pr_plug'));
  realMob.x = 1020;
  realMob.y = 215;

  sim.player.x = 840;
  sim.player.y = 210;
  sim.setPlayerInput({ aimX: 900, aimY: 210 });

  const castRes = sim.castSlot('Q');
  assert.equal(castRes.ok, true);
  assert.equal(castRes.skillId, 'plasma_nova_chain');
  assert.equal(castRes.hits, 3);
  assert.ok(w1.hp < w1.maxHp || !w1.alive);
  assert.ok(w2.hp < w2.maxHp || !w2.alive);
  assert.ok(realMob.alive && realMob.hp >= 1, 'Custom plugin skill must still uphold Real-PR safety guarantee!');
  // D5-A: a skill's boss_mark effect marks a wild target, never a real PR boss (its mark is earned by breaking
  // the shield, and this one cast only dented it)
  assert.ok(realMob.shieldHp > 0 && realMob.shieldHp < realMob.maxShieldHp, 'the plugin wore the shield down');
  assert.equal(realMob.bossMark, null);
  assert.equal(sim.bossMarkedTaskIds.size, 0);
  for (const w of [w1, w2]) if (w.alive) assert.equal(w.bossMark.bonusPct, 15, 'wild targets carry the skill mark');

  // Cooldown prevents immediate double-cast
  const retry = sim.castSlot('Q');
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'cooldown');

  const evs = sim.drainEvents();
  assert.ok(evs.vfx.some((v) => v.type === 'lightning_chain'));
  assert.ok(evs.sfx.some((s) => s.type === 'plugin_plasma'));
});

test('Wave 1A /api/rpg/skills snake_case Schema v1 JSON (nested delivery + *_ms/_px aliases) registers & executes', () => {
  const world = createProceduralWorld();
  const reg = new SkillRegistry();
  const engine = new SkillEngine({ registry: reg });

  // Raw Wave 1A backend snake_case payload with nested delivery object & *_ms / *_px keys
  const rawWave1AChain = {
    schema_version: 1,
    id: 'w1a_volt_cascade',
    name: 'Volt Cascade',
    name_zh: '電弧串聯',
    class_id: 'holo_mage',
    slot_hint: 'Q',
    cooldown_ms: 4500,
    range_px: 280,
    delivery: {
      type: 'chain_jump',
      jumps: 4,
      radius_px: 120,
      width_px: 32,
      speed_px_s: 520,
      duration_ms: 3500,
    },
    effects: [
      { type: 'damage', power: 1.6, hits: 1 },
      { type: 'stun', duration_ms: 900 },
      { type: 'boss_mark', bonus_pct: 15, duration_ms: 14000 },
    ],
    vfx: {
      preset: 'lightning_chain',
      color: '#38bdf8',
      accent: '#facc15',
      hit_stop_ms: 65,
      screen_shake: 7,
      ult_dim: true,
    },
    sfx: 'w1a_chain',
  };

  const rawWave1ADash = {
    schema_version: 1,
    id: 'w1a_neon_blink',
    name: 'Neon Blink Slash',
    class_id: 'street_blade',
    slot_hint: 'Space',
    cooldown_ms: 2500,
    delivery: {
      type: 'dash_strike',
      dash_px: 160,
      width_px: 48,
      arc_deg: 140,
      count: 2,
    },
    effects: [
      { type: 'damage', power: 1.4 },
      { type: 'burn_dot', dps: 20, duration_ms: 2500 },
    ],
    vfx: {
      color: '#00e5ff',
      hit_stop_ms: 45,
      screen_shake: 4,
    },
  };

  const specChain = reg.registerSkill(rawWave1AChain);
  assert.equal(specChain.classId, 'holo_mage');
  assert.equal(specChain.slotHint, 'Q');
  assert.equal(specChain.cooldownSec, 4.5);
  assert.equal(specChain.range, 280);
  assert.equal(specChain.delivery, 'chain_jump');
  assert.equal(specChain.count, 4);
  assert.equal(specChain.radius, 120);
  assert.equal(specChain.width, 32);
  assert.equal(specChain.speed, 520);
  assert.equal(specChain.durationSec, 3.5);
  assert.equal(specChain.effects[1].durationSec, 0.9);
  assert.equal(specChain.effects[2].bonusPct, 15);
  assert.equal(specChain.effects[2].durationSec, 14);
  assert.equal(specChain.vfx.hitStopSec, 0.065);
  assert.equal(specChain.vfx.shakeIntensity, 7);
  assert.equal(specChain.vfx.ultDim, true);

  const specDash = reg.registerSkill(rawWave1ADash);
  assert.equal(specDash.delivery, 'dash_strike');
  assert.equal(specDash.dashDist, 160);
  assert.equal(specDash.width, 48);
  assert.equal(specDash.arcDeg, 140);
  assert.equal(specDash.count, 2);
  assert.equal(specDash.cooldownSec, 2.5);
  assert.equal(specDash.effects[1].durationSec, 2.5);

  // Execute both Wave 1A skills through SkillEngine!
  const caster = makeCaster({ x: 820, y: 220 });
  const e1 = makeEnemy('w1a_e1', 900, 220);
  const e2 = makeEnemy('w1a_e2', 990, 225);
  const resChain = engine.castSkill(caster, 'w1a_volt_cascade', {
    world,
    enemies: [e1, e2],
    aimX: 900,
    aimY: 220,
  });
  assert.equal(resChain.ok, true);
  assert.equal(resChain.hits, 2);
  assert.ok(e1.stunTimer > 0 && e2.stunTimer > 0);
  assert.equal(e1.bossMark?.bonusPct, 15);
  assert.equal(engine.getCooldownRemaining(caster.id, 'w1a_volt_cascade'), 4.5);

  const resDash = engine.castSkill(caster, 'w1a_neon_blink', {
    world,
    enemies: [e1, e2],
    aimX: 1020,
    aimY: 220,
  });
  assert.equal(resDash.ok, true);
  assert.ok(resDash.hits >= 1);
  assert.ok(caster.x > 950);
  assert.ok(engine.activeDots.length >= 1);

  const evs = engine.drainEvents();
  assert.ok(evs.vfx.some((v) => v.type === 'lightning_chain'));
  assert.ok(evs.vfx.some((v) => v.type === 'ult_dim'));
  assert.ok(evs.vfx.some((v) => v.type === 'dash_ghost'));
});
