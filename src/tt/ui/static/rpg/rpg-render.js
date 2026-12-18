// True HD-2D Modern Urban Magitech Canvas Renderer for tt RPG Mode (?view=rpg).
// Pure native ES Module (zero external deps, strict Canvas 2D only, zero Unicode So emoji).
// Supports 2048x1280 world_map_night.png, 9 Y-sorted foreground occlusion masks,
// 7-layer luminance-tinted offscreen paper-doll LRU cache, 18 monster/boss/chest sprites,
// cinema-grade combat VFX pipeline, smooth damped camera, and interactive minimap.

import { WORLD_W, WORLD_H } from './rpg-world.js';
import {
  MONSTER_CATALOG,
  MONSTER_SPECIES_IDS,
  getClassMeta,
  getJobTier,
  levelFromTotalXp,
} from './rpg-progression.js';
import {
  AWAKENING_OVERLAYS,
  BOTTOM_STYLES,
  HAIR_STYLES,
  HEADWEAR_STYLES,
  TOP_STYLES,
  WEAPON_STYLES,
  applyLuminanceTintToBuffer,
  createTintCache,
  drawPaperdollFallback,
  getAwakeningOverlays,
  normalizePaperdoll,
  parseHexColor,
  tintPixelLuminance,
} from './rpg-paperdoll.js';

export const DEFAULT_ASSET_BASE = '/static/assets/rpg';

export const CAMERA_LIMITS = Object.freeze({
  minZoom: 0.55,
  maxZoom: 2.2,
  defaultZoom: 1.05,
});

const HERO_DRAW_SCALE = 0.68;
const BODY_POSES = Object.freeze(['idle', 'walk_1', 'walk_2', 'attack', 'cast']);

const TIER_COLORS = Object.freeze({
  1: '#38bdf8',
  2: '#22c55e',
  3: '#818cf8',
  4: '#f59e0b',
  5: '#0ea5e9',
  6: '#f43f5e',
  7: '#a855f7',
  8: '#eab308',
});

// Painted landmark focal points on world_map_night.png (2048x1280)
const AMBIENT_LANDMARKS = Object.freeze({
  portal: Object.freeze({ x: 546, y: 356, r: 92 }),
  campfire: Object.freeze({ x: 204, y: 1152, r: 78 }),
  bountyBoard: Object.freeze({ x: 712, y: 882, w: 126, h: 98 }),
  anvilForge: Object.freeze({ x: 822, y: 1126, r: 58 }),
  elderSpire: Object.freeze({ x: 1148, y: 1002, r: 64 }),
  abyssalAltar: Object.freeze({ x: 1784, y: 1098, r: 108 }),
});

// Deterministic NPC urban paper-dolls for stationary sanctuary/guild NPCs
const NPC_PAPERDOLLS = Object.freeze({
  clerk: Object.freeze({
    skinTone: '#ecc29e',
    hairStyle: 'high_ponytail',
    hairColor: '#1b1b24',
    headwear: 'monocle',
    topStyle: 'black_suit',
    topColor: '#1e3a5f',
    bottomStyle: 'suit_slacks_shoes',
    bottomColor: '#18181b',
    weaponStyle: 'holo_grimoire',
    accentColor: '#eab308',
  }),
  smith: Object.freeze({
    skinTone: '#c28252',
    hairStyle: 'buzz',
    hairColor: '#3b2820',
    headwear: 'cyber_goggles',
    topStyle: 'denim_vest',
    topColor: '#9a3412',
    bottomStyle: 'cargo_sneakers',
    bottomColor: '#27272a',
    weaponStyle: 'power_gauntlets',
    accentColor: '#f97316',
  }),
  appraiser: Object.freeze({
    skinTone: '#f7d7bd',
    hairStyle: 'bob_cut',
    hairColor: '#8b5cf6',
    headwear: 'sunglasses',
    topStyle: 'sweater_vest',
    topColor: '#4c1d95',
    bottomStyle: 'pleated_boots',
    bottomColor: '#1e293b',
    weaponStyle: 'holo_grimoire',
    accentColor: '#38bdf8',
  }),
  elder: Object.freeze({
    skinTone: '#ecc29e',
    hairStyle: 'sleek_parted',
    hairColor: '#e2e8f0',
    headwear: 'halo_crown',
    topStyle: 'awakened_coat',
    topColor: '#1e293b',
    bottomStyle: 'suit_slacks_shoes',
    bottomColor: '#1e293b',
    weaponStyle: 'runic_rapier',
    accentColor: '#eab308',
  }),
});

// ============================================================================
// Camera Math (Smooth Follow, Pan, Cursor-Centered Zoom, Fit-World, Minimap)
// ============================================================================

export function createCameraState(options = {}) {
  const zoom = Math.max(
    CAMERA_LIMITS.minZoom,
    Math.min(CAMERA_LIMITS.maxZoom, Number(options.zoom ?? CAMERA_LIMITS.defaultZoom)),
  );
  const x = Number.isFinite(options.x) ? Number(options.x) : 760;
  const y = Number.isFinite(options.y) ? Number(options.y) : 880;
  return {
    x,
    y,
    targetX: x,
    targetY: y,
    zoom,
    targetZoom: zoom,
    followActive: options.followActive !== false,
    shakeX: 0,
    shakeY: 0,
  };
}

export function clampCameraTarget(cam, viewW, viewH) {
  if (!cam) return cam;
  const vw = Math.max(1, Number(viewW) || 1280);
  const vh = Math.max(1, Number(viewH) || 720);
  const z = Math.max(CAMERA_LIMITS.minZoom, Math.min(CAMERA_LIMITS.maxZoom, cam.targetZoom || cam.zoom || 1));
  cam.targetZoom = z;

  const halfW = vw / (2 * z);
  const halfH = vh / (2 * z);

  if (halfW * 2 >= WORLD_W) {
    cam.targetX = WORLD_W * 0.5;
  } else {
    cam.targetX = Math.max(halfW, Math.min(WORLD_W - halfW, cam.targetX));
  }
  if (halfH * 2 >= WORLD_H) {
    cam.targetY = WORLD_H * 0.5;
  } else {
    cam.targetY = Math.max(halfH, Math.min(WORLD_H - halfH, cam.targetY));
  }
  return cam;
}

export function stepCamera(cam, dt, targetPos, viewW, viewH) {
  if (!cam) return cam;
  const stepDt = Math.max(0.001, Math.min(0.1, Number(dt) || 1 / 60));
  if (cam.followActive && targetPos && Number.isFinite(targetPos.x) && Number.isFinite(targetPos.y)) {
    cam.targetX = targetPos.x;
    cam.targetY = targetPos.y;
  }
  clampCameraTarget(cam, viewW, viewH);

  const smoothPos = 1 - Math.exp(-stepDt * 8.5);
  const smoothZoom = 1 - Math.exp(-stepDt * 12);
  cam.x += (cam.targetX - cam.x) * smoothPos;
  cam.y += (cam.targetY - cam.y) * smoothPos;
  cam.zoom += (cam.targetZoom - cam.zoom) * smoothZoom;
  return cam;
}

export function zoomCameraAt(cam, factor, screenX, screenY, viewW, viewH) {
  if (!cam) return cam;
  const vw = Math.max(1, Number(viewW) || 1280);
  const vh = Math.max(1, Number(viewH) || 720);
  const before = screenToWorld(cam, screenX, screenY, vw, vh);
  const nextZoom = Math.max(
    CAMERA_LIMITS.minZoom,
    Math.min(CAMERA_LIMITS.maxZoom, (cam.targetZoom || cam.zoom) * factor),
  );
  cam.targetZoom = nextZoom;
  cam.zoom = nextZoom;

  const dx = screenX - vw * 0.5;
  const dy = screenY - vh * 0.5;
  cam.targetX = before.x - dx / nextZoom;
  cam.targetY = before.y - dy / nextZoom;
  clampCameraTarget(cam, vw, vh);
  cam.x = cam.targetX;
  cam.y = cam.targetY;
  return cam;
}

export function panCameraBy(cam, dxScreen, dyScreen, viewW, viewH) {
  if (!cam) return cam;
  cam.followActive = false;
  const z = Math.max(CAMERA_LIMITS.minZoom, cam.zoom || 1);
  cam.targetX -= dxScreen / z;
  cam.targetY -= dyScreen / z;
  clampCameraTarget(cam, viewW, viewH);
  cam.x = cam.targetX;
  cam.y = cam.targetY;
  return cam;
}

export function fitWorldCamera(cam, viewW, viewH, margin = 0.96) {
  if (!cam) return cam;
  const vw = Math.max(1, Number(viewW) || 1280);
  const vh = Math.max(1, Number(viewH) || 720);
  const fitZ = Math.min((vw / WORLD_W) * margin, (vh / WORLD_H) * margin);
  cam.followActive = false;
  cam.targetZoom = Math.max(CAMERA_LIMITS.minZoom, Math.min(CAMERA_LIMITS.maxZoom, fitZ));
  cam.targetX = WORLD_W * 0.5;
  cam.targetY = WORLD_H * 0.5;
  clampCameraTarget(cam, vw, vh);
  return cam;
}

export function screenToWorld(cam, screenX, screenY, viewW, viewH) {
  const vw = Math.max(1, Number(viewW) || 1280);
  const vh = Math.max(1, Number(viewH) || 720);
  const z = Math.max(0.1, cam?.zoom || 1);
  return {
    x: (cam?.x ?? WORLD_W * 0.5) + (screenX - vw * 0.5) / z,
    y: (cam?.y ?? WORLD_H * 0.5) + (screenY - vh * 0.5) / z,
  };
}

export function worldToScreen(cam, worldX, worldY, viewW, viewH) {
  const vw = Math.max(1, Number(viewW) || 1280);
  const vh = Math.max(1, Number(viewH) || 720);
  const z = Math.max(0.1, cam?.zoom || 1);
  return {
    x: vw * 0.5 + (worldX - (cam?.x ?? WORLD_W * 0.5)) * z,
    y: vh * 0.5 + (worldY - (cam?.y ?? WORLD_H * 0.5)) * z,
  };
}

export function minimapPointToWorld(mx, my, mmW, mmH) {
  const w = Math.max(1, Number(mmW) || 224);
  const h = Math.max(1, Number(mmH) || 140);
  return {
    x: Math.max(0, Math.min(WORLD_W, (mx / w) * WORLD_W)),
    y: Math.max(0, Math.min(WORLD_H, (my / h) * WORLD_H)),
  };
}

