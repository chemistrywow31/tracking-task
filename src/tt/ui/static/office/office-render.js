// Single-Level 38-Degree Grand Cyber-Penthouse Renderer for tt Office World 2.0 (Wave A).
// Pure native ES Module (zero external deps, zero bare DOM/window reads, zero HTML injection, zero Unicode So).
// Rendering pipeline:
//   - Pass 1: Offscreen Cached 2240 x 1472 Single-Level Frameless Glass Cyber-Penthouse (hq_openplan_{night,day}.png)
//   - Pass 2: Pre-Character Pixel-Locked Living FX (War Room 0-deg flat clipped display with live counts, Review
//             Whiteboard with live pending-review projects, SRE curved 3-monitor clipped telemetry + east racks,
//             Balcony Edison string lights, Espresso steam, Scenic Elevator floor indicator, honey-walnut desk bases)
//   - Pass 3: Unified Y-Sorted Characters + Decoupled Empty Chair Swap + ALL 10 v2_* Frameless Glass & Furniture Masks
//             + desk foreground layers (south tabletop / north monitor strip), corner props and monitor code glow
//   - Pass 4: HUGE 256 x 144 16:9 Cinema TV, Rooftop Skyline Company Signboard (448 x 52),
//             Desk-front Counter Stands (zoom >= 0.6), Doc Stacks, Architectural Room Nameplates,
//             Particles & Speech Bubbles
//   - Screen pass: project beacons (zoom < 0.6), off-screen blocked arrows and the empty-floor hint

import { getLang, t as tr } from '../i18n.js';
import {
  TILE_SIZE,
  NAV_CELL,
  NAV_KIND,
  SIGNBOARD_RECT,
  LOUNGE_TV_RECT,
  WAR_SCREEN_RECT,
  DIVERGENCE_METER_RECT,
  REVIEW_BOARD_RECT,
  getRoomAtWorldPos,
  findInteractiveStationAt,
  worldToTile,
} from './office-layout.js';
import {
  composeAvatar,
  drawPaperDollSprite,
  OFFICE_SPRITE_MANIFEST,
  preloadAvatarSprites,
} from './office-avatar.js';
import {
  OFFICE_RIG_MANIFEST,
  drawEmptyChairProp,
  preloadRigAssets,
} from './office-rig.js';
import {
  CAMERA_LIMITS,
  screenToWorld,
  worldToScreen,
  getMinimapViewportRect,
} from './office-camera.js';
import {
  getRoomPackMeta,
  getPackAccentPalette,
} from './office-packs.js';

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const INK_DARK = '#0d121d';
const CHAIR_WORLD_SCALE = 1.24;
// The Boss (default or special character) is drawn slightly larger than staff so the lead reads at a glance.
export const BOSS_PRESENCE_SCALE = 1.06;

const PROJECT_ACCENTS = Object.freeze([
  '#38bdf8',
  '#f45d48',
  '#34d399',
  '#f59e0b',
  '#8b5cf6',
  '#22d3ee',
  '#fb7185',
  '#a78bfa',
  '#4ade80',
  '#60a5fa',
]);

export const DEFAULT_COMPANY_SIGN = Object.freeze({
  name: 'DEV STUDIO HQ',
  subtitle: 'SOFTWARE FACTORY',
  color: '#38bdf8',
  style: 'neon',
});

const V2_MASK_KEYS = Object.freeze([
  'v2_boss_desk',
  'v2_war_table',
  'v2_review_table',
  'v2_top_glass',
  'v2_tv_monolith',
  'v2_coffee_bar',
  'v2_sofa_backrest',
  'v2_nap_blanket',
  'v2_sre_glass',
  'v2_sre_console',
]);

// Unified honey-walnut desk family (184 x 100 south, 184 x 130 north, drawn 1:1) in day / night variants:
// the base carries legs + baked grounded shadow, the _fg layer is the part that must cover a seated character.
const DESK_PROP_KEYS = Object.freeze([
  'pod_desk_south_day',
  'pod_desk_south_night',
  'pod_desk_south_fg_day',
  'pod_desk_south_fg_night',
  'pod_desk_north_day',
  'pod_desk_north_night',
  'pod_desk_north_fg_day',
  'pod_desk_north_fg_night',
]);

// Modular tabletop props dealt out per desk from the project hash
const DESK_ITEM_KEYS = Object.freeze([
  'prop_mug',
  'prop_succulent',
  'prop_lamp_day',
  'prop_lamp_night',
  'prop_notebook',
]);

// Architectural room nameplates (132 x 28 compact, 176 x 28 wide)
const PLAQUE_PROP_KEYS = Object.freeze([
  'plaque_compact_day',
  'plaque_compact_night',
  'plaque_wide_day',
  'plaque_wide_night',
]);

// Boss desk inbox tray (40 x 28, drawn 1:1): empty / documents / documents + brick-red beacon, in day / night art.
// All six share one canvas and one tray footprint, so a state or lighting change never moves a pixel of the tray.
export const BOSS_INBOX_STATES = Object.freeze(['empty', 'docs', 'alert']);
const BOSS_INBOX_PROP_KEYS = Object.freeze(
  BOSS_INBOX_STATES.flatMap((state) => [`boss_inbox_${state}_day`, `boss_inbox_${state}_night`]),
);
// Right-front tabletop of the Boss desk: right of the glass doorway frame (x 938..945), under the desk lamp base
export const BOSS_INBOX_RECT = Object.freeze({ x: 948, y: 389, w: 40, h: 28 });

const V2_PROP_KEYS = Object.freeze([
  ...DESK_PROP_KEYS,
  ...DESK_ITEM_KEYS,
  ...PLAQUE_PROP_KEYS,
  ...BOSS_INBOX_PROP_KEYS,
  'war_command_screen',
  'holo_conference_table',
]);

function buildPropManifest() {
  const out = {};
  for (let i = 0; i < V2_PROP_KEYS.length; i += 1) {
    out[V2_PROP_KEYS[i]] = `/assets/office/props/${V2_PROP_KEYS[i]}.png`;
  }
  return Object.freeze(out);
}

function buildV2DioramaThemeManifest(suffix) {
  const masks = {};
  for (let i = 0; i < V2_MASK_KEYS.length; i += 1) {
    const k = V2_MASK_KEYS[i];
    masks[k] = `/assets/office/diorama/masks/${k}_${suffix}.png`;
  }
  return Object.freeze({
    openplan: `/assets/office/diorama/hq_openplan_${suffix}.png`,
    masks: Object.freeze(masks),
  });
}

export const OFFICE_ASSET_MANIFEST = Object.freeze({
  diorama: Object.freeze({
    night: buildV2DioramaThemeManifest('night'),
    day: buildV2DioramaThemeManifest('day'),
  }),
  props: buildPropManifest(),
  sprites: OFFICE_SPRITE_MANIFEST,
  rig: OFFICE_RIG_MANIFEST,
});

// Exact 10 v2_* Frameless Glass & Furniture Occlusion Masks. x / y / w / h is the rectangle on the 2240 x 1472 master.
// Each bundled PNG is the master cropped to getDioramaMaskSourceBox() around that rectangle, so a mask decodes to
// roughly its own size instead of a full 13 MB frame.
export const DIORAMA_MASKS = Object.freeze([
  Object.freeze({ id: 'v2_boss_desk', x: 780, y: 358, w: 238, h: 116, sortY: 474, fallbackColor: '#7a4b32' }),
  // Solid tables (honey-walnut review table, dark tactical console in the Command Room): drawn at full alpha so a
  // seated commander / reviewer shows head and shoulders above the tabletop while the legs stay hidden behind it.
  // A table sorts on the south edge of its collider, so whoever stands in front of it is drawn in front of it.
  Object.freeze({ id: 'v2_review_table', x: 1236, y: 376, w: 232, h: 118, sortY: 488, fallbackColor: '#b9824f' }),
  Object.freeze({ id: 'v2_war_table', x: 352, y: 342, w: 196, h: 154, sortY: 476, fallbackColor: '#2b323d' }),
  Object.freeze({ id: 'v2_top_glass', x: 246, y: 312, w: 1784, h: 264, sortY: 574, fallbackColor: 'rgba(165, 214, 240, 0.22)' }),
  Object.freeze({ id: 'v2_coffee_bar', x: 1282, y: 762, w: 146, h: 282, sortY: 810, fallbackColor: '#262f3e' }),
  Object.freeze({ id: 'v2_tv_monolith', x: 1556, y: 616, w: 326, h: 222, sortY: 834, fallbackColor: '#5c3c28' }),
  Object.freeze({ id: 'v2_nap_blanket', x: 1960, y: 830, w: 128, h: 112, sortY: 936, fallbackColor: '#c97b42' }),
  Object.freeze({ id: 'v2_sofa_backrest', x: 1612, y: 956, w: 290, h: 82, sortY: 1026, fallbackColor: '#475060' }),
  Object.freeze({ id: 'v2_sre_glass', x: 1398, y: 1058, w: 740, h: 138, sortY: 1194, fallbackColor: 'rgba(148, 210, 238, 0.24)' }),
  Object.freeze({ id: 'v2_sre_console', x: 1416, y: 1112, w: 262, h: 194, sortY: 1294, fallbackColor: '#374151' }),
]);

// Where a bundled mask PNG sits on the 2240 x 1472 master: an 8px-aligned box that keeps at least 8 master pixels
// (all transparent) around the mask rectangle. With its origin on a multiple of 8, even sides and that margin, the
// browser's bilinear taps and its first mip levels read the very texels they would read in the full frame, so drawing
// the rectangle out of the cropped file gives the picture drawing it out of the master gave.
const MASK_BOX_ALIGN = 8;
const MASK_BOX_PAD = 8;
const MASK_MASTER_W = 2240;
const MASK_MASTER_H = 1472;
export function getDioramaMaskSourceBox(mask) {
  const x = Math.max(0, Math.floor((mask.x - MASK_BOX_PAD) / MASK_BOX_ALIGN) * MASK_BOX_ALIGN);
  const y = Math.max(0, Math.floor((mask.y - MASK_BOX_PAD) / MASK_BOX_ALIGN) * MASK_BOX_ALIGN);
  const right = Math.min(MASK_MASTER_W, Math.ceil((mask.x + mask.w + MASK_BOX_PAD) / MASK_BOX_ALIGN) * MASK_BOX_ALIGN);
  const bottom = Math.min(MASK_MASTER_H, Math.ceil((mask.y + mask.h + MASK_BOX_PAD) / MASK_BOX_ALIGN) * MASK_BOX_ALIGN);
  return { x, y, w: right - x, h: bottom - y };
}

// Backward-compatible empty builders for callers importing legacy helpers
export function buildProjectGlassMasks() {
  return [];
}

export function buildSouthWingVariantFgMasks() {
  return [];
}

export const INDEPENDENT_TECH_PROPS = Object.freeze([]);

// Normalized dual monitor screen quads inside the north desk PNG (184 x 130)
const NORTH_DESK_SCREEN_QUADS = Object.freeze([
  Object.freeze([[0.207, 0.077], [0.467, 0.031], [0.467, 0.277], [0.207, 0.308]]),
  Object.freeze([[0.527, 0.038], [0.783, 0.077], [0.783, 0.308], [0.527, 0.277]]),
]);

// The north desk's monitor strip sorts between the south row's tabletop (y + 84 of that row) and its own seat
// (y + 120), so the monitors always layer in front of the legs of the desk behind them.
const NORTH_DESK_FG_SORT_OFFSET = 56;

// Desk-local top-left anchors for the tabletop corner props (the lamp faces left; the left corner mirrors it)
const DESK_PROP_ANCHORS = Object.freeze({
  south: Object.freeze({
    left: Object.freeze({ mug: [18, 26], succulent: [18, 16], notebook: [11, 24], lamp: [14, 8] }),
    right: Object.freeze({ mug: [148, 26], succulent: [148, 16], notebook: [140, 24], lamp: [146, 8] }),
  }),
  north: Object.freeze({
    left: Object.freeze({ mug: [20, 54], succulent: [18, 46], notebook: [14, 52], lamp: [14, 38] }),
    right: Object.freeze({ mug: [146, 54], succulent: [146, 46], notebook: [138, 52], lamp: [144, 38] }),
  }),
});
const DESK_PROP_KINDS = Object.freeze(['mug', 'succulent', 'notebook', 'lamp']);
const DESK_PROP_SIZE = Object.freeze({
  mug: Object.freeze([19, 17]),
  succulent: Object.freeze([19, 23]),
  notebook: Object.freeze([32, 22]),
  lamp: Object.freeze([28, 36]),
});
// The night lamp sprite (46 x 52) carries its glow cone: offset from the day lamp anchor, per corner
const LAMP_NIGHT_SIZE = Object.freeze([46, 52]);
const LAMP_NIGHT_OFFSET = Object.freeze({ right: Object.freeze([-12, -6]), left: Object.freeze([-6, -6]) });

// Pixel-verified 3 Curved SRE Console Monitor Screen Quads on 2240 x 1472 master
const SRE_MONITOR_QUADS = Object.freeze([
  Object.freeze([[1436, 1169], [1483, 1144], [1483, 1187], [1436, 1215]]),
  Object.freeze([[1498, 1139], [1567, 1128], [1567, 1168], [1498, 1178]]),
  Object.freeze([[1581, 1129], [1648, 1141], [1648, 1182], [1581, 1170]]),
]);

// Outdoor Night Skyline Balcony Edison String Light Bulb Coordinates (2240 x 1472)
const BALCONY_EDISON_BULBS = Object.freeze([
  Object.freeze([1636, 134]),
  Object.freeze([1684, 150]),
  Object.freeze([1736, 160]),
  Object.freeze([1790, 162]),
  Object.freeze([1846, 154]),
  Object.freeze([1898, 138]),
  Object.freeze([1944, 152]),
  Object.freeze([1972, 206]),
  Object.freeze([1998, 254]),
  Object.freeze([2026, 294]),
  Object.freeze([1662, 212]),
  Object.freeze([1722, 224]),
  Object.freeze([1784, 216]),
  Object.freeze([1848, 198]),
  Object.freeze([1908, 174]),
]);

const UNUSED_SUITE_RECTS = Object.freeze({
  top_left: Object.freeze({ x: 246, y: 292, w: 376, h: 282 }),
  top_right: Object.freeze({ x: 1132, y: 292, w: 486, h: 282 }),
  bottom_right: Object.freeze({ x: 1398, y: 1060, w: 754, h: 344 }),
});

const FRAMELESS_GLASS_DOORS = Object.freeze([
  Object.freeze({ id: 'war', orientation: 'horizontal', xMin: 335, xMax: 467, topY: 313, y: 581, h: 268, sortY: 574 }),
  Object.freeze({ id: 'boss', orientation: 'horizontal', xMin: 809, xMax: 942, topY: 313, y: 581, h: 268, sortY: 574 }),
  Object.freeze({ id: 'review', orientation: 'horizontal', xMin: 1308, xMax: 1442, topY: 313, y: 581, h: 268, sortY: 574 }),
  Object.freeze({ id: 'balcony', orientation: 'horizontal', xMin: 1759, xMax: 1903, topY: 313, y: 581, h: 268, sortY: 574 }),
  Object.freeze({ id: 'sre', orientation: 'vertical', x: 1392, xTop: 1388, xBot: 1408, yMin: 1236, yMax: 1403, wallH: 134, sortY: 1256 }),
]);

export const OFFICE_PALETTES = Object.freeze({
  dark: Object.freeze({
    id: 'dark',
    backdrop: '#0a101c',
    dioramaVoid: '#0f1726',
    buildingShadow: 'rgba(3, 6, 14, 0.80)',
    outerBorder: '#243044',
    brickBase: '#273549',
    corridorBase: '#3f4b5e',
    glassBoothFill: 'rgba(165, 210, 235, 0.22)',
    mahoganyHi: '#8a5337',
    sofaHi: '#626d82',
    chairLeather: '#202631',
    idleDimOverlay: 'rgba(8, 13, 24, 0.34)',
    unusedWingWash: 'rgba(10, 16, 28, 0.44)',
    vignetteEdge: 'rgba(4, 7, 15, 0.30)',
    plateBg: 'rgba(10, 16, 28, 0.82)',
    plateBorder: 'rgba(148, 163, 184, 0.35)',
    textPrimary: '#f1ede4',
    textMuted: '#a6b2c6',
    bossGold: '#e6b84c',
    queuedFolder: '#38bdf8',
    blockedFolder: '#f43f5e',
    activeGreen: '#34d399',
    reworkBadge: '#e85d35',
    hoverFrame: '#7dd3fc',
    selectedFrame: '#f5be4f',
    proximityFrame: '#4ade80',
    pathDot: '#f7c95c',
    pathLine: 'rgba(247, 201, 92, 0.62)',
    bubbleBg: 'rgba(13, 20, 34, 0.94)',
    bubbleBorder: '#64748b',
    bubbleText: '#f8fafc',
    lanternCore: '#ffd978',
    minimapBg: '#0b101b',
    minimapBorder: '#2c3950',
    minimapWall: '#1b2638',
    minimapCorridor: '#4b5a72',
    minimapStair: '#a87744',
    minimapBoss: '#7c53d6',
    minimapLounge: '#248f6e',
    minimapActive: '#2ec27e',
    minimapIdle: '#323f54',
    minimapBlocked: '#f43f5e',
    minimapViewport: '#ffffff',
  }),
  light: Object.freeze({
    id: 'light',
    backdrop: '#253140',
    dioramaVoid: '#253140',
    buildingShadow: 'rgba(16, 22, 32, 0.34)',
    outerBorder: '#506075',
    brickBase: '#b56a50',
    corridorBase: '#d6d0c4',
    glassBoothFill: 'rgba(155, 212, 240, 0.26)',
    mahoganyHi: '#a36748',
    sofaHi: '#979eab',
    chairLeather: '#4a4542',
    idleDimOverlay: 'rgba(40, 48, 60, 0.12)',
    unusedWingWash: 'rgba(28, 38, 52, 0.28)',
    vignetteEdge: 'rgba(18, 26, 38, 0.08)',
    plateBg: 'rgba(248, 244, 236, 0.88)',
    plateBorder: 'rgba(100, 92, 82, 0.42)',
    textPrimary: '#1e1b18',
    textMuted: '#63594d',
    bossGold: '#b8821c',
    queuedFolder: '#0284c7',
    blockedFolder: '#e11d48',
    activeGreen: '#15803d',
    reworkBadge: '#d44820',
    hoverFrame: '#38bdf8',
    selectedFrame: '#f59e0b',
    proximityFrame: '#22c55e',
    pathDot: '#f59e0b',
    pathLine: 'rgba(245, 158, 11, 0.65)',
    bubbleBg: 'rgba(255, 252, 245, 0.96)',
    bubbleBorder: '#8d7f6e',
    bubbleText: '#231e19',
    lanternCore: '#fff0ad',
    minimapBg: '#1e2733',
    minimapBorder: '#586980',
    minimapWall: '#394658',
    minimapCorridor: '#99a8bb',
    minimapStair: '#c48f52',
    minimapBoss: '#8b5cf6',
    minimapLounge: '#24916c',
    minimapActive: '#22c55e',
    minimapIdle: '#5b6b80',
    minimapBlocked: '#f43f5e',
    minimapViewport: '#f8fafc',
  }),
});

// ============================================================================
// Pure Helpers
// ============================================================================

