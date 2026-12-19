// Deep Longevity Progression (Lv.1..99 + Paragon), 6x5 Modern Urban Classes & 8-Tier Monster Catalog.
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

export const MAX_LEVEL = 99;
export const XP_BASE = 80;
export const XP_EXPONENT = 1.65;

// ============================================================================
// Deterministic String Hash (FNV-1a 32-bit)
// ============================================================================

export function hashString(input) {
  const str = String(input ?? '');
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// ============================================================================
// Exponential Level Curve: xpForLevel(L) = Math.floor(80 * Math.pow(L, 1.65))
// ============================================================================

export function xpForLevel(level) {
  const L = Math.max(1, Math.floor(Number(level) || 1));
  return Math.floor(XP_BASE * Math.pow(L, XP_EXPONENT));
}

export const PARAGON_XP_STEP = 250000;

const CUMULATIVE_XP = (() => {
  const table = new Float64Array(MAX_LEVEL + 1);
  table[1] = 0;
  for (let lvl = 2; lvl <= MAX_LEVEL; lvl += 1) {
    table[lvl] = table[lvl - 1] + xpForLevel(lvl - 1);
  }
  return table;
})();

export function cumulativeXpForLevel(level) {
  const L = Math.max(1, Math.floor(Number(level) || 1));
  if (L <= MAX_LEVEL) return CUMULATIVE_XP[L];
  return CUMULATIVE_XP[MAX_LEVEL] + (L - MAX_LEVEL) * PARAGON_XP_STEP;
}

export const JOB_TIERS = Object.freeze([
  Object.freeze({
    tier: 1,
    minLevel: 1,
    maxLevel: 14,
    label: 'Initiate',
    labelZh: '初階',
    awakening: Object.freeze([]),
  }),
  Object.freeze({
    tier: 2,
    minLevel: 15,
    maxLevel: 34,
    label: 'Adept',
    labelZh: '進階',
    awakening: Object.freeze(['aura_ring_cyan']),
  }),
  Object.freeze({
    tier: 3,
    minLevel: 35,
    maxLevel: 59,
    label: 'Vanguard',
    labelZh: '精銳',
    awakening: Object.freeze(['aura_ring_cyan', 'orbit_cards']),
  }),
  Object.freeze({
    tier: 4,
    minLevel: 60,
    maxLevel: 84,
    label: 'Master',
    labelZh: '大師',
    awakening: Object.freeze(['aura_ring_gold', 'orbit_cards']),
  }),
  Object.freeze({
    tier: 5,
    minLevel: 85,
    maxLevel: Infinity,
    label: 'Awakened',
    labelZh: '覺醒',
    awakening: Object.freeze(['aura_ring_gold', 'holo_wings', 'orbit_blades']),
  }),
]);

export function getJobTier(level) {
  const L = Math.max(1, Math.floor(Number(level) || 1));
  for (let i = JOB_TIERS.length - 1; i >= 0; i -= 1) {
    if (L >= JOB_TIERS[i].minLevel) return JOB_TIERS[i].tier;
  }
  return 1;
}

export function getJobTierMeta(level) {
  return JOB_TIERS[getJobTier(level) - 1];
}

export function levelFromTotalXp(totalXp) {
  const xp = Math.max(0, Math.floor(Number(totalXp) || 0));
  const capXp = CUMULATIVE_XP[MAX_LEVEL];

  if (xp >= capXp) {
    const overflow = xp - capXp;
    const paragon = Math.floor(overflow / PARAGON_XP_STEP);
    const currentXp = overflow % PARAGON_XP_STEP;
    const jobTier = getJobTier(MAX_LEVEL);
    return {
      level: MAX_LEVEL,
      paragon,
      totalXp: xp,
      currentXp,
      nextLevelXp: PARAGON_XP_STEP,
      progress: PARAGON_XP_STEP > 0 ? currentXp / PARAGON_XP_STEP : 0,
      jobTier,
      awakeningTier: jobTier,
    };
  }

  // Binary search in CUMULATIVE_XP[1..MAX_LEVEL]
  let lo = 1;
  let hi = MAX_LEVEL;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (CUMULATIVE_XP[mid] <= xp) lo = mid;
    else hi = mid - 1;
  }

  const level = lo;
  const currentXp = xp - CUMULATIVE_XP[level];
  const nextLevelXp = xpForLevel(level);
  const jobTier = getJobTier(level);

  return {
    level,
    paragon: 0,
    totalXp: xp,
    currentXp,
    nextLevelXp,
    progress: nextLevelXp > 0 ? currentXp / nextLevelXp : 0,
    jobTier,
    awakeningTier: jobTier,
  };
}

