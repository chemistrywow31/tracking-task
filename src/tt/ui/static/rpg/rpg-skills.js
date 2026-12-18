// Extensible Data-Driven Skill Registry & Execution Engine (Schema v1).
// Supports 20 built-in Style C urban magitech skills + runtime hot-loaded plugins,
// all 8 delivery primitives, 7 composable effects, and structured VFX/SFX event queues.
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

import { closestPointOnSegment } from './rpg-world.js';
import { moveWithWallSlide } from './rpg-physics.js';

export const SKILL_SCHEMA_VERSION = 1;

export const DELIVERY_TYPES = Object.freeze([
  'melee_arc',
  'line_pierce',
  'projectile_homing',
  'chain_jump',
  'aoe_ground',
  'dash_strike',
  'aura_buff',
  'summon_unit',
]);

export const EFFECT_TYPES = Object.freeze([
  'damage',
  'shield_break',
  'knockback',
  'stun',
  'burn_dot',
  'ally_haste',
  'boss_mark',
]);

export const VFX_TYPES = Object.freeze([
  'slash_arc',
  'beam',
  'projectile',
  'lightning_chain',
  'ground_ring',
  'dash_ghost',
  'ult_dim',
  'damage_number',
  'shield_shatter',
  'hit_stop',
  'screen_shake',
  'level_up_pillar',
]);

const DELIVERY_SET = new Set(DELIVERY_TYPES);
const EFFECT_SET = new Set(EFFECT_TYPES);
const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const UNSAFE_STR_RE = /https?:\/\/|<[^>]+>|\p{So}/u;

// ============================================================================
// Built-In 20 Style C Urban Magitech Skills (All 8 Delivery Primitives Covered)
// ============================================================================

