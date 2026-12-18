// 7-Layer Modern Urban Magitech Paper-Doll Composer (Style C — Zero Medieval Plate Armor).
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

import { getJobTier, hashString } from './rpg-progression.js';

// ============================================================================
// Canonical Style C Urban Wardrobe & Magitech Catalogs
// ============================================================================

export const SKIN_TONES = Object.freeze([
  '#f7d7bd',
  '#ecc29e',
  '#dca376',
  '#c28252',
  '#995e36',
  '#6b3e22',
]);

export const HAIR_STYLES = Object.freeze([
  'dreadlocks',
  'neon_spiky',
  'high_ponytail',
  'sleek_parted',
  'messy_bun',
  'bob_cut',
  'undercut',
  'buzz',
]);

export const HEADWEAR_STYLES = Object.freeze([
  'fedora',
  'punk_beanie',
  'cyber_goggles',
  'headphones',
  'sunglasses',
  'monocle',
  'mask',
  'halo_crown',
]);

export const TOP_STYLES = Object.freeze([
  'black_suit',
  'punk_leather',
  'rune_trench',
  'street_hoodie',
  'denim_vest',
  'techwear_parka',
  'sweater_vest',
  'awakened_coat',
]);

export const BOTTOM_STYLES = Object.freeze([
  'ripped_jeans_boots',
  'suit_slacks_shoes',
  'cargo_sneakers',
  'leather_boots',
  'pleated_boots',
  'tactical_pants',
]);

export const WEAPON_STYLES = Object.freeze([
  'neon_katana',
  'runic_rapier',
  'dual_revolvers',
  'holo_grimoire',
  'power_gauntlets',
  'plasma_scythe',
]);

export const HAIR_COLORS = Object.freeze([
  '#1b1b24',
  '#3b2820',
  '#7c4a2d',
  '#d4a756',
  '#e2e8f0',
  '#06b6d4',
  '#ec4899',
  '#8b5cf6',
]);

export const TOP_COLORS = Object.freeze([
  '#1e293b',
  '#18181b',
  '#1e3a5f',
  '#4c1d95',
  '#7f1d1d',
  '#14532d',
  '#334155',
  '#9a3412',
]);

export const BOTTOM_COLORS = Object.freeze([
  '#1e293b',
  '#25436e',
  '#27272a',
  '#3f3f46',
  '#1f2937',
  '#42352c',
]);

export const NEON_ACCENTS = Object.freeze([
  '#00e5ff',
  '#f43f5e',
  '#eab308',
  '#a855f7',
  '#10b981',
  '#f97316',
  '#38bdf8',
  '#ec4899',
]);

export const AWAKENING_OVERLAYS = Object.freeze([
  'aura_ring_cyan',
  'orbit_cards',
  'aura_ring_gold',
  'holo_wings',
  'orbit_blades',
]);

export const PAPERDOLL_LAYER_ORDER = Object.freeze([
  'back_awakening',
  'body_base',
  'bottom',
  'top',
  'hair',
  'headwear',
  'weapon_and_front_fx',
]);

const HAIR_SET = new Set(HAIR_STYLES);
const HEADWEAR_SET = new Set(['none', ...HEADWEAR_STYLES]);
const TOP_SET = new Set(TOP_STYLES);
const BOTTOM_SET = new Set(BOTTOM_STYLES);
const WEAPON_SET = new Set(WEAPON_STYLES);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// ============================================================================
// 5-Tier Level-Unlocked Awakening Overlays
// ============================================================================

export function getAwakeningOverlays(level = 1) {
  const tier = getJobTier(level);
  if (tier >= 5) return ['aura_ring_gold', 'holo_wings', 'orbit_blades'];
  if (tier === 4) return ['aura_ring_gold', 'orbit_cards'];
  if (tier === 3) return ['aura_ring_cyan', 'orbit_cards'];
  if (tier === 2) return ['aura_ring_cyan'];
  return [];
}

// ============================================================================
// Class-Biased Deterministic Style C Paper-Doll Generator & Normalizer
// ============================================================================

