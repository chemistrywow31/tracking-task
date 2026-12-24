// Cohesive Hybrid Hand-Drawn 5-Emotion Chair-Actor & Independent Empty Chair Engine (v8).
// Pure ES Module: zero top-level DOM reads, zero unsafe HTML injection, zero external URLs, zero emoji.
// Seated work poses (inChair === true) render unified hand-drawn Person-in-Chair PNGs (staff, 5 special characters
// and the Default Boss with his review / stamp / coffee desk actions)
// with luminance-preserving 5-zone recoloring (protecting the dark-charcoal swivel chair) and
// smooth whole-unit 60fps micro-physics around the caster base (zero body-part detachment!).
// Non-chair poses (walk, idle, coffee, tv, smoke, nap, portraits) defer cleanly to office-avatar.js
// cohesive 4-phase hand-drawn sprites (zero detached skeletal bone cutouts, zero double bar stools!).

const RAD2DEG = 180 / Math.PI;
const RECOLOR_CACHE_LIMIT = 360;

export const RIG_BASE_SCALE = 0.415;
export const CHAIR_ACTOR_SCALE = 0.59;

export const SEAT_EMOTIONS = Object.freeze([
  'rush',
  'think',
  'frustrated',
  'happy',
  'rock',
]);

export const CHAIR_ACTION_CHARS = Object.freeze([
  'base',
  'cloud',
  'tifa',
  'mj',
  'heisenberg',
  'saul',
  'kurisu',
  'kyouma',
  'gon',
  'killua',
  'hisoka',
  'chrollo',
  'eren',
  'mikasa',
  'levi',
  'gojo',
  'yuji',
  'bikini_fish',
]);

export const CHAIR_ACTION_DIRS = Object.freeze([
  'down',
  'up',
]);

const SEAT_EMOTION_SET = new Set(SEAT_EMOTIONS);

// Default Boss chair-actors: front-facing only, one recolorable base + _z pair per action. Beyond the staff emotions
// the Boss has three desk actions of his own; anyone without that art shows the staff emotion listed here instead.
export const BOSS_CHAIR_ACTIONS = Object.freeze([
  'rock',
  'rush',
  'think',
  'happy',
  'coffee',
  'review',
  'stamp',
]);
export const SEAT_ACTION_FALLBACKS = Object.freeze({ review: 'think', stamp: 'happy', coffee: 'rock' });

const BOSS_CHAIR_ACTION_SET = new Set(BOSS_CHAIR_ACTIONS);

function normalizeSeatAction(raw) {
  const action = String(raw || '').toLowerCase();
  return SEAT_EMOTION_SET.has(action) || BOSS_CHAIR_ACTION_SET.has(action) ? action : 'rush';
}

// Independent decoupled empty-chair furniture props (rendered ONLY when seat is unoccupied!)
export const EMPTY_CHAIR_MANIFEST = Object.freeze({
  'furniture/chair_base': '/assets/office/rig/furniture/chair_base.png',
  'furniture/chair_back': '/assets/office/rig/furniture/chair_back.png',
  'furniture/chair_empty_front': '/assets/office/rig/furniture/chair_empty_front.png',
  'furniture/chair_empty_back': '/assets/office/rig/furniture/chair_empty_back.png',
  'furniture/chair_empty_left': '/assets/office/rig/furniture/chair_empty_left.png',
  'furniture/exec_backrest': '/assets/office/rig/furniture/exec_backrest.png',
});

// Complete Unified Hand-Drawn Chair-Actor Manifest (/assets/office/sprites/chair_actions/**)
// - Base recolorable: 5 emotions x 2 dirs x (base + _z) = 20 PNGs
// - 17 Special Chars (CHAIR_ACTION_CHARS without 'base'): 17 chars x 5 emotions x 2 dirs = 170 PNGs
// - Left-facing Window-Column seated Chair-Actors (base + 17 special chars): 18 PNGs
// - Default Boss recolorable: 7 actions x (base + _z) = 14 PNGs
function buildChairActionManifest() {
  const out = {};
  for (let ei = 0; ei < SEAT_EMOTIONS.length; ei += 1) {
    const emotion = SEAT_EMOTIONS[ei];
    for (let di = 0; di < CHAIR_ACTION_DIRS.length; di += 1) {
      const dir = CHAIR_ACTION_DIRS[di];
      const baseStem = `base_${emotion}_${dir}`;
      out[`chair_actions/${baseStem}`] = `/assets/office/sprites/chair_actions/${baseStem}.png`;
      out[`chair_actions/${baseStem}_z`] = `/assets/office/sprites/chair_actions/${baseStem}_z.png`;
      for (let ci = 1; ci < CHAIR_ACTION_CHARS.length; ci += 1) {
        const cid = CHAIR_ACTION_CHARS[ci];
        const stem = `${cid}_${emotion}_${dir}`;
        out[`chair_actions/${stem}`] = `/assets/office/sprites/chair_actions/${stem}.png`;
      }
    }
  }
  for (let ci = 0; ci < CHAIR_ACTION_CHARS.length; ci += 1) {
    const cid = CHAIR_ACTION_CHARS[ci];
    out[`chair_actions/${cid}_work_left`] = `/assets/office/sprites/chair_actions/${cid}_work_left.png`;
  }
  for (let bi = 0; bi < BOSS_CHAIR_ACTIONS.length; bi += 1) {
    const stem = `boss_${BOSS_CHAIR_ACTIONS[bi]}_down`;
    out[`chair_actions/${stem}`] = `/assets/office/sprites/chair_actions/${stem}.png`;
    out[`chair_actions/${stem}_z`] = `/assets/office/sprites/chair_actions/${stem}_z.png`;
  }
  return Object.freeze(out);
}