function fnv1a32(input) {
  const str = String(input ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function hexToRgb(hex) {
  const clean = normalizeHex(hex) || '#38bdf8';
  return {
    r: parseInt(clean.slice(1, 3), 16),
    g: parseInt(clean.slice(3, 5), 16),
    b: parseInt(clean.slice(5, 7), 16),
  };
}

function rgbaHex(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

function adjustHex(hex, delta) {
  const clean = normalizeHex(hex) || '#808080';
  const r = Math.max(0, Math.min(255, parseInt(clean.slice(1, 3), 16) + delta));
  const g = Math.max(0, Math.min(255, parseInt(clean.slice(3, 5), 16) + delta));
  const b = Math.max(0, Math.min(255, parseInt(clean.slice(5, 7), 16) + delta));
  const toHex = (n) => n.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function getProjectAccent(projectId, explicitOverride = null) {
  const valid = normalizeHex(explicitOverride);
  if (valid) return valid;
  const key = String(projectId || 'default');
  return PROJECT_ACCENTS[fnv1a32(key) % PROJECT_ACCENTS.length];
}

function resolvePalette(uiState) {
  return uiState && uiState.theme === 'light' ? OFFICE_PALETTES.light : OFFICE_PALETTES.dark;
}

function resolveCompanySign(uiState, simState) {
  const raw =
    (uiState && (uiState.companySign || uiState.company_sign)) ||
    (simState && (simState.companySign || simState.company_sign)) ||
    null;
  if (!raw || typeof raw !== 'object') return DEFAULT_COMPANY_SIGN;
  const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name = rawName ? rawName.slice(0, 28) : DEFAULT_COMPANY_SIGN.name;
  const subtitle = typeof raw.subtitle === 'string' ? raw.subtitle.trim().slice(0, 36) : DEFAULT_COMPANY_SIGN.subtitle;
  const color = normalizeHex(raw.color) || DEFAULT_COMPANY_SIGN.color;
  const style = raw.style === 'metallic' || raw.style === 'holo' || raw.style === 'neon'
    ? raw.style
    : DEFAULT_COMPANY_SIGN.style;
  return { name, subtitle, color, style };
}

function resolveLoungeTvState(uiState, simState) {
  const raw =
    (uiState && (uiState.loungeTv || uiState.lounge_tv)) ||
    (simState && (simState.loungeTv || simState.lounge_tv)) ||
    null;
  if (!raw || typeof raw !== 'object') {
    return { enabled: false, videoId: '', playlistId: '', muted: true };
  }
  const videoId = String(raw.videoId ?? raw.video_id ?? '').trim();
  const playlistId = String(raw.playlistId ?? raw.playlist_id ?? '').trim();
  const enabled = Boolean(raw.enabled) && /^[A-Za-z0-9_-]{11}$/.test(videoId);
  const muted = raw.muted !== false;
  return { enabled, videoId, playlistId, muted };
}

function resolveEntityPos(entity) {
  if (!entity || typeof entity !== 'object') return null;
  const x = Number.isFinite(entity.x) ? entity.x : entity.wx;
  const y = Number.isFinite(entity.y) ? entity.y : entity.wy;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function getRoomMetrics(simState, roomId) {
  const raw = simState && simState.roomMetrics && roomId ? simState.roomMetrics[roomId] : null;
  if (!raw || typeof raw !== 'object') {
    return {
      queuedCount: 0,
      blockedCount: 0,
      decisionCount: 0,
      activeCount: 0,
      liveCount: null,
      alertCount: 0,
      deployFlash: 0,
      stackPulse: 0,
      counterPulse: 0,
      isLit: null,
      accentColor: null,
      statusText: '',
    };
  }
  return {
    queuedCount: Math.max(0, Math.floor(Number(raw.queuedCount ?? raw.queued ?? raw.readyCount ?? 0) || 0)),
    blockedCount: Math.max(0, Math.floor(Number(raw.blockedCount ?? raw.blocked ?? raw.depLockedCount ?? 0) || 0)),
    decisionCount: Math.max(0, Math.floor(Number(raw.decisionCount ?? 0) || 0)),
    activeCount: Math.max(0, Math.floor(Number(raw.activeCount ?? raw.active ?? raw.runningCount ?? 0) || 0)),
    liveCount: typeof raw.liveCount === 'number' && Number.isFinite(raw.liveCount) ? Math.max(0, Math.floor(raw.liveCount)) : null,
    alertCount: Math.max(0, Math.floor(Number(raw.alertCount ?? raw.alerts ?? 0) || 0)),
    deployFlash: Math.max(0, Number(raw.deployFlash ?? 0) || 0),
    stackPulse: Math.max(0, Number(raw.stackPulse ?? 0) || 0),
    counterPulse: Math.max(0, Number(raw.counterPulse ?? raw.stackPulse ?? 0) || 0),
    isLit: typeof raw.isLit === 'boolean' ? raw.isLit : null,
    accentColor: normalizeHex(raw.accentColor || raw.color),
    statusText: typeof raw.statusText === 'string' ? raw.statusText : '',
  };
}

function safeSave(ctx) {
  if (typeof ctx.save === 'function') ctx.save();
}

function safeRestore(ctx) {
  if (typeof ctx.restore === 'function') ctx.restore();
}

function isDrawableImage(img) {
  if (!img || typeof img !== 'object') return false;
  if ('complete' in img && !img.complete) return false;
  const w = Number(img.naturalWidth ?? img.width ?? 0);
  const h = Number(img.naturalHeight ?? img.height ?? 0);
  return w > 0 && h > 0;
}

function rectsIntersect(ax, ay, aw, ah, bx, by, bw, bh) {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function roomDisplayName(room, isSoftwareFactory, officePack = null) {
  if (!room) return '';
  if (officePack && typeof officePack === 'object') {
    const meta = getRoomPackMeta(officePack, room);
    if (meta && meta.label && room.kind !== 'project') {
      return meta.label;
    }
  }
  if (room.kind === 'boss') return tr('office.room.boss');
  if (room.kind === 'lounge') return tr('office.room.lounge');
  if (room.wing === 'top_left') return isSoftwareFactory ? tr('office.room.war_room') : (room.label || tr('office.room.war_room'));
  if (room.wing === 'top_right') return isSoftwareFactory ? tr('office.room.review') : (room.label || tr('office.room.review'));
  if (room.kind === 'terminal' || room.wing === 'bottom_right') {
    return isSoftwareFactory ? tr('office.room.sre') : (room.label || tr('office.room.publish'));
  }
  return room.label || room.shortLabel || room.id;
}

// ============================================================================
// Async Browser Asset Loader (props up front; hq_openplan + 10 v2_* masks per lighting theme, on demand)
// ============================================================================

const DIORAMA_THEMES = Object.freeze(['night', 'day']);

function createAssetBank(injectedAssets = null) {
  const diorama = {
    night: { openplan: null, masks: Object.create(null) },
    day: { openplan: null, masks: Object.create(null) },
  };
  const props = Object.create(null);
  // Per-theme load state for the browser loader: a theme is fetched the first time a frame asks for it, so a day
  // office never decodes the night master and its masks (and the other way round) until the lighting is switched.
  const themeLoad = {
    night: { started: false, pending: 0 },
    day: { started: false, pending: 0 },
  };
  let lazyThemes = false;
  let shownTheme = null;
  let loadedVersion = 0;
  let disposed = false;

  const loadEntry = (src, setter, onSettled = null) => {
    try {
      const img = new globalThis.Image();
      img.decoding = 'async';
      img.onload = () => {
        if (disposed) return;
        if (onSettled) onSettled();
        loadedVersion += 1;
      };
      img.onerror = () => {
        if (disposed) return;
        setter(null);
        if (onSettled) onSettled();
        loadedVersion += 1;
      };
      img.src = src;
      setter(img);
    } catch {
      setter(null);
      if (onSettled) onSettled();
    }
  };

  function startTheme(theme) {
    const state = themeLoad[theme];
    if (!lazyThemes || disposed || state.started) return;
    state.started = true;
    const manifest = OFFICE_ASSET_MANIFEST.diorama[theme];
    const entries = Object.entries(manifest.masks);
    state.pending = entries.length + 1;
    const settle = () => { state.pending -= 1; };
    loadEntry(manifest.openplan, (v) => { diorama[theme].openplan = v; }, settle);
    for (const [k, src] of entries) {
      loadEntry(src, (v) => { diorama[theme].masks[k] = v; }, settle);
    }
  }

  // The theme whose art a frame should draw. While a newly requested theme is still downloading, the previously
  // shown one stays on screen, so a lighting switch never flashes the flat fallback architecture.
  function resolveTheme(theme) {
    const want = theme === 'day' ? 'day' : 'night';
    if (!lazyThemes) return want;
    startTheme(want);
    const state = themeLoad[want];
    if ((state.started && state.pending <= 0) || shownTheme === null) shownTheme = want;
    return shownTheme;
  }

  if (injectedAssets && typeof injectedAssets === 'object') {
    const srcDiorama = injectedAssets.diorama || injectedAssets;
    for (const theme of DIORAMA_THEMES) {
      const tSrc = srcDiorama[theme];
      if (!tSrc || typeof tSrc !== 'object') continue;
      if (tSrc.openplan) diorama[theme].openplan = tSrc.openplan;
      else if (tSrc.hub) diorama[theme].openplan = tSrc.hub;
      if (tSrc.masks && typeof tSrc.masks === 'object') {
        for (let i = 0; i < V2_MASK_KEYS.length; i += 1) {
          const mk = V2_MASK_KEYS[i];
          if (tSrc.masks[mk]) diorama[theme].masks[mk] = tSrc.masks[mk];
        }
      }
    }
    if (injectedAssets.props && typeof injectedAssets.props === 'object') {
      for (let i = 0; i < V2_PROP_KEYS.length; i += 1) {
        const pk = V2_PROP_KEYS[i];
        if (injectedAssets.props[pk]) props[pk] = injectedAssets.props[pk];
      }
    }
    loadedVersion += 1;
  } else if (typeof globalThis !== 'undefined' && typeof globalThis.Image === 'function') {
    lazyThemes = true;
    for (let i = 0; i < V2_PROP_KEYS.length; i += 1) {
      const pk = V2_PROP_KEYS[i];
      loadEntry(OFFICE_ASSET_MANIFEST.props[pk], (v) => { props[pk] = v; });
    }
  }

  return {
    getOpenPlan(theme) {
      const img = diorama[resolveTheme(theme)]?.openplan;
      return isDrawableImage(img) ? img : null;
    },
    getMask(theme, key) {
      const img = diorama[resolveTheme(theme)]?.masks[key];
      return isDrawableImage(img) ? img : null;
    },
    getProp(key) {
      const img = props[key];
      return isDrawableImage(img) ? img : null;
    },
    // 'day' | 'night' art actually on screen for a requested theme (differs only while a switch is still loading)
    resolveTheme,
    get version() {
      return loadedVersion;
    },
    dispose() {
      disposed = true;
      shownTheme = null;
      for (const theme of DIORAMA_THEMES) {
        diorama[theme].openplan = null;
        for (const k of Object.keys(diorama[theme].masks)) delete diorama[theme].masks[k];
      }
      for (const k of Object.keys(props)) delete props[k];
    },
  };
}

// ============================================================================
// Canvas 2D Drawing Primitives
// ============================================================================

function drawStrokeBox(ctx, x, y, w, h, color, lineWidth = 1) {
  if (typeof ctx.strokeRect === 'function') {
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
    return;
  }
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, lineWidth);
  ctx.fillRect(x, y + h - lineWidth, w, lineWidth);
  ctx.fillRect(x, y, lineWidth, h);
  ctx.fillRect(x + w - lineWidth, y, lineWidth, h);
}

function drawRoundedBox(ctx, x, y, w, h, r, fill, stroke = null, lineWidth = 1) {
  const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  if (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.quadraticCurveTo === 'function' &&
    typeof ctx.fill === 'function'
  ) {
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke && typeof ctx.stroke === 'function') {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
    return;
  }
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }
  if (stroke) {
    drawStrokeBox(ctx, Math.round(x), Math.round(y), Math.round(w), Math.round(h), stroke, lineWidth);
  }
}

function drawCircleSafe(ctx, cx, cy, r, fill, stroke = null, lw = 1) {
  if (r <= 0.35) return;
  if (typeof ctx.beginPath === 'function' && typeof ctx.arc === 'function' && typeof ctx.fill === 'function') {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke && typeof ctx.stroke === 'function') {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
    return;
  }
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(Math.round(cx - r), Math.round(cy - r), Math.max(2, Math.round(r * 2)), Math.max(2, Math.round(r * 2)));
  }
}

function drawLineSafe(ctx, x1, y1, x2, y2, color, lw = 1.2) {
  if (
    typeof ctx.beginPath === 'function' &&
    typeof ctx.moveTo === 'function' &&
    typeof ctx.lineTo === 'function' &&
    typeof ctx.stroke === 'function'
  ) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.stroke();
    return;
  }
  ctx.fillStyle = color;
  ctx.fillRect(
    Math.round(Math.min(x1, x2)),
    Math.round(Math.min(y1, y2)),
    Math.max(1, Math.round(Math.abs(x2 - x1) || lw)),
    Math.max(1, Math.round(Math.abs(y2 - y1) || lw)),
  );
}

function drawRadialGlow(ctx, cx, cy, radius, innerColor, outerColor = 'rgba(0,0,0,0)') {
  if (radius <= 2) return;
  if (typeof ctx.createRadialGradient === 'function') {
    try {
      const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, radius);
      grad.addColorStop(0, innerColor);
      grad.addColorStop(1, outerColor);
      ctx.fillStyle = grad;
      ctx.fillRect(Math.round(cx - radius), Math.round(cy - radius), Math.round(radius * 2), Math.round(radius * 2));
      return;
    } catch {
      // Fall through
    }
  }
  ctx.fillStyle = innerColor;
  ctx.fillRect(Math.round(cx - radius * 0.4), Math.round(cy - radius * 0.4), Math.round(radius * 0.8), Math.round(radius * 0.8));
}

function clipRectSafe(ctx, x, y, w, h) {
  if (typeof ctx.beginPath === 'function' && typeof ctx.rect === 'function' && typeof ctx.clip === 'function') {
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    return true;
  }
  return false;
}

function clipQuad(ctx, pts) {
  if (
    typeof ctx.beginPath !== 'function' ||
    typeof ctx.moveTo !== 'function' ||
    typeof ctx.lineTo !== 'function' ||
    typeof ctx.closePath !== 'function' ||
    typeof ctx.clip !== 'function'
  ) {
    return false;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  ctx.closePath();
  ctx.clip();
  return true;
}

function createOffscreenSurface(w, h, refCtx = null) {
  if (typeof globalThis !== 'undefined' && typeof globalThis.OffscreenCanvas === 'function') {
    try {
      return new globalThis.OffscreenCanvas(w, h);
    } catch {
      // Fall through
    }
  }
  const ownerDoc = refCtx && refCtx.canvas && refCtx.canvas.ownerDocument;
  if (ownerDoc && typeof ownerDoc.createElement === 'function') {
    const c = ownerDoc.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

// ============================================================================
// Pass 1: Offscreen Cached 2240 x 1472 Grand Cyber-Penthouse Base
// ============================================================================

function renderFallbackArchitecture(ctx, fplan, palette, litRooms) {
  const ts = fplan.tileSize || TILE_SIZE;
  ctx.fillStyle = palette.dioramaVoid;
  ctx.fillRect(0, 0, fplan.worldW, fplan.worldH);

  if (Array.isArray(fplan.corridors)) {
    for (let i = 0; i < fplan.corridors.length; i += 1) {
      const c = fplan.corridors[i];
      ctx.fillStyle = palette.corridorBase;
      ctx.fillRect(c.wx, c.wy, c.w, c.h);
    }
  }
  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const r = fplan.rooms[i];
    const isLit = litRooms.has(r.id);
    ctx.fillStyle = r.kind === 'boss'
      ? '#4b3324'
      : r.kind === 'lounge'
        ? '#5b3f2b'
        : r.kind === 'project'
          ? (isLit ? '#3a2d22' : '#261f1a')
          : '#233142';
    ctx.fillRect(r.wx, r.wy, r.w, r.h);
    drawStrokeBox(ctx, r.wx, r.wy, r.w, r.h, palette.outerBorder, 1);
  }
  ctx.fillStyle = palette.brickBase;
  ctx.fillRect(0, 0, fplan.worldW, ts);
}

// The base is one world-sized blit scaled by zoom x DPR. Resampling that single draw at 'high' keeps the GPU busy for
// the whole frame on a Retina display, so the building layer (the base and the furniture masks cut out of the same
// art) is filtered at 'medium'; the previous quality is put back for the characters, sprites and rig drawn after it.
const BUILDING_LAYER_SMOOTHING = 'medium';

function drawAtBuildingQuality(ctx, draw) {
  if (!('imageSmoothingQuality' in ctx)) {
    draw();
    return;
  }
  const prevQuality = ctx.imageSmoothingQuality;
  ctx.imageSmoothingQuality = BUILDING_LAYER_SMOOTHING;
  try {
    draw();
  } finally {
    ctx.imageSmoothingQuality = prevQuality;
  }
}

function renderPass1DioramaBase(ctx, fplan, palette, litRooms, assets, baseCache = null, customBgImg = null, customBgKey = '') {
  const dTheme = palette.id === 'light' ? 'day' : 'night';
  const meta = fplan.dioramaMeta || { unusedWings: [] };

  // Subtle architectural frame shadow
  ctx.fillStyle = palette.buildingShadow;
  ctx.fillRect(8, 10, fplan.worldW, fplan.worldH);

  const masterImg = isDrawableImage(customBgImg) ? customBgImg : (assets ? assets.getOpenPlan(dTheme) : null);
  const canDrawImg = typeof ctx.drawImage === 'function';

  if (canDrawImg && masterImg) {
    const unusedKey = Array.isArray(meta.unusedWings) ? meta.unusedWings.join(',') : '';
    const artTheme = assets ? assets.resolveTheme(dTheme) : dTheme;
    const cacheKey = `v2|${artTheme}|${fplan.worldW}x${fplan.worldH}|${unusedKey}|v${assets ? assets.version : 0}|bg:${isDrawableImage(customBgImg) ? customBgKey : ''}`;

    if (baseCache && baseCache.key === cacheKey && baseCache.canvas) {
      drawAtBuildingQuality(ctx, () => ctx.drawImage(baseCache.canvas, 0, 0));
      return;
    }

    const drawToTarget = (tctx) => {
      tctx.drawImage(masterImg, 0, 0, fplan.worldW, fplan.worldH);
      const unusedWings = Array.isArray(meta.unusedWings) ? meta.unusedWings : [];
      for (let i = 0; i < unusedWings.length; i += 1) {
        const rect = UNUSED_SUITE_RECTS[unusedWings[i]];
        if (!rect) continue;
        tctx.fillStyle = palette.unusedWingWash;
        tctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      }
    };

    const off = baseCache ? createOffscreenSurface(fplan.worldW, fplan.worldH, ctx) : null;
    const offCtx = off && typeof off.getContext === 'function' ? off.getContext('2d') : null;
    if (off && offCtx && typeof offCtx.drawImage === 'function') {
      offCtx.clearRect(0, 0, fplan.worldW, fplan.worldH);
      drawToTarget(offCtx);
      baseCache.key = cacheKey;
      baseCache.canvas = off;
      drawAtBuildingQuality(ctx, () => ctx.drawImage(off, 0, 0));
    } else {
      drawAtBuildingQuality(ctx, () => drawToTarget(ctx));
    }
  } else {
    renderFallbackArchitecture(ctx, fplan, palette, litRooms);
    const unusedWings = Array.isArray(meta.unusedWings) ? meta.unusedWings : [];
    for (let i = 0; i < unusedWings.length; i += 1) {
      const rect = UNUSED_SUITE_RECTS[unusedWings[i]];
      if (!rect) continue;
      ctx.fillStyle = palette.unusedWingWash;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    }
  }
}

function renderWalkmeshAndPathPreview(ctx, fplan, palette, simState, ui) {
  if (ui && ui.showWalkways) {
    if (fplan.navGrid && fplan.navCols > 0 && fplan.navRows > 0) {
      const cell = fplan.navCell || NAV_CELL;
      const navCols = fplan.navCols;
      const navRows = fplan.navRows;
      const navGrid = fplan.navGrid;

      for (let cy = 0; cy < navRows; cy += 1) {
        const base = cy * navCols;
        const wy = cy * cell;
        let cx = 0;
        while (cx < navCols) {
          const kind = navGrid[base + cx];
          if (kind === NAV_KIND.SOLID) {
            cx += 1;
            continue;
          }
          const start = cx;
          while (cx < navCols && navGrid[base + cx] === kind) cx += 1;
          ctx.fillStyle =
            kind === NAV_KIND.STAIR
              ? 'rgba(250, 204, 21, 0.28)'
              : kind === NAV_KIND.DOOR
                ? 'rgba(56, 189, 248, 0.30)'
                : kind === NAV_KIND.CORRIDOR
                  ? 'rgba(52, 211, 153, 0.20)'
                  : 'rgba(52, 211, 153, 0.13)';
          ctx.fillRect(start * cell, wy, (cx - start) * cell, cell);
        }
      }

      const polys = Array.isArray(fplan.polyColliders) && fplan.polyColliders.length > 0 ? fplan.polyColliders : fplan.colliders;
      const canPoly = typeof ctx.beginPath === 'function' && typeof ctx.moveTo === 'function' && typeof ctx.lineTo === 'function' && typeof ctx.closePath === 'function' && typeof ctx.fill === 'function';
      if (Array.isArray(polys)) {
        for (let i = 0; i < polys.length; i += 1) {
          const c = polys[i];
          const fillCol = c.kind === 'glass_wall'
            ? 'rgba(56, 189, 248, 0.22)'
            : c.kind === 'outer_wall'
              ? 'rgba(248, 113, 113, 0.18)'
              : 'rgba(244, 63, 94, 0.18)';
          const strokeCol = c.kind === 'glass_wall'
            ? 'rgba(56, 189, 248, 0.85)'
            : 'rgba(251, 113, 133, 0.78)';
          if (canPoly && Array.isArray(c.pts) && c.pts.length >= 3) {
            ctx.beginPath();
            ctx.moveTo(c.pts[0][0], c.pts[0][1]);
            for (let k = 1; k < c.pts.length; k += 1) {
              ctx.lineTo(c.pts[k][0], c.pts[k][1]);
            }
            ctx.closePath();
            ctx.fillStyle = fillCol;
            ctx.fill();
            if (typeof ctx.stroke === 'function') {
              ctx.strokeStyle = strokeCol;
              ctx.lineWidth = 1.2;
              ctx.stroke();
            }
          } else {
            ctx.fillStyle = fillCol;
            ctx.fillRect(c.x, c.y, c.w, c.h);
            drawStrokeBox(ctx, c.x, c.y, c.w, c.h, strokeCol, 1.0);
          }
        }
      }

      if (Array.isArray(fplan.interactiveStations)) {
        for (let i = 0; i < fplan.interactiveStations.length; i += 1) {
          const st = fplan.interactiveStations[i];
          if (!st?.entryPoint || !st?.seatPoint) continue;
          drawLineSafe(ctx, st.entryPoint.wx, st.entryPoint.wy, st.seatPoint.wx, st.seatPoint.wy, 'rgba(52, 211, 153, 0.65)', 1.2);
          drawCircleSafe(ctx, st.entryPoint.wx, st.entryPoint.wy, 2.8, '#34d399');
          drawCircleSafe(ctx, st.seatPoint.wx, st.seatPoint.wy, 2.8, '#facc15');
        }
      }
    }
  }

  if (ui && ui.showPathPreview === false) return;
  const boss = simState && simState.boss;
  if (!boss || !Array.isArray(boss.path) || boss.path.length === 0) return;

  const bPos = resolveEntityPos(boss);
  if (!bPos) return;

  safeSave(ctx);
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([6, 6]);
  let prevX = bPos.x;
  let prevY = bPos.y;
  for (let i = 0; i < boss.path.length; i += 1) {
    const wp = boss.path[i];
    if (!wp || !Number.isFinite(wp.x) || !Number.isFinite(wp.y)) continue;
    drawLineSafe(ctx, prevX, prevY, wp.x, wp.y, palette.pathLine, 2.0);
    prevX = wp.x;
    prevY = wp.y;
  }
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);
  for (let i = 0; i < boss.path.length; i += 1) {
    const wp = boss.path[i];
    if (!wp || !Number.isFinite(wp.x) || !Number.isFinite(wp.y)) continue;
    const isLast = i === boss.path.length - 1;
    drawCircleSafe(ctx, wp.x, wp.y, isLast ? 4.8 : 2.5, palette.pathDot, INK_DARK, 0.9);
  }
  safeRestore(ctx);
}

// ============================================================================
// Pass 2: Pre-Character Pixel-Locked Living FX & Open-Plan Cyberpunk Desk Pods
// ============================================================================

const CODE_SYNTAX_COLORS = Object.freeze([
  '#38bdf8',
  '#34d399',
  '#fbbf24',
  '#c084fc',
  '#e2e8f0',
  '#67e8f9',
]);

function drawScrollingCodeInQuad(ctx, quad, seed, tick, isDark) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < quad.length; i += 1) {
    if (quad[i][0] < minX) minX = quad[i][0];
    if (quad[i][0] > maxX) maxX = quad[i][0];
    if (quad[i][1] < minY) minY = quad[i][1];
    if (quad[i][1] > maxY) maxY = quad[i][1];
  }
  const w = Math.max(4, maxX - minX);
  const h = Math.max(4, maxY - minY);

  safeSave(ctx);
  clipQuad(ctx, quad);
  ctx.fillStyle = isDark ? 'rgba(9, 24, 42, 0.72)' : 'rgba(12, 30, 52, 0.62)';
  ctx.fillRect(minX, minY, w, h);

  const lineStep = 3.2;
  const scroll = (tick * 0.24 + (seed % 19)) % (lineStep * 6);
  const rowsCount = Math.ceil(h / lineStep) + 2;
  for (let r = -1; r < rowsCount; r += 1) {
    const ly = minY + r * lineStep - (scroll % lineStep);
    const lineHash = (seed + r * 37 + Math.floor(scroll / lineStep) * 13) >>> 0;
    const indent = (lineHash % 3) * 3;
    const seg1W = 5 + (lineHash % Math.max(5, Math.floor(w * 0.36)));
    const seg2W = 4 + ((lineHash >> 3) % Math.max(4, Math.floor(w * 0.32)));
    ctx.fillStyle = CODE_SYNTAX_COLORS[lineHash % CODE_SYNTAX_COLORS.length];
    ctx.fillRect(minX + 2 + indent, ly, Math.min(w - indent - 3, seg1W), 1.6);
    if (indent + seg1W + 5 < w) {
      ctx.fillStyle = CODE_SYNTAX_COLORS[(lineHash + 2) % CODE_SYNTAX_COLORS.length];
      ctx.fillRect(minX + 4 + indent + seg1W, ly, Math.min(w - indent - seg1W - 5, seg2W), 1.6);
    }
  }

  const scanY = minY + ((tick * 0.55 + seed) % h);
  ctx.fillStyle = 'rgba(103, 232, 249, 0.16)';
  ctx.fillRect(minX, scanY, w, 2.2);
  safeRestore(ctx);
}

const SCENE_TEXT_FONT = '700 11px "PingFang TC", "Noto Sans TC", ui-sans-serif, system-ui, sans-serif';
const SCENE_NUM_FONT = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';

function clampCount(value) {
  return Math.max(0, Math.floor(Number(value) || 0));
}

// Width of a label at a given px size when the context cannot measure: full-width glyphs take the whole em
function estimateTextWidth(text, px) {
  let w = 0;
  const str = String(text ?? '');
  for (let i = 0; i < str.length; i += 1) {
    w += str.charCodeAt(i) > 0x2e7f ? px : px * 0.58;
  }
  return w;
}

function measureTextWidth(ctx, text, px) {
  if (ctx && typeof ctx.measureText === 'function') {
    const w = Number(ctx.measureText(String(text ?? ''))?.width);
    if (Number.isFinite(w) && w > 0) return w;
  }
  return estimateTextWidth(text, px);
}

