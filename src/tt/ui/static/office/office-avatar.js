// Cohesive Hybrid Hand-Drawn 4-Phase Anime RPG Sprite Engine + Unified 5-Emotion Chair-Actors (v8)
// Zero external deps, zero bare window/document reads, zero Unicode So, graceful mock-ctx fallback.

import {
  drawRigCharacter,
  preloadRigAssets,
  onRigAssetsReady,
} from './office-rig.js';

export const SPECIAL_CHARACTERS = Object.freeze([
  Object.freeze({
    id: 'cloud',
    label: '克勞德',
    series: 'FF7',
    subtitle: 'SOLDIER 1st',
    preview: '/assets/office/sprites/special/cloud_down_idle.png',
  }),
  Object.freeze({
    id: 'tifa',
    label: 'Tifa',
    series: 'FF7',
    subtitle: 'Seventh Heaven',
    preview: '/assets/office/sprites/special/tifa_down_idle.png',
  }),
  Object.freeze({
    id: 'mj',
    label: '麥可傑克森',
    series: 'Pop',
    subtitle: 'King of Pop',
    preview: '/assets/office/sprites/special/mj_down_idle.png',
  }),
  Object.freeze({
    id: 'heisenberg',
    label: '海森堡',
    series: 'BB',
    subtitle: 'Chem Lead',
    preview: '/assets/office/sprites/special/heisenberg_down_idle.png',
  }),
  Object.freeze({
    id: 'saul',
    label: '索爾',
    series: 'BCS',
    subtitle: 'Better Call',
    preview: '/assets/office/sprites/special/saul_down_idle.png',
  }),
  Object.freeze({
    id: 'kurisu',
    label: '牧瀨紅莉棲',
    series: 'Steins;Gate',
    subtitle: 'Makise Kurisu',
    preview: '/assets/office/sprites/special/kurisu_down_idle.png',
  }),
  Object.freeze({
    id: 'kyouma',
    label: '鳳凰院凶真',
    series: 'Steins;Gate',
    subtitle: '岡部倫太郎',
    preview: '/assets/office/sprites/special/kyouma_down_idle.png',
  }),
  Object.freeze({
    id: 'gon',
    label: '小傑',
    series: 'Hunter×Hunter',
    subtitle: 'Gon Freecss',
    preview: '/assets/office/sprites/special/gon_down_idle.png',
    palette: Object.freeze({ hair: '#1d3324', top: '#2d9a4a', accent: '#e86a24', bottom: '#268440' }),
  }),
  Object.freeze({
    id: 'killua',
    label: '奇犽',
    series: 'Hunter×Hunter',
    subtitle: 'Killua Zoldyck',
    preview: '/assets/office/sprites/special/killua_down_idle.png',
    palette: Object.freeze({ hair: '#dfe6f2', top: '#f0f4fa', accent: '#273a6e', bottom: '#2c3445' }),
  }),
  Object.freeze({
    id: 'hisoka',
    label: '西索',
    series: 'Hunter×Hunter',
    subtitle: 'Hisoka Morow',
    preview: '/assets/office/sprites/special/hisoka_down_idle.png',
    palette: Object.freeze({ hair: '#d94638', top: '#f2ecdc', accent: '#2d4570', bottom: '#e5ddc8' }),
  }),
  Object.freeze({
    id: 'chrollo',
    label: '庫洛洛',
    series: 'Hunter×Hunter',
    subtitle: '幻影旅團團長',
    preview: '/assets/office/sprites/special/chrollo_down_idle.png',
    palette: Object.freeze({ hair: '#1f232c', top: '#24263a', accent: '#e8eef5', bottom: '#282c36' }),
  }),
  Object.freeze({
    id: 'eren',
    label: '艾連',
    series: 'Attack on Titan',
    subtitle: 'Eren Yeager',
    preview: '/assets/office/sprites/special/eren_down_idle.png',
    palette: Object.freeze({ hair: '#4a3529', top: '#b69166', accent: '#2d9b7e', bottom: '#e6e2d8' }),
  }),
  Object.freeze({
    id: 'mikasa',
    label: '米卡莎',
    series: 'Attack on Titan',
    subtitle: 'Mikasa Ackerman',
    preview: '/assets/office/sprites/special/mikasa_down_idle.png',
    palette: Object.freeze({ hair: '#232730', top: '#b69166', accent: '#b8262e', bottom: '#e6e2d8' }),
  }),
  Object.freeze({
    id: 'levi',
    label: '里維',
    series: 'Attack on Titan',
    subtitle: '兵長',
    preview: '/assets/office/sprites/special/levi_down_idle.png',
    palette: Object.freeze({ hair: '#1e2128', top: '#b69166', accent: '#f0f2f6', bottom: '#e6e2d8' }),
  }),
  Object.freeze({
    id: 'gojo',
    label: '五條悟',
    series: 'Jujutsu Kaisen',
    subtitle: 'Gojo Satoru',
    preview: '/assets/office/sprites/special/gojo_down_idle.png',
    palette: Object.freeze({ hair: '#edf1fa', top: '#1f2436', accent: '#14171f', bottom: '#1c2030' }),
  }),
  Object.freeze({
    id: 'yuji',
    label: '虎杖悠仁',
    series: 'Jujutsu Kaisen',
    subtitle: 'Yuji Itadori',
    preview: '/assets/office/sprites/special/yuji_down_idle.png',
    palette: Object.freeze({ hair: '#eb8d8c', top: '#20263a', accent: '#c9343c', bottom: '#1e2334' }),
  }),
  Object.freeze({
    id: 'bikini_fish',
    label: '比奇堡居民',
    series: 'SpongeBob',
    subtitle: 'Bikini Bottom',
    preview: '/assets/office/sprites/special/bikini_fish_down_idle.png',
    palette: Object.freeze({ hair: '#4a8576', top: '#6ea66c', accent: '#e3b84c', bottom: '#8c603a' }),
  }),
]);

export const VALID_CHARACTER_IDS = Object.freeze(SPECIAL_CHARACTERS.map((c) => c.id));
const SPECIAL_CHARACTERS_BY_ID = Object.freeze(
  Object.fromEntries(SPECIAL_CHARACTERS.map((c) => [c.id, c])),
);
const VALID_CHARACTER_ID_SET = new Set(VALID_CHARACTER_IDS);

export function getSpecialCharacter(id) {
  if (typeof id !== 'string') return null;
  const key = id.trim();
  return Object.prototype.hasOwnProperty.call(SPECIAL_CHARACTERS_BY_ID, key)
    ? SPECIAL_CHARACTERS_BY_ID[key]
    : null;
}

export const SPECIAL_SPRITE_POSES = Object.freeze([
  'down_idle',
  'down_walk_a',
  'down_walk_b',
  'up_idle',
  'up_walk_a',
  'up_walk_b',
  'right_idle',
  'right_walk_a',
  'right_walk_b',
  'work_right',
  'work_up',
  'work_down',
  'coffee_left',
]);

export const SKIN_TONES = Object.freeze([
  '#fce2ce',
  '#f5cca9',
  '#e5b085',
  '#cb8e62',
  '#a66c48',
]);

export const HAIR_STYLES = Object.freeze([
  'short',
  'part',
  'ponytail',
  'bun',
  'curly',
  'spiky',
  'bob',
  'buzz',
  'wavy',
  'side_swept',
]);

export const HAIR_COLORS = Object.freeze([
  '#1e1a18',
  '#3d291c',
  '#6e472b',
  '#a86d38',
  '#d6a656',
  '#8c3128',
  '#5c6678',
  '#2a4c7a',
]);

export const TOP_STYLES = Object.freeze([
  'hoodie',
  'shirt',
  'blazer',
  'sweater',
  'vest',
  'lab_coat',
]);

export const TOP_COLORS = Object.freeze([
  '#2b5ca8',
  '#c44133',
  '#267352',
  '#c7881a',
  '#5750a8',
  '#1e7c85',
  '#b55532',
  '#7c437f',
  '#3c4654',
  '#d9d4c7',
]);

export const PANTS_STYLES = Object.freeze([
  'slacks',
  'jeans',
  'chinos',
  'shorts',
]);

export const PANTS_COLORS = Object.freeze([
  '#263142',
  '#375a8c',
  '#363432',
  '#8c7355',
  '#4d443c',
  '#2b3d35',
]);

export const SHOE_STYLES = Object.freeze([
  'sneakers',
  'dress',
  'canvas',
  'slippers',
]);

export const SHOE_COLORS = Object.freeze([
  '#22201e',
  '#5e3b24',
  '#d8d3c8',
  '#b83a30',
  '#2c4d7a',
  '#4f5966',
]);

export const ACCESSORIES = Object.freeze([
  'none',
  'glasses',
  'round_glasses',
  'headphones',
  'cap',
  'beanie',
  'tie',
  'badge',
]);

export const BOSS_AVATAR_OPTIONS = Object.freeze({
  skinTones: SKIN_TONES,
  hairStyles: HAIR_STYLES,
  hairColors: HAIR_COLORS,
  topStyles: TOP_STYLES,
  topColors: TOP_COLORS,
  pantsStyles: PANTS_STYLES,
  pantsColors: PANTS_COLORS,
  shoeStyles: SHOE_STYLES,
  shoeColors: SHOE_COLORS,
  accessories: ACCESSORIES,
  specialCharacters: SPECIAL_CHARACTERS,
});

const VALID_HAIR_STYLES = new Set(HAIR_STYLES);
const VALID_TOP_STYLES = new Set(TOP_STYLES);
const VALID_PANTS_STYLES = new Set(PANTS_STYLES);
const VALID_SHOE_STYLES = new Set(SHOE_STYLES);
const VALID_ACCESSORIES = new Set(ACCESSORIES);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

const INK_COLOR = '#11151e';
const INK_SOFT = 'rgba(17, 21, 30, 0.72)';

const KEY_ALIASES = Object.freeze({
  skinTone: 'skinTone',
  skin_tone: 'skinTone',
  hairStyle: 'hairStyle',
  hair_style: 'hairStyle',
  hairColor: 'hairColor',
  hair_color: 'hairColor',
  topStyle: 'topStyle',
  top_style: 'topStyle',
  topColor: 'topColor',
  top_color: 'topColor',
  pantsStyle: 'pantsStyle',
  pants_style: 'pantsStyle',
  pantsColor: 'pantsColor',
  pants_color: 'pantsColor',
  shoeStyle: 'shoeStyle',
  shoe_style: 'shoeStyle',
  shoeColor: 'shoeColor',
  shoe_color: 'shoeColor',
  accessory: 'accessory',
  accentColor: 'accentColor',
  accent_color: 'accentColor',
  characterId: 'characterId',
  character_id: 'characterId',
});

const ROLE_PRESETS = Object.freeze({
  boss: Object.freeze({
    topStyle: 'blazer',
    topColor: '#243047',
    pantsStyle: 'slacks',
    pantsColor: '#222b3b',
    shoeStyle: 'dress',
    shoeColor: '#22201e',
    accessory: 'tie',
    accentColor: '#d9a426',
  }),
  courier: Object.freeze({
    topStyle: 'hoodie',
    topColor: '#c96228',
    pantsStyle: 'jeans',
    pantsColor: '#375a8c',
    shoeStyle: 'sneakers',
    shoeColor: '#22201e',
    accessory: 'cap',
    accentColor: '#e07a22',
  }),
  dispatcher: Object.freeze({
    topStyle: 'blazer',
    topColor: '#b45309',
    pantsStyle: 'slacks',
    pantsColor: '#263142',
    shoeStyle: 'dress',
    accessory: 'headphones',
    accentColor: '#f59e0b',
  }),
  commander: Object.freeze({
    topStyle: 'blazer',
    topColor: '#2b5ca8',
    pantsStyle: 'slacks',
    shoeStyle: 'dress',
    accessory: 'badge',
    accentColor: '#38bdf8',
  }),
  qa: Object.freeze({
    topStyle: 'lab_coat',
    topColor: '#d9d4c7',
    accessory: 'round_glasses',
    accentColor: '#267352',
  }),
  architect: Object.freeze({
    topStyle: 'sweater',
    pantsStyle: 'slacks',
    accessory: 'glasses',
    accentColor: '#c7881a',
  }),
  shipper: Object.freeze({
    topStyle: 'vest',
    shoeStyle: 'sneakers',
    accessory: 'headphones',
    accentColor: '#267352',
  }),
});