export const CHAIR_ACTION_MANIFEST = buildChairActionManifest();

export const OFFICE_RIG_MANIFEST = Object.freeze({
  ...EMPTY_CHAIR_MANIFEST,
  ...CHAIR_ACTION_MANIFEST,
});

const RIG_ASSET_KEYS = Object.freeze(Object.keys(OFFICE_RIG_MANIFEST));

// Declarative Special Character Skin Registry (v8 Cohesive Chair-Actors & 4-Dir Sprites)
export const OFFICE_RIG_SKINS = Object.freeze({
  cloud: Object.freeze({ id: 'cloud', chairPrefix: 'chair_actions/cloud', spritePrefix: 'cloud' }),
  tifa: Object.freeze({ id: 'tifa', chairPrefix: 'chair_actions/tifa', spritePrefix: 'tifa' }),
  mj: Object.freeze({ id: 'mj', chairPrefix: 'chair_actions/mj', spritePrefix: 'mj' }),
  heisenberg: Object.freeze({ id: 'heisenberg', chairPrefix: 'chair_actions/heisenberg', spritePrefix: 'heisenberg' }),
  saul: Object.freeze({ id: 'saul', chairPrefix: 'chair_actions/saul', spritePrefix: 'saul' }),
  kurisu: Object.freeze({ id: 'kurisu', chairPrefix: 'chair_actions/kurisu', spritePrefix: 'kurisu' }),
  kyouma: Object.freeze({ id: 'kyouma', chairPrefix: 'chair_actions/kyouma', spritePrefix: 'kyouma' }),
  gon: Object.freeze({ id: 'gon', chairPrefix: 'chair_actions/gon', spritePrefix: 'gon' }),
  killua: Object.freeze({ id: 'killua', chairPrefix: 'chair_actions/killua', spritePrefix: 'killua' }),
  hisoka: Object.freeze({ id: 'hisoka', chairPrefix: 'chair_actions/hisoka', spritePrefix: 'hisoka' }),
  chrollo: Object.freeze({ id: 'chrollo', chairPrefix: 'chair_actions/chrollo', spritePrefix: 'chrollo' }),
  eren: Object.freeze({ id: 'eren', chairPrefix: 'chair_actions/eren', spritePrefix: 'eren' }),
  mikasa: Object.freeze({ id: 'mikasa', chairPrefix: 'chair_actions/mikasa', spritePrefix: 'mikasa' }),
  levi: Object.freeze({ id: 'levi', chairPrefix: 'chair_actions/levi', spritePrefix: 'levi' }),
  gojo: Object.freeze({ id: 'gojo', chairPrefix: 'chair_actions/gojo', spritePrefix: 'gojo' }),
  yuji: Object.freeze({ id: 'yuji', chairPrefix: 'chair_actions/yuji', spritePrefix: 'yuji' }),
  bikini_fish: Object.freeze({ id: 'bikini_fish', chairPrefix: 'chair_actions/bikini_fish', spritePrefix: 'bikini_fish' }),
});

// Baseline luminances calibrated to base_*_down/up.png in chair_actions/
// (zone 0 = dark-charcoal swivel chair, dark ink outlines, anime eyes & pink blush — 100% untouched!).
const CHAIR_ZONE_REFS = Object.freeze({
  skin: Object.freeze({ zone: 50, refLum: 220.0 }),
  hair: Object.freeze({ zone: 100, refLum: 140.0 }),
  top: Object.freeze({ zone: 150, refLum: 218.0 }),
  pants: Object.freeze({ zone: 200, refLum: 118.0 }),
  shoes: Object.freeze({ zone: 250, refLum: 114.0 }),
});

// The Default Boss art is blond (median hair luminance ~182, against ~138 for the chestnut staff art): its hair
// uses the stand / walk sheets' reference so a custom hair color comes out the same seated as on his feet.
export const BOSS_CHAIR_ZONE_REFS = Object.freeze({
  ...CHAIR_ZONE_REFS,
  hair: Object.freeze({ zone: 100, refLum: 186.0 }),
});

// ============================================================================
// Runtime Asset Bank & Cached 5-Zone Chair-Actor Recoloring
// ============================================================================

const rigBank = {
  started: false,
  images: Object.create(null),
  rawChairPairs: Object.create(null), // `base_${emotion}_${dir}` -> { w, h, baseData, zoneData }
  recolorCache: new Map(),
  listeners: new Set(),
};

function isImgReady(img) {
  return Boolean(img && img.complete && Number(img.naturalWidth || img.width || 0) > 0);
}

function notifyRigListeners() {
  for (const fn of rigBank.listeners) {
    try { fn(); } catch { /* ignore listener error */ }
  }
}

export function onRigAssetsReady(fn) {
  if (typeof fn !== 'function') return () => {};
  rigBank.listeners.add(fn);
  return () => rigBank.listeners.delete(fn);
}