// Longest prefix of text (plus an ellipsis) that fits maxW; the context font must already be set
function fitTextToWidth(ctx, text, maxW, px) {
  const str = String(text ?? '');
  if (measureTextWidth(ctx, str, px) <= maxW) return str;
  let cut = str;
  while (cut.length > 1 && measureTextWidth(ctx, `${cut}…`, px) > maxW) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

// The four live counts on the War Room wall display. The view hands over the same summary the Boss console reads
// (ui.sceneStats), so both always agree; without it the display totals the rooms of the floor on screen.
export function resolveWarBoardStats(fplan, simState, ui) {
  const src = ui && ui.sceneStats && typeof ui.sceneStats === 'object' ? ui.sceneStats : null;
  const fromSummary = Boolean(src)
    && [src.active, src.queued, src.blocked].every((v) => Number.isFinite(Number(v)) && v !== null && v !== '');
  let active = 0;
  let queued = 0;
  let blocked = 0;
  if (fromSummary) {
    active = clampCount(src.active);
    queued = clampCount(src.queued);
    blocked = clampCount(src.blocked);
  } else if (fplan && Array.isArray(fplan.rooms) && simState && simState.roomMetrics) {
    for (const r of fplan.rooms) {
      if (r.kind === 'boss' || r.kind === 'lounge') continue;
      const m = getRoomMetrics(simState, r.id);
      active += m.activeCount;
      queued += m.queuedCount;
      blocked += m.blockedCount;
    }
  }
  const pending = clampCount(src ? src.pending : ui?.pendingDecisions);
  return {
    active,
    queued,
    blocked,
    pending,
    total: active + queued + blocked + pending,
    source: fromSummary ? 'summary' : 'floor',
  };
}

// What the Boss desk inbox shows, from the same counts as the War Room display: the beacon while a decision waits
// for the owner, a stack of documents while any work is open (running, queued, stuck or in review), else empty.
export function resolveBossInboxState(fplan, simState, ui) {
  const stats = resolveWarBoardStats(fplan, simState, ui);
  if (stats.pending > 0) return 'alert';
  const openWork = stats.active + stats.queued + stats.blocked + clampCount(ui?.sceneStats?.review);
  return openWork > 0 ? 'docs' : 'empty';
}

const WAR_BOARD_ROWS = Object.freeze([
  Object.freeze({ key: 'active', label: '進行', color: '#34d399' }),
  Object.freeze({ key: 'queued', label: '排隊', color: '#38bdf8' }),
  Object.freeze({ key: 'blocked', label: '卡住', color: '#fb7185' }),
  Object.freeze({ key: 'pending', label: '等你決定', color: '#fbbf24' }),
]);

function renderWarRoomFlatDisplay(ctx, fplan, stats, tick, isDark, view, showText = true) {
  const rect = fplan.warScreenRect || WAR_SCREEN_RECT;
  if (!rectsIntersect(rect.x, rect.y, rect.w, rect.h, view.x, view.y, view.w, view.h)) return;

  const sx = rect.x + 6;
  const sy = rect.y + 6;
  const sw = rect.w - 12;
  const sh = rect.h - 12;

  safeSave(ctx);
  clipRectSafe(ctx, sx, sy, sw, sh);

  // Dark tactical command backdrop
  ctx.fillStyle = isDark ? 'rgba(7, 17, 30, 0.88)' : 'rgba(10, 24, 42, 0.82)';
  ctx.fillRect(sx, sy, sw, sh);

  // Subtle tactical grid hairlines
  ctx.fillStyle = 'rgba(56, 189, 248, 0.10)';
  for (let gx = sx + 20; gx < sx + sw; gx += 22) {
    ctx.fillRect(gx, sy, 1, sh);
  }
  for (let gy = sy + 18; gy < sy + sh; gy += 18) {
    ctx.fillRect(sx, gy, sw, 1);
  }

  // Left third: live concentric tactical radar + sweeping azimuth beam
  const rcx = sx + 40;
  const rcy = sy + sh * 0.5;
  const rad = 30;
  if (typeof ctx.beginPath === 'function' && typeof ctx.arc === 'function' && typeof ctx.stroke === 'function') {
    for (const r of [rad, rad * 0.66, rad * 0.34]) {
      ctx.beginPath();
      ctx.arc(rcx, rcy, r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.38)';
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }
  }
  const angle = (tick * 0.045) % (Math.PI * 2);
  const bx = rcx + Math.cos(angle) * rad;
  const by = rcy + Math.sin(angle) * rad;
  drawLineSafe(ctx, rcx, rcy, bx, by, 'rgba(52, 211, 153, 0.88)', 1.5);
  drawCircleSafe(ctx, bx, by, 2.2, '#6ee7b7');

  // Pulsing tactical blip dots
  const blips = [[rcx - 12, rcy - 9], [rcx + 14, rcy - 7], [rcx + 7, rcy + 12], [rcx - 10, rcy + 11]];
  for (let i = 0; i < blips.length; i += 1) {
    const p = 0.45 + 0.55 * Math.sin(tick * 0.12 + i * 1.4);
    drawCircleSafe(ctx, blips[i][0], blips[i][1], 1.6 + p * 0.8, `rgba(52, 211, 153, ${(0.45 + 0.5 * p).toFixed(2)})`);
  }

  // Right two thirds: four labelled live counts, each bar sized by its share of the total
  const px0 = sx + 80;
  const pw = sw - 88;
  const rowPitch = 20;
  const canText = showText && typeof ctx.fillText === 'function';
  for (let b = 0; b < WAR_BOARD_ROWS.length; b += 1) {
    const row = WAR_BOARD_ROWS[b];
    const count = stats[row.key];
    const ry = sy + 6 + b * rowPitch;
    if (canText) {
      ctx.textBaseline = 'middle';
      ctx.font = SCENE_TEXT_FONT;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#dbe4f0';
      ctx.fillText(tr(`office.render.legend.${row.key}`, null, row.label), px0, ry + 6);
      ctx.font = SCENE_NUM_FONT;
      ctx.textAlign = 'right';
      ctx.fillStyle = row.color;
      ctx.fillText(String(count), px0 + pw, ry + 6);
    }
    ctx.fillStyle = 'rgba(71, 85, 105, 0.55)';
    ctx.fillRect(px0, ry + 13, pw, 4);
    if (count > 0 && stats.total > 0) {
      ctx.fillStyle = row.color;
      ctx.fillRect(px0, ry + 13, Math.max(2, Math.round(pw * (count / stats.total))), 4);
    }
  }

  // Live ECG pipeline pulse trace along the bottom of the count panel
  const traceY = sy + sh - 9;
  for (let t = 0; t < pw - 4; t += 6) {
    const ph = (t + tick * 1.5) * 0.14;
    const h1 = Math.sin(ph) * 3.5;
    const h2 = Math.sin(ph + 0.84) * 3.5;
    drawLineSafe(ctx, px0 + t, traceY + h1, px0 + t + 6, traceY + h2, 'rgba(56, 189, 248, 0.7)', 1.1);
  }

  // Subtle horizontal scan shimmer
  const scanX = sx + ((tick * 0.9) % sw);
  ctx.fillStyle = 'rgba(125, 211, 252, 0.10)';
  ctx.fillRect(scanX, sy, 4, sh);

  safeRestore(ctx);
}

export const REVIEW_BOARD_MAX_ENTRIES = 5;

// The tasks waiting in the Review Studio, in the order its drawer lists them (in review, queued, blocked)
export function resolveReviewBoardEntries(fplan, simState, limit = REVIEW_BOARD_MAX_ENTRIES) {
  const out = { roomId: null, total: 0, entries: [] };
  const room = fplan && Array.isArray(fplan.rooms) ? fplan.rooms.find((r) => r.wing === 'top_right') : null;
  if (!room) return out;
  out.roomId = room.id;
  const raw = simState && simState.roomMetrics ? simState.roomMetrics[room.id] : null;
  if (!raw || typeof raw !== 'object') return out;
  const groups = [['working', raw.workingTasks], ['queued', raw.queuedTasks], ['blocked', raw.blockedTasks]];
  for (let g = 0; g < groups.length; g += 1) {
    const [state, list] = groups[g];
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i += 1) {
      const t = list[i];
      if (!t || typeof t !== 'object') continue;
      out.total += 1;
      if (out.entries.length < limit) {
        out.entries.push({ taskId: String(t.id ?? ''), project: String(t.project || '').trim() || tr('office.render.unclassified'), state });
      }
    }
  }
  return out;
}

// Node slots on the whiteboard (board-local): three on the top row, two below, joined as one review flow
const REVIEW_BOARD_SLOTS = Object.freeze([
  Object.freeze([0, 22, 56, 22]),
  Object.freeze([64, 22, 56, 22]),
  Object.freeze([128, 22, 56, 22]),
  Object.freeze([4, 60, 84, 22]),
  Object.freeze([96, 60, 84, 22]),
]);

function renderReviewWhiteboardFx(ctx, fplan, board, tick, isDark, view, showText = true) {
  const rect = fplan.reviewBoardRect || REVIEW_BOARD_RECT;
  if (!rectsIntersect(rect.x, rect.y, rect.w, rect.h, view.x, view.y, view.w, view.h)) return;

  const bx = rect.x + 8;
  const by = rect.y + 8;
  const bw = rect.w - 16;
  const bh = rect.h - 16;

  safeSave(ctx);
  clipRectSafe(ctx, bx, by, bw, bh);

  const ink = isDark ? 'rgba(51, 65, 85, 0.72)' : 'rgba(30, 41, 59, 0.66)';
  const inkText = '#1e293b';
  const accent = 'rgba(14, 165, 233, 0.78)';
  const alert = 'rgba(225, 29, 72, 0.82)';
  const canText = showText && typeof ctx.fillText === 'function';
  const entries = board.entries;

  // Header: how many tasks are waiting for review
  if (canText) {
    ctx.font = SCENE_TEXT_FONT;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = inkText;
    const more = board.total > entries.length ? tr('office.render.board_more', { shown: entries.length }) : '';
    ctx.fillText(tr('office.render.board_head', { total: board.total, more }), bx + 2, by + 8);
  }
  ctx.fillStyle = ink;
  ctx.fillRect(bx, by + 16, bw, 1);

  if (entries.length === 0) {
    if (canText) {
      ctx.font = SCENE_TEXT_FONT;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(51, 65, 85, 0.78)';
      ctx.fillText(tr('office.render.board_empty'), bx + bw * 0.5, by + 52);
    }
  } else {
    // Flow connectors between the nodes that exist
    for (let i = 1; i < entries.length; i += 1) {
      const [px, py, pw2, ph] = REVIEW_BOARD_SLOTS[i - 1];
      const [nx, ny, nw] = REVIEW_BOARD_SLOTS[i];
      if (py === ny) {
        drawLineSafe(ctx, bx + px + pw2, by + py + ph * 0.5, bx + nx, by + ny + ph * 0.5, ink, 1.1);
      } else {
        drawLineSafe(ctx, bx + px + pw2 * 0.5, by + py + ph, bx + nx + nw * 0.5, by + ny, ink, 1.1);
      }
    }
    const activeIdx = Math.floor(tick / 45) % entries.length;
    for (let i = 0; i < entries.length; i += 1) {
      const [lx, ly, nw, nh] = REVIEW_BOARD_SLOTS[i];
      const nx = bx + lx;
      const ny = by + ly;
      const stroke = entries[i].state === 'blocked' ? alert : (i === activeIdx ? accent : ink);
      ctx.fillStyle = entries[i].state === 'blocked' ? 'rgba(244, 63, 94, 0.10)' : 'rgba(56, 189, 248, 0.10)';
      ctx.fillRect(nx, ny, nw, nh);
      drawStrokeBox(ctx, nx, ny, nw, nh, stroke, 1.2);
      if (canText) {
        ctx.font = SCENE_TEXT_FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = inkText;
        ctx.fillText(fitTextToWidth(ctx, entries[i].project, nw - 8, 11), nx + nw * 0.5, ny + nh * 0.5 + 0.5);
      }
    }
  }

  // Subtle animated diagram highlight sweep
  const sweepY = by + ((tick * 0.35) % bh);
  ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
  ctx.fillRect(bx, sweepY, bw, 2.2);

  safeRestore(ctx);
}

function renderSreRoomLivingFx(ctx, fplan, simState, tick, isDark, view) {
  if (!rectsIntersect(1396, 1058, 760, 350, view.x, view.y, view.w, view.h)) return;

  const sreRoom = fplan.rooms.find((r) => r.wing === 'bottom_right' || r.roomType === 'publish_gate');
  const sreMetrics = sreRoom ? getRoomMetrics(simState, sreRoom.id) : null;
  const sreFlash = Math.max(
    Number(simState?.sreDeployFlash) || 0,
    sreMetrics && sreMetrics.deployFlash > 0 ? Math.min(1.6, sreMetrics.deployFlash / 60) : 0,
  );
  const sreActive = Boolean(sreMetrics && sreMetrics.activeCount > 0);
  const sreBlocked = Boolean(sreMetrics && (sreMetrics.blockedCount > 0 || sreMetrics.alertCount > 0));
  const activityPulse = 0.55 + 0.45 * Math.sin(tick * 0.14);
  const alertBlink = ((tick >> 3) & 1) === 0;

  // 1. Curved 3-Monitor SRE Console: strictly clipQuad() telemetry waveforms inside each of the 3 screens!
  for (let qi = 0; qi < SRE_MONITOR_QUADS.length; qi += 1) {
    const quad = SRE_MONITOR_QUADS[qi];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < quad.length; k += 1) {
      if (quad[k][0] < minX) minX = quad[k][0];
      if (quad[k][0] > maxX) maxX = quad[k][0];
      if (quad[k][1] < minY) minY = quad[k][1];
      if (quad[k][1] > maxY) maxY = quad[k][1];
    }
    const qw = maxX - minX;
    const qh = maxY - minY;

    safeSave(ctx);
    clipQuad(ctx, quad);
    if (sreFlash > 0) {
      ctx.fillStyle = 'rgba(6, 78, 59, 0.52)';
    } else if (sreBlocked && !sreActive) {
      ctx.fillStyle = isDark ? 'rgba(69, 10, 10, 0.56)' : 'rgba(84, 18, 18, 0.44)';
    } else if (sreActive) {
      ctx.fillStyle = isDark ? 'rgba(6, 44, 58, 0.58)' : 'rgba(8, 50, 64, 0.46)';
    } else {
      ctx.fillStyle = isDark ? 'rgba(8, 28, 44, 0.56)' : 'rgba(10, 34, 52, 0.44)';
    }
    ctx.fillRect(minX, minY, qw, qh);

    if (qi === 1) {
      // Center monitor: live animated telemetry waveform
      const midY = minY + qh * 0.52;
      const waveRate = sreActive ? 1.9 : 1.4;
      const waveColor = sreFlash > 0
        ? '#6ee7b7'
        : (sreBlocked && !sreActive)
          ? (alertBlink ? '#f87171' : '#fbbf24')
          : (sreActive ? '#22d3ee' : '#38bdf8');
      for (let x = 0; x < qw - 4; x += 5) {
        const y1 = midY + Math.sin((x + tick * waveRate) * 0.16) * 8;
        const y2 = midY + Math.sin((x + 5 + tick * waveRate) * 0.16) * 8;
        drawLineSafe(ctx, minX + x, y1, minX + x + 5, y2, waveColor, 1.6);
      }
    } else {
      // Left & Right monitors: live vertical deployment throughput bars
      const bars = 6;
      const bw = Math.max(3, (qw - 10) / bars - 2);
      for (let b = 0; b < bars; b += 1) {
        const baseFloor = sreActive ? 0.40 : 0.25;
        const frac = baseFloor + (1 - baseFloor - 0.08) * Math.abs(Math.sin(tick * (sreActive ? 0.13 : 0.09) + qi * 2.1 + b * 0.85));
        const bh = Math.max(4, (qh - 14) * frac);
        ctx.fillStyle = sreFlash > 0
          ? '#34d399'
          : (sreBlocked && !sreActive)
            ? (b % 2 === 0 ? '#f87171' : '#fbbf24')
            : (sreActive
              ? (b % 2 === 0 ? '#34d399' : '#22d3ee')
              : (b % 2 === 0 ? '#22d3ee' : '#34d399'));
        ctx.fillRect(minX + 5 + b * (bw + 2), maxY - 6 - bh, bw, bh);
      }
    }
    safeRestore(ctx);
  }

  // 2. East-Wall Server Racks blinking activity / alert / celebration LEDs & top rack beacons
  const rackBases = [
    [2006, 1142],
    [2036, 1188],
    [2068, 1236],
    [2104, 1284],
  ];
  const ledShift = sreFlash > 0 ? 1 : (sreActive ? 2 : 3);
  for (let rk = 0; rk < rackBases.length; rk += 1) {
    const [rx, ry] = rackBases[rk];
    for (let row = 0; row < 7; row += 1) {
      const wave = ((tick >> ledShift) + rk * 3 + row) % 5;
      let col = null;
      if (sreFlash > 0) {
        col = wave < 3 ? '#34d399' : '#67e8f9';
      } else if (sreBlocked && !sreActive) {
        col = wave === 0 ? '#ef4444' : wave === 1 ? '#f59e0b' : wave === 2 ? '#f87171' : null;
      } else if (sreActive) {
        col = wave === 0 ? '#34d399' : wave === 1 ? '#22d3ee' : wave === 2 ? '#67e8f9' : (wave === 3 ? '#2dd4bf' : null);
      } else {
        col = wave === 0 ? '#2dd4bf' : wave === 1 ? '#38bdf8' : wave === 2 ? '#fbbf24' : null;
      }
      if (!col) continue;
      ctx.fillStyle = col;
      ctx.fillRect(rx + (row % 2) * 8, ry + row * 12, 3.2, 2.2);
    }

    // Server rack top beacon: blinking red/amber on blocked ops, steady pulsing emerald/cyan during live deploy!
    if (sreBlocked) {
      drawCircleSafe(
        ctx,
        rx + 4,
        ry - 8,
        alertBlink ? 3.2 : 2.3,
        alertBlink ? '#ef4444' : '#f59e0b',
      );
    } else if (sreActive || sreFlash > 0) {
      drawCircleSafe(
        ctx,
        rx + 4,
        ry - 8,
        2.2 + activityPulse * 0.7,
        sreFlash > 0 ? '#34d399' : '#22d3ee',
      );
    }
  }

  // 3. Console & rack ambient status glows (live deploy pulse, blocked alert blink, and ship celebration flash!)
  if (sreFlash > 0) {
    const intensity = Math.min(1, sreFlash / 0.8);
    drawRadialGlow(ctx, 1680, 1270, 180, `rgba(52, 211, 153, ${(0.28 * intensity).toFixed(3)})`);
    drawRadialGlow(ctx, 1540, 1170, 110, `rgba(34, 211, 238, ${(0.24 * intensity).toFixed(3)})`);
  } else if (sreActive) {
    const consoleAlpha = (isDark ? 0.16 : 0.11) + 0.08 * activityPulse;
    const rackAlpha = (isDark ? 0.12 : 0.08) + 0.07 * activityPulse;
    drawRadialGlow(ctx, 1540, 1175, 108, `rgba(34, 211, 238, ${consoleAlpha.toFixed(3)})`);
    drawRadialGlow(ctx, 2056, 1214, 96, `rgba(52, 211, 153, ${rackAlpha.toFixed(3)})`);
  }

  if (sreBlocked && sreFlash <= 0) {
    const alertColor = alertBlink
      ? `rgba(239, 68, 68, ${(isDark ? 0.24 : 0.16).toFixed(3)})`
      : `rgba(245, 158, 11, ${(isDark ? 0.18 : 0.12).toFixed(3)})`;
    drawRadialGlow(ctx, 2056, 1180, 92, alertColor);
  }
}

function renderScenicElevatorIndicator(ctx, fplan, ui, tick, isDark, view) {
  const elev = fplan.elevatorStation;
  if (!elev) return;
  if (!rectsIntersect(160, 400, 150, 290, view.x, view.y, view.w, view.h)) return;

  const floorLabel = `F${(Number(fplan.floorIndex) || 0) + 1}`;
  const isHovered = Boolean(ui && ui.hoverElevator);
  const pulse = 0.72 + 0.28 * Math.sin(tick * 0.08);

  // Subtle glowing floor number pill right over the Glass Scenic Elevator transom (224, 434)
  drawRoundedBox(
    ctx,
    202,
    420,
    44,
    20,
    4,
    isDark ? 'rgba(9, 17, 32, 0.90)' : 'rgba(20, 30, 48, 0.88)',
    isHovered ? '#7dd3fc' : `rgba(56, 189, 248, ${(0.55 + 0.35 * pulse).toFixed(2)})`,
    isHovered ? 1.5 : 1.0,
  );
  if (typeof ctx.fillText === 'function') {
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = isHovered ? '#fef08a' : '#7dd3fc';
    ctx.fillText(floorLabel, 224, 430.5);
  }

  // Subtle floor call LED indicator on elevator jamb when multi-floor or hovered (no giant hover box)
  if (isHovered || (fplan.totalFloors || 1) > 1) {
    drawCircleSafe(ctx, 247, 526, 3.2, `rgba(52, 211, 153, ${(0.5 + 0.45 * pulse).toFixed(2)})`);
  }
}

// Deterministic 1-2 tabletop props per occupied desk, dealt from the project hash. Two props never share a corner,
// and both stay in the back corners so the monitors and the front-centre counter stand are never covered.
export function resolveDeskProps(pod) {
  if (!pod || pod.empty || !pod.projectId) return [];
  const h = fnv1a32(`${pod.projectId}#${Number(pod.seatIndex) || 0}`);
  const kinds = DESK_PROP_KINDS;
  const firstIdx = h % kinds.length;
  const firstCorner = ((h >>> 4) & 1) === 0 ? 'right' : 'left';
  const props = [{ kind: kinds[firstIdx], corner: firstCorner }];
  if ((h >>> 7) % 3 !== 0) {
    const step = 1 + ((h >>> 11) % (kinds.length - 1));
    props.push({ kind: kinds[(firstIdx + step) % kinds.length], corner: firstCorner === 'left' ? 'right' : 'left' });
  }
  return props;
}

function drawDeskProps(ctx, pod, assets, isDark) {
  const props = resolveDeskProps(pod);
  if (props.length === 0 || typeof ctx.drawImage !== 'function' || !assets) return;
  const r = pod.podRect;
  const anchors = pod.facing === 'down' ? DESK_PROP_ANCHORS.south : DESK_PROP_ANCHORS.north;
  for (let i = 0; i < props.length; i += 1) {
    const { kind, corner } = props[i];
    const anchor = anchors[corner][kind];
    let key = `prop_${kind}`;
    let dx = r.x + anchor[0];
    let dy = r.y + anchor[1];
    let size = DESK_PROP_SIZE[kind];
    if (kind === 'lamp') {
      key = isDark ? 'prop_lamp_night' : 'prop_lamp_day';
      if (isDark) {
        dx += LAMP_NIGHT_OFFSET[corner][0];
        dy += LAMP_NIGHT_OFFSET[corner][1];
        size = LAMP_NIGHT_SIZE;
      }
    }
    const img = assets.getProp(key);
    if (!img) continue;
    if (kind === 'lamp' && corner === 'left' && typeof ctx.scale === 'function' && typeof ctx.translate === 'function') {
      // The lamp art faces left (made for the right corner): mirror it so the left-corner lamp leans over the desk
      safeSave(ctx);
      ctx.translate(dx + size[0], dy);
      ctx.scale(-1, 1);
      ctx.drawImage(img, 0, 0, size[0], size[1]);
      safeRestore(ctx);
    } else {
      ctx.drawImage(img, dx, dy, size[0], size[1]);
    }
  }
}

function findPodAgent(pod, simState) {
  const agents = Array.isArray(simState?.agents) ? simState.agents : null;
  if (!agents || !pod || !pod.roomId) return null;
  const seatIdx = Number.isInteger(pod.seatIndex) ? pod.seatIndex : 0;
  for (let i = 0; i < agents.length; i += 1) {
    const a = agents[i];
    if (!a || typeof a !== 'object') continue;
    if (pod.seatKey && a.seatKey && a.seatKey === pod.seatKey) return a;
    if ((a.homeRoomId || a.roomId) === pod.roomId && (a.seatIndex ?? 0) === seatIdx) return a;
  }
  return null;
}

// Dual-monitor scrolling code animation is strictly synced to live work / a seated working NPC at this pod.
// Idle, queued/waiting, blocked-without-worker, or empty-chair desks while the NPC is in the lounge stay dark.
export function isPodActive(pod, simState, litRooms) {
  if (!pod || pod.empty || !pod.roomId) return false;
  const seatIdx = Math.max(0, Number(pod.seatIndex) || 0);
  const agent = findPodAgent(pod, simState);
  if (agent) {
    const inLounge = agent.mode === 'lounge' || agent.mode === 'to_lounge';
    const seatedWorking = Boolean(
      !inLounge &&
      (agent.inChair || agent.pose === 'sit_type') &&
      (agent.pose === 'sit_type' || agent.pose === 'work' || agent.state === 'working'),
    );
    return seatedWorking;
  }
  const metrics = getRoomMetrics(simState, pod.roomId);
  if (metrics.liveCount !== null) {
    return metrics.liveCount > seatIdx;
  }
  return metrics.activeCount > seatIdx || (metrics.activeCount > 0 && litRooms instanceof Set && litRooms.has(pod.roomId));
}

// Pass 2 desk bases: the whole desk with legs and its baked 38-degree grounded shadow (no generic floor ellipse).
// Everything that has to cover a seated character (south tabletop + monitor backs, north monitor strip), the corner
// props and the monitor glow are drawn Y-sorted in Pass 3.
function renderOpenPlanDeskPods(ctx, fplan, simState, litRooms, tick, assets, isDark, view) {
  const pods = Array.isArray(fplan.projectPods) ? fplan.projectPods : [];
  const canDrawImg = typeof ctx.drawImage === 'function';
  const theme = isDark ? 'night' : 'day';

  for (let i = 0; i < pods.length; i += 1) {
    const pod = pods[i];
    const r = pod.podRect;
    if (!rectsIntersect(r.x - 12, r.y - 12, r.w + 36, r.h + 24, view.x, view.y, view.w, view.h)) continue;

    const isSouth = pod.facing === 'down';
    const baseImg = assets ? assets.getProp(`${isSouth ? 'pod_desk_south' : 'pod_desk_north'}_${theme}`) : null;
    if (canDrawImg && baseImg) {
      ctx.drawImage(baseImg, r.x, r.y, r.w, r.h);
    } else if (isSouth) {
      ctx.fillStyle = '#8a5a33';
      ctx.fillRect(r.x + 8, r.y + 10, r.w - 16, 46);
      ctx.fillStyle = '#2b2f36';
      ctx.fillRect(r.x + 14, r.y + 56, 4, 40);
      ctx.fillRect(r.x + r.w - 18, r.y + 56, 4, 40);
    } else {
      ctx.fillStyle = '#8a5a33';
      ctx.fillRect(r.x + 4, r.y + 40, r.w - 8, 44);
      ctx.fillStyle = '#2b2f36';
      ctx.fillRect(r.x + 10, r.y + 84, 4, 42);
      ctx.fillRect(r.x + r.w - 14, r.y + 84, 4, 42);
    }

    if (isDark && isPodActive(pod, simState, litRooms)) {
      drawRadialGlow(ctx, r.x + r.w * 0.5, r.y + 34, 48, 'rgba(56, 189, 248, 0.14)');
    }
  }
}

// Pass 3 desk foreground (Y-sorted): south = opaque tabletop + dual monitor backs in front of the seated character;
// north = dual monitor strip in front of the desk behind it, then the live code scroll inside the two screens.
function drawDeskForeground(ctx, pod, simState, litRooms, tick, assets, isDark, podIndex) {
  const r = pod.podRect;
  const isSouth = pod.facing === 'down';
  const theme = isDark ? 'night' : 'day';
  const fgImg = assets ? assets.getProp(`${isSouth ? 'pod_desk_south_fg' : 'pod_desk_north_fg'}_${theme}`) : null;
  if (typeof ctx.drawImage === 'function' && fgImg) {
    ctx.drawImage(fgImg, r.x, r.y, r.w, r.h);
  } else if (isSouth) {
    ctx.fillStyle = '#b9824f';
    ctx.fillRect(r.x + 8, r.y + 10, r.w - 16, 46);
    ctx.fillStyle = '#2b2f36';
    ctx.fillRect(r.x + 44, r.y + 8, r.w - 88, 34);
  } else {
    ctx.fillStyle = '#b9824f';
    ctx.fillRect(r.x + 18, r.y + 36, r.w - 36, 6);
    ctx.fillStyle = '#2b2f36';
    ctx.fillRect(r.x + 38, r.y + 4, r.w - 76, 34);
  }

  if (!isSouth) {
    if (isPodActive(pod, simState, litRooms)) {
      for (let qi = 0; qi < NORTH_DESK_SCREEN_QUADS.length; qi += 1) {
        const worldQuad = NORTH_DESK_SCREEN_QUADS[qi].map(([nx, ny]) => [r.x + nx * r.w, r.y + ny * r.h]);
        drawScrollingCodeInQuad(ctx, worldQuad, podIndex * 31 + qi * 17 + 11, tick, isDark);
      }
    } else if (!pod.empty && isDark) {
      // Subtle standby amber sleep LED on the right monitor bezel corner
      const breath = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(tick * 0.06 + podIndex * 1.1));
      drawCircleSafe(ctx, r.x + r.w * 0.78, r.y + r.h * 0.30, 1.5, `rgba(245, 158, 11, ${breath.toFixed(2)})`);
    }
  }

  drawDeskProps(ctx, pod, assets, isDark);
}