// ============================================================================
// 6 Modern Urban Classes x 5 Job Evolution Ranks (30 Named Ranks)
// ============================================================================

export const MODERN_CLASSES = Object.freeze({
  street_blade: Object.freeze({
    id: 'street_blade',
    name: 'Street Blade',
    nameZh: '霓虹刃客',
    combatStyle: 'melee',
    weapon: 'neon_katana',
    accent: '#00e5ff',
    baseAtk: 28,
    baseSpeed: 158,
    attackRange: 64,
    defaultSkills: Object.freeze({
      primary: 'neon_slash_combo',
      Q: 'iaijutsu_flash',
      W: 'blade_cyclone',
      E: 'guild_rally_banner',
      R: 'astral_sever',
      Space: 'backstep_vault',
    }),
    ranks: Object.freeze([
      Object.freeze({ tier: 1, title: 'Street Striker', titleZh: '街頭刀客' }),
      Object.freeze({ tier: 2, title: 'Neon Ronin', titleZh: '霓虹浪人' }),
      Object.freeze({ tier: 3, title: 'Pulse Blade', titleZh: '脈衝劍豪' }),
      Object.freeze({ tier: 4, title: 'Cyber Kensei', titleZh: '賽博劍聖' }),
      Object.freeze({ tier: 5, title: 'Astral Blade Sovereign', titleZh: '星穹劍帝' }),
    ]),
  }),

  arcane_gent: Object.freeze({
    id: 'arcane_gent',
    name: 'Arcane Gent',
    nameZh: '符文紳士',
    combatStyle: 'melee',
    weapon: 'runic_rapier',
    accent: '#eab308',
    baseAtk: 26,
    baseSpeed: 152,
    attackRange: 72,
    defaultSkills: Object.freeze({
      primary: 'neon_slash_combo',
      Q: 'runic_thrust',
      W: 'tarot_barrage',
      E: 'guild_rally_banner',
      R: 'gilded_checkmate',
      Space: 'backstep_vault',
    }),
    ranks: Object.freeze([
      Object.freeze({ tier: 1, title: 'Rune Broker', titleZh: '符文紳士' }),
      Object.freeze({ tier: 2, title: 'Velvet Duelist', titleZh: '絨影決鬥家' }),
      Object.freeze({ tier: 3, title: 'Sigil Tactician', titleZh: '印記策士' }),
      Object.freeze({ tier: 4, title: 'Gilded Phantom', titleZh: '鎏金怪盜' }),
      Object.freeze({ tier: 5, title: 'Sovereign Maestro', titleZh: '星輝大魔導紳士' }),
    ]),
  }),

  neon_gunslinger: Object.freeze({
    id: 'neon_gunslinger',
    name: 'Neon Gunslinger',
    nameZh: '霓虹雙槍客',
    combatStyle: 'ranged',
    weapon: 'dual_revolvers',
    accent: '#ff4d8d',
    baseAtk: 25,
    baseSpeed: 162,
    attackRange: 148,
    defaultSkills: Object.freeze({
      primary: 'twin_magnum_burst',
      Q: 'twin_magnum_burst',
      W: 'ricochet_volt',
      E: 'prism_drone_turret',
      R: 'astral_sever',
      Space: 'backstep_vault',
    }),
    ranks: Object.freeze([
      Object.freeze({ tier: 1, title: 'Alley Deadeye', titleZh: '霓虹槍手' }),
      Object.freeze({ tier: 2, title: 'Prism Desperado', titleZh: '稜鏡雙槍客' }),
      Object.freeze({ tier: 3, title: 'Volt Outlaw', titleZh: '電弧遊俠' }),
      Object.freeze({ tier: 4, title: 'Starlight Ace', titleZh: '星火神槍手' }),
      Object.freeze({ tier: 5, title: 'Overdrive Seraph', titleZh: '超頻光翼槍神' }),
    ]),
  }),

  holo_mage: Object.freeze({
    id: 'holo_mage',
    name: 'Holo Mage',
    nameZh: '全息魔導師',
    combatStyle: 'ranged',
    weapon: 'holo_grimoire',
    accent: '#8b5cf6',
    baseAtk: 30,
    baseSpeed: 146,
    attackRange: 158,
    defaultSkills: Object.freeze({
      primary: 'crystal_missile_fan',
      Q: 'arc_chain_surge',
      W: 'crystal_missile_fan',
      E: 'holo_familiar',
      R: 'orbital_meteor_code',
      Space: 'backstep_vault',
    }),
    ranks: Object.freeze([
      Object.freeze({ tier: 1, title: 'Circuit Apprentice', titleZh: '全息術士' }),
      Object.freeze({ tier: 2, title: 'Prism Weaver', titleZh: '晶陣編織者' }),
      Object.freeze({ tier: 3, title: 'Arcane Compiler', titleZh: '奧術編譯師' }),
      Object.freeze({ tier: 4, title: 'Quantum Archmage', titleZh: '量子大魔導' }),
      Object.freeze({ tier: 5, title: 'Celestial Architect', titleZh: '星界法典支配者' }),
    ]),
  }),

  punk_brawler: Object.freeze({
    id: 'punk_brawler',
    name: 'Punk Brawler',
    nameZh: '龐克重拳手',
    combatStyle: 'melee',
    weapon: 'power_gauntlets',
    accent: '#f97316',
    baseAtk: 32,
    baseSpeed: 150,
    attackRange: 58,
    defaultSkills: Object.freeze({
      primary: 'neon_slash_combo',
      Q: 'shockwave_uppercut',
      W: 'overdrive_hype',
      E: 'seismic_slam',
      R: 'gilded_checkmate',
      Space: 'backstep_vault',
    }),
    ranks: Object.freeze([
      Object.freeze({ tier: 1, title: 'Scrap Pugilist', titleZh: '龐克拳手' }),
      Object.freeze({ tier: 2, title: 'Shock Bruiser', titleZh: '震盪鬥士' }),
      Object.freeze({ tier: 3, title: 'Riot Breaker', titleZh: '破陣狂徒' }),
      Object.freeze({ tier: 4, title: 'Kinetic Titan', titleZh: '動能戰神' }),
      Object.freeze({ tier: 5, title: 'Nova Overlord', titleZh: '超新星霸拳' }),
    ]),
  }),

  void_reaper: Object.freeze({
    id: 'void_reaper',
    name: 'Void Reaper',
    nameZh: '虛空鐮使',
    combatStyle: 'melee',
    weapon: 'plasma_scythe',
    accent: '#10b981',
    baseAtk: 31,
    baseSpeed: 164,
    attackRange: 76,
    defaultSkills: Object.freeze({
      primary: 'neon_slash_combo',
      Q: 'phantom_reap_dash',
      W: 'blade_cyclone',
      E: 'prism_drone_turret',
      R: 'astral_sever',
      Space: 'backstep_vault',
    }),
    ranks: Object.freeze([
      Object.freeze({ tier: 1, title: 'Night Stalker', titleZh: '暗巷獵手' }),
      Object.freeze({ tier: 2, title: 'Rift Harvester', titleZh: '裂隙收割者' }),
      Object.freeze({ tier: 3, title: 'Phase Executioner', titleZh: '相位執行官' }),
      Object.freeze({ tier: 4, title: 'Eclipse Reaper', titleZh: '蝕影死神' }),
      Object.freeze({ tier: 5, title: 'Abyssal Monarch', titleZh: '虛空冥皇' }),
    ]),
  }),
});