export function preloadRigAssets() {
  if (typeof globalThis === 'undefined' || typeof globalThis.Image !== 'function') {
    return { supported: false, count: RIG_ASSET_KEYS.length };
  }
  if (rigBank.started) {
    return { supported: true, count: RIG_ASSET_KEYS.length };
  }
  rigBank.started = true;
  const ImgCtor = globalThis.Image;
  for (let i = 0; i < RIG_ASSET_KEYS.length; i += 1) {
    const key = RIG_ASSET_KEYS[i];
    const img = new ImgCtor();
    img.decoding = 'async';
    img.onload = notifyRigListeners;
    img.onerror = () => {
      rigBank.images[key] = null;
    };
    img.src = OFFICE_RIG_MANIFEST[key];
    rigBank.images[key] = img;
  }
  return { supported: true, count: RIG_ASSET_KEYS.length };
}

export function getRigAsset(key, injectedBank = null) {
  if (injectedBank && injectedBank[key]) {
    const img = injectedBank[key];
    return isImgReady(img) ? img : null;
  }
  if (!rigBank.started && typeof globalThis !== 'undefined' && typeof globalThis.Image === 'function') {
    preloadRigAssets();
  }
  const img = rigBank.images[key];
  return isImgReady(img) ? img : null;
}

// 'ready' once decoded, 'pending' while the request is in flight, 'failed' when it errored or cannot load here
function rigAssetState(key) {
  getRigAsset(key);
  const img = rigBank.images[key];
  if (!img) return 'failed';
  return isImgReady(img) ? 'ready' : 'pending';
}

function normalizeHex(hex) {
  if (typeof hex !== 'string') return null;
  const s = hex.trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : null;
}