function renderPass2LivingAnimations(ctx, fplan, palette, simState, ui, litRooms, tick, assets, view, frame = null) {
  const isDark = palette.id === 'dark';
  const unusedSet = new Set(fplan.dioramaMeta?.unusedWings || []);
  // Below zoom 0.6 the 11px type on the two wall screens would be ~5px on screen: bars and chips stay, type goes
  const showText = !frame || frame.tier === 'detail';

  // 1. War Room 0-deg Flat Wall Display (strictly clipped inside bezel!) with the four live counts
  const warStats = resolveWarBoardStats(fplan, simState, ui);
  if (!unusedSet.has('top_left')) {
    renderWarRoomFlatDisplay(ctx, fplan, warStats, tick, isDark, view, showText);
  }

  // 2. Review Studio Whiteboard listing the projects of the tasks waiting for review
  const reviewBoard = resolveReviewBoardEntries(fplan, simState);
  if (!unusedSet.has('top_right')) {
    renderReviewWhiteboardFx(ctx, fplan, reviewBoard, tick, isDark, view, showText);
  }
  if (frame) {
    frame.warBoard = warStats;
    frame.reviewBoard = reviewBoard;
  }

  // 3. SRE Curved 3-Monitor Console + East-Wall Server Racks
  if (!unusedSet.has('bottom_right')) {
    renderSreRoomLivingFx(ctx, fplan, simState, tick, isDark, view);
  }

  // 4. Outdoor Night Skyline Balcony Edison String Lights bokeh shimmer (Night mode)
  if (isDark && rectsIntersect(1610, 110, 450, 220, view.x, view.y, view.w, view.h)) {
    for (let i = 0; i < BALCONY_EDISON_BULBS.length; i += 1) {
      const [bx, by] = BALCONY_EDISON_BULBS[i];
      const shimmer = 0.22 + 0.14 * Math.sin(tick * 0.065 + i * 1.35);
      drawRadialGlow(ctx, bx, by, 18, `rgba(253, 210, 120, ${shimmer.toFixed(3)})`);
    }
  }

  // 5. Espresso Machine subtle rising steam wisps (x=1324, y=816)
  if (rectsIntersect(1290, 770, 70, 70, view.x, view.y, view.w, view.h)) {
    for (let i = 0; i < 3; i += 1) {
      const p = ((tick * 0.42 + i * 11) % 34) / 34;
      const sx = 1324 + Math.sin(tick * 0.08 + i * 2) * 3.5;
      const sy = 816 - p * 24;
      drawCircleSafe(ctx, sx, sy, 2.2 + p * 2.6, `rgba(248, 244, 236, ${(0.34 * (1 - p)).toFixed(2)})`);
    }
  }

  // 6. Glass Scenic Elevator glowing floor indicator (F1 / F2)
  renderScenicElevatorIndicator(ctx, fplan, ui, tick, isDark, view);

  // 7. Open-plan honey-walnut desk bases (legs + baked grounded shadow)
  renderOpenPlanDeskPods(ctx, fplan, simState, litRooms, tick, assets, isDark, view);

  // 8. Active Office Pack subtle ambient zone tints (e.g. warm amber wash on SRE/War for Creative Studio!)
  const officePack = ui && ui.officePack ? ui.officePack : null;
  if (officePack) {
    const packPal = getPackAccentPalette(officePack);
    const tints = packPal.zoneTints || {};
    const zoneRects = [
      ['war', UNUSED_SUITE_RECTS.top_left],
      ['review', UNUSED_SUITE_RECTS.top_right],
      ['sre', UNUSED_SUITE_RECTS.bottom_right],
    ];
    for (let zi = 0; zi < zoneRects.length; zi += 1) {
      const [zKey, rect] = zoneRects[zi];
      const tintCol = tints[zKey];
      if (!tintCol || !rect) continue;
      if (!rectsIntersect(rect.x, rect.y, rect.w, rect.h, view.x, view.y, view.w, view.h)) continue;
      ctx.fillStyle = tintCol;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      drawRoundedBox(ctx, rect.x + 2, rect.y + 2, rect.w - 4, rect.h - 4, 4, null, packPal.border, 1.0);
    }
  }
}

// ============================================================================
// Pass 3: Unified Y-Sorted Characters + Empty Chairs + ALL 10 v2_* Masks
// ============================================================================

function getAmbientTintForPos(fplan, x, y, isDark) {
  const room = getRoomAtWorldPos(fplan, x, y);
  const strength = isDark ? 0.12 : 0.05;
  if (!room) {
    return { color: '#94a3b8', strength: isDark ? 0.09 : 0.04 };
  }
  if (room.kind === 'boss' || room.kind === 'lounge' || room.wing === 'top_right') {
    return { color: '#f5b041', strength };
  }
  return { color: '#38bdf8', strength };
}

function getScreenGlowForEntity(entity, fplan, litRooms) {
  if (entity.pose === 'tv') return '#38bdf8';
  if (entity.pose !== 'sit_type' && entity.pose !== 'boss_desk' && entity.pose !== 'work') return null;
  if (entity.role === 'dispatcher') return '#f59e0b';
  const pos = resolveEntityPos(entity);
  if (!pos) return null;
  const room = getRoomAtWorldPos(fplan, pos.x, pos.y);
  if (!room) return null;
  if (room.kind === 'boss') return '#4ade80';
  if (!litRooms.has(room.id) && room.kind === 'project') return null;
  if (room.wing === 'bottom_right') return entity.activity === 'alert' ? '#f87171' : '#34d399';
  if (room.wing === 'top_right') return '#fbbf24';
  return '#38bdf8';
}