export const CLASS_IDS = Object.freeze(Object.keys(MODERN_CLASSES));

export function assignClassForProject(projectKey) {
  const key = String(projectKey || 'default').trim().toLowerCase();
  return CLASS_IDS[hashString(key) % CLASS_IDS.length];
}

export function getClassMeta(classId) {
  return MODERN_CLASSES[classId] || MODERN_CLASSES.street_blade;
}

export function getRankForClass(classId, level = 1) {
  const cls = getClassMeta(classId);
  const tier = getJobTier(level);
  const rank = cls.ranks[tier - 1] || cls.ranks[0];
  return {
    classId: cls.id,
    className: cls.name,
    classNameZh: cls.nameZh,
    tier,
    title: rank.title,
    titleZh: rank.titleZh,
  };
}

export function computeHeroStats(classId, level = 1, paragon = 0) {
  const cls = getClassMeta(classId);
  const L = Math.max(1, Math.floor(Number(level) || 1));
  const P = Math.max(0, Math.floor(Number(paragon) || 0));
  const tier = getJobTier(L);
  const atk = Math.round(cls.baseAtk * (1 + (L - 1) * 0.045 + P * 0.02 + (tier - 1) * 0.12));
  const speed = Math.round(cls.baseSpeed * (1 + (tier - 1) * 0.03));
  const maxHp = Math.round(220 + L * 18 + P * 10 + (tier - 1) * 60);
  const critChance = Math.min(0.55, 0.08 + L * 0.003 + (tier - 1) * 0.03);
  return {
    atk,
    speed,
    maxHp,
    critChance,
    combatStyle: cls.combatStyle,
    attackRange: cls.attackRange,
  };
}