const CLASS_STYLE_PRESETS = Object.freeze({
  street_blade: Object.freeze({
    tops: ['techwear_parka', 'punk_leather', 'street_hoodie', 'awakened_coat'],
    bottoms: ['tactical_pants', 'cargo_sneakers', 'ripped_jeans_boots'],
    headwear: ['cyber_goggles', 'mask', 'headphones', 'sunglasses'],
    weapon: 'neon_katana',
    accent: '#00e5ff',
  }),
  arcane_gent: Object.freeze({
    tops: ['black_suit', 'rune_trench', 'sweater_vest', 'awakened_coat'],
    bottoms: ['suit_slacks_shoes', 'leather_boots', 'pleated_boots'],
    headwear: ['fedora', 'monocle', 'sunglasses', 'halo_crown'],
    weapon: 'runic_rapier',
    accent: '#eab308',
  }),
  neon_gunslinger: Object.freeze({
    tops: ['rune_trench', 'denim_vest', 'punk_leather', 'techwear_parka'],
    bottoms: ['ripped_jeans_boots', 'leather_boots', 'cargo_sneakers'],
    headwear: ['sunglasses', 'fedora', 'cyber_goggles', 'punk_beanie'],
    weapon: 'dual_revolvers',
    accent: '#ff4d8d',
  }),
  holo_mage: Object.freeze({
    tops: ['awakened_coat', 'sweater_vest', 'rune_trench', 'street_hoodie'],
    bottoms: ['pleated_boots', 'suit_slacks_shoes', 'tactical_pants'],
    headwear: ['halo_crown', 'monocle', 'headphones', 'cyber_goggles'],
    weapon: 'holo_grimoire',
    accent: '#8b5cf6',
  }),
  punk_brawler: Object.freeze({
    tops: ['punk_leather', 'denim_vest', 'street_hoodie'],
    bottoms: ['ripped_jeans_boots', 'cargo_sneakers', 'leather_boots'],
    headwear: ['punk_beanie', 'headphones', 'sunglasses', 'mask'],
    weapon: 'power_gauntlets',
    accent: '#f97316',
  }),
  void_reaper: Object.freeze({
    tops: ['techwear_parka', 'street_hoodie', 'awakened_coat', 'black_suit'],
    bottoms: ['tactical_pants', 'leather_boots', 'ripped_jeans_boots'],
    headwear: ['mask', 'cyber_goggles', 'sunglasses', 'halo_crown'],
    weapon: 'plasma_scythe',
    accent: '#10b981',
  }),
});

export function createGuildMasterPaperdoll() {
  return {
    skinTone: '#ecc29e',
    hairStyle: 'sleek_parted',
    hairColor: '#1b1b24',
    headwear: 'fedora',
    topStyle: 'rune_trench',
    topColor: '#1e293b',
    bottomStyle: 'suit_slacks_shoes',
    bottomColor: '#1e293b',
    weaponStyle: 'neon_katana',
    accentColor: '#00e5ff',
  };
}

export function generateProjectPaperdoll(projectKey, classId = 'street_blade') {
  const key = String(projectKey || 'project').trim().toLowerCase();
  const h1 = hashString(key);
  const h2 = hashString(`${key}#hair`);
  const h3 = hashString(`${key}#gear`);
  const preset = CLASS_STYLE_PRESETS[classId] || CLASS_STYLE_PRESETS.street_blade;

  return {
    skinTone: SKIN_TONES[h1 % SKIN_TONES.length],
    hairStyle: HAIR_STYLES[h2 % HAIR_STYLES.length],
    hairColor: HAIR_COLORS[(h2 >>> 4) % HAIR_COLORS.length],
    headwear: preset.headwear[h3 % preset.headwear.length],
    topStyle: preset.tops[h1 % preset.tops.length],
    topColor: TOP_COLORS[(h3 >>> 5) % TOP_COLORS.length],
    bottomStyle: preset.bottoms[(h3 >>> 8) % preset.bottoms.length],
    bottomColor: BOTTOM_COLORS[(h1 >>> 6) % BOTTOM_COLORS.length],
    weaponStyle: preset.weapon,
    accentColor: (h1 % 3 === 0) ? preset.accent : NEON_ACCENTS[(h2 >>> 8) % NEON_ACCENTS.length],
  };
}