function renderPass3YSortedLayer(ctx, fplan, palette, simState, ui, litRooms, tick, assets, view, rigAssets = null, frame = null) {
  const dTheme = palette.id === 'light' ? 'day' : 'night';
  const isDark = palette.id === 'dark';
  const canDrawImg = typeof ctx.drawImage === 'function';
  const drawItems = [];
  const overlayEntities = [];
  const occupiedSeatKeys = simState?.occupiedSeatKeys instanceof Set ? simState.occupiedSeatKeys : new Set();

  // 1. Independent Empty Chair Props for all unoccupied decoupled seats (War, Review, SRE & Open-Plan Pods!)
  if (Array.isArray(fplan.decoupledSeats)) {
    for (let i = 0; i < fplan.decoupledSeats.length; i += 1) {
      const seat = fplan.decoupledSeats[i];
      if (!seat || !seat.seatKey || occupiedSeatKeys.has(seat.seatKey)) continue;
      if (!rectsIntersect(seat.x - 36, seat.y - 60, 72, 72, view.x, view.y, view.w, view.h)) continue;
      const sortY = seat.seatKey === 'v2:sre_chair_0' ? Math.max(seat.y, 1296) : seat.y;
      drawItems.push({
        kind: 'empty_chair',
        sortY,
        tie: 5 + i,
        seat,
      });
    }
  }

  // 2. ALL 10 v2_* Frameless Glass & Furniture Occlusion Masks
  for (let i = 0; i < DIORAMA_MASKS.length; i += 1) {
    const m = DIORAMA_MASKS[i];
    if (!rectsIntersect(m.x, m.y, m.w, m.h, view.x, view.y, view.w, view.h)) continue;
    drawItems.push({
      kind: 'mask',
      sortY: m.sortY,
      tie: 20 + i,
      mask: m,
    });
    // The inbox tray rides on the Boss desk: same row, drawn right after the desk, so it covers the desk only and
    // anyone standing in front of the desk (and the suite glass at 574) still draws over it.
    if (m.id === 'v2_boss_desk') {
      drawItems.push({ kind: 'boss_inbox', sortY: m.sortY, tie: 20 + i + 0.5 });
    }
  }

  // 2a. Lounge Cinema TV screen Y-sorted at sortY = 834 (base of walnut TV monolith) so any character
  //     walking south of y = 834 ALWAYS renders cleanly IN FRONT OF the TV wall!
  drawItems.push({
    kind: 'lounge_tv',
    sortY: 834,
    tie: 31,
  });

  // 2e. Divergence meter side table on the concourse, Y-sorted at its feet: in front of the suite glass (574) and
  //     behind anyone standing south of it.
  const meterRect = fplan.divergenceMeterRect || DIVERGENCE_METER_RECT;
  if (rectsIntersect(meterRect.x - 40, meterRect.y - 40, meterRect.w + 80, meterRect.h + 60, view.x, view.y, view.w, view.h)) {
    drawItems.push({ kind: 'divergence_meter', sortY: meterRect.sortY, tie: 31.5, rect: meterRect });
  }

  // 2d. Smooth Proximity Frameless Tempered Glass Sliding Double-Doors on all 5 glass doorways!
  const doorMap = simState && simState.doorOpen && typeof simState.doorOpen === 'object' ? simState.doorOpen : null;
  for (let di = 0; di < FRAMELESS_GLASS_DOORS.length; di += 1) {
    const door = FRAMELESS_GLASS_DOORS[di];
    const openFrac = doorMap
      ? Math.max(0, Math.min(1, Number(doorMap[door.id]) || 0))
      : (door.id === 'balcony' ? Math.max(0, Math.min(1, Number(simState?.smokingDoorOpen) || 0)) : 0);
    drawItems.push({
      kind: 'glass_door',
      sortY: door.sortY,
      tie: 32 + di,
      door,
      openFrac,
    });
  }

  // 2c. Subtle pulsing golden interaction ring right beneath simState.nearbyBot!
  if (simState && simState.nearbyBot && Number.isFinite(simState.nearbyBot.x) && Number.isFinite(simState.nearbyBot.y)) {
    drawItems.push({
      kind: 'nearby_ring',
      sortY: simState.nearbyBot.y - 1,
      tie: 1,
      bot: simState.nearbyBot,
    });
  }

  // 2b. Desk foreground layers. South desks sort at fgSortY (y + 84): a character seated behind the desk (y + 52)
  //     draws BEFORE the tabletop + monitor backs, so the face shows above the monitors while chest and lap are
  //     covered. North desks sort at y + 56: the monitor strip lands in front of the desk row behind it and before
  //     its own seated character (y + 120).
  if (Array.isArray(fplan.projectPods)) {
    for (let i = 0; i < fplan.projectPods.length; i += 1) {
      const pod = fplan.projectPods[i];
      if (!pod || !pod.podRect) continue;
      const r = pod.podRect;
      if (!rectsIntersect(r.x - 24, r.y - 24, r.w + 48, r.h + 48, view.x, view.y, view.w, view.h)) continue;
      drawItems.push({
        kind: 'pod_fg',
        sortY: pod.hasFg
          ? (Number(pod.fgSortY) || (r.y + 84))
          : (Number(pod.layerSortY) || (r.y + NORTH_DESK_FG_SORT_OFFSET)),
        tie: 35 + i,
        pod,
        podIndex: i,
      });
    }
  }

  // 3. Boss
  if (simState.boss) {
    const pos = resolveEntityPos(simState.boss);
    if (pos) {
      const av = simState.boss.avatar || composeAvatar('boss:primary', { role: 'boss' });
      const bossPose =
        simState.boss.inBossSuite &&
        (simState.boss.pose === 'sit_type' || simState.boss.pose === 'boss_desk') &&
        pos.y <= 380
          ? 'boss_desk'
          : (simState.boss.pose || 'idle');
      const item = {
        kind: 'entity',
        sortY: pos.y,
        tie: 10,
        entity: simState.boss,
        isBoss: true,
        isCourier: false,
        avatar: av,
        pose: bossPose,
        inChair: Boolean(simState.boss.inChair || bossPose === 'boss_desk'),
        chairStyle: simState.boss.chairStyle || 'exec',
        emotion: simState.boss.seatEmotion || 'rock',
        x: pos.x,
        y: pos.y,
      };
      drawItems.push(item);
      overlayEntities.push(item);
    }
  }

  // 4. Agents
  if (Array.isArray(simState.agents)) {
    for (let i = 0; i < simState.agents.length; i += 1) {
      const ag = simState.agents[i];
      const pos = resolveEntityPos(ag);
      if (!pos) continue;
      const av = ag.avatar || composeAvatar(ag.id || `agent:${i}`, { role: ag.role || 'dev' });
      const inChair = Boolean(ag.inChair || ag.pose === 'sit_type');
      const isSreSeated = inChair && ag.seatKey === 'v2:sre_chair_0';
      const item = {
        kind: 'entity',
        sortY: isSreSeated ? Math.max(pos.y, 1296) : pos.y,
        tie: 11,
        entity: ag,
        isBoss: false,
        isCourier: false,
        avatar: av,
        pose: ag.pose || 'idle',
        inChair,
        chairStyle: ag.chairStyle || 'swivel',
        emotion: ag.seatEmotion || 'rush',
        x: pos.x,
        y: pos.y,
      };
      drawItems.push(item);
      overlayEntities.push(item);
    }
  }

  // 5. Couriers
  if (Array.isArray(simState.couriers)) {
    for (let i = 0; i < simState.couriers.length; i += 1) {
      const c = simState.couriers[i];
      const pos = resolveEntityPos(c);
      if (!pos) continue;
      const av = c.avatar || composeAvatar(c.id || `courier:${i}`, { role: 'courier' });
      const item = {
        kind: 'entity',
        sortY: pos.y,
        tie: 12,
        entity: c,
        isBoss: false,
        isCourier: true,
        avatar: av,
        pose: c.pose || 'idle',
        inChair: false,
        chairStyle: 'swivel',
        emotion: 'rock',
        x: pos.x,
        y: pos.y,
      };
      drawItems.push(item);
      overlayEntities.push(item);
    }
  }

  drawItems.sort((a, b) => (a.sortY - b.sortY) || (a.tie - b.tie));

  const animFrame = Math.floor(tick / 6);
  const timeSec = (Number(simState?.nowMs) || tick * 16.67) / 1000;

  for (let i = 0; i < drawItems.length; i += 1) {
    const it = drawItems[i];
    if (it.kind === 'nearby_ring') {
      const pulse = 0.55 + 0.45 * Math.sin(tick * 0.14);
      const rx = 20 + pulse * 3;
      const ry = 7 + pulse * 1.4;
      if (typeof ctx.beginPath === 'function' && typeof ctx.ellipse === 'function') {
        safeSave(ctx);
        ctx.beginPath();
        ctx.ellipse(it.bot.x, it.bot.y + 1, rx, ry, 0, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(245, 190, 79, ${(0.14 + pulse * 0.10).toFixed(3)})`;
        if (typeof ctx.fill === 'function') ctx.fill();
        ctx.strokeStyle = `rgba(250, 204, 21, ${(0.55 + pulse * 0.35).toFixed(3)})`;
        ctx.lineWidth = 1.8;
        if (typeof ctx.stroke === 'function') ctx.stroke();
        safeRestore(ctx);
      }
    } else if (it.kind === 'lounge_tv') {
      drawLoungeCinemaTv(ctx, fplan, palette, simState, ui, tick, view);
    } else if (it.kind === 'divergence_meter') {
      drawDivergenceMeterTable(ctx, it.rect, isDark, ui, tick, assets, frame);
    } else if (it.kind === 'glass_door') {
      drawFramelessGlassDoor(ctx, it.door, it.openFrac, isDark, view);
    } else if (it.kind === 'empty_chair') {
      drawEmptyChairProp(ctx, it.seat.x, it.seat.y, {
        chairFacing: it.seat.chairFacing,
        chairStyle: it.seat.chairStyle,
        scale: CHAIR_WORLD_SCALE,
        rigAssets,
      });
    } else if (it.kind === 'pod_fg') {
      drawDeskForeground(ctx, it.pod, simState, litRooms, tick, assets, isDark, it.podIndex);
    } else if (it.kind === 'boss_inbox') {
      const state = resolveBossInboxState(fplan, simState, ui);
      const key = `boss_inbox_${state}_${dTheme}`;
      const img = assets ? assets.getProp(key) : null;
      const r = BOSS_INBOX_RECT;
      if (canDrawImg && img) ctx.drawImage(img, r.x, r.y, r.w, r.h);
      if (frame) frame.bossInbox = { state, theme: dTheme, key, x: r.x, y: r.y, w: r.w, h: r.h, drawn: Boolean(canDrawImg && img) };
    } else if (it.kind === 'mask') {
      const m = it.mask;
      const img = assets ? assets.getMask(dTheme, m.id) : null;
      if (canDrawImg && img) {
        const iw = Number(img.naturalWidth || img.width || 0);
        const ih = Number(img.naturalHeight || img.height || 0);
        // Same filter as the base underneath: the mask repaints pixels of the same art, so the two must resample alike
        drawAtBuildingQuality(ctx, () => {
          const box = getDioramaMaskSourceBox(m);
          if (iw >= m.x + m.w && ih >= m.y + m.h && iw >= 2000) {
            // A full-frame 2240 x 1472 mask (injected or legacy art): blit only its rectangle
            ctx.drawImage(img, m.x, m.y, m.w, m.h, m.x, m.y, m.w, m.h);
          } else if (iw === box.w && ih === box.h) {
            // A bundled mask PNG: the same rectangle, read out of the file cropped to its source box
            ctx.drawImage(img, m.x - box.x, m.y - box.y, m.w, m.h, m.x, m.y, m.w, m.h);
          } else {
            // Art that is exactly the rectangle lands on it 1:1
            ctx.drawImage(img, m.x, m.y, m.w, m.h);
          }
        });
      } else {
        ctx.fillStyle = m.fallbackColor;
        ctx.fillRect(m.x, m.y, m.w, m.h);
      }
    } else {
      const ent = it.entity;
      const ambientTint = getAmbientTintForPos(fplan, it.x, it.y, isDark);
      const screenGlow = getScreenGlowForEntity(ent, fplan, litRooms);
      const phaseOffset = (fnv1a32(ent.id || '') % 11) * 0.43;
      const drawTrace = it.isBoss && frame ? {} : null;
      // When an entity occupies a decoupled chair (empty chair hidden), always render its unified Chair-Actor
      // even if its sim pose is 'idle' — never fall back to a chairless standing sprite on north-facing desks.
      const spritePose = it.inChair && (!it.pose || it.pose === 'idle') ? 'sit_idle' : it.pose;
      drawPaperDollSprite(ctx, it.x, it.y, it.avatar, {
        facing: ent.facing || 'down',
        pose: spritePose,
        emotion: it.emotion,
        inChair: it.inChair,
        chairStyle: it.chairStyle,
        carrying: Boolean(ent.carrying),
        walkDistPx: Number(ent.walkDistPx) || 0,
        frame: animFrame + (fnv1a32(ent.id || '') % 7),
        timeSec,
        seedOffset: phaseOffset,
        scale: it.isCourier ? 0.92 : it.isBoss ? BOSS_PRESENCE_SCALE : 1.0,
        docColor: ent.docColor || it.avatar.accentColor,
        bundleCount: ent.bundleCount,
        docCount: ent.bundleCount || 2,
        bundleKind: ent.bundleKind || (ent.rework ? 'rework' : ent.direction === 'ship' ? 'release' : 'normal'),
        isBoss: it.isBoss,
        screenGlow,
        ambientTint,
        rigAssets,
        drawTrace,
      });
      if (drawTrace) frame.bossSprite = drawTrace.stem ? drawTrace : null;
    }
  }

  return overlayEntities;
}

// ============================================================================
// Studio Nixie Clock Side Table (8 Nixie tubes) by the Boss suite doorway
// ============================================================================

// Prop-local geometry of the eight tubes on the 96 x 84 geometric side table: glass columns, and the 3 x 5 digit cell
// inside each. Drawn procedurally with crisp pixel-art geometry (zero external image asset).
const DIVERGENCE_TUBE_COLS = Object.freeze([[20, 24], [27, 32], [34, 39], [42, 46], [49, 53], [56, 61], [63, 68], [71, 75]]);
const DIVERGENCE_DIGIT_X = Object.freeze([21, 28, 35, 43, 50, 57, 64, 72]);
const DIVERGENCE_DIGIT_Y = 11;
// 3 x 5 pixel numerals, one 3-bit row per line (a Nixie decimal point sits at the foot of its tube)
const DIVERGENCE_GLYPHS = Object.freeze({
  0: [7, 5, 5, 5, 7],
  1: [2, 6, 2, 2, 7],
  2: [7, 1, 7, 4, 7],
  3: [7, 1, 7, 1, 7],
  4: [5, 5, 7, 1, 1],
  5: [7, 4, 7, 1, 7],
  6: [7, 4, 7, 5, 7],
  7: [7, 1, 1, 1, 1],
  8: [7, 5, 7, 5, 7],
  9: [7, 5, 7, 1, 7],
  '.': [0, 0, 0, 0, 2],
});
const DIVERGENCE_READING_RE = /^\d\.\d{6}$/;

// The side table and its 8-tube Nixie clock. `ui.divergenceMeter` carries the live reading ({ mode, reading, still }):
// the local time as 0.HHMMSS or the last calibrated signal reading. Drawn cleanly with original pixel geometry.
function drawDivergenceMeterTable(ctx, rect, isDark, ui, tick, _assets, frame = null) {
  const key = isDark ? 'nixie_clock_night' : 'nixie_clock_day';
  const drawn = typeof ctx.fillRect === 'function';
  const meter = ui && ui.divergenceMeter && typeof ui.divergenceMeter === 'object' ? ui.divergenceMeter : null;
  const reading = meter && DIVERGENCE_READING_RE.test(String(meter.reading || '')) ? String(meter.reading) : '';
  const breath = meter && meter.still ? 1 : 0.84 + 0.16 * Math.sin(tick * 0.05);
  const hovered = Boolean(ui && ui.hoverDivergenceMeter);

  if (drawn) {
    const x = rect.x;
    const y = rect.y;
    const w = rect.w;
    const h = rect.h;
    // Ground contact shadow under the side table
    ctx.fillStyle = isDark ? 'rgba(6, 10, 20, 0.45)' : 'rgba(15, 23, 42, 0.22)';
    ctx.fillRect(x + 8, y + h - 8, w - 16, 7);
    // Four walnut legs & lower shelf
    const legCol = isDark ? '#3a291f' : '#6e4c36';
    const woodTop = isDark ? '#694934' : '#a97955';
    const woodEdge = isDark ? '#4a3324' : '#7f583d';
    ctx.fillStyle = legCol;
    ctx.fillRect(x + 12, y + 40, 5, h - 46);
    ctx.fillRect(x + w - 17, y + 40, 5, h - 46);
    ctx.fillRect(x + 18, y + 54, 4, h - 62);
    ctx.fillRect(x + w - 22, y + 54, 4, h - 62);
    ctx.fillStyle = woodEdge;
    ctx.fillRect(x + 15, y + 60, w - 30, 5);
    // Side-table top surface + front apron
    ctx.fillStyle = woodTop;
    ctx.fillRect(x + 8, y + 26, w - 16, 14);
    ctx.fillStyle = woodEdge;
    ctx.fillRect(x + 8, y + 40, w - 16, 6);
    drawStrokeBox(ctx, x + 8, y + 26, w - 16, 20, INK_DARK, 1);
    // Nixie instrument chassis & brass deck
    ctx.fillStyle = isDark ? '#1e2124' : '#32363c';
    ctx.fillRect(x + 15, y + 21, w - 30, 12);
    ctx.fillStyle = isDark ? '#704921' : '#8f5e2c';
    ctx.fillRect(x + 17, y + 19, w - 34, 4);
    drawStrokeBox(ctx, x + 15, y + 19, w - 30, 14, INK_DARK, 1);
    // Eight smoked-glass Nixie tubes
    for (let i = 0; i < DIVERGENCE_TUBE_COLS.length; i += 1) {
      const col = DIVERGENCE_TUBE_COLS[i];
      const tw = col[1] - col[0] + 1;
      ctx.fillStyle = isDark ? '#4a3126' : '#5e4538';
      ctx.fillRect(x + col[0], y + 8, tw, 11);
      ctx.fillStyle = isDark ? 'rgba(255, 224, 181, 0.16)' : 'rgba(255, 240, 220, 0.22)';
      ctx.fillRect(x + col[0], y + 8, 1, 10);
    }
    // Soft halo around the tube row and its bounce on the tabletop
    drawRadialGlow(ctx, x + 48, y + 13, 30, rgbaHex('#ff7418', (isDark ? 0.26 : 0.1) * breath));
    drawRadialGlow(ctx, x + 48, y + 25, 22, rgbaHex('#ffc072', (isDark ? 0.14 : 0.05) * breath));
    if (reading && frame && frame.tier === 'detail') {
      for (let i = 0; i < DIVERGENCE_TUBE_COLS.length; i += 1) {
        const col = DIVERGENCE_TUBE_COLS[i];
        const glyph = DIVERGENCE_GLYPHS[reading[i]];
        ctx.fillStyle = isDark ? '#6a4332' : '#75543e';
        ctx.fillRect(x + col[0], y + DIVERGENCE_DIGIT_Y - 1, col[1] - col[0] + 1, 7);
        ctx.fillStyle = rgbaHex('#ff7418', (isDark ? 0.5 : 0.36) * breath);
        ctx.fillRect(x + col[0], y + DIVERGENCE_DIGIT_Y - 1, col[1] - col[0] + 1, 7);
        ctx.fillStyle = isDark ? '#ffd9a0' : '#ffc072';
        for (let row = 0; row < 5; row += 1) {
          for (let bit = 0; bit < 3; bit += 1) {
            if (glyph[row] & (4 >> bit)) ctx.fillRect(x + DIVERGENCE_DIGIT_X[i] + bit, y + DIVERGENCE_DIGIT_Y + row, 1, 1);
          }
        }
      }
    }
  }

  if (hovered) {
    // Thin warm frame and a small tag: the meter opens on click, or with E from the floor in front of it
    drawStrokeBox(ctx, rect.x - 2, rect.y - 2, rect.w + 4, rect.h + 4, '#704126', 1);
    drawStrokeBox(ctx, rect.x - 1, rect.y - 1, rect.w + 2, rect.h + 2, '#ff7418', 1);
    if (frame && frame.tier === 'detail' && typeof ctx.fillText === 'function') {
      const tagW = 86;
      const tagX = rect.x + (rect.w - tagW) * 0.5;
      const tagY = rect.y - 18;
      ctx.fillStyle = '#070807';
      ctx.fillRect(tagX, tagY, tagW, 13);
      drawStrokeBox(ctx, tagX, tagY, tagW, 13, '#ff7418', 1);
      ctx.font = '700 8px "PingFang TC", "Noto Sans TC", ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffc072';
      ctx.fillText(tr('office.render.dm_tag'), tagX + tagW * 0.5, tagY + 7);
    }
  }
  if (frame) {
    frame.divergenceMeter = {
      key, drawn, hovered, reading, mode: meter ? String(meter.mode || '') : '', x: rect.x, y: rect.y, w: rect.w, h: rect.h,
    };
  }
}

// ============================================================================
// Hand-Drawn 2.5D Architectural Automatic Tempered Glass Sliding Doors (5 Doorways)
// ============================================================================

function fillQuadSafe(ctx, pts, fillStyle) {
  if (typeof ctx.beginPath !== 'function' || typeof ctx.moveTo !== 'function' || typeof ctx.lineTo !== 'function') return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  if (typeof ctx.closePath === 'function') ctx.closePath();
  ctx.fillStyle = fillStyle;
  if (typeof ctx.fill === 'function') ctx.fill();
}

function strokeQuadSafe(ctx, pts, strokeStyle, lineWidth = 1.5) {
  if (typeof ctx.beginPath !== 'function' || typeof ctx.moveTo !== 'function' || typeof ctx.lineTo !== 'function') return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
  if (typeof ctx.closePath === 'function') ctx.closePath();
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  if (typeof ctx.stroke === 'function') ctx.stroke();
}

function drawBrushedSteelHandle(ctx, x, y, w, h, isDark, isRightLeaf) {
  // Soft cast shadow on tempered glass behind the brushed stainless handle
  drawRoundedBox(
    ctx,
    x + (isRightLeaf ? 1.8 : 2.2),
    y + 2.2,
    w,
    h,
    2.2,
    isDark ? 'rgba(10, 16, 26, 0.30)' : 'rgba(20, 28, 40, 0.22)',
  );

  // Upper & lower cylindrical mounting standoffs
  const mountCol = isDark ? '#3a4554' : '#526072';
  const inkCol = isDark ? '#141a22' : '#1f2833';
  const mountX = isRightLeaf ? x - 1.5 : x + w - 1.5;
  drawRoundedBox(ctx, mountX, y + 6, 3.0, 4.0, 1.0, mountCol, inkCol, 0.9);
  drawRoundedBox(ctx, mountX, y + h - 10, 3.0, 4.0, 1.0, mountCol, inkCol, 0.9);

  // Main brushed dark-steel vertical pull handle bar with metallic sheen + crisp dark ink outline
  let barFill = isDark ? '#6f7e90' : '#7b8a9c';
  if (typeof ctx.createLinearGradient === 'function') {
    const grad = ctx.createLinearGradient(x, y, x + w, y);
    if (isDark) {
      grad.addColorStop(0, '#465261');
      grad.addColorStop(0.38, '#a6b4c4');
      grad.addColorStop(0.68, '#667486');
      grad.addColorStop(1, '#36404d');
    } else {
      grad.addColorStop(0, '#5a6878');
      grad.addColorStop(0.38, '#ced8e3');
      grad.addColorStop(0.68, '#7a899b');
      grad.addColorStop(1, '#485464');
    }
    barFill = grad;
  }
  drawRoundedBox(ctx, x, y, w, h, 2.2, barFill, inkCol, 1.25);

  // Fine vertical specular highlight thread along brushed cylinder
  ctx.fillStyle = isDark ? 'rgba(226, 236, 248, 0.36)' : 'rgba(255, 255, 255, 0.52)';
  ctx.fillRect(x + 1.4, y + 2.5, 1.1, Math.max(4, h - 5));
}

function drawFramelessGlassDoor(ctx, door, openFrac, isDark, view) {
  const open = Math.max(0, Math.min(1, Number(openFrac) || 0));
  const isOpening = open > 0.08;
  const inkCol = isDark ? '#1a222c' : '#242e3b';
  const edgeBevelCol = isDark ? 'rgba(208, 232, 248, 0.42)' : 'rgba(232, 245, 255, 0.56)';
  const sheenWideCol = isDark ? 'rgba(226, 242, 255, 0.12)' : 'rgba(255, 255, 255, 0.20)';
  const sheenThinCol = isDark ? 'rgba(236, 248, 255, 0.17)' : 'rgba(255, 255, 255, 0.28)';
  const railBody = isDark ? '#252e3a' : '#35404e';
  const railTopHi = isDark ? 'rgba(148, 166, 188, 0.48)' : 'rgba(203, 214, 226, 0.65)';
  const railInk = isDark ? '#0f141c' : '#1b232e';

  safeSave(ctx);
  if (door.orientation === 'horizontal') {
    const w = door.xMax - door.xMin;
    const topY = Number.isFinite(door.topY) ? door.topY : (door.y - (door.h || 268));
    const botY = door.y;
    const h = Math.max(40, botY - topY);
    if (!rectsIntersect(door.xMin - 24, topY - 14, w + 48, h + 24, view.x, view.y, view.w, view.h)) {
      safeRestore(ctx);
      return;
    }

    const midX = (door.xMin + door.xMax) * 0.5;
    const leafW = w * 0.5;
    const slidePx = open * (leafW * 0.94);

    // 1. Subtle recessed doorway threshold shadow strip on floor
    ctx.fillStyle = isDark ? 'rgba(12, 16, 22, 0.24)' : 'rgba(24, 30, 38, 0.16)';
    ctx.fillRect(door.xMin, botY - 3, w, 4);

    // 2. Strictly clip sliding tempered glass leaves to exact doorway opening so they retract
    //    flush behind adjacent fixed glass walls without ever protruding onto furniture/walls!
    safeSave(ctx);
    if (typeof ctx.clip === 'function' && typeof ctx.beginPath === 'function') {
      ctx.beginPath();
      ctx.rect(door.xMin, topY + 2, w, h - 2);
      ctx.clip();
    }

    let glassFill = isDark ? 'rgba(148, 186, 212, 0.14)' : 'rgba(174, 214, 238, 0.17)';
    if (typeof ctx.createLinearGradient === 'function') {
      const g = ctx.createLinearGradient(0, topY, 0, botY);
      if (isDark) {
        g.addColorStop(0, 'rgba(136, 174, 200, 0.20)');
        g.addColorStop(0.28, 'rgba(166, 202, 226, 0.11)');
        g.addColorStop(0.75, 'rgba(154, 192, 218, 0.12)');
        g.addColorStop(1, 'rgba(126, 164, 190, 0.21)');
      } else {
        g.addColorStop(0, 'rgba(160, 202, 228, 0.22)');
        g.addColorStop(0.28, 'rgba(206, 232, 248, 0.11)');
        g.addColorStop(0.75, 'rgba(190, 222, 242, 0.13)');
        g.addColorStop(1, 'rgba(148, 190, 218, 0.22)');
      }
      glassFill = g;
    }

    const leaves = [
      { lx: door.xMin - slidePx, isRight: false },
      { lx: midX + slidePx, isRight: true },
    ];
    const shoeH = 8;
    const shoeY = botY - shoeH - 4;
    const handleH = 44;
    const handleW = 5.2;
    const handleY = Math.round(topY + h * 0.56);

    for (let li = 0; li < leaves.length; li += 1) {
      const { lx, isRight } = leaves[li];
      const ly = topY + 3;
      const lh = shoeY - ly;

      // Tempered glass body
      ctx.fillStyle = glassFill;
      ctx.fillRect(lx, ly, leafW, lh);

      // Hand-drawn diagonal architectural glass sheen bands (matching fixed glass panels)
      safeSave(ctx);
      if (typeof ctx.clip === 'function' && typeof ctx.beginPath === 'function') {
        ctx.beginPath();
        ctx.rect(lx + 1, ly + 1, leafW - 2, lh - 2);
        ctx.clip();
      }
      fillQuadSafe(ctx, [
        [lx + leafW * 0.18, ly],
        [lx + leafW * 0.56, ly],
        [lx - leafW * 0.10, ly + lh * 0.62],
        [lx - leafW * 0.48, ly + lh * 0.62],
      ], sheenWideCol);
      fillQuadSafe(ctx, [
        [lx + leafW * 0.72, ly + lh * 0.12],
        [lx + leafW * 0.90, ly + lh * 0.12],
        [lx + leafW * 0.16, ly + lh * 0.86],
        [lx - leafW * 0.02, ly + lh * 0.86],
      ], sheenThinCol);
      safeRestore(ctx);

      // Thick tempered glass inner bevel highlight along meeting vertical edge & top transom
      const seamX = isRight ? lx + 1.5 : lx + leafW - 3.0;
      ctx.fillStyle = edgeBevelCol;
      ctx.fillRect(seamX, ly + 1, 1.6, lh - 2);
      ctx.fillStyle = isDark ? 'rgba(186, 218, 240, 0.16)' : 'rgba(255, 255, 255, 0.26)';
      ctx.fillRect(lx + 1, ly + 1, leafW - 2, 2);

      // Brushed aluminum bottom door channel / shoe aligning with adjacent fixed glass wall curb
      let shoeFill = isDark ? '#78808a' : '#9aa3ad';
      if (typeof ctx.createLinearGradient === 'function') {
        const sg = ctx.createLinearGradient(0, shoeY, 0, shoeY + shoeH);
        if (isDark) {
          sg.addColorStop(0, '#9098a3');
          sg.addColorStop(0.55, '#767e89');
          sg.addColorStop(1, '#58606a');
        } else {
          sg.addColorStop(0, '#bac2cb');
          sg.addColorStop(0.55, '#9ea7b1');
          sg.addColorStop(1, '#7e8791');
        }
        shoeFill = sg;
      }
      ctx.fillStyle = shoeFill;
      ctx.fillRect(lx, shoeY, leafW, shoeH);
      drawLineSafe(ctx, lx, shoeY, lx + leafW, shoeY, inkCol, 1.2);

      // Subtle warm threshold under-bounce directly below sliding door shoe
      ctx.fillStyle = isDark ? 'rgba(218, 198, 162, 0.24)' : 'rgba(232, 220, 200, 0.22)';
      ctx.fillRect(lx + 1, shoeY + shoeH + 0.5, leafW - 2, 2.5);

      // Hand-drawn dark charcoal ink outer frame around full glass leaf
      drawStrokeBox(ctx, lx, ly, leafW, (shoeY + shoeH) - ly, inkCol, 1.5);

      // Realistic 3D brushed stainless/dark-steel vertical pull handle
      const handleX = isRight ? lx + 8.5 : lx + leafW - 8.5 - handleW;
      drawBrushedSteelHandle(ctx, handleX, handleY, handleW, handleH, isDark, isRight);
    }
    safeRestore(ctx);

    // 3. Slim matte dark-charcoal aluminum automatic sliding header track seamlessly aligned with top glass rail
    const railY = topY - 4;
    const railH = 8;
    drawRoundedBox(ctx, door.xMin - 2, railY, w + 4, railH, 1.5, railBody, railInk, 1.3);
    ctx.fillStyle = railTopHi;
    ctx.fillRect(door.xMin, railY + 1.2, w, 1.3);

    // Low-profile matte dark motion sensor bar (NO bright blue dot!)
    const sensW = 24;
    const sensH = 4.5;
    const sensX = midX - sensW * 0.5;
    const sensY = railY + railH - 1.5;
    drawRoundedBox(ctx, sensX, sensY, sensW, sensH, 1.5, isDark ? '#141a24' : '#222b37', railInk, 1.0);
    // Ultra-subtle micro-slit status lens (muted dark slate when closed, gentle sage tint when actively gliding)
    ctx.fillStyle = isOpening
      ? (isDark ? 'rgba(52, 211, 153, 0.75)' : 'rgba(16, 185, 129, 0.72)')
      : (isDark ? 'rgba(100, 116, 139, 0.45)' : 'rgba(100, 116, 139, 0.38)');
    ctx.fillRect(midX - 3, sensY + 1.5, 6, 1.4);
  } else {
    // Vertical 2.5D perspective SRE west sliding glass double-door following doorway line
    // Floor threshold: (xTop, yMin) -> (xBot, yMax), rising wallH upward cleanly in 2.5D!
    const y0 = door.yMin;
    const y1 = door.yMax;
    const x0 = Number.isFinite(door.xTop) ? door.xTop : (door.x - 4);
    const x1 = Number.isFinite(door.xBot) ? door.xBot : (door.x + 16);
    const wallH = Number.isFinite(door.wallH) ? door.wallH : 134;
    const spanY = y1 - y0;
    if (!rectsIntersect(Math.min(x0, x1) - 24, y0 - wallH - 20, Math.abs(x1 - x0) + 48, spanY + wallH + 40, view.x, view.y, view.w, view.h)) {
      safeRestore(ctx);
      return;
    }

    const lerpPt = (t, liftY = 0) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t - liftY];
    const openShift = open * 0.46;

    // 1. Subtle floor track line along SRE west doorway threshold
    drawLineSafe(ctx, x0, y0, x1, y1, isDark ? 'rgba(16, 24, 34, 0.55)' : 'rgba(30, 42, 56, 0.42)', 2.4);

    // 2. Clip sliding leaves strictly inside the 2.5D doorway parallelogram
    safeSave(ctx);
    if (typeof ctx.clip === 'function' && typeof ctx.beginPath === 'function' && typeof ctx.moveTo === 'function') {
      const c0 = lerpPt(0, wallH);
      const c1 = lerpPt(1, wallH);
      const c2 = lerpPt(1, 0);
      const c3 = lerpPt(0, 0);
      ctx.beginPath();
      ctx.moveTo(c0[0] - 1, c0[1]);
      ctx.lineTo(c1[0] + 1, c1[1]);
      ctx.lineTo(c2[0] + 1, c2[1]);
      ctx.lineTo(c3[0] - 1, c3[1]);
      if (typeof ctx.closePath === 'function') ctx.closePath();
      ctx.clip();
    }

    const glassFill = isDark ? 'rgba(148, 198, 224, 0.17)' : 'rgba(170, 214, 238, 0.20)';
    const shoeFill = isDark ? '#707b88' : '#929da8';
    const leaves = [
      { t0: 0 - openShift, t1: 0.495 - openShift, isSouth: false },
      { t0: 0.505 + openShift, t1: 1 + openShift, isSouth: true },
    ];
    for (let li = 0; li < leaves.length; li += 1) {
      const { t0, t1, isSouth } = leaves[li];
      const topA = lerpPt(t0, wallH - 2);
      const topB = lerpPt(t1, wallH - 2);
      const botB = lerpPt(t1, 6);
      const botA = lerpPt(t0, 6);
      const flrB = lerpPt(t1, 0);
      const flrA = lerpPt(t0, 0);

      // Tempered glass parallelogram leaf
      fillQuadSafe(ctx, [topA, topB, botB, botA], glassFill);

      // Diagonal hand-drawn reflection stripe across glass leaf
      const midT0 = t0 + (t1 - t0) * 0.22;
      const midT1 = t0 + (t1 - t0) * 0.58;
      fillQuadSafe(ctx, [
        lerpPt(midT0, wallH - 4),
        lerpPt(midT1, wallH - 4),
        lerpPt(midT1 - 0.16, 12),
        lerpPt(midT0 - 0.16, 12),
      ], sheenWideCol);

      // Brushed aluminum bottom rail shoe
      fillQuadSafe(ctx, [botA, botB, flrB, flrA], shoeFill);
      drawLineSafe(ctx, botA[0], botA[1], botB[0], botB[1], inkCol, 1.1);

      // Meeting edge glass bevel highlight
      const edgeT = isSouth ? t0 + 0.015 : t1 - 0.015;
      const eTop = lerpPt(edgeT, wallH - 4);
      const eBot = lerpPt(edgeT, 7);
      drawLineSafe(ctx, eTop[0], eTop[1], eBot[0], eBot[1], edgeBevelCol, 1.5);

      // Hand-drawn dark charcoal outer ink frame
      strokeQuadSafe(ctx, [topA, topB, flrB, flrA], inkCol, 1.5);

      // Brushed dark-steel vertical pull handle near meeting edge
      const hT = isSouth ? t0 + 0.11 : t1 - 0.11;
      const hBot = lerpPt(hT, 44);
      drawBrushedSteelHandle(ctx, hBot[0] - 2.2, hBot[1] - 32, 4.4, 32, isDark, isSouth);
    }
    safeRestore(ctx);

    // 3. Slim matte dark-charcoal aluminum perspective top header rail + low-profile sensor bar
    const rA = lerpPt(0, wallH + 4);
    const rB = lerpPt(1, wallH + 4);
    const rC = lerpPt(1, wallH - 3);
    const rD = lerpPt(0, wallH - 3);
    fillQuadSafe(ctx, [rA, rB, rC, rD], railBody);
    strokeQuadSafe(ctx, [rA, rB, rC, rD], railInk, 1.3);
    drawLineSafe(ctx, rA[0], rA[1] + 1.2, rB[0], rB[1] + 1.2, railTopHi, 1.1);

    // Low-profile matte dark sensor bar centered on header rail (NO bright blue dot!)
    const sA = lerpPt(0.42, wallH + 1);
    const sB = lerpPt(0.58, wallH + 1);
    const sC = lerpPt(0.58, wallH - 5);
    const sD = lerpPt(0.42, wallH - 5);
    fillQuadSafe(ctx, [sA, sB, sC, sD], isDark ? '#141a24' : '#222b37');
    strokeQuadSafe(ctx, [sA, sB, sC, sD], railInk, 0.95);
    const iA = lerpPt(0.47, wallH - 1.8);
    const iB = lerpPt(0.53, wallH - 1.8);
    drawLineSafe(
      ctx,
      iA[0],
      iA[1],
      iB[0],
      iB[1],
      isOpening ? 'rgba(52, 211, 153, 0.78)' : 'rgba(100, 116, 139, 0.45)',
      1.5,
    );
  }
  safeRestore(ctx);
}

// ============================================================================
// Pass 4: Rooftop Signboard, Desk Digital Counters & HUD
// ============================================================================

function drawLoungeCinemaTv(ctx, fplan, palette, simState, ui, tick, view) {
  const rect = fplan.loungeTvRect || fplan.dioramaMeta?.loungeTvRect || LOUNGE_TV_RECT;
  if (!rectsIntersect(rect.x - 24, rect.y - 16, rect.w + 48, rect.h + 48, view.x, view.y, view.w, view.h)) return;

  const isDark = palette.id === 'dark';
  const loungeTv = resolveLoungeTvState(ui, simState);
  const isHovered = Boolean(ui && ui.hoverLoungeTv);
  const cx = rect.x + rect.w * 0.5;
  const sx = rect.x;
  const sy = rect.y;
  const sw = rect.w;
  const sh = rect.h;

  safeSave(ctx);

  // Subtle downward OLED ambient bounce onto rug & charcoal sofa (no boxy hover outline)
  const haloAlpha = loungeTv.enabled ? (isDark ? 0.22 : 0.09) : (isDark ? 0.16 : 0.07);
  drawRadialGlow(ctx, cx, sy + sh + 20, 128, `rgba(56, 189, 248, ${haloAlpha.toFixed(3)})`);

  if (loungeTv.enabled) {
    // Active YouTube mode: clean dark obsidian cavity seamlessly behind the exact 256 x 144 YouTube iframe
    ctx.fillStyle = '#070b13';
    ctx.fillRect(sx, sy, sw, sh);
    if (typeof ctx.fillText === 'function') {
      ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.58)';
      ctx.fillText('YOUTUBE CINEMA LIVE', cx, sy + sh * 0.5);
    }
  } else {
    // Cozy Lo-Fi Cinema Standby Visualizer strictly clipped inside 256 x 144 screen (zero external requests!)
    safeSave(ctx);
    clipRectSafe(ctx, sx, sy, sw, sh);

    ctx.fillStyle = '#0b1224';
    ctx.fillRect(sx, sy, sw, sh);
    ctx.fillStyle = '#131d3b';
    ctx.fillRect(sx, sy + Math.round(sh * 0.24), sw, Math.round(sh * 0.36));
    ctx.fillStyle = '#201c42';
    ctx.fillRect(sx, sy + Math.round(sh * 0.56), sw, Math.round(sh * 0.44));

    const horizonY = sy + Math.round(sh * 0.66);
    drawRadialGlow(ctx, cx, horizonY - 6, 64, 'rgba(245, 158, 11, 0.24)');
    drawCircleSafe(ctx, cx, horizonY - 8, 20, 'rgba(251, 146, 60, 0.24)');
    drawCircleSafe(ctx, cx, horizonY - 8, 13, 'rgba(253, 224, 71, 0.22)');

    drawLineSafe(ctx, sx, horizonY, sx + sw, horizonY, 'rgba(56, 189, 248, 0.48)', 1.0);
    for (let gy = 1; gy <= 3; gy += 1) {
      const ly = horizonY + gy * gy * 4.5;
      if (ly < sy + sh) {
        drawLineSafe(ctx, sx, ly, sx + sw, ly, 'rgba(129, 140, 248, 0.25)', 0.8);
      }
    }
    const gridScroll = ((tick * 0.24) % 18) - 9;
    for (let gx = -5; gx <= 5; gx += 1) {
      const topX = cx + gx * 18 + gridScroll * 0.35;
      const botX = cx + gx * 40 + gridScroll;
      drawLineSafe(ctx, topX, horizonY, botX, sy + sh, 'rgba(56, 189, 248, 0.20)', 0.8);
    }

    // Smooth animated 20-bar Cozy Lo-Fi audio spectrum visualizer
    const barCount = 20;
    const barGap = 3;
    const barW = 7;
    const totalBarsW = barCount * barW + (barCount - 1) * barGap;
    const startBx = cx - totalBarsW * 0.5;
    const eqPalette = ['#38bdf8', '#60a5fa', '#818cf8', '#a78bfa', '#34d399', '#fbbf24'];
    for (let b = 0; b < barCount; b += 1) {
      const centerWeight = 1 - Math.abs((b - (barCount - 1) * 0.5) / (barCount * 0.55));
      const wave = 0.35 + 0.65 * Math.abs(Math.sin(tick * 0.085 + b * 0.52) * Math.cos(tick * 0.04 + b * 0.27));
      const bh = Math.max(5, Math.round((10 + centerWeight * 32) * wave));
      const bx = startBx + b * (barW + barGap);
      const by = horizonY - bh - 1;
      ctx.fillStyle = eqPalette[b % eqPalette.length];
      ctx.fillRect(bx, by, barW, bh);
      ctx.fillStyle = 'rgba(248, 250, 252, 0.85)';
      ctx.fillRect(bx, by - 1.8, barW, 1.4);
    }

    const scanY = sy + ((tick * 0.6) % sh);
    ctx.fillStyle = 'rgba(186, 230, 253, 0.09)';
    ctx.fillRect(sx, scanY, sw, 3.5);

    // Top live stats bar
    ctx.fillStyle = 'rgba(7, 11, 22, 0.74)';
    ctx.fillRect(sx, sy, sw, 18);
    drawCircleSafe(ctx, sx + 10, sy + 9, 2.8, '#34d399');
    if (typeof ctx.fillText === 'function') {
      let activeTotal = 0;
      let queuedTotal = 0;
      const metricsMap = simState && simState.roomMetrics && typeof simState.roomMetrics === 'object'
        ? simState.roomMetrics
        : null;
      if (metricsMap) {
        for (const r of fplan.rooms) {
          if (r.kind === 'boss' || r.kind === 'lounge') continue;
          const m = metricsMap[r.id];
          if (!m) continue;
          activeTotal += Math.max(0, Number(m.activeCount ?? m.active ?? 0) || 0);
          queuedTotal += Math.max(0, Number(m.queuedCount ?? m.queued ?? 0) || 0);
        }
      }
      ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(tr('office.render.lofi_bar', { active: activeTotal, queued: queuedTotal }), sx + 18, sy + 9.2);

      // Bottom CTA pill
      const ctaText = tr('office.render.lofi_cta');
      ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      const pillW = typeof ctx.measureText === 'function'
        ? Math.min(sw - 16, Math.max(146, ctx.measureText(ctaText).width + 20))
        : 168;
      const pillH = 20;
      const pillX = Math.round(cx - pillW * 0.5);
      const pillY = sy + sh - pillH - 8;
      drawRoundedBox(
        ctx,
        pillX,
        pillY,
        pillW,
        pillH,
        5,
        isHovered ? 'rgba(14, 116, 144, 0.92)' : 'rgba(9, 15, 28, 0.88)',
        isHovered ? '#7dd3fc' : 'rgba(56, 189, 248, 0.72)',
        1.1,
      );
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(ctaText, cx, pillY + pillH * 0.5 + 0.4);
    }

    safeRestore(ctx);
  }

  // Tiny status LED on lower-right corner of TV frame
  const ledX = sx + sw - 10;
  const ledY = sy + sh + 4;
  if (loungeTv.enabled) {
    drawCircleSafe(ctx, ledX, ledY, 2.0, '#34d399');
  } else {
    const amberPulse = 0.45 + 0.45 * (0.5 + 0.5 * Math.sin(tick * 0.08));
    drawCircleSafe(ctx, ledX, ledY, 1.8, `rgba(251, 191, 36, ${amberPulse.toFixed(3)})`);
  }

  safeRestore(ctx);
}

function drawCompanySignboard(ctx, fplan, palette, tick, companySign, ui, view) {
  const rect = fplan.signboardRect || fplan.dioramaMeta?.signboardRect || SIGNBOARD_RECT;
  if (!rectsIntersect(rect.x - 40, rect.y - 16, rect.w + 80, rect.h + 56, view.x, view.y, view.w, view.h)) return;

  const { name, subtitle, color, style } = companySign;
  const isDark = palette.id === 'dark';
  const isHovered = Boolean(ui && ui.hoverCompanySign);
  const cx = rect.x + rect.w * 0.5;
  const cy = rect.y + rect.h * 0.5;

  safeSave(ctx);

  // Ambient glow spilling softly over the penthouse skyline parapet
  const glowAlpha = style === 'neon'
    ? (isDark ? 0.34 : 0.16)
    : style === 'holo'
      ? (isDark ? 0.28 : 0.14)
      : (isDark ? 0.14 : 0.08);
  drawRadialGlow(ctx, cx, rect.y + rect.h, 110, rgbaHex(color, glowAlpha));
  drawRadialGlow(ctx, rect.x + rect.w * 0.22, cy + 4, 72, rgbaHex(color, glowAlpha * 0.72));
  drawRadialGlow(ctx, rect.x + rect.w * 0.78, cy + 4, 72, rgbaHex(color, glowAlpha * 0.72));

  // Twin steel architectural rooftop mounting brackets anchored to the penthouse parapet
  const strutFill = isDark ? '#212a3a' : '#3d495b';
  const strutEdge = isDark ? '#4a5a75' : '#64748b';
  const leftStrutX = rect.x + 56;
  const rightStrutX = rect.x + rect.w - 72;
  for (const sx of [leftStrutX, rightStrutX]) {
    drawRoundedBox(ctx, sx, rect.y + rect.h - 2, 16, 12, 1.5, strutFill, strutEdge, 1.0);
    drawRoundedBox(ctx, sx - 5, rect.y + rect.h + 8, 26, 4, 1.2, isDark ? '#18202e' : '#334155', strutEdge, 0.9);
  }

  // Deep rooftop shadow behind signboard chassis
  drawRoundedBox(
    ctx,
    rect.x + 3,
    rect.y + 4,
    rect.w,
    rect.h,
    6,
    isDark ? 'rgba(3, 6, 14, 0.78)' : 'rgba(18, 24, 34, 0.36)',
  );

  const outerFill = isDark ? '#1a2334' : '#2e394c';
  const outerBorder = isHovered
    ? '#f5be4f'
    : style === 'metallic'
      ? (isDark ? '#94a3b8' : '#cbd5e1')
      : rgbaHex(color, isDark ? 0.85 : 0.75);
  drawRoundedBox(ctx, rect.x, rect.y, rect.w, rect.h, 6, outerFill, outerBorder, isHovered ? 2.0 : 1.4);

  // Inner faceplate
  const ix = rect.x + 5;
  const iy = rect.y + 5;
  const iw = rect.w - 10;
  const ih = rect.h - 10;
  let innerFill = isDark ? '#09101f' : '#111a2c';
  let innerBorder = color;
  let titleColor = '#f8fafc';
  let subColor = rgbaHex(color, 0.94);

  if (style === 'metallic') {
    innerFill = isDark ? '#243043' : '#3a485e';
    innerBorder = isDark ? '#cbd5e1' : '#e2e8f0';
    titleColor = '#f5e7c8';
    subColor = '#cbd5e1';
  } else if (style === 'holo') {
    innerFill = isDark ? '#0c1a2e' : '#14263f';
    innerBorder = rgbaHex(color, 0.92);
    titleColor = '#e0f2fe';
    subColor = rgbaHex(color, 0.95);
  }
  drawRoundedBox(ctx, ix, iy, iw, ih, 4, innerFill, innerBorder, style === 'neon' ? 1.6 : 1.1);

  if (style === 'metallic') {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(ix + 2, iy + 2, iw - 4, Math.round(ih * 0.42));
    ctx.fillStyle = rgbaHex(color, 0.85);
    ctx.fillRect(ix + 4, iy + 6, 3, ih - 12);
    ctx.fillRect(ix + iw - 7, iy + 6, 3, ih - 12);
  } else if (style === 'holo') {
    ctx.fillStyle = rgbaHex(color, isDark ? 0.14 : 0.18);
    ctx.fillRect(ix + 1, iy + 1, iw - 2, ih - 2);
    ctx.fillStyle = rgbaHex(color, 0.12);
    for (let sy = iy + 4; sy < iy + ih - 2; sy += 4) {
      ctx.fillRect(ix + 2, sy, iw - 4, 1);
    }
    const scanX = ix + 4 + ((tick * 1.8) % Math.max(20, iw - 24));
    ctx.fillStyle = rgbaHex(color, 0.34);
    ctx.fillRect(scanX, iy + 2, 18, ih - 4);
  } else {
    ctx.fillStyle = rgbaHex(color, 0.24);
    ctx.fillRect(ix + 2, iy + 2, iw - 4, 2);
    ctx.fillRect(ix + 2, iy + ih - 4, iw - 4, 2);
  }

  if (typeof ctx.fillText === 'function') {
    const hasSub = Boolean(subtitle);
    let fontSize = hasSub ? 19 : 22;
    const minFont = hasSub ? 11 : 12;
    const maxTextW = iw - 28;
    if (typeof ctx.measureText === 'function') {
      while (fontSize > minFont) {
        ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        if (ctx.measureText(name).width <= maxTextW) break;
        fontSize -= 1;
      }
    } else {
      ctx.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if ((style === 'neon' || style === 'holo') && 'shadowColor' in ctx) {
      ctx.shadowColor = color;
      ctx.shadowBlur = style === 'neon' ? (isDark ? 10 : 4) : (isDark ? 7 : 3);
    }
    ctx.fillStyle = style === 'neon' ? '#ffffff' : titleColor;
    const titleY = hasSub ? (iy + 14.5) : (cy + 0.5);
    ctx.fillText(name, cx, titleY);
    if ('shadowBlur' in ctx) ctx.shadowBlur = 0;

    if (hasSub) {
      let subSize = 10;
      if (typeof ctx.measureText === 'function') {
        while (subSize > 7.5) {
          ctx.font = `600 ${subSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
          if (ctx.measureText(subtitle).width <= iw - 36) break;
          subSize -= 0.5;
        }
      } else {
        ctx.font = `600 ${subSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      }
      const subY = iy + 31.5;
      const subW = typeof ctx.measureText === 'function' ? ctx.measureText(subtitle).width : 110;
      if (subW + 40 < iw - 20) {
        const lineLen = Math.min(34, Math.floor((iw - 28 - subW) * 0.35));
        const halfGap = subW * 0.5 + 8;
        drawLineSafe(ctx, cx - halfGap - lineLen, subY, cx - halfGap, subY, rgbaHex(color, 0.55), 1.0);
        drawLineSafe(ctx, cx + halfGap, subY, cx + halfGap + lineLen, subY, rgbaHex(color, 0.55), 1.0);
      }
      ctx.fillStyle = subColor;
      ctx.fillText(subtitle, cx, subY);
    }
  }
  safeRestore(ctx);
}

// Compact counter stand on the front edge of each occupied desk (drawn only at zoom >= 0.6; below that the
// screen-space beacons take over): a hard-edged dark slab on a walnut foot.
//   - Primary project desk: project name over three colour-coded counts (active / queued / blocked)
//   - Parallel overflow desk (isPrimary === false): project name + seat number
//   - Empty desk: no stand
function renderDeskCounterStands(ctx, fplan, simState, ui, view) {
  const pods = Array.isArray(fplan.projectPods) ? fplan.projectPods : [];
  if (pods.length === 0) return;

  const hoverId = ui?.hoverRoomId ? String(ui.hoverRoomId) : '';
  const selectedId = ui?.selectedRoomId ? String(ui.selectedRoomId) : '';
  const officePack = ui && ui.officePack ? ui.officePack : null;
  const packAccent = getPackAccentPalette(officePack).accent;
  const canText = typeof ctx.fillText === 'function';

  for (let i = 0; i < pods.length; i += 1) {
    const pod = pods[i];
    if (pod.empty || !pod.roomId) continue;
    const cr = pod.counterRect;
    if (!cr || !rectsIntersect(cr.x - 10, cr.y - 10, cr.w + 20, cr.h + 20, view.x, view.y, view.w, view.h)) continue;

    const m = getRoomMetrics(simState, pod.roomId);
    const isPrimary = pod.isPrimary !== false;
    const pulse = isPrimary ? Math.max(0, Math.min(1, m.counterPulse || 0)) : 0;
    const isSelected = pod.roomId === selectedId;
    const isHover = pod.roomId === hoverId;
    const nameRowH = Math.floor((cr.h - 2) * 0.5);
    const slabH = isPrimary ? cr.h : nameRowH + 3;
    const sx = cr.x;
    const sy = cr.y + (cr.h - slabH);

    // Expanding courier drop-off ring pulse
    if (pulse > 0.02) {
      const expand = Math.round((1 - pulse) * 6);
      drawStrokeBox(
        ctx,
        sx - expand,
        sy - expand,
        cr.w + expand * 2,
        slabH + expand * 2,
        `rgba(52, 211, 153, ${(pulse * 0.92).toFixed(3)})`,
        2,
      );
      drawRadialGlow(ctx, sx + cr.w * 0.5, sy + slabH * 0.5, 36, rgbaHex(packAccent, pulse * 0.26));
    }

    // Walnut foot + hard offset shadow, then the slab
    ctx.fillStyle = 'rgba(20, 12, 6, 0.42)';
    ctx.fillRect(sx + 2, sy + 2, cr.w, slabH + 1);
    ctx.fillStyle = '#6f4526';
    ctx.fillRect(sx + 5, sy + slabH, cr.w - 10, 2);
    ctx.fillStyle = '#141922';
    ctx.fillRect(sx, sy, cr.w, slabH);

    const borderCol = pulse > 0.05
      ? '#34d399'
      : isSelected
        ? '#f5be4f'
        : isHover
          ? '#7dd3fc'
          : (m.blockedCount > 0 ? '#f43f5e' : m.decisionCount > 0 ? '#f59e0b' : '#c9a46a');
    drawStrokeBox(ctx, sx, sy, cr.w, slabH, borderCol, 1);
    ctx.fillStyle = packAccent;
    ctx.fillRect(sx + 1, sy + 1, cr.w - 2, 1);

    if (canText) {
      ctx.font = '700 8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f1f5f9';
      const rawName = String(pod.shortLabel || pod.projectId || '');
      const name = isPrimary ? rawName : `${rawName} #${(pod.seatIndex || 1) + 1}`;
      ctx.fillText(fitTextToWidth(ctx, name, cr.w - 8, 8.5), sx + cr.w * 0.5, sy + 2 + nameRowH * 0.5);
    }
    if (!isPrimary) continue;

    // Three colour-coded count cells: active / queued / blocked
    const cells = [
      { val: m.activeCount, bg: '#10b981', fg: '#052e16' },
      { val: m.queuedCount, bg: '#0ea5e9', fg: '#082f49' },
      { val: m.blockedCount, bg: '#f43f5e', fg: '#fff1f2' },
    ];
    const cellY = sy + 2 + nameRowH;
    const cellH = slabH - nameRowH - 4;
    const cellW = (cr.w - 4 - 2) / 3;
    const digitPx = Math.max(7, Math.min(9, cellH + 0.5));
    for (let c = 0; c < cells.length; c += 1) {
      const cell = cells[c];
      const cx = sx + 2 + c * (cellW + 1);
      ctx.fillStyle = cell.val > 0 ? cell.bg : '#232b38';
      ctx.fillRect(cx, cellY, cellW, cellH);
      if (canText) {
        ctx.font = `700 ${digitPx}px ui-monospace, SFMono-Regular, Menlo, monospace`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = cell.val > 0 ? cell.fg : '#8b98ab';
        ctx.fillText(String(cell.val), cx + cellW * 0.5, cellY + cellH * 0.5 + 0.5);
      }
    }
  }
}

// Dual-seat War Table desk nameplates & active seat console glow (drawn on honey-walnut tabletop front strip,
// strictly inside wood bounds x=351..513 and above glass door handles y=463).
//   - Left plate  (x=356..430): Chief Dispatcher (#f59e0b amber accent, dynamic dispatcherLabel + 受理・分流・派工)
//   - Right plate (x=434..508): Commander        (#38bdf8 cyan accent,  指揮官 + 規劃・切 PR)
function renderWarRoomDeskNameplates(ctx, fplan, palette, simState, ui, tick, view, showText = true) {
  const warRoom = fplan && Array.isArray(fplan.rooms) ? fplan.rooms.find((r) => r.wing === 'top_left') : null;
  if (!warRoom || !warRoom.hasDualSeats) return;
  if (!rectsIntersect(344, 384, 200, 96, view.x, view.y, view.w, view.h)) return;

  const isDark = palette.id === 'dark';
  const agents = Array.isArray(simState?.agents) ? simState.agents : [];
  const dispatcherAgent = agents.find((a) => a && a.homeRoomId === warRoom.id && a.role === 'dispatcher') || null;
  const commanderAgent = agents.find((a) => a && a.homeRoomId === warRoom.id && a.role === 'commander') || null;
  const selectedAgentId = ui?.selectedAgentId ? String(ui.selectedAgentId) : '';
  const hoverAgentId = ui?.hoverAgentId ? String(ui.hoverAgentId) : '';
  const canText = showText && typeof ctx.fillText === 'function';

  const dispActive = Boolean(
    dispatcherAgent && (dispatcherAgent.pose === 'sit_type' || dispatcherAgent.activity === 'working'),
  );
  const cmdActive = Boolean(
    commanderAgent && (commanderAgent.pose === 'sit_type' || commanderAgent.activity === 'working'),
  );

  // Subtle tabletop console work glow ONLY when the corresponding seat is actively working from real signals!
  const pulse = 0.78 + 0.22 * Math.sin(tick * 0.1);
  if (dispActive) {
    drawRadialGlow(
      ctx,
      414,
      414,
      isDark ? 68 : 42,
      rgbaHex('#f59e0b', (isDark ? 0.44 : 0.20) * pulse),
    );
    drawRadialGlow(
      ctx,
      424,
      392,
      isDark ? 36 : 22,
      rgbaHex('#fbbf24', (isDark ? 0.30 : 0.14) * pulse),
    );
  }
  if (cmdActive) {
    drawRadialGlow(
      ctx,
      496,
      414,
      isDark ? 56 : 36,
      rgbaHex('#38bdf8', (isDark ? 0.32 : 0.15) * pulse),
    );
  }

  if (!showText) return;

  const defaultDisp = tr('office.dispatcher_default');
  const rawDisp = String(dispatcherAgent?.label || simState?.dispatcherLabel || '').trim();
  const dispLabel = (!rawDisp || rawDisp === '總指揮' || rawDisp === 'Chief Dispatcher') ? defaultDisp : rawDisp;

  const plates = [
    {
      x: 356,
      y: 430,
      w: 78,
      h: 25,
      accent: '#f59e0b',
      subColor: dispActive ? '#fde68a' : '#cbd5e1',
      title: dispLabel,
      subtitle: tr('office.dispatcher_sub'),
      active: dispActive,
      selected: Boolean(dispatcherAgent && selectedAgentId && selectedAgentId === dispatcherAgent.id),
      hovered: Boolean(dispatcherAgent && hoverAgentId && hoverAgentId === dispatcherAgent.id),
    },
    {
      x: 438,
      y: 430,
      w: 78,
      h: 25,
      accent: '#38bdf8',
      subColor: cmdActive ? '#bae6fd' : '#cbd5e1',
      title: tr('office.commander_default'),
      subtitle: tr('office.commander_sub'),
      active: cmdActive,
      selected: Boolean(commanderAgent && selectedAgentId && selectedAgentId === commanderAgent.id),
      hovered: Boolean(commanderAgent && hoverAgentId && hoverAgentId === commanderAgent.id),
    },
  ];

  for (let i = 0; i < plates.length; i += 1) {
    const p = plates[i];
    // Cast shadow + walnut stand foot + crisp obsidian plate
    ctx.fillStyle = 'rgba(20, 12, 6, 0.42)';
    ctx.fillRect(p.x + 1.5, p.y + 1.5, p.w, p.h + 1);
    ctx.fillStyle = '#6f4526';
    ctx.fillRect(p.x + 5, p.y + p.h, p.w - 10, 2);
    ctx.fillStyle = p.active ? '#1a202c' : '#141922';
    ctx.fillRect(p.x, p.y, p.w, p.h);

    const borderCol = p.selected
      ? '#fde047'
      : p.hovered
        ? '#7dd3fc'
        : p.active
          ? p.accent
          : rgbaHex(p.accent, 0.65);
    drawStrokeBox(ctx, p.x, p.y, p.w, p.h, borderCol, p.selected ? 1.4 : 1);
    ctx.fillStyle = p.accent;
    ctx.fillRect(p.x + 1, p.y + 1, p.w - 2, 1.5);

    // Status LED in upper-left corner of nameplate
    const ledCol = p.active ? p.accent : '#475569';
    drawCircleSafe(ctx, p.x + 6.5, p.y + 8.5, 2.0, ledCol);
    if (p.active) {
      drawRadialGlow(ctx, p.x + 6.5, p.y + 8.5, 7, rgbaHex(p.accent, 0.48 * pulse));
    }

    if (canText) {
      ctx.font = '700 8px "PingFang TC", "Noto Sans TC", ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(fitTextToWidth(ctx, p.title, p.w - 14, 8), p.x + 11, p.y + 8.5);

      ctx.font = '600 6.5px "PingFang TC", "Noto Sans TC", ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = p.subColor;
      ctx.fillText(fitTextToWidth(ctx, p.subtitle, p.w - 6, 6.5), p.x + p.w * 0.5, p.y + 18.8);
    }
  }
}

function drawDocStack(ctx, x, y, count, kind, pulse, palette, showCount = true) {
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (safeCount === 0) return;

  const isBlocked = kind === 'blocked';
  const bounceY = pulse > 0 ? -Math.sin(pulse * Math.PI) * 5.5 : 0;
  const bx = Math.round(x);
  const by = Math.round(y + bounceY);

  const mainCol = isBlocked ? palette.blockedFolder : palette.queuedFolder;
  const sideCol = adjustHex(mainCol, -36);
  const hiCol = adjustHex(mainCol, 28);

  ctx.fillStyle = 'rgba(4, 8, 18, 0.40)';
  ctx.fillRect(bx - 10, by + 2, 20, 4);
  drawRoundedBox(ctx, bx - 10, by - 2, 20, 5, 1.2, '#1e293b', INK_DARK, 0.9);

  const drawColumn = (colX, layers) => {
    for (let i = 0; i < layers; i += 1) {
      const tilt = ((i % 3) - 1) * 0.7;
      const ly = by - 4 - i * 3.1;
      const col = i === layers - 1 ? hiCol : (i % 2 === 0 ? mainCol : '#e2e8f0');
      drawRoundedBox(ctx, colX - 8 + tilt, ly, 16, 3.6, 0.7, col, INK_DARK, 0.75);
      ctx.fillStyle = sideCol;
      ctx.fillRect(colX - 7 + tilt, ly + 2.3, 14, 1.0);
    }
    return by - 4 - (layers - 1) * 3.1;
  };

  let topY;
  if (safeCount <= 5) {
    topY = drawColumn(bx, safeCount);
  } else {
    const leftLayers = Math.min(7, 4 + Math.floor((safeCount - 4) / 2));
    const rightLayers = Math.min(6, 3 + Math.floor((safeCount - 5) / 2));
    const t1 = drawColumn(bx - 4, leftLayers);
    const t2 = drawColumn(bx + 5, rightLayers);
    topY = Math.min(t1, t2);
  }

  if (isBlocked) {
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(bx - 1.5, topY, 3, by - topY);
    drawRoundedBox(ctx, bx - 3.5, topY - 4.5, 7, 5.5, 1.2, '#f59e0b', INK_DARK, 0.85);
    drawStrokeBox(ctx, bx - 2.2, topY - 7.2, 4.4, 3.2, '#fde047', 1.1);
  }

  if (showCount && typeof ctx.fillText === 'function') {
    const label = `x${safeCount}`;
    const badgeBg = isBlocked ? '#b91c1c' : safeCount >= 6 ? '#d97706' : 'rgba(12, 20, 34, 0.90)';
    const badgeBorder = isBlocked ? '#fca5a5' : safeCount >= 6 ? '#fde047' : '#38bdf8';
    const bw = label.length * 5.6 + 6;
    const pillY = topY - (isBlocked ? 15 : 11);
    drawRoundedBox(ctx, bx - bw * 0.5, pillY, bw, 10, 3, badgeBg, badgeBorder, 0.8);
    ctx.font = '700 8px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(label, bx, pillY + 5.2);
  }
}

function renderDocStacksLayer(ctx, fplan, palette, simState, view, showCount = true) {
  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const room = fplan.rooms[i];
    // Open-plan pods already display live Desk Digital Multi-Metric Counters; keep physical stacks on suite rooms!
    if (!room.docStacks || room.kind === 'boss' || room.kind === 'lounge' || room.kind === 'project') continue;
    const m = getRoomMetrics(simState, room.id);
    const q = room.docStacks.queued;
    const b = room.docStacks.blocked;
    if (q && m.queuedCount > 0 && rectsIntersect(q.wx - 24, q.wy - 36, 48, 48, view.x, view.y, view.w, view.h)) {
      drawDocStack(ctx, q.wx, q.wy, m.queuedCount, 'queued', m.stackPulse, palette, showCount);
    }
    if (b && m.blockedCount > 0 && rectsIntersect(b.wx - 24, b.wy - 36, 48, 48, view.x, view.y, view.w, view.h)) {
      drawDocStack(ctx, b.wx, b.wy, m.blockedCount, 'blocked', 0, palette, showCount);
    }
  }
}

function renderLivingForegroundFx(ctx, fplan, simState, tick, view) {
  // Outdoor Balcony cigarette smoke wisps when occupied
  const agents = Array.isArray(simState.agents) ? simState.agents : [];
  const hasSmoker = agents.some((a) => a.pose === 'smoke' || a.activity === 'smoke')
    || (simState.boss && (simState.boss.pose === 'smoke' || simState.boss.activity === 'smoke'));
  if (hasSmoker && rectsIntersect(1810, 310, 120, 120, view.x, view.y, view.w, view.h)) {
    for (let i = 0; i < 3; i += 1) {
      const p = ((tick * 0.4 + i * 10) % 30) / 30;
      drawCircleSafe(ctx, 1876 + Math.sin(tick * 0.1 + i) * 5, 362 - p * 22, 2.2 + p * 3.2, `rgba(203, 213, 225, ${(0.34 * (1 - p)).toFixed(2)})`);
    }
  }

  // SRE DEPLOYED celebration banner when deployFlash > 0
  const sreRoom = fplan.rooms.find((r) => r.roomType === 'publish_gate' || r.wing === 'bottom_right');
  const sreMetrics = sreRoom ? getRoomMetrics(simState, sreRoom.id) : null;
  const sreFlash = Math.max(Number(simState?.sreDeployFlash) || 0, sreMetrics?.deployFlash || 0);
  if (simState.isSoftwareFactory !== false && sreRoom && sreFlash > 0 && typeof ctx.fillText === 'function') {
    const bx = sreRoom.cx;
    const by = sreRoom.wy + 40;
    drawRoundedBox(ctx, bx - 48, by - 11, 96, 22, 5, 'rgba(6, 78, 59, 0.94)', '#34d399', 1.4);
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#a7f3d0';
    ctx.fillText('DEPLOYED', bx, by + 0.5);
  }
}

function renderParticles(ctx, palette, simState, view) {
  const particles = simState && Array.isArray(simState.particles) ? simState.particles : null;
  if (!particles || particles.length === 0) return;

  const confettiColors = ['#facc15', '#34d399', '#f87171', '#60a5fa', '#c084fc'];
  for (let i = 0; i < particles.length; i += 1) {
    const pt = particles[i];
    const pos = resolveEntityPos(pt);
    if (!pos) continue;
    if (!rectsIntersect(pos.x - 44, pos.y - 28, 88, 56, view.x, view.y, view.w, view.h)) continue;

    const kind = String(pt.kind || pt.type || 'spark');
    const alpha = Number.isFinite(pt.alpha)
      ? Math.max(0, Math.min(1, pt.alpha))
      : (Number.isFinite(pt.life) && Number.isFinite(pt.maxLife) && pt.maxLife > 0
          ? Math.max(0, Math.min(1, pt.life / pt.maxLife))
          : 0.85);
    const size = Math.max(2, Math.round(Number(pt.size) || 4));
    const px = Math.round(pos.x);
    const py = Math.round(pos.y);

    if (kind === 'toast' && pt.text && typeof ctx.fillText === 'function') {
      const col = normalizeHex(pt.color) || '#38bdf8';
      ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      const tw = typeof ctx.measureText === 'function' ? ctx.measureText(pt.text).width + 14 : 54;
      safeSave(ctx);
      if ('globalAlpha' in ctx) ctx.globalAlpha = Math.min(1, alpha * 1.35);
      drawRoundedBox(ctx, px - tw * 0.5, py - 9, tw, 17, 4.5, 'rgba(10, 16, 28, 0.92)', col, 1.1);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(String(pt.text), px, py - 0.2);
      safeRestore(ctx);
    } else if (kind === 'smoke' || kind === 'steam') {
      const col = kind === 'smoke'
        ? `rgba(206, 218, 236, ${(alpha * 0.62).toFixed(2)})`
        : `rgba(248, 244, 236, ${(alpha * 0.72).toFixed(2)})`;
      drawCircleSafe(ctx, px, py, size * 0.72, col);
    } else if (kind === 'spark') {
      drawCircleSafe(ctx, px, py, Math.max(1.8, size * 0.5), normalizeHex(pt.color) || (i % 2 === 0 ? '#ffe066' : '#67e8f9'));
    } else if (kind === 'confetti') {
      ctx.fillStyle = normalizeHex(pt.color) || confettiColors[i % confettiColors.length];
      ctx.fillRect(px - 2.5, py - 1.2, 5, 3);
    } else if (kind === 'zzz') {
      ctx.fillStyle = `rgba(147, 197, 253, ${alpha.toFixed(2)})`;
      ctx.fillRect(px - 2, py - 3, 5, 1);
      ctx.fillRect(px + 1, py - 2, 1, 1);
      ctx.fillRect(px, py - 1, 1, 1);
      ctx.fillRect(px - 1, py, 1, 1);
      ctx.fillRect(px - 2, py + 1, 5, 1);
    } else if (kind === 'alert') {
      drawRoundedBox(ctx, px - 4.5, py - 7, 9, 11, 4.5, palette.blockedFolder);
      ctx.fillStyle = '#fffdf7';
      ctx.fillRect(px - 0.7, py - 4.5, 1.6, 4.4);
      ctx.fillRect(px - 0.7, py + 1.5, 1.6, 1.6);
    } else {
      ctx.fillStyle = normalizeHex(pt.color) || palette.lanternCore;
      ctx.fillRect(px - 1, py - 1, size, size);
    }
  }
}

// Architectural room nameplates: a brushed-walnut plaque with brass end caps, a recessed LED bezel and a dark slate
// text field. The status dot and the room name are drawn into the plaque; all coordinates are plaque-local.
export const ROOM_PLAQUE = Object.freeze({
  height: 28,
  bodyHeight: 23, // opaque plaque body; the rows below are the baked cast shadow
  dotCenterX: 22,
  dotCenterY: 12,
  dotRadius: 2.3,
  textPadLeft: 30,
  textPadRight: 16,
  textCenterY: 12,
  font: '700 11px PingFang TC, Noto Sans TC, ui-sans-serif, system-ui, sans-serif',
  fontPx: 11,
  textColorDay: '#F8F4EA',
  textColorNight: '#F4EFE2',
  // Names up to four full-width glyphs sit in the compact plaque; anything longer gets the wide one
  compactMaxTextWidth: 48,
  variants: Object.freeze({
    compact: Object.freeze({ id: 'compact', key: 'plaque_compact', width: 132, safeTextWidth: 86, innerSlateRect: Object.freeze([12, 4, 118, 20]) }),
    wide: Object.freeze({ id: 'wide', key: 'plaque_wide', width: 176, safeTextWidth: 130, innerSlateRect: Object.freeze([12, 4, 162, 20]) }),
  }),
});

export function resolveRoomPlaqueVariant(textWidth) {
  return Number(textWidth) <= ROOM_PLAQUE.compactMaxTextWidth ? ROOM_PLAQUE.variants.compact : ROOM_PLAQUE.variants.wide;
}

// World rect of a plaque hung from its anchor (anchor = top centre)
export function getRoomPlaqueRect(anchor, variant) {
  const v = variant || ROOM_PLAQUE.variants.wide;
  return {
    x: Math.round(anchor.x - v.width * 0.5),
    y: Math.round(anchor.y),
    w: v.width,
    h: ROOM_PLAQUE.height,
  };
}

function drawRoomPlaque(ctx, anchor, title, opts) {
  const { statusColor = '#34d399', isDark = true, isSelected = false, assets = null, showText = true } = opts;

  ctx.font = ROOM_PLAQUE.font;
  const rawW = measureTextWidth(ctx, title, ROOM_PLAQUE.fontPx);
  const variant = resolveRoomPlaqueVariant(rawW);
  const { x: px, y: py, w } = getRoomPlaqueRect(anchor, variant);
  const [slateX0, slateY0, slateX1, slateY1] = variant.innerSlateRect;

  const img = assets ? assets.getProp(`${variant.key}_${isDark ? 'night' : 'day'}`) : null;
  if (img && typeof ctx.drawImage === 'function') {
    ctx.drawImage(img, px, py, w, ROOM_PLAQUE.height);
  } else {
    // Same plaque in flat colour until the art has loaded: ink outline, walnut frame, brass caps, slate field
    ctx.fillStyle = '#3a2a1e';
    ctx.fillRect(px + 1, py + 1, w - 4, ROOM_PLAQUE.bodyHeight - 1);
    ctx.fillStyle = isDark ? '#8a5a33' : '#b9824f';
    ctx.fillRect(px + 2, py + 2, w - 6, ROOM_PLAQUE.bodyHeight - 3);
    ctx.fillStyle = '#c9a46a';
    ctx.fillRect(px + 2, py + 2, 8, ROOM_PLAQUE.bodyHeight - 3);
    ctx.fillRect(px + w - 12, py + 2, 8, ROOM_PLAQUE.bodyHeight - 3);
    ctx.fillStyle = '#1b2230';
    ctx.fillRect(px + slateX0, py + slateY0, slateX1 - slateX0, slateY1 - slateY0);
  }

  if (isSelected) {
    drawStrokeBox(ctx, px, py, w - 2, ROOM_PLAQUE.bodyHeight + 1, '#f5be4f', 1.5);
  }

  drawCircleSafe(ctx, px + ROOM_PLAQUE.dotCenterX, py + ROOM_PLAQUE.dotCenterY, ROOM_PLAQUE.dotRadius, statusColor);
  if (!showText) return;

  ctx.font = ROOM_PLAQUE.font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = isDark ? ROOM_PLAQUE.textColorNight : ROOM_PLAQUE.textColorDay;
  const textLeft = px + ROOM_PLAQUE.textPadLeft;
  const textRight = px + w - ROOM_PLAQUE.textPadRight;
  const label = rawW > variant.safeTextWidth ? fitTextToWidth(ctx, title, variant.safeTextWidth, ROOM_PLAQUE.fontPx) : title;
  ctx.fillText(label, (textLeft + textRight) * 0.5, py + ROOM_PLAQUE.textCenterY);
}

function renderRoomHeadersAndHighlights(ctx, fplan, palette, simState, ui, litRooms, view, isSoftwareFactory, assets = null, showText = true) {
  const selectedId = ui.selectedRoomId ? String(ui.selectedRoomId) : '';
  const isDark = palette.id === 'dark';
  const officePack = ui && ui.officePack ? ui.officePack : null;
  const packPal = officePack ? getPackAccentPalette(officePack) : null;

  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const r = fplan.rooms[i];
    if (!rectsIntersect(r.wx - 16, r.wy - 28, r.w + 32, r.h + 44, view.x, view.y, view.w, view.h)) continue;
    const m = getRoomMetrics(simState, r.id);
    const isLit = litRooms.has(r.id);

    if (typeof ctx.fillText !== 'function') continue;

    // Open-plan project desks carry their name and counts on the desk-front counter stand (or their beacon)
    if (r.kind === 'project') continue;

    const title = roomDisplayName(r, isSoftwareFactory, officePack);
    const statusColor = m.alertCount > 0 || m.blockedCount > 0
      ? palette.blockedFolder
      : r.kind === 'boss'
        ? (packPal ? packPal.accent : palette.bossGold)
        : r.roomType === 'review_gallery' && isLit
          ? '#eab308'
          : isLit
            ? (packPal ? packPal.accent : palette.activeGreen)
            : '#64748b';

    const anchor = r.plaqueAnchor || { x: r.cx, y: r.wy };
    drawRoomPlaque(ctx, anchor, title, {
      statusColor,
      isDark,
      isSelected: r.id === selectedId,
      assets,
      showText,
    });

    // Dedicated Outdoor Night Skyline Balcony plaque
    if (r.kind === 'lounge' && r.balcony && r.balcony.plaqueAnchor) {
      const balcTitle = officePack ? (getRoomPackMeta(officePack, { kind: 'balcony' }).label || tr('office.room.balcony')) : tr('office.room.balcony');
      drawRoomPlaque(ctx, r.balcony.plaqueAnchor, balcTitle, {
        statusColor: '#fbbf24',
        isDark,
        isSelected: false,
        assets,
        showText,
      });
    }
  }
}