// ============================================================================
// 8-Tier Monster Bestiary (16 Canonical Species)
// ============================================================================

export const MONSTER_CATALOG = Object.freeze({
  crystal_slime: Object.freeze({
    id: 'crystal_slime',
    name: 'Crystal Slime',
    nameZh: '晶核史萊姆',
    tier: 1,
    radius: 14,
    maxHp: 120,
    shieldHp: 40,
    xpReward: 15,
    goldReward: 12,
    crystalReward: 1,
    habitat: 'crystal_grove',
    speed: 58,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#38bdf8', accent: '#a5f3fc', eye: '#ffffff' }),
  }),
  glitch_wisp: Object.freeze({
    id: 'glitch_wisp',
    name: 'Glitch Wisp',
    nameZh: '噪點靈火',
    tier: 1,
    radius: 15,
    maxHp: 150,
    shieldHp: 50,
    xpReward: 15,
    goldReward: 12,
    crystalReward: 1,
    habitat: 'crystal_grove',
    speed: 74,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#facc15', accent: '#38bdf8', eye: '#ef4444' }),
  }),
  rift_goblin: Object.freeze({
    id: 'rift_goblin',
    name: 'Rift Goblin',
    nameZh: '裂隙哥布林',
    tier: 2,
    radius: 17,
    maxHp: 210,
    shieldHp: 75,
    xpReward: 35,
    goldReward: 28,
    crystalReward: 2,
    habitat: 'crystal_grove',
    speed: 78,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#22c55e', accent: '#f43f5e', eye: '#fde047' }),
  }),
  brass_sapper: Object.freeze({
    id: 'brass_sapper',
    name: 'Brass Sapper',
    nameZh: '黃銅工兵魔',
    tier: 2,
    radius: 18,
    maxHp: 245,
    shieldHp: 85,
    xpReward: 35,
    goldReward: 28,
    crystalReward: 2,
    habitat: 'crystal_grove',
    speed: 82,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#d97706', accent: '#22d3ee', eye: '#fef08a' }),
  }),
  rune_skeleton: Object.freeze({
    id: 'rune_skeleton',
    name: 'Rune Skeleton',
    nameZh: '符文骸兵',
    tier: 3,
    radius: 20,
    maxHp: 340,
    shieldHp: 120,
    xpReward: 65,
    goldReward: 55,
    crystalReward: 4,
    habitat: 'rune_ruins',
    speed: 64,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#6366f1', accent: '#38bdf8', eye: '#e0f2fe' }),
  }),
  crystal_wolf: Object.freeze({
    id: 'crystal_wolf',
    name: 'Crystal Wolf',
    nameZh: '晶脈魔狼',
    tier: 3,
    radius: 21,
    maxHp: 380,
    shieldHp: 140,
    xpReward: 65,
    goldReward: 55,
    crystalReward: 4,
    habitat: 'rune_ruins',
    speed: 92,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#818cf8', accent: '#2dd4bf', eye: '#f472b6' }),
  }),
  obsidian_golem: Object.freeze({
    id: 'obsidian_golem',
    name: 'Obsidian Golem',
    nameZh: '黑曜魔像',
    tier: 4,
    radius: 23,
    maxHp: 510,
    shieldHp: 185,
    xpReward: 110,
    goldReward: 95,
    crystalReward: 7,
    habitat: 'rune_ruins',
    speed: 52,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#475569', accent: '#f59e0b', eye: '#38bdf8' }),
  }),
  shadow_twinblade: Object.freeze({
    id: 'shadow_twinblade',
    name: 'Shadow Twinblade',
    nameZh: '暗影雙刃魔',
    tier: 4,
    radius: 24,
    maxHp: 560,
    shieldHp: 210,
    xpReward: 110,
    goldReward: 95,
    crystalReward: 7,
    habitat: 'rune_ruins',
    speed: 88,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#10b981', accent: '#c084fc', eye: '#fde047' }),
  }),
  abyssal_knight: Object.freeze({
    id: 'abyssal_knight',
    name: 'Abyssal Knight',
    nameZh: '深淵魔導騎士',
    tier: 5,
    radius: 26,
    maxHp: 740,
    shieldHp: 260,
    xpReward: 180,
    goldReward: 160,
    crystalReward: 12,
    habitat: 'rift_bridge',
    speed: 72,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#0ea5e9', accent: '#fbbf24', eye: '#ffffff' }),
  }),
  void_warlock: Object.freeze({
    id: 'void_warlock',
    name: 'Void Warlock',
    nameZh: '虛空術士',
    tier: 5,
    radius: 28,
    maxHp: 830,
    shieldHp: 300,
    xpReward: 180,
    goldReward: 160,
    crystalReward: 12,
    habitat: 'rift_bridge',
    speed: 76,
    isBoss: false,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#7c3aed', accent: '#f43f5e', eye: '#67e8f9' }),
  }),
  thunder_wyvern: Object.freeze({
    id: 'thunder_wyvern',
    name: 'Thunder Wyvern',
    nameZh: '雷霆飛龍',
    tier: 6,
    radius: 31,
    maxHp: 1140,
    shieldHp: 420,
    xpReward: 320,
    goldReward: 290,
    crystalReward: 22,
    habitat: 'obsidian_wastes',
    speed: 68,
    isBoss: true,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#312e81', accent: '#38bdf8', eye: '#fde047' }),
  }),
  inferno_mech: Object.freeze({
    id: 'inferno_mech',
    name: 'Inferno Mech',
    nameZh: '業火魔導機甲',
    tier: 6,
    radius: 32,
    maxHp: 1280,
    shieldHp: 480,
    xpReward: 320,
    goldReward: 290,
    crystalReward: 22,
    habitat: 'obsidian_wastes',
    speed: 56,
    isBoss: true,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#be123c', accent: '#fb923c', eye: '#fef08a' }),
  }),
  void_dragon: Object.freeze({
    id: 'void_dragon',
    name: 'Void Dragon',
    nameZh: '虛空巨龍',
    tier: 7,
    radius: 38,
    maxHp: 1880,
    shieldHp: 720,
    xpReward: 550,
    goldReward: 500,
    crystalReward: 38,
    habitat: 'obsidian_wastes',
    speed: 64,
    isBoss: true,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#1e1b4b', accent: '#00e5ff', eye: '#f43f5e' }),
  }),
  crimson_archduke: Object.freeze({
    id: 'crimson_archduke',
    name: 'Crimson Archduke',
    nameZh: '緋紅大公',
    tier: 7,
    radius: 36,
    maxHp: 1740,
    shieldHp: 660,
    xpReward: 550,
    goldReward: 500,
    crystalReward: 38,
    habitat: 'obsidian_wastes',
    speed: 74,
    isBoss: true,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#881337', accent: '#f472b6', eye: '#fde047' }),
  }),
  astral_overlord: Object.freeze({
    id: 'astral_overlord',
    name: 'Astral Overlord Titan',
    nameZh: '星界深淵巨神',
    tier: 8,
    radius: 42,
    maxHp: 2850,
    shieldHp: 1120,
    xpReward: 900,
    goldReward: 850,
    crystalReward: 65,
    habitat: 'abyssal_altar',
    speed: 54,
    isBoss: true,
    isWildSpecial: false,
    palette: Object.freeze({ primary: '#0f172a', accent: '#eab308', eye: '#a855f7' }),
  }),
  wild_mimic: Object.freeze({
    id: 'wild_mimic',
    name: 'Golden Treasure Mimic',
    nameZh: '黃金寶箱怪',
    tier: 8,
    radius: 18,
    maxHp: 280,
    shieldHp: 60,
    xpReward: 900,
    goldReward: 850,
    crystalReward: 65,
    habitat: 'abyssal_altar',
    speed: 96,
    isBoss: false,
    isWildSpecial: true,
    palette: Object.freeze({ primary: '#eab308', accent: '#fef08a', eye: '#ef4444' }),
  }),
});