function pickColor(val, fallback) {
  if (typeof val === 'string' && HEX_COLOR_RE.test(val.trim())) {
    return val.trim().toLowerCase();
  }
  return fallback;
}

export function normalizePaperdoll(raw, fallback = null) {
  const base = fallback && typeof fallback === 'object' ? fallback : createGuildMasterPaperdoll();
  const src = raw && typeof raw === 'object' ? raw : {};

  const skinTone = pickColor(src.skinTone ?? src.skin_tone ?? src.skin_color, base.skinTone || SKIN_TONES[1]);
  const hairStyle = HAIR_SET.has(src.hairStyle ?? src.hair_style)
    ? (src.hairStyle ?? src.hair_style)
    : (HAIR_SET.has(base.hairStyle) ? base.hairStyle : HAIR_STYLES[0]);
  const hairColor = pickColor(src.hairColor ?? src.hair_color, base.hairColor || HAIR_COLORS[0]);

  const rawHead = src.headwear ?? src.headwearStyle ?? src.headwear_style;
  const headwear = HEADWEAR_SET.has(rawHead)
    ? rawHead
    : (HEADWEAR_SET.has(base.headwear) ? base.headwear : HEADWEAR_STYLES[0]);

  const rawTop = src.topStyle ?? src.top_style ?? src.top;
  const topStyle = TOP_SET.has(rawTop)
    ? rawTop
    : (TOP_SET.has(base.topStyle) ? base.topStyle : TOP_STYLES[0]);
  const topColor = pickColor(src.topColor ?? src.top_color, base.topColor || TOP_COLORS[0]);

  const rawBottom = src.bottomStyle ?? src.bottom_style ?? src.bottom;
  const bottomStyle = BOTTOM_SET.has(rawBottom)
    ? rawBottom
    : (BOTTOM_SET.has(base.bottomStyle) ? base.bottomStyle : BOTTOM_STYLES[0]);
  const bottomColor = pickColor(src.bottomColor ?? src.bottom_color, base.bottomColor || BOTTOM_COLORS[0]);

  const rawWeapon = src.weaponStyle ?? src.weapon_style ?? src.weapon;
  const weaponStyle = WEAPON_SET.has(rawWeapon)
    ? rawWeapon
    : (WEAPON_SET.has(base.weaponStyle) ? base.weaponStyle : WEAPON_STYLES[0]);

  const accentColor = pickColor(src.accentColor ?? src.accent_color, base.accentColor || NEON_ACCENTS[0]);

  return {
    skinTone,
    hairStyle,
    hairColor,
    headwear,
    topStyle,
    topColor,
    bottomStyle,
    bottomColor,
    weaponStyle,
    accentColor,
  };
}

// ============================================================================
// 7-Layer Composition Output Ready for Wave 2 Renderer
// ============================================================================