function renderCharacterOverlays(ctx, overlayEntities, palette, simState = null) {
  if (typeof ctx.fillText !== 'function') return;
  const nearbyBotId = simState && simState.nearbyBot ? String(simState.nearbyBot.id) : '';
  for (let i = 0; i < overlayEntities.length; i += 1) {
    const { entity, isBoss, isCourier, pose, x, y } = overlayEntities[i];
    const isSit = pose === 'sit_type' || pose === 'boss_desk' || pose === 'tv' || pose === 'coffee';
    const bubbleOffset = pose === 'nap' ? 48 : isCourier ? 100 : isSit ? 102 : (isBoss ? 112 : 108);

    if (isCourier && entity.carrying && (entity.rework || entity.direction === 'rework')) {
      const reworkTag = tr('office.render.rework_tag');
      ctx.font = '700 8px ui-monospace, SFMono-Regular, Menlo, monospace';
      const rw = typeof ctx.measureText === 'function' ? Math.max(32, ctx.measureText(reworkTag).width + 10) : 32;
      drawRoundedBox(ctx, Math.round(x - rw * 0.5), y - 104, rw, 13, 3.5, '#b91c1c', '#fca5a5', 0.9);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fffdf7';
      ctx.fillText(reworkTag, x, y - 97.2);
    }

    const rawBubble = entity.approvalCount ? { text: tr('office.render.approval_bubble', { count: entity.approvalCount }), tone: 'warn' }
      : entity.speechBubble || entity.bubble || entity.speech || entity.statusBubble;
    if (rawBubble) {
      const bText = typeof rawBubble === 'object' ? String(rawBubble.text || '') : String(rawBubble);
      if (bText) {
        const tone = typeof rawBubble === 'object' ? rawBubble.tone : '';
        const border = tone === 'alert' || bText === '!' || entity.activity === 'alert'
          ? palette.blockedFolder
          : tone === 'success'
            ? palette.activeGreen
            : palette.bubbleBorder;
        ctx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        const bw = typeof ctx.measureText === 'function' ? Math.max(22, ctx.measureText(bText).width + 14) : 44;
        const bx = Math.round(x - bw * 0.5);
        const by = Math.round(y - bubbleOffset);
        drawRoundedBox(ctx, bx, by, bw, 17, 4.5, palette.bubbleBg, border, 1.2);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = palette.bubbleText;
        ctx.fillText(bText, x, by + 8.8);
      }
    }

    // Crisp floating world prompt pill `[T] 交代任務` right beside sim.nearbyBot!
    if (!isBoss && !isCourier && nearbyBotId && String(entity.id) === nearbyBotId) {
      const promptText = tr('office.render.talk_prompt');
      ctx.font = '700 9px ui-monospace, SFMono-Regular, Menlo, monospace';
      const pw = typeof ctx.measureText === 'function' ? Math.max(76, ctx.measureText(promptText).width + 14) : 84;
      const px = Math.round(x - pw * 0.5);
      const py = Math.round(y + 10);
      drawRoundedBox(ctx, px, py, pw, 17, 4.5, 'rgba(13, 20, 34, 0.94)', '#f5be4f', 1.3);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fde68a';
      ctx.fillText(promptText, x, py + 8.8);
    }
  }
}