function hexToRgb(hex, fallback = '#f5cca9') {
  const n = parseInt((normalizeHex(hex) || fallback).slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function createOffscreenScratch(w, h, ctx) {
  if (typeof globalThis !== 'undefined' && typeof globalThis.OffscreenCanvas === 'function') {
    try { return new globalThis.OffscreenCanvas(w, h); } catch { /* fallback */ }
  }
  const doc = ctx?.canvas?.ownerDocument || null;
  if (doc && typeof doc.createElement === 'function') {
    const c = doc.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

export function recolorChairActorPixels(baseRgba, zoneRgba, avatar, zoneRefs = CHAIR_ZONE_REFS) {
  const len = baseRgba.length;
  const out = new Uint8ClampedArray(len);
  const skinRgb = hexToRgb(avatar?.skinTone, '#f5cca9');
  const hairRgb = hexToRgb(avatar?.hairColor, '#3d291c');
  const topRgb = hexToRgb(avatar?.topColor, '#2b5ca8');
  const pantsRgb = hexToRgb(avatar?.pantsColor, '#263142');
  const shoeRgb = hexToRgb(avatar?.shoeColor, '#22201e');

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
      refLum = zoneRefs.skin.refLum;
    } else if (z >= 85 && z <= 115) {
      targetRgb = hairRgb;
      refLum = zoneRefs.hair.refLum;
    } else if (z >= 135 && z <= 165) {
      targetRgb = topRgb;
      refLum = zoneRefs.top.refLum;
    } else if (z >= 185 && z <= 215) {
      targetRgb = pantsRgb;
      refLum = zoneRefs.pants.refLum;
    } else if (z >= 235 && z <= 255) {
      targetRgb = shoeRgb;
      refLum = zoneRefs.shoes.refLum;
    }

    if (!targetRgb) {
      // Zone 0: dark-charcoal swivel chair, outlines, anime eyes & blush remain 100% untouched!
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

// Synthesize a clean 5-zone recolor mask from base_work_left.png (128x136) so regular avatars
// sitting at Window-Left pods take their exact skin/hair/top/pants colors while keeping the
// dark-charcoal swivel chair, caster wheels, anime eye & ink outlines 100% untouched.
function synthesizeLeftWorkZoneData(baseRgba, w, h) {
  const zone = new Uint8ClampedArray(baseRgba.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const a = baseRgba[idx + 3];
      if (a < 20) continue;
      const r = baseRgba[idx];
      const g = baseRgba[idx + 1];
      const b = baseRgba[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;

      let z = 0;
      if (lum < 72 || y >= 116) {
        // Dark ink outlines, shoes & swivel caster base -> keep untouched
        z = 0;
      } else if (y < 92 && r >= 178 && g >= 130 && b >= 96 && (r - b) >= 34 && b < 205) {
        // Warm peach skin (face & hands, excluding white sclera)
        z = 50;
      } else if (y < 64 && (r - b) >= 28 && r >= 82 && lum <= 200) {
        // Warm chestnut hair
        z = 100;
      } else if (y >= 54 && y <= 94 && x <= 83 && sat <= 18 && lum >= 96 && lum <= 215) {
        // Neutral light-medium grey hoodie (strictly left of chair backrest at x >= 84!)
        z = 150;
      } else if (y >= 92 && y <= 118 && x <= 74 && sat <= 18 && lum >= 76 && lum <= 148) {
        // Medium slate pants (strictly left of chair seat/armrest!)
        z = 200;
      }

      if (z > 0) {
        zone[idx] = z;
        zone[idx + 1] = z;
        zone[idx + 2] = z;
        zone[idx + 3] = 255;
      }
    }
  }
  return zone;
}

function getRecoloredLeftChairActor(av, ctx, injectedBank = null) {
  const stem = 'base_work_left';
  const baseKey = `chair_actions/${stem}`;
  const baseImg = getRigAsset(baseKey, injectedBank);
  if (!baseImg) return null;
  if (injectedBank) return baseImg;

  const skin = normalizeHex(av?.skinTone) || '#f5cca9';
  const hair = normalizeHex(av?.hairColor) || '#3d291c';
  const top = normalizeHex(av?.topColor) || '#2b5ca8';
  const pants = normalizeHex(av?.pantsColor) || '#263142';
  const shoe = normalizeHex(av?.shoeColor) || '#22201e';

  const cacheKey = `${stem}|${skin}|${hair}|${top}|${pants}|${shoe}`;
  const cached = rigBank.recolorCache.get(cacheKey);
  if (cached) return cached;

  let raw = rigBank.rawChairPairs[stem];
  if (!raw) {
    const w = Number(baseImg.naturalWidth || baseImg.width || 0);
    const h = Number(baseImg.naturalHeight || baseImg.height || 0);
    if (w <= 0 || h <= 0) return baseImg;
    const sc = createOffscreenScratch(w, h, ctx);
    if (!sc) return baseImg;
    const sctx = sc.getContext && sc.getContext('2d', { willReadFrequently: true });
    if (!sctx || typeof sctx.drawImage !== 'function' || typeof sctx.getImageData !== 'function') return baseImg;
    try {
      sctx.clearRect(0, 0, w, h);
      sctx.drawImage(baseImg, 0, 0, w, h);
      const baseData = sctx.getImageData(0, 0, w, h).data;
      const zoneData = synthesizeLeftWorkZoneData(baseData, w, h);
      raw = { w, h, baseData, zoneData };
      rigBank.rawChairPairs[stem] = raw;
    } catch {
      return baseImg;
    }
  }

  const outCanvas = createOffscreenScratch(raw.w, raw.h, ctx);
  if (!outCanvas) return baseImg;
  const octx = outCanvas.getContext && outCanvas.getContext('2d');
  if (!octx || typeof octx.createImageData !== 'function' || typeof octx.putImageData !== 'function') return baseImg;

  const pixels = recolorChairActorPixels(raw.baseData, raw.zoneData, {
    skinTone: skin,
    hairColor: hair,
    topColor: top,
    pantsColor: pants,
    shoeColor: shoe,
  });
  const imgData = octx.createImageData(raw.w, raw.h);
  imgData.data.set(pixels);
  octx.putImageData(imgData, 0, 0);

  if (rigBank.recolorCache.size >= RECOLOR_CACHE_LIMIT) {
    const oldest = rigBank.recolorCache.keys().next().value;
    rigBank.recolorCache.delete(oldest);
  }
  rigBank.recolorCache.set(cacheKey, outCanvas);
  return outCanvas;
}

// stem names a base + _z pair under chair_actions/ (base_<emotion>_<dir> or boss_<action>_down)
function getRecoloredChairActor(stem, av, ctx, injectedBank = null, zoneRefs = CHAIR_ZONE_REFS) {
  const baseKey = `chair_actions/${stem}`;
  const zoneKey = `chair_actions/${stem}_z`;
  const baseImg = getRigAsset(baseKey, injectedBank);
  if (!baseImg) return null;
  if (injectedBank) return baseImg;

  const zoneImg = getRigAsset(zoneKey, injectedBank);
  if (!zoneImg) return baseImg;

  const skin = normalizeHex(av?.skinTone) || '#f5cca9';
  const hair = normalizeHex(av?.hairColor) || '#3d291c';
  const top = normalizeHex(av?.topColor) || '#2b5ca8';
  const pants = normalizeHex(av?.pantsColor) || '#263142';
  const shoe = normalizeHex(av?.shoeColor) || '#22201e';

  const cacheKey = `${stem}|${skin}|${hair}|${top}|${pants}|${shoe}`;
  const cached = rigBank.recolorCache.get(cacheKey);
  if (cached) return cached;

  let raw = rigBank.rawChairPairs[stem];
  if (!raw) {
    const w = Number(baseImg.naturalWidth || baseImg.width || 0);
    const h = Number(baseImg.naturalHeight || baseImg.height || 0);
    if (w <= 0 || h <= 0) return baseImg;
    const sc = createOffscreenScratch(w, h, ctx);
    if (!sc) return baseImg;
    const sctx = sc.getContext && sc.getContext('2d', { willReadFrequently: true });
    if (!sctx || typeof sctx.drawImage !== 'function' || typeof sctx.getImageData !== 'function') return baseImg;
    try {
      sctx.clearRect(0, 0, w, h);
      sctx.drawImage(baseImg, 0, 0, w, h);
      const baseData = sctx.getImageData(0, 0, w, h).data;
      sctx.clearRect(0, 0, w, h);
      sctx.drawImage(zoneImg, 0, 0, w, h);
      const zoneData = sctx.getImageData(0, 0, w, h).data;
      raw = { w, h, baseData, zoneData };
      rigBank.rawChairPairs[stem] = raw;
    } catch {
      return baseImg;
    }
  }

  const outCanvas = createOffscreenScratch(raw.w, raw.h, ctx);
  if (!outCanvas) return baseImg;
  const octx = outCanvas.getContext && outCanvas.getContext('2d');
  if (!octx || typeof octx.createImageData !== 'function' || typeof octx.putImageData !== 'function') return baseImg;

  const pixels = recolorChairActorPixels(raw.baseData, raw.zoneData, {
    skinTone: skin,
    hairColor: hair,
    topColor: top,
    pantsColor: pants,
    shoeColor: shoe,
  }, zoneRefs);
  const imgData = octx.createImageData(raw.w, raw.h);
  imgData.data.set(pixels);
  octx.putImageData(imgData, 0, 0);

  if (rigBank.recolorCache.size >= RECOLOR_CACHE_LIMIT) {
    const oldest = rigBank.recolorCache.keys().next().value;
    rigBank.recolorCache.delete(oldest);
  }
  rigBank.recolorCache.set(cacheKey, outCanvas);
  return outCanvas;
}

// ============================================================================
// Skin Resolution & Whole-Unit 60fps Chair-Actor Physics Evaluator
// ============================================================================

export function resolveRigSkin(avatar) {
  const cid = typeof avatar?.characterId === 'string' ? avatar.characterId.trim() : '';
  if (cid && OFFICE_RIG_SKINS[cid]) {
    return { isSpecial: true, skin: OFFICE_RIG_SKINS[cid], chairPrefix: OFFICE_RIG_SKINS[cid].chairPrefix };
  }
  return { isSpecial: false, skin: null, chairPrefix: 'chair_actions/base' };
}

export function evaluateRigPose(opts = {}) {
  const pose = String(opts.pose || 'idle').toLowerCase();
  const emotion = normalizeSeatAction(opts.emotion);
  const t = Number.isFinite(opts.timeSec)
    ? Number(opts.timeSec)
    : (Number(opts.frame) || 0) * 0.1;
  const seed = Number.isFinite(opts.seedOffset) ? Number(opts.seedOffset) : 0;
  const ts = t + seed;
  const inChair = Boolean(opts.inChair) || pose === 'boss_desk' || pose === 'sit_type' || pose === 'work';

  if (!inChair) {
    return {
      inChair: false,
      emotion,
      dx: 0,
      dy: 0,
      rotRad: 0,
      chairRot: 0,
      chairDy: 0,
      scaleX: 1,
      scaleY: 1,
      comicFx: null,
    };
  }

  if (emotion === 'rock') {
    const rotRad = Math.sin(ts * 2.4) * 0.085;
    return {
      inChair: true,
      emotion: 'rock',
      dx: 0,
      dy: 0,
      rotRad,
      chairRot: rotRad * RAD2DEG,
      chairDy: 0,
      scaleX: 1,
      scaleY: 1,
      comicFx: null,
    };
  }

  if (emotion === 'happy') {
    const dy = -Math.abs(Math.sin(ts * 5.2)) * 3.8;
    const rotRad = Math.sin(ts * 5.2) * 0.03;
    return {
      inChair: true,
      emotion: 'happy',
      dx: 0,
      dy,
      rotRad,
      chairRot: rotRad * RAD2DEG,
      chairDy: dy,
      scaleX: 1,
      scaleY: 1,
      comicFx: 'happy',
    };
  }

  if (emotion === 'rush') {
    const dy = Math.sin(ts * 28) * 0.65;
    return {
      inChair: true,
      emotion: 'rush',
      dx: 0,
      dy,
      rotRad: 0,
      chairRot: 0,
      chairDy: dy,
      scaleX: 1,
      scaleY: 1,
      comicFx: 'rush',
    };
  }

  if (emotion === 'think') {
    const scaleY = 1 + Math.sin(ts * 2.0) * 0.012;
    return {
      inChair: true,
      emotion: 'think',
      dx: 0,
      dy: 0,
      rotRad: 0,
      chairRot: 0,
      chairDy: 0,
      scaleX: 1,
      scaleY,
      comicFx: 'think',
    };
  }

  if (emotion === 'review') {
    // Reading the clipboard: a slow breath and nothing overhead, the clipboard itself is the tell
    const scaleY = 1 + Math.sin(ts * 1.6) * 0.008;
    return {
      inChair: true,
      emotion: 'review',
      dx: 0,
      dy: 0,
      rotRad: 0,
      chairRot: 0,
      chairDy: 0,
      scaleX: 1,
      scaleY,
      comicFx: null,
    };
  }

  if (emotion === 'stamp') {
    // Sign-off: quick firm presses with the approval sparkle
    const dy = Math.abs(Math.sin(ts * 7.8)) * 1.6;
    return {
      inChair: true,
      emotion: 'stamp',
      dx: 0,
      dy,
      rotRad: 0,
      chairRot: 0,
      chairDy: dy,
      scaleX: 1,
      scaleY: 1,
      comicFx: 'happy',
    };
  }

  if (emotion === 'coffee') {
    // Coffee break: an easy sway, half the rocking swing
    const rotRad = Math.sin(ts * 1.5) * 0.04;
    return {
      inChair: true,
      emotion: 'coffee',
      dx: 0,
      dy: 0,
      rotRad,
      chairRot: rotRad * RAD2DEG,
      chairDy: 0,
      scaleX: 1,
      scaleY: 1,
      comicFx: null,
    };
  }

  // 'frustrated': comical periodic stress shake + overhead dark comic swirl!
  const dx = Math.sin(ts * 36) * 0.9;
  const rotRad = Math.sin(ts * 18) * 0.015;
  return {
    inChair: true,
    emotion: 'frustrated',
    dx,
    dy: 0,
    rotRad,
    chairRot: rotRad * RAD2DEG,
    chairDy: 0,
    scaleX: 1,
    scaleY: 1,
    comicFx: 'frustrated',
  };
}

// ============================================================================
// Crisp Elliptical Ground Shadow & World-Scaled Comic Emotion Micro-FX
// ============================================================================

function drawSoftEllipticalShadow(ctx, cx, cy, rx, ry, alpha = 0.38) {
  if (typeof ctx.beginPath === 'function' && typeof ctx.ellipse === 'function' && typeof ctx.fill === 'function') {
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(2, rx), Math.max(1.2, ry), 0, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(6, 10, 20, ${alpha.toFixed(2)})`;
    ctx.fill();
    return;
  }
  if (typeof ctx.beginPath === 'function' && typeof ctx.arc === 'function' && typeof ctx.fill === 'function') {
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(2, ry), 0, Math.PI * 2);
    ctx.fillStyle = `rgba(6, 10, 20, ${alpha.toFixed(2)})`;
    ctx.fill();
  }
}

function drawChairComicFx(ctx, fxKind, crownY, t, scale) {
  if (!fxKind || typeof ctx.beginPath !== 'function') return;
  ctx.save();
  const s = Math.max(0.5, scale);

  if (fxKind === 'rush') {
    // Tiny energetic keyboard-tap sparks flashing near desk/elbows + crown focus ticks
    const pulse = 0.55 + 0.45 * Math.sin(t * 22);
    ctx.strokeStyle = `rgba(251, 191, 36, ${pulse.toFixed(2)})`;
    ctx.lineWidth = 1.2 * s;
    const ox = Math.sin(t * 20) * 1.8 * s;
    for (let i = -1; i <= 1; i += 2) {
      ctx.beginPath();
      ctx.moveTo(i * 11 * s + ox * 0.4, (crownY + 7) * s);
      ctx.lineTo(i * 14.5 * s + ox * 0.4, (crownY + 3) * s);
      if (typeof ctx.stroke === 'function') ctx.stroke();
    }
    if (typeof ctx.arc === 'function' && typeof ctx.fill === 'function') {
      const sparkAlpha = 0.45 + 0.5 * Math.abs(Math.sin(t * 28));
      ctx.fillStyle = `rgba(103, 232, 249, ${sparkAlpha.toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(-8 * s + ox, -20 * s, 1.3 * s, 0, Math.PI * 2);
      ctx.arc(8 * s - ox, -22 * s, 1.2 * s, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (fxKind === 'think') {
    // Subtle floating '...' thought dots above head crown
    if (typeof ctx.arc === 'function' && typeof ctx.fill === 'function') {
      for (let i = 0; i < 3; i += 1) {
        const wave = 0.45 + 0.55 * Math.sin(t * 4.0 - i * 0.85);
        const r = (1.35 + wave * 0.65) * s;
        const dx = (i - 1) * 5.0 * s;
        const dy = (crownY - 4.5 - Math.sin(t * 4.0 - i * 0.85) * 1.2) * s;
        ctx.fillStyle = `rgba(241, 245, 249, ${(0.58 + wave * 0.36).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(dx, dy, r, 0, Math.PI * 2);
        ctx.fill();
        if (typeof ctx.stroke === 'function') {
          ctx.strokeStyle = 'rgba(15, 23, 42, 0.72)';
          ctx.lineWidth = 0.75 * s;
          ctx.stroke();
        }
      }
    }
  } else if (fxKind === 'frustrated') {
    // Animated dark comic stress swirl overhead
    const sx = 11 * s;
    const sy = (crownY + 2) * s;
    ctx.save();
    ctx.translate(sx, sy);
    if (typeof ctx.rotate === 'function') ctx.rotate(t * 4.8);
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.35 * s;
    ctx.beginPath();
    for (let a = 0; a < 16; a += 1) {
      const ang = a * 0.58;
      const rad = (0.8 + a * 0.32) * s;
      const px = Math.cos(ang) * rad;
      const py = Math.sin(ang) * rad;
      if (a === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    if (typeof ctx.stroke === 'function') ctx.stroke();
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
    ctx.lineWidth = 0.85 * s;
    if (typeof ctx.stroke === 'function') ctx.stroke();
    ctx.restore();
  } else if (fxKind === 'happy') {
    // Golden celebration sparkle stars!
    const drawStar = (sx, sy, sz, alpha) => {
      if (typeof ctx.moveTo !== 'function' || typeof ctx.lineTo !== 'function' || typeof ctx.fill !== 'function') return;
      ctx.fillStyle = `rgba(250, 204, 21, ${alpha.toFixed(2)})`;
      ctx.beginPath();
      ctx.moveTo(sx, sy - sz);
      ctx.lineTo(sx + sz * 0.32, sy - sz * 0.32);
      ctx.lineTo(sx + sz, sy);
      ctx.lineTo(sx + sz * 0.32, sy + sz * 0.32);
      ctx.lineTo(sx, sy + sz);
      ctx.lineTo(sx - sz * 0.32, sy + sz * 0.32);
      ctx.lineTo(sx - sz, sy);
      ctx.lineTo(sx - sz * 0.32, sy - sz * 0.32);
      ctx.closePath();
      ctx.fill();
    };
    const p1 = 0.55 + 0.45 * Math.sin(t * 7.5);
    const p2 = 0.55 + 0.45 * Math.cos(t * 7.5);
    drawStar(-14 * s, (crownY + 1 - p1 * 2.5) * s, (2.8 + p1 * 1.3) * s, p1);
    drawStar(15 * s, (crownY - 1 - p2 * 2.5) * s, (2.5 + p2 * 1.2) * s, p2);
  }

  ctx.restore();
}

// ============================================================================
// Independent Empty Chair Prop Renderer (Hidden automatically when occupied!)
// ============================================================================

function drawBottomAnchoredImage(ctx, img, cx, cy, scaleX = 1, scaleY = 1) {
  if (!img || typeof ctx.drawImage !== 'function') return;
  const w = Number(img.naturalWidth || img.width || 0);
  const h = Number(img.naturalHeight || img.height || 0);
  if (w <= 0 || h <= 0) return;
  const dw = w * Math.abs(scaleX);
  const dh = h * Math.abs(scaleY);
  ctx.drawImage(img, cx - dw * 0.5, cy - dh, dw, dh);
}

export function drawEmptyChairProp(ctx, x, y, opts = {}) {
  const facing = opts.chairFacing === 'up'
    ? 'up'
    : (opts.chairFacing === 'left' ? 'left' : 'down');
  const style = opts.chairStyle === 'exec' ? 'exec' : 'swivel';
  const sc = Number(opts.scale) > 0 ? Number(opts.scale) : 1;
  const rigScale = RIG_BASE_SCALE * sc;
  const bank = opts.rigAssets || null;

  const hasDraw = typeof ctx.drawImage === 'function';
  const hasXform =
    typeof ctx.save === 'function' &&
    typeof ctx.translate === 'function' &&
    typeof ctx.scale === 'function' &&
    typeof ctx.restore === 'function';

  if (!hasXform) {
    if (typeof ctx.fillRect === 'function') {
      ctx.fillStyle = style === 'exec' ? '#6b4226' : '#334155';
      ctx.fillRect(Math.round(x - 8), Math.round(y - 32), 16, 20);
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(Math.round(x - 9), Math.round(y - 12), 18, 6);
    }
    return false;
  }

  ctx.save();
  // Clean soft elliptical ground contact shadow (ZERO rectangular grey shadow bars!)
  drawSoftEllipticalShadow(ctx, x, y + 0.5 * sc, 11 * sc, 3.6 * sc, 0.36);

  ctx.translate(x, y);
  ctx.scale(rigScale, rigScale);

  if (hasDraw) {
    if (facing === 'left') {
      const img = getRigAsset('furniture/chair_empty_left', bank);
      if (img) {
        drawBottomAnchoredImage(ctx, img, 0, 4, 1.28, 1.28);
        ctx.restore();
        return true;
      }
    } else if (facing === 'up') {
      const img = getRigAsset('furniture/chair_empty_back', bank);
      if (img) {
        drawBottomAnchoredImage(ctx, img, 0, 4, 1, 1);
        ctx.restore();
        return true;
      }
    } else if (style === 'exec') {
      const baseImg = getRigAsset('furniture/chair_base', bank);
      const backImg = getRigAsset('furniture/exec_backrest', bank);
      if (baseImg && backImg) {
        drawBottomAnchoredImage(ctx, baseImg, 0, 4, 1, 1);
        drawBottomAnchoredImage(ctx, backImg, 0, -40, 1, 1);
        ctx.restore();
        return true;
      }
    } else {
      const img = getRigAsset('furniture/chair_empty_front', bank);
      if (img) {
        drawBottomAnchoredImage(ctx, img, 0, 4, 1, 1);
        ctx.restore();
        return true;
      }
    }
  }

  // Geometric fallback (headless Node tests without mock images)
  ctx.fillStyle = style === 'exec' ? '#6b4226' : '#334155';
  ctx.fillRect(-26, -104, 52, 62);
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(-28, -42, 56, 14);
  ctx.fillRect(-6, -28, 12, 26);
  ctx.fillRect(-24, -4, 48, 8);
  ctx.restore();
  return false;
}

// ============================================================================
// Unified Hand-Drawn 5-Emotion Chair-Actor Renderer (inChair === true ONLY!)
// ============================================================================

export function drawRigCharacter(ctx, wx, wy, avatar, opts = {}) {
  const av = avatar && typeof avatar === 'object' ? avatar : {};
  const facing =
    opts.facing === 'up' || opts.facing === 'left' || opts.facing === 'right'
      ? opts.facing
      : 'down';
  const pose = String(opts.pose || 'idle').toLowerCase();
  const isChairFreePose = pose === 'tv' || pose === 'coffee' || pose === 'nap' || pose === 'smoke'
    || pose === 'walk' || pose === 'idle' || pose === 'carry_doc' || pose === 'dropoff';
  const inChair = !isChairFreePose && (Boolean(opts.inChair) || pose === 'boss_desk' || pose === 'sit_type' || pose === 'work');

  // Non-chair poses (walk, idle, coffee, tv, smoke, nap, courier, portraits) ALWAYS use cohesive
  // 4-phase hand-drawn sprites in office-avatar.js — NEVER detached skeletal bone cutouts!
  if (!inChair || typeof ctx.drawImage !== 'function') {
    return false;
  }

  const bank = opts.rigAssets || null;
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1.0;
  const t = Number.isFinite(opts.timeSec)
    ? Number(opts.timeSec)
    : (Number(opts.frame) || 0) * 0.1;
  const isLeftWork = facing === 'left';
  const dir = facing === 'up' ? 'up' : 'down';

  const resolved = resolveRigSkin(av);
  // What was asked for; the Default Boss facing the room has his own art for it, everyone else (and a Boss sheet
  // that is missing) shows the staff emotion it falls back to.
  const asked = normalizeSeatAction(opts.emotion);
  let emotion = asked;
  let spriteImg = null;
  let stem = '';
  if (opts.isBoss && !resolved.isSpecial && !isLeftWork && dir === 'down') {
    const bossAction = BOSS_CHAIR_ACTION_SET.has(asked) ? asked : 'think';
    stem = `boss_${bossAction}_down`;
    // Still loading: draw nothing this frame rather than flash a different person in the Boss chair
    if (!bank && (rigAssetState(`chair_actions/${stem}`) === 'pending' || rigAssetState(`chair_actions/${stem}_z`) === 'pending')) {
      return true;
    }
    spriteImg = getRecoloredChairActor(stem, av, ctx, bank, BOSS_CHAIR_ZONE_REFS);
    if (spriteImg) emotion = bossAction;
  }
  if (!spriteImg) {
    emotion = SEAT_ACTION_FALLBACKS[asked] || asked;
    if (isLeftWork) {
      if (resolved.isSpecial) {
        stem = `${resolved.skin.id}_work_left`;
        spriteImg = getRigAsset(`chair_actions/${stem}`, bank);
        if (!spriteImg) {
          stem = `${resolved.skin.id}_${emotion}_down`;
          spriteImg = getRigAsset(`chair_actions/${stem}`, bank);
        }
      } else {
        stem = 'base_work_left';
        spriteImg = getRecoloredLeftChairActor(av, ctx, bank);
        if (!spriteImg) {
          stem = `base_${emotion}_down`;
          spriteImg = getRecoloredChairActor(stem, av, ctx, bank);
        }
      }
    } else if (resolved.isSpecial) {
      stem = `${resolved.skin.id}_${emotion}_${dir}`;
      spriteImg = getRigAsset(`chair_actions/${stem}`, bank);
      if (!spriteImg) {
        stem = `${resolved.skin.id}_rock_${dir}`;
        spriteImg = getRigAsset(`chair_actions/${stem}`, bank);
      }
    } else {
      stem = `base_${emotion}_${dir}`;
      spriteImg = getRecoloredChairActor(stem, av, ctx, bank);
    }
  }

  if (!spriteImg) {
    return false;
  }

  const anim = evaluateRigPose({
    pose,
    emotion,
    timeSec: t,
    seedOffset: opts.seedOffset || 0,
    inChair: true,
  });

  const srcW = Number(spriteImg.naturalWidth || spriteImg.width || 0);
  const srcH = Number(spriteImg.naturalHeight || spriteImg.height || 0);
  if (srcW <= 0 || srcH <= 0) {
    return false;
  }
  if (opts.drawTrace) Object.assign(opts.drawTrace, { layer: 'chair', stem, flipX: false });

  // Left-facing 128x136 Chair-Actors scale cleanly to ~78px world height (hands align onto keyboard!)
  const spriteScale = (isLeftWork ? CHAIR_ACTOR_SCALE * 1.05 : CHAIR_ACTOR_SCALE) * scale;
  const dw = srcW * spriteScale;
  const dh = srcH * spriteScale;
  const drawAnchorX = isLeftWork ? (wx - 4 * scale) : wx;
  const drawAnchorY = isLeftWork ? (wy + 8 * scale) : wy;

  const hasSave = typeof ctx.save === 'function' && typeof ctx.restore === 'function';
  if (hasSave) ctx.save();
  if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';

  // 1. Clean soft elliptical ground contact shadow under caster base (ZERO grey rectangles!)
  const shadowRx = isLeftWork ? Math.max(9, dh * 0.22) : Math.max(9, dw * 0.34);
  drawSoftEllipticalShadow(ctx, drawAnchorX, drawAnchorY + 0.6 * scale, shadowRx, Math.max(2.8, 3.8 * scale), 0.40);

  // 2. Unified Chair-Actor drawn as ONE cohesive unit with 60fps micro-physics around caster pivot!
  if (typeof ctx.translate === 'function') {
    ctx.save();
    ctx.translate(drawAnchorX + anim.dx * scale, drawAnchorY + anim.dy * scale);
    if (anim.rotRad !== 0 && typeof ctx.rotate === 'function') {
      ctx.rotate(anim.rotRad);
    }
    if ((anim.scaleX !== 1 || anim.scaleY !== 1) && typeof ctx.scale === 'function') {
      ctx.scale(anim.scaleX, anim.scaleY);
    }
    ctx.drawImage(spriteImg, -dw * 0.5, -dh, dw, dh);

    if (anim.comicFx) {
      drawChairComicFx(ctx, anim.comicFx, -(dh / scale), t + (Number(opts.seedOffset) || 0), scale);
    }
    ctx.restore();
  } else {
    ctx.drawImage(spriteImg, drawAnchorX - dw * 0.5, drawAnchorY - dh, dw, dh);
  }

  // 3. Subtle ambient room-light & directional screen glow so Chair-Actor melts into lighting
  if (typeof ctx.createRadialGradient === 'function') {
    const screenGlow = normalizeHex(opts.screenGlow);
    if (screenGlow) {
      const [sr, sg, sb] = hexToRgb(screenGlow, '#38bdf8');
      const sCx = wx;
      const sCy = wy - dh * 0.68;
      const sR = Math.max(10, dw * 0.42);
      try {
        const sGrad = ctx.createRadialGradient(sCx, sCy, 1, sCx, sCy, sR);
        sGrad.addColorStop(0, `rgba(${sr}, ${sg}, ${sb}, 0.14)`);
        sGrad.addColorStop(1, `rgba(${sr}, ${sg}, ${sb}, 0)`);
        ctx.fillStyle = sGrad;
        ctx.fillRect(sCx - sR, sCy - sR, sR * 2, sR * 2);
      } catch {
        // Ignore radial gradient errors
      }
    }
  }

  if (hasSave) ctx.restore();
  return true;
}