export function composePaperdollLayers(rawPaperdoll, level = 1, options = {}) {
  const doll = normalizePaperdoll(rawPaperdoll);
  const pose = String(options.pose || 'idle');
  const facing = Number.isFinite(options.facing) ? Number(options.facing) : 1;
  const awakening = getAwakeningOverlays(level);
  const tier = getJobTier(level);

  const backFx = awakening.filter((fx) => fx === 'aura_ring_cyan' || fx === 'aura_ring_gold' || fx === 'holo_wings');
  const frontFx = awakening.filter((fx) => fx === 'orbit_cards' || fx === 'orbit_blades');

  // Auto-upgrade outfit coat trim visually at Lv.85+ if caller enables autoAwakenTop
  const effectiveTop = options.autoAwakenTop && tier >= 5 ? 'awakened_coat' : doll.topStyle;

  return {
    paperdoll: doll,
    level: Math.max(1, Math.floor(Number(level) || 1)),
    awakeningTier: tier,
    awakening,
    pose,
    facing,
    layers: [
      {
        layer: 'back_awakening',
        order: 0,
        assets: backFx.map((fx) => `paperdoll/awakening/${fx}`),
        tint: tier >= 4 ? '#eab308' : doll.accentColor,
        visible: backFx.length > 0,
      },
      {
        layer: 'body_base',
        order: 1,
        asset: `paperdoll/body/${pose}`,
        tint: doll.skinTone,
        visible: true,
      },
      {
        layer: 'bottom',
        order: 2,
        asset: `paperdoll/bottom/${doll.bottomStyle}`,
        tint: doll.bottomColor,
        visible: true,
      },
      {
        layer: 'top',
        order: 3,
        asset: `paperdoll/top/${effectiveTop}`,
        tint: doll.topColor,
        accent: doll.accentColor,
        visible: true,
      },
      {
        layer: 'hair',
        order: 4,
        asset: `paperdoll/hair/${doll.hairStyle}`,
        tint: doll.hairColor,
        accent: doll.accentColor,
        visible: true,
      },
      {
        layer: 'headwear',
        order: 5,
        asset: doll.headwear !== 'none' ? `paperdoll/headwear/${doll.headwear}` : null,
        tint: doll.headwear === 'halo_crown' ? '#fde047' : doll.accentColor,
        visible: doll.headwear !== 'none',
      },
      {
        layer: 'weapon_and_front_fx',
        order: 6,
        asset: `paperdoll/weapon/${doll.weaponStyle}`,
        tint: doll.accentColor,
        frontOverlays: frontFx.map((fx) => `paperdoll/awakening/${fx}`),
        visible: true,
      },
    ],
  };
}

// ============================================================================
// Luminance-Preserving Semantic Tint Engine & LRU Cache (Node + Browser)
// ============================================================================