function renderScreenVignette(ctx, viewW, viewH, palette) {
  if (palette.id !== 'dark') return;
  if (typeof ctx.createRadialGradient === 'function') {
    try {
      const cx = viewW * 0.5;
      const cy = viewH * 0.5;
      const innerR = Math.min(viewW, viewH) * 0.48;
      const outerR = Math.hypot(cx, cy);
      const grad = ctx.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
      grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
      grad.addColorStop(1, palette.vignetteEdge);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, viewW, viewH);
      return;
    } catch {
      // Fallback
    }
  }
  ctx.fillStyle = palette.vignetteEdge;
  ctx.fillRect(0, 0, viewW, 12);
  ctx.fillRect(0, viewH - 12, viewW, 12);
}

// ============================================================================
// Screen pass: project beacons, off-screen blocked arrows & the empty-floor hint
// ============================================================================

// Below this zoom the world-space desk stands are too small to read, so every project gets a screen-space beacon
export const BEACON_ZOOM_THRESHOLD = 0.6;
export const BEACON_FONT_PX = 12;
const BEACON_FONT = `700 ${BEACON_FONT_PX}px "PingFang TC", "Noto Sans TC", ui-sans-serif, system-ui, sans-serif`;
const BEACON_H = 22;
const BEACON_PAD_X = 7;
const BEACON_GAP = 3;
const BEACON_ARROW_W = 14;
const BEACON_MAX_LABEL_W = 96;
const BEACON_DEFAULT_INSET = 8;
const BEACON_DOCK_SLACK = 24;
export const OFFICE_EMPTY_HINT = '目前沒有任務 · 按 B 開啟老闆總控即可派工';

export function resolveZoomTier(zoom) {
  return Number(zoom) < BEACON_ZOOM_THRESHOLD ? 'panorama' : 'detail';
}

function rectsOverlapGap(a, b, gap) {
  return a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
}

// Usable screen area for free-floating beacons: the caller's insets, grown past any overlay panel that hugs a whole
// side of the stage (an open drawer, a docked console) so an edge arrow never hides underneath it.
function resolveBeaconSafeArea(viewW, viewH, insets, obstacles) {
  const pick = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : BEACON_DEFAULT_INSET);
  const safe = {
    left: pick(insets?.left),
    top: pick(insets?.top),
    right: viewW - pick(insets?.right),
    bottom: viewH - pick(insets?.bottom),
  };
  for (let i = 0; i < obstacles.length; i += 1) {
    const o = obstacles[i];
    // A tall panel docked to a side (a drawer, the Boss console; they float a few px off the edge) narrows the area
    if (o.h >= viewH * 0.6) {
      if (o.x + o.w >= viewW - BEACON_DOCK_SLACK && o.x > viewW * 0.4) safe.right = Math.min(safe.right, o.x - 4);
      else if (o.x <= BEACON_DOCK_SLACK && o.x + o.w < viewW * 0.6) safe.left = Math.max(safe.left, o.x + o.w + 4);
    }
  }
  if (safe.right - safe.left < 160) {
    safe.left = BEACON_DEFAULT_INSET;
    safe.right = viewW - BEACON_DEFAULT_INSET;
  }
  return safe;
}

// Pure layout of the screen-space beacons for one frame. `measure(text)` returns the label width in px at the beacon
// font; every rect is in stage CSS pixels. The renderer draws exactly this list and hit-tests clicks against it.
//   - zoom < 0.6: one beacon per project desk on screen (project name + blocked count; red when anything is blocked)
//   - any zoom:   a blocked project whose desk centre is outside the view gets an arrow beacon on the nearest edge
//   - beacons that would overlap are staggered vertically
export function computeScreenBeacons(input) {
  const { fplan, simState, cam, measure } = input || {};
  const viewW = Math.max(1, Number(input?.viewW) || 1);
  const viewH = Math.max(1, Number(input?.viewH) || 1);
  const tier = resolveZoomTier(cam?.zoom);
  const out = { tier, beacons: [], emptyHint: null };
  if (!fplan || !Array.isArray(fplan.rooms) || !cam) return out;

  const obstacles = Array.isArray(input.obstacles)
    ? input.obstacles.filter((o) => o && Number.isFinite(o.x) && Number.isFinite(o.y) && o.w > 0 && o.h > 0)
    : [];
  const safe = resolveBeaconSafeArea(viewW, viewH, input.insets, obstacles);
  const widthOf = (text) => {
    const w = typeof measure === 'function' ? Number(measure(text)) : NaN;
    return Number.isFinite(w) && w > 0 ? w : estimateTextWidth(text, BEACON_FONT_PX);
  };
  const fitLabel = (text) => {
    let label = String(text || '');
    if (widthOf(label) <= BEACON_MAX_LABEL_W) return label;
    while (label.length > 1 && widthOf(`${label}…`) > BEACON_MAX_LABEL_W) label = label.slice(0, -1);
    return `${label}…`;
  };

  let taskTotal = 0;
  let projectRooms = 0;
  const drafts = [];
  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const room = fplan.rooms[i];
    const m = getRoomMetrics(simState, room.id);
    taskTotal += m.activeCount + m.queuedCount + m.blockedCount;
    if (room.kind !== 'project' || !room.podRect) continue;
    projectRooms += 1;

    const pr = room.podRect;
    const centre = worldToScreen(cam, pr.x + pr.w * 0.5, pr.y + pr.h * 0.5);
    const onScreen = centre.x >= 0 && centre.x <= viewW && centre.y >= 0 && centre.y <= viewH;
    const blocked = m.blockedCount;
    if (!onScreen && blocked === 0) continue;
    if (onScreen && tier !== 'panorama') continue;

    const label = fitLabel(room.shortLabel || room.projectId || room.label || room.id);
    const countText = blocked > 0 ? tr('office.render.beacon_blocked', { count: blocked }) : '';
    const labelW = Math.ceil(widthOf(label));
    const chipW = countText ? Math.ceil(widthOf(countText)) + 8 : 0;
    const base = {
      roomId: room.id,
      projectId: room.projectId || '',
      label,
      countText,
      blocked,
      labelW,
      chipW,
      fontPx: BEACON_FONT_PX,
      h: BEACON_H,
    };

    if (onScreen) {
      const south = room.podFacing === 'down';
      const w = BEACON_PAD_X * 2 + labelW + (chipW ? 5 + chipW : 0);
      // South desks carry the beacon above the seated head, north desks below the chair: the two rows of an island
      // then frame it instead of piling up in the middle.
      const tip = south
        ? worldToScreen(cam, pr.x + pr.w * 0.5, pr.y - 40)
        : worldToScreen(cam, pr.x + pr.w * 0.5, pr.y + pr.h - 14);
      const y = south ? tip.y - BEACON_H - 4 : tip.y + 4;
      drafts.push({
        ...base,
        kind: 'pod',
        dir: null,
        w,
        x: Math.max(safe.left, Math.min(safe.right - w, tip.x - w * 0.5)),
        y: Math.max(safe.top, Math.min(safe.bottom - BEACON_H, y)),
        tipX: tip.x,
        stagger: south ? -1 : 1,
        order: 1,
      });
    } else {
      const w = BEACON_PAD_X * 2 + BEACON_ARROW_W + labelW + 5 + chipW;
      const overX = centre.x < 0 ? -centre.x : centre.x > viewW ? centre.x - viewW : 0;
      const overY = centre.y < 0 ? -centre.y : centre.y > viewH ? centre.y - viewH : 0;
      let dir;
      if (overX >= overY) dir = centre.x < 0 ? 'left' : 'right';
      else dir = centre.y < 0 ? 'up' : 'down';
      let x = Math.max(safe.left, Math.min(safe.right - w, centre.x - w * 0.5));
      let y = Math.max(safe.top, Math.min(safe.bottom - BEACON_H, centre.y - BEACON_H * 0.5));
      if (dir === 'left') x = safe.left;
      else if (dir === 'right') x = safe.right - w;
      else if (dir === 'up') y = safe.top;
      else y = safe.bottom - BEACON_H;
      drafts.push({
        ...base,
        kind: 'edge',
        dir,
        w,
        x,
        y,
        tipX: x + w * 0.5,
        stagger: dir === 'down' ? -1 : 1,
        order: 0,
      });
    }
  }

  // Edge arrows claim their spot first, then blocked desks, then the calm ones; top-to-bottom within each group
  drafts.sort((a, b) => (a.order - b.order) || ((b.blocked > 0) - (a.blocked > 0)) || (a.y - b.y) || (a.x - b.x));
  const step = BEACON_H + BEACON_GAP;
  for (let i = 0; i < drafts.length; i += 1) {
    const d = drafts[i];
    const isFree = (x, y) => {
      const probe = { x, y, w: d.w, h: d.h };
      if (y < safe.top || y + d.h > safe.bottom) return false;
      for (let k = 0; k < out.beacons.length; k += 1) {
        if (rectsOverlapGap(probe, out.beacons[k], BEACON_GAP - 1)) return false;
      }
      if (d.kind === 'edge') {
        for (let k = 0; k < obstacles.length; k += 1) {
          if (rectsOverlapGap(probe, obstacles[k], 0)) return false;
        }
      }
      return true;
    };
    const findFreeY = (x) => {
      if (isFree(x, d.y)) return d.y;
      const maxSteps = Math.ceil(viewH / step);
      for (let n = 1; n <= maxSteps; n += 1) {
        if (isFree(x, d.y + d.stagger * n * step)) return d.y + d.stagger * n * step;
        if (isFree(x, d.y - d.stagger * n * step)) return d.y - d.stagger * n * step;
      }
      return null;
    };
    // Columns right beside each overlay panel, nearest first: where an arrow can slide to along its edge
    const clearColumns = () => {
      const columns = [];
      for (let k = 0; k < obstacles.length; k += 1) {
        columns.push(obstacles[k].x - d.w - 4, obstacles[k].x + obstacles[k].w + 4);
      }
      return columns
        .filter((cx) => cx >= safe.left && cx + d.w <= safe.right)
        .sort((a, b) => Math.abs(a - d.x) - Math.abs(b - d.x));
    };
    const hitsPanel = (x, y) => obstacles.some((o) => rectsOverlapGap({ x, y, w: d.w, h: d.h }, o, 0));
    let x = d.x;
    if (d.kind === 'edge' && (d.dir === 'up' || d.dir === 'down') && hitsPanel(x, d.y)) {
      // A top / bottom arrow under a panel stays on its edge and slides sideways out of the panel's column
      const column = clearColumns().find((cx) => !hitsPanel(cx, d.y));
      if (column !== undefined) x = column;
    }
    let y = findFreeY(x);
    if (y === null && d.kind === 'edge') {
      // No free row in this column at all (a panel covers this stretch of the edge): try the columns beside the panels
      const columns = clearColumns();
      for (let k = 0; k < columns.length && y === null; k += 1) {
        const freeY = findFreeY(columns[k]);
        if (freeY !== null) { x = columns[k]; y = freeY; }
      }
    }
    if (y === null) y = d.y;
    out.beacons.push({
      roomId: d.roomId,
      projectId: d.projectId,
      kind: d.kind,
      dir: d.dir,
      label: d.label,
      countText: d.countText,
      blocked: d.blocked,
      fontPx: d.fontPx,
      labelW: d.labelW,
      chipW: d.chipW,
      tipX: Math.round(d.kind === 'edge' ? x + d.w * 0.5 : d.tipX),
      stagger: d.stagger,
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(d.w),
      h: d.h,
    });
  }

  if (taskTotal === 0 && projectRooms === 0) out.emptyHint = getLang() === 'en' ? tr('office.render.empty_hint') : OFFICE_EMPTY_HINT;
  return out;
}

export function findBeaconAt(beacons, sx, sy) {
  if (!Array.isArray(beacons)) return null;
  for (let i = 0; i < beacons.length; i += 1) {
    const b = beacons[i];
    if (sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h) return b;
  }
  return null;
}