// ============================================================================
// Manifest Asset Resolution Validator (Pure helper for renderer + tests)
// ============================================================================

export function resolveManifestAssets(manifest) {
  const missing = [];
  const files = new Set();

  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, files: [], missing: ['manifest'] };
  }

  if (manifest.worldMap) files.add(manifest.worldMap);
  else missing.push('worldMap');

  if (Array.isArray(manifest.masks)) {
    for (let i = 0; i < manifest.masks.length; i += 1) {
      const m = manifest.masks[i];
      if (m && m.file) files.add(m.file);
      else missing.push(`masks[${i}]`);
    }
  } else {
    missing.push('masks');
  }

  const pd = manifest.paperdoll || {};
  if (pd.skinMask) files.add(pd.skinMask);
  else missing.push('paperdoll.skinMask');

  const checkCat = (catKey, keys) => {
    const cat = pd[catKey] || {};
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (cat[k] && cat[k].file) files.add(cat[k].file);
      else missing.push(`paperdoll.${catKey}.${k}`);
    }
  };

  checkCat('bodies', BODY_POSES);
  checkCat('hair', HAIR_STYLES);
  checkCat('head', HEADWEAR_STYLES);
  checkCat('tops', TOP_STYLES);
  checkCat('bottoms', BOTTOM_STYLES);
  checkCat('weapons', WEAPON_STYLES);
  checkCat('awakening', AWAKENING_OVERLAYS);

  const mon = manifest.monsters || {};
  const requiredMonsters = [...MONSTER_SPECIES_IDS, 'overlord_boss', 'loot_chest'];
  for (let i = 0; i < requiredMonsters.length; i += 1) {
    const id = requiredMonsters[i];
    if (mon[id] && mon[id].file) files.add(mon[id].file);
    else missing.push(`monsters.${id}`);
  }

  return {
    ok: missing.length === 0,
    files: [...files],
    missing,
  };
}

// ============================================================================
// Ambient Motes Generator (Deterministic)
// ============================================================================

function createAmbientMotes(count = 44) {
  const motes = [];
  let seed = 0x9e3779b9;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const palette = ['#38bdf8', '#a855f7', '#22d3ee', '#f59e0b', '#f472b6'];
  for (let i = 0; i < count; i += 1) {
    motes.push({
      x: 80 + rand() * (WORLD_W - 160),
      y: 80 + rand() * (WORLD_H - 160),
      vx: (rand() - 0.5) * 14,
      vy: -6 - rand() * 14,
      phase: rand() * Math.PI * 2,
      size: 1.4 + rand() * 2.2,
      color: palette[i % palette.length],
    });
  }
  return motes;
}

// ============================================================================
// Offscreen Canvas Helper (Safe in Browser + Graceful No-Op in Node)
// ============================================================================

function makeOffscreenCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') {
    try {
      return new OffscreenCanvas(w, h);
    } catch {
      // fallback to document canvas
    }
  }
  const doc = globalThis.document;
  if (doc && typeof doc.createElement === 'function') {
    const c = doc.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

function isImageDrawable(img) {
  if (!img) return false;
  if (img._mockReady) return true;
  return Boolean(img.complete && (img.naturalWidth > 0 || img.width > 0));
}

// ============================================================================
// Main HD-2D Magitech Renderer Factory
// ============================================================================

export function createRpgRenderer(options = {}) {
  const assetBase = String(options.assetBase || DEFAULT_ASSET_BASE).replace(/\/+$/, '');
  const onAssetsReady = typeof options.onAssetsReady === 'function' ? options.onAssetsReady : null;

  let manifest = options.manifest || null;
  const images = new Map(); // relative file path -> Image
  let totalAssets = 0;
  let loadedAssets = 0;
  let manifestLoaded = Boolean(manifest);
  let disposed = false;

  // Offscreen luminance-tinted layer cache & full 7-layer composite paper-doll LRU cache
  const layerTintCache = createTintCache(256);
  const compositeCache = new Map();
  const COMPOSITE_CACHE_LIMIT = 144;
  let skinMaskAlpha = null; // Uint8Array(128*128) cached once skin mask image loads

  // Active combat VFX state & ambient motion
  let vfxTime = 0;
  const activeVfx = [];
  const motes = createAmbientMotes(44);
  let ultDimTimer = 0;
  let ultDimMax = 0.55;
  let ultDimFocus = { x: WORLD_W * 0.5, y: WORLD_H * 0.5, color: '#00e5ff' };
  let localShake = 0;
  let localHitStop = 0;

  let lastFrameStats = {
    drawItems: 0,
    masksDrawn: 0,
    activeVfx: 0,
    compositeCacheSize: 0,
    loadedAssets: 0,
    totalAssets: 0,
  };

  // --------------------------------------------------------------------------
  // Asset Loading
  // --------------------------------------------------------------------------

  function loadSingleImage(relFile) {
    if (!relFile || images.has(relFile)) return Promise.resolve(images.get(relFile) || null);
    if (typeof globalThis.Image !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const img = new globalThis.Image();
      img.decoding = 'async';
      img.onload = () => {
        loadedAssets += 1;
        images.set(relFile, img);
        if (manifest?.paperdoll?.skinMask === relFile) {
          skinMaskAlpha = null; // trigger lazy extraction
        }
        // Invalidate composite cache as paper-doll images stream in
        if (relFile.startsWith('paperdoll/')) {
          compositeCache.clear();
        }
        resolve(img);
      };
      img.onerror = () => {
        resolve(null);
      };
      img.src = `${assetBase}/${relFile}`;
    });
  }

  function setManifest(nextManifest) {
    if (!nextManifest || typeof nextManifest !== 'object') return;
    manifest = nextManifest;
    manifestLoaded = true;
    const resolved = resolveManifestAssets(manifest);
    totalAssets = resolved.files.length;
  }

  async function loadAssets(customBase = null) {
    const base = customBase ? String(customBase).replace(/\/+$/, '') : assetBase;
    if (!manifest && typeof globalThis.fetch === 'function') {
      try {
        const res = await globalThis.fetch(`${base}/manifest.json`);
        if (res && res.ok) {
          manifest = await res.json();
          manifestLoaded = true;
        }
      } catch {
        // Stay gracefully in procedural fallback mode
      }
    }
    if (!manifest || disposed) return getAssetStatus();

    const resolved = resolveManifestAssets(manifest);
    totalAssets = resolved.files.length;

    // Prioritize world map + foreground masks first, then paperdoll & monsters
    const priority = [];
    const rest = [];
    for (let i = 0; i < resolved.files.length; i += 1) {
      const f = resolved.files[i];
      if (f === manifest.worldMap || f.startsWith('masks/') || f.startsWith('paperdoll/body_')) {
        priority.push(f);
      } else {
        rest.push(f);
      }
    }

    await Promise.all(priority.map((f) => loadSingleImage(f)));
    if (disposed) return getAssetStatus();
    if (onAssetsReady) onAssetsReady(getAssetStatus());

    await Promise.all(rest.map((f) => loadSingleImage(f)));
    if (!disposed && onAssetsReady) onAssetsReady(getAssetStatus());
    return getAssetStatus();
  }

  function getAssetStatus() {
    return {
      manifestLoaded,
      loadedCount: loadedAssets,
      totalCount: totalAssets,
      ready: manifestLoaded && totalAssets > 0 && loadedAssets >= totalAssets,
      manifest,
    };
  }

  // --------------------------------------------------------------------------
  // 7-Layer Luminance-Preserving Paper-Doll Offscreen Cache
  // --------------------------------------------------------------------------

  function getSkinMaskAlphaData(w, h) {
    if (skinMaskAlpha && skinMaskAlpha.length === w * h) return skinMaskAlpha;
    const maskFile = manifest?.paperdoll?.skinMask;
    const maskImg = maskFile ? images.get(maskFile) : null;
    if (!isImageDrawable(maskImg)) return null;
    const off = makeOffscreenCanvas(w, h);
    if (!off) return null;
    const octx = off.getContext('2d');
    if (!octx || typeof octx.getImageData !== 'function') return null;
    try {
      octx.clearRect(0, 0, w, h);
      octx.drawImage(maskImg, 0, 0, w, h);
      const data = octx.getImageData(0, 0, w, h).data;
      const alpha = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        alpha[i] = data[i * 4 + 3];
      }
      skinMaskAlpha = alpha;
      return alpha;
    } catch {
      return null;
    }
  }

  function getTintedLayerCanvas(file, img, hexColor, strength, mode = 'uniform', accentHex = null) {
    const w = manifest?.paperdoll?.frameSize?.width || 128;
    const h = manifest?.paperdoll?.frameSize?.height || 128;
    const cacheTag = `${file}|${mode}|${accentHex || ''}`;

    return layerTintCache.getOrCompute(cacheTag, hexColor, strength, () => {
      const off = makeOffscreenCanvas(w, h);
      if (!off) return img;
      const octx = off.getContext('2d');
      if (!octx || typeof octx.getImageData !== 'function') return img;
      try {
        octx.clearRect(0, 0, w, h);
        octx.drawImage(img, 0, 0, w, h);
        const imgData = octx.getImageData(0, 0, w, h);
        const src = imgData.data;

        if (mode === 'skin_masked') {
          const maskA = getSkinMaskAlphaData(w, h);
          const rgb = parseHexColor(hexColor);
          if (maskA) {
            for (let p = 0; p < w * h; p += 1) {
              const i = p * 4;
              if (src[i + 3] === 0 || maskA[p] < 32) continue;
              const weight = (maskA[p] / 255) * strength;
              const [nr, ng, nb] = tintPixelLuminance(src[i], src[i + 1], src[i + 2], rgb, weight);
              src[i] = nr;
              src[i + 1] = ng;
              src[i + 2] = nb;
            }
          }
        } else if (mode === 'cloth_with_neon' && accentHex) {
          const baseRgb = parseHexColor(hexColor);
          const accRgb = parseHexColor(accentHex);
          for (let i = 0; i < src.length; i += 4) {
            if (src[i + 3] === 0) continue;
            const r = src[i];
            const g = src[i + 1];
            const b = src[i + 2];
            const maxC = Math.max(r, g, b);
            const minC = Math.min(r, g, b);
            const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
            const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
            // Preserve/recolor bright saturated neon runes toward chosen accentColor
            const isNeonAccent = sat > 0.36 && lum > 0.28;
            const [nr, ng, nb] = isNeonAccent
              ? tintPixelLuminance(r, g, b, accRgb, 0.78)
              : tintPixelLuminance(r, g, b, baseRgb, strength);
            src[i] = nr;
            src[i + 1] = ng;
            src[i + 2] = nb;
          }
        } else {
          const tinted = applyLuminanceTintToBuffer(src, hexColor, strength);
          src.set(tinted);
        }

        octx.putImageData(imgData, 0, 0);
        return off;
      } catch {
        return img;
      }
    });
  }

  function mapPoseToBodyKey(pose, timeSec) {
    if (pose === 'attack') return 'attack';
    if (pose === 'cast' || pose === 'channel' || pose === 'celebrate') return 'cast';
    if (pose === 'walk') {
      return Math.floor(timeSec * 7.5) % 2 === 0 ? 'walk_1' : 'walk_2';
    }
    return 'idle';
  }

  function getCompositePaperdollCanvas(rawPaperdoll, level, bodyKey) {
    const pd = manifest?.paperdoll;
    if (!pd) return null;
    const bodyMeta = pd.bodies?.[bodyKey] || pd.bodies?.idle;
    const bodyImg = bodyMeta ? images.get(bodyMeta.file) : null;
    if (!isImageDrawable(bodyImg)) return null;

    const doll = normalizePaperdoll(rawPaperdoll);
    const tier = getJobTier(level);
    const cacheKey = [
      bodyKey,
      tier,
      doll.skinTone,
      doll.hairStyle,
      doll.hairColor,
      doll.headwear,
      doll.topStyle,
      doll.topColor,
      doll.bottomStyle,
      doll.bottomColor,
      doll.weaponStyle,
      doll.accentColor,
    ].join('|');

    if (compositeCache.has(cacheKey)) {
      const hit = compositeCache.get(cacheKey);
      compositeCache.delete(cacheKey);
      compositeCache.set(cacheKey, hit);
      return hit;
    }

    const w = pd.frameSize?.width || 128;
    const h = pd.frameSize?.height || 128;
    const off = makeOffscreenCanvas(w, h);
    if (!off) return null;
    const octx = off.getContext('2d');
    if (!octx) return null;

    const awakening = getAwakeningOverlays(level);
    const drawLayerEntry = (meta, imgSrc) => {
      if (!meta || !imgSrc) return;
      octx.drawImage(imgSrc, meta.offsetX || 0, meta.offsetY || 0, w, h);
    };

    // 1. Back awakening overlays (aura_ring_cyan / aura_ring_gold / holo_wings)
    for (let i = 0; i < awakening.length; i += 1) {
      const awMeta = pd.awakening?.[awakening[i]];
      if (!awMeta || awMeta.slot !== 'back') continue;
      const awImg = images.get(awMeta.file);
      if (isImageDrawable(awImg)) drawLayerEntry(awMeta, awImg);
    }

    // 2. Body pose (skin-masked luminance tint)
    const tintedBody = getTintedLayerCanvas(bodyMeta.file, bodyImg, doll.skinTone, 0.72, 'skin_masked');
    drawLayerEntry(bodyMeta, tintedBody);

    // 3. Bottoms
    const botMeta = pd.bottoms?.[doll.bottomStyle];
    const botImg = botMeta ? images.get(botMeta.file) : null;
    if (isImageDrawable(botImg)) {
      const tintedBot = getTintedLayerCanvas(botMeta.file, botImg, doll.bottomColor, 0.62, 'uniform');
      drawLayerEntry(botMeta, tintedBot);
    }

    // 4. Modern Urban Top (cloth tint + neon rune accent preservation)
    const topMeta = pd.tops?.[doll.topStyle];
    const topImg = topMeta ? images.get(topMeta.file) : null;
    if (isImageDrawable(topImg)) {
      const tintedTop = getTintedLayerCanvas(topMeta.file, topImg, doll.topColor, 0.58, 'cloth_with_neon', doll.accentColor);
      drawLayerEntry(topMeta, tintedTop);
    }

    // 5. Hair
    const hairMeta = pd.hair?.[doll.hairStyle];
    const hairImg = hairMeta ? images.get(hairMeta.file) : null;
    if (isImageDrawable(hairImg)) {
      const tintedHair = getTintedLayerCanvas(hairMeta.file, hairImg, doll.hairColor, 0.78, 'cloth_with_neon', doll.accentColor);
      drawLayerEntry(hairMeta, tintedHair);
    }

    // 6. Headwear
    if (doll.headwear && doll.headwear !== 'none') {
      const headMeta = pd.head?.[doll.headwear];
      const headImg = headMeta ? images.get(headMeta.file) : null;
      if (isImageDrawable(headImg)) {
        drawLayerEntry(headMeta, headImg);
      }
    }

    // 7. Magitech Weapon
    const wepMeta = pd.weapons?.[doll.weaponStyle];
    const wepImg = wepMeta ? images.get(wepMeta.file) : null;
    if (isImageDrawable(wepImg)) {
      const tintedWep = getTintedLayerCanvas(wepMeta.file, wepImg, doll.topColor, 0.12, 'cloth_with_neon', doll.accentColor);
      drawLayerEntry(wepMeta, tintedWep);
    }

    // 8. Front awakening overlays (orbit_cards / orbit_blades)
    for (let i = 0; i < awakening.length; i += 1) {
      const awMeta = pd.awakening?.[awakening[i]];
      if (!awMeta || awMeta.slot !== 'front') continue;
      const awImg = images.get(awMeta.file);
      if (isImageDrawable(awImg)) drawLayerEntry(awMeta, awImg);
    }

    if (compositeCache.size >= COMPOSITE_CACHE_LIMIT) {
      const oldest = compositeCache.keys().next().value;
      compositeCache.delete(oldest);
    }
    compositeCache.set(cacheKey, off);
    return off;
  }

  // --------------------------------------------------------------------------
  // VFX Ingestion & Animation Timeline
  // --------------------------------------------------------------------------

  function ingestEvents(vfxEvents) {
    if (!Array.isArray(vfxEvents) || vfxEvents.length === 0) return;
    for (let i = 0; i < vfxEvents.length; i += 1) {
      const ev = vfxEvents[i];
      if (!ev || typeof ev !== 'object') continue;

      if (ev.type === 'hit_stop') {
        localHitStop = Math.max(localHitStop, Number(ev.durationSec) || 0.04);
        continue;
      }
      if (ev.type === 'screen_shake') {
        localShake = Math.max(localShake, Number(ev.intensity) || 3);
        continue;
      }
      if (ev.type === 'ult_dim') {
        ultDimMax = Math.max(0.35, Number(ev.durationSec) || 0.55);
        ultDimTimer = ultDimMax;
        ultDimFocus = {
          x: Number(ev.x) || WORLD_W * 0.5,
          y: Number(ev.y) || WORLD_H * 0.5,
          color: ev.color || '#00e5ff',
        };
        continue;
      }

      const maxAge = Math.max(0.14, Number(ev.durationSec) || 0.35);
      const item = { ...ev, age: 0, maxAge };

      // Pre-compute deterministic shards for shield_shatter
      if (ev.type === 'shield_shatter') {
        item.shards = [];
        for (let s = 0; s < 10; s += 1) {
          const ang = (s / 10) * Math.PI * 2 + (s % 2) * 0.22;
          item.shards.push({
            ang,
            speed: 55 + (s % 3) * 32,
            size: 4 + (s % 3) * 2.5,
            spin: (s % 2 === 0 ? 1 : -1) * (4 + (s % 4)),
          });
        }
      }
      activeVfx.push(item);
    }

    if (activeVfx.length > 260) {
      activeVfx.splice(0, activeVfx.length - 260);
    }
  }

  function stepVfx(dt) {
    const stepDt = Math.max(0, Math.min(0.1, Number(dt) || 1 / 60));
    vfxTime += stepDt;

    if (localHitStop > 0) localHitStop = Math.max(0, localHitStop - stepDt);
    if (localShake > 0) localShake = Math.max(0, localShake - stepDt * 34);
    if (ultDimTimer > 0) ultDimTimer = Math.max(0, ultDimTimer - stepDt);

    for (let i = activeVfx.length - 1; i >= 0; i -= 1) {
      activeVfx[i].age += stepDt;
      if (activeVfx[i].age >= activeVfx[i].maxAge) {
        activeVfx.splice(i, 1);
      }
    }

    for (let i = 0; i < motes.length; i += 1) {
      const m = motes[i];
      m.x += (m.vx + Math.sin(vfxTime * 1.4 + m.phase) * 8) * stepDt;
      m.y += m.vy * stepDt;
      if (m.y < 40) {
        m.y = WORLD_H - 50;
        m.x = 80 + ((m.x + 271) % (WORLD_W - 160));
      }
      if (m.x < 40) m.x = WORLD_W - 60;
      else if (m.x > WORLD_W - 40) m.x = 60;
    }
  }

  // --------------------------------------------------------------------------
  // Drawing Primitives: World Map & Ambient Magitech Life
  // --------------------------------------------------------------------------

  function drawProceduralWorldFallback(ctx) {
    const bgGrad = ctx.createLinearGradient(0, 0, WORLD_W, WORLD_H);
    bgGrad.addColorStop(0, '#140f24');
    bgGrad.addColorStop(0.45, '#101b2d');
    bgGrad.addColorStop(1, '#121324');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);

    // Subtle hex/runic grid texture
    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.06)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= WORLD_W; x += 64) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, WORLD_H);
      ctx.stroke();
    }
    for (let y = 0; y <= WORLD_H; y += 64) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(WORLD_W, y);
      ctx.stroke();
    }
    ctx.restore();

    // Stylized zone pads
    const pads = [
      { x: 544, y: 432, r: 180, color: 'rgba(139, 92, 246, 0.22)' },
      { x: 480, y: 1020, r: 280, color: 'rgba(56, 189, 248, 0.14)' },
      { x: 990, y: 1080, r: 230, color: 'rgba(234, 179, 8, 0.12)' },
      { x: 1256, y: 404, r: 140, color: 'rgba(34, 211, 238, 0.16)' },
      { x: 1744, y: 748, r: 160, color: 'rgba(244, 63, 94, 0.14)' },
      { x: 1784, y: 1092, r: 150, color: 'rgba(168, 85, 247, 0.2)' },
    ];
    for (let i = 0; i < pads.length; i += 1) {
      const p = pads[i];
      const g = ctx.createRadialGradient(p.x, p.y, 8, p.x, p.y, p.r);
      g.addColorStop(0, p.color);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawAmbientLife(ctx, t) {
    ctx.save();

    // 1. Pulsing Violet Demon Citadel Portal Vortex
    {
      const p = AMBIENT_LANDMARKS.portal;
      const pulse = 0.88 + Math.sin(t * 3.1) * 0.14;
      const grad = ctx.createRadialGradient(p.x, p.y, 4, p.x, p.y, p.r * pulse);
      grad.addColorStop(0, 'rgba(233, 213, 255, 0.34)');
      grad.addColorStop(0.42, 'rgba(168, 85, 247, 0.24)');
      grad.addColorStop(1, 'rgba(168, 85, 247, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * pulse, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(216, 180, 254, 0.42)';
      ctx.lineWidth = 2;
      for (let ring = 0; ring < 2; ring += 1) {
        const ang0 = t * (1.7 + ring * 0.9) + ring * Math.PI;
        ctx.beginPath();
        ctx.ellipse(p.x, p.y, 26 + ring * 14, 38 + ring * 16, 0, ang0, ang0 + Math.PI * 1.15);
        ctx.stroke();
      }
    }

    // 2. Flickering Warm Guild Campfire Light + Rising Embers
    {
      const cf = AMBIENT_LANDMARKS.campfire;
      const flicker = 0.9 + Math.sin(t * 11.3) * 0.06 + Math.cos(t * 17.1) * 0.04;
      const grad = ctx.createRadialGradient(cf.x, cf.y, 4, cf.x, cf.y, cf.r * flicker);
      grad.addColorStop(0, 'rgba(253, 224, 71, 0.32)');
      grad.addColorStop(0.45, 'rgba(249, 115, 22, 0.2)');
      grad.addColorStop(1, 'rgba(249, 115, 22, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cf.x, cf.y, cf.r * flicker, 0, Math.PI * 2);
      ctx.fill();

      for (let e = 0; e < 5; e += 1) {
        const life = (t * 0.8 + e * 0.2) % 1;
        const ex = cf.x + Math.sin(t * 4 + e * 2.1) * 10;
        const ey = cf.y - 6 - life * 34;
        ctx.fillStyle = `rgba(253, 186, 116, ${(1 - life) * 0.8})`;
        ctx.beginPath();
        ctx.arc(ex, ey, 1.8 * (1 - life * 0.5), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 3. Cyan Scanline Pulse on Holographic Bounty Board
    {
      const bb = AMBIENT_LANDMARKS.bountyBoard;
      const scanY = bb.y - bb.h * 0.45 + ((t * 46) % bb.h);
      const bGrad = ctx.createRadialGradient(bb.x, bb.y, 6, bb.x, bb.y, 82);
      bGrad.addColorStop(0, `rgba(0, 229, 255, ${0.14 + Math.sin(t * 4.2) * 0.04})`);
      bGrad.addColorStop(1, 'rgba(0, 229, 255, 0)');
      ctx.fillStyle = bGrad;
      ctx.beginPath();
      ctx.arc(bb.x, bb.y, 82, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(103, 232, 249, 0.45)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(bb.x - 42, scanY);
      ctx.lineTo(bb.x + 42, scanY + 12);
      ctx.stroke();
    }

    // 4. Trial Anvil Forge Glow
    {
      const af = AMBIENT_LANDMARKS.anvilForge;
      const pulse = 0.85 + Math.sin(t * 6.5) * 0.12;
      const grad = ctx.createRadialGradient(af.x, af.y, 4, af.x, af.y, af.r * pulse);
      grad.addColorStop(0, 'rgba(251, 146, 60, 0.26)');
      grad.addColorStop(1, 'rgba(251, 146, 60, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(af.x, af.y, af.r * pulse, 0, Math.PI * 2);
      ctx.fill();
    }

    // 5. Softly Glowing Elder's Spire Runic Ring
    {
      const es = AMBIENT_LANDMARKS.elderSpire;
      const alpha = 0.22 + Math.sin(t * 2.3) * 0.08;
      ctx.strokeStyle = `rgba(56, 189, 248, ${alpha})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(es.x, es.y, 44, 24, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = `rgba(165, 243, 252, ${alpha * 1.25})`;
      ctx.beginPath();
      ctx.ellipse(es.x, es.y, 32, 17, 0, t * 1.1, t * 1.1 + Math.PI * 1.3);
      ctx.stroke();
    }

    // 6. Abyssal Altar Magenta Runic Pulse
    {
      const aa = AMBIENT_LANDMARKS.abyssalAltar;
      const alpha = 0.18 + Math.sin(t * 2.0 + 1.1) * 0.08;
      ctx.strokeStyle = `rgba(232, 121, 249, ${alpha})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(aa.x, aa.y, 82, 46, 0, -t * 0.5, -t * 0.5 + Math.PI * 1.5);
      ctx.stroke();
    }

    // 7. Drifting Ambient Magitech Motes
    for (let i = 0; i < motes.length; i += 1) {
      const m = motes[i];
      const twinkle = 0.35 + Math.sin(t * 3.4 + m.phase) * 0.3;
      ctx.globalAlpha = Math.max(0.08, twinkle);
      ctx.fillStyle = m.color;
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.size, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Drawing Entities: Monsters, Heroes, Player, NPCs, Turrets, Scrolls, Airship
  // --------------------------------------------------------------------------

  function drawContactShadow(ctx, x, y, rx, ry) {
    ctx.save();
    ctx.fillStyle = 'rgba(4, 7, 16, 0.52)';
    ctx.beginPath();
    ctx.ellipse(x, y + 2, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawControlledTargetRing(ctx, x, y, color, t) {
    ctx.save();
    const pulse = 1 + Math.sin(t * 4.5) * 0.07;
    ctx.strokeStyle = color || '#00e5ff';
    ctx.lineWidth = 2.2;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.ellipse(x, y + 2, 22 * pulse, 9.5 * pulse, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Rotating 4 corner ticks
    ctx.lineWidth = 2;
    for (let i = 0; i < 4; i += 1) {
      const a = t * 1.4 + (i * Math.PI) / 2;
      ctx.beginPath();
      ctx.ellipse(x, y + 2, 26 * pulse, 11.5 * pulse, 0, a, a + 0.45);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawPaperdollActor(ctx, actor, isControlled, isHovered, t) {
    const pose = actor.pose || 'idle';
    const bodyKey = mapPoseToBodyKey(pose, t);
    const facing = actor.facing === -1 ? -1 : 1;
    const level = actor.level || 1;
    const isMoving = pose === 'walk';
    const isAttacking = pose === 'attack';
    const isCasting = pose === 'cast' || pose === 'channel';

    // Subtle idle breathing, walk stride bob, attack lunge
    const breatheY = 1 + Math.sin(t * 3.0 + (actor.x || 0) * 0.02) * 0.018;
    const walkBob = isMoving ? -Math.abs(Math.sin(t * 9.5)) * 2.8 : 0;
    const lungeX = isAttacking ? Math.cos(actor.aimAngle || 0) * 7 : 0;
    const lungeY = isAttacking ? Math.sin(actor.aimAngle || 0) * 3.5 : 0;
    const drawX = actor.x + lungeX;
    const drawY = actor.y + lungeY + walkBob;

    drawContactShadow(ctx, actor.x, actor.y, 16, 6.5);

    if (isControlled) {
      drawControlledTargetRing(ctx, actor.x, actor.y, '#00e5ff', t);
    } else if (isHovered) {
      drawControlledTargetRing(ctx, actor.x, actor.y, '#eab308', t);
    }

    // Spell-cast floor runic circle glow
    if (isCasting) {
      ctx.save();
      const accent = actor.paperdoll?.accentColor || '#00e5ff';
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(actor.x, actor.y + 1, 24, 10, 0, t * 2, t * 2 + Math.PI * 1.5);
      ctx.stroke();
      ctx.restore();
    }

    const composite = getCompositePaperdollCanvas(actor.paperdoll, level, bodyKey);
    if (composite) {
      const pd = manifest.paperdoll;
      const fw = pd.frameSize?.width || 128;
      const fh = pd.frameSize?.height || 128;
      const ax = pd.anchor?.x ?? fw * 0.5;
      const ay = pd.anchor?.y ?? fh * 0.891;

      ctx.save();
      ctx.translate(drawX, drawY);
      ctx.scale(facing * HERO_DRAW_SCALE, HERO_DRAW_SCALE * breatheY);
      ctx.drawImage(composite, -ax, -ay, fw, fh);
      ctx.restore();
    } else {
      drawPaperdollFallback(ctx, actor.paperdoll, {
        x: drawX,
        y: drawY,
        scale: 1.05,
        level,
        facing,
        pose: bodyKey,
      });
    }

    // Carried Loot Chest (for Test/Review/C3 stages)
    if (actor.carryingChest) {
      const chestMeta = manifest?.monsters?.loot_chest;
      const chestImg = chestMeta ? images.get(chestMeta.file) : null;
      const cx = drawX + facing * 12;
      const cy = drawY - 34 + Math.sin(t * 7) * 1.5;
      if (isImageDrawable(chestImg)) {
        const cw = (chestMeta.width || 144) * 0.24;
        const ch = (chestMeta.height || 144) * 0.24;
        ctx.drawImage(chestImg, cx - cw * 0.5, cy - ch * 0.5, cw, ch);
      } else {
        ctx.save();
        ctx.fillStyle = '#eab308';
        ctx.strokeStyle = '#1e1b24';
        ctx.lineWidth = 1.5;
        ctx.fillRect(cx - 9, cy - 7, 18, 14);
        ctx.strokeRect(cx - 9, cy - 7, 18, 14);
        ctx.fillStyle = '#00e5ff';
        ctx.fillRect(cx - 2, cy - 2, 4, 4);
        ctx.restore();
      }
    }
  }

  function drawMonsterEntity(ctx, monster, isHovered, t) {
    const species = MONSTER_CATALOG[monster.speciesId] || MONSTER_CATALOG.crystal_slime;
    const meta = manifest?.monsters?.[monster.speciesId];
    const img = meta ? images.get(meta.file) : null;
    const facing = monster.facing === -1 ? -1 : 1;
    const r = monster.radius || species.radius || 18;
    const isBoss = Boolean(monster.isBoss || monster.tier >= 6);
    const affixes = Array.isArray(monster.affixes) ? monster.affixes : [];

    // Ground contact shadow
    drawContactShadow(ctx, monster.x, monster.y, r * 0.95, Math.max(6, r * 0.36));

    // Affix ground auras (behind monster body)
    if (affixes.includes('cursed')) {
      ctx.save();
      const grad = ctx.createRadialGradient(monster.x, monster.y, 4, monster.x, monster.y, r + 18);
      grad.addColorStop(0, 'rgba(127, 29, 29, 0.55)');
      grad.addColorStop(0.65, 'rgba(239, 68, 68, 0.28)');
      grad.addColorStop(1, 'rgba(239, 68, 68, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(monster.x, monster.y, r + 18, (r + 18) * 0.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.72)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.ellipse(monster.x, monster.y, r + 10, (r + 10) * 0.45, 0, t * 2.2, t * 2.2 + Math.PI * 1.4);
      ctx.stroke();
      ctx.restore();
    }

    if (affixes.includes('enraged')) {
      ctx.save();
      const pulse = 1 + Math.sin(t * 7.5) * 0.12;
      ctx.strokeStyle = 'rgba(249, 115, 22, 0.85)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.ellipse(monster.x, monster.y, (r + 12) * pulse, (r + 12) * 0.48 * pulse, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    if (isHovered) {
      drawControlledTargetRing(ctx, monster.x, monster.y, monster.track === 'real' ? '#f43f5e' : '#eab308', t);
    }

    // Subtle monster hover/breathe
    const breathe = 1 + Math.sin(t * (isBoss ? 2.4 : 3.8) + monster.x * 0.03) * 0.03;
    const hoverY = (monster.speciesId === 'glitch_wisp' || monster.speciesId === 'thunder_wyvern' || monster.speciesId === 'void_dragon')
      ? Math.sin(t * 3.5 + monster.y * 0.02) * 4.5
      : 0;
    const stunShake = (monster.stunTimer || 0) > 0 ? Math.sin(t * 48) * 2.5 : 0;

    if (isImageDrawable(img) && meta) {
      const dw = (meta.width || 160) * (meta.scale || 0.5);
      const dh = (meta.height || 160) * (meta.scale || 0.5);
      const ay = dh * (meta.anchorY || 0.93);
      ctx.save();
      ctx.translate(monster.x + stunShake, monster.y + hoverY);
      ctx.scale(facing, breathe);
      ctx.drawImage(img, -dw * 0.5, -ay, dw, dh);
      ctx.restore();
    } else {
      // Crisp procedural magitech monster silhouette fallback
      const pal = monster.palette || species.palette || { primary: '#a855f7', accent: '#00e5ff', eye: '#ffffff' };
      ctx.save();
      ctx.translate(monster.x + stunShake, monster.y + hoverY);
      ctx.scale(facing, breathe);
      ctx.fillStyle = pal.primary;
      ctx.strokeStyle = pal.accent;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, -r * 0.9, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Glowing eyes
      ctx.fillStyle = pal.eye || '#ffffff';
      ctx.beginPath();
      ctx.arc(r * 0.28, -r * 1.0, Math.max(2, r * 0.14), 0, Math.PI * 2);
      ctx.arc(-r * 0.12, -r * 1.0, Math.max(2, r * 0.14), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Sealed Dependency Affix: Purple crystal hex barrier + 3 orbiting lock sigils
    if (affixes.includes('sealed')) {
      ctx.save();
      const cy = monster.y - r * 0.95;
      const br = r + 14;
      ctx.fillStyle = 'rgba(168, 85, 247, 0.18)';
      ctx.strokeStyle = 'rgba(192, 132, 252, 0.88)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < 6; i += 1) {
        const ang = (i * Math.PI) / 3 + t * 0.4;
        const px = monster.x + Math.cos(ang) * br;
        const py = cy + Math.sin(ang) * br * 0.86;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // 3 Orbiting Arcane Lock Diamonds
      ctx.fillStyle = '#e9d5ff';
      for (let k = 0; k < 3; k += 1) {
        const ang = t * 1.8 + (k * Math.PI * 2) / 3;
        const lx = monster.x + Math.cos(ang) * (br + 5);
        const ly = cy + Math.sin(ang) * (br * 0.65);
        ctx.beginPath();
        ctx.moveTo(lx, ly - 5);
        ctx.lineTo(lx + 4, ly);
        ctx.lineTo(lx, ly + 5);
        ctx.lineTo(lx - 4, ly);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Assist Guild Boss Mark (+15% Ship bonus!)
    if (monster.bossMark) {
      ctx.save();
      const my = monster.y - r * 2.1 - 14 + Math.sin(t * 5) * 2;
      ctx.strokeStyle = '#eab308';
      ctx.fillStyle = 'rgba(234, 179, 8, 0.22)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(monster.x, my - 8);
      ctx.lineTo(monster.x + 8, my);
      ctx.lineTo(monster.x, my + 8);
      ctx.lineTo(monster.x - 8, my);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Stun orbit indicator
    if ((monster.stunTimer || 0) > 0) {
      ctx.save();
      const sy = monster.y - r * 1.9;
      ctx.fillStyle = '#fde047';
      for (let s = 0; s < 3; s += 1) {
        const a = t * 6 + (s * Math.PI * 2) / 3;
        ctx.beginPath();
        ctx.arc(monster.x + Math.cos(a) * 14, sy + Math.sin(a) * 4, 2.6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function drawNpcEntity(ctx, npc, t) {
    if (npc.role === 'overlord') {
      const meta = manifest?.monsters?.overlord_boss;
      const img = meta ? images.get(meta.file) : null;
      const hover = Math.sin(t * 2.2) * 5;
      drawContactShadow(ctx, npc.x, npc.y, 34, 13);

      // Violet boss aura when casting Bounty Scroll
      if ((npc.castingTimer || 0) > 0) {
        ctx.save();
        ctx.strokeStyle = '#c084fc';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.ellipse(npc.x, npc.y, 44, 18, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      if (isImageDrawable(img) && meta) {
        const dw = (meta.width || 256) * (meta.scale || 0.72) * 0.78;
        const dh = (meta.height || 256) * (meta.scale || 0.72) * 0.78;
        const ay = dh * (meta.anchorY || 0.938);
        ctx.drawImage(img, npc.x - dw * 0.5, npc.y - ay + hover, dw, dh);
      } else {
        ctx.save();
        ctx.fillStyle = '#581c87';
        ctx.strokeStyle = '#d8b4fe';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(npc.x, npc.y - 38 + hover, 28, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      return;
    }

    const doll = NPC_PAPERDOLLS[npc.role] || NPC_PAPERDOLLS.clerk;
    const npcLevel = npc.role === 'elder' ? 88 : 42;
    drawPaperdollActor(ctx, {
      ...npc,
      paperdoll: doll,
      level: npcLevel,
      pose: npc.role === 'elder' ? 'channel' : 'idle',
    }, false, false, t);
  }

  function drawSummonTurret(ctx, s, t) {
    ctx.save();
    const bob = Math.sin(t * 5.2 + s.x * 0.05) * 4;
    const cy = s.y - 18 + bob;
    drawContactShadow(ctx, s.x, s.y, 12, 5);

    // Outer rotating targeting ring
    ctx.strokeStyle = s.color || '#00e5ff';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(s.x, cy, 13, t * 3, t * 3 + Math.PI * 1.4);
    ctx.stroke();

    // Magitech crystal diamond core
    ctx.fillStyle = s.color || '#00e5ff';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(s.x, cy - 11);
    ctx.lineTo(s.x + 8, cy);
    ctx.lineTo(s.x, cy + 11);
    ctx.lineTo(s.x - 8, cy);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function drawAirship(ctx, ship, t) {
    if (!ship) return;
    ctx.save();
    const bob = Math.sin(t * 2.5) * 3.5;
    const sx = ship.x;
    const sy = ship.y - 24 + bob;
    const departing = ship.state === 'departing';

    drawContactShadow(ctx, ship.x, ship.y + 8, 38, 12);

    // Thruster flame when departing
    if (departing) {
      ctx.fillStyle = 'rgba(0, 229, 255, 0.72)';
      ctx.beginPath();
      ctx.moveTo(sx - 34, sy);
      ctx.lineTo(sx - 66 - Math.sin(t * 32) * 8, sy - 6);
      ctx.lineTo(sx - 66 - Math.sin(t * 32) * 8, sy + 6);
      ctx.closePath();
      ctx.fill();
    }

    // Sleek dark-obsidian magitech hull
    ctx.fillStyle = '#1e293b';
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sx + 38, sy);
    ctx.lineTo(sx + 18, sy - 12);
    ctx.lineTo(sx - 32, sy - 10);
    ctx.lineTo(sx - 38, sy + 2);
    ctx.lineTo(sx - 24, sy + 12);
    ctx.lineTo(sx + 22, sy + 10);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Glowing cyan cabin strip
    ctx.fillStyle = '#00e5ff';
    ctx.fillRect(sx - 12, sy - 4, 28, 4);
    ctx.restore();
  }

  function drawBountyScroll(ctx, sc, t) {
    ctx.save();
    const glow = ctx.createRadialGradient(sc.x, sc.y, 2, sc.x, sc.y, 22);
    glow.addColorStop(0, 'rgba(0, 229, 255, 0.75)');
    glow.addColorStop(1, 'rgba(0, 229, 255, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(sc.x, sc.y, 22, 0, Math.PI * 2);
    ctx.fill();

    ctx.translate(sc.x, sc.y);
    ctx.rotate(Math.sin(t * 12) * 0.25);
    ctx.fillStyle = '#e0f2fe';
    ctx.strokeStyle = '#00e5ff';
    ctx.lineWidth = 1.6;
    ctx.fillRect(-10, -6, 20, 12);
    ctx.strokeRect(-10, -6, 20, 12);
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Overhead Entity HUD (Monsters HP/Shield/Tier, Heroes Nameplate & XP)
  // --------------------------------------------------------------------------

  function drawMonsterHud(ctx, monster) {
    const r = monster.radius || 18;
    const isBoss = Boolean(monster.isBoss || monster.tier >= 6);
    const meta = manifest?.monsters?.[monster.speciesId];
    const spriteH = meta ? (meta.height || 160) * (meta.scale || 0.5) * (meta.anchorY || 0.93) : r * 2;
    const barW = Math.max(46, Math.min(104, r * 2.4));
    const x0 = monster.x - barW * 0.5;
    const y0 = monster.y - Math.max(r * 2 + 12, spriteH * 0.92) - 8;

    ctx.save();

    // Compact Tier badge (T1..T8)
    const tier = monster.tier || 1;
    const tierCol = TIER_COLORS[tier] || '#38bdf8';
    ctx.fillStyle = 'rgba(10, 14, 24, 0.88)';
    ctx.strokeStyle = tierCol;
    ctx.lineWidth = 1.2;
    ctx.fillRect(x0 - 22, y0 - 2, 20, 13);
    ctx.strokeRect(x0 - 22, y0 - 2, 20, 13);
    ctx.fillStyle = tierCol;
    ctx.font = 'bold 9px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`T${tier}`, x0 - 12, y0 + 4.5);

    // HP bar background
    const hpRatio = Math.max(0, Math.min(1, (monster.hp || 0) / Math.max(1, monster.maxHp || 1)));
    ctx.fillStyle = 'rgba(8, 12, 22, 0.9)';
    ctx.fillRect(x0, y0, barW, 6);
    ctx.fillStyle = monster.track === 'real' ? (isBoss ? '#f43f5e' : '#ec4899') : '#f59e0b';
    ctx.fillRect(x0 + 1, y0 + 1, Math.max(0, (barW - 2) * hpRatio), 4);

    // Noise Shield bar (cyan) directly underneath HP when shield exists
    if ((monster.maxShieldHp || 0) > 0 && (monster.shieldHp || 0) > 0) {
      const shRatio = Math.max(0, Math.min(1, monster.shieldHp / monster.maxShieldHp));
      ctx.fillStyle = 'rgba(8, 14, 26, 0.88)';
      ctx.fillRect(x0, y0 + 7, barW, 4);
      ctx.fillStyle = '#00e5ff';
      ctx.fillRect(x0 + 1, y0 + 8, Math.max(0, (barW - 2) * shRatio), 2);
    }

    // Compact PR / Boss title tag
    if (monster.track === 'real' || monster.isMimic) {
      const label = monster.isMimic
        ? 'MIMIC'
        : String(monster.title || monster.speciesName || '').slice(0, 18);
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillStyle = 'rgba(8, 12, 22, 0.8)';
      const tw = Math.min(130, label.length * 6.5 + 10);
      ctx.fillRect(monster.x - tw * 0.5, y0 - 15, tw, 13);
      ctx.fillStyle = monster.isMimic ? '#fde047' : '#f8fafc';
      ctx.fillText(label, monster.x, y0 - 3);
    }

    ctx.restore();
  }

  function drawActorNameplate(ctx, actor, isControlled, placedRects = null) {
    const cls = getClassMeta(actor.classId);
    const prog = levelFromTotalXp(actor.totalXp || 0);
    const lvLabel = actor.paragon > 0 ? `Lv.${actor.level}+${actor.paragon}` : `Lv.${actor.level || 1}`;
    const nameStr = String(actor.name || actor.projectId || 'Hero').slice(0, 14);
    const fullText = `${lvLabel} ${nameStr}`;

    ctx.save();
    ctx.font = 'bold 9.5px sans-serif';
    const measured = typeof ctx.measureText === 'function' ? ctx.measureText(fullText)?.width : null;
    const textW = Number.isFinite(measured) && measured > 0 ? measured : fullText.length * 5.4;
    const pillH = 15;
    const pillW = Math.max(44, Math.min(116, Math.ceil(textW) + 11));
    const x0 = actor.x - pillW * 0.5;
    let y0 = actor.y - 68;

    if (Array.isArray(placedRects)) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        let collided = false;
        for (let j = 0; j < placedRects.length; j += 1) {
          const r = placedRects[j];
          const overlapX = x0 < r.x + r.w + 3 && x0 + pillW + 3 > r.x;
          const overlapY = y0 < r.y + r.h + 2 && y0 + pillH + 2 > r.y;
          if (overlapX && overlapY) {
            y0 = r.y - pillH - 3;
            collided = true;
            break;
          }
        }
        if (!collided) break;
      }
      placedRects.push({ x: x0, y: y0, w: pillW, h: pillH });
    }

    ctx.fillStyle = isControlled ? 'rgba(8, 22, 38, 0.90)' : 'rgba(10, 15, 28, 0.82)';
    ctx.strokeStyle = isControlled ? '#00e5ff' : (cls.accent || '#38bdf8');
    ctx.lineWidth = isControlled ? 1.4 : 1.0;
    ctx.fillRect(x0, y0, pillW, pillH);
    ctx.strokeRect(x0, y0, pillW, pillH);

    // Compact class color accent bar on left edge
    ctx.fillStyle = cls.accent || '#00e5ff';
    ctx.fillRect(x0 + 1, y0 + 1, 2.5, pillH - 2);

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(fullText, x0 + 6, y0 + 6.8);

    // XP micro-bar along bottom of nameplate
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(x0 + 3.5, y0 + 12.2, pillW - 5.5, 1.5);
    ctx.fillStyle = isControlled ? '#00e5ff' : '#eab308';
    ctx.fillRect(x0 + 3.5, y0 + 12.2, Math.max(2, (pillW - 5.5) * (prog.progress || 0)), 1.5);

    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Cinema-Grade Combat & Skill VFX Rendering
  // --------------------------------------------------------------------------

  function drawGroundZones(ctx, zones, t) {
    if (!Array.isArray(zones) || zones.length === 0) return;
    ctx.save();
    for (let i = 0; i < zones.length; i += 1) {
      const z = zones[i];
      const frac = 1 - Math.max(0, Math.min(1, (z.remainingSec || 0) / Math.max(0.05, z.totalDelaySec || 0.35)));
      ctx.fillStyle = z.color || '#8b5cf6';
      ctx.globalAlpha = 0.14 + frac * 0.22;
      ctx.beginPath();
      ctx.ellipse(z.x, z.y, z.radius * frac, z.radius * 0.62 * frac, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = 0.85;
      ctx.strokeStyle = z.color || '#8b5cf6';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(z.x, z.y, z.radius, z.radius * 0.62, 0, t * 2, t * 2 + Math.PI * 1.7);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawLiveProjectiles(ctx, projectiles, t) {
    if (!Array.isArray(projectiles) || projectiles.length === 0) return;
    ctx.save();
    for (let i = 0; i < projectiles.length; i += 1) {
      const p = projectiles[i];
      const ang = Math.atan2(p.vy || 0, p.vx || 1);
      // Neon ribbon trail
      ctx.strokeStyle = p.color || '#facc15';
      ctx.lineWidth = 3.5;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - 12);
      ctx.lineTo(p.x - Math.cos(ang) * 26, p.y - 12 - Math.sin(ang) * 26);
      ctx.stroke();

      // Spinning tarot/plasma core
      ctx.save();
      ctx.translate(p.x, p.y - 12);
      ctx.rotate(ang + t * 14);
      ctx.globalAlpha = 1;
      ctx.fillStyle = p.color || '#facc15';
      ctx.strokeStyle = p.accent || '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.fillRect(-6, -4, 12, 8);
      ctx.strokeRect(-6, -4, 12, 8);
      ctx.restore();
    }
    ctx.restore();
  }

  function drawVfxTimeline(ctx, t) {
    for (let i = 0; i < activeVfx.length; i += 1) {
      const v = activeVfx[i];
      const p = Math.max(0, Math.min(1, v.age / Math.max(0.01, v.maxAge)));
      const fade = 1 - p;

      ctx.save();
      if (v.type === 'slash_arc') {
        const range = v.range || 84;
        const arcRad = ((v.arcDeg || 120) * Math.PI) / 180;
        const ang = v.angle || 0;
        const sweepStart = ang - arcRad * 0.5;
        const sweepEnd = sweepStart + arcRad * Math.min(1, p * 2.4);

        // Outer neon bloom
        ctx.globalAlpha = fade * 0.48;
        ctx.strokeStyle = v.color || '#00e5ff';
        ctx.lineWidth = 18 * fade + 4;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(v.x, v.y - 18, range * (0.72 + p * 0.25), sweepStart, sweepEnd);
        ctx.stroke();

        // Crisp white-hot core arc
        ctx.globalAlpha = fade * 0.95;
        ctx.strokeStyle = v.accent || '#ffffff';
        ctx.lineWidth = 4.5 * fade + 1.5;
        ctx.beginPath();
        ctx.arc(v.x, v.y - 18, range * (0.76 + p * 0.25), sweepStart, sweepEnd);
        ctx.stroke();
      } else if (v.type === 'beam') {
        const tx = v.tx ?? v.x + 220;
        const ty = v.ty ?? v.y;
        const w = v.width || 32;

        // Outer neon bloom
        ctx.globalAlpha = fade * 0.42;
        ctx.strokeStyle = v.color || '#00e5ff';
        ctx.lineWidth = w * (0.7 + fade * 0.6);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(v.x, v.y - 20);
        ctx.lineTo(tx, ty - 20);
        ctx.stroke();

        // Bright inner plasma beam
        ctx.globalAlpha = fade;
        ctx.strokeStyle = v.accent || '#ffffff';
        ctx.lineWidth = Math.max(3, w * 0.26 * fade);
        ctx.beginPath();
        ctx.moveTo(v.x, v.y - 20);
        ctx.lineTo(tx, ty - 20);
        ctx.stroke();

        // Muzzle flare
        ctx.fillStyle = v.accent || '#ffffff';
        ctx.globalAlpha = fade * 0.85;
        ctx.beginPath();
        ctx.arc(v.x, v.y - 20, w * 0.35 * fade, 0, Math.PI * 2);
        ctx.fill();
      } else if (v.type === 'projectile') {
        const tx = v.tx ?? v.x + Math.cos(v.angle || 0) * 60;
        const ty = v.ty ?? v.y + Math.sin(v.angle || 0) * 60;
        const px = v.x + (tx - v.x) * p;
        const py = v.y + (ty - v.y) * p - 14;
        ctx.strokeStyle = v.color || '#facc15';
        ctx.lineWidth = 3;
        ctx.globalAlpha = fade * 0.7;
        ctx.beginPath();
        ctx.moveTo(v.x, v.y - 14);
        ctx.lineTo(px, py);
        ctx.stroke();
        ctx.fillStyle = v.accent || '#ffffff';
        ctx.globalAlpha = fade;
        ctx.beginPath();
        ctx.arc(px, py, 5, 0, Math.PI * 2);
        ctx.fill();
      } else if (v.type === 'lightning_chain' && Array.isArray(v.points) && v.points.length >= 2) {
        const pts = v.points;
        // Jagged multi-hop arcs
        for (let pass = 0; pass < 2; pass += 1) {
          ctx.strokeStyle = pass === 0 ? (v.color || '#8b5cf6') : (v.accent || '#e0f2fe');
          ctx.lineWidth = pass === 0 ? 6.5 * fade : 2.2 * fade;
          ctx.globalAlpha = pass === 0 ? fade * 0.55 : fade;
          ctx.beginPath();
          for (let h = 0; h < pts.length - 1; h += 1) {
            const a = pts[h];
            const b = pts[h + 1];
            const segs = 4;
            ctx.moveTo(a.x, a.y - 18);
            for (let s = 1; s < segs; s += 1) {
              const frac = s / segs;
              const jx = Math.sin(t * 60 + h * 7 + s * 13) * 11;
              const jy = Math.cos(t * 54 + h * 5 + s * 11) * 9;
              ctx.lineTo(a.x + (b.x - a.x) * frac + jx, a.y + (b.y - a.y) * frac - 18 + jy);
            }
            ctx.lineTo(b.x, b.y - 18);
          }
          ctx.stroke();
        }
      } else if (v.type === 'ground_ring') {
        const baseR = v.radius || 72;
        const r = v.phase === 'telegraph' ? baseR : baseR * (0.35 + p * 0.75);
        ctx.globalAlpha = v.phase === 'telegraph' ? 0.35 + p * 0.35 : fade * 0.85;
        ctx.strokeStyle = v.color || '#eab308';
        ctx.lineWidth = v.phase === 'detonate' ? 5 * fade + 1.5 : 2.5;
        ctx.beginPath();
        ctx.ellipse(v.x, v.y, r, r * 0.58, 0, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = v.accent || v.color || '#eab308';
        ctx.globalAlpha = v.phase === 'telegraph' ? 0.14 : fade * 0.22;
        ctx.beginPath();
        ctx.ellipse(v.x, v.y, r * 0.9, r * 0.52, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (v.type === 'dash_ghost') {
        ctx.globalAlpha = fade * 0.55;
        ctx.fillStyle = v.color || '#00e5ff';
        ctx.beginPath();
        ctx.ellipse(v.x, v.y - 26, 13, 25, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (v.type === 'shield_shatter') {
        const shards = v.shards || [];
        ctx.fillStyle = v.color || '#38bdf8';
        ctx.strokeStyle = '#e0f2fe';
        ctx.lineWidth = 1.2;
        ctx.globalAlpha = fade;
        for (let s = 0; s < shards.length; s += 1) {
          const sh = shards[s];
          const sx = v.x + Math.cos(sh.ang) * sh.speed * p;
          const sy = v.y - 16 + Math.sin(sh.ang) * sh.speed * p + p * p * 26;
          ctx.save();
          ctx.translate(sx, sy);
          ctx.rotate(sh.spin * p);
          ctx.beginPath();
          ctx.moveTo(0, -sh.size);
          ctx.lineTo(sh.size * 0.7, 0);
          ctx.lineTo(0, sh.size);
          ctx.lineTo(-sh.size * 0.7, 0);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
      } else if (v.type === 'level_up_pillar') {
        // Towering radiant golden-cyan ascension beam
        const col = v.color || '#eab308';
        const beamW = 42 * (1 - p * 0.55);
        const grad = ctx.createLinearGradient(v.x, v.y, v.x, v.y - 280);
        grad.addColorStop(0, col);
        grad.addColorStop(0.5, 'rgba(0, 229, 255, 0.55)');
        grad.addColorStop(1, 'rgba(0, 229, 255, 0)');
        ctx.globalAlpha = fade * 0.85;
        ctx.fillStyle = grad;
        ctx.fillRect(v.x - beamW * 0.5, v.y - 280, beamW, 280);

        // Rising concentric runic ring
        ctx.strokeStyle = '#fef08a';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.ellipse(v.x, v.y - p * 110, 34 * (1 - p * 0.2), 13, 0, 0, Math.PI * 2);
        ctx.stroke();

        // Banner text
        ctx.globalAlpha = Math.min(1, fade * 1.4);
        ctx.font = 'bold 14px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.strokeStyle = '#090d18';
        ctx.lineWidth = 4;
        const msg = v.evolved ? `EVOLVED! LV.${v.newLevel}` : `LEVEL UP! LV.${v.newLevel}`;
        ctx.strokeText(msg, v.x, v.y - 84 - p * 26);
        ctx.fillStyle = v.evolved ? '#fde047' : '#67e8f9';
        ctx.fillText(msg, v.x, v.y - 84 - p * 26);
      } else if (v.type === 'damage_number') {
        const lift = p * 34;
        const popScale = p < 0.16 ? 0.8 + (p / 0.16) * 0.45 : 1.25 - (p - 0.16) * 0.25;
        const txt = v.blocked ? 'SEALED' : String(v.value || 0);
        ctx.translate(v.x, v.y - lift);
        ctx.scale(popScale, popScale);
        ctx.globalAlpha = fade > 0.25 ? 1 : fade * 4;
        ctx.font = v.blocked ? 'bold 11px monospace' : 'bold 14px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.strokeStyle = '#070a14';
        ctx.lineWidth = 3.5;
        ctx.strokeText(txt, 0, 0);
        ctx.fillStyle = v.blocked ? '#d8b4fe' : (v.shieldHit ? '#38bdf8' : (v.color || '#fef08a'));
        ctx.fillText(txt, 0, 0);
      }
      ctx.restore();
    }
  }

  // --------------------------------------------------------------------------
  // Full Frame Render Pass
  // --------------------------------------------------------------------------

  function render(ctx, snapshot, camera, viewW, viewH, renderOpts = {}) {
    if (!ctx || !snapshot) return lastFrameStats;
    const vw = Math.max(1, Number(viewW) || 1280);
    const vh = Math.max(1, Number(viewH) || 720);
    const cam = camera || createCameraState();
    const hoveredId = renderOpts.hoveredId || null;
    const t = Number.isFinite(snapshot.time) ? snapshot.time : vfxTime;

    // Combine sim shake + local VFX shake
    const shakeMag = Math.max(localShake, Number(snapshot.shakeIntensity) || 0);
    const shakeX = shakeMag > 0.15 ? Math.sin(t * 78) * shakeMag * 0.7 : 0;
    const shakeY = shakeMag > 0.15 ? Math.cos(t * 64) * shakeMag * 0.6 : 0;

    // Clear canvas viewport
    ctx.save();
    ctx.fillStyle = '#080b14';
    ctx.fillRect(0, 0, vw, vh);

    // Apply camera transform
    ctx.translate(vw * 0.5 + shakeX, vh * 0.5 + shakeY);
    ctx.scale(cam.zoom, cam.zoom);
    ctx.translate(-cam.x, -cam.y);

    // 1. World Map Night Background (or procedural HD-2D fallback while loading)
    const mapImg = manifest?.worldMap ? images.get(manifest.worldMap) : null;
    if (isImageDrawable(mapImg)) {
      ctx.drawImage(mapImg, 0, 0, WORLD_W, WORLD_H);
    } else {
      drawProceduralWorldFallback(ctx);
    }

    // 2. Animated Ambient Magitech Life (portal vortex, campfire, holo board, Elder Spire, motes)
    drawAmbientLife(ctx, t);

    // 3. Ground AoE Telegraphs & Zones (below character feet)
    drawGroundZones(ctx, snapshot.zones, t);

    // 4. Build unified Y-Sorted render queue (Entities + 9 Foreground Occlusion Masks!)
    const sortItems = [];
    const masks = Array.isArray(manifest?.masks) ? manifest.masks : [];
    for (let i = 0; i < masks.length; i += 1) {
      const m = masks[i];
      if (!m) continue;
      sortItems.push({ kind: 'mask', mask: m, sortY: Number(m.sortY) || (m.y + m.h), tie: 2 });
    }

    if (Array.isArray(snapshot.npcs)) {
      for (let i = 0; i < snapshot.npcs.length; i += 1) {
        const n = snapshot.npcs[i];
        sortItems.push({ kind: 'npc', entity: n, sortY: n.y, tie: 0 });
      }
    }

    if (Array.isArray(snapshot.monsters)) {
      for (let i = 0; i < snapshot.monsters.length; i += 1) {
        const m = snapshot.monsters[i];
        if (m && m.alive !== false) {
          sortItems.push({ kind: 'monster', entity: m, sortY: m.y, tie: 0 });
        }
      }
    }

    if (Array.isArray(snapshot.heroes)) {
      for (let i = 0; i < snapshot.heroes.length; i += 1) {
        const h = snapshot.heroes[i];
        if (h && h.alive !== false) {
          sortItems.push({ kind: 'hero', entity: h, sortY: h.y, tie: 1 });
        }
      }
    }

    if (snapshot.player && snapshot.player.alive !== false) {
      sortItems.push({ kind: 'player', entity: snapshot.player, sortY: snapshot.player.y, tie: 1 });
    }

    if (Array.isArray(snapshot.summons)) {
      for (let i = 0; i < snapshot.summons.length; i += 1) {
        const s = snapshot.summons[i];
        sortItems.push({ kind: 'summon', entity: s, sortY: s.y, tie: 1 });
      }
    }

    if (snapshot.airship) {
      sortItems.push({ kind: 'airship', entity: snapshot.airship, sortY: snapshot.airship.y, tie: 1 });
    }

    if (Array.isArray(snapshot.bountyScrolls)) {
      for (let i = 0; i < snapshot.bountyScrolls.length; i += 1) {
        const sc = snapshot.bountyScrolls[i];
        sortItems.push({ kind: 'scroll', entity: sc, sortY: sc.y + 40, tie: 3 });
      }
    }

    sortItems.sort((a, b) => (a.sortY - b.sortY) || (a.tie - b.tie));

    let masksDrawn = 0;
    const controlledId = snapshot.controlledId || 'player';
    for (let i = 0; i < sortItems.length; i += 1) {
      const item = sortItems[i];
      if (item.kind === 'mask') {
        const mk = item.mask;
        const mImg = images.get(mk.file);
        if (isImageDrawable(mImg)) {
          ctx.drawImage(mImg, mk.x, mk.y, mk.w, mk.h);
          masksDrawn += 1;
        }
      } else if (item.kind === 'npc') {
        drawNpcEntity(ctx, item.entity, t);
      } else if (item.kind === 'monster') {
        drawMonsterEntity(ctx, item.entity, hoveredId === item.entity.id, t);
      } else if (item.kind === 'hero') {
        const isCtrl = controlledId === item.entity.projectId;
        drawPaperdollActor(ctx, item.entity, isCtrl, hoveredId === item.entity.id, t);
      } else if (item.kind === 'player') {
        const isCtrl = controlledId === 'player';
        drawPaperdollActor(ctx, item.entity, isCtrl, hoveredId === item.entity.id, t);
      } else if (item.kind === 'summon') {
        drawSummonTurret(ctx, item.entity, t);
      } else if (item.kind === 'airship') {
        drawAirship(ctx, item.entity, t);
      } else if (item.kind === 'scroll') {
        drawBountyScroll(ctx, item.entity, t);
      }
    }

    // 5. Crisp Overhead Entity HUD Bars & Nameplates (always readable above occlusion masks)
    if (Array.isArray(snapshot.monsters)) {
      for (let i = 0; i < snapshot.monsters.length; i += 1) {
        const m = snapshot.monsters[i];
        if (m && m.alive !== false) drawMonsterHud(ctx, m);
      }
    }
    const placedActorPlates = [];
    if (Array.isArray(snapshot.heroes)) {
      const sortedHeroes = [...snapshot.heroes]
        .filter((h) => h && h.alive !== false)
        .sort((a, b) => a.y - b.y);
      for (let i = 0; i < sortedHeroes.length; i += 1) {
        const h = sortedHeroes[i];
        drawActorNameplate(ctx, h, controlledId === h.projectId, placedActorPlates);
      }
    }
    if (snapshot.player && snapshot.player.alive !== false) {
      drawActorNameplate(ctx, snapshot.player, controlledId === 'player', placedActorPlates);
    }

    // 6. Live Projectiles & Combat VFX Timeline
    drawLiveProjectiles(ctx, snapshot.projectiles, t);
    drawVfxTimeline(ctx, t);

    ctx.restore();

    // 7. Screen-space Ultimate Spotlight Dim Vignette
    if (ultDimTimer > 0) {
      const intensity = Math.min(1, ultDimTimer / Math.max(0.1, ultDimMax));
      const focusScr = worldToScreen(cam, ultDimFocus.x, ultDimFocus.y, vw, vh);
      ctx.save();
      const vig = ctx.createRadialGradient(
        focusScr.x,
        focusScr.y,
        55,
        focusScr.x,
        focusScr.y,
        Math.max(vw, vh) * 0.65,
      );
      vig.addColorStop(0, 'rgba(6, 10, 22, 0)');
      vig.addColorStop(1, `rgba(4, 7, 16, ${(intensity * 0.68).toFixed(3)})`);
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, vw, vh);
      ctx.restore();
    }

    lastFrameStats = {
      drawItems: sortItems.length,
      masksDrawn,
      activeVfx: activeVfx.length,
      compositeCacheSize: compositeCache.size,
      loadedAssets,
      totalAssets,
    };
    return lastFrameStats;
  }

  // --------------------------------------------------------------------------
  // Wardrobe Enlarged HD Paper-Doll Preview Renderer
  // --------------------------------------------------------------------------

  function renderPaperdollPreview(ctx, rawPaperdoll, level = 1, previewOpts = {}) {
    if (!ctx) return;
    const w = Number(previewOpts.width) || 220;
    const h = Number(previewOpts.height) || 240;
    const pose = previewOpts.pose || 'idle';
    const t = Number.isFinite(previewOpts.time) ? previewOpts.time : vfxTime;
    const doll = normalizePaperdoll(rawPaperdoll);

    ctx.save();
    ctx.clearRect(0, 0, w, h);

    // Dark obsidian studio spotlight backdrop
    const bg = ctx.createRadialGradient(w * 0.5, h * 0.58, 12, w * 0.5, h * 0.55, w * 0.62);
    bg.addColorStop(0, 'rgba(30, 41, 66, 0.9)');
    bg.addColorStop(1, 'rgba(9, 13, 24, 0.96)');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Rotating floor magitech platform ring
    ctx.strokeStyle = doll.accentColor || '#00e5ff';
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(w * 0.5, h * 0.84, 58, 18, 0, t * 0.8, t * 0.8 + Math.PI * 1.5);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const bodyKey = mapPoseToBodyKey(pose, t);
    const comp = getCompositePaperdollCanvas(doll, level, bodyKey);
    if (comp) {
      const pd = manifest.paperdoll;
      const fw = pd.frameSize?.width || 128;
      const fh = pd.frameSize?.height || 128;
      const scale = Math.min((w * 0.88) / fw, (h * 0.88) / fh);
      const dw = fw * scale;
      const dh = fh * scale;
      const breathe = 1 + Math.sin(t * 2.8) * 0.015;
      ctx.translate(w * 0.5, h * 0.85);
      ctx.scale(1, breathe);
      ctx.drawImage(comp, -dw * 0.5, -dh * (pd.anchor?.anchorY || 0.891), dw, dh);
    } else {
      drawPaperdollFallback(ctx, doll, {
        x: w * 0.5,
        y: h * 0.84,
        scale: 2.4,
        level,
        facing: 1,
        pose: bodyKey,
      });
    }
    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Interactive Bottom-Right Minimap Renderer
  // --------------------------------------------------------------------------

  function renderMinimap(ctx, snapshot, camera, viewW, viewH, mmW = 224, mmH = 140) {
    if (!ctx || !snapshot) return;
    const sx = mmW / WORLD_W;
    const sy = mmH / WORLD_H;

    ctx.save();
    ctx.fillStyle = '#090d18';
    ctx.fillRect(0, 0, mmW, mmH);

    // Subtle thumbnail of painted world map
    const mapImg = manifest?.worldMap ? images.get(manifest.worldMap) : null;
    if (isImageDrawable(mapImg)) {
      ctx.globalAlpha = 0.72;
      ctx.drawImage(mapImg, 0, 0, mmW, mmH);
      ctx.globalAlpha = 1;
    } else {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
      ctx.strokeRect(2, 2, mmW - 4, mmH - 4);
    }

    // Monsters: Real PR in violet/crimson, Wild in amber
    if (Array.isArray(snapshot.monsters)) {
      for (let i = 0; i < snapshot.monsters.length; i += 1) {
        const m = snapshot.monsters[i];
        if (!m || m.alive === false) continue;
        ctx.fillStyle = m.track === 'real'
          ? (m.tier >= 6 ? '#f43f5e' : '#c084fc')
          : (m.isMimic ? '#fde047' : '#f59e0b');
        const dotR = m.track === 'real' ? (m.tier >= 6 ? 3.6 : 2.8) : 2.1;
        ctx.beginPath();
        ctx.arc(m.x * sx, m.y * sy, dotR, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Heroes in cyan
    if (Array.isArray(snapshot.heroes)) {
      for (let i = 0; i < snapshot.heroes.length; i += 1) {
        const h = snapshot.heroes[i];
        if (!h || h.alive === false) continue;
        ctx.fillStyle = '#22d3ee';
        ctx.beginPath();
        ctx.arc(h.x * sx, h.y * sy, 2.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Controlled actor pulsing beacon (bright cyan + white ring)
    const controlled = snapshot.controlledId && snapshot.controlledId !== 'player'
      ? (snapshot.heroes || []).find((h) => h.projectId === snapshot.controlledId) || snapshot.player
      : snapshot.player;
    if (controlled) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(controlled.x * sx, controlled.y * sy, 3.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Viewport rectangle
    if (camera) {
      const z = Math.max(0.2, camera.zoom || 1);
      const halfW = (viewW / z) * 0.5;
      const halfH = (viewH / z) * 0.5;
      const rx = (camera.x - halfW) * sx;
      const ry = (camera.y - halfH) * sy;
      const rw = (halfW * 2) * sx;
      const rh = (halfH * 2) * sy;
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 1.4;
      ctx.strokeRect(rx, ry, rw, rh);
    }

    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // World Hit-Testing for Cursor Hover HUD & Click-to-Inspect
  // --------------------------------------------------------------------------

  function hitTestWorld(snapshot, worldX, worldY) {
    if (!snapshot || !Number.isFinite(worldX) || !Number.isFinite(worldY)) return null;
    let best = null;
    let bestDist = Infinity;

    // 1. Check Monsters first (real PR prioritized slightly on tie)
    if (Array.isArray(snapshot.monsters)) {
      for (let i = 0; i < snapshot.monsters.length; i += 1) {
        const m = snapshot.monsters[i];
        if (!m || m.alive === false) continue;
        const hitR = Math.max(24, (m.radius || 18) * 1.45);
        const cy = m.y - (m.radius || 18) * 0.85;
        const d = Math.hypot(worldX - m.x, worldY - cy);
        if (d <= hitR && d < bestDist) {
          bestDist = d;
          best = { kind: 'monster', id: m.id, entity: m };
        }
      }
    }

    // 2. Check Project Heroes
    if (Array.isArray(snapshot.heroes)) {
      for (let i = 0; i < snapshot.heroes.length; i += 1) {
        const h = snapshot.heroes[i];
        if (!h || h.alive === false) continue;
        const d = Math.hypot(worldX - h.x, worldY - (h.y - 26));
        if (d <= 28 && d < bestDist) {
          bestDist = d;
          best = { kind: 'hero', id: h.id, entity: h };
        }
      }
    }

    // 3. Check Guild Master
    if (snapshot.player && snapshot.player.alive !== false) {
      const p = snapshot.player;
      const d = Math.hypot(worldX - p.x, worldY - (p.y - 26));
      if (d <= 28 && d < bestDist) {
        bestDist = d;
        best = { kind: 'player', id: p.id, entity: p };
      }
    }

    return best;
  }

  function clearCaches() {
    compositeCache.clear();
    layerTintCache.clear();
  }

  function dispose() {
    disposed = true;
    clearCaches();
    images.clear();
    activeVfx.length = 0;
  }

  return {
    loadAssets,
    setManifest,
    getAssetStatus,
    ingestEvents,
    stepVfx,
    render,
    renderPaperdollPreview,
    renderMinimap,
    hitTestWorld,
    isHitStopped: () => localHitStop > 0,
    getStats: () => ({ ...lastFrameStats }),
    clearCaches,
    dispose,
  };
}