export const BUILTIN_SKILLS = Object.freeze([
  // 1-4: Street Blade
  {
    schemaVersion: 1,
    id: 'neon_slash_combo',
    name: 'Neon Katana Slash',
    nameZh: '霓虹連斬',
    classId: 'street_blade',
    slotHint: 'primary',
    unlockLevel: 1,
    cooldownSec: 0.35,
    delivery: 'melee_arc',
    range: 86,
    arcDeg: 135,
    effects: [
      { type: 'damage', power: 1.0, hits: 1 },
      { type: 'shield_break', power: 1.1 },
    ],
    vfx: { preset: 'slash_arc', color: '#00e5ff', accent: '#ffffff', hitStopSec: 0.03, shakeIntensity: 2, ultDim: false },
    sfx: 'blade_slash',
  },
  {
    schemaVersion: 1,
    id: 'iaijutsu_flash',
    name: 'Iaijutsu Flash',
    nameZh: '霓虹居合突刺',
    classId: 'street_blade',
    slotHint: 'Q',
    unlockLevel: 1,
    cooldownSec: 4.0,
    delivery: 'dash_strike',
    dashDist: 170,
    width: 44,
    effects: [
      { type: 'damage', power: 1.55, hits: 2 },
      { type: 'shield_break', power: 1.6 },
      { type: 'boss_mark', bonusPct: 15, durationSec: 12 },
    ],
    vfx: { preset: 'dash_ghost', color: '#00e5ff', accent: '#a5f3fc', hitStopSec: 0.06, shakeIntensity: 5, ultDim: false },
    sfx: 'dash_cut',
  },
  {
    schemaVersion: 1,
    id: 'blade_cyclone',
    name: 'Neon Cyclone',
    nameZh: '脈衝迴旋斬',
    classId: 'street_blade',
    slotHint: 'W',
    unlockLevel: 5,
    cooldownSec: 5.5,
    delivery: 'melee_arc',
    range: 98,
    arcDeg: 360,
    effects: [
      { type: 'damage', power: 1.35, hits: 2 },
      { type: 'knockback', force: 44 },
    ],
    vfx: { preset: 'slash_arc', color: '#38bdf8', accent: '#e0f2fe', hitStopSec: 0.045, shakeIntensity: 4, ultDim: false },
    sfx: 'cyclone_slash',
  },
  {
    schemaVersion: 1,
    id: 'astral_sever',
    name: 'Astral Dimension Sever',
    nameZh: '星穹次元斷',
    classId: 'street_blade',
    slotHint: 'R',
    unlockLevel: 15,
    cooldownSec: 12.0,
    delivery: 'line_pierce',
    range: 340,
    width: 58,
    effects: [
      { type: 'damage', power: 2.8, hits: 3 },
      { type: 'shield_break', power: 3.0 },
      { type: 'stun', durationSec: 1.1 },
      { type: 'boss_mark', bonusPct: 15, durationSec: 18 },
    ],
    vfx: { preset: 'beam', color: '#00e5ff', accent: '#f43f5e', hitStopSec: 0.11, shakeIntensity: 11, ultDim: true },
    sfx: 'ult_sever',
  },

  // 5-8: Arcane Gent
  {
    schemaVersion: 1,
    id: 'runic_thrust',
    name: 'Runic Rapier Piercer',
    nameZh: '符文突刺光束',
    classId: 'arcane_gent',
    slotHint: 'Q',
    unlockLevel: 1,
    cooldownSec: 3.5,
    delivery: 'line_pierce',
    range: 220,
    width: 32,
    effects: [
      { type: 'damage', power: 1.45, hits: 1 },
      { type: 'shield_break', power: 2.2 },
    ],
    vfx: { preset: 'beam', color: '#eab308', accent: '#fef08a', hitStopSec: 0.05, shakeIntensity: 4, ultDim: false },
    sfx: 'rapier_pierce',
  },
  {
    schemaVersion: 1,
    id: 'tarot_barrage',
    name: 'Holographic Tarot Barrage',
    nameZh: '全息塔羅追蹤彈',
    classId: 'arcane_gent',
    slotHint: 'W',
    unlockLevel: 1,
    cooldownSec: 4.5,
    delivery: 'projectile_homing',
    range: 320,
    speed: 440,
    count: 4,
    effects: [
      { type: 'damage', power: 0.65, hits: 1 },
      { type: 'shield_break', power: 0.75 },
    ],
    vfx: { preset: 'projectile', color: '#facc15', accent: '#a855f7', hitStopSec: 0.025, shakeIntensity: 2, ultDim: false },
    sfx: 'card_throw',
  },
  {
    schemaVersion: 1,
    id: 'guild_rally_banner',
    name: 'Guild Tactical Rally',
    nameZh: '工會戰術號令',
    classId: 'arcane_gent',
    slotHint: 'E',
    unlockLevel: 8,
    cooldownSec: 10.0,
    delivery: 'aura_buff',
    radius: 210,
    durationSec: 7.0,
    effects: [
      { type: 'ally_haste', speedMult: 1.28, attackMult: 1.35, durationSec: 7.0 },
      { type: 'boss_mark', bonusPct: 15, durationSec: 15 },
    ],
    vfx: { preset: 'ground_ring', color: '#eab308', accent: '#ffffff', hitStopSec: 0.02, shakeIntensity: 3, ultDim: false },
    sfx: 'rally_chime',
  },
  {
    schemaVersion: 1,
    id: 'gilded_checkmate',
    name: 'Gilded Sigil Checkmate',
    nameZh: '鎏金印記終局',
    classId: 'arcane_gent',
    slotHint: 'R',
    unlockLevel: 15,
    cooldownSec: 11.5,
    delivery: 'aoe_ground',
    range: 260,
    radius: 118,
    delaySec: 0.35,
    effects: [
      { type: 'damage', power: 2.6, hits: 1 },
      { type: 'shield_break', power: 2.8 },
      { type: 'stun', durationSec: 1.4 },
    ],
    vfx: { preset: 'ground_ring', color: '#eab308', accent: '#f43f5e', hitStopSec: 0.1, shakeIntensity: 10, ultDim: true },
    sfx: 'sigil_blast',
  },

  // 9-12: Neon Gunslinger
  {
    schemaVersion: 1,
    id: 'twin_magnum_burst',
    name: 'Twin Magitech Rail',
    nameZh: '雙槍磁軌連發',
    classId: 'neon_gunslinger',
    slotHint: 'Q',
    unlockLevel: 1,
    cooldownSec: 2.2,
    delivery: 'line_pierce',
    range: 290,
    width: 26,
    effects: [
      { type: 'damage', power: 1.25, hits: 2 },
      { type: 'shield_break', power: 1.5 },
    ],
    vfx: { preset: 'beam', color: '#ff4d8d', accent: '#ffffff', hitStopSec: 0.04, shakeIntensity: 4, ultDim: false },
    sfx: 'rail_shot',
  },
  {
    schemaVersion: 1,
    id: 'ricochet_volt',
    name: 'Ricochet Volt Slug',
    nameZh: '彈跳電弧彈',
    classId: 'neon_gunslinger',
    slotHint: 'W',
    unlockLevel: 1,
    cooldownSec: 4.5,
    delivery: 'chain_jump',
    range: 280,
    jumpRange: 185,
    count: 4,
    effects: [
      { type: 'damage', power: 1.15, hits: 1 },
      { type: 'shield_break', power: 1.2 },
    ],
    vfx: { preset: 'lightning_chain', color: '#ff4d8d', accent: '#38bdf8', hitStopSec: 0.04, shakeIntensity: 4, ultDim: false },
    sfx: 'volt_ricochet',
  },
  {
    schemaVersion: 1,
    id: 'backstep_vault',
    name: 'Neon Phase Dash',
    nameZh: '霓光相位閃步',
    classId: 'any',
    slotHint: 'Space',
    unlockLevel: 1,
    cooldownSec: 2.4,
    delivery: 'dash_strike',
    dashDist: 148,
    width: 34,
    effects: [
      { type: 'damage', power: 0.65, hits: 1 },
      { type: 'knockback', force: 26 },
    ],
    vfx: { preset: 'dash_ghost', color: '#22d3ee', accent: '#ffffff', hitStopSec: 0.02, shakeIntensity: 2, ultDim: false },
    sfx: 'phase_dash',
  },
  {
    schemaVersion: 1,
    id: 'prism_drone_turret',
    name: 'Prism Laser Drone',
    nameZh: '稜鏡浮游砲塔',
    classId: 'neon_gunslinger',
    slotHint: 'E',
    unlockLevel: 5,
    cooldownSec: 9.0,
    delivery: 'summon_unit',
    range: 240,
    durationSec: 8.0,
    intervalSec: 0.85,
    effects: [
      { type: 'damage', power: 0.72, hits: 1 },
      { type: 'shield_break', power: 0.8 },
    ],
    vfx: { preset: 'projectile', color: '#ff4d8d', accent: '#fde047', hitStopSec: 0.015, shakeIntensity: 1.5, ultDim: false },
    sfx: 'drone_deploy',
  },

  // 13-16: Holo Mage
  {
    schemaVersion: 1,
    id: 'arc_chain_surge',
    name: 'Arc Lightning Surge',
    nameZh: '連鎖電弧脈衝',
    classId: 'holo_mage',
    slotHint: 'Q',
    unlockLevel: 1,
    cooldownSec: 4.2,
    delivery: 'chain_jump',
    range: 270,
    jumpRange: 195,
    count: 5,
    effects: [
      { type: 'damage', power: 1.25, hits: 1 },
      { type: 'stun', durationSec: 0.65 },
    ],
    vfx: { preset: 'lightning_chain', color: '#8b5cf6', accent: '#67e8f9', hitStopSec: 0.045, shakeIntensity: 4.5, ultDim: false },
    sfx: 'chain_lightning',
  },
  {
    schemaVersion: 1,
    id: 'orbital_meteor_code',
    name: 'Orbital Rune Meteor',
    nameZh: '軌道符文隕石陣',
    classId: 'holo_mage',
    slotHint: 'R',
    unlockLevel: 15,
    cooldownSec: 12.5,
    delivery: 'aoe_ground',
    range: 300,
    radius: 132,
    delaySec: 0.45,
    effects: [
      { type: 'damage', power: 2.75, hits: 1 },
      { type: 'shield_break', power: 2.5 },
      { type: 'burn_dot', dps: 28, durationSec: 4.0 },
    ],
    vfx: { preset: 'ground_ring', color: '#8b5cf6', accent: '#f97316', hitStopSec: 0.11, shakeIntensity: 11, ultDim: true },
    sfx: 'meteor_drop',
  },
  {
    schemaVersion: 1,
    id: 'holo_familiar',
    name: 'Crystal Spire Familiar',
    nameZh: '全息晶塔召喚',
    classId: 'holo_mage',
    slotHint: 'E',
    unlockLevel: 5,
    cooldownSec: 9.5,
    delivery: 'summon_unit',
    range: 260,
    durationSec: 9.0,
    intervalSec: 0.9,
    effects: [
      { type: 'damage', power: 0.8, hits: 1 },
      { type: 'burn_dot', dps: 12, durationSec: 2.5 },
    ],
    vfx: { preset: 'projectile', color: '#a855f7', accent: '#38bdf8', hitStopSec: 0.015, shakeIntensity: 1.5, ultDim: false },
    sfx: 'spire_summon',
  },
  {
    schemaVersion: 1,
    id: 'crystal_missile_fan',
    name: 'Prism Seeker Volley',
    nameZh: '稜鏡追蹤飛彈',
    classId: 'holo_mage',
    slotHint: 'W',
    unlockLevel: 1,
    cooldownSec: 3.6,
    delivery: 'projectile_homing',
    range: 330,
    speed: 420,
    count: 5,
    effects: [
      { type: 'damage', power: 0.58, hits: 1 },
      { type: 'shield_break', power: 0.65 },
    ],
    vfx: { preset: 'projectile', color: '#8b5cf6', accent: '#c4b5fd', hitStopSec: 0.02, shakeIntensity: 2, ultDim: false },
    sfx: 'missile_fan',
  },

  // 17-19: Punk Brawler
  {
    schemaVersion: 1,
    id: 'shockwave_uppercut',
    name: 'Shockwave Knuckle',
    nameZh: '震盪重勾拳',
    classId: 'punk_brawler',
    slotHint: 'Q',
    unlockLevel: 1,
    cooldownSec: 3.8,
    delivery: 'melee_arc',
    range: 82,
    arcDeg: 115,
    effects: [
      { type: 'damage', power: 1.7, hits: 1 },
      { type: 'shield_break', power: 2.4 },
      { type: 'knockback', force: 62 },
      { type: 'stun', durationSec: 0.85 },
    ],
    vfx: { preset: 'slash_arc', color: '#f97316', accent: '#fef08a', hitStopSec: 0.075, shakeIntensity: 7, ultDim: false },
    sfx: 'heavy_punch',
  },
  {
    schemaVersion: 1,
    id: 'seismic_slam',
    name: 'Kinetic Crater Slam',
    nameZh: '動能震地爆破',
    classId: 'punk_brawler',
    slotHint: 'E',
    unlockLevel: 6,
    cooldownSec: 6.5,
    delivery: 'aoe_ground',
    range: 140,
    radius: 108,
    delaySec: 0,
    effects: [
      { type: 'damage', power: 1.8, hits: 1 },
      { type: 'knockback', force: 54 },
      { type: 'burn_dot', dps: 18, durationSec: 3.0 },
    ],
    vfx: { preset: 'ground_ring', color: '#f97316', accent: '#ef4444', hitStopSec: 0.07, shakeIntensity: 8, ultDim: false },
    sfx: 'ground_slam',
  },
  {
    schemaVersion: 1,
    id: 'overdrive_hype',
    name: 'Street Overdrive Hype',
    nameZh: '街頭超頻鼓舞',
    classId: 'punk_brawler',
    slotHint: 'W',
    unlockLevel: 4,
    cooldownSec: 9.0,
    delivery: 'aura_buff',
    radius: 190,
    durationSec: 6.0,
    effects: [
      { type: 'ally_haste', speedMult: 1.32, attackMult: 1.4, durationSec: 6.0 },
    ],
    vfx: { preset: 'ground_ring', color: '#f97316', accent: '#ffffff', hitStopSec: 0.02, shakeIntensity: 3, ultDim: false },
    sfx: 'hype_burst',
  },

  // 20: Void Reaper
  {
    schemaVersion: 1,
    id: 'phantom_reap_dash',
    name: 'Phantom Plasma Reap',
    nameZh: '幻影電漿鐮斬',
    classId: 'void_reaper',
    slotHint: 'Q',
    unlockLevel: 1,
    cooldownSec: 4.4,
    delivery: 'dash_strike',
    dashDist: 185,
    width: 52,
    effects: [
      { type: 'damage', power: 1.65, hits: 1 },
      { type: 'burn_dot', dps: 22, durationSec: 3.5 },
      { type: 'boss_mark', bonusPct: 15, durationSec: 15 },
    ],
    vfx: { preset: 'dash_ghost', color: '#10b981', accent: '#a855f7', hitStopSec: 0.065, shakeIntensity: 6, ultDim: false },
    sfx: 'scythe_reap',
  },
]);