export const MONSTER_SPECIES_IDS = Object.freeze(Object.keys(MONSTER_CATALOG));

export const MONSTER_AFFIXES = Object.freeze({
  sealed: Object.freeze({ id: 'sealed', label: 'Sealed', labelZh: '依賴封印', color: '#a855f7' }),
  cursed: Object.freeze({ id: 'cursed', label: 'Cursed', labelZh: '異常詛咒', color: '#ef4444' }),
  enraged: Object.freeze({ id: 'enraged', label: 'Enraged', labelZh: '逾期狂暴', color: '#f97316' }),
  wild_arena: Object.freeze({ id: 'wild_arena', label: 'Wild', labelZh: '荒野試煉', color: '#22d3ee' }),
});

const SPECIES_BY_TIER = (() => {
  const map = new Map();
  for (let t = 1; t <= 8; t += 1) map.set(t, []);
  for (const id of MONSTER_SPECIES_IDS) {
    const sp = MONSTER_CATALOG[id];
    if (!sp.isWildSpecial && map.has(sp.tier)) {
      map.get(sp.tier).push(sp);
    }
  }
  return map;
})();

export function getSpeciesByTier(tier) {
  const clamped = Math.max(1, Math.min(8, Math.floor(Number(tier) || 1)));
  return SPECIES_BY_TIER.get(clamped) || [MONSTER_CATALOG.crystal_slime];
}