function drawBeaconArrow(ctx, dir, x, y, size, color) {
  if (typeof ctx.beginPath !== 'function' || typeof ctx.moveTo !== 'function' || typeof ctx.fill !== 'function') {
    ctx.fillStyle = color;
    ctx.fillRect(x + size * 0.25, y + size * 0.25, size * 0.5, size * 0.5);
    return;
  }
  const cx = x + size * 0.5;
  const cy = y + size * 0.5;
  const r = size * 0.5;
  ctx.beginPath();
  if (dir === 'left') {
    ctx.moveTo(cx - r, cy); ctx.lineTo(cx + r, cy - r); ctx.lineTo(cx + r, cy + r);
  } else if (dir === 'right') {
    ctx.moveTo(cx + r, cy); ctx.lineTo(cx - r, cy - r); ctx.lineTo(cx - r, cy + r);
  } else if (dir === 'up') {
    ctx.moveTo(cx, cy - r); ctx.lineTo(cx + r, cy + r); ctx.lineTo(cx - r, cy + r);
  } else {
    ctx.moveTo(cx, cy + r); ctx.lineTo(cx + r, cy - r); ctx.lineTo(cx - r, cy - r);
  }
  if (typeof ctx.closePath === 'function') ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

// Zero-radius, hard-edged pixel boards with a hard offset shadow: red with white type when something is blocked,
// a quiet dark board otherwise.
function drawScreenBeacons(ctx, layout, viewW, viewH) {
  const canText = typeof ctx.fillText === 'function';
  for (let i = 0; i < layout.beacons.length; i += 1) {
    const b = layout.beacons[i];
    const alert = b.blocked > 0;
    ctx.fillStyle = 'rgba(3, 6, 14, 0.6)';
    ctx.fillRect(b.x + 2, b.y + 2, b.w, b.h);
    ctx.fillStyle = alert ? '#c81e3a' : 'rgba(15, 21, 33, 0.92)';
    ctx.fillRect(b.x, b.y, b.w, b.h);
    drawStrokeBox(ctx, b.x, b.y, b.w, b.h, alert ? '#fff1f2' : '#5b6b80', 1);

    if (b.kind === 'pod') {
      // Square notch pointing at the desk
      const nx = Math.max(b.x + 3, Math.min(b.x + b.w - 7, b.tipX - 2));
      ctx.fillStyle = alert ? '#c81e3a' : 'rgba(15, 21, 33, 0.92)';
      ctx.fillRect(nx, b.stagger < 0 ? b.y + b.h : b.y - 4, 4, 4);
    }

    let tx = b.x + BEACON_PAD_X;
    if (b.kind === 'edge') {
      drawBeaconArrow(ctx, b.dir, tx, b.y + (b.h - 10) * 0.5, 10, '#ffffff');
      tx += BEACON_ARROW_W;
    }
    if (canText) {
      ctx.font = BEACON_FONT;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = alert ? '#ffffff' : '#d5deea';
      ctx.fillText(b.label, tx, b.y + b.h * 0.5 + 0.5);
    }
    if (b.chipW > 0) {
      const cx = tx + b.labelW + 5;
      ctx.fillStyle = '#fff1f2';
      ctx.fillRect(cx, b.y + 3, b.chipW, b.h - 6);
      if (canText) {
        ctx.font = BEACON_FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#9f1239';
        ctx.fillText(b.countText, cx + b.chipW * 0.5, b.y + b.h * 0.5 + 0.5);
      }
    }
  }

  if (layout.emptyHint && canText) {
    ctx.font = `500 13px "PingFang TC", "Noto Sans TC", ui-sans-serif, system-ui, sans-serif`;
    const tw = Math.ceil(measureTextWidth(ctx, layout.emptyHint, 13));
    const bw = tw + 28;
    const bh = 30;
    const bx = Math.round((viewW - bw) * 0.5);
    const by = Math.round((viewH - bh) * 0.5);
    ctx.fillStyle = 'rgba(13, 18, 29, 0.82)';
    ctx.fillRect(bx, by, bw, bh);
    drawStrokeBox(ctx, bx, by, bw, bh, 'rgba(148, 163, 184, 0.5)', 1);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(layout.emptyHint, bx + bw * 0.5, by + bh * 0.5 + 0.5);
  }
}

// ============================================================================
// Active / Lit Room Resolution Helper
// ============================================================================

function computeLitRoomSet(fplan, simState) {
  const lit = new Set();
  if (!fplan || !Array.isArray(fplan.rooms)) return lit;

  const workingAgentRooms = new Set();
  if (Array.isArray(simState.agents)) {
    for (let i = 0; i < simState.agents.length; i += 1) {
      const a = simState.agents[i];
      if (!a || typeof a !== 'object') continue;
      const isWorking =
        a.pose === 'sit_type' ||
        a.pose === 'work' ||
        a.state === 'working' ||
        a.status === 'running' ||
        a.working === true;
      if (!isWorking) continue;
      if (a.roomId || a.homeRoomId) {
        if (a.mode !== 'lounge' && a.mode !== 'to_lounge') {
          workingAgentRooms.add(a.roomId || a.homeRoomId);
        }
      } else {
        const pos = resolveEntityPos(a);
        if (pos) {
          const r = getRoomAtWorldPos(fplan, pos.x, pos.y);
          if (r) workingAgentRooms.add(r.id);
        }
      }
    }
  }

  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const room = fplan.rooms[i];
    const metrics = getRoomMetrics(simState, room.id);
    if (room.kind === 'boss' || room.kind === 'lounge') {
      lit.add(room.id);
    } else if (room.kind === 'project') {
      const hasLive = metrics.liveCount !== null ? metrics.liveCount > 0 : (metrics.isLit === true || metrics.activeCount > 0);
      if (workingAgentRooms.has(room.id) || hasLive) {
        lit.add(room.id);
      }
    } else if (metrics.isLit !== false) {
      lit.add(room.id);
    }
  }
  return lit;
}

// ============================================================================
// Public Renderer Factory
// ============================================================================

export function createOfficeRenderer(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const assets = opts.disableHdAssets ? null : createAssetBank(opts.assets || null);
  const rigAssets = opts.rigAssets || null;
  if (!opts.disableHdAssets) {
    preloadAvatarSprites();
    preloadRigAssets();
  }
  const baseCache = { key: '', canvas: null };
  const packBgCache = new Map();
  let disposed = false;
  // What the last frame actually drew in screen space and on the in-scene screens: the single source for beacon
  // click hit-testing and for inspection (canvas text cannot be read back from the DOM).
  let lastFrame = {
    zoom: 0, tier: 'detail', beacons: [], emptyHint: null, warBoard: null, reviewBoard: null, bossInbox: null, bossSprite: null,
    divergenceMeter: null,
  };

  function resolveCustomPackBg(officePack, dTheme) {
    if (!officePack || typeof officePack !== 'object') return { img: null, key: '' };
    const url = dTheme === 'day'
      ? (officePack.background_day_url || officePack.background_night_url || '')
      : (officePack.background_night_url || officePack.background_day_url || '');
    if (typeof url !== 'string' || !url.startsWith('/api/office/pack-asset/')) {
      return { img: null, key: '' };
    }
    const existing = packBgCache.get(url);
    if (existing) {
      return { img: existing.ready ? existing.img : null, key: existing.ready ? url : '' };
    }
    if (typeof globalThis !== 'undefined' && typeof globalThis.Image === 'function') {
      const entry = { img: null, ready: false };
      const img = new globalThis.Image();
      img.decoding = 'async';
      img.onload = () => { entry.ready = true; };
      img.onerror = () => { entry.ready = false; };
      img.src = url;
      entry.img = img;
      packBgCache.set(url, entry);
    }
    return { img: null, key: '' };
  }

  function resolveCamera(camera, fplan, viewW, viewH) {
    const worldW = fplan ? fplan.worldW : (camera?.worldW || 2240);
    const worldH = fplan ? fplan.worldH : (camera?.worldH || 1472);
    const zoomRaw = Number(camera?.zoom);
    const zoom = Number.isFinite(zoomRaw)
      ? Math.max(CAMERA_LIMITS.minZoom, Math.min(CAMERA_LIMITS.maxZoom, zoomRaw))
      : CAMERA_LIMITS.defaultZoom;
    const x = Number.isFinite(camera?.x) ? camera.x : worldW * 0.5;
    const y = Number.isFinite(camera?.y) ? camera.y : worldH * 0.5;
    return { worldW, worldH, viewW, viewH, x, y, zoom };
  }

  function renderWorld(ctx, canvasW, canvasH, simState, camera, uiState = {}) {
    if (disposed || !ctx || typeof ctx.fillRect !== 'function') return;
    const viewW = Math.max(1, Number(canvasW) || Number(camera?.viewW) || 800);
    const viewH = Math.max(1, Number(canvasH) || Number(camera?.viewH) || 600);
    const state = simState && typeof simState === 'object' ? simState : {};
    const ui = uiState && typeof uiState === 'object' ? uiState : {};
    const palette = resolvePalette(ui);
    const companySign = resolveCompanySign(ui, state);

    ctx.fillStyle = palette.backdrop;
    ctx.fillRect(0, 0, viewW, viewH);

    const fplan = state.floorplan;
    if (!fplan || !fplan.grid || !Array.isArray(fplan.rooms)) return;

    const cam = resolveCamera(camera, fplan, viewW, viewH);
    const isSoftwareFactory = state.isSoftwareFactory !== false;
    const litRooms = computeLitRoomSet(fplan, state);
    const tick = Number(state.tick) || 0;

    const ts = fplan.tileSize || TILE_SIZE;
    const pad = ts * 3;
    const tl = screenToWorld(cam, 0, 0);
    const br = screenToWorld(cam, viewW, viewH);
    const view = {
      x: tl.x - pad,
      y: tl.y - pad,
      w: (br.x - tl.x) + pad * 2,
      h: (br.y - tl.y) + pad * 2,
    };

    safeSave(ctx);
    if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    if (typeof ctx.translate === 'function') ctx.translate(viewW * 0.5, viewH * 0.5);
    if (typeof ctx.scale === 'function') ctx.scale(cam.zoom, cam.zoom);
    if (typeof ctx.translate === 'function') ctx.translate(-cam.x, -cam.y);

    // Pass 1: Offscreen Cached 2240 x 1472 Cyber-Penthouse Base (or Custom Pack BG) + Optional 4px Walkmask Overlay
    const dTheme = palette.id === 'light' ? 'day' : 'night';
    const customBg = resolveCustomPackBg(ui.officePack || null, dTheme);
    renderPass1DioramaBase(ctx, fplan, palette, litRooms, assets, baseCache, customBg.img, customBg.key);
    renderWalkmeshAndPathPreview(ctx, fplan, palette, state, ui);

    // Pass 2: Pre-Character Pixel-Locked Living FX + Open-Plan Back-to-Back 4-Desk Islands + Pack Zone Tints
    const frame = {
      zoom: cam.zoom, tier: resolveZoomTier(cam.zoom), beacons: [], emptyHint: null, warBoard: null, reviewBoard: null,
      bossInbox: null, bossSprite: null, divergenceMeter: null,
    };
    renderPass2LivingAnimations(ctx, fplan, palette, state, ui, litRooms, tick, assets, view, frame);

    // Pass 3: Unified Y-Sorted Characters + Empty Chairs + Lounge Cinema TV (sortY=834) + ALL 10 v2_* Masks
    const overlayEntities = renderPass3YSortedLayer(ctx, fplan, palette, state, ui, litRooms, tick, assets, view, rigAssets, frame);

    // Pass 4: Rooftop Signboard (448 x 52), Desk Digital Multi-Metric Counters,
    //         Suite Doc Stacks, Living Foreground FX, Particles, Translucent Zone Plaques & Speech Bubbles
    drawCompanySignboard(ctx, fplan, palette, tick, companySign, ui, view);
    // Zoom tiers: the desk-front counter stands, stack count pills, speech bubbles, nameplate names and the type on
    // the two wall screens are world-space small type, so they only draw at zoom >= 0.6; below that the screen-space
    // beacons carry the project state at a readable size. The nameplates themselves (plate + status LED) are part
    // of the building and stay at every zoom.
    const detailTier = frame.tier === 'detail';
    if (detailTier) renderDeskCounterStands(ctx, fplan, state, ui, view);
    renderWarRoomDeskNameplates(ctx, fplan, palette, state, ui, tick, view, detailTier);
    renderDocStacksLayer(ctx, fplan, palette, state, view, detailTier);
    renderLivingForegroundFx(ctx, fplan, state, tick, view);
    renderParticles(ctx, palette, state, view);
    renderRoomHeadersAndHighlights(ctx, fplan, palette, state, ui, litRooms, view, isSoftwareFactory, assets, detailTier);
    if (detailTier) renderCharacterOverlays(ctx, overlayEntities, palette, state);

    safeRestore(ctx);

    renderScreenVignette(ctx, viewW, viewH, palette);

    // Screen pass (after the vignette so the boards stay crisp): beacons, off-screen arrows, empty-floor hint
    ctx.font = BEACON_FONT;
    const beaconLayout = computeScreenBeacons({
      fplan,
      simState: state,
      cam,
      viewW,
      viewH,
      insets: ui.beaconInsets,
      obstacles: ui.overlayRects,
      measure: typeof ctx.measureText === 'function' ? (text) => ctx.measureText(text).width : null,
    });
    drawScreenBeacons(ctx, beaconLayout, viewW, viewH);
    frame.beacons = beaconLayout.beacons;
    frame.emptyHint = beaconLayout.emptyHint;
    lastFrame = frame;
  }

  // Beacon under a stage point, from the list the last frame drew
  function hitTestBeacon(screenX, screenY) {
    return findBeaconAt(lastFrame.beacons, Number(screenX), Number(screenY));
  }

  function getFrameTelemetry() {
    return {
      zoom: lastFrame.zoom,
      tier: lastFrame.tier,
      beacons: lastFrame.beacons.map((b) => ({ ...b })),
      emptyHint: lastFrame.emptyHint,
      warBoard: lastFrame.warBoard ? { ...lastFrame.warBoard } : null,
      reviewBoard: lastFrame.reviewBoard
        ? { ...lastFrame.reviewBoard, entries: lastFrame.reviewBoard.entries.map((e) => ({ ...e })) }
        : null,
      // Which inbox tray and which Boss sheet (chair-actor or stand / walk sprite) the frame really painted
      bossInbox: lastFrame.bossInbox ? { ...lastFrame.bossInbox } : null,
      bossSprite: lastFrame.bossSprite ? { ...lastFrame.bossSprite } : null,
      // The side-table clock: which art, and the reading its eight tubes showed
      divergenceMeter: lastFrame.divergenceMeter ? { ...lastFrame.divergenceMeter } : null,
    };
  }

  function renderMinimap(ctx, mapW, mapH, simState, camera, uiState = {}) {
    if (disposed || !ctx || typeof ctx.fillRect !== 'function') return;
    const mw = Math.max(1, Number(mapW) || 200);
    const mh = Math.max(1, Number(mapH) || 140);
    const state = simState && typeof simState === 'object' ? simState : {};
    const ui = uiState && typeof uiState === 'object' ? uiState : {};
    const palette = resolvePalette(ui);

    ctx.fillStyle = palette.minimapBg;
    ctx.fillRect(0, 0, mw, mh);

    const fplan = state.floorplan;
    if (!fplan || !Array.isArray(fplan.rooms)) {
      drawStrokeBox(ctx, 0, 0, mw, mh, palette.minimapBorder, 1);
      return;
    }

    const cam = resolveCamera(camera, fplan, camera?.viewW || 800, camera?.viewH || 600);
    const vpRect = getMinimapViewportRect(cam, mw, mh);
    const scale = vpRect.scale;
    const ox = vpRect.offsetX;
    const oy = vpRect.offsetY;
    const litRooms = computeLitRoomSet(fplan, state);

    ctx.fillStyle = palette.minimapWall;
    ctx.fillRect(Math.round(ox), Math.round(oy), Math.max(1, Math.round(vpRect.worldRectW)), Math.max(1, Math.round(vpRect.worldRectH)));

    if (Array.isArray(fplan.corridors)) {
      ctx.fillStyle = palette.minimapCorridor;
      for (let i = 0; i < fplan.corridors.length; i += 1) {
        const c = fplan.corridors[i];
        ctx.fillRect(
          Math.round(ox + c.wx * scale),
          Math.round(oy + c.wy * scale),
          Math.max(1, Math.round(c.w * scale)),
          Math.max(1, Math.round(c.h * scale)),
        );
      }
    }

    const selectedId = ui.selectedRoomId ? String(ui.selectedRoomId) : '';
    for (let i = 0; i < fplan.rooms.length; i += 1) {
      const r = fplan.rooms[i];
      const metrics = getRoomMetrics(state, r.id);
      const rx = Math.round(ox + (r.podRect ? r.podRect.x : r.wx) * scale);
      const ry = Math.round(oy + (r.podRect ? r.podRect.y : r.wy) * scale);
      const rw = Math.max(2, Math.round((r.podRect ? r.podRect.w : r.w) * scale));
      const rh = Math.max(2, Math.round((r.podRect ? r.podRect.h : r.h) * scale));

      let fill = palette.minimapIdle;
      if (r.kind === 'boss') {
        fill = palette.minimapBoss;
      } else if (r.kind === 'lounge') {
        fill = palette.minimapLounge;
      } else if (metrics.activeCount > 0 || metrics.deployFlash > 0 || (r.kind === 'project' && litRooms.has(r.id))) {
        fill = palette.minimapActive;
      }
      ctx.fillStyle = fill;
      ctx.fillRect(rx, ry, rw, rh);

      if (r.balcony) {
        ctx.fillStyle = palette.minimapLounge;
        ctx.fillRect(
          Math.round(ox + r.balcony.wx * scale),
          Math.round(oy + r.balcony.wy * scale),
          Math.max(2, Math.round(r.balcony.w * scale)),
          Math.max(2, Math.round(r.balcony.h * scale)),
        );
      }

      if (r.id === selectedId) {
        drawStrokeBox(ctx, rx, ry, rw, rh, palette.selectedFrame, 1);
      }
      if (metrics.blockedCount > 0 || metrics.alertCount > 0) {
        ctx.fillStyle = palette.minimapBlocked;
        ctx.fillRect(rx + Math.max(0, rw - 4), ry + 1, 3, 3);
      }
    }

    // Scenic Elevator cyan pip on minimap
    if (fplan.elevatorStation) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(
        Math.round(ox + fplan.elevatorStation.wx * scale) - 2,
        Math.round(oy + fplan.elevatorStation.wy * scale) - 2,
        4,
        4,
      );
    }

    if (Array.isArray(state.agents)) {
      for (let i = 0; i < state.agents.length; i += 1) {
        const a = state.agents[i];
        const pos = resolveEntityPos(a);
        if (!pos) continue;
        const working = a.pose === 'sit_type' || a.pose === 'work' || a.state === 'working' || a.status === 'running';
        ctx.fillStyle = working ? '#4ade80' : '#94a3b8';
        ctx.fillRect(Math.round(ox + pos.x * scale) - 1, Math.round(oy + pos.y * scale) - 1, 3, 3);
      }
    }

    if (Array.isArray(state.couriers)) {
      for (let i = 0; i < state.couriers.length; i += 1) {
        const c = state.couriers[i];
        const pos = resolveEntityPos(c);
        if (!pos) continue;
        ctx.fillStyle = (c.rework || c.direction === 'rework') ? '#f87171' : '#fb923c';
        ctx.fillRect(Math.round(ox + pos.x * scale) - 1, Math.round(oy + pos.y * scale) - 1, 3, 3);
      }
    }

    if (state.boss) {
      const bPos = resolveEntityPos(state.boss);
      if (bPos) {
        const bx = Math.round(ox + bPos.x * scale);
        const by = Math.round(oy + bPos.y * scale);
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(bx - 3, by - 3, 6, 6);
        ctx.fillStyle = '#facc15';
        ctx.fillRect(bx - 2, by - 2, 4, 4);
      }
    }

    if (vpRect.w > 0 && vpRect.h > 0) {
      const vx = Math.round(vpRect.x);
      const vy = Math.round(vpRect.y);
      const vw = Math.max(2, Math.round(vpRect.w));
      const vh = Math.max(2, Math.round(vpRect.h));
      ctx.fillStyle = palette.id === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(248, 250, 252, 0.12)';
      ctx.fillRect(vx, vy, vw, vh);
      drawStrokeBox(ctx, vx, vy, vw, vh, palette.minimapViewport, 1.5);
    }

    drawStrokeBox(ctx, 0, 0, mw, mh, palette.minimapBorder, 1);
  }

  function hitTestWorld(simState, camera, screenX, screenY, canvasW, canvasH) {
    const state = simState && typeof simState === 'object' ? simState : {};
    const fplan = state.floorplan;
    const viewW = Math.max(1, Number(canvasW) || Number(camera?.viewW) || 800);
    const viewH = Math.max(1, Number(canvasH) || Number(camera?.viewH) || 600);
    const cam = resolveCamera(camera, fplan, viewW, viewH);
    const pt = screenToWorld(cam, Number(screenX) || 0, Number(screenY) || 0);
    const wx = pt.x;
    const wy = pt.y;
    const ts = fplan && fplan.tileSize > 0 ? fplan.tileSize : TILE_SIZE;
    const { tx, ty } = worldToTile(wx, wy, ts);

    if (!fplan) {
      return { wx, wy, tx, ty, kind: null, rect: null, room: null, agent: null, courier: null, stackKind: null, station: null };
    }

    // 0. Interactive fixtures: divergence meter side table, Rooftop Skyline Signboard, Cinema TV & Scenic Elevator
    const meterRect = fplan.divergenceMeterRect || DIVERGENCE_METER_RECT;
    if (
      wx >= meterRect.x && wx <= meterRect.x + meterRect.w &&
      wy >= meterRect.y && wy <= meterRect.y + meterRect.h
    ) {
      return {
        wx,
        wy,
        tx,
        ty,
        kind: 'divergence_meter',
        rect: { x: meterRect.x, y: meterRect.y, w: meterRect.w, h: meterRect.h },
        room: null,
        agent: null,
        courier: null,
        stackKind: null,
        station: null,
      };
    }

    const signRect = fplan.signboardRect || fplan.dioramaMeta?.signboardRect || SIGNBOARD_RECT;
    if (
      wx >= signRect.x && wx <= signRect.x + signRect.w &&
      wy >= signRect.y && wy <= signRect.y + signRect.h
    ) {
      return {
        wx,
        wy,
        tx,
        ty,
        kind: 'company_sign',
        rect: { ...signRect },
        room: null,
        agent: null,
        courier: null,
        stackKind: null,
        station: null,
      };
    }

    const tvRect = fplan.loungeTvRect || fplan.dioramaMeta?.loungeTvRect || LOUNGE_TV_RECT;
    if (
      wx >= tvRect.x && wx <= tvRect.x + tvRect.w &&
      wy >= tvRect.y && wy <= tvRect.y + tvRect.h
    ) {
      return {
        wx,
        wy,
        tx,
        ty,
        kind: 'lounge_tv',
        rect: { ...tvRect },
        room: null,
        agent: null,
        courier: null,
        stackKind: null,
        station: null,
      };
    }

    const elev = fplan.elevatorStation;
    const elevRect = elev && elev.hitRect;
    if (
      elevRect &&
      wx >= elevRect.x && wx <= elevRect.x + elevRect.w &&
      wy >= elevRect.y && wy <= elevRect.y + elevRect.h
    ) {
      return {
        wx,
        wy,
        tx,
        ty,
        kind: 'elevator',
        rect: { ...elevRect },
        room: null,
        agent: null,
        courier: null,
        stackKind: null,
        station: elev,
      };
    }

    const room = getRoomAtWorldPos(fplan, wx, wy);
    const station = findInteractiveStationAt(fplan, wx, wy);

    let courier = null;
    if (Array.isArray(state.couriers)) {
      let bestY = -Infinity;
      for (let i = 0; i < state.couriers.length; i += 1) {
        const c = state.couriers[i];
        const pos = resolveEntityPos(c);
        if (!pos) continue;
        if (Math.abs(wx - pos.x) <= 26 && wy >= pos.y - 96 && wy <= pos.y + 10) {
          if (pos.y >= bestY) {
            bestY = pos.y;
            courier = c;
          }
        }
      }
    }

    let agent = null;
    if (Array.isArray(state.agents)) {
      let bestY = -Infinity;
      for (let i = 0; i < state.agents.length; i += 1) {
        const a = state.agents[i];
        const pos = resolveEntityPos(a);
        if (!pos) continue;
        const hitW = a.pose === 'nap' ? 42 : 28;
        const hitTop = a.pose === 'nap' ? 48 : 98;
        if (Math.abs(wx - pos.x) <= hitW && wy >= pos.y - hitTop && wy <= pos.y + 10) {
          if (pos.y >= bestY) {
            bestY = pos.y;
            agent = a;
          }
        }
      }
    }

    if (!agent && room && room.wing === 'top_left' && room.hasDualSeats && Array.isArray(state.agents)) {
      if (wx >= 356 && wx <= 434 && wy >= 430 && wy <= 457) {
        agent = state.agents.find((a) => a && a.homeRoomId === room.id && a.role === 'dispatcher') || null;
      } else if (wx >= 438 && wx <= 516 && wy >= 430 && wy <= 457) {
        agent = state.agents.find((a) => a && a.homeRoomId === room.id && a.role === 'commander') || null;
      }
    }

    let stackKind = null;
    if (room && room.docStacks) {
      const halfHit = ts * 0.6;
      const q = room.docStacks.queued;
      const b = room.docStacks.blocked;
      if (b && Math.abs(wx - b.wx) <= halfHit && Math.abs(wy - b.wy) <= halfHit) {
        stackKind = 'blocked';
      } else if (q && Math.abs(wx - q.wx) <= halfHit && Math.abs(wy - q.wy) <= halfHit) {
        stackKind = 'queued';
      }
    }

    const kind = stackKind === 'blocked'
      ? 'blocked_stack'
      : stackKind === 'queued'
        ? 'queued_stack'
        : courier
          ? 'courier'
          : agent
            ? 'agent'
            : room
              ? 'room'
              : null;

    return { wx, wy, tx, ty, kind, rect: null, room, agent, courier, stackKind, station };
  }

  function dispose() {
    disposed = true;
    baseCache.key = '';
    baseCache.canvas = null;
    packBgCache.clear();
    if (assets) assets.dispose();
  }

  return {
    renderWorld,
    renderMinimap,
    hitTestWorld,
    hitTestBeacon,
    getFrameTelemetry,
    dispose,
  };
}