// ============================================================================
// Strict Schema v1 Validator & Hot-Loading SkillRegistry
// ============================================================================

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function msToSec(val) {
  if (val === undefined || val === null) return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n / 1000 : undefined;
}

export function validateSkillSpec(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Skill spec must be an object'], normalized: null };
  }

  const schemaVer = raw.schemaVersion ?? raw.schema_version ?? SKILL_SCHEMA_VERSION;
  if (Number(schemaVer) !== SKILL_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion: ${schemaVer}`);
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!SKILL_ID_RE.test(id)) {
    errors.push('Invalid skill id (must match /^[a-z0-9][a-z0-9_-]{1,47}$/)');
  }

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 64 || UNSAFE_STR_RE.test(name)) {
    errors.push('Invalid skill name');
  }

  const nameZh = typeof (raw.nameZh ?? raw.name_zh) === 'string' ? String(raw.nameZh ?? raw.name_zh).trim() : name;
  if (nameZh.length > 64 || UNSAFE_STR_RE.test(nameZh)) {
    errors.push('Invalid skill nameZh');
  }

  const deliveryObj = raw.delivery && typeof raw.delivery === 'object' && !Array.isArray(raw.delivery)
    ? raw.delivery
    : null;
  const delivery = deliveryObj ? String(deliveryObj.type || '') : String(raw.delivery || '');
  if (!DELIVERY_SET.has(delivery)) {
    errors.push(`Invalid delivery primitive: ${delivery}`);
  }

  if (!Array.isArray(raw.effects) || raw.effects.length === 0 || raw.effects.length > 8) {
    errors.push('Skill effects must be an array of 1..8 effect entries');
  }

  const normalizedEffects = [];
  if (Array.isArray(raw.effects)) {
    for (let i = 0; i < raw.effects.length; i += 1) {
      const eff = raw.effects[i];
      if (!eff || typeof eff !== 'object' || !EFFECT_SET.has(eff.type)) {
        errors.push(`Invalid effect at index ${i}`);
        continue;
      }
      const entry = { type: eff.type };
      const effDurationSec = eff.durationSec ?? eff.duration_sec ?? msToSec(eff.duration_ms);
      if (eff.type === 'damage') {
        entry.power = clampNum(eff.power ?? eff.mult, 0.05, 10, 1.0);
        entry.hits = Math.floor(clampNum(eff.hits, 1, 8, 1));
      } else if (eff.type === 'shield_break') {
        entry.power = clampNum(eff.power ?? eff.mult, 0.05, 12, 1.0);
      } else if (eff.type === 'knockback') {
        entry.force = clampNum(eff.force ?? eff.force_px ?? eff.px, 0, 240, 36);
      } else if (eff.type === 'stun') {
        entry.durationSec = clampNum(effDurationSec, 0.05, 6, 0.75);
      } else if (eff.type === 'burn_dot') {
        entry.dps = clampNum(eff.dps, 1, 500, 15);
        entry.durationSec = clampNum(effDurationSec, 0.5, 15, 3.0);
      } else if (eff.type === 'ally_haste') {
        entry.speedMult = clampNum(eff.speedMult ?? eff.speed_mult, 1.0, 2.5, 1.25);
        entry.attackMult = clampNum(eff.attackMult ?? eff.attack_mult, 1.0, 2.5, 1.3);
        entry.durationSec = clampNum(effDurationSec, 0.5, 20, 6.0);
      } else if (eff.type === 'boss_mark') {
        entry.bonusPct = clampNum(eff.bonusPct ?? eff.bonus_pct, 1, 50, 15);
        entry.durationSec = clampNum(effDurationSec, 1, 60, 15);
      }
      normalizedEffects.push(Object.freeze(entry));
    }
  }

  const rawVfx = raw.vfx && typeof raw.vfx === 'object' ? raw.vfx : {};
  const vfxColor = typeof rawVfx.color === 'string' && HEX_COLOR_RE.test(rawVfx.color.trim())
    ? rawVfx.color.trim().toLowerCase()
    : '#00e5ff';
  const vfxAccent = typeof rawVfx.accent === 'string' && HEX_COLOR_RE.test(rawVfx.accent.trim())
    ? rawVfx.accent.trim().toLowerCase()
    : '#ffffff';

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  const dObj = deliveryObj || {};
  const rawClassId = raw.classId ?? raw.class_id;
  const rawSlotHint = raw.slotHint ?? raw.slot_hint;
  const rawCooldownSec = raw.cooldownSec ?? raw.cooldown_sec ?? msToSec(raw.cooldown_ms);
  const rawRange = raw.range ?? raw.range_px ?? dObj.range ?? dObj.range_px;
  const rawArcDeg = raw.arcDeg ?? raw.arc_deg ?? dObj.arcDeg ?? dObj.arc_deg;
  const rawRadius = raw.radius ?? raw.radius_px ?? dObj.radius ?? dObj.radius_px;
  const rawWidth = raw.width ?? raw.width_px ?? dObj.width ?? dObj.width_px;
  const rawSpeed = raw.speed ?? raw.speed_px_s ?? dObj.speed ?? dObj.speed_px_s;
  const rawCount = raw.count ?? raw.jumps ?? dObj.count ?? dObj.jumps;
  const rawJumpRange = raw.jumpRange ?? raw.jump_range ?? raw.jump_range_px ?? dObj.jumpRange ?? dObj.jump_range ?? dObj.jump_range_px;
  const rawDelaySec = raw.delaySec ?? raw.delay_sec ?? msToSec(raw.delay_ms) ?? dObj.delaySec ?? dObj.delay_sec ?? msToSec(dObj.delay_ms);
  const rawDurationSec = raw.durationSec ?? raw.duration_sec ?? msToSec(raw.duration_ms) ?? dObj.durationSec ?? dObj.duration_sec ?? msToSec(dObj.duration_ms);
  const rawIntervalSec = raw.intervalSec ?? raw.interval_sec ?? msToSec(raw.interval_ms) ?? dObj.intervalSec ?? dObj.interval_sec ?? msToSec(dObj.interval_ms);
  const rawDashDist = raw.dashDist ?? raw.dash_dist ?? raw.dash_px ?? dObj.dashDist ?? dObj.dash_dist ?? dObj.dash_px;
  const rawHitStopSec = rawVfx.hitStopSec ?? rawVfx.hit_stop_sec ?? msToSec(rawVfx.hit_stop_ms);
  const rawShake = rawVfx.shakeIntensity ?? rawVfx.shake_intensity ?? rawVfx.screen_shake;

  const normalized = Object.freeze({
    schemaVersion: SKILL_SCHEMA_VERSION,
    id,
    name,
    nameZh,
    classId: typeof rawClassId === 'string' && rawClassId.trim() ? rawClassId.trim() : 'any',
    slotHint: typeof rawSlotHint === 'string' && rawSlotHint.trim() ? rawSlotHint.trim() : 'Q',
    unlockLevel: Math.floor(clampNum(raw.unlockLevel ?? raw.unlock_level, 1, 99, 1)),
    cooldownSec: clampNum(rawCooldownSec, 0, 120, 3.0),
    delivery,
    range: clampNum(rawRange, 24, 600, 140),
    arcDeg: clampNum(rawArcDeg, 15, 360, 120),
    radius: clampNum(rawRadius, 16, 360, 96),
    width: clampNum(rawWidth, 8, 180, 36),
    speed: clampNum(rawSpeed, 80, 1200, 420),
    count: Math.floor(clampNum(rawCount, 1, 12, 1)),
    jumpRange: clampNum(rawJumpRange, 48, 360, 180),
    delaySec: clampNum(rawDelaySec, 0, 4.0, 0),
    durationSec: clampNum(rawDurationSec, 0, 30.0, 6.0),
    intervalSec: clampNum(rawIntervalSec, 0.2, 5.0, 0.85),
    dashDist: clampNum(rawDashDist, 32, 360, 150),
    effects: Object.freeze(normalizedEffects),
    vfx: Object.freeze({
      preset: typeof rawVfx.preset === 'string' ? rawVfx.preset : delivery,
      color: vfxColor,
      accent: vfxAccent,
      hitStopSec: clampNum(rawHitStopSec, 0, 0.25, 0.04),
      shakeIntensity: clampNum(rawShake, 0, 24, 3),
      ultDim: Boolean(rawVfx.ultDim ?? rawVfx.ult_dim),
    }),
    sfx: typeof raw.sfx === 'string' && !UNSAFE_STR_RE.test(raw.sfx) ? raw.sfx : delivery,
    isPlugin: Boolean(raw.isPlugin),
  });

  return { ok: true, errors: [], normalized };
}

export class SkillRegistry {
  constructor(initialSkills = BUILTIN_SKILLS) {
    this._skills = new Map();
    if (Array.isArray(initialSkills)) {
      for (let i = 0; i < initialSkills.length; i += 1) {
        const res = validateSkillSpec(initialSkills[i]);
        if (res.ok) {
          this._skills.set(res.normalized.id, res.normalized);
        }
      }
    }
  }

  get size() {
    return this._skills.size;
  }

  has(skillId) {
    return this._skills.has(String(skillId));
  }

  get(skillId) {
    return this._skills.get(String(skillId)) || null;
  }

  list() {
    return [...this._skills.values()];
  }

  listByClass(classId) {
    return [...this._skills.values()].filter((s) => s.classId === classId || s.classId === 'any');
  }

  tryRegisterSkill(spec) {
    const res = validateSkillSpec({ ...spec, isPlugin: spec?.isPlugin ?? true });
    if (!res.ok) {
      return { ok: false, skill: null, errors: res.errors };
    }
    this._skills.set(res.normalized.id, res.normalized);
    return { ok: true, skill: res.normalized, errors: [] };
  }

  registerSkill(spec) {
    const res = this.tryRegisterSkill(spec);
    if (!res.ok) {
      throw new Error(`Invalid skill spec: ${res.errors.join('; ')}`);
    }
    return res.skill;
  }

  registerSkills(list) {
    const registered = [];
    const rejected = [];
    if (!Array.isArray(list)) return { registered, rejected };
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      const res = this.tryRegisterSkill(item);
      if (res.ok) registered.push(res.skill);
      else rejected.push({ id: item?.id ?? `index_${i}`, errors: res.errors });
    }
    return { registered, rejected };
  }

  getDefaultLoadout(classId = 'street_blade') {
    const defaultsByClass = {
      street_blade: { primary: 'neon_slash_combo', Q: 'iaijutsu_flash', W: 'blade_cyclone', E: 'guild_rally_banner', R: 'astral_sever', Space: 'backstep_vault' },
      arcane_gent: { primary: 'neon_slash_combo', Q: 'runic_thrust', W: 'tarot_barrage', E: 'guild_rally_banner', R: 'gilded_checkmate', Space: 'backstep_vault' },
      neon_gunslinger: { primary: 'twin_magnum_burst', Q: 'twin_magnum_burst', W: 'ricochet_volt', E: 'prism_drone_turret', R: 'astral_sever', Space: 'backstep_vault' },
      holo_mage: { primary: 'crystal_missile_fan', Q: 'arc_chain_surge', W: 'crystal_missile_fan', E: 'holo_familiar', R: 'orbital_meteor_code', Space: 'backstep_vault' },
      punk_brawler: { primary: 'neon_slash_combo', Q: 'shockwave_uppercut', W: 'overdrive_hype', E: 'seismic_slam', R: 'gilded_checkmate', Space: 'backstep_vault' },
      void_reaper: { primary: 'neon_slash_combo', Q: 'phantom_reap_dash', W: 'blade_cyclone', E: 'prism_drone_turret', R: 'astral_sever', Space: 'backstep_vault' },
    };
    const chosen = defaultsByClass[classId] || defaultsByClass.street_blade;
    return { ...chosen };
  }
}

// ============================================================================
// Skill Execution Engine (All 8 Primitives + Active Projectiles/Zones/Summons/DoTs)
// ============================================================================

function normalizeAngleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

export class SkillEngine {
  constructor(options = {}) {
    this.registry = options.registry instanceof SkillRegistry ? options.registry : new SkillRegistry();
    this.onHit = typeof options.onHit === 'function' ? options.onHit : null;
    this.onBuff = typeof options.onBuff === 'function' ? options.onBuff : null;
    this.onBossMark = typeof options.onBossMark === 'function' ? options.onBossMark : null;

    this._nextEntityId = 1;
    this.cooldowns = new Map(); // `${casterId}:${skillId}` -> remainingSec
    this.activeProjectiles = [];
    this.activeZones = [];
    this.activeSummons = [];
    this.activeDots = [];
    this.activeBuffs = [];
    this.vfxEvents = [];
    this.sfxEvents = [];
    this.hitStopRemaining = 0;
    this.shakeIntensity = 0;
  }

  _allocId(prefix) {
    const id = `${prefix}_${this._nextEntityId}`;
    this._nextEntityId += 1;
    return id;
  }

  _cdKey(casterId, skillId) {
    return `${casterId}:${skillId}`;
  }

  getCooldownRemaining(casterId, skillId) {
    return Math.max(0, this.cooldowns.get(this._cdKey(casterId, skillId)) || 0);
  }

  isReady(casterId, skillId) {
    return this.getCooldownRemaining(casterId, skillId) <= 1e-4;
  }

  emitVfx(event) {
    this.vfxEvents.push(event);
    if (this.vfxEvents.length > 240) {
      this.vfxEvents.splice(0, this.vfxEvents.length - 240);
    }
  }

  emitSfx(event) {
    this.sfxEvents.push(event);
    if (this.sfxEvents.length > 96) {
      this.sfxEvents.splice(0, this.sfxEvents.length - 96);
    }
  }

  drainEvents() {
    const out = {
      vfx: this.vfxEvents.splice(0, this.vfxEvents.length),
      sfx: this.sfxEvents.splice(0, this.sfxEvents.length),
    };
    return out;
  }

  _getAttackMultiplier(caster) {
    let mult = 1;
    for (let i = 0; i < this.activeBuffs.length; i += 1) {
      const b = this.activeBuffs[i];
      if (b.targetId === caster.id && b.remainingSec > 0) {
        mult = Math.max(mult, b.attackMult || 1);
      }
    }
    return mult;
  }

  getSpeedMultiplier(entityId) {
    let mult = 1;
    for (let i = 0; i < this.activeBuffs.length; i += 1) {
      const b = this.activeBuffs[i];
      if (b.targetId === entityId && b.remainingSec > 0) {
        mult = Math.max(mult, b.speedMult || 1);
      }
    }
    return mult;
  }

  _applyEffectsToTarget(caster, target, skill, context, scale = 1.0) {
    if (!target || target.alive === false) return { hit: false, totalDamage: 0, shieldBroken: false };

    const atkBase = Math.max(10, Number(caster.atk) || 28);
    const comboMult = Number.isFinite(context.comboMult) ? Number(context.comboMult) : 1.0;
    const buffMult = this._getAttackMultiplier(caster);
    const sourceX = Number.isFinite(context.sourceX) ? context.sourceX : caster.x;
    const sourceY = Number.isFinite(context.sourceY) ? context.sourceY : caster.y;

    let hpDamageTotal = 0;
    let shieldDamageTotal = 0;
    let knockbackForce = 0;
    let stunSec = 0;
    let bossMarkPct = 0;
    let bossMarkDuration = 0;
    let burnDot = null;
    let hitCount = 1;

    for (let i = 0; i < skill.effects.length; i += 1) {
      const eff = skill.effects[i];
      if (eff.type === 'damage') {
        hitCount = Math.max(hitCount, eff.hits || 1);
        hpDamageTotal += Math.round(atkBase * eff.power * comboMult * buffMult * scale) * (eff.hits || 1);
      } else if (eff.type === 'shield_break') {
        shieldDamageTotal += Math.round(atkBase * eff.power * comboMult * buffMult * scale);
      } else if (eff.type === 'knockback') {
        knockbackForce = Math.max(knockbackForce, eff.force * scale);
      } else if (eff.type === 'stun') {
        stunSec = Math.max(stunSec, eff.durationSec);
      } else if (eff.type === 'burn_dot') {
        burnDot = { dps: eff.dps * scale, durationSec: eff.durationSec };
      } else if (eff.type === 'boss_mark') {
        bossMarkPct = Math.max(bossMarkPct, eff.bonusPct);
        bossMarkDuration = Math.max(bossMarkDuration, eff.durationSec);
      }
    }

    // Default shield damage if only 'damage' was declared
    if (shieldDamageTotal === 0 && hpDamageTotal > 0) {
      shieldDamageTotal = Math.round(hpDamageTotal * 0.75);
    }

    const hitPayload = {
      skillId: skill.id,
      casterId: caster.id,
      isPlayer: Boolean(context.isPlayer || caster.isPlayer),
      hpDamage: hpDamageTotal,
      shieldDamage: shieldDamageTotal,
      hits: hitCount,
      knockbackForce,
      stunSec,
      bossMarkPct,
      bossMarkDuration,
      sourceX,
      sourceY,
      color: skill.vfx.color,
    };

    let result;
    if (this.onHit) {
      result = this.onHit(target, hitPayload, caster, skill) || {
        appliedHpDamage: hpDamageTotal,
        appliedShieldDamage: shieldDamageTotal,
        shieldBroken: false,
        blocked: false,
      };
    } else {
      // Standalone engine default mutation (used when SkillEngine runs headless in tests)
      const hadShield = (target.shieldHp || 0) > 0;
      let appliedShield = 0;
      let appliedHp = 0;
      if (hadShield) {
        appliedShield = Math.min(target.shieldHp, shieldDamageTotal);
        target.shieldHp = Math.max(0, target.shieldHp - appliedShield);
      }
      const shieldBroken = hadShield && target.shieldHp <= 0;
      if (hpDamageTotal > 0) {
        const hpMult = (target.shieldHp || 0) > 0 ? 0.45 : 1.0;
        appliedHp = Math.max(1, Math.round(hpDamageTotal * hpMult));
        target.hp = Math.max(0, (target.hp ?? 100) - appliedHp);
        if (target.hp <= 0) target.alive = false;
      }
      if (bossMarkPct > 0) {
        target.bossMark = { bonusPct: bossMarkPct, remainingSec: bossMarkDuration };
      }
      result = { appliedHpDamage: appliedHp, appliedShieldDamage: appliedShield, shieldBroken, blocked: false };
    }

    // Apply physical knockback respecting walkmask
    if (!result.blocked && knockbackForce > 0 && target.alive !== false && !target.immovable) {
      const dx = target.x - sourceX;
      const dy = target.y - sourceY;
      const len = Math.hypot(dx, dy) || 1;
      const bossResist = target.isBoss ? 0.35 : 1.0;
      const push = knockbackForce * bossResist;
      const kx = (dx / len) * push;
      const ky = (dy / len) * push;
      if (context.world) {
        const moved = moveWithWallSlide(context.world, target.x, target.y, kx, ky, Math.min(8, (target.radius || 16) * 0.45));
        target.x = moved.x;
        target.y = moved.y;
      } else {
        target.x += kx;
        target.y += ky;
      }
    }

    // Apply stun
    if (!result.blocked && stunSec > 0 && target.alive !== false) {
      const resist = target.isBoss ? 0.5 : 1.0;
      target.stunTimer = Math.max(target.stunTimer || 0, stunSec * resist);
    }

    // Apply burn DoT
    if (!result.blocked && burnDot && target.alive !== false) {
      this.activeDots.push({
        id: this._allocId('dot'),
        targetId: target.id,
        casterId: caster.id,
        isPlayer: hitPayload.isPlayer,
        skillId: skill.id,
        dps: burnDot.dps,
        remainingSec: burnDot.durationSec,
        tickAccum: 0,
        color: skill.vfx.accent || '#f97316',
      });
    }

    // Boss mark callback
    if (!result.blocked && bossMarkPct > 0 && this.onBossMark) {
      this.onBossMark(target, { bonusPct: bossMarkPct, durationSec: bossMarkDuration, casterId: caster.id });
    }

    // Emit VFX: damage numbers, shield shatter, hit-stop, screen-shake
    const shownDmg = (result.appliedHpDamage || 0) + (result.appliedShieldDamage || 0);
    if (shownDmg > 0 || result.blocked) {
      this.emitVfx({
        type: 'damage_number',
        x: target.x,
        y: target.y - (target.radius || 18) - 8,
        value: result.blocked ? 0 : shownDmg,
        blocked: Boolean(result.blocked),
        shieldHit: (result.appliedShieldDamage || 0) > 0,
        color: result.blocked ? '#a855f7' : skill.vfx.color,
        durationSec: 0.7,
      });
    }

    if (result.shieldBroken) {
      this.emitVfx({
        type: 'shield_shatter',
        x: target.x,
        y: target.y,
        radius: (target.radius || 20) + 12,
        color: '#38bdf8',
        durationSec: 0.5,
      });
      this.emitSfx({ type: 'shield_shatter', x: target.x, y: target.y, skillId: skill.id });
    }

    if (!result.blocked && skill.vfx.hitStopSec > 0) {
      this.hitStopRemaining = Math.max(this.hitStopRemaining, skill.vfx.hitStopSec);
      this.emitVfx({
        type: 'hit_stop',
        durationSec: skill.vfx.hitStopSec,
        x: target.x,
        y: target.y,
      });
    }

    if (!result.blocked && skill.vfx.shakeIntensity > 0) {
      this.shakeIntensity = Math.max(this.shakeIntensity, skill.vfx.shakeIntensity);
      this.emitVfx({
        type: 'screen_shake',
        intensity: skill.vfx.shakeIntensity,
        durationSec: 0.18,
      });
    }

    return {
      hit: true,
      totalDamage: shownDmg,
      shieldBroken: Boolean(result.shieldBroken),
      blocked: Boolean(result.blocked),
    };
  }

  castSkill(caster, skillIdOrSpec, context = {}) {
    if (!caster || caster.alive === false) {
      return { ok: false, reason: 'invalid_caster', hits: 0 };
    }
    const skill = typeof skillIdOrSpec === 'string'
      ? this.registry.get(skillIdOrSpec)
      : skillIdOrSpec;
    if (!skill) {
      return { ok: false, reason: 'unknown_skill', hits: 0 };
    }

    if (!context.ignoreCooldown && !this.isReady(caster.id, skill.id)) {
      return {
        ok: false,
        reason: 'cooldown',
        remainingSec: this.getCooldownRemaining(caster.id, skill.id),
        hits: 0,
      };
    }

    if (skill.cooldownSec > 0 && !context.ignoreCooldown) {
      this.cooldowns.set(this._cdKey(caster.id, skill.id), skill.cooldownSec);
    }

    const enemies = Array.isArray(context.enemies) ? context.enemies.filter((e) => e && e.alive !== false) : [];
    const allies = Array.isArray(context.allies) ? context.allies.filter((a) => a && a.alive !== false) : [];

    // Resolve aim target / direction
    let aimX = Number.isFinite(context.aimX) ? Number(context.aimX) : null;
    let aimY = Number.isFinite(context.aimY) ? Number(context.aimY) : null;
    if (aimX === null || aimY === null) {
      // Auto-aim nearest alive enemy if available
      let nearest = null;
      let bestDistSq = Infinity;
      for (let i = 0; i < enemies.length; i += 1) {
        const dSq = (enemies[i].x - caster.x) ** 2 + (enemies[i].y - caster.y) ** 2;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          nearest = enemies[i];
        }
      }
      if (nearest) {
        aimX = nearest.x;
        aimY = nearest.y;
      } else {
        const ang = Number.isFinite(caster.aimAngle) ? caster.aimAngle : 0;
        aimX = caster.x + Math.cos(ang) * skill.range;
        aimY = caster.y + Math.sin(ang) * skill.range;
      }
    }

    const aimDx = aimX - caster.x;
    const aimDy = aimY - caster.y;
    const aimDist = Math.hypot(aimDx, aimDy);
    const aimAngle = aimDist > 1e-4 ? Math.atan2(aimDy, aimDx) : (caster.aimAngle || 0);
    caster.aimAngle = aimAngle;
    caster.facing = Math.cos(aimAngle) >= 0 ? 1 : -1;

    if (skill.vfx.ultDim) {
      this.emitVfx({
        type: 'ult_dim',
        x: caster.x,
        y: caster.y,
        color: skill.vfx.color,
        accent: skill.vfx.accent,
        skillId: skill.id,
        durationSec: 0.55,
      });
    }

    this.emitSfx({ type: skill.sfx, skillId: skill.id, x: caster.x, y: caster.y });

    let hits = 0;
    const hitTargets = [];
    const spawnIds = [];

    switch (skill.delivery) {
      case 'melee_arc': {
        const halfArcRad = ((skill.arcDeg || 120) * Math.PI) / 360;
        this.emitVfx({
          type: 'slash_arc',
          x: caster.x,
          y: caster.y,
          angle: aimAngle,
          arcDeg: skill.arcDeg,
          range: skill.range,
          color: skill.vfx.color,
          accent: skill.vfx.accent,
          durationSec: 0.24,
        });

        for (let i = 0; i < enemies.length; i += 1) {
          const e = enemies[i];
          const dx = e.x - caster.x;
          const dy = e.y - caster.y;
          const dist = Math.hypot(dx, dy);
          if (dist > skill.range + (e.radius || 16)) continue;
          if (skill.arcDeg < 359 && dist > 4) {
            const ang = Math.atan2(dy, dx);
            if (normalizeAngleDiff(ang, aimAngle) > halfArcRad) continue;
          }
          const r = this._applyEffectsToTarget(caster, e, skill, context, 1.0);
          if (r.hit) {
            hits += 1;
            hitTargets.push(e.id);
          }
        }
        break;
      }

      case 'line_pierce': {
        const endX = caster.x + Math.cos(aimAngle) * skill.range;
        const endY = caster.y + Math.sin(aimAngle) * skill.range;
        const halfW = (skill.width || 30) * 0.5;
        this.emitVfx({
          type: 'beam',
          x: caster.x,
          y: caster.y,
          tx: endX,
          ty: endY,
          width: skill.width,
          color: skill.vfx.color,
          accent: skill.vfx.accent,
          durationSec: 0.28,
        });

        for (let i = 0; i < enemies.length; i += 1) {
          const e = enemies[i];
          const seg = closestPointOnSegment(e.x, e.y, caster.x, caster.y, endX, endY);
          const hitR = halfW + (e.radius || 16);
          if (seg.distSq <= hitR * hitR) {
            const r = this._applyEffectsToTarget(caster, e, skill, context, 1.0);
            if (r.hit) {
              hits += 1;
              hitTargets.push(e.id);
            }
          }
        }
        break;
      }

      case 'projectile_homing': {
        const inRange = enemies
          .map((e) => ({ e, dSq: (e.x - caster.x) ** 2 + (e.y - caster.y) ** 2 }))
          .filter((item) => item.dSq <= (skill.range + 120) ** 2)
          .sort((a, b) => a.dSq - b.dSq);

        const count = Math.max(1, skill.count || 3);
        const spreadRad = 0.55;
        for (let i = 0; i < count; i += 1) {
          const frac = count === 1 ? 0 : (i / (count - 1)) - 0.5;
          const launchAngle = aimAngle + frac * spreadRad;
          const lockedTarget = inRange.length > 0 ? inRange[i % inRange.length].e : null;
          const projId = this._allocId('proj');
          const proj = {
            id: projId,
            skillId: skill.id,
            skill,
            caster,
            isPlayer: Boolean(context.isPlayer || caster.isPlayer),
            comboMult: context.comboMult ?? 1.0,
            x: caster.x + Math.cos(launchAngle) * 14,
            y: caster.y + Math.sin(launchAngle) * 14,
            vx: Math.cos(launchAngle) * skill.speed,
            vy: Math.sin(launchAngle) * skill.speed,
            speed: skill.speed,
            targetId: lockedTarget ? lockedTarget.id : null,
            remainingSec: Math.max(0.8, (skill.range / Math.max(120, skill.speed)) * 2.2),
            color: skill.vfx.color,
            accent: skill.vfx.accent,
          };
          this.activeProjectiles.push(proj);
          spawnIds.push(projId);
          this.emitVfx({
            type: 'projectile',
            id: projId,
            x: proj.x,
            y: proj.y,
            angle: launchAngle,
            color: proj.color,
            accent: proj.accent,
            durationSec: 0.25,
          });
        }
        break;
      }

      case 'chain_jump': {
        const visited = new Set();
        const chainPoints = [{ x: caster.x, y: caster.y }];
        let curX = caster.x;
        let curY = caster.y;
        const maxHops = Math.max(1, skill.count || 4);
        const jumpR = skill.jumpRange || 180;

        for (let hop = 0; hop < maxHops; hop += 1) {
          const searchR = hop === 0 ? skill.range : jumpR;
          let best = null;
          let bestDistSq = searchR * searchR;
          for (let i = 0; i < enemies.length; i += 1) {
            const e = enemies[i];
            if (visited.has(e.id)) continue;
            const dSq = (e.x - curX) ** 2 + (e.y - curY) ** 2;
            const effR = searchR + (e.radius || 16);
            if (dSq <= effR * effR && dSq < bestDistSq) {
              bestDistSq = dSq;
              best = e;
            }
          }
          if (!best) break;
          visited.add(best.id);
          chainPoints.push({ x: best.x, y: best.y });
          const scale = Math.pow(0.9, hop);
          const r = this._applyEffectsToTarget(caster, best, skill, { ...context, sourceX: curX, sourceY: curY }, scale);
          if (r.hit) {
            hits += 1;
            hitTargets.push(best.id);
          }
          curX = best.x;
          curY = best.y;
        }

        this.emitVfx({
          type: 'lightning_chain',
          points: chainPoints,
          color: skill.vfx.color,
          accent: skill.vfx.accent,
          durationSec: 0.3,
        });
        break;
      }

      case 'aoe_ground': {
        const clampedDist = Math.min(aimDist, skill.range);
        const tx = caster.x + Math.cos(aimAngle) * clampedDist;
        const ty = caster.y + Math.sin(aimAngle) * clampedDist;

        if (skill.delaySec <= 0) {
          this.emitVfx({
            type: 'ground_ring',
            phase: 'detonate',
            x: tx,
            y: ty,
            radius: skill.radius,
            color: skill.vfx.color,
            accent: skill.vfx.accent,
            durationSec: 0.4,
          });
          for (let i = 0; i < enemies.length; i += 1) {
            const e = enemies[i];
            const dist = Math.hypot(e.x - tx, e.y - ty);
            if (dist <= skill.radius + (e.radius || 16)) {
              const r = this._applyEffectsToTarget(caster, e, skill, { ...context, sourceX: tx, sourceY: ty }, 1.0);
              if (r.hit) {
                hits += 1;
                hitTargets.push(e.id);
              }
            }
          }
        } else {
          const zoneId = this._allocId('zone');
          this.activeZones.push({
            id: zoneId,
            skillId: skill.id,
            skill,
            caster,
            isPlayer: Boolean(context.isPlayer || caster.isPlayer),
            comboMult: context.comboMult ?? 1.0,
            x: tx,
            y: ty,
            radius: skill.radius,
            remainingSec: skill.delaySec,
            totalDelaySec: skill.delaySec,
            color: skill.vfx.color,
            accent: skill.vfx.accent,
          });
          spawnIds.push(zoneId);
          this.emitVfx({
            type: 'ground_ring',
            phase: 'telegraph',
            id: zoneId,
            x: tx,
            y: ty,
            radius: skill.radius,
            color: skill.vfx.color,
            accent: skill.vfx.accent,
            durationSec: skill.delaySec,
          });
        }
        break;
      }

      case 'dash_strike': {
        const startX = caster.x;
        const startY = caster.y;
        const dashDx = Math.cos(aimAngle) * skill.dashDist;
        const dashDy = Math.sin(aimAngle) * skill.dashDist;
        caster.invulnTimer = Math.max(caster.invulnTimer || 0, 0.35);

        if (context.world) {
          const moved = moveWithWallSlide(
            context.world,
            startX,
            startY,
            dashDx,
            dashDy,
            Math.min(8, (caster.footRadius ?? 8)),
          );
          caster.x = moved.x;
          caster.y = moved.y;
        } else {
          caster.x = startX + dashDx;
          caster.y = startY + dashDy;
        }

        // Emit afterimage trail ghosts
        for (let g = 0; g < 3; g += 1) {
          const t = g / 3;
          this.emitVfx({
            type: 'dash_ghost',
            x: startX + (caster.x - startX) * t,
            y: startY + (caster.y - startY) * t,
            facing: caster.facing,
            color: skill.vfx.color,
            durationSec: 0.25 + g * 0.05,
          });
        }

        const halfW = (skill.width || 40) * 0.5;
        for (let i = 0; i < enemies.length; i += 1) {
          const e = enemies[i];
          const seg = closestPointOnSegment(e.x, e.y, startX, startY, caster.x, caster.y);
          const hitR = halfW + (e.radius || 16);
          if (seg.distSq <= hitR * hitR) {
            const r = this._applyEffectsToTarget(caster, e, skill, { ...context, sourceX: startX, sourceY: startY }, 1.0);
            if (r.hit) {
              hits += 1;
              hitTargets.push(e.id);
            }
          }
        }
        break;
      }

      case 'aura_buff': {
        this.emitVfx({
          type: 'ground_ring',
          phase: 'aura',
          x: caster.x,
          y: caster.y,
          radius: skill.radius,
          color: skill.vfx.color,
          accent: skill.vfx.accent,
          durationSec: 0.55,
        });

        const hasteEff = skill.effects.find((e) => e.type === 'ally_haste');
        const markEff = skill.effects.find((e) => e.type === 'boss_mark');

        if (hasteEff) {
          const targets = [caster, ...allies.filter((a) => a.id !== caster.id)];
          for (let i = 0; i < targets.length; i += 1) {
            const ally = targets[i];
            const dist = Math.hypot(ally.x - caster.x, ally.y - caster.y);
            if (dist > skill.radius + (ally.radius || 16)) continue;
            const buff = {
              id: this._allocId('buff'),
              targetId: ally.id,
              casterId: caster.id,
              skillId: skill.id,
              speedMult: hasteEff.speedMult,
              attackMult: hasteEff.attackMult,
              remainingSec: hasteEff.durationSec,
            };
            this.activeBuffs.push(buff);
            hits += 1;
            hitTargets.push(ally.id);
            if (this.onBuff) this.onBuff(ally, buff);
          }
        }

        if (markEff) {
          const markR = skill.radius * 1.45;
          for (let i = 0; i < enemies.length; i += 1) {
            const e = enemies[i];
            if (Math.hypot(e.x - caster.x, e.y - caster.y) <= markR + (e.radius || 16)) {
              e.bossMark = { bonusPct: markEff.bonusPct, remainingSec: markEff.durationSec };
              if (this.onBossMark) {
                this.onBossMark(e, { bonusPct: markEff.bonusPct, durationSec: markEff.durationSec, casterId: caster.id });
              }
            }
          }
        }
        break;
      }

      case 'summon_unit': {
        const offsetX = Math.cos(aimAngle + 0.5) * 32;
        const offsetY = Math.sin(aimAngle + 0.5) * 32;
        let sx = caster.x + offsetX;
        let sy = caster.y + offsetY;
        if (context.world) {
          const safe = moveWithWallSlide(context.world, caster.x, caster.y, offsetX, offsetY, 6);
          sx = safe.x;
          sy = safe.y;
        }
        const summonId = this._allocId('summon');
        const summon = {
          id: summonId,
          skillId: skill.id,
          skill,
          caster,
          ownerId: caster.id,
          isPlayer: Boolean(context.isPlayer || caster.isPlayer),
          x: sx,
          y: sy,
          range: skill.range,
          remainingSec: skill.durationSec || 8.0,
          fireCooldown: 0.15,
          intervalSec: skill.intervalSec || 0.85,
          shotsFired: 0,
          color: skill.vfx.color,
          accent: skill.vfx.accent,
        };
        this.activeSummons.push(summon);
        spawnIds.push(summonId);
        this.emitVfx({
          type: 'ground_ring',
          phase: 'summon',
          id: summonId,
          x: sx,
          y: sy,
          radius: 26,
          color: skill.vfx.color,
          accent: skill.vfx.accent,
          durationSec: 0.35,
        });
        break;
      }

      default:
        return { ok: false, reason: 'unsupported_delivery', hits: 0 };
    }

    return {
      ok: true,
      skillId: skill.id,
      delivery: skill.delivery,
      hits,
      hitTargets,
      spawnIds,
    };
  }

  step(dt, context = {}) {
    const stepDt = Math.max(0, Math.min(0.1, Number(dt) || 0));
    if (stepDt <= 0) return;

    const enemies = Array.isArray(context.enemies) ? context.enemies : [];
    const enemyById = new Map();
    for (let i = 0; i < enemies.length; i += 1) {
      if (enemies[i] && enemies[i].alive !== false) {
        enemyById.set(enemies[i].id, enemies[i]);
      }
    }

    // 1. Decay hit-stop, screen shake & cooldowns
    if (this.hitStopRemaining > 0) this.hitStopRemaining = Math.max(0, this.hitStopRemaining - stepDt);
    if (this.shakeIntensity > 0) this.shakeIntensity = Math.max(0, this.shakeIntensity - stepDt * 35);

    for (const [k, rem] of this.cooldowns.entries()) {
      const next = rem - stepDt;
      if (next <= 0) this.cooldowns.delete(k);
      else this.cooldowns.set(k, next);
    }

    // 2. Step homing projectiles
    for (let i = this.activeProjectiles.length - 1; i >= 0; i -= 1) {
      const p = this.activeProjectiles[i];
      p.remainingSec -= stepDt;
      if (p.remainingSec <= 0) {
        this.activeProjectiles.splice(i, 1);
        continue;
      }

      let target = p.targetId ? enemyById.get(p.targetId) : null;
      if (!target) {
        // Re-acquire nearest alive target
        let bestDistSq = 280 * 280;
        for (const e of enemyById.values()) {
          const dSq = (e.x - p.x) ** 2 + (e.y - p.y) ** 2;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            target = e;
          }
        }
        p.targetId = target ? target.id : null;
      }

      if (target) {
        const dx = target.x - p.x;
        const dy = target.y - p.y;
        const dist = Math.hypot(dx, dy);
        if (dist <= (target.radius || 16) + 12) {
          this._applyEffectsToTarget(
            p.caster,
            target,
            p.skill,
            { ...context, isPlayer: p.isPlayer, comboMult: p.comboMult, sourceX: p.x, sourceY: p.y },
            1.0,
          );
          this.activeProjectiles.splice(i, 1);
          continue;
        }
        const desiredVx = (dx / dist) * p.speed;
        const desiredVy = (dy / dist) * p.speed;
        const turn = Math.min(1, stepDt * 12);
        p.vx += (desiredVx - p.vx) * turn;
        p.vy += (desiredVy - p.vy) * turn;
        const vLen = Math.hypot(p.vx, p.vy) || 1;
        p.vx = (p.vx / vLen) * p.speed;
        p.vy = (p.vy / vLen) * p.speed;
      }

      p.x += p.vx * stepDt;
      p.y += p.vy * stepDt;

      // Also check collision with any enemy along flight
      let hit = false;
      for (const e of enemyById.values()) {
        const hitR = (e.radius || 16) + 8;
        if ((e.x - p.x) ** 2 + (e.y - p.y) ** 2 <= hitR * hitR) {
          this._applyEffectsToTarget(
            p.caster,
            e,
            p.skill,
            { ...context, isPlayer: p.isPlayer, comboMult: p.comboMult, sourceX: p.x, sourceY: p.y },
            1.0,
          );
          hit = true;
          break;
        }
      }
      if (hit) {
        this.activeProjectiles.splice(i, 1);
      }
    }

    // 3. Step delayed AoE ground zones
    for (let i = this.activeZones.length - 1; i >= 0; i -= 1) {
      const z = this.activeZones[i];
      z.remainingSec -= stepDt;
      if (z.remainingSec <= 0) {
        this.emitVfx({
          type: 'ground_ring',
          phase: 'detonate',
          id: z.id,
          x: z.x,
          y: z.y,
          radius: z.radius,
          color: z.color,
          accent: z.accent,
          durationSec: 0.42,
        });
        this.emitSfx({ type: 'aoe_detonate', x: z.x, y: z.y, skillId: z.skillId });

        for (const e of enemyById.values()) {
          if (Math.hypot(e.x - z.x, e.y - z.y) <= z.radius + (e.radius || 16)) {
            this._applyEffectsToTarget(
              z.caster,
              e,
              z.skill,
              { ...context, isPlayer: z.isPlayer, comboMult: z.comboMult, sourceX: z.x, sourceY: z.y },
              1.0,
            );
          }
        }
        this.activeZones.splice(i, 1);
      }
    }

    // 4. Step autonomous summon turrets / drones
    for (let i = this.activeSummons.length - 1; i >= 0; i -= 1) {
      const s = this.activeSummons[i];
      s.remainingSec -= stepDt;
      if (s.remainingSec <= 0) {
        this.activeSummons.splice(i, 1);
        continue;
      }

      s.fireCooldown -= stepDt;
      if (s.fireCooldown <= 0) {
        let target = null;
        let bestDistSq = s.range * s.range;
        for (const e of enemyById.values()) {
          const dSq = (e.x - s.x) ** 2 + (e.y - s.y) ** 2;
          if (dSq <= (s.range + (e.radius || 16)) ** 2 && dSq < bestDistSq) {
            bestDistSq = dSq;
            target = e;
          }
        }
        if (target) {
          s.fireCooldown = s.intervalSec;
          s.shotsFired += 1;
          this.emitVfx({
            type: 'projectile',
            x: s.x,
            y: s.y,
            tx: target.x,
            ty: target.y,
            angle: Math.atan2(target.y - s.y, target.x - s.x),
            color: s.color,
            accent: s.accent,
            durationSec: 0.2,
          });
          this._applyEffectsToTarget(
            s.caster,
            target,
            s.skill,
            { ...context, isPlayer: s.isPlayer, comboMult: 1.0, sourceX: s.x, sourceY: s.y },
            1.0,
          );
        }
      }
    }

    // 5. Step active burn DoTs (0.5s tick interval)
    for (let i = this.activeDots.length - 1; i >= 0; i -= 1) {
      const dot = this.activeDots[i];
      const target = enemyById.get(dot.targetId);
      dot.remainingSec -= stepDt;
      if (!target || dot.remainingSec <= 0) {
        this.activeDots.splice(i, 1);
        continue;
      }
      dot.tickAccum += stepDt;
      if (dot.tickAccum >= 0.5) {
        dot.tickAccum -= 0.5;
        const tickDmg = Math.max(1, Math.round(dot.dps * 0.5));
        const syntheticSkill = {
          id: dot.skillId,
          effects: [{ type: 'damage', power: 1, hits: 1 }],
          vfx: { color: dot.color, hitStopSec: 0, shakeIntensity: 0 },
        };
        const pseudoCaster = { id: dot.casterId, isPlayer: dot.isPlayer, atk: tickDmg, x: target.x, y: target.y };
        this._applyEffectsToTarget(pseudoCaster, target, syntheticSkill, { ...context, isPlayer: dot.isPlayer }, 1.0);
      }
    }

    // 6. Step ally haste buffs
    for (let i = this.activeBuffs.length - 1; i >= 0; i -= 1) {
      this.activeBuffs[i].remainingSec -= stepDt;
      if (this.activeBuffs[i].remainingSec <= 0) {
        this.activeBuffs.splice(i, 1);
      }
    }
  }
}