export function getMonsterSpecies(speciesId) {
  return MONSTER_CATALOG[speciesId] || MONSTER_CATALOG.crystal_slime;
}

// ============================================================================
// Deterministic Task -> Monster & Affix Classifier
// ============================================================================

const C3_TITLE_RE = /\bC3\b|架構|核心|遷移|重構|安全|全量|dragon|titan|boss|epic|migration|architect/i;
const C2_TITLE_RE = /\bC2\b|功能|引擎|系統|模組|整合|feature|engine|service|pipeline/i;
const C0_TITLE_RE = /\bC0\b|typo|文檔|註解|文案|微調|chore|lint|doc/i;
const DEPLOY_RE = /deploy|release|prod|sre|rollout|發版|發布|部署|上線|維運/i;

function parseRiskTier(task) {
  const raw = String(task?.risk_tier ?? task?.riskTier ?? task?.complexity ?? task?.tier ?? '').trim().toUpperCase();
  if (raw === 'C3' || raw === '3' || raw === 'HIGH') return 'C3';
  if (raw === 'C2' || raw === '2' || raw === 'MEDIUM') return 'C2';
  if (raw === 'C1' || raw === '1' || raw === 'LOW') return 'C1';
  if (raw === 'C0' || raw === '0' || raw === 'TRIVIAL') return 'C0';

  const title = String(task?.title || '');
  if (C3_TITLE_RE.test(title)) return 'C3';
  if (C0_TITLE_RE.test(title)) return 'C0';
  if (C2_TITLE_RE.test(title)) return 'C2';

  const pri = Number(task?.priority);
  if (Number.isFinite(pri)) {
    if (pri <= 0) return 'C3';
    if (pri === 1) return 'C2';
    if (pri >= 3) return 'C0';
  }
  return 'C1';
}

// The sense record of ONE task, or null. /api/sense is a factory-wide summary ({ ok, stalled_count, ... }) with no
// per-task entries, so the whole payload must never stand in for a task: a top-level key such as `stalled` or
// `sealed` would then mark every monster at once.
export function resolveTaskSense(senseData, taskId) {
  if (!senseData || typeof senseData !== 'object') return null;
  const idStr = String(taskId ?? '');
  if (!idStr) return null;
  const own = (holder) => (
    holder && typeof holder === 'object' && Object.prototype.hasOwnProperty.call(holder, idStr)
      ? holder[idStr]
      : null
  );
  const hit = own(senseData) || own(senseData.tasks);
  return hit && typeof hit === 'object' && !Array.isArray(hit) ? hit : null;
}