function fnv1a32(input) {
  const str = String(input ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function pickFrom(list, seed, salt) {
  const idx = fnv1a32(`${seed}|${salt}`) % list.length;
  return list[idx];
}

function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function validateAvatarPatch(patch) {
  const clean = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return clean;
  }

  for (const rawKey of Object.keys(patch)) {
    if (!Object.prototype.hasOwnProperty.call(KEY_ALIASES, rawKey)) continue;
    const key = KEY_ALIASES[rawKey];
    const val = patch[rawKey];
    if (key === 'characterId') {
      if (val === null || val === '') {
        clean.characterId = '';
      } else if (typeof val === 'string') {
        const trimmedChar = val.trim();
        if (trimmedChar === '') {
          clean.characterId = '';
        } else if (VALID_CHARACTER_ID_SET.has(trimmedChar)) {
          clean.characterId = trimmedChar;
        }
      }
      continue;
    }
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();

    if (
      key === 'skinTone' ||
      key === 'hairColor' ||
      key === 'topColor' ||
      key === 'pantsColor' ||
      key === 'shoeColor' ||
      key === 'accentColor'
    ) {
      const hex = normalizeHex(trimmed);
      if (hex) clean[key] = hex;
    } else if (key === 'hairStyle' && VALID_HAIR_STYLES.has(trimmed)) {
      clean.hairStyle = trimmed;
    } else if (key === 'topStyle' && VALID_TOP_STYLES.has(trimmed)) {
      clean.topStyle = trimmed;
    } else if (key === 'pantsStyle' && VALID_PANTS_STYLES.has(trimmed)) {
      clean.pantsStyle = trimmed;
    } else if (key === 'shoeStyle' && VALID_SHOE_STYLES.has(trimmed)) {
      clean.shoeStyle = trimmed;
    } else if (key === 'accessory' && VALID_ACCESSORIES.has(trimmed)) {
      clean.accessory = trimmed;
    }
  }

  return clean;
}

export function composeAvatar(seedKey, options = {}) {
  const seed = String(seedKey ?? 'default').trim() || 'default';
  const opts = options && typeof options === 'object' ? options : {};
  const role = typeof opts.role === 'string' && opts.role.trim() ? opts.role.trim() : 'dev';

  const base = {
    seedKey: seed,
    role,
    skinTone: pickFrom(SKIN_TONES, seed, 'skin'),
    hairStyle: pickFrom(HAIR_STYLES, seed, 'hairStyle'),
    hairColor: pickFrom(HAIR_COLORS, seed, 'hairColor'),
    topStyle: pickFrom(TOP_STYLES, seed, 'topStyle'),
    topColor: pickFrom(TOP_COLORS, seed, 'topColor'),
    pantsStyle: pickFrom(PANTS_STYLES, seed, 'pantsStyle'),
    pantsColor: pickFrom(PANTS_COLORS, seed, 'pantsColor'),
    shoeStyle: pickFrom(SHOE_STYLES, seed, 'shoeStyle'),
    shoeColor: pickFrom(SHOE_COLORS, seed, 'shoeColor'),
    accessory: pickFrom(ACCESSORIES, seed, 'accessory'),
    accentColor: pickFrom(TOP_COLORS, seed, 'accent'),
    characterId: '',
  };

  const preset = Object.prototype.hasOwnProperty.call(ROLE_PRESETS, role) ? ROLE_PRESETS[role] : null;
  if (preset) {
    Object.assign(base, preset);
  }

  const validAccent = normalizeHex(opts.accentColor);
  if (validAccent) {
    base.accentColor = validAccent;
  }

  if (typeof opts.characterId === 'string' && VALID_CHARACTER_ID_SET.has(opts.characterId.trim())) {
    base.characterId = opts.characterId.trim();
  }

  const overrides = validateAvatarPatch(opts.overrides);
  Object.assign(base, overrides);

  return base;
}

function adjustHex(hex, delta) {
  const clean = normalizeHex(hex) || '#808080';
  const r = Math.max(0, Math.min(255, parseInt(clean.slice(1, 3), 16) + delta));
  const g = Math.max(0, Math.min(255, parseInt(clean.slice(3, 5), 16) + delta));
  const b = Math.max(0, Math.min(255, parseInt(clean.slice(5, 7), 16) + delta));
  const toHex = (n) => n.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function mixHex(hexA, hexB, t) {
  const a = normalizeHex(hexA) || '#808080';
  const b = normalizeHex(hexB) || '#ffffff';
  const clamped = Math.max(0, Math.min(1, Number(t) || 0));
  const r = Math.round(parseInt(a.slice(1, 3), 16) * (1 - clamped) + parseInt(b.slice(1, 3), 16) * clamped);
  const g = Math.round(parseInt(a.slice(3, 5), 16) * (1 - clamped) + parseInt(b.slice(3, 5), 16) * clamped);
  const bl = Math.round(parseInt(a.slice(5, 7), 16) * (1 - clamped) + parseInt(b.slice(5, 7), 16) * clamped);
  const toHex = (n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(bl)}`;
}

function resolveAmbientTint(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const hex = normalizeHex(raw);
    return hex ? { color: hex, strength: 0.14 } : null;
  }
  if (typeof raw === 'object') {
    const hex = normalizeHex(raw.color);
    if (!hex) return null;
    const strength = Number.isFinite(raw.strength) ? Math.max(0, Math.min(0.32, Number(raw.strength))) : 0.14;
    return { color: hex, strength };
  }
  return null;
}

function tintColor(hex, ambientTint, scale = 1.0) {
  const clean = normalizeHex(hex);
  if (!clean || !ambientTint) return hex;
  return mixHex(clean, ambientTint.color, ambientTint.strength * scale);
}

function normalizePose(rawPose) {
  const p = String(rawPose || 'idle').trim();
  if (p === 'work' || p === 'sit_idle') return 'sit_type';
  if (p === 'carry') return 'carry_doc';
  return p || 'idle';
}

// ============================================================================
// Hand-Painted 2.5D RPG Sprite Engine & 5-Zone Luminance-Preserving Cache (v6)
// ============================================================================

export const SPRITE_POSE_NAMES = Object.freeze([
  'down_idle',
  'down_walk_a',
  'down_walk_b',
  'up_idle',
  'up_walk_a',
  'up_walk_b',
  'right_idle',
  'right_walk_a',
  'right_walk_b',
  'work_right',
  'work_up',
  'work_down',
  'coffee_left',
  'tv_sofa',
  'nap_sleep',
  'smoke_stand',
  'boss_front',
  'boss_up_idle',
  'boss_right_idle',
  'boss_down_walk_a',
  'boss_down_walk_b',
  'boss_up_walk_a',
  'boss_up_walk_b',
  'boss_right_walk_a',
  'boss_right_walk_b',
  'courier_right',
  'courier_down',
  'courier_up',
  'courier_dropoff',
  'var_wavy',
  'var_ponytail',
  'var_curly_hp',
  'var_bun_gl',
  'var_hoodie_beanie',
  'var_labcoat',
]);

export const OFFICE_SPRITE_MANIFEST = Object.freeze(
  Object.fromEntries(
    SPRITE_POSE_NAMES.map((name) => [
      name,
      Object.freeze({
        base: `/assets/office/sprites/${name}.png`,
        zone: `/assets/office/sprites/${name}_z.png`,
      }),
    ]),
  ),
);

// Reference baseline luminances of the 5 semantic recoloring zones in *_z.png (v7 cute 1:2.4 chibis)
// (zone 0 = untouched outlines, eyes, white document stacks, mug, controller, cigarette).
const SPRITE_ZONE_REFS = Object.freeze({
  skin: Object.freeze({ zone: 50, refLum: 214.0 }),
  hair: Object.freeze({ zone: 100, refLum: 186.0 }),
  top: Object.freeze({ zone: 150, refLum: 224.0 }),
  pants: Object.freeze({ zone: 200, refLum: 118.0 }),
  shoes: Object.freeze({ zone: 250, refLum: 114.0 }),
});

const RECOLOR_CACHE_LIMIT = 420;
const spriteBankState = {
  started: false,
  specialStarted: false,
  entries: Object.create(null),        // poseName -> { baseImg, zoneImg, raw: null | { w, h, baseData, zoneData } }
  specialEntries: Object.create(null), // `${cid}_${pose}` -> { img, ready }
  recolorCache: new Map(),             // cacheKey -> offscreenCanvas
  listeners: new Set(),
  loadedPoses: 0,
  loadedSpecial: 0,
};

function parseHexRgbTuple(hex, fallback) {
  const clean = normalizeHex(hex) || fallback;
  return [
    parseInt(clean.slice(1, 3), 16),
    parseInt(clean.slice(3, 5), 16),
    parseInt(clean.slice(5, 7), 16),
  ];
}

function createScratchCanvas(w, h, ctx = null) {
  if (typeof globalThis !== 'undefined' && typeof globalThis.OffscreenCanvas === 'function') {
    try {
      return new globalThis.OffscreenCanvas(w, h);
    } catch {
      // Fall through to ownerDocument canvas
    }
  }
  const ownerDoc = ctx && ctx.canvas && ctx.canvas.ownerDocument;
  if (ownerDoc && typeof ownerDoc.createElement === 'function') {
    const c = ownerDoc.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

function isImageReady(img) {
  if (!img || typeof img !== 'object') return false;
  if ('complete' in img && !img.complete) return false;
  const w = Number(img.naturalWidth ?? img.width ?? 0);
  const h = Number(img.naturalHeight ?? img.height ?? 0);
  return w > 0 && h > 0;
}

function notifySpriteLoaded() {
  for (const fn of spriteBankState.listeners) {
    try {
      fn(spriteBankState.loadedPoses, SPRITE_POSE_NAMES.length);
    } catch {
      // Listener errors must never break rendering
    }
  }
}

export function preloadSpecialCharacterSprites(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.onLoad === 'function') {
    spriteBankState.listeners.add(opts.onLoad);
  }
  const totalSpecial = VALID_CHARACTER_IDS.length * SPECIAL_SPRITE_POSES.length;
  if (typeof globalThis === 'undefined' || typeof globalThis.Image !== 'function') {
    return { supported: false, total: totalSpecial, loaded: 0 };
  }
  if (spriteBankState.specialStarted) {
    return { supported: true, total: totalSpecial, loaded: spriteBankState.loadedSpecial };
  }
  spriteBankState.specialStarted = true;

  for (let ci = 0; ci < VALID_CHARACTER_IDS.length; ci += 1) {
    const cid = VALID_CHARACTER_IDS[ci];
    for (let pi = 0; pi < SPECIAL_SPRITE_POSES.length; pi += 1) {
      const poseKey = SPECIAL_SPRITE_POSES[pi];
      const key = `${cid}_${poseKey}`;
      const entry = { img: null, ready: false, counted: false };
      spriteBankState.specialEntries[key] = entry;

      try {
        const img = new globalThis.Image();
        img.decoding = 'async';
        img.onload = () => {
          entry.ready = true;
          if (!entry.counted) {
            entry.counted = true;
            spriteBankState.loadedSpecial += 1;
            notifySpriteLoaded();
          }
        };
        img.onerror = () => {
          entry.img = null;
        };
        img.src = `/assets/office/sprites/special/${key}.png`;
        entry.img = img;
      } catch {
        entry.img = null;
      }
    }
  }

  return { supported: true, total: totalSpecial, loaded: spriteBankState.loadedSpecial };
}

export function preloadAvatarSprites(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.onLoad === 'function') {
    spriteBankState.listeners.add(opts.onLoad);
  }
  if (typeof globalThis === 'undefined' || typeof globalThis.Image !== 'function') {
    return { supported: false, total: SPRITE_POSE_NAMES.length, loaded: 0 };
  }
  // Also preload every special character sheet, the Chair-Actors and the empty chair props
  preloadSpecialCharacterSprites();
  preloadRigAssets();
  if (spriteBankState.started) {
    return { supported: true, total: SPRITE_POSE_NAMES.length, loaded: spriteBankState.loadedPoses };
  }
  spriteBankState.started = true;

  for (let i = 0; i < SPRITE_POSE_NAMES.length; i += 1) {
    const name = SPRITE_POSE_NAMES[i];
    const urls = OFFICE_SPRITE_MANIFEST[name];
    const entry = {
      baseImg: null,
      zoneImg: null,
      baseReady: false,
      zoneReady: false,
      counted: false,
      raw: null,
    };
    spriteBankState.entries[name] = entry;

    const markReady = () => {
      if (entry.baseReady && entry.zoneReady && !entry.counted) {
        entry.counted = true;
        spriteBankState.loadedPoses += 1;
        notifySpriteLoaded();
      }
    };

    try {
      const bImg = new globalThis.Image();
      bImg.decoding = 'async';
      bImg.onload = () => {
        entry.baseReady = true;
        markReady();
      };
      bImg.onerror = () => {
        entry.baseImg = null;
      };
      bImg.src = urls.base;
      entry.baseImg = bImg;

      const zImg = new globalThis.Image();
      zImg.decoding = 'async';
      zImg.onload = () => {
        entry.zoneReady = true;
        markReady();
      };
      zImg.onerror = () => {
        entry.zoneImg = null;
      };
      zImg.src = urls.zone;
      entry.zoneImg = zImg;
    } catch {
      entry.baseImg = null;
      entry.zoneImg = null;
    }
  }

  return { supported: true, total: SPRITE_POSE_NAMES.length, loaded: spriteBankState.loadedPoses };
}

export function onAvatarSpritesReady(listener) {
  if (typeof listener !== 'function') return () => {};
  spriteBankState.listeners.add(listener);
  const offRig = onRigAssetsReady(listener);
  return () => {
    spriteBankState.listeners.delete(listener);
    offRig();
  };
}

export function recolorPosePixels(baseRgba, zoneRgba, avatar) {
  const len = baseRgba.length;
  const out = new Uint8ClampedArray(len);
  const skinRgb = parseHexRgbTuple(avatar?.skinTone, '#f5cca9');
  const hairRgb = parseHexRgbTuple(avatar?.hairColor, '#3d291c');
  const topRgb = parseHexRgbTuple(avatar?.topColor, '#2b5ca8');
  const pantsRgb = parseHexRgbTuple(avatar?.pantsColor, '#263142');
  const shoeRgb = parseHexRgbTuple(avatar?.shoeColor, '#22201e');

  for (let i = 0; i < len; i += 4) {
    const r = baseRgba[i];
    const g = baseRgba[i + 1];
    const b = baseRgba[i + 2];
    const a = baseRgba[i + 3];
    if (a < 10) {
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
      continue;
    }

    const z = zoneRgba[i];
    let targetRgb = null;
    let refLum = 0;
    if (z >= 35 && z <= 65) {
      targetRgb = skinRgb;
      refLum = SPRITE_ZONE_REFS.skin.refLum;
    } else if (z >= 85 && z <= 115) {
      targetRgb = hairRgb;
      refLum = SPRITE_ZONE_REFS.hair.refLum;
    } else if (z >= 135 && z <= 165) {
      targetRgb = topRgb;
      refLum = SPRITE_ZONE_REFS.top.refLum;
    } else if (z >= 185 && z <= 215) {
      targetRgb = pantsRgb;
      refLum = SPRITE_ZONE_REFS.pants.refLum;
    } else if (z >= 235 && z <= 255) {
      targetRgb = shoeRgb;
      refLum = SPRITE_ZONE_REFS.shoes.refLum;
    }

    if (!targetRgb) {
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = a;
      continue;
    }

    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    let shade = lum / refLum;
    if (shade < 0.38) shade = 0.38;
    else if (shade > 1.32) shade = 1.32;

    if (shade > 1.0) {
      const k = (shade - 1.0) * 0.55;
      out[i] = Math.min(255, Math.round(targetRgb[0] + (255 - targetRgb[0]) * k));
      out[i + 1] = Math.min(255, Math.round(targetRgb[1] + (255 - targetRgb[1]) * k));
      out[i + 2] = Math.min(255, Math.round(targetRgb[2] + (255 - targetRgb[2]) * k));
    } else {
      out[i] = Math.round(targetRgb[0] * shade);
      out[i + 1] = Math.round(targetRgb[1] * shade);
      out[i + 2] = Math.round(targetRgb[2] * shade);
    }
    out[i + 3] = a;
  }
  return out;
}

function selectFrontVariantPose(av, isBoss) {
  if (av.topStyle === 'lab_coat') return 'var_labcoat';
  if (av.topStyle === 'hoodie' || av.accessory === 'beanie') return 'var_hoodie_beanie';
  if (av.hairStyle === 'wavy' || av.hairStyle === 'bob') return 'var_wavy';
  if (av.hairStyle === 'ponytail') return 'var_ponytail';
  if (av.hairStyle === 'curly' || av.accessory === 'headphones') return 'var_curly_hp';
  if (av.hairStyle === 'bun') return 'var_bun_gl';
  if (isBoss || av.topStyle === 'blazer' || av.accessory === 'tie') return 'boss_front';
  return 'down_idle';
}

const CHIBI_SCALE = 0.735;
const CHIBI_SEAT_SCALE = 0.825;
const CHIBI_SPECIAL_SEAT_SCALE = 0.825;
// Special stand / walk sheets are padded 128x136 canvases (body ~120.5px tall, ~4px transparent under the feet), while
// regular sheets are tightly cropped 136px bodies: 0.735 * 136 / 120.5 = 0.83 keeps both at ~100px world height.
export const CHIBI_SPECIAL_STAND_SCALE = 0.83;
export const SPECIAL_STAND_BOTTOM_PAD_PX = 4;
const CHIBI_NAP_SCALE = 0.94;
const CHAIR_RIG_SCALE_RATIO = 1.24;

// Default Boss (role boss, no special character) keeps one face in every direction: boss_front is the front idle and
// each other stand / walk frame has its own boss_* sheet (left mirrors right). fallbackPoseName is the shared staff
// sheet the same frame used before, drawn only when a boss_* sheet failed to load.
function selectBossStandWalkPose(dir, suffix, flipX) {
  const staffPose = `${dir}_${suffix}`;
  if (staffPose === 'down_idle') return { poseName: 'boss_front', flipX: false, spriteScale: CHIBI_SCALE };
  return { poseName: `boss_${staffPose}`, fallbackPoseName: staffPose, flipX, spriteScale: CHIBI_SCALE };
}

export const STRIDE_STEP_PX = 10.5;
export const BOSS_STRIDE_STEP_PX = 44;
const STRIDE_PHASES = Object.freeze(['walk_a', 'idle', 'walk_b', 'idle']);

export function computeWalkStridePhase(walkDistPx = 0, isWalking = true, strideStepPx = STRIDE_STEP_PX) {
  if (!isWalking) return 'idle';
  const dist = Math.max(0, Number(walkDistPx) || 0);
  const stepPx = Number(strideStepPx) > 0 ? Number(strideStepPx) : STRIDE_STEP_PX;
  return STRIDE_PHASES[Math.floor(dist / stepPx) % 4];
}

function resolveStrideSuffix(opts = {}) {
  if (Number.isFinite(opts.walkDistPx)) {
    const stepPx = Number(opts.strideStepPx) > 0
      ? Number(opts.strideStepPx)
      : (opts.isBoss ? BOSS_STRIDE_STEP_PX : STRIDE_STEP_PX);
    return computeWalkStridePhase(opts.walkDistPx, true, stepPx);
  }
  const idx = Math.max(0, Math.floor(Number(opts.step ?? opts.frame) || 0)) % 4;
  return STRIDE_PHASES[idx];
}

export function selectSpecialSpritePose(characterId, opts = {}) {
  const cid = typeof characterId === 'string' && VALID_CHARACTER_ID_SET.has(characterId.trim())
    ? characterId.trim()
    : '';
  if (!cid) return null;
  const facing =
    opts.facing === 'up' || opts.facing === 'left' || opts.facing === 'right'
      ? opts.facing
      : 'down';
  const pose = normalizePose(opts.pose);

  if (pose === 'nap') {
    return { cid, poseKey: 'down_idle', flipX: false, rotateNap: false, verticalNap: true, spriteScale: 0.70 };
  }
  if (pose === 'boss_desk') {
    return { cid, poseKey: 'work_down', flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_SEAT_SCALE };
  }
  if (pose === 'coffee') {
    return { cid, poseKey: 'coffee_left', flipX: facing === 'right', rotateNap: false, spriteScale: CHIBI_SPECIAL_SEAT_SCALE };
  }
  if (pose === 'tv') {
    return { cid, poseKey: 'work_up', flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_SEAT_SCALE };
  }
  if (pose === 'smoke') {
    if (facing === 'up') {
      return { cid, poseKey: 'up_idle', flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
    }
    if (facing === 'left' || facing === 'right') {
      return { cid, poseKey: 'right_idle', flipX: facing === 'left', rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
    }
    return { cid, poseKey: 'down_idle', flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
  }
  if (pose === 'sit_type') {
    if (facing === 'up') {
      return { cid, poseKey: 'work_up', flipX: false, rotateNap: false, spriteScale: CHIBI_SCALE };
    }
    if (facing === 'left') {
      return { cid, poseKey: 'work_right', flipX: true, rotateNap: false, spriteScale: CHIBI_SCALE };
    }
    if (facing === 'right') {
      return { cid, poseKey: 'work_right', flipX: false, rotateNap: false, spriteScale: CHIBI_SCALE };
    }
    return { cid, poseKey: 'work_down', flipX: false, rotateNap: false, spriteScale: CHIBI_SCALE };
  }
  if (pose === 'walk' || pose === 'carry_doc') {
    // Cohesive 4-phase distance-driven anime RPG stride: walk_a -> idle -> walk_b -> idle!
    const suffix = resolveStrideSuffix(opts);
    if (facing === 'up') {
      return { cid, poseKey: `up_${suffix}`, flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
    }
    if (facing === 'down') {
      return { cid, poseKey: `down_${suffix}`, flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
    }
    return { cid, poseKey: `right_${suffix}`, flipX: facing === 'left', rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
  }
  if (facing === 'up') {
    return { cid, poseKey: 'up_idle', flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
  }
  if (facing === 'left' || facing === 'right') {
    return { cid, poseKey: 'right_idle', flipX: facing === 'left', rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
  }
  return { cid, poseKey: 'down_idle', flipX: false, rotateNap: false, spriteScale: CHIBI_SPECIAL_STAND_SCALE, bottomPad: SPECIAL_STAND_BOTTOM_PAD_PX };
}

export function selectSpritePose(avatar, opts = {}) {
  const av = avatar && typeof avatar === 'object' ? avatar : composeAvatar('default');
  const facing =
    opts.facing === 'up' || opts.facing === 'left' || opts.facing === 'right'
      ? opts.facing
      : 'down';
  const pose = normalizePose(opts.pose);
  const isBoss = opts.isBoss !== undefined ? Boolean(opts.isBoss) : av.role === 'boss';
  const isDefaultBoss = isBoss
    && !(typeof av.characterId === 'string' && VALID_CHARACTER_ID_SET.has(av.characterId.trim()));
  const dir = facing === 'up' || facing === 'down' ? facing : 'right';
  const isCourier = av.role === 'courier';
  const carrying = opts.carrying !== undefined
    ? Boolean(opts.carrying)
    : (pose === 'carry_doc' || pose === 'dropoff' || pose === 'mailroom');

  // 1. Dedicated interactive poses (calibrated 1.35x chibi proportions matching 2240x1472 penthouse furniture!)
  if (pose === 'nap') {
    return { poseName: 'nap_sleep', flipX: false, spriteScale: CHIBI_NAP_SCALE };
  }
  if (pose === 'smoke') {
    return { poseName: 'smoke_stand', flipX: facing === 'right', spriteScale: CHIBI_SCALE };
  }
  if (pose === 'tv') {
    return { poseName: 'tv_sofa', flipX: false, spriteScale: CHIBI_SEAT_SCALE };
  }
  if (pose === 'coffee') {
    return { poseName: 'coffee_left', flipX: facing === 'right', spriteScale: CHIBI_SEAT_SCALE };
  }
  if (pose === 'dropoff') {
    return { poseName: 'courier_dropoff', flipX: facing === 'left', spriteScale: CHIBI_SCALE };
  }
  if (pose === 'carry_doc') {
    if (facing === 'up') {
      return { poseName: 'courier_up', flipX: false, spriteScale: CHIBI_SCALE };
    }
    if (facing === 'down') {
      return { poseName: 'courier_down', flipX: false, spriteScale: CHIBI_SCALE };
    }
    return { poseName: 'courier_right', flipX: facing === 'left', spriteScale: CHIBI_SCALE };
  }
  if (pose === 'mailroom') {
    return { poseName: carrying ? 'courier_down' : 'down_idle', flipX: false, spriteScale: CHIBI_SCALE };
  }
  if (pose === 'boss_desk') {
    return { poseName: 'work_down', flipX: false, spriteScale: CHIBI_SEAT_SCALE };
  }
  if (pose === 'sit_type') {
    if (facing === 'up') {
      return { poseName: 'work_up', flipX: false, spriteScale: CHIBI_SEAT_SCALE };
    }
    if (facing === 'left') {
      return { poseName: 'work_right', flipX: true, spriteScale: CHIBI_SEAT_SCALE };
    }
    if (facing === 'right') {
      return { poseName: 'work_right', flipX: false, spriteScale: CHIBI_SEAT_SCALE };
    }
    return { poseName: 'work_down', flipX: false, spriteScale: CHIBI_SEAT_SCALE };
  }

  // 2. Cohesive 4-phase distance-driven anime RPG walk cycle (walk_a -> idle -> walk_b -> idle!)
  if (pose === 'walk') {
    const suffix = resolveStrideSuffix(opts);
    if (isDefaultBoss) return selectBossStandWalkPose(dir, suffix, facing === 'left');
    if (facing === 'up') {
      return { poseName: `up_${suffix}`, flipX: false, spriteScale: CHIBI_SCALE };
    }
    if (facing === 'down') {
      return { poseName: `down_${suffix}`, flipX: false, spriteScale: CHIBI_SCALE };
    }
    return { poseName: `right_${suffix}`, flipX: facing === 'left', spriteScale: CHIBI_SCALE };
  }

  // 3. Standing / idle / watercooler / alert / celebrate (idle couriers are empty-handed!)
  if (isDefaultBoss) return selectBossStandWalkPose(dir, 'idle', facing === 'left');
  const showCourierStack = isCourier && carrying;
  if (facing === 'up') {
    return { poseName: showCourierStack ? 'courier_up' : 'up_idle', flipX: false, spriteScale: CHIBI_SCALE };
  }
  if (facing === 'left' || facing === 'right') {
    return {
      poseName: showCourierStack ? 'courier_right' : 'right_idle',
      flipX: facing === 'left',
      spriteScale: CHIBI_SCALE,
    };
  }
  if (showCourierStack) {
    return { poseName: 'courier_down', flipX: false, spriteScale: CHIBI_SCALE };
  }
  return { poseName: selectFrontVariantPose(av, isBoss), flipX: false, spriteScale: CHIBI_SCALE };
}

function getOrExtractPoseRaw(poseName, ctx) {
  const entry = spriteBankState.entries[poseName];
  if (!entry) return null;
  if (entry.raw) return entry.raw;
  if (!isImageReady(entry.baseImg) || !isImageReady(entry.zoneImg)) return null;

  const w = Number(entry.baseImg.naturalWidth || entry.baseImg.width || 0);
  const h = Number(entry.baseImg.naturalHeight || entry.baseImg.height || 0);
  if (w <= 0 || h <= 0) return null;

  const sc = createScratchCanvas(w, h, ctx);
  if (!sc) return null;
  const sctx = sc.getContext && sc.getContext('2d', { willReadFrequently: true });
  if (!sctx || typeof sctx.drawImage !== 'function' || typeof sctx.getImageData !== 'function') return null;

  try {
    sctx.clearRect(0, 0, w, h);
    sctx.drawImage(entry.baseImg, 0, 0, w, h);
    const baseData = sctx.getImageData(0, 0, w, h).data;

    sctx.clearRect(0, 0, w, h);
    sctx.drawImage(entry.zoneImg, 0, 0, w, h);
    const zoneData = sctx.getImageData(0, 0, w, h).data;

    entry.raw = { w, h, baseData, zoneData };
    return entry.raw;
  } catch {
    return null;
  }
}

// True once either image of the pair failed to load (onerror nulls it); a pair that is still loading is not broken
function isSpritePoseBroken(poseName) {
  const entry = spriteBankState.entries[poseName];
  return Boolean(entry) && (entry.baseImg === null || entry.zoneImg === null);
}

function getRecoloredSpriteCanvas(poseName, av, ctx) {
  const raw = getOrExtractPoseRaw(poseName, ctx);
  if (!raw) return null;

  const key = `${poseName}|${av.skinTone}|${av.hairColor}|${av.topColor}|${av.pantsColor}|${av.shoeColor}`;
  const cached = spriteBankState.recolorCache.get(key);
  if (cached) return cached;

  const outCanvas = createScratchCanvas(raw.w, raw.h, ctx);
  if (!outCanvas) return null;
  const octx = outCanvas.getContext && outCanvas.getContext('2d');
  if (!octx || typeof octx.createImageData !== 'function' || typeof octx.putImageData !== 'function') return null;

  const pixels = recolorPosePixels(raw.baseData, raw.zoneData, av);
  const imgData = octx.createImageData(raw.w, raw.h);
  imgData.data.set(pixels);
  octx.putImageData(imgData, 0, 0);

  if (spriteBankState.recolorCache.size >= RECOLOR_CACHE_LIMIT) {
    const oldestKey = spriteBankState.recolorCache.keys().next().value;
    spriteBankState.recolorCache.delete(oldestKey);
  }
  spriteBankState.recolorCache.set(key, outCanvas);
  return outCanvas;
}

function getSpecialCharacterSpriteImage(cid, poseKey) {
  if (!spriteBankState.specialStarted) {
    preloadSpecialCharacterSprites();
  }
  const key = `${cid}_${poseKey}`;
  const entry = spriteBankState.specialEntries[key];
  if (entry && isImageReady(entry.img)) return entry.img;
  // Fallback to character's down_idle if specific pose is still loading
  const fb = spriteBankState.specialEntries[`${cid}_down_idle`];
  if (fb && isImageReady(fb.img)) return fb.img;
  return null;
}

function tryDrawHandPaintedSprite(ctx, wx, wy, av, opts) {
  if (typeof ctx.drawImage !== 'function') return false;
  if (typeof globalThis === 'undefined' || typeof globalThis.Image !== 'function') return false;
  if (!spriteBankState.started) {
    preloadAvatarSprites();
  }

  const facing =
    opts.facing === 'up' || opts.facing === 'left' || opts.facing === 'right'
      ? opts.facing
      : 'down';
  const pose = normalizePose(opts.pose);
  const frame = Math.max(0, Math.floor(Number(opts.frame) || 0));
  const tSec = Number.isFinite(opts.timeSec) ? Number(opts.timeSec) : frame * 0.1;
  const isWalking = pose === 'walk' || pose === 'carry_doc';
  const isBoss = opts.isBoss !== undefined ? Boolean(opts.isBoss) : av.role === 'boss';
  const strideStepPx = Number(opts.strideStepPx) > 0
    ? Number(opts.strideStepPx)
    : (isBoss ? BOSS_STRIDE_STEP_PX : STRIDE_STEP_PX);
  const hasWalkDist = Number.isFinite(opts.walkDistPx);
  const walkDistPx = hasWalkDist ? Math.max(0, Number(opts.walkDistPx)) : tSec * (isBoss ? 220 : 78);
  const strideArgs = hasWalkDist
    ? { walkDistPx, strideStepPx, isBoss }
    : { step: Math.max(0, Math.floor(tSec * (isBoss ? 5.0 : 7.5))) };
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1.0;
  const screenGlow = normalizeHex(opts.screenGlow);
  const ambient = resolveAmbientTint(opts.ambientTint);
  const bundleKind = typeof opts.bundleKind === 'string' ? opts.bundleKind : 'normal';
  const docColor = normalizeHex(opts.docColor) || av.accentColor || '#38bdf8';

  const charId = typeof av.characterId === 'string' && VALID_CHARACTER_ID_SET.has(av.characterId.trim())
    ? av.characterId.trim()
    : '';

  let spriteCanvas = null;
  let drawnPose = '';
  let flipX = false;
  let spriteScale = CHIBI_SCALE;
  let rotateNap = false;
  let verticalNap = false;
  let bottomPad = 0;

  if (charId) {
    // Full-color special character fast-path (ZERO destructive 5-zone recolor overwrite!)
    const spSel = selectSpecialSpritePose(charId, { facing, pose, ...strideArgs });
    if (spSel) {
      spriteCanvas = getSpecialCharacterSpriteImage(spSel.cid, spSel.poseKey);
      drawnPose = `${spSel.cid}_${spSel.poseKey}`;
      flipX = spSel.flipX;
      spriteScale = spSel.spriteScale;
      rotateNap = Boolean(spSel.rotateNap);
      verticalNap = Boolean(spSel.verticalNap);
      bottomPad = Number(spSel.bottomPad) || 0;
    }
  } else {
    const sel = selectSpritePose(av, { facing, pose, ...strideArgs, isBoss, carrying: opts.carrying });
    drawnPose = sel.fallbackPoseName && isSpritePoseBroken(sel.poseName) ? sel.fallbackPoseName : sel.poseName;
    spriteCanvas = getRecoloredSpriteCanvas(drawnPose, av, ctx);
    flipX = sel.flipX;
    spriteScale = sel.spriteScale;
    rotateNap = pose === 'nap';
  }

  if (!spriteCanvas) return false;

  const srcW = Number(spriteCanvas.naturalWidth ?? spriteCanvas.width ?? 0);
  const srcH = Number(spriteCanvas.naturalHeight ?? spriteCanvas.height ?? 0);
  if (srcW <= 0 || srcH <= 0) return false;
  if (opts.drawTrace) Object.assign(opts.drawTrace, { layer: 'sprite', stem: drawnPose, flipX });

  const dw = Math.max(8, Math.round(srcW * spriteScale * scale));
  const dh = Math.max(8, Math.round(srcH * spriteScale * scale));

  // Distance-synchronized organic foot-lift bounce & ultra-subtle lean (ZERO ice-skating!)
  const isTypingSeat = pose === 'sit_type' || pose === 'boss_desk';
  const walkPhaseRad = (walkDistPx * Math.PI) / (strideStepPx * 2);
  const bobY = isWalking
    ? -Math.abs(Math.sin(walkPhaseRad)) * 2.0 * scale
    : pose === 'celebrate'
      ? -Math.abs(Math.sin(tSec * Math.PI * 3.0)) * 4.2 * scale
      : isTypingSeat
        ? Math.sin(tSec * Math.PI * 6.5) * 0.65 * scale
        : pose === 'idle' || pose === 'smoke' || pose === 'coffee' || pose === 'tv' || pose === 'watercooler'
          ? Math.sin(tSec * Math.PI * 1.4) * 0.45 * scale
          : 0;
  const tiltRad = isWalking ? Math.sin(walkPhaseRad) * 0.018 : 0;

  // Sofa cushion seat offset: tuck waist behind v2_sofa_backrest (y=958..1034) while shoulders & head rise cleanly above!
  const tvSeatYOffset = pose === 'tv' ? 40 * scale : 0;
  // Push padded special stand / walk sheets down by their transparent bottom rows so the feet sit on the ground shadow.
  const footPadY = bottomPad * spriteScale * scale;
  const drawBottomY = wy + bobY + tvSeatYOffset + footPadY;

  const hasSave = typeof ctx.save === 'function' && typeof ctx.restore === 'function';
  if (hasSave) ctx.save();
  if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';

  // 1. Soft grounded contact shadow & subtle golden Boss aura ring (height-normalized so padded 128x136 special sheets never oversize shadow!)
  const bodyW = Math.min(dw, dh * 0.52);
  if (pose !== 'nap' && typeof ctx.beginPath === 'function' && typeof ctx.ellipse === 'function' && typeof ctx.fill === 'function') {
    if (isBoss && pose !== 'boss_desk') {
      ctx.beginPath();
      ctx.ellipse(wx, wy + 0.8 * scale, Math.max(12, bodyW * 0.44), Math.max(3.8, 4.8 * scale), 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(250, 204, 21, 0.16)';
      ctx.fill();
      if (typeof ctx.stroke === 'function') {
        ctx.strokeStyle = 'rgba(250, 204, 21, 0.60)';
        ctx.lineWidth = Math.max(1, 1.2 * scale);
        ctx.stroke();
      }
    }
    const shRx = Math.max(8, bodyW * 0.34);
    const shRy = Math.max(2.8, 3.8 * scale);
    ctx.beginPath();
    ctx.ellipse(wx, wy + 0.5 * scale, shRx, shRy, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(8, 12, 20, 0.44)';
    ctx.fill();
  }

  // 2. Crisp cute chibi / special character sprite draw
  if (typeof ctx.translate === 'function') {
    ctx.save();
    if (rotateNap && typeof ctx.rotate === 'function') {
      // Base nap_sleep (head on right, feet on left) rotated -90 deg CCW -> head rests cleanly on pillow (top), body tucked under blanket (bottom)!
      ctx.translate(wx, wy - 28 * scale);
      ctx.rotate(-Math.PI * 0.5);
      ctx.drawImage(spriteCanvas, -dw * 0.5, -dh * 0.5, dw, dh);
    } else if (verticalNap) {
      // Special character lying vertically on nap daybed: head centered cleanly on pillow (y~792), torso/legs tucked under v2_nap_blanket!
      ctx.translate(wx, wy + 4 * scale);
      ctx.drawImage(spriteCanvas, -dw * 0.5, -dh, dw, dh);
    } else {
      ctx.translate(wx, drawBottomY);
      if (tiltRad !== 0 && typeof ctx.rotate === 'function') {
        ctx.rotate(tiltRad);
      }
      if (flipX && typeof ctx.scale === 'function') {
        ctx.scale(-1, 1);
      }
      ctx.drawImage(spriteCanvas, -dw * 0.5, -dh, dw, dh);

      // Subtle colored ribbon tag on top of the courier's crisp white document stack!
      if ((pose === 'carry_doc' || pose === 'dropoff') && facing !== 'up') {
        const tagCol = bundleKind === 'rework' ? '#ef4444' : bundleKind === 'release' ? '#34d399' : docColor;
        const rx = pose === 'dropoff' ? dw * 0.02 : (facing === 'down' ? -dw * 0.16 : dw * 0.08);
        const ry = pose === 'dropoff' ? -dh * 0.44 : -dh * 0.48;
        ctx.fillStyle = tagCol;
        ctx.fillRect(rx, ry, Math.max(4, dw * 0.24), Math.max(1.8, 2.2 * scale));
      }
    }
    ctx.restore();
  } else {
    ctx.drawImage(spriteCanvas, wx - dw * 0.5, drawBottomY - dh, dw, dh);
  }

  // 3. Subtle ambient room-light glow & directional monitor screen bloom so sprite melts into scene lighting
  if (typeof ctx.createRadialGradient === 'function') {
    if (ambient && ambient.strength > 0.02) {
      const gr = Math.max(dw, dh) * 0.52;
      const gcx = wx;
      const gcy = drawBottomY - dh * 0.58;
      const [ar, ag, ab] = parseHexRgbTuple(ambient.color, '#f5b041');
      try {
        const grad = ctx.createRadialGradient(gcx, gcy, 1, gcx, gcy, gr);
        grad.addColorStop(0, `rgba(${ar}, ${ag}, ${ab}, ${(ambient.strength * 0.52).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${ar}, ${ag}, ${ab}, 0)`);
        ctx.fillStyle = grad;
        ctx.fillRect(gcx - gr, gcy - gr, gr * 2, gr * 2);
      } catch {
        // Ignore radial gradient errors
      }
    }
    if (screenGlow) {
      const [sr, sg, sb] = parseHexRgbTuple(screenGlow, '#38bdf8');
      const sOffX = facing === 'left' ? -dw * 0.22 : facing === 'right' ? dw * 0.22 : 0;
      const sCx = wx + sOffX;
      const sCy = drawBottomY - dh * 0.68;
      const sR = Math.max(10, dw * 0.42);
      try {
        const sGrad = ctx.createRadialGradient(sCx, sCy, 1, sCx, sCy, sR);
        sGrad.addColorStop(0, `rgba(${sr}, ${sg}, ${sb}, 0.16)`);
        sGrad.addColorStop(1, `rgba(${sr}, ${sg}, ${sb}, 0)`);
        ctx.fillStyle = sGrad;
        ctx.fillRect(sCx - sR, sCy - sR, sR * 2, sR * 2);
      } catch {
        // Ignore
      }
    }
  }

  if (hasSave) ctx.restore();
  return true;
}

// ============================================================================
// Hand-Inked Vector + Mock-Safe Canvas 2D Drawing Primitives (1:1 World Px)
// ============================================================================

function createPainter(ctx, originX, originY, scale) {
  const hasVector =
    typeof ctx.beginPath === 'function' &&
    typeof ctx.moveTo === 'function' &&
    typeof ctx.lineTo === 'function' &&
    typeof ctx.quadraticCurveTo === 'function' &&
    typeof ctx.arc === 'function' &&
    typeof ctx.closePath === 'function' &&
    typeof ctx.fill === 'function' &&
    typeof ctx.stroke === 'function';
  const hasEllipse = hasVector && typeof ctx.ellipse === 'function';
  const inkW = Math.max(1.05, Math.min(2.1, 1.38 * scale));

  const sx = (x) => originX + x * scale;
  const sy = (y) => originY + y * scale;
  const sw = (v) => v * scale;

  function fallbackRect(x, y, w, h, color) {
    if (!color) return;
    ctx.fillStyle = color;
    ctx.fillRect(
      Math.round(sx(x)),
      Math.round(sy(y)),
      Math.max(1, Math.round(w * scale)),
      Math.max(1, Math.round(h * scale)),
    );
  }

  function applyFillStroke(fill, stroke, lw = inkW) {
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
  }

  function ellipse(cx, cy, rx, ry, fill, stroke = null, lw = inkW) {
    if (!hasVector) {
      fallbackRect(cx - rx, cy - ry, rx * 2, ry * 2, fill || stroke);
      return;
    }
    ctx.beginPath();
    if (hasEllipse) {
      ctx.ellipse(sx(cx), sy(cy), Math.max(0.4, sw(rx)), Math.max(0.4, sw(ry)), 0, 0, Math.PI * 2);
    } else if (typeof ctx.save === 'function' && typeof ctx.scale === 'function' && typeof ctx.translate === 'function') {
      ctx.save();
      ctx.translate(sx(cx), sy(cy));
      ctx.scale(Math.max(0.2, rx / Math.max(0.2, ry)), 1);
      ctx.arc(0, 0, Math.max(0.4, sw(ry)), 0, Math.PI * 2);
      ctx.restore();
    } else {
      ctx.arc(sx(cx), sy(cy), Math.max(0.4, sw((rx + ry) * 0.5)), 0, Math.PI * 2);
    }
    ctx.closePath();
    applyFillStroke(fill, stroke, lw);
  }

  function dot(cx, cy, r, fill, stroke = null, lw = inkW * 0.85) {
    if (!hasVector) {
      fallbackRect(cx - r, cy - r, r * 2, r * 2, fill || stroke);
      return;
    }
    ctx.beginPath();
    ctx.arc(sx(cx), sy(cy), Math.max(0.4, sw(r)), 0, Math.PI * 2);
    ctx.closePath();
    applyFillStroke(fill, stroke, lw);
  }

  function pill(x, y, w, h, r, fill, stroke = null, lw = inkW) {
    if (!hasVector) {
      fallbackRect(x, y, w, h, fill || stroke);
      return;
    }
    const px = sx(x);
    const py = sy(y);
    const pw = sw(w);
    const ph = sw(h);
    const rad = Math.max(0, Math.min(sw(r), pw * 0.5, ph * 0.5));
    ctx.beginPath();
    ctx.moveTo(px + rad, py);
    ctx.lineTo(px + pw - rad, py);
    ctx.quadraticCurveTo(px + pw, py, px + pw, py + rad);
    ctx.lineTo(px + pw, py + ph - rad);
    ctx.quadraticCurveTo(px + pw, py + ph, px + pw - rad, py + ph);
    ctx.lineTo(px + rad, py + ph);
    ctx.quadraticCurveTo(px, py + ph, px, py + ph - rad);
    ctx.lineTo(px, py + rad);
    ctx.quadraticCurveTo(px, py, px + rad, py);
    ctx.closePath();
    applyFillStroke(fill, stroke, lw);
  }

  // Tapered organic limb capsule between (x1,y1) with radius r1 and (x2,y2) with radius r2.
  function capsule(x1, y1, x2, y2, r1, r2, fill, stroke = INK_COLOR, lw = inkW * 0.92) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (!hasVector) {
      const mr = Math.max(r1, r2);
      const minX = Math.min(x1, x2) - mr;
      const minY = Math.min(y1, y2) - mr;
      const maxX = Math.max(x1, x2) + mr;
      const maxY = Math.max(y1, y2) + mr;
      fallbackRect(minX, minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY), fill || stroke);
      return;
    }
    if (len < 0.25) {
      dot(x1, y1, Math.max(r1, r2), fill, stroke, lw);
      return;
    }
    const angle = Math.atan2(dy, dx);
    const nx = -dy / len;
    const ny = dx / len;
    ctx.beginPath();
    ctx.moveTo(sx(x1 + nx * r1), sy(y1 + ny * r1));
    ctx.lineTo(sx(x2 + nx * r2), sy(y2 + ny * r2));
    ctx.arc(sx(x2), sy(y2), Math.max(0.4, sw(r2)), angle + Math.PI * 0.5, angle - Math.PI * 0.5, true);
    ctx.lineTo(sx(x1 - nx * r1), sy(y1 - ny * r1));
    ctx.arc(sx(x1), sy(y1), Math.max(0.4, sw(r1)), angle - Math.PI * 0.5, angle + Math.PI * 0.5, true);
    ctx.closePath();
    applyFillStroke(fill, stroke, lw);
  }

  function line(x1, y1, x2, y2, color, lw = inkW) {
    if (!hasVector) {
      const lx = Math.min(x1, x2);
      const ly = Math.min(y1, y2);
      fallbackRect(lx, ly, Math.max(1, Math.abs(x2 - x1)), Math.max(1, Math.abs(y2 - y1)), color);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(sx(x1), sy(y1));
    ctx.lineTo(sx(x2), sy(y2));
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.stroke();
  }

  function arcStroke(x1, y1, cx, cy, x2, y2, color, lw = inkW) {
    if (!hasVector) {
      fallbackRect(Math.min(x1, x2), Math.min(y1, y2, cy), Math.max(1.5, Math.abs(x2 - x1)), 1.5, color);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(sx(x1), sy(y1));
    ctx.quadraticCurveTo(sx(cx), sy(cy), sx(x2), sy(y2));
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.stroke();
  }

  function poly(points, fill, stroke = null, lw = inkW) {
    if (!points || points.length < 3) return;
    if (!hasVector) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < points.length; i += 1) {
        if (points[i][0] < minX) minX = points[i][0];
        if (points[i][1] < minY) minY = points[i][1];
        if (points[i][0] > maxX) maxX = points[i][0];
        if (points[i][1] > maxY) maxY = points[i][1];
      }
      fallbackRect(minX, minY, Math.max(1, maxX - minX), Math.max(1, maxY - minY), fill || stroke);
      return;
    }
    ctx.beginPath();
    ctx.moveTo(sx(points[0][0]), sy(points[0][1]));
    for (let i = 1; i < points.length; i += 1) {
      ctx.lineTo(sx(points[i][0]), sy(points[i][1]));
    }
    ctx.closePath();
    applyFillStroke(fill, stroke, lw);
  }

  function shape(buildFn, fallbackBox, fill, stroke = null, lw = inkW) {
    if (!hasVector) {
      fallbackRect(fallbackBox[0], fallbackBox[1], fallbackBox[2], fallbackBox[3], fill || stroke);
      return;
    }
    ctx.beginPath();
    buildFn(ctx, sx, sy, sw);
    ctx.closePath();
    applyFillStroke(fill, stroke, lw);
  }

  return {
    hasVector,
    inkW,
    sx,
    sy,
    sw,
    ellipse,
    dot,
    pill,
    capsule,
    line,
    arcStroke,
    poly,
    shape,
    rect: fallbackRect,
  };
}

// ============================================================================
// 64px 1:3.4 Articulated Limb, Footwear, Tailored Garment & Anatomy Helpers
// ============================================================================

function drawShadowLayer(p, isBoss, pose) {
  if (isBoss && pose !== 'boss_desk') {
    p.ellipse(0, 0.8, 13.5, 4.6, 'rgba(250, 204, 21, 0.16)', 'rgba(250, 204, 21, 0.56)', p.inkW * 0.78);
  }
  const rx = pose === 'sit_type' || pose === 'boss_desk' || pose === 'tv' || pose === 'coffee' ? 10.2 : 11.4;
  p.ellipse(0, 0.8, rx, 3.6, 'rgba(6, 10, 18, 0.42)');
  p.ellipse(0, 0.6, rx * 0.65, 2.2, 'rgba(6, 10, 18, 0.28)');
}

function drawShoe(p, cx, bottomY, dir, avatar, ambient, isBack = false) {
  const raw = isBack ? adjustHex(avatar.shoeColor, -20) : avatar.shoeColor;
  const base = tintColor(raw, ambient, 0.7);
  const hi = adjustHex(base, 32);
  const shade = adjustHex(base, -26);

  if (dir === 0) {
    // Front/back facing shoe (chunky grounded indie-game proportion)
    const w = 7.0;
    const h = 4.6;
    const x = cx - w * 0.5;
    const y = bottomY - h;
    p.pill(x, y, w, h, 1.8, base, INK_COLOR, p.inkW * 0.88);
    if (avatar.shoeStyle === 'sneakers') {
      p.pill(x + 0.5, bottomY - 1.4, w - 1.0, 1.2, 0.45, '#ebe7dd');
      p.line(x + 1.2, y + 1.6, x + w - 1.2, y + 1.6, hi, p.inkW * 0.55);
    } else if (avatar.shoeStyle === 'canvas') {
      p.pill(x + 0.5, bottomY - 1.3, w - 1.0, 1.1, 0.4, '#f2eee5');
      p.ellipse(cx, y + 1.5, 2.0, 0.95, '#f6f2ea');
    } else if (avatar.shoeStyle === 'dress') {
      p.ellipse(cx - 0.6, y + 1.4, 1.6, 0.58, hi);
      p.line(x + 0.6, bottomY - 0.6, x + w - 0.6, bottomY - 0.6, shade, p.inkW * 0.55);
    } else {
      p.pill(x + 0.8, y + 0.6, w - 1.6, h * 0.55, 1.1, hi);
    }
    return;
  }

  // Side / 3-4 facing shoe extending cleanly in dir (+1 right, -1 left)
  const w = 9.2;
  const h = 4.6;
  const x = dir > 0 ? cx - 2.8 : cx - (w - 2.8);
  const y = bottomY - h;
  p.pill(x, y, w, h, 1.75, base, INK_COLOR, p.inkW * 0.88);
  if (avatar.shoeStyle === 'sneakers') {
    p.pill(x + 0.5, bottomY - 1.35, w - 1.0, 1.15, 0.45, '#ebe7dd');
    p.line(x + 1.6, y + 1.7, x + w - 1.6, y + 1.7, hi, p.inkW * 0.58);
  } else if (avatar.shoeStyle === 'canvas') {
    p.pill(x + 0.5, bottomY - 1.25, w - 1.0, 1.05, 0.4, '#f2eee5');
    const toeX = dir > 0 ? x + w - 2.3 : x + 0.6;
    p.pill(toeX, y + 0.7, 1.7, h - 1.7, 0.65, '#f6f2ea');
  } else if (avatar.shoeStyle === 'dress') {
    const sheenX = dir > 0 ? x + w - 2.4 : x + 2.4;
    p.ellipse(sheenX, y + 1.35, 1.5, 0.52, hi);
    p.line(x + 0.6, bottomY - 0.55, x + w - 0.6, bottomY - 0.55, shade, p.inkW * 0.55);
  } else {
    p.pill(x + 0.9, y + 0.6, w - 1.8, h * 0.52, 1.1, hi);
  }
}

// 2-Segment Articulated Leg: Hip -> Bent Knee -> Ankle -> Detailed Shoe
function drawArticulatedLeg(p, hip, knee, ankle, avatar, dir, ambient, isBack = false) {
  const rawPants = isBack ? adjustHex(avatar.pantsColor, -20) : avatar.pantsColor;
  const pants = tintColor(rawPants, ambient, 0.85);
  const pantsHi = adjustHex(pants, 22);
  const pantsShade = adjustHex(pants, -24);
  const rawSkin = isBack ? adjustHex(avatar.skinTone, -18) : avatar.skinTone;
  const skin = tintColor(rawSkin, ambient, 0.65);

  const isShorts = avatar.pantsStyle === 'shorts';
  const calfFill = isShorts ? skin : pants;

  // Thigh (hip -> knee) — sturdy 1:3.4 cozy indie-game trousers
  p.capsule(hip[0], hip[1], knee[0], knee[1], 3.65, 3.05, pants, INK_COLOR, p.inkW * 0.92);
  if (!isBack) {
    p.line(hip[0] - 0.9, hip[1] + 1.4, knee[0] - 0.8, knee[1] - 1.0, pantsHi, p.inkW * 0.55);
  }

  // Calf / shin (knee -> ankle)
  p.capsule(knee[0], knee[1], ankle[0], ankle[1], isShorts ? 2.4 : 2.95, isShorts ? 2.05 : 2.45, calfFill, INK_COLOR, p.inkW * 0.9);
  if (!isShorts && !isBack) {
    if (avatar.pantsStyle === 'jeans') {
      p.pill(ankle[0] - 2.4, ankle[1] - 2.4, 4.8, 1.9, 0.55, pantsHi, INK_SOFT, p.inkW * 0.45);
    } else if (avatar.pantsStyle === 'slacks' || avatar.pantsStyle === 'chinos') {
      p.line(knee[0] - 0.4, knee[1] + 1.2, ankle[0] - 0.3, ankle[1] - 1.4, pantsHi, p.inkW * 0.48);
    }
  }
  // Knee fold shadow accent
  if (!isShorts) {
    p.line(knee[0] - 1.3, knee[1] + 0.2, knee[0] + 1.3, knee[1] + 0.5, pantsShade, p.inkW * 0.46);
  }

  // Detailed Shoe grounded at ankle
  drawShoe(p, ankle[0], ankle[1] + 2.8, dir, avatar, ambient, isBack);
}

// 2-Segment Articulated Arm: Shoulder -> Bent Elbow -> Forearm -> Sculpted Hand
function drawArticulatedArm(p, shoulder, elbow, hand, sleeveBase, sleeveShade, sleeveHi, skin, isBack = false, cuffColor = null) {
  const col = isBack ? sleeveShade : sleeveBase;
  const handCol = isBack ? adjustHex(skin, -18) : skin;

  // Upper arm (shoulder -> elbow) — fuller cozy sleeve volume
  p.capsule(shoulder[0], shoulder[1], elbow[0], elbow[1], 3.25, 2.75, col, INK_COLOR, p.inkW * 0.9);
  // Forearm (elbow -> wrist/hand)
  p.capsule(elbow[0], elbow[1], hand[0], hand[1], 2.7, 2.15, col, INK_COLOR, p.inkW * 0.9);

  if (!isBack) {
    p.line(
      shoulder[0] - 0.7,
      shoulder[1] + 0.6,
      elbow[0] - 0.6,
      elbow[1] - 0.4,
      sleeveHi,
      p.inkW * 0.56,
    );
    // Subtle elbow crease fold
    p.dot(elbow[0], elbow[1], 0.72, sleeveShade);
  }
  if (cuffColor) {
    const wx = elbow[0] + (hand[0] - elbow[0]) * 0.82;
    const wy = elbow[1] + (hand[1] - elbow[1]) * 0.82;
    p.dot(wx, wy, 2.1, cuffColor, INK_SOFT, p.inkW * 0.45);
  }
  // Sculpted hand
  p.dot(hand[0], hand[1], 2.35, handCol, INK_COLOR, p.inkW * 0.84);
}

// ============================================================================
// Legs & Lower Body Layer (6-Phase Walk Stride, Seated Chairs/Stools/Sofa)
// ============================================================================

function drawLegsLayer(p, avatar, facing, pose, walkPhase, bodyDrop, leanX, ambient) {
  const isSide = facing === 'left' || facing === 'right';
  const dir = facing === 'right' ? 1 : facing === 'left' ? -1 : 0;
  const isSit = pose === 'sit_type' || pose === 'boss_desk' || pose === 'tv' || pose === 'coffee';

  const hipY = (isSit ? -15.5 : -20.0) + bodyDrop;

  if (pose === 'tv') {
    // Seated deep inside sofa facing upper-right; legs mostly behind sofa backrest
    drawArticulatedLeg(p, [-3.6, hipY], [-1.0, hipY + 4.0], [1.5, -2.5], avatar, 1, ambient, true);
    drawArticulatedLeg(p, [3.2, hipY], [6.0, hipY + 4.2], [7.8, -2.5], avatar, 1, ambient, false);
    return;
  }

  if (isSide) {
    if (isSit) {
      // Authentic 3/4 side-seated profile (dev typing at desk OR sipping coffee on bar stool!)
      const forwardKnee = pose === 'coffee' ? 7.6 : 8.4;
      const footTuck = pose === 'coffee' ? 3.8 : 7.8;
      // Back leg
      drawArticulatedLeg(
        p,
        [-dir * 1.4 + leanX * 0.3, hipY - 0.6],
        [dir * (forwardKnee - 1.2), hipY + 3.2],
        [dir * (footTuck - 1.0), -3.2],
        avatar,
        dir,
        ambient,
        true,
      );
      // Front near leg
      drawArticulatedLeg(
        p,
        [dir * 0.8 + leanX * 0.3, hipY],
        [dir * forwardKnee, hipY + 3.6],
        [dir * footTuck, -2.8],
        avatar,
        dir,
        ambient,
        false,
      );
      return;
    }

    // 6-phase fluid natural side walk stride (or relaxed side stand)
    const isWalk = pose === 'walk' || pose === 'carry_doc';
    const swing = isWalk ? Math.sin(walkPhase) : 0;
    const liftA = isWalk ? Math.max(0, Math.cos(walkPhase)) * 3.0 : 0;
    const liftB = isWalk ? Math.max(0, -Math.cos(walkPhase)) * 3.0 : 0;
    const strideX = swing * 7.2 * dir;

    // Back leg
    const bKnee = [-strideX * 0.45 + dir * (1.4 + Math.max(0, -swing) * 1.4), hipY + 9.2 - liftB * 0.45];
    const bAnkle = [-strideX - dir * 0.6, -2.8 - liftB];
    drawArticulatedLeg(p, [-dir * 1.0, hipY], bKnee, bAnkle, avatar, dir, ambient, true);

    // Front leg
    const fKnee = [strideX * 0.55 + dir * (1.8 + Math.max(0, swing) * 1.6), hipY + 9.2 - liftA * 0.45];
    const fAnkle = [strideX + dir * 0.6, -2.8 - liftA];
    drawArticulatedLeg(p, [dir * 0.8, hipY], fKnee, fAnkle, avatar, dir, ambient, false);
    return;
  }

  // Front ('down') or Back ('up') facing legs
  if (isSit) {
    const spread = pose === 'boss_desk' ? 4.8 : 4.2;
    drawArticulatedLeg(p, [-spread, hipY], [-spread - 0.6, hipY + 5.8], [-spread - 0.2, -3.0], avatar, 0, ambient, false);
    drawArticulatedLeg(p, [spread, hipY], [spread + 0.6, hipY + 5.8], [spread + 0.2, -3.0], avatar, 0, ambient, false);
    return;
  }

  const isWalk = pose === 'walk' || pose === 'carry_doc';
  const s = isWalk ? Math.sin(walkPhase) : 0;
  const leftLift = isWalk ? Math.max(0, s) * 3.2 : 0;
  const rightLift = isWalk ? Math.max(0, -s) * 3.2 : 0;
  const leftKneeY = hipY + 9.5 - leftLift * 0.6;
  const rightKneeY = hipY + 9.5 - rightLift * 0.6;

  drawArticulatedLeg(p, [-4.6, hipY], [-4.8, leftKneeY], [-4.8, -2.8 - leftLift], avatar, 0, ambient, false);
  drawArticulatedLeg(p, [4.6, hipY], [4.8, rightKneeY], [4.8, -2.8 - rightLift], avatar, 0, ambient, false);
}

// ============================================================================
// Courier Messenger Backpack (visible behind torso/shoulder like REF: courier!)
// ============================================================================

function drawCourierBackpack(p, avatar, facing, torsoTop, leanX, ambient) {
  if (avatar.role !== 'courier') return;
  const packCol = tintColor('#2b3446', ambient, 0.75);
  const packShade = adjustHex(packCol, -20);
  const packHi = adjustHex(packCol, 22);

  if (facing === 'right' || facing === 'left') {
    const dir = facing === 'right' ? 1 : -1;
    const bx = leanX - dir * 8.5;
    p.pill(bx - 3.2, torsoTop + 2.5, 6.4, 15.0, 2.6, packCol, INK_COLOR, p.inkW * 0.92);
    p.pill(bx - 2.0, torsoTop + 9.5, 4.0, 6.5, 1.4, packShade, INK_SOFT, p.inkW * 0.62);
    p.line(bx - dir * 1.0, torsoTop + 4.0, bx - dir * 1.0, torsoTop + 14.5, packHi, p.inkW * 0.55);
  } else if (facing === 'up') {
    p.pill(-7.2, torsoTop + 2.8, 14.4, 15.2, 3.0, packCol, INK_COLOR, p.inkW * 0.94);
    p.pill(-5.4, torsoTop + 10.2, 10.8, 6.4, 1.8, packShade, INK_SOFT, p.inkW * 0.65);
    p.line(-4.5, torsoTop + 5.2, 4.5, torsoTop + 5.2, packHi, p.inkW * 0.65);
  } else {
    // Straps peeking over shoulders from front
    p.pill(-9.4, torsoTop + 2.0, 3.2, 11.5, 1.2, packShade, INK_COLOR, p.inkW * 0.72);
    p.pill(6.2, torsoTop + 2.0, 3.2, 11.5, 1.2, packShade, INK_COLOR, p.inkW * 0.72);
  }
}

// ============================================================================
// Tailored Torso & 2-Segment Articulated Arms Layer
// ============================================================================

function computePoseArmKinematics(facing, pose, walkPhase, frame, torsoTop, leanX) {
  const isSide = facing === 'left' || facing === 'right';
  const dir = facing === 'right' ? 1 : facing === 'left' ? -1 : 0;
  const isWalk = pose === 'walk';
  const swing = isWalk ? Math.sin(walkPhase) : 0;

  // Smoke 4.5s raise -> puff -> exhale -> relax cycle
  const smokePhase = (frame % 48) / 48;
  let smokeRaise = 0;
  let isExhaling = false;
  if (smokePhase >= 0.28 && smokePhase < 0.44) {
    smokeRaise = (smokePhase - 0.28) / 0.16;
  } else if (smokePhase >= 0.44 && smokePhase < 0.58) {
    smokeRaise = 1.0;
  } else if (smokePhase >= 0.58 && smokePhase < 0.76) {
    smokeRaise = 1.0 - (smokePhase - 0.58) / 0.18;
    isExhaling = true;
  } else if (smokePhase >= 0.76 && smokePhase < 0.92) {
    isExhaling = true;
  }

  // Coffee ~4s sipping cycle
  const sipCycle = (frame % 42) / 42;
  let sipLift = 0;
  if (sipCycle >= 0.30 && sipCycle < 0.48) {
    sipLift = (sipCycle - 0.30) / 0.18;
  } else if (sipCycle >= 0.48 && sipCycle < 0.62) {
    sipLift = 1.0;
  } else if (sipCycle >= 0.62 && sipCycle < 0.78) {
    sipLift = 1.0 - (sipCycle - 0.62) / 0.16;
  }

  if (pose === 'tv') {
    // Back-3/4 seated on sofa facing upper-right toward OLED TV, holding game controller
    return {
      backArm: {
        sh: [6.8, torsoTop + 4.2],
        el: [10.4, torsoTop + 10.6],
        ha: [12.8, torsoTop + 7.4],
      },
      frontArm: {
        sh: [-7.2, torsoTop + 4.5],
        el: [-4.2, torsoTop + 12.2],
        ha: [4.2, torsoTop + 9.2],
      },
      smokeRaise: 0,
      isExhaling: false,
      sipLift: 0,
    };
  }

  if (isSide) {
    const shF = [leanX - dir * 0.8, torsoTop + 4.4];
    const shB = [leanX + dir * 2.2, torsoTop + 4.0];

    if (pose === 'carry_doc') {
      return {
        backArm: { sh: shB, el: [leanX + dir * 5.6, torsoTop + 12.2], ha: [leanX + dir * 13.8, torsoTop + 11.4] },
        frontArm: { sh: shF, el: [leanX + dir * 2.8, torsoTop + 13.6], ha: [leanX + dir * 12.6, torsoTop + 12.8] },
        smokeRaise: 0, isExhaling: false, sipLift: 0,
      };
    }
    if (pose === 'dropoff') {
      return {
        backArm: { sh: shB, el: [leanX + dir * 7.2, torsoTop + 11.4], ha: [leanX + dir * 15.2, torsoTop + 15.6] },
        frontArm: { sh: shF, el: [leanX + dir * 5.2, torsoTop + 12.8], ha: [leanX + dir * 14.2, torsoTop + 16.8] },
        smokeRaise: 0, isExhaling: false, sipLift: 0,
      };
    }
    if (pose === 'sit_type') {
      const tL = (frame % 4) < 2 ? -1.4 : 0.7;
      const tR = ((frame + 2) % 4) < 2 ? -1.4 : 0.7;
      return {
        backArm: { sh: shB, el: [leanX + dir * 5.8, torsoTop + 12.4], ha: [leanX + dir * 14.2, torsoTop + 11.4 + tL] },
        frontArm: { sh: shF, el: [leanX + dir * 3.4, torsoTop + 13.8], ha: [leanX + dir * 13.2, torsoTop + 13.0 + tR] },
        smokeRaise: 0, isExhaling: false, sipLift: 0,
      };
    }
    if (pose === 'coffee') {
      const mugX = leanX + dir * (12.8 - sipLift * 4.2);
      const mugY = torsoTop + (12.0 - sipLift * 14.6);
      const elX = leanX + dir * (4.4 + sipLift * 2.2);
      const elY = torsoTop + (13.6 - sipLift * 4.8);
      return {
        backArm: { sh: shB, el: [leanX + dir * 6.0, torsoTop + 12.0], ha: [leanX + dir * 11.8, torsoTop + 14.2] },
        frontArm: { sh: shF, el: [elX, elY], ha: [mugX, mugY] },
        smokeRaise: 0, isExhaling: false, sipLift,
      };
    }
    if (pose === 'smoke') {
      const handX = leanX + dir * (11.2 - smokeRaise * 4.2);
      const handY = torsoTop + (11.5 - smokeRaise * 15.2);
      const elX = leanX + dir * (3.8 + smokeRaise * 2.6);
      const elY = torsoTop + (13.2 - smokeRaise * 5.0);
      return {
        backArm: { sh: shB, el: [leanX + dir * 1.2, torsoTop + 12.4], ha: [leanX + dir * 2.6, torsoTop + 20.0] },
        frontArm: { sh: shF, el: [elX, elY], ha: [handX, handY] },
        smokeRaise, isExhaling, sipLift: 0,
      };
    }
    if (pose === 'watercooler') {
      return {
        backArm: { sh: shB, el: [leanX + dir * 1.0, torsoTop + 12.4], ha: [leanX + dir * 2.2, torsoTop + 20.0] },
        frontArm: { sh: shF, el: [leanX + dir * 3.8, torsoTop + 13.2], ha: [leanX + dir * 11.6, torsoTop + 10.6] },
        smokeRaise: 0, isExhaling: false, sipLift: 0,
      };
    }
    if (pose === 'alert' || pose === 'celebrate') {
      const wave = pose === 'celebrate' ? Math.sin(frame * 0.85) * 2.4 : 0;
      return {
        backArm: { sh: shB, el: [leanX + dir * 5.5, torsoTop - 1.5], ha: [leanX + dir * 7.8, torsoTop - 10.5 + wave] },
        frontArm: { sh: shF, el: [leanX + dir * 4.0, torsoTop - 0.8], ha: [leanX + dir * 6.5, torsoTop - 9.8 - wave] },
        smokeRaise: 0, isExhaling: false, sipLift: 0,
      };
    }

    // Natural 2-segment bent-elbow side walk / idle arm swing
    const fSwing = -swing * 6.4 * dir;
    const bSwing = swing * 6.4 * dir;
    return {
      backArm: {
        sh: shB,
        el: [shB[0] + bSwing * 0.52 - dir * 0.8, torsoTop + 12.0],
        ha: [shB[0] + bSwing + dir * 1.2, torsoTop + 19.6 - Math.abs(swing) * 1.4],
      },
      frontArm: {
        sh: shF,
        el: [shF[0] + fSwing * 0.52 - dir * 1.0, torsoTop + 12.4],
        ha: [shF[0] + fSwing + dir * 1.4, torsoTop + 19.8 - Math.abs(swing) * 1.4],
      },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }

  // Front ('down') or Back ('up') facing 2-segment arms
  const shL = [-10.6, torsoTop + 4.4];
  const shR = [10.6, torsoTop + 4.4];

  if (pose === 'carry_doc') {
    return {
      leftArm: { sh: shL, el: [-11.4, torsoTop + 12.0], ha: [-7.4, torsoTop + 13.4] },
      rightArm: { sh: shR, el: [11.4, torsoTop + 12.0], ha: [7.4, torsoTop + 13.4] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }
  if (pose === 'dropoff') {
    return {
      leftArm: { sh: shL, el: [-10.8, torsoTop + 13.4], ha: [-6.4, torsoTop + 17.6] },
      rightArm: { sh: shR, el: [10.8, torsoTop + 13.4], ha: [6.4, torsoTop + 17.6] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }
  if (pose === 'boss_desk') {
    const writeBeat = Math.sin(frame * 0.22) * 1.2;
    return {
      leftArm: { sh: shL, el: [-11.8, torsoTop + 12.6], ha: [-6.2, torsoTop + 16.4] },
      rightArm: { sh: shR, el: [11.8, torsoTop + 12.4], ha: [5.4 + writeBeat, torsoTop + 16.0 - writeBeat * 0.35] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }
  if (pose === 'sit_type') {
    const tL = (frame % 4) < 2 ? -1.4 : 0.7;
    const tR = ((frame + 2) % 4) < 2 ? -1.4 : 0.7;
    if (facing === 'up') {
      return {
        leftArm: { sh: shL, el: [-12.0, torsoTop + 8.5], ha: [-8.2, torsoTop + 3.0 + tL] },
        rightArm: { sh: shR, el: [12.0, torsoTop + 8.5], ha: [8.2, torsoTop + 3.0 + tR] },
        smokeRaise: 0, isExhaling: false, sipLift: 0,
      };
    }
    return {
      leftArm: { sh: shL, el: [-11.8, torsoTop + 12.0], ha: [-6.0, torsoTop + 15.2 + tL] },
      rightArm: { sh: shR, el: [11.8, torsoTop + 12.0], ha: [6.0, torsoTop + 15.2 + tR] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }
  if (pose === 'mailroom') {
    const sortBeat = Math.sin(frame * 0.28) * 1.5;
    return {
      leftArm: { sh: shL, el: [-11.6, torsoTop + 12.2], ha: [-5.8, torsoTop + 15.6 + sortBeat] },
      rightArm: { sh: shR, el: [11.6, torsoTop + 12.2], ha: [5.8, torsoTop + 15.6 - sortBeat] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }
  if (pose === 'coffee') {
    const handY = torsoTop + 11.4 - sipLift * 14.0;
    const handX = 8.4 - sipLift * 4.4;
    return {
      leftArm: { sh: shL, el: [-10.8, torsoTop + 12.6], ha: [-9.2, torsoTop + 19.4] },
      rightArm: { sh: shR, el: [12.0, torsoTop + 11.8 - sipLift * 4.6], ha: [handX, handY] },
      smokeRaise: 0, isExhaling: false, sipLift,
    };
  }
  if (pose === 'watercooler') {
    return {
      leftArm: { sh: shL, el: [-10.6, torsoTop + 12.6], ha: [-9.4, torsoTop + 19.6] },
      rightArm: { sh: shR, el: [11.8, torsoTop + 11.8], ha: [8.8, torsoTop + 9.2] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }
  if (pose === 'smoke') {
    const handX = 9.0 - smokeRaise * 5.2;
    const handY = torsoTop + 11.8 - smokeRaise * 15.0;
    return {
      leftArm: { sh: shL, el: [-10.8, torsoTop + 12.8], ha: [-9.2, torsoTop + 20.2] },
      rightArm: { sh: shR, el: [12.2, torsoTop + 12.0 - smokeRaise * 5.4], ha: [handX, handY] },
      smokeRaise, isExhaling, sipLift: 0,
    };
  }
  if (pose === 'alert' || pose === 'celebrate') {
    const wave = pose === 'celebrate' ? Math.sin(frame * 0.85) * 2.5 : 0;
    return {
      leftArm: { sh: shL, el: [-13.4, torsoTop + 1.0], ha: [-11.2, torsoTop - 9.2 + wave] },
      rightArm: { sh: shR, el: [13.4, torsoTop + 1.0], ha: [11.2, torsoTop - 9.2 - wave] },
      smokeRaise: 0, isExhaling: false, sipLift: 0,
    };
  }

  // Natural idle / front-back walk
  const swingY = isWalk ? swing * 2.6 : 0;
  return {
    leftArm: {
      sh: shL,
      el: [-11.0, torsoTop + 12.2 + swingY * 0.5],
      ha: [-9.8, torsoTop + 19.8 + swingY],
    },
    rightArm: {
      sh: shR,
      el: [11.0, torsoTop + 12.2 - swingY * 0.5],
      ha: [9.8, torsoTop + 19.8 - swingY],
    },
    smokeRaise: 0, isExhaling: false, sipLift: 0,
  };
}

function drawTorsoGarment(p, avatar, facing, pose, torsoTop, leanX, ambient) {
  const top = tintColor(avatar.topColor, ambient, 0.9);
  const topShade = adjustHex(top, -28);
  const topDeep = adjustHex(top, -42);
  const topHi = adjustHex(top, 26);
  const isSide = facing === 'left' || facing === 'right';
  const dir = facing === 'right' ? 1 : facing === 'left' ? -1 : 0;
  const isSit = pose === 'sit_type' || pose === 'boss_desk' || pose === 'tv' || pose === 'coffee';
  const torsoH = isSit ? 20.5 : 21.8;
  const y = torsoTop;

  if (isSide && pose !== 'tv') {
    // Fuller cozy 3/4 side silhouette matching concept-style-c.jpg
    p.shape(
      (ctx, sx, sy) => {
        const frontW = 8.0;
        const backW = 7.4;
        const topX = leanX;
        const botX = leanX * 0.45;
        ctx.moveTo(sx(topX - dir * 3.8), sy(y));
        ctx.lineTo(sx(topX + dir * 4.2), sy(y));
        ctx.quadraticCurveTo(sx(topX + dir * (frontW + 1.4)), sy(y + 1.8), sx(botX + dir * frontW), sy(y + torsoH - 2.0));
        ctx.quadraticCurveTo(sx(botX + dir * (frontW - 1.0)), sy(y + torsoH), sx(botX), sy(y + torsoH));
        ctx.lineTo(sx(botX - dir * (backW - 1.2)), sy(y + torsoH));
        ctx.quadraticCurveTo(sx(botX - dir * (backW + 0.8)), sy(y + torsoH - 2.2), sx(topX - dir * (backW + 0.6)), sy(y + 3.4));
        ctx.quadraticCurveTo(sx(topX - dir * (backW + 0.4)), sy(y + 0.5), sx(topX - dir * 3.8), sy(y));
      },
      [leanX - 8.6, y, 17.2, torsoH],
      top,
      INK_COLOR,
      p.inkW,
    );
    // 3-tone painterly side shadow + directional highlight
    const shX = dir > 0 ? leanX - 6.8 : leanX + 2.6;
    p.pill(shX, y + 2.2, 4.4, torsoH - 4.0, 1.5, topShade);
    const hiX = dir > 0 ? leanX + 2.4 : leanX - 6.0;
    p.pill(hiX, y + 2.0, 3.6, torsoH * 0.55, 1.2, topHi);
    p.pill(leanX * 0.5 - 6.6, y + torsoH - 3.0, 13.2, 2.4, 0.9, topShade);
  } else {
    // Front ('down') or Back ('up') or TV ('tv') tailored natural sloped-shoulder torso
    const shW = pose === 'boss_desk' ? 12.8 : 11.8;
    const waistW = 9.8;
    p.shape(
      (ctx, sx, sy) => {
        ctx.moveTo(sx(-4.4), sy(y));
        ctx.lineTo(sx(4.4), sy(y));
        ctx.quadraticCurveTo(sx(shW), sy(y + 1.0), sx(shW), sy(y + 5.2));
        ctx.lineTo(sx(waistW), sy(y + torsoH - 1.6));
        ctx.quadraticCurveTo(sx(waistW), sy(y + torsoH), sx(waistW - 2.2), sy(y + torsoH));
        ctx.lineTo(sx(-(waistW - 2.2)), sy(y + torsoH));
        ctx.quadraticCurveTo(sx(-waistW), sy(y + torsoH), sx(-waistW), sy(y + torsoH - 1.6));
        ctx.lineTo(sx(-shW), sy(y + 5.2));
        ctx.quadraticCurveTo(sx(-shW), sy(y + 1.0), sx(-4.4), sy(y));
      },
      [-shW, y, shW * 2, torsoH],
      top,
      INK_COLOR,
      p.inkW,
    );
    // 3-tone cloth folds: right shadow side, bottom hem shade, upper-left shoulder light
    p.poly(
      [[4.2, y + 1.4], [shW - 0.8, y + 4.8], [waistW - 0.8, y + torsoH - 1.4], [3.6, y + torsoH - 1.2]],
      topShade,
    );
    p.pill(-waistW + 1.2, y + torsoH - 3.2, (waistW - 1.2) * 2, 2.4, 0.85, topShade);
    p.poly(
      [[-4.0, y + 0.9], [-shW + 1.2, y + 4.2], [-shW + 2.4, y + 7.2], [-2.5, y + 3.2]],
      topHi,
    );
    // Subtle organic cloth fold crease
    p.arcStroke(-5.2, y + 12.2, 0, y + 13.8, 4.8, y + 11.4, topDeep, p.inkW * 0.48);
  }

  // 6 Distinct Tailored Garment Details
  if (avatar.topStyle === 'hoodie') {
    // Bunched hood cowl around collar/back
    p.ellipse(leanX * 0.8, y + 1.6, isSide ? 5.2 : 6.6, 2.6, topHi, INK_SOFT, p.inkW * 0.72);
    if (facing === 'down') {
      p.pill(-5.0, y + 11.6, 10.0, 5.8, 2.0, topShade, INK_SOFT, p.inkW * 0.65);
      p.line(-2.2, y + 3.0, -2.5, y + 9.4, '#f2eee5', p.inkW * 0.7);
      p.line(2.2, y + 3.0, 2.5, y + 9.4, '#f2eee5', p.inkW * 0.7);
    } else if (facing === 'up' || pose === 'tv') {
      p.pill(-6.0, y + 0.6, 12.0, 6.4, 2.5, topShade, INK_SOFT, p.inkW * 0.72);
      p.arcStroke(-4.2, y + 2.8, 0, y + 4.2, 4.2, y + 2.8, topHi, p.inkW * 0.55);
    } else if (isSide) {
      p.ellipse(leanX - dir * 3.6, y + 2.6, 3.8, 3.0, topShade, INK_SOFT, p.inkW * 0.68);
    }
  } else if (avatar.topStyle === 'shirt') {
    if (facing === 'down') {
      p.poly([[-4.4, y + 0.4], [-0.4, y + 3.8], [-3.6, y + 4.2]], '#f4f0e8', INK_SOFT, p.inkW * 0.62);
      p.poly([[4.4, y + 0.4], [0.4, y + 3.8], [3.6, y + 4.2]], '#f4f0e8', INK_SOFT, p.inkW * 0.62);
      p.line(0, y + 3.6, 0, y + torsoH - 1.5, topShade, p.inkW * 0.68);
      p.dot(0, y + 7.2, 0.7, '#f4f0e8');
      p.dot(0, y + 11.4, 0.7, '#f4f0e8');
      p.dot(0, y + 15.6, 0.7, '#f4f0e8');
      p.pill(2.4, y + 7.6, 3.6, 3.6, 0.6, topShade, INK_SOFT, p.inkW * 0.52);
    } else if (facing === 'up' || pose === 'tv') {
      p.pill(-4.8, y + 0.5, 9.6, 2.6, 0.9, topHi, INK_SOFT, p.inkW * 0.55);
    } else if (isSide) {
      p.poly([[leanX, y + 0.5], [leanX + dir * 4.4, y + 1.2], [leanX + dir * 2.2, y + 4.2]], '#f4f0e8', INK_SOFT, p.inkW * 0.6);
    }
  } else if (avatar.topStyle === 'blazer') {
    if (facing === 'down') {
      // Crisp white shirt V-opening
      p.poly([[-3.8, y + 0.5], [3.8, y + 0.5], [0, y + 11.5]], '#f6f3ec', INK_SOFT, p.inkW * 0.65);
      // Structured notch lapels
      p.poly([[-5.4, y + 0.8], [-3.2, y + 0.6], [-0.6, y + 10.6], [-5.2, y + 7.8], [-4.0, y + 5.2]], topShade, INK_COLOR, p.inkW * 0.68);
      p.poly([[5.4, y + 0.8], [3.2, y + 0.6], [0.6, y + 10.6], [5.2, y + 7.8], [4.0, y + 5.2]], topShade, INK_COLOR, p.inkW * 0.68);
      // Center jacket closure + buttons + pocket square
      p.line(0, y + 11.5, 0, y + torsoH - 1.2, INK_SOFT, p.inkW * 0.7);
      p.dot(0, y + 13.6, 0.85, '#d4af37');
      p.dot(0, y + 17.4, 0.85, '#d4af37');
      p.line(3.2, y + 10.6, 6.2, y + 10.6, avatar.accentColor || '#e6b84c', p.inkW * 0.85);
    } else if (isSide) {
      p.poly(
        [[leanX + dir * 1.4, y + 0.8], [leanX + dir * 5.6, y + 1.6], [leanX + dir * 4.6, y + 10.2], [leanX + dir * 1.8, y + 7.8]],
        topShade,
        INK_SOFT,
        p.inkW * 0.65,
      );
      p.line(leanX + dir * 3.8, y + 1.2, leanX + dir * 5.2, y + 7.4, '#f5f2eb', p.inkW * 0.68);
    } else {
      // Back jacket seam + center vent
      p.line(0, y + 2.0, 0, y + torsoH - 2.0, topDeep, p.inkW * 0.55);
    }
  } else if (avatar.topStyle === 'sweater') {
    p.ellipse(leanX * 0.7, y + 1.4, isSide ? 4.4 : 5.4, 1.9, topHi, INK_SOFT, p.inkW * 0.55);
    p.pill(isSide ? leanX * 0.5 - 5.6 : -8.0, y + torsoH - 3.6, isSide ? 11.2 : 16.0, 3.0, 1.0, topShade, INK_SOFT, p.inkW * 0.55);
    if (!isSide) {
      p.arcStroke(-5.2, y + 7.4, 0, y + 9.4, 5.2, y + 7.4, topHi, p.inkW * 0.62);
    }
  } else if (avatar.topStyle === 'vest') {
    if (!isSide) {
      p.pill(-9.4, y + 1.2, 2.2, 13.0, 0.8, '#ece7dc');
      p.pill(7.2, y + 1.2, 2.2, 13.0, 0.8, '#ece7dc');
      if (facing === 'down') {
        p.poly([[-3.6, y + 0.5], [3.6, y + 0.5], [0, y + 6.8]], '#ece7dc', INK_SOFT, p.inkW * 0.62);
        p.line(0, y + 6.8, 0, y + torsoH - 1.2, topShade, p.inkW * 0.72);
      }
    }
  } else if (avatar.topStyle === 'lab_coat') {
    if (isSide) {
      p.pill(leanX * 0.4 - 6.2, y + torsoH - 3.2, 12.4, 10.6, 2.0, top, INK_COLOR, p.inkW * 0.88);
      p.pill(dir > 0 ? leanX * 0.4 - 5.5 : leanX * 0.4 + 2.5, y + torsoH - 2.4, 3.0, 9.2, 0.9, topShade);
    } else {
      p.pill(-8.6, y + torsoH - 3.2, 7.8, 10.8, 1.8, top, INK_COLOR, p.inkW * 0.88);
      p.pill(0.8, y + torsoH - 3.2, 7.8, 10.8, 1.8, top, INK_COLOR, p.inkW * 0.88);
      if (facing === 'down') {
        p.poly([[-3.4, y + 0.5], [3.4, y + 0.5], [0, y + 11.4]], avatar.accentColor || '#267352', INK_SOFT, p.inkW * 0.62);
        p.pill(2.6, y + 8.6, 3.8, 3.6, 0.7, topShade, INK_SOFT, p.inkW * 0.55);
        p.line(3.8, y + 7.6, 3.8, y + 9.8, '#2563eb', p.inkW * 0.72);
      }
    }
  }
}

// ============================================================================
// Anatomical Oval Head, Face, Layered Hair & Crisp Scaled Accessories
// ============================================================================

function drawBackHairLayer(p, avatar, facing, headCx, headCy, ambient) {
  const style = avatar.hairStyle;
  const hair = tintColor(avatar.hairColor, ambient, 0.72);
  const hairShade = adjustHex(hair, -24);

  if (style === 'ponytail') {
    if (facing === 'right' || facing === 'left') {
      const dir = facing === 'right' ? 1 : -1;
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx - dir * 6.4), sy(headCy - 0.8));
          ctx.quadraticCurveTo(sx(headCx - dir * 13.0), sy(headCy + 1.0), sx(headCx - dir * 11.4), sy(headCy + 11.2));
          ctx.quadraticCurveTo(sx(headCx - dir * 8.4), sy(headCy + 9.4), sx(headCx - dir * 6.0), sy(headCy + 3.2));
        },
        [headCx - 13, headCy - 1, 13, 12],
        hairShade,
        INK_COLOR,
        p.inkW * 0.9,
      );
      p.dot(headCx - dir * 6.8, headCy + 0.4, 1.5, avatar.accentColor || '#e6b84c', INK_COLOR, p.inkW * 0.65);
    } else if (facing === 'down') {
      p.ellipse(headCx + 6.8, headCy + 4.4, 3.0, 6.2, hairShade, INK_COLOR, p.inkW * 0.85);
    }
  } else if (style === 'wavy' && facing !== 'up') {
    p.pill(headCx - 9.2, headCy - 1.2, 18.4, 14.8, 5.2, hairShade, INK_COLOR, p.inkW * 0.92);
  } else if (style === 'bob' && facing !== 'up') {
    p.pill(headCx - 8.8, headCy - 1.6, 17.6, 11.8, 4.4, hairShade, INK_COLOR, p.inkW * 0.92);
  }
}

function drawHeadAndFaceLayer(p, avatar, facing, pose, frame, headCx, headCy, ambient, screenGlow) {
  const skin = tintColor(avatar.skinTone, ambient, 0.65);
  const skinShade = adjustHex(skin, -24);
  const skinHi = mixHex(skin, '#ffffff', 0.22);
  const browColor = adjustHex(avatar.hairColor, -18);
  const cheekColor = 'rgba(226, 114, 108, 0.24)';

  // Articulated neck with chin cast shadow
  p.pill(headCx - 2.8, headCy + 7.2, 5.6, 5.4, 1.5, skinShade, INK_COLOR, p.inkW * 0.85);
  p.pill(headCx - 2.4, headCy + 7.6, 4.8, 2.2, 0.8, adjustHex(skinShade, -16));

  // Visible sculpted ears
  if (facing === 'down' || facing === 'up') {
    p.ellipse(headCx - 8.8, headCy + 1.0, 2.0, 2.8, skin, INK_COLOR, p.inkW * 0.86);
    p.ellipse(headCx + 8.8, headCy + 1.0, 2.0, 2.8, skin, INK_COLOR, p.inkW * 0.86);
    if (facing === 'down') {
      p.line(headCx - 8.8, headCy + 0.3, headCx - 8.8, headCy + 1.8, skinShade, p.inkW * 0.55);
      p.line(headCx + 8.8, headCy + 0.3, headCx + 8.8, headCy + 1.8, skinShade, p.inkW * 0.55);
    }
  } else if (pose === 'tv') {
    p.ellipse(headCx + 8.0, headCy + 1.2, 1.9, 2.6, skin, INK_COLOR, p.inkW * 0.84);
  } else {
    const dir = facing === 'right' ? 1 : -1;
    p.ellipse(headCx - dir * 2.4, headCy + 1.4, 1.9, 2.7, skinShade, INK_COLOR, p.inkW * 0.86);
  }

  // Fuller hand-illustrated 1:3.4 oval cranium + warm cheeks & jaw (matching ref_char_heights.jpg!)
  const rx = facing === 'left' || facing === 'right' ? 8.2 : 8.7;
  const ry = 9.4;
  p.shape(
    (ctx, sx, sy) => {
      ctx.moveTo(sx(headCx - rx), sy(headCy - 1.0));
      ctx.quadraticCurveTo(sx(headCx - rx), sy(headCy - ry), sx(headCx), sy(headCy - ry));
      ctx.quadraticCurveTo(sx(headCx + rx), sy(headCy - ry), sx(headCx + rx), sy(headCy - 1.0));
      ctx.quadraticCurveTo(sx(headCx + rx * 0.96), sy(headCy + 6.0), sx(headCx + 3.2), sy(headCy + 8.6));
      ctx.quadraticCurveTo(sx(headCx), sy(headCy + 9.4), sx(headCx - 3.2), sy(headCy + 8.6));
      ctx.quadraticCurveTo(sx(headCx - rx * 0.96), sy(headCy + 6.0), sx(headCx - rx), sy(headCy - 1.0));
    },
    [headCx - rx, headCy - ry, rx * 2, ry * 2],
    skin,
    INK_COLOR,
    p.inkW,
  );

  // Directional face shading + forehead highlight
  p.ellipse(headCx - 2.0, headCy - 3.8, 3.0, 1.4, skinHi);
  p.arcStroke(headCx - 4.4, headCy + 6.4, headCx, headCy + 8.2, headCx + 4.4, headCy + 6.4, skinShade, p.inkW * 0.78);

  // Subtle screen glow rim along cheek/brow when coding or watching TV
  if (screenGlow && (pose === 'sit_type' || pose === 'boss_desk' || pose === 'tv')) {
    const dir = facing === 'left' ? -1 : 1;
    const rimCol = mixHex(screenGlow, '#ffffff', 0.45);
    if (facing === 'left' || facing === 'right') {
      p.arcStroke(headCx + dir * 5.2, headCy - 3.6, headCx + dir * 7.2, headCy + 1.0, headCx + dir * 4.4, headCy + 6.4, rimCol, p.inkW * 0.85);
    }
  }

  if (facing === 'up' || pose === 'tv') return;

  const seedBias = fnv1a32(avatar.seedKey || 'a') % 31;
  const isBlink = pose !== 'alert' && ((frame + seedBias) % 42 === 0);
  const eyeColor = '#141824';

  if (facing === 'down') {
    p.ellipse(headCx - 4.4, headCy + 3.2, 1.6, 0.85, cheekColor);
    p.ellipse(headCx + 4.4, headCy + 3.2, 1.6, 0.85, cheekColor);

    // Subtle human eyebrows
    p.line(headCx - 4.8, headCy - 1.5, headCx - 1.9, headCy - 1.8, browColor, p.inkW * 0.68);
    p.line(headCx + 1.9, headCy - 1.8, headCx + 4.8, headCy - 1.5, browColor, p.inkW * 0.68);

    // Crisp realistic dark eyes (calm indie-RPG expression, not giant anime/emoji dots)
    if (isBlink) {
      p.arcStroke(headCx - 4.5, headCy + 0.6, headCx - 3.1, headCy + 1.4, headCx - 1.8, headCy + 0.6, eyeColor, p.inkW * 0.85);
      p.arcStroke(headCx + 1.8, headCy + 0.6, headCx + 3.1, headCy + 1.4, headCx + 4.5, headCy + 0.6, eyeColor, p.inkW * 0.85);
    } else {
      p.ellipse(headCx - 3.4, headCy + 0.6, 1.32, 1.65, eyeColor);
      p.ellipse(headCx + 3.4, headCy + 0.6, 1.32, 1.65, eyeColor);
      p.dot(headCx - 3.7, headCy + 0.0, 0.52, '#ffffff');
      p.dot(headCx + 3.1, headCy + 0.0, 0.52, '#ffffff');
    }

    // Subtle nose shadow tick
    p.line(headCx, headCy + 1.8, headCx + 0.4, headCy + 3.1, skinShade, p.inkW * 0.56);

    // Calm mouth
    if (pose === 'alert') {
      p.dot(headCx, headCy + 5.2, 1.1, '#8c3438', INK_SOFT, p.inkW * 0.55);
    } else if (pose === 'boss_desk' || pose === 'sit_type') {
      p.line(headCx - 1.6, headCy + 5.0, headCx + 1.6, headCy + 5.0, '#7d4a3d', p.inkW * 0.66);
    } else {
      p.arcStroke(headCx - 1.5, headCy + 4.8, headCx, headCy + 5.6, headCx + 1.5, headCy + 4.8, '#8c5346', p.inkW * 0.66);
    }
    return;
  }

  // 3/4 Profile face ('left' or 'right') — matches REF: devs & REF: coffee_bar!
  const dir = facing === 'right' ? 1 : -1;
  p.ellipse(headCx + dir * 3.2, headCy + 3.2, 1.45, 0.8, cheekColor);
  // Subtle profile nose bridge/tip
  p.line(headCx + dir * 6.4, headCy + 1.6, headCx + dir * 7.6, headCy + 3.0, INK_SOFT, p.inkW * 0.62);
  p.line(headCx + dir * 7.6, headCy + 3.0, headCx + dir * 6.4, headCy + 3.5, skinShade, p.inkW * 0.55);
  // Eyebrow
  p.line(headCx + dir * 2.2, headCy - 1.8, headCx + dir * 5.2, headCy - 1.5, browColor, p.inkW * 0.68);
  // Eye
  if (isBlink) {
    p.arcStroke(headCx + dir * 2.3, headCy + 0.6, headCx + dir * 3.7, headCy + 1.4, headCx + dir * 5.0, headCy + 0.6, eyeColor, p.inkW * 0.85);
  } else {
    p.ellipse(headCx + dir * 4.0, headCy + 0.6, 1.28, 1.62, eyeColor);
    p.dot(headCx + dir * 3.7, headCy + 0.0, 0.48, '#ffffff');
  }
  // Calm profile mouth
  p.arcStroke(headCx + dir * 3.4, headCy + 4.9, headCx + dir * 4.6, headCy + 5.5, headCx + dir * 5.8, headCy + 4.8, '#8c5346', p.inkW * 0.64);
}

function drawHairLayer(p, avatar, facing, pose, headCx, headCy, ambient) {
  const hair = tintColor(avatar.hairColor, ambient, 0.72);
  const hairHi = mixHex(hair, '#ffffff', 0.24);
  const hairShade = adjustHex(hair, -24);
  const style = avatar.hairStyle;

  if (facing === 'up' || pose === 'tv') {
    // Rich back-of-head hair volume (including 3/4 turn for TV sofa!)
    p.ellipse(headCx, headCy - 0.8, 9.2, 9.7, hair, INK_COLOR, p.inkW);
    p.arcStroke(headCx - 4.6, headCy - 4.8, headCx, headCy - 6.8, headCx + 4.6, headCy - 4.8, hairHi, p.inkW * 0.92);
    p.arcStroke(headCx - 5.8, headCy + 4.2, headCx, headCy + 6.4, headCx + 5.8, headCy + 4.2, hairShade, p.inkW * 0.88);
    if (style === 'ponytail') {
      p.ellipse(headCx, headCy + 8.4, 3.2, 5.6, hairShade, INK_COLOR, p.inkW * 0.9);
      p.pill(headCx - 2.2, headCy + 3.4, 4.4, 1.6, 0.7, avatar.accentColor || '#e6b84c', INK_COLOR, p.inkW * 0.65);
    } else if (style === 'bun') {
      p.ellipse(headCx, headCy - 9.4, 3.6, 2.8, hair, INK_COLOR, p.inkW * 0.9);
      p.arcStroke(headCx - 1.8, headCy - 10.2, headCx, headCy - 11.2, headCx + 1.8, headCy - 10.2, hairHi, p.inkW * 0.7);
    } else if (style === 'spiky') {
      p.poly(
        [
          [headCx - 7.0, headCy - 4.5],
          [headCx - 5.2, headCy - 11.4],
          [headCx - 1.6, headCy - 7.8],
          [headCx + 0.4, headCy - 12.6],
          [headCx + 2.6, headCy - 7.8],
          [headCx + 5.8, headCy - 11.2],
          [headCx + 7.2, headCy - 4.4],
        ],
        hair,
        INK_COLOR,
        p.inkW * 0.9,
      );
    } else if (style === 'curly') {
      p.dot(headCx - 6.4, headCy - 4.2, 3.4, hair, INK_COLOR, p.inkW * 0.86);
      p.dot(headCx + 6.4, headCy - 4.2, 3.4, hair, INK_COLOR, p.inkW * 0.86);
      p.dot(headCx, headCy - 7.6, 3.8, hair, INK_COLOR, p.inkW * 0.86);
    } else if (style === 'wavy' || style === 'bob') {
      const hLen = style === 'wavy' ? 14.5 : 10.8;
      p.pill(headCx - 8.6, headCy - 1.2, 17.2, hLen, 4.4, hair, INK_COLOR, p.inkW * 0.94);
      p.arcStroke(headCx - 4.5, headCy - 4.0, headCx, headCy - 5.6, headCx + 4.5, headCy - 4.0, hairHi, p.inkW * 0.86);
    }
    return;
  }

  if (style === 'buzz') {
    p.shape(
      (ctx, sx, sy) => {
        ctx.moveTo(sx(headCx - 7.4), sy(headCy - 1.2));
        ctx.quadraticCurveTo(sx(headCx - 7.2), sy(headCy - 9.4), sx(headCx), sy(headCy - 9.5));
        ctx.quadraticCurveTo(sx(headCx + 7.2), sy(headCy - 9.4), sx(headCx + 7.4), sy(headCy - 1.2));
        ctx.quadraticCurveTo(sx(headCx), sy(headCy - 4.4), sx(headCx - 7.4), sy(headCy - 1.2));
      },
      [headCx - 7.6, headCy - 9.6, 15.2, 8.6],
      hairShade,
      INK_COLOR,
      p.inkW * 0.94,
    );
    p.arcStroke(headCx - 3.8, headCy - 6.6, headCx, headCy - 7.8, headCx + 3.8, headCy - 6.6, hair, p.inkW * 0.85);
    return;
  }

  // Sculpted natural hair cap with fuller cozy volume & sideburns
  p.shape(
    (ctx, sx, sy) => {
      const sideBackL = facing === 'right' ? 4.6 : 1.0;
      const sideBackR = facing === 'left' ? 4.6 : 1.0;
      ctx.moveTo(sx(headCx - 9.0), sy(headCy + sideBackL));
      ctx.quadraticCurveTo(sx(headCx - 10.2), sy(headCy - 10.2), sx(headCx), sy(headCy - 11.0));
      ctx.quadraticCurveTo(sx(headCx + 10.2), sy(headCy - 10.2), sx(headCx + 9.0), sy(headCy + sideBackR));
      ctx.quadraticCurveTo(sx(headCx + 6.2), sy(headCy - 2.6), sx(headCx + 3.8), sy(headCy - 3.6));
      ctx.quadraticCurveTo(sx(headCx), sy(headCy - 1.5), sx(headCx - 3.8), sy(headCy - 3.6));
      ctx.quadraticCurveTo(sx(headCx - 6.2), sy(headCy - 2.6), sx(headCx - 9.0), sy(headCy + sideBackL));
    },
    [headCx - 9.8, headCy - 11.0, 19.6, 14.4],
    hair,
    INK_COLOR,
    p.inkW * 0.96,
  );
  // Layered directional highlight strands + dark hairline underside
  p.arcStroke(headCx - 4.4, headCy - 6.2, headCx, headCy - 8.0, headCx + 4.4, headCy - 6.2, hairHi, p.inkW * 0.88);
  p.arcStroke(headCx - 5.2, headCy - 3.0, headCx, headCy - 1.8, headCx + 5.2, headCy - 3.0, hairShade, p.inkW * 0.62);

  switch (style) {
    case 'part': {
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx - 7.4), sy(headCy - 4.4));
          ctx.quadraticCurveTo(sx(headCx - 1.8), sy(headCy - 0.6), sx(headCx + 4.4), sy(headCy - 4.4));
          ctx.quadraticCurveTo(sx(headCx - 1.2), sy(headCy - 8.0), sx(headCx - 7.4), sy(headCy - 4.4));
        },
        [headCx - 7.4, headCy - 8.0, 11.8, 6.6],
        hair,
        INK_COLOR,
        p.inkW * 0.82,
      );
      p.line(headCx + 2.6, headCy - 8.4, headCx + 3.4, headCy - 4.4, hairShade, p.inkW * 0.72);
      break;
    }
    case 'bun': {
      p.ellipse(headCx, headCy - 10.4, 3.6, 2.8, hair, INK_COLOR, p.inkW * 0.92);
      p.arcStroke(headCx - 1.8, headCy - 11.2, headCx, headCy - 12.2, headCx + 1.8, headCy - 11.2, hairHi, p.inkW * 0.72);
      p.line(headCx - 2.6, headCy - 8.0, headCx + 2.6, headCy - 8.0, avatar.accentColor || '#e6b84c', p.inkW * 0.88);
      break;
    }
    case 'curly': {
      const puffs = [
        [-6.8, -4.0, 3.2],
        [-3.4, -7.4, 3.4],
        [0.3, -8.2, 3.6],
        [3.8, -7.2, 3.4],
        [6.8, -3.8, 3.2],
        [-7.6, 0.8, 2.6],
        [7.6, 0.8, 2.6],
      ];
      for (let i = 0; i < puffs.length; i += 1) {
        p.dot(headCx + puffs[i][0], headCy + puffs[i][1], puffs[i][2], i >= 5 ? hairShade : hair, INK_COLOR, p.inkW * 0.82);
      }
      p.arcStroke(headCx - 3.4, headCy - 8.4, headCx + 0.3, headCy - 9.8, headCx + 3.6, headCy - 8.4, hairHi, p.inkW * 0.75);
      break;
    }
    case 'spiky': {
      p.poly(
        [
          [headCx - 7.4, headCy - 4.4],
          [headCx - 6.4, headCy - 11.2],
          [headCx - 2.8, headCy - 7.8],
          [headCx - 0.3, headCy - 13.0],
          [headCx + 2.6, headCy - 7.8],
          [headCx + 6.0, headCy - 11.4],
          [headCx + 7.4, headCy - 4.4],
        ],
        hair,
        INK_COLOR,
        p.inkW * 0.9,
      );
      p.line(headCx - 0.3, headCy - 11.6, headCx + 1.0, headCy - 7.6, hairHi, p.inkW * 0.72);
      break;
    }
    case 'bob': {
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx - 8.0), sy(headCy - 2.8));
          ctx.quadraticCurveTo(sx(headCx - 9.4), sy(headCy + 5.2), sx(headCx - 6.4), sy(headCy + 8.6));
          ctx.quadraticCurveTo(sx(headCx - 5.6), sy(headCy + 3.6), sx(headCx - 6.2), sy(headCy - 2.4));
        },
        [headCx - 9.2, headCy - 2.8, 3.4, 11.4],
        hair,
        INK_COLOR,
        p.inkW * 0.86,
      );
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx + 8.0), sy(headCy - 2.8));
          ctx.quadraticCurveTo(sx(headCx + 9.4), sy(headCy + 5.2), sx(headCx + 6.4), sy(headCy + 8.6));
          ctx.quadraticCurveTo(sx(headCx + 5.6), sy(headCy + 3.6), sx(headCx + 6.2), sy(headCy - 2.4));
        },
        [headCx + 5.8, headCy - 2.8, 3.4, 11.4],
        hair,
        INK_COLOR,
        p.inkW * 0.86,
      );
      break;
    }
    case 'wavy': {
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx - 7.8), sy(headCy - 2.4));
          ctx.quadraticCurveTo(sx(headCx - 10.4), sy(headCy + 3.4), sx(headCx - 8.2), sy(headCy + 7.6));
          ctx.quadraticCurveTo(sx(headCx - 9.8), sy(headCy + 10.8), sx(headCx - 6.2), sy(headCy + 12.2));
          ctx.quadraticCurveTo(sx(headCx - 5.4), sy(headCy + 5.2), sx(headCx - 6.0), sy(headCy - 2.0));
        },
        [headCx - 10.0, headCy - 2.4, 4.2, 14.6],
        hair,
        INK_COLOR,
        p.inkW * 0.86,
      );
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx + 7.8), sy(headCy - 2.4));
          ctx.quadraticCurveTo(sx(headCx + 10.4), sy(headCy + 3.4), sx(headCx + 8.2), sy(headCy + 7.6));
          ctx.quadraticCurveTo(sx(headCx + 9.8), sy(headCy + 10.8), sx(headCx + 6.2), sy(headCy + 12.2));
          ctx.quadraticCurveTo(sx(headCx + 5.4), sy(headCy + 5.2), sx(headCx + 6.0), sy(headCy - 2.0));
        },
        [headCx + 5.8, headCy - 2.4, 4.2, 14.6],
        hair,
        INK_COLOR,
        p.inkW * 0.86,
      );
      break;
    }
    case 'side_swept': {
      p.shape(
        (ctx, sx, sy) => {
          ctx.moveTo(sx(headCx - 7.4), sy(headCy - 6.2));
          ctx.quadraticCurveTo(sx(headCx + 0.4), sy(headCy - 9.2), sx(headCx + 7.2), sy(headCy - 4.6));
          ctx.quadraticCurveTo(sx(headCx + 1.0), sy(headCy - 0.6), sx(headCx - 6.6), sy(headCy - 1.4));
        },
        [headCx - 7.4, headCy - 9.2, 14.6, 8.2],
        hair,
        INK_COLOR,
        p.inkW * 0.86,
      );
      p.arcStroke(headCx - 4.8, headCy - 5.0, headCx + 0.4, headCy - 6.4, headCx + 4.8, headCy - 4.4, hairHi, p.inkW * 0.72);
      break;
    }
    case 'ponytail':
    case 'short':
    default: {
      p.poly(
        [
          [headCx - 5.4, headCy - 4.6],
          [headCx - 3.2, headCy - 1.8],
          [headCx - 0.8, headCy - 4.0],
          [headCx + 1.2, headCy - 1.6],
          [headCx + 3.6, headCy - 3.8],
          [headCx + 5.6, headCy - 4.8],
        ],
        hair,
        INK_SOFT,
        p.inkW * 0.66,
      );
      break;
    }
  }
}

function drawAccessoryLayer(p, avatar, facing, pose, headCx, headCy, torsoTop) {
  const acc = avatar.accessory;
  if (!acc || acc === 'none') return;
  const accent = avatar.accentColor || '#d9a426';

  if (acc === 'glasses' && pose !== 'tv') {
    const frame = '#151b26';
    const lens = 'rgba(148, 222, 255, 0.36)';
    if (facing === 'down') {
      p.pill(headCx - 6.2, headCy - 1.2, 4.9, 3.4, 0.8, lens, frame, p.inkW * 0.9);
      p.pill(headCx + 1.3, headCy - 1.2, 4.9, 3.4, 0.8, lens, frame, p.inkW * 0.9);
      p.line(headCx - 1.3, headCy + 0.3, headCx + 1.3, headCy + 0.3, frame, p.inkW * 0.85);
      p.line(headCx - 5.3, headCy - 0.3, headCx - 3.9, headCy + 1.1, 'rgba(255,255,255,0.75)', p.inkW * 0.55);
      p.line(headCx + 2.2, headCy - 0.3, headCx + 3.6, headCy + 1.1, 'rgba(255,255,255,0.75)', p.inkW * 0.55);
    } else if (facing === 'right') {
      p.pill(headCx + 1.8, headCy - 1.2, 4.6, 3.4, 0.8, lens, frame, p.inkW * 0.9);
      p.line(headCx - 2.0, headCy + 0.3, headCx + 1.8, headCy + 0.3, frame, p.inkW * 0.72);
    } else if (facing === 'left') {
      p.pill(headCx - 6.4, headCy - 1.2, 4.6, 3.4, 0.8, lens, frame, p.inkW * 0.9);
      p.line(headCx - 1.8, headCy + 0.3, headCx + 2.0, headCy + 0.3, frame, p.inkW * 0.72);
    }
  } else if (acc === 'round_glasses' && pose !== 'tv') {
    const gold = '#c49335';
    const lens = 'rgba(186, 230, 253, 0.42)';
    if (facing === 'down') {
      p.dot(headCx - 3.4, headCy + 0.6, 2.2, lens, gold, p.inkW * 0.88);
      p.dot(headCx + 3.4, headCy + 0.6, 2.2, lens, gold, p.inkW * 0.88);
      p.line(headCx - 1.2, headCy + 0.6, headCx + 1.2, headCy + 0.6, gold, p.inkW * 0.82);
      p.dot(headCx - 4.1, headCy - 0.15, 0.5, 'rgba(255,255,255,0.82)');
      p.dot(headCx + 2.7, headCy - 0.15, 0.5, 'rgba(255,255,255,0.82)');
    } else if (facing === 'right') {
      p.dot(headCx + 3.8, headCy + 0.6, 2.1, lens, gold, p.inkW * 0.88);
      p.line(headCx - 1.8, headCy + 0.6, headCx + 1.7, headCy + 0.6, gold, p.inkW * 0.72);
    } else if (facing === 'left') {
      p.dot(headCx - 3.8, headCy + 0.6, 2.1, lens, gold, p.inkW * 0.88);
      p.line(headCx - 1.7, headCy + 0.6, headCx + 1.8, headCy + 0.6, gold, p.inkW * 0.72);
    }
  } else if (acc === 'headphones') {
    // Studio over-ear headphones matching REF: devs in ref_char_heights.jpg!
    if (facing === 'left' || facing === 'right') {
      const dir = facing === 'right' ? 1 : -1;
      const earX = headCx - dir * 1.4;
      p.arcStroke(earX, headCy - 0.5, headCx - dir * 0.4, headCy - 12.0, headCx + dir * 2.2, headCy - 8.6, '#273042', p.inkW * 1.65);
      p.arcStroke(earX, headCy - 1.0, headCx - dir * 0.2, headCy - 11.4, headCx + dir * 2.0, headCy - 8.5, '#64748b', p.inkW * 0.58);
      p.ellipse(earX, headCy + 1.0, 2.8, 3.8, '#1e2432', INK_COLOR, p.inkW * 0.9);
      p.ellipse(earX, headCy + 1.0, 1.5, 2.2, accent);
    } else {
      p.arcStroke(headCx - 8.2, headCy - 0.6, headCx, headCy - 13.6, headCx + 8.2, headCy - 0.6, '#273042', p.inkW * 1.65);
      p.arcStroke(headCx - 7.6, headCy - 1.2, headCx, headCy - 12.8, headCx + 7.6, headCy - 1.2, '#64748b', p.inkW * 0.58);
      p.pill(headCx - 9.8, headCy - 2.2, 3.4, 6.4, 1.5, '#1e2432', INK_COLOR, p.inkW * 0.88);
      p.pill(headCx + 6.4, headCy - 2.2, 3.4, 6.4, 1.5, '#1e2432', INK_COLOR, p.inkW * 0.88);
      p.pill(headCx - 9.1, headCy - 0.8, 1.5, 3.4, 0.7, accent);
      p.pill(headCx + 7.6, headCy - 0.8, 1.5, 3.4, 0.7, accent);
    }
  } else if (acc === 'cap') {
    const brim = adjustHex(accent, -26);
    const domeHi = mixHex(accent, '#ffffff', 0.24);
    p.shape(
      (ctx, sx, sy) => {
        ctx.moveTo(sx(headCx - 8.0), sy(headCy - 3.8));
        ctx.quadraticCurveTo(sx(headCx - 7.6), sy(headCy - 11.8), sx(headCx), sy(headCy - 11.8));
        ctx.quadraticCurveTo(sx(headCx + 7.6), sy(headCy - 11.8), sx(headCx + 8.0), sy(headCy - 3.8));
      },
      [headCx - 8.2, headCy - 11.8, 16.4, 8.0],
      accent,
      INK_COLOR,
      p.inkW * 0.94,
    );
    p.arcStroke(headCx - 4.0, headCy - 8.8, headCx, headCy - 10.2, headCx + 4.0, headCy - 8.8, domeHi, p.inkW * 0.78);
    if (facing === 'right') {
      p.pill(headCx - 0.8, headCy - 4.8, 11.8, 2.6, 1.2, brim, INK_COLOR, p.inkW * 0.88);
    } else if (facing === 'left') {
      p.pill(headCx - 11.0, headCy - 4.8, 11.8, 2.6, 1.2, brim, INK_COLOR, p.inkW * 0.88);
    } else {
      p.pill(headCx - 9.2, headCy - 4.8, 18.4, 2.6, 1.2, brim, INK_COLOR, p.inkW * 0.88);
    }
  } else if (acc === 'beanie') {
    const cuff = adjustHex(accent, -28);
    const pom = adjustHex(accent, 30);
    p.shape(
      (ctx, sx, sy) => {
        ctx.moveTo(sx(headCx - 7.8), sy(headCy - 3.4));
        ctx.quadraticCurveTo(sx(headCx - 7.6), sy(headCy - 11.8), sx(headCx), sy(headCy - 11.8));
        ctx.quadraticCurveTo(sx(headCx + 7.6), sy(headCy - 11.8), sx(headCx + 7.8), sy(headCy - 3.4));
      },
      [headCx - 8.0, headCy - 11.8, 16.0, 8.4],
      accent,
      INK_COLOR,
      p.inkW * 0.94,
    );
    p.pill(headCx - 8.4, headCy - 5.6, 16.8, 3.1, 1.3, cuff, INK_COLOR, p.inkW * 0.88);
    p.dot(headCx, headCy - 12.2, 2.2, pom, INK_COLOR, p.inkW * 0.82);
  } else if (acc === 'tie') {
    if (facing === 'down') {
      const tieShade = adjustHex(accent, -26);
      p.poly(
        [
          [-1.5, torsoTop + 1.0],
          [1.5, torsoTop + 1.0],
          [1.0, torsoTop + 3.4],
          [1.7, torsoTop + 10.6],
          [0, torsoTop + 13.4],
          [-1.7, torsoTop + 10.6],
          [-1.0, torsoTop + 3.4],
        ],
        accent,
        INK_COLOR,
        p.inkW * 0.74,
      );
      p.line(-0.3, torsoTop + 4.4, 0.3, torsoTop + 9.6, tieShade, p.inkW * 0.5);
    }
  } else if (acc === 'badge') {
    if (facing === 'down') {
      p.line(-2.2, torsoTop + 1.0, 3.2, torsoTop + 4.0, accent, p.inkW * 0.62);
      p.pill(1.8, torsoTop + 3.8, 4.0, 5.2, 0.8, '#f8f6f0', INK_COLOR, p.inkW * 0.76);
      p.pill(2.2, torsoTop + 4.2, 3.2, 1.4, 0.45, accent);
      p.line(2.6, torsoTop + 7.0, 5.0, torsoTop + 7.0, '#64748b', p.inkW * 0.55);
    } else if (facing === 'right') {
      p.pill(1.5, torsoTop + 4.2, 3.4, 4.6, 0.75, '#f8f6f0', INK_COLOR, p.inkW * 0.72);
    } else if (facing === 'left') {
      p.pill(-4.9, torsoTop + 4.2, 3.4, 4.6, 0.75, '#f8f6f0', INK_COLOR, p.inkW * 0.72);
    }
  }
}

// ============================================================================
// High-Craft Props: 26x22 Layered Doc Bundle, Coffee Mug, Controller, Cigarette
// ============================================================================

function drawFolderBundle(p, cx, bottomY, count, bundleKind, docColor) {
  // Bold 26x22px layered multi-sheet document bundle matching REF: courier!
  const safeCount = Math.max(2, Math.min(5, Math.floor(Number(count) || 3) + 1));
  const mainCol = bundleKind === 'rework'
    ? '#dc3b2f'
    : bundleKind === 'release'
      ? '#22a06b'
      : (normalizeHex(docColor) || '#3b82f6');
  const altCol = bundleKind === 'rework'
    ? '#f08c42'
    : bundleKind === 'release'
      ? '#34d399'
      : '#e2e8f0';

  const bw = 24.0;
  const fx = cx - bw * 0.5;
  const sheetStep = 3.2;

  for (let i = 0; i < safeCount; i += 1) {
    const sy = bottomY - i * sheetStep;
    const isTop = i === safeCount - 1;
    const isPaper = i % 2 === 1 && !isTop;
    const col = isPaper ? '#f4f1e8' : (isTop ? '#faf8f2' : (i === 0 ? mainCol : altCol));
    const edgeShade = isPaper ? '#cbd5e1' : adjustHex(col, -28);

    // 2.5D angled sheet stack with crisp white/colored paper strata
    p.pill(fx, sy - 4.8, bw, 5.2, 1.0, col, INK_COLOR, p.inkW * 0.82);
    p.line(fx + 1.4, sy - 1.5, fx + bw - 1.4, sy - 1.5, edgeShade, p.inkW * 0.55);
    p.line(fx + 1.8, sy - 3.4, fx + bw - 2.2, sy - 3.4, '#ffffff', p.inkW * 0.48);
  }

  // Top sheet accent binder strip & printed doc header lines
  const topY = bottomY - (safeCount - 1) * sheetStep - 4.8;
  p.pill(fx + 1.2, topY - 1.6, 8.2, 2.2, 0.7, mainCol, INK_COLOR, p.inkW * 0.68);
  p.line(fx + 3.2, topY + 2.0, fx + 15.0, topY + 2.0, '#64748b', p.inkW * 0.58);
  p.line(fx + 3.2, topY + 3.4, fx + 11.8, topY + 3.4, '#94a3b8', p.inkW * 0.52);

  if (bundleKind === 'rework') {
    p.dot(fx + bw - 4.2, topY + 2.5, 2.2, '#dc2626', '#fffdf7', p.inkW * 0.55);
  } else if (bundleKind === 'release') {
    p.dot(fx + bw - 4.2, topY + 2.5, 2.2, '#10b981', '#fef08a', p.inkW * 0.55);
  } else {
    p.pill(fx + bw - 6.6, topY + 1.4, 4.4, 2.4, 0.5, mainCol);
  }
}

function drawPropsAndRimLightLayer(
  p,
  avatar,
  facing,
  pose,
  frame,
  headCx,
  headCy,
  torsoTop,
  leanX,
  arms,
  docColor,
  isBoss,
  screenGlow,
  bundleCount,
  bundleKind,
) {
  const isTyping = pose === 'sit_type' || pose === 'boss_desk';

  // Directional flickering OLED TV / monitor rim light on head crown & shoulders
  const glowColor = screenGlow || (pose === 'tv' ? '#38bdf8' : null);
  if (glowColor && (isTyping || pose === 'tv')) {
    const flicker = 0.74 + 0.26 * Math.sin(frame * 0.52);
    const hiTint = mixHex(glowColor, '#ffffff', 0.45);
    if (pose === 'tv') {
      p.arcStroke(headCx - 1.0, headCy - 9.4, headCx + 6.8, headCy - 6.8, headCx + 8.6, headCy + 2.4, hiTint, p.inkW * (1.05 * flicker));
      p.arcStroke(2.2, torsoTop + 0.8, 7.6, torsoTop + 2.2, 10.6, torsoTop + 8.4, glowColor, p.inkW * (0.95 * flicker));
    } else {
      p.arcStroke(headCx - 6.4, headCy - 7.6, headCx, headCy - 10.6, headCx + 6.4, headCy - 7.6, hiTint, p.inkW * (0.95 * flicker));
      p.arcStroke(leanX - 8.4, torsoTop + 1.6, leanX - 4.0, torsoTop - 0.5, leanX - 0.5, torsoTop + 1.4, glowColor, p.inkW * 0.78);
      p.arcStroke(leanX + 0.5, torsoTop + 1.4, leanX + 4.0, torsoTop - 0.5, leanX + 8.4, torsoTop + 1.6, glowColor, p.inkW * 0.78);
    }
  }

  if (pose === 'tv') {
    // Dark glowing game controller held cleanly in hands toward OLED TV!
    const cx = 8.4;
    const cy = torsoTop + 8.4;
    p.pill(cx - 4.4, cy - 2.2, 8.8, 4.4, 1.8, '#1e293b', INK_COLOR, p.inkW * 0.82);
    p.dot(cx - 1.8, cy, 0.85, '#38bdf8');
    p.dot(cx + 1.8, cy - 0.5, 0.75, '#f59e0b');
    p.dot(cx + 2.5, cy + 0.8, 0.68, '#34d399');
  } else if (pose === 'coffee') {
    const hand = arms.frontArm ? arms.frontArm.ha : arms.rightArm.ha;
    const dir = facing === 'left' ? -1 : 1;
    const mx = hand[0] + dir * 1.4;
    const my = hand[1] - 3.0;
    // Ceramic mug handle + body + dark roast + rising steam wisps
    p.dot(mx + (dir < 0 ? 5.6 : -0.6), my + 3.2, 1.75, null, '#f5f1e8', p.inkW * 0.9);
    p.pill(mx - 0.4, my, 5.8, 6.2, 1.3, '#faf7f0', INK_COLOR, p.inkW * 0.86);
    p.ellipse(mx + 2.5, my + 1.1, 2.0, 0.75, '#593119');
    const steam = (frame % 10) * 0.65;
    p.dot(mx + 2.0 + Math.sin(frame * 0.28) * 1.0, my - 2.2 - steam, 1.4, 'rgba(248, 244, 236, 0.74)');
    p.dot(mx + 3.4 - Math.sin(frame * 0.28) * 1.1, my - 5.4 - steam * 0.9, 1.75, 'rgba(248, 244, 236, 0.46)');
  } else if (pose === 'watercooler') {
    const hand = arms.frontArm ? arms.frontArm.ha : arms.rightArm.ha;
    const mx = hand[0] - 2.0;
    const my = hand[1] - 3.0;
    p.poly([[mx, my], [mx + 4.4, my], [mx + 3.6, my + 5.2], [mx + 0.8, my + 5.2]], '#e0f2fe', INK_COLOR, p.inkW * 0.78);
    p.line(mx + 0.6, my + 1.6, mx + 3.8, my + 1.6, '#38bdf8', p.inkW * 0.65);
  } else if (pose === 'mailroom') {
    // Crisp manila folder/parcel sorted at chest
    p.pill(-5.6, torsoTop + 12.6, 11.2, 6.4, 1.0, '#f5e7c8', INK_COLOR, p.inkW * 0.78);
    p.line(-4.8, torsoTop + 13.8, 0, torsoTop + 16.4, '#b45309', p.inkW * 0.6);
    p.line(4.8, torsoTop + 13.8, 0, torsoTop + 16.4, '#b45309', p.inkW * 0.6);
  } else if (pose === 'smoke') {
    const hand = arms.frontArm ? arms.frontArm.ha : arms.rightArm.ha;
    const dir = facing === 'left' ? -1 : 1;
    const sx = dir > 0 ? hand[0] + 0.6 : hand[0] - 6.4;
    const sy = hand[1] - 0.8;
    // White cigarette + warm tan filter + pulsing glowing ember
    p.pill(sx, sy, 5.8, 1.5, 0.45, '#f6f2ea', INK_SOFT, p.inkW * 0.56);
    p.pill(dir > 0 ? sx : sx + 4.0, sy, 1.8, 1.5, 0.35, '#d98a4a');
    const emberX = dir > 0 ? sx + 5.8 : sx;
    const emberBoost = 0.75 + arms.smokeRaise * 0.55 + 0.22 * Math.sin(frame * 0.6);
    p.dot(emberX, sy + 0.75, 2.4 * emberBoost, 'rgba(255, 118, 42, 0.46)');
    p.dot(emberX, sy + 0.75, 1.15, '#ff6b2b');
    p.dot(emberX, sy + 0.75, 0.55, '#fef08a');

    // Continuous cigarette smoke trail + richer curling exhale puffs during exhale phase!
    const puff = (frame % 12) * 0.95;
    p.dot(emberX + dir * 0.8 + Math.sin(frame * 0.24) * 1.3, sy - 2.6 - puff, 1.8, 'rgba(220, 228, 242, 0.66)');
    p.dot(emberX + dir * 1.8 - Math.sin(frame * 0.24) * 1.6, sy - 7.0 - puff * 1.15, 2.5, 'rgba(212, 222, 238, 0.44)');
    p.dot(emberX + dir * 1.2 + Math.cos(frame * 0.2) * 1.8, sy - 12.2 - puff * 1.25, 3.1, 'rgba(202, 214, 232, 0.26)');

    if (arms.isExhaling) {
      const ex = headCx + dir * 4.4;
      const ey = headCy + 4.0;
      const exRise = ((frame % 14) / 14) * 15.0;
      p.dot(ex + dir * 2.2, ey - 1.5 - exRise * 0.6, 2.4, 'rgba(226, 232, 240, 0.62)');
      p.dot(ex + dir * 4.2 + Math.sin(frame * 0.3) * 1.8, ey - 6.0 - exRise, 3.4, 'rgba(214, 224, 238, 0.42)');
      p.dot(ex + dir * 3.6 - Math.cos(frame * 0.25) * 2.0, ey - 11.5 - exRise * 1.1, 4.2, 'rgba(203, 213, 225, 0.24)');
    }
  } else if (pose === 'celebrate') {
    const spark = frame % 2 === 0 ? 0 : -1.8;
    p.dot(headCx - 9.0, headCy - 11.0 + spark, 1.7, '#fde047');
    p.dot(headCx + 9.0, headCy - 12.0 - spark, 1.7, '#34d399');
  } else if (pose === 'alert') {
    const bounce = frame % 2 === 0 ? 0 : -1.8;
    const ay = headCy - 15.4 + bounce;
    p.dot(headCx, ay, 5.4, '#dc2626', INK_COLOR, p.inkW * 0.92);
    p.line(headCx, ay - 2.6, headCx, ay + 0.7, '#fffdf7', p.inkW * 1.25);
    p.dot(headCx, ay + 2.5, 0.95, '#fffdf7');
  }

  // Refined subtle gold lapel pin / crown emblem for Boss (sleek, never goofy chibi)
  if (isBoss) {
    if (facing === 'down') {
      p.dot(-4.4, torsoTop + 6.4, 1.15, '#f5c43d', INK_COLOR, p.inkW * 0.55);
    }
    const cy = headCy - 12.6;
    p.poly(
      [
        [headCx - 3.8, cy + 1.8],
        [headCx - 4.4, cy - 1.4],
        [headCx - 1.8, cy + 0.2],
        [headCx, cy - 2.4],
        [headCx + 1.8, cy + 0.2],
        [headCx + 4.4, cy - 1.4],
        [headCx + 3.8, cy + 1.8],
      ],
      '#f5c43d',
      INK_COLOR,
      p.inkW * 0.72,
    );
    p.dot(headCx, cy + 0.4, 0.75, '#38bdf8');
  }
}

// ============================================================================
// Full-Scale ~66px Horizontal Curled Side-Lying Nap Pose (matching REF: nap_bed!)
// ============================================================================

function drawHorizontalNapSprite(p, av, facing, frame, isBoss, ambient) {
  // facing === 'left' -> head rests peacefully on RIGHT pillow (~wx + 22),
  // torso & curled knees extend LEFT (~wx - 34 .. +16) covered naturally by nap_blanket mask!
  const headOnRight = facing === 'left';
  const dir = headOnRight ? 1 : -1;

  const skin = tintColor(av.skinTone, ambient, 0.65);
  const skinShade = adjustHex(skin, -24);
  const skinHi = mixHex(skin, '#ffffff', 0.22);
  const hair = tintColor(av.hairColor, ambient, 0.72);
  const hairHi = mixHex(hair, '#ffffff', 0.24);
  const hairShade = adjustHex(hair, -24);
  const top = tintColor(av.topColor, ambient, 0.86);
  const topShade = adjustHex(top, -28);
  const topHi = adjustHex(top, 24);
  const pants = tintColor(av.pantsColor, ambient, 0.85);
  const pantsShade = adjustHex(pants, -26);

  const breath = Math.sin(frame * 0.2) * 0.85;
  // Center body squarely along the upper mattress surface (world_y ~331..340) so head rests ON the beige pillow
  // (world_x ~782, y ~329) while lower torso & curled knees tuck naturally under nap_blanket (y >= 336)!
  const cy = -14.5;

  // Soft mattress shadow
  p.ellipse(-dir * 4.0, cy + 7.0, 26.0, 3.6, 'rgba(6, 10, 18, 0.22)');

  // 2-segment slightly bent horizontal curled legs tucked cleanly beneath nap_blanket!
  const hipPt = [-dir * 6.0, cy + 1.0];
  const kneeBack = [-dir * 16.5, cy - 1.5];
  const ankleBack = [-dir * 26.0, cy + 0.8];
  const kneeFront = [-dir * 16.0, cy + 3.2];
  const ankleFront = [-dir * 25.5, cy + 5.0];

  p.capsule(hipPt[0], hipPt[1] - 2.0, kneeBack[0], kneeBack[1], 3.4, 2.8, pantsShade, INK_COLOR, p.inkW * 0.88);
  p.capsule(kneeBack[0], kneeBack[1], ankleBack[0], ankleBack[1], 2.7, 2.2, pantsShade, INK_COLOR, p.inkW * 0.86);
  p.pill(ankleBack[0] - (headOnRight ? 4.4 : 0), ankleBack[1] - 2.6, 4.6, 5.4, 1.5, adjustHex(av.shoeColor, -20), INK_COLOR, p.inkW * 0.8);

  p.capsule(hipPt[0], hipPt[1] + 0.8, kneeFront[0], kneeFront[1], 3.6, 3.0, pants, INK_COLOR, p.inkW * 0.9);
  p.capsule(kneeFront[0], kneeFront[1], ankleFront[0], ankleFront[1], 2.9, 2.3, pants, INK_COLOR, p.inkW * 0.88);
  p.pill(ankleFront[0] - (headOnRight ? 4.6 : 0), ankleFront[1] - 2.6, 4.8, 5.6, 1.5, av.shoeColor, INK_COLOR, p.inkW * 0.84);

  // Horizontal side-lying torso with slow breathing chest rise
  const torsoLeft = headOnRight ? -7.5 : -14.5;
  p.pill(torsoLeft, cy - 6.8 + breath, 22.0, 12.6, 4.8, top, INK_COLOR, p.inkW);
  p.pill(torsoLeft + 1.8, cy + 2.6 + breath, 18.4, 2.6, 1.0, topShade);
  p.pill(torsoLeft + 2.4, cy - 5.6 + breath, 12.4, 2.6, 1.0, topHi);

  // Tucked bent arm resting under cheek / curled over chest
  const sleeve = av.topStyle === 'vest' ? '#e8e2d5' : top;
  const shArm = [dir * 10.5, cy - 2.0 + breath];
  const elArm = [dir * 5.2, cy + 4.0 + breath];
  const haArm = [dir * 14.2, cy + 0.6 + breath * 0.5];
  drawArticulatedArm(p, shArm, elArm, haArm, sleeve, topShade, topHi, skin, false);

  // Head resting squarely ON the painted RIGHT beige pillow (world ~(782, 329) when seatPoint is (758, 346))
  const hx = dir * 24.0;
  const hy = cy - 2.5 + breath * 0.35;

  if (av.hairStyle === 'wavy' || av.hairStyle === 'bob' || av.hairStyle === 'ponytail') {
    p.ellipse(hx + dir * 2.8, hy + 0.8, 8.0, 7.6, hairShade, INK_COLOR, p.inkW * 0.88);
  }

  p.ellipse(hx, hy, 8.2, 7.8, skin, INK_COLOR, p.inkW);
  p.ellipse(hx + dir * 1.2, hy - 3.0, 3.0, 1.4, skinHi);
  p.ellipse(hx - dir * 1.0, hy + 4.8, 3.6, 1.5, skinShade);
  p.ellipse(hx - dir * 2.4, hy + 2.4, 2.0, 1.1, 'rgba(232, 118, 112, 0.32)');

  // Peaceful closed sleeping eyelids & gentle smile
  p.arcStroke(hx - 4.6, hy + 0.2, hx - 3.1, hy + 1.7, hx - 1.5, hy + 0.2, '#141824', p.inkW * 0.9);
  p.arcStroke(hx + 1.5, hy + 0.2, hx + 3.1, hy + 1.7, hx + 4.6, hy + 0.2, '#141824', p.inkW * 0.9);
  p.arcStroke(hx - 1.4, hy + 3.6, hx, hy + 4.5, hx + 1.4, hy + 3.6, '#8c5346', p.inkW * 0.68);

  // Layered hair cap resting against pillow
  p.shape(
    (ctx, sx, sy) => {
      if (headOnRight) {
        ctx.moveTo(sx(hx + 7.8), sy(hy + 2.4));
        ctx.quadraticCurveTo(sx(hx + 9.4), sy(hy - 8.2), sx(hx + 0.4), sy(hy - 8.8));
        ctx.quadraticCurveTo(sx(hx - 7.6), sy(hy - 8.4), sx(hx - 7.8), sy(hy - 2.4));
        ctx.quadraticCurveTo(sx(hx - 2.0), sy(hy - 3.8), sx(hx + 2.4), sy(hy - 2.6));
        ctx.quadraticCurveTo(sx(hx + 6.0), sy(hy - 1.2), sx(hx + 7.8), sy(hy + 2.4));
      } else {
        ctx.moveTo(sx(hx - 7.8), sy(hy + 2.4));
        ctx.quadraticCurveTo(sx(hx - 9.4), sy(hy - 8.2), sx(hx - 0.4), sy(hy - 8.8));
        ctx.quadraticCurveTo(sx(hx + 7.6), sy(hy - 8.4), sx(hx + 7.8), sy(hy - 2.4));
        ctx.quadraticCurveTo(sx(hx + 2.0), sy(hy - 3.8), sx(hx - 2.4), sy(hy - 2.6));
        ctx.quadraticCurveTo(sx(hx - 6.0), sy(hy - 1.2), sx(hx - 7.8), sy(hy + 2.4));
      }
    },
    [hx - 8.8, hy - 8.8, 17.6, 11.2],
    hair,
    INK_COLOR,
    p.inkW * 0.92,
  );
  p.arcStroke(hx - 4.2, hy - 5.4, hx, hy - 7.2, hx + 4.2, hy - 5.4, hairHi, p.inkW * 0.82);

  if (av.hairStyle === 'bun') {
    p.ellipse(hx + dir * 8.2, hy - 3.8, 3.0, 3.4, hair, INK_COLOR, p.inkW * 0.86);
  }
  if (av.accessory === 'beanie') {
    p.pill(hx - 7.6, hy - 8.4, 15.2, 4.0, 1.8, av.accentColor || '#38bdf8', INK_COLOR, p.inkW * 0.84);
  } else if (av.accessory === 'headphones') {
    p.pill(hx - 1.8, hy - 1.6, 3.6, 5.4, 1.5, '#1e2430', INK_COLOR, p.inkW * 0.84);
  }
  if (isBoss) {
    p.poly(
      [[hx - 3.6, hy - 8.0], [hx - 4.2, hy - 11.2], [hx - 1.6, hy - 9.6], [hx, hy - 12.2], [hx + 1.6, hy - 9.6], [hx + 4.2, hy - 11.2], [hx + 3.6, hy - 8.0]],
      '#f5c43d',
      INK_COLOR,
      p.inkW * 0.76,
    );
  }

  // Soft drifting Zzz glyph above sleeper head
  const bob = Math.sin(frame * 0.32) * 1.6;
  const zx = hx - dir * 3.8;
  const zy = hy - 12.0 + bob;
  p.line(zx, zy, zx + 4.0, zy, '#93c5fd', p.inkW * 0.85);
  p.line(zx + 4.0, zy, zx, zy + 3.6, '#93c5fd', p.inkW * 0.85);
  p.line(zx, zy + 3.6, zx + 4.0, zy + 3.6, '#93c5fd', p.inkW * 0.85);
  p.line(zx + 5.0, zy - 4.4, zx + 8.0, zy - 4.4, '#bfdbfe', p.inkW * 0.72);
  p.line(zx + 8.0, zy - 4.4, zx + 5.0, zy - 1.8, '#bfdbfe', p.inkW * 0.72);
  p.line(zx + 5.0, zy - 1.8, zx + 8.0, zy - 1.8, '#bfdbfe', p.inkW * 0.72);
}

// ============================================================================
// Public Paper-Doll Sprite Entrypoint (64px Standing / 54px Seated at scale=1)
// ============================================================================

export function drawPaperDollSprite(ctx, wx, wy, avatar, anim = {}) {
  if (!ctx || typeof ctx.fillRect !== 'function') return;
  const av = avatar && typeof avatar === 'object' ? avatar : composeAvatar('default');
  const opts = anim && typeof anim === 'object' ? anim : {};

  // v8 Cohesive Hybrid Hand-Drawn Engine:
  //   1) Seated work poses (inChair === true) -> Unified Hand-Drawn 5-Emotion Chair-Actor (office-rig.js)
  //   2) Standing / walking / coffee / tv / smoke / nap / portraits -> Cohesive 4-Phase Hand-Drawn Sprites
  //   3) Headless Node / loading fallback -> Cel-shaded vector fallback
  if (opts.forceVector !== true) {
    const baseScale = Number(opts.scale) > 0 ? Number(opts.scale) : 1.0;
    const normPose = normalizePose(opts.pose);
    const rigInChair = (normPose === 'tv' || normPose === 'coffee' || normPose === 'nap' || normPose === 'smoke')
      ? false
      : opts.inChair;
    const rigDrawn = drawRigCharacter(ctx, wx, wy, av, {
      facing: opts.facing,
      pose: opts.pose,
      emotion: opts.emotion,
      inChair: rigInChair,
      chairStyle: opts.chairStyle,
      timeSec: opts.timeSec,
      frame: opts.frame,
      seedOffset: opts.seedOffset,
      scale: baseScale * CHAIR_RIG_SCALE_RATIO,
      screenGlow: opts.screenGlow,
      docCount: opts.docCount ?? opts.bundleCount ?? 2,
      rigAssets: opts.rigAssets,
      isBoss: opts.isBoss !== undefined ? Boolean(opts.isBoss) : av.role === 'boss',
      drawTrace: opts.drawTrace,
    });
    if (rigDrawn) return;
    if (tryDrawHandPaintedSprite(ctx, wx, wy, av, opts)) {
      return;
    }
  }

  const facing =
    opts.facing === 'up' || opts.facing === 'left' || opts.facing === 'right'
      ? opts.facing
      : 'down';
  const pose = normalizePose(opts.pose);
  const frame = Math.max(0, Math.floor(Number(opts.frame) || 0));
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1.0;
  const docColor = opts.docColor || av.accentColor || '#3b82f6';
  const bundleCount = Number.isFinite(opts.bundleCount) ? opts.bundleCount : 2;
  const bundleKind = typeof opts.bundleKind === 'string' ? opts.bundleKind : 'normal';
  const isBoss = opts.isBoss !== undefined ? Boolean(opts.isBoss) : av.role === 'boss';
  const screenGlow = normalizeHex(opts.screenGlow);
  const ambient = resolveAmbientTint(opts.ambientTint);

  const hasSave = typeof ctx.save === 'function' && typeof ctx.restore === 'function';
  if (hasSave) ctx.save();
  if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  if ('lineJoin' in ctx) ctx.lineJoin = 'round';
  if ('lineCap' in ctx) ctx.lineCap = 'round';

  const p = createPainter(ctx, wx, wy, scale);

  if (pose === 'nap') {
    drawHorizontalNapSprite(p, av, facing, frame, isBoss, ambient);
    if (hasSave) ctx.restore();
    return;
  }

  // Smooth 6-frame fluid walk cycle (calm half-rate stride for Boss)
  const effectiveWalkFrame = isBoss ? Math.floor(frame / 2) : frame;
  const walkPhase = ((effectiveWalkFrame % 6) / 6) * Math.PI * 2;
  const isWalking = pose === 'walk' || pose === 'carry_doc';
  const walkBob = isWalking ? -Math.abs(Math.sin(walkPhase)) * 1.8 : 0;
  const celebrateJump = pose === 'celebrate' ? -Math.abs(Math.sin(frame * 0.48)) * 4.5 : 0;
  const idleBreath =
    pose === 'idle' || pose === 'smoke' || pose === 'tv' || pose === 'coffee' || pose === 'watercooler' || pose === 'mailroom'
      ? Math.sin(frame * 0.24) * 0.55
      : 0;

  // Seated vertical grounding (~54px seated height vs ~63px standing height!)
  const sitDrop =
    pose === 'boss_desk'
      ? 9.0
      : pose === 'sit_type'
        ? 8.0
        : pose === 'tv'
          ? 10.5
          : pose === 'coffee'
            ? 7.2
            : pose === 'mailroom'
              ? 4.0
              : 0;

  const bodyDrop = walkBob + celebrateJump + sitDrop + idleBreath;
  const dir = facing === 'right' ? 1 : facing === 'left' ? -1 : 0;
  const leanX =
    pose === 'dropoff'
      ? dir * 3.8
      : pose === 'carry_doc'
        ? dir * 2.0
        : pose === 'sit_type' && dir !== 0
          ? dir * 2.4
          : pose === 'coffee' && dir !== 0
            ? dir * 1.4
            : 0;

  const torsoTop = -42.8 + bodyDrop;
  const headCx = leanX * 1.15;
  const headCy = -53.2 + bodyDrop;

  const topCol = tintColor(av.topColor, ambient, 0.9);
  const sleeveBase = av.topStyle === 'vest' ? tintColor('#ece7dc', ambient, 0.65) : topCol;
  const sleeveShade = adjustHex(sleeveBase, -26);
  const sleeveHi = adjustHex(sleeveBase, 24);
  const skin = tintColor(av.skinTone, ambient, 0.65);
  const cuffCol = av.topStyle === 'shirt' || av.topStyle === 'blazer' ? '#f4f0e8' : null;

  const arms = computePoseArmKinematics(facing, pose, walkPhase, frame, torsoTop, leanX);

  // 1. Contact ground shadow
  drawShadowLayer(p, isBoss, pose);

  // 2. Back courier backpack (when side/front) & back arm behind torso
  if (facing !== 'up') {
    drawCourierBackpack(p, av, facing, torsoTop, leanX, ambient);
  }
  if (arms.backArm) {
    drawArticulatedArm(p, arms.backArm.sh, arms.backArm.el, arms.backArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, true, cuffCol);
  }

  // 3. 2-segment articulated legs & detailed shoes
  drawLegsLayer(p, av, facing, pose, walkPhase, bodyDrop, leanX, ambient);

  // 4. Back hair behind neck/shoulders
  drawBackHairLayer(p, av, facing, headCx, headCy, ambient);

  // 5. Tailored torso garment
  drawTorsoGarment(p, av, facing, pose, torsoTop, leanX, ambient);

  // 6. Front backpack view when facing 'up'
  if (facing === 'up') {
    drawCourierBackpack(p, av, facing, torsoTop, leanX, ambient);
  }

  // 7. Anatomical head, face, layered hair & accessories
  drawHeadAndFaceLayer(p, av, facing, pose, frame, headCx, headCy, ambient, screenGlow);
  drawHairLayer(p, av, facing, pose, headCx, headCy, ambient);
  drawAccessoryLayer(p, av, facing, pose, headCx, headCy, torsoTop);

  // 8. Front/near arms + carried folder bundle (cradled cleanly between arms!)
  if (pose === 'carry_doc' || pose === 'dropoff') {
    const bundleCx = facing === 'right' ? leanX + 12.2 : facing === 'left' ? leanX - 12.2 : 0;
    const bundleBottomY = torsoTop + (pose === 'dropoff' ? 21.0 : 17.0);
    if (facing !== 'up') {
      drawFolderBundle(p, bundleCx, bundleBottomY, bundleCount, bundleKind, docColor);
    }
    if (arms.frontArm) {
      drawArticulatedArm(p, arms.frontArm.sh, arms.frontArm.el, arms.frontArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, false, cuffCol);
    } else {
      drawArticulatedArm(p, arms.leftArm.sh, arms.leftArm.el, arms.leftArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, false, cuffCol);
      drawArticulatedArm(p, arms.rightArm.sh, arms.rightArm.el, arms.rightArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, false, cuffCol);
    }
    if (facing === 'up') {
      drawFolderBundle(p, bundleCx, bundleBottomY - 2.0, bundleCount, bundleKind, docColor);
    }
  } else {
    if (arms.frontArm) {
      drawArticulatedArm(p, arms.frontArm.sh, arms.frontArm.el, arms.frontArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, false, cuffCol);
    } else if (arms.leftArm && arms.rightArm) {
      drawArticulatedArm(p, arms.leftArm.sh, arms.leftArm.el, arms.leftArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, false, cuffCol);
      drawArticulatedArm(p, arms.rightArm.sh, arms.rightArm.el, arms.rightArm.ha, sleeveBase, sleeveShade, sleeveHi, skin, false, cuffCol);
    }
  }

  // 9. Props, emotes, cigarette smoke cycle, coffee steam & directional screen rim glow
  drawPropsAndRimLightLayer(
    p,
    av,
    facing,
    pose,
    frame,
    headCx,
    headCy,
    torsoTop,
    leanX,
    arms,
    docColor,
    isBoss,
    screenGlow,
    bundleCount,
    bundleKind,
  );

  if (hasSave) ctx.restore();
}