export function parseHexColor(hex) {
  if (typeof hex !== 'string' || !HEX_COLOR_RE.test(hex.trim())) {
    return { r: 128, g: 128, b: 128 };
  }
  const clean = hex.trim().slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

// Preserves original pixel Rec.709 luminance (ink lines stay dark, highlights stay luminous)
export function tintPixelLuminance(r, g, b, targetRgb, strength = 0.85) {
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  const s = Math.max(0, Math.min(1, Number(strength) || 0));

  // Protect deep comic ink outlines (<0.12 lum) and pure specular highlights (>0.94 lum)
  const inkGuard = lum < 0.12 ? lum / 0.12 : 1;
  const specGuard = lum > 0.94 ? (1 - lum) / 0.06 : 1;
  const eff = s * inkGuard * specGuard;

  // Piecewise luminance curve around midtone 0.5
  let tr;
  let tg;
  let tb;
  if (lum <= 0.5) {
    const k = lum * 2;
    tr = targetRgb.r * k;
    tg = targetRgb.g * k;
    tb = targetRgb.b * k;
  } else {
    const k = (lum - 0.5) * 2;
    tr = targetRgb.r + (255 - targetRgb.r) * k;
    tg = targetRgb.g + (255 - targetRgb.g) * k;
    tb = targetRgb.b + (255 - targetRgb.b) * k;
  }

  return [
    Math.max(0, Math.min(255, Math.round(r + (tr - r) * eff))),
    Math.max(0, Math.min(255, Math.round(g + (tg - g) * eff))),
    Math.max(0, Math.min(255, Math.round(b + (tb - b) * eff))),
  ];
}

export function applyLuminanceTintToBuffer(rgbaPixels, hexColor, strength = 0.85) {
  const out = new Uint8ClampedArray(rgbaPixels.length);
  const rgb = parseHexColor(hexColor);
  for (let i = 0; i < rgbaPixels.length; i += 4) {
    const a = rgbaPixels[i + 3];
    if (a === 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    const [nr, ng, nb] = tintPixelLuminance(rgbaPixels[i], rgbaPixels[i + 1], rgbaPixels[i + 2], rgb, strength);
    out[i] = nr;
    out[i + 1] = ng;
    out[i + 2] = nb;
    out[i + 3] = a;
  }
  return out;
}

export function createTintCache(maxEntries = 192) {
  const limit = Math.max(16, Math.floor(Number(maxEntries) || 192));
  const map = new Map();

  return {
    get size() {
      return map.size;
    },
    getKey(assetKey, hexColor, strength = 0.85) {
      return `${assetKey}|${String(hexColor || '').toLowerCase()}|${Math.round(Number(strength) * 100)}`;
    },
    getOrCompute(assetKey, hexColor, strength, computeFn) {
      const key = this.getKey(assetKey, hexColor, strength);
      if (map.has(key)) {
        const hit = map.get(key);
        map.delete(key);
        map.set(key, hit);
        return hit;
      }
      const value = computeFn(assetKey, hexColor, strength);
      if (map.size >= limit) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
      map.set(key, value);
      return value;
    },
    clear() {
      map.clear();
    },
  };
}

// ============================================================================
// Optional Canvas 2D Procedural Urban Silhouette Fallback (Wave 2 Helper)
// ============================================================================

export function drawPaperdollFallback(ctx, rawPaperdoll, options = {}) {
  if (!ctx || typeof ctx.save !== 'function') return false;
  const x = Number(options.x) || 0;
  const y = Number(options.y) || 0;
  const scale = Number(options.scale) || 1;
  const level = Number(options.level) || 1;
  const facing = options.facing === -1 ? -1 : 1;
  const composed = composePaperdollLayers(rawPaperdoll, level, options);
  const d = composed.paperdoll;

  ctx.save();
  ctx.translate(x, y);
  ctx.scale(facing * scale, scale);

  // Layer 0: Back Awakening (floor rune ring + holo wings)
  if (composed.awakening.includes('aura_ring_cyan') || composed.awakening.includes('aura_ring_gold')) {
    ctx.strokeStyle = composed.awakening.includes('aura_ring_gold') ? '#eab308' : '#00e5ff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(0, 2, 20, 8, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  if (composed.awakening.includes('holo_wings')) {
    ctx.fillStyle = d.accentColor;
    ctx.globalAlpha = 0.38;
    ctx.beginPath();
    ctx.moveTo(-4, -26);
    ctx.lineTo(-26, -42);
    ctx.lineTo(-18, -18);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(4, -26);
    ctx.lineTo(26, -42);
    ctx.lineTo(18, -18);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // Layer 2: Bottoms (modern urban trousers & boots/sneakers)
  ctx.fillStyle = d.bottomColor;
  ctx.fillRect(-7, -16, 6, 15);
  ctx.fillRect(1, -16, 6, 15);

  // Layer 3: Modern Top (suit / leather / trench / hoodie)
  ctx.fillStyle = d.topColor;
  ctx.fillRect(-9, -34, 18, 19);
  ctx.fillStyle = d.accentColor;
  ctx.fillRect(-2, -33, 4, 16);

  // Layer 1: Head / Skin
  ctx.fillStyle = d.skinTone;
  ctx.beginPath();
  ctx.arc(0, -42, 8, 0, Math.PI * 2);
  ctx.fill();

  // Layer 4: Hair
  ctx.fillStyle = d.hairColor;
  ctx.beginPath();
  ctx.arc(0, -44, 8.5, Math.PI, Math.PI * 2);
  ctx.fill();

  // Layer 5: Headwear
  if (d.headwear === 'fedora') {
    ctx.fillStyle = '#18181b';
    ctx.fillRect(-12, -50, 24, 3);
    ctx.fillRect(-7, -56, 14, 7);
    ctx.fillStyle = d.accentColor;
    ctx.fillRect(-7, -51, 14, 1.5);
  } else if (d.headwear === 'halo_crown') {
    ctx.strokeStyle = '#fde047';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(0, -55, 8, 2.5, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Layer 6: Magitech Weapon
  ctx.strokeStyle = d.accentColor;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(8, -24);
  ctx.lineTo(22, -38);
  ctx.stroke();

  ctx.restore();
  return true;
}