// A dependency / failure signal that may arrive as a list or as a plain flag. An empty list is "nothing":
// /api/tasks sends `unmet: []` and `unmet_deps: []` on every task that has no open dependency.
function signalOn(value) {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

function lowerText(value) {
  return String(value ?? '').trim().toLowerCase();
}

const CI_FAILED_VALUES = Object.freeze(['fail', 'failed', 'failure']);

export function classifyTaskToMonster(task, senseData = null) {
  const t = task && typeof task === 'object' ? task : {};
  const idStr = String(t.id ?? t.task_id ?? t.title ?? 'task');
  const title = String(t.title || '');
  const hash = hashString(idStr);
  const riskTier = parseRiskTier(t);
  const pri = Number.isFinite(Number(t.priority)) ? Number(t.priority) : 2;
  const sense = resolveTaskSense(senseData, idStr);

  let monsterTier;
  if (Number.isFinite(Number(t.monsterTier))) {
    monsterTier = Math.max(1, Math.min(8, Math.floor(Number(t.monsterTier))));
  } else if (t.is_epic || t.isEpic || t.group_boss || (riskTier === 'C3' && pri <= 0 && (t.subtask_count > 3 || /epic|overlord|titan/i.test(title)))) {
    monsterTier = 8;
  } else if (riskTier === 'C3') {
    monsterTier = pri <= 1 ? 7 : 6;
  } else if (riskTier === 'C2') {
    monsterTier = pri <= 1 ? 5 : 4;
  } else if (riskTier === 'C1') {
    monsterTier = (hash % 2 === 0) ? 2 : 3;
  } else {
    monsterTier = 1;
  }

  let species;
  if (t.speciesId && MONSTER_CATALOG[t.speciesId]) {
    species = MONSTER_CATALOG[t.speciesId];
    monsterTier = species.tier;
  } else {
    const pool = getSpeciesByTier(monsterTier);
    // Prefer Void Dragon for C3 Tier 7 tasks if title hints dragon/wyrm/boss
    if (monsterTier === 7 && /dragon|wyrm|boss/i.test(title)) {
      species = MONSTER_CATALOG.void_dragon;
    } else {
      species = pool[hash % pool.length];
    }
  }

  // Affixes follow the fields /api/tasks really sends (unmet_deps, live_state, pr_ci, state, wait_for); the older
  // flag names stay as a fallback for the demo scenario and hand-built tasks.
  const stateStr = lowerText(t.state);
  const liveState = lowerText(t.live_state ?? sense?.live_state);
  const prCi = lowerText(t.pr_ci ?? sense?.pr_ci);

  const affixes = [];
  // The dependency list decides when the row has one: a `queued` left over from an older sensing pass must not
  // seal a monster whose dependencies are all met (the same rule as classify_task_monster in rpg.py).
  const hasDepList = Array.isArray(t.unmet_deps);
  const hasUnmetDep = Boolean(
    signalOn(t.unmet_deps) ||
    (!hasDepList && liveState === 'queued') ||
    signalOn(t.sealed) ||
    signalOn(t.unmet) ||
    signalOn(t.waiting_dep) ||
    (signalOn(t.after) && stateStr === 'waiting') ||
    signalOn(t.blocked_by) ||
    signalOn(sense?.sealed),
  );
  if (hasUnmetDep) affixes.push('sealed');

  const isCursed = Boolean(
    CI_FAILED_VALUES.includes(prCi) ||
    t.cursed ||
    t.test_failed ||
    t.ci_failed ||
    t.ci_status === 'failed' ||
    t.review_rejected ||
    sense?.ci_status === 'failed' ||
    sense?.test_failed ||
    sense?.review_rejected,
  );
  if (isCursed) affixes.push('cursed');

  const isEnraged = Boolean(
    stateStr === 'blocked' ||
    liveState === 'stalled' ||
    liveState === 'starved' ||
    t.enraged ||
    t.overdue ||
    sense?.overdue ||
    sense?.stalled,
  );
  if (isEnraged) affixes.push('enraged');

  // Someone is waiting for the owner to decide. Not an affix (it changes nothing in combat): a plain flag the
  // quest scroll shows and the later beacon reads.
  const awaitingDecision = stateStr === 'decision' || lowerText(t.wait_for) === 'owner';

  const isClosed = stateStr === 'closed' || stateStr === 'done' || stateStr === 'shipped';
  const rawExplicitStage = String(t.stage ?? sense?.stage ?? '').trim().toLowerCase();
  const rawLiveStage = String(t.live_stage ?? sense?.live_stage ?? '').trim().toLowerCase();

  let stage = rawExplicitStage || rawLiveStage;
  if (stage === 'sre' || stage === 'deploy' || (stage === 'ship' && !isClosed)) {
    stage = 'deploy';
  }
  const liveStageNorm = (rawLiveStage === 'sre' || rawLiveStage === 'deploy' || (rawLiveStage === 'ship' && !isClosed))
    ? 'deploy'
    : rawLiveStage;

  const deployStaging = Boolean(
    !isClosed && (stage === 'deploy' || liveStageNorm === 'deploy'),
  );

  const isDeployOrigin =
    rawExplicitStage === 'deploy' ||
    rawExplicitStage === 'sre' ||
    rawExplicitStage === 'ship' ||
    rawLiveStage === 'deploy' ||
    rawLiveStage === 'sre' ||
    rawLiveStage === 'ship' ||
    DEPLOY_RE.test(title);

  const deployed = Boolean(
    t.deployed ||
    sense?.deployed ||
    (isClosed && isDeployOrigin),
  );

  return {
    species,
    speciesId: species.id,
    tier: monsterTier,
    riskTier,
    habitat: species.habitat,
    stage: stage || null,
    affixes,
    awaitingDecision,
    deployStaging,
    deployed,
    maxHp: species.maxHp,
    shieldHp: species.shieldHp,
    xpReward: species.xpReward,
    goldReward: species.goldReward,
    crystalReward: species.crystalReward,
  };
}

// ============================================================================
// Server Classification (the single source of truth)
// ============================================================================

// The six stage segments of a task monster, in order: the same list as STAGE_ORDER in rpg_data.py
export const TASK_STAGE_ORDER = Object.freeze(['plan', 'dev', 'test', 'review', 'c3', 'deploy']);

// Where a stage sits on the six-segment boss bar, and the share of the bar still standing (plan 1 ... deploy 1/6,
// ship 0). The same arithmetic as stage_progress() in rpg.py.
export function stageProgress(stage) {
  const count = TASK_STAGE_ORDER.length;
  if (stage === 'ship') return { stageIndex: count - 1, stageHpRatio: 0 };
  const at = TASK_STAGE_ORDER.indexOf(stage);
  const stageIndex = at >= 0 ? at : 0;
  return { stageIndex, stageHpRatio: Math.round(((count - stageIndex) / count) * 10000) / 10000 };
}

function finiteOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// /api/rpg/state classifies every open task once, on the server (world_summary.active_monsters), and Ship XP is
// settled from that same record. Where a record exists it replaces what classifyTaskToMonster worked out here:
// species, tier, habitat, rewards, affixes and stage progress, so the quest scroll can never promise a reward the
// ledger will not pay. The local result stays for what the server does not send (deploy staging), and for a task
// the server has not classified yet.
export function applyServerClassification(local, record) {
  if (!record || typeof record !== 'object') return local;
  const species = MONSTER_CATALOG[record.species_id];
  if (!species) return local;
  const complexity = String(record.complexity || '').toUpperCase();
  const out = {
    ...local,
    species,
    speciesId: species.id,
    tier: Math.max(1, Math.min(8, Math.floor(finiteOr(record.tier, species.tier)))),
    riskTier: ['C0', 'C1', 'C2', 'C3'].includes(complexity) ? complexity : local.riskTier,
    habitat: typeof record.habitat === 'string' && record.habitat ? record.habitat : species.habitat,
    affixes: Array.isArray(record.affixes) ? record.affixes.filter((id) => MONSTER_AFFIXES[id]) : local.affixes,
    awaitingDecision: typeof record.awaiting_decision === 'boolean' ? record.awaiting_decision : local.awaitingDecision,
    maxHp: species.maxHp,
    shieldHp: species.shieldHp,
    xpReward: finiteOr(record.reward_xp ?? record.xp_reward, species.xpReward),
    goldReward: finiteOr(record.gold_reward, species.goldReward),
    crystalReward: finiteOr(record.crystal_reward, species.crystalReward),
    fromServer: true,
  };
  const stageIndex = finiteOr(record.stage_index, null);
  const stageHpRatio = finiteOr(record.stage_hp_ratio, null);
  if (stageIndex !== null && stageHpRatio !== null) {
    out.stageIndex = Math.max(0, Math.min(TASK_STAGE_ORDER.length - 1, Math.floor(stageIndex)));
    out.stageHpRatio = Math.max(0, Math.min(1, stageHpRatio));
  }
  return out;
}
