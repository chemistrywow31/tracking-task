// Single-Level 38-Degree Low-Angle Grand Cyber-Penthouse Geometry, 4px Walkmask & Multi-Floor Engine (v2 Open-Plan).
// Pure native ES Module (zero external deps, zero DOM/window reads at import time).
// Preserves 100% backward-compatible 32px TILE_SIZE / grid / lookup APIs while upgrading to:
//   - Grand 2240 x 1472 single-level frameless all-glass penthouse (70 x 46 tiles, 560 x 368 4px navGrid)
//   - Scenic Elevator multi-floor pagination (MAX_SEATS_PER_FLOOR = 16, seamless F1/F2/... expansion)
//   - Exact slanted outer window polygons, thin frameless glass floor tracks (walk behind ALL glass walls!)
//   - Two back-to-back 4-desk workbench islands (4 rows x 4 desks = 16 seats/floor) with live Desk Digital Counters

import { localizeBuiltinPipeline, t as tr } from '../i18n.js';

export const TILE_SIZE = 32;
export const NAV_CELL = 4;
export const MAX_SEATS_PER_FLOOR = 16;
export const MAX_PROJECTS_PER_FLOOR = MAX_SEATS_PER_FLOOR;

export const WORLD_COLS = 70; // 70 * 32 = 2240px
export const WORLD_ROWS = 46; // 46 * 32 = 1472px
export const WORLD_WIDTH_PX = WORLD_COLS * TILE_SIZE;
export const WORLD_HEIGHT_PX = WORLD_ROWS * TILE_SIZE;

export const TILE_KIND = Object.freeze({
  WALL: 0,
  CORRIDOR: 1,
  ROOM_FLOOR: 2,
  STAIR: 3,
  LOUNGE_FLOOR: 4,
  BOSS_FLOOR: 5,
  OBSTACLE: 6,
  BALCONY_FLOOR: 7,
  DOOR: 8,
});

export const NAV_KIND = Object.freeze({
  SOLID: 0,
  FLOOR: 1,
  CORRIDOR: 2,
  STAIR: 3,
  DOOR: 4,
});

// One unified honey-walnut desk family: the south desk (seat behind the monitors, facing the camera) and the
// north desk (seat in front, back to the camera). Day / night variants are picked by the renderer.
export const POD_STYLES = Object.freeze([
  'pod_desk_south',
  'pod_desk_north',
]);

// Desk-local rect of the counter stand on the front edge of each desk. The desk art keeps a 64 x 18 strip at the
// front centre clear of monitors, keyboard and corner props; the stand is that strip scaled 1.25x about its centre
// (80 x 22, same proportions) so the project name and counts stay readable at the default zoom.
export const POD_COUNTER_STAND = Object.freeze({
  south: Object.freeze({ x: 52, y: 44, w: 80, h: 22 }),
  north: Object.freeze({ x: 52, y: 70, w: 80, h: 22 }),
});

export const SIGNBOARD_RECT = Object.freeze({ x: 768, y: 16, w: 448, h: 52 });
export const LOUNGE_TV_RECT = Object.freeze({ x: 1590, y: 658, w: 256, h: 144 });
export const WAR_SCREEN_RECT = Object.freeze({ x: 374, y: 158, w: 216, h: 114 });
export const REVIEW_BOARD_RECT = Object.freeze({ x: 1244, y: 176, w: 200, h: 114 });
// Side table with the 8-tube divergence meter clock, on the concourse just east of the Boss suite doorway. The rect is
// the 96 x 84 prop drawn 1:1 (sortY = the table's feet); the Boss opens the meter from the floor spot in front of it.
export const DIVERGENCE_METER_RECT = Object.freeze({ x: 982, y: 540, w: 96, h: 84, sortY: 618 });
export const DIVERGENCE_METER_INTERACT_PT = Object.freeze({ wx: 1030, wy: 636 });

// Top edge of the room nameplates along the glass-front transom of the four top suites
const SUITE_PLAQUE_Y = 298;

const MAX_PROJECT_SEATS = 4;
const DESK_W = 184;
const SOUTH_DESK_H = 100;
const NORTH_DESK_H = 130;

// Ultra-Clean Silicon Valley Back-to-Back 4-Desk Workbench Islands (2 Islands x 8 Seats = 16 Seats/Floor)
// 4 aligned desks per horizontal row at colXs = [290, 484, 678, 872] (w=184, 10px architectural seam,
// >= 90px clear of left panoramic planters x<=238, >= 224px clear of Espresso Bar x=1280!).
export const ISLAND_COL_XS = Object.freeze([290, 484, 678, 872]);
const ISLAND_COL_TXS = Object.freeze([9, 15, 21, 27]);
const NORTH_DESK_FG_SORT_OFFSET = 56;

function makePodSlot(slotId, row, col, tx, ty, x, y, w, h, facing, podStyle, hasFg, seatWx, seatWy, entryWx, entryWy, fgSortY = 0) {
  const layerProp = hasFg ? 'pod_desk_south_fg' : 'pod_desk_north_fg';
  const layerSortY = hasFg ? fgSortY : (y + NORTH_DESK_FG_SORT_OFFSET);
  return Object.freeze({
    slotId,
    row,
    col,
    tx,
    ty,
    tw: 6,
    th: 4,
    x,
    y,
    w,
    h,
    facing,
    chairFacing: facing,
    podStyle,
    hasFg,
    fgProp: hasFg ? 'pod_desk_south_fg' : null,
    fgSortY: hasFg ? fgSortY : 0,
    layerProp,
    layerSortY,
    seatWx,
    seatWy,
    entryWx,
    entryWy,
  });
}

export const OPEN_PLAN_POD_SLOTS = Object.freeze([
  // Row 0: Island 1 North (facing 'down', tucked cleanly right behind dual monitors at y=824 < fgSortY=856!)
  ...ISLAND_COL_XS.map((cx, col) => makePodSlot(
    `r0_c${col}`, 0, col, ISLAND_COL_TXS[col], 23,
    cx, 772, DESK_W, SOUTH_DESK_H, 'down', 'pod_desk_south', true,
    cx + 92, 824, cx + 92, 760, 856,
  )),
  // Row 1: Island 1 South (facing 'up', monitors touch cleanly back-to-back with Row 0!)
  ...ISLAND_COL_XS.map((cx, col) => makePodSlot(
    `r1_c${col}`, 1, col, ISLAND_COL_TXS[col], 27,
    cx, 856, DESK_W, NORTH_DESK_H, 'up', 'pod_desk_north', false,
    cx + 92, 976, cx + 92, 1020, 0,
  )),
  // Row 2: Island 2 North (facing 'down', tucked cleanly right behind dual monitors at y=1156 < fgSortY=1188!)
  ...ISLAND_COL_XS.map((cx, col) => makePodSlot(
    `r2_c${col}`, 2, col, ISLAND_COL_TXS[col], 33,
    cx, 1104, DESK_W, SOUTH_DESK_H, 'down', 'pod_desk_south', true,
    cx + 92, 1156, cx + 92, 1092, 1188,
  )),
  // Row 3: Island 2 South (facing 'up', monitors touch cleanly back-to-back with Row 2!)
  ...ISLAND_COL_XS.map((cx, col) => makePodSlot(
    `r3_c${col}`, 3, col, ISLAND_COL_TXS[col], 37,
    cx, 1188, DESK_W, NORTH_DESK_H, 'up', 'pod_desk_north', false,
    cx + 92, 1308, cx + 92, 1352, 0,
  )),
]);

const FALLBACK_BLUEPRINT = Object.freeze({
  id: 'software-factory',
  name: '軟體工程產線',
  builtin: true,
  stages: Object.freeze([
    Object.freeze({ key: 'dispatch', label: '總指揮派工', short_label: '派工', room: 'exec_suite', staffing: 'singleton' }),
    Object.freeze({ key: 'spec', label: '戰略會議室', short_label: '規劃', room: 'exec_suite', staffing: 'singleton' }),
    Object.freeze({ key: 'dev', label: '專案開發線', short_label: '開發', room: 'multi_desk', staffing: 'per_project' }),
    Object.freeze({ key: 'test', label: '測試驗證', short_label: '測試', room: 'studio_lab', staffing: 'singleton' }),
    Object.freeze({ key: 'review', label: '審查設計室', short_label: '審查', room: 'review_gallery', staffing: 'singleton' }),
    Object.freeze({ key: 'deploy', label: 'SRE 部署', short_label: '部署', room: 'studio_lab', staffing: 'singleton' }),
    Object.freeze({ key: 'done', label: 'SRE 玻璃機房', short_label: '交付', room: 'publish_gate', staffing: 'terminal' }),
  ]),
});

// Preserved backward-compatible variant catalogs (v1/v7 API compatibility)
export const CORNER_VARIANT_POOL = Object.freeze([
  'corner_exec_south',
  'corner_cyber_north',
  'corner_classic_north',
  'corner_nordic_south',
]);

export const MID_VARIANT_POOL = Object.freeze([
  'mid_warm_wood_south',
  'mid_cyber_neon_north',
  'mid_creative_loft_north',
  'mid_nordic_plant_south',
  'mid_indie_den_north',
  'mid_studio_collab_south',
]);

export const SOUTH_WING_VARIANTS = Object.freeze({
  corner_classic_north: Object.freeze({ group: 'corner', hasFg: false, fgKind: 'none', fgSortY: 0, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  corner_exec_south: Object.freeze({ group: 'corner', hasFg: true, fgKind: 'desk', fgSortY: 188, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  corner_cyber_north: Object.freeze({ group: 'corner', hasFg: false, fgKind: 'none', fgSortY: 0, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  corner_nordic_south: Object.freeze({ group: 'corner', hasFg: true, fgKind: 'desk', fgSortY: 188, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  mid_warm_wood_south: Object.freeze({ group: 'mid', hasFg: true, fgKind: 'desk', fgSortY: 120, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  mid_cyber_neon_north: Object.freeze({ group: 'mid', hasFg: false, fgKind: 'none', fgSortY: 0, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  mid_creative_loft_north: Object.freeze({ group: 'mid', hasFg: false, fgKind: 'none', fgSortY: 0, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  mid_nordic_plant_south: Object.freeze({ group: 'mid', hasFg: true, fgKind: 'desk', fgSortY: 120, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  mid_indie_den_north: Object.freeze({ group: 'mid', hasFg: false, fgKind: 'none', fgSortY: 0, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
  mid_studio_collab_south: Object.freeze({ group: 'mid', hasFg: true, fgKind: 'desk', fgSortY: 117, seats: Object.freeze([]), colliders: Object.freeze([]), monitors: Object.freeze([]) }),
});

export function getSouthWingVariantForSlot(row, col) {
  if (col === 0 || col === 4) {
    const idx = (row * 2 + (col === 4 ? 1 : 0)) % CORNER_VARIANT_POOL.length;
    return CORNER_VARIANT_POOL[idx];
  }
  const idx = (row * 3 + Math.max(0, col - 1)) % MID_VARIANT_POOL.length;
  return MID_VARIANT_POOL[idx];
}

export function tileCenterToWorld(tx, ty, tileSize = TILE_SIZE) {
  return {
    wx: (tx + 0.5) * tileSize,
    wy: (ty + 0.5) * tileSize,
  };
}

export function worldToTile(wx, wy, tileSize = TILE_SIZE) {
  return {
    tx: Math.floor(wx / tileSize),
    ty: Math.floor(wy / tileSize),
  };
}

function makeAnchoredPoint(tx, ty, wx, wy, extra = null) {
  const pt = { tx, ty, wx, wy };
  if (extra && typeof extra === 'object') {
    Object.assign(pt, extra);
  }
  return pt;
}

function makeSeatSpec({
  id,
  tx,
  ty,
  seatWx,
  seatWy,
  entryWx,
  entryWy,
  exitWx = entryWx,
  exitWy = entryWy,
  interactWx = entryWx,
  interactWy = entryWy,
  facing = 'down',
  pose = 'work',
  maskId = null,
  interactType = 'work',
  roomId = null,
  label = '',
  hitRect = null,
  seatKey = null,
  chairFacing = null,
  chairStyle = 'swivel',
  decoupledChair = false,
  stageKey = null,
  seatRole = null,
}) {
  return {
    id,
    tx,
    ty,
    wx: seatWx,
    wy: seatWy,
    entryPoint: { wx: entryWx, wy: entryWy },
    seatPoint: { wx: seatWx, wy: seatWy },
    exitPoint: { wx: exitWx, wy: exitWy },
    interactPt: { wx: interactWx, wy: interactWy },
    facing,
    pose,
    maskId,
    interactType,
    roomId,
    label,
    hitRect,
    seatKey: seatKey || null,
    chairFacing: chairFacing || (facing === 'up' ? 'up' : (facing === 'left' ? 'left' : 'down')),
    chairStyle: chairStyle || 'swivel',
    decoupledChair: Boolean(decoupledChair),
    stageKey: stageKey || null,
    seatRole: seatRole || null,
  };
}

function fillRectGrid(grid, tx, ty, tw, th, kind) {
  const rows = grid.length;
  const cols = rows > 0 ? grid[0].length : 0;
  const x0 = Math.max(0, tx);
  const y0 = Math.max(0, ty);
  const x1 = Math.min(cols, tx + tw);
  const y1 = Math.min(rows, ty + th);
  for (let y = y0; y < y1; y += 1) {
    const row = grid[y];
    for (let x = x0; x < x1; x += 1) {
      row[x] = kind;
    }
  }
}

function carveDoor(grid, side, tx, ty, tw, th) {
  fillRectGrid(grid, tx, ty, tw, th, TILE_KIND.DOOR);
  const tiles = [];
  for (let y = ty; y < ty + th; y += 1) {
    for (let x = tx; x < tx + tw; x += 1) {
      tiles.push({ tx: x, ty: y });
    }
  }
  return { side, tx, ty, tw, th, tiles };
}

function makeDeskRect(grid, tx, ty, tw, th, tileSize, markObstacle = true) {
  if (markObstacle) {
    fillRectGrid(grid, tx, ty, tw, th, TILE_KIND.OBSTACLE);
  }
  return {
    tx,
    ty,
    tw,
    th,
    wx: tx * tileSize,
    wy: ty * tileSize,
    w: tw * tileSize,
    h: th * tileSize,
  };
}

function normalizeBlueprint(blueprint) {
  const rawBp = blueprint && typeof blueprint === 'object' ? blueprint : FALLBACK_BLUEPRINT;
  const bp = localizeBuiltinPipeline(rawBp);
  const rawStages = Array.isArray(bp.stages) && bp.stages.length > 0 ? bp.stages : FALLBACK_BLUEPRINT.stages;
  const seenKeys = new Set();
  const stages = [];
  for (let i = 0; i < rawStages.length; i += 1) {
    const s = rawStages[i];
    if (!s || typeof s !== 'object') continue;
    const key = String(s.key || `stage_${i}`).trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const staffing = s.staffing === 'per_project' || s.staffing === 'terminal' ? s.staffing : 'singleton';
    stages.push({
      key,
      index: stages.length,
      label: String(s.label || key),
      short_label: String(s.short_label || s.label || key),
      room: String(s.room || (staffing === 'per_project' ? 'multi_desk' : staffing === 'terminal' ? 'publish_gate' : 'studio_lab')),
      staffing,
    });
  }
  return {
    id: String(bp.id || FALLBACK_BLUEPRINT.id),
    name: String(bp.name || bp.id || FALLBACK_BLUEPRINT.name),
    stages: stages.length > 0 ? stages : FALLBACK_BLUEPRINT.stages.map((s, idx) => ({ ...s, index: idx })),
  };
}

function normalizeProjects(projects) {
  if (!Array.isArray(projects)) return [];
  const byLower = new Map();
  const out = [];
  for (const item of projects) {
    let id = '';
    let label = '';
    if (typeof item === 'string') {
      id = item.trim();
      label = id;
    } else if (item && typeof item === 'object') {
      id = String(item.id || item.project || '').trim();
      label = String(item.label || item.name || id).trim();
    }
    if (!id) continue;
    const lower = id.toLowerCase();
    const existing = byLower.get(lower);
    if (existing) {
      if ((!existing.label || existing.label === existing.id) && label && label !== id) {
        existing.label = label;
      }
      continue;
    }
    const entry = { id, label: label || id };
    byLower.set(lower, entry);
    out.push(entry);
  }
  return out;
}

const DEPLOY_STAGE_KEYS = new Set(['deploy', 'sre', 'ship']);
const DEPLOY_STAGE_RE = /deploy|sre|部署|維運/i;
const DISPATCH_STAGE_KEYS = new Set(['dispatch', 'triage', 'assign']);
const DISPATCH_STAGE_RE = /dispatch|triage|派工|受理|分流/i;

function isDeploySingletonStage(stage) {
  if (!stage || typeof stage !== 'object') return false;
  const key = String(stage.key || '').trim().toLowerCase();
  if (DEPLOY_STAGE_KEYS.has(key)) return true;
  const text = `${stage.key || ''} ${stage.label || ''} ${stage.short_label || ''}`;
  return DEPLOY_STAGE_RE.test(text);
}

function isDispatchSingletonStage(stage) {
  if (!stage || typeof stage !== 'object') return false;
  const key = String(stage.key || '').trim().toLowerCase();
  if (DISPATCH_STAGE_KEYS.has(key)) return true;
  const text = `${stage.key || ''} ${stage.label || ''} ${stage.short_label || ''}`;
  return DISPATCH_STAGE_RE.test(text);
}

// Single-level Cyber-Penthouse has 3 dedicated functional suites:
//   - top_left:     War / Conference Suite (ALL exec_suite stages, e.g. Chief Dispatcher + Commander sharing War Table!)
//   - top_right:    Review & Design Studio (review_gallery / review)
//   - bottom_right: Frameless All-Glass SRE Server Room (publish_gate / terminal)
// Extra deploy/SRE singleton stages share the SRE Server Room (bottom_right), while other
// extra singleton stages (e.g. studio_lab / test) share Review Studio (or War Room) cleanly
// and project-tagged test tasks still route to the project's Open-Plan pod in getRoomForTask!
function assignOpenPlanSuites(deptStages) {
  const assigned = {
    top_left: null,
    top_left_co_residents: [],
    top_right: null,
    bottom_right: null,
    sharedStages: [], // [{ stage, targetWing }]
  };
  if (deptStages.length === 0) return assigned;

  const remaining = deptStages.slice();

  // 1. Terminal / Publish Gate -> Frameless All-Glass SRE Server Room (bottom_right)
  let termIdx = remaining.findIndex((s) => s.staffing === 'terminal' || s.room === 'publish_gate');
  if (termIdx === -1 && remaining.length >= 2) {
    termIdx = remaining.length - 1;
  }
  if (termIdx >= 0) {
    assigned.bottom_right = remaining.splice(termIdx, 1)[0];
  }

  // 2. ALL Exec Suite stages (e.g. dispatch + spec) -> share War / Conference Suite (top_left).
  // Prefer `spec` (or a non-dispatch exec stage) as the primary room owner so room ID stays `dept:spec`
  // while co-residents (such as `dispatch`) share the same top_left Command Room — never spilling into top_right!
  if (remaining.length > 0) {
    const execStages = [];
    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      if (remaining[i].room === 'exec_suite') {
        execStages.unshift(remaining.splice(i, 1)[0]);
      }
    }
    if (execStages.length > 0) {
      let primaryIdx = execStages.findIndex((s) => String(s.key || '').trim().toLowerCase() === 'spec');
      if (primaryIdx < 0) primaryIdx = execStages.findIndex((s) => !isDispatchSingletonStage(s));
      if (primaryIdx < 0) primaryIdx = 0;
      assigned.top_left = execStages[primaryIdx];
      for (let i = 0; i < execStages.length; i += 1) {
        if (i === primaryIdx) continue;
        assigned.top_left_co_residents.push(execStages[i]);
        assigned.sharedStages.push({ stage: execStages[i], targetWing: 'top_left' });
      }
    } else {
      assigned.top_left = remaining.splice(0, 1)[0];
    }
  }

  // 3. Review Gallery -> Review & Design Studio (top_right)
  if (remaining.length > 0) {
    const revIdx = remaining.findIndex((s) => s.room === 'review_gallery');
    assigned.top_right = remaining.splice(revIdx >= 0 ? revIdx : remaining.length - 1, 1)[0];
  }

  // 4. Any remaining singleton stages: deploy/SRE stages route to bottom_right SRE Server Room;
  // other singleton stages (e.g. studio_lab / test) share Review Studio (or War Room).
  for (let i = 0; i < remaining.length; i += 1) {
    const extra = remaining[i];
    const targetWing = isDeploySingletonStage(extra) && assigned.bottom_right
      ? 'bottom_right'
      : (assigned.top_right ? 'top_right' : (assigned.top_left ? 'top_left' : 'bottom_right'));
    assigned.sharedStages.push({ stage: extra, targetWing });
  }

  return assigned;
}

function makeRoomBase({
  id,
  kind,
  floor = 1,
  wing,
  stageKey = null,
  stageIndex = -1,
  staffing = null,
  roomType = 'studio_lab',
  projectId = null,
  label = '',
  shortLabel = '',
  tx,
  ty,
  tw,
  th,
  wx,
  wy,
  w,
  h,
  tileSize,
}) {
  const rx = Number.isFinite(wx) ? wx : tx * tileSize;
  const ry = Number.isFinite(wy) ? wy : ty * tileSize;
  const rw = Number.isFinite(w) ? w : tw * tileSize;
  const rh = Number.isFinite(h) ? h : th * tileSize;
  return {
    id,
    kind,
    floor,
    wing,
    stageKey,
    stageIndex,
    staffing,
    roomType,
    projectId,
    label,
    shortLabel: shortLabel || label,
    tx,
    ty,
    tw,
    th,
    wx: rx,
    wy: ry,
    w: rw,
    h: rh,
    cx: rx + rw * 0.5,
    cy: ry + rh * 0.5,
    doors: [],
    desks: [],
    seats: [],
    sharedStageKeys: [],
    trayTile: null,
    docStacks: null,
    plaqueAnchor: null,
  };
}

// ============================================================================
// 4x4px Exact 2D Polygon Scanline Rasterizer & Box Colliders (560 x 368)
// ============================================================================

function computePolyBounds(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const x = pts[i][0];
    const y = pts[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function rectToPoly(x, y, w, h) {
  return [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];
}

function createNavBuilder(navCols, navRows) {
  const navGrid = new Uint8Array(navCols * navRows); // 0 = SOLID
  const polyColliders = [];
  const colliders = [];

  const fillNavPolygon = (pts, kind) => {
    if (!Array.isArray(pts) || pts.length < 3) return;
    const { minY, maxY } = computePolyBounds(pts);
    const cy0 = Math.max(0, Math.floor(minY / NAV_CELL));
    const cy1 = Math.min(navRows - 1, Math.floor(maxY / NAV_CELL));
    const n = pts.length;
    const xs = [];

    for (let cy = cy0; cy <= cy1; cy += 1) {
      const py = (cy + 0.5) * NAV_CELL;
      xs.length = 0;
      for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
        const y1 = pts[j][1];
        const y2 = pts[i][1];
        if ((y1 > py) !== (y2 > py)) {
          const x1 = pts[j][0];
          const x2 = pts[i][0];
          xs.push(x1 + ((py - y1) * (x2 - x1)) / (y2 - y1));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      const base = cy * navCols;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xStart = xs[k];
        const xEnd = xs[k + 1];
        const cx0 = Math.max(0, Math.floor(xStart / NAV_CELL));
        const cx1 = Math.min(navCols - 1, Math.floor(xEnd / NAV_CELL));
        for (let cx = cx0; cx <= cx1; cx += 1) {
          const px = (cx + 0.5) * NAV_CELL;
          if (px >= xStart && px <= xEnd) {
            navGrid[base + cx] = kind;
          }
        }
      }
    }
  };

  const fillNavRect = (x, y, w, h, kind) => {
    fillNavPolygon(rectToPoly(x, y, w, h), kind);
  };

  const fillNavBounds = (x0, y0, x1, y1, kind) => {
    fillNavRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0), kind);
  };

  const stampPolyCollider = (id, pts, kind = 'furniture') => {
    const cleanPts = pts.map((p) => [p[0], p[1]]);
    const bounds = computePolyBounds(cleanPts);
    const polyObj = {
      id,
      kind,
      pts: cleanPts,
      minX: bounds.minX,
      minY: bounds.minY,
      maxX: bounds.maxX,
      maxY: bounds.maxY,
      x: bounds.minX,
      y: bounds.minY,
      w: bounds.maxX - bounds.minX,
      h: bounds.maxY - bounds.minY,
    };
    polyColliders.push(polyObj);
    colliders.push(polyObj);
    fillNavPolygon(cleanPts, NAV_KIND.SOLID);
    return polyObj;
  };

  const stampBoundsCollider = (id, x0, y0, x1, y1, kind = 'furniture') => {
    return stampPolyCollider(id, rectToPoly(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)), kind);
  };

  return {
    navGrid,
    polyColliders,
    colliders,
    fillNavPolygon,
    fillNavRect,
    fillNavBounds,
    stampPolyCollider,
    stampBoundsCollider,
  };
}

// ============================================================================
// Single-Level Cyber-Penthouse Room Populators (2240 x 1472)
// ============================================================================

function populateBossSuite(grid, tileSize) {
  // Top-Center Frameless Glass Boss Executive Suite: x=634..1118, y=292..574 (tx=20..34, ty=9..17)
  fillRectGrid(grid, 20, 9, 15, 9, TILE_KIND.BOSS_FLOOR);

  const room = makeRoomBase({
    id: 'boss',
    kind: 'boss',
    floor: 1,
    wing: 'top_center',
    roomType: 'boss_suite',
    label: tr('office.room.boss'),
    shortLabel: tr('office.room.boss'),
    tx: 20,
    ty: 9,
    tw: 15,
    th: 9,
    wx: 634,
    wy: 292,
    w: 484,
    h: 282,
    tileSize,
  });

  // Desk obstacle on coarse grid (leaves north seat strip ty=9..10 & south open walkway ty=15..17 clear!)
  room.desks.push(makeDeskRect(grid, 25, 12, 7, 3, tileSize));
  // Wide open glass double doorway center (876, 574) -> tx=25..29, ty=17
  room.doors.push(carveDoor(grid, 'south', 25, 17, 5, 1));

  // Boss Executive Desk interactive station behind mahogany desk (occluded by v2_boss_desk!). The seat is tucked
  // into the desk's north edge so the chair base and legs disappear behind the desk instead of floating above it.
  const bossDeskStation = makeSeatSpec({
    id: 'boss_desk',
    tx: 28,
    ty: 11,
    seatWx: 902,
    seatWy: 396,
    entryWx: 902,
    entryWy: 352,
    exitWx: 902,
    exitWy: 352,
    facing: 'down',
    pose: 'boss_desk',
    maskId: 'v2_boss_desk',
    interactType: 'boss_desk',
    roomId: 'boss',
    label: tr('office.room.boss_desk'),
    hitRect: { x: 786, y: 340, w: 232, h: 134 },
    seatKey: 'v2:boss_desk',
    chairFacing: 'down',
    chairStyle: 'exec',
    decoupledChair: false,
  });

  // Boss spawns standing cleanly at front walkway (876, 518) so pressing S / Down walks STRAIGHT out onto the Open-Plan floor!
  const bossSpawnTile = makeAnchoredPoint(27, 16, 876, 518, {
    id: 'boss_spawn',
    facing: 'down',
    pose: 'idle',
    maskId: null,
    interactType: 'walk',
    entryPoint: { wx: 876, wy: 518 },
    seatPoint: { wx: 876, wy: 518 },
    exitPoint: { wx: 876, wy: 518 },
  });

  room.seats.push(bossDeskStation);
  room.trayTile = makeAnchoredPoint(24, 16, 774, 524);
  room.docStacks = {
    queued: makeAnchoredPoint(24, 15, 760, 502),
    blocked: makeAnchoredPoint(31, 15, 1020, 502),
  };
  // Nameplate (anchor = top centre) hung on the transom of the glass front, in the bay left of the desk so it never
  // covers the seated Boss; level with the war / review room nameplates.
  room.plaqueAnchor = { x: 796, y: SUITE_PLAQUE_Y };

  return { bossRoom: room, bossSpawnTile, bossDeskStation };
}

function populateWarSuite(grid, stage, tileSize, coResidents = []) {
  // Top-Left Frameless Glass War / Conference Suite: x=246..622, y=292..574 (tx=8..19, ty=9..17)
  fillRectGrid(grid, 8, 9, 12, 9, TILE_KIND.ROOM_FLOOR);

  const coList = Array.isArray(coResidents) ? coResidents.filter(Boolean) : [];
  const hasDualExecSeats = coList.length > 0;
  const kind = stage.staffing === 'terminal' ? 'terminal' : 'dept';
  const room = makeRoomBase({
    id: `dept:${stage.key}`,
    kind,
    floor: 1,
    wing: 'top_left',
    stageKey: stage.key,
    stageIndex: stage.index,
    staffing: stage.staffing,
    roomType: stage.room,
    label: stage.label || tr('office.room.war_room'),
    shortLabel: stage.short_label || tr('office.room.war_room_short'),
    tx: 8,
    ty: 9,
    tw: 12,
    th: 9,
    wx: 246,
    wy: 292,
    w: 376,
    h: 282,
    tileSize,
  });

  room.desks.push(makeDeskRect(grid, 11, 11, 6, 4, tileSize));
  room.doors.push(carveDoor(grid, 'south', 11, 17, 4, 1));
  room.wallDisplayRect = { ...WAR_SCREEN_RECT };
  room.hasDualSeats = hasDualExecSeats;
  room.coResidentStages = coList.map((s) => ({
    key: s.key,
    label: s.label || s.key,
    shortLabel: s.short_label || s.label || s.key,
    role: isDispatchSingletonStage(s) ? 'dispatcher' : 'commander',
  }));

  if (hasDualExecSeats) {
    // Dual-seat Command Room along the inner (north) edge of the tactical console table (`v2_war_table`, sortY 476):
    //   - seats[0] (left-inner):  Chief Dispatcher (`dept:dispatch`) at (428, 406), west-aisle interactPt (332, 406)
    //   - seats[1] (right-inner): Commander (`dept:spec`)            at (504, 406), east-aisle interactPt (576, 406)
    // Both faces sit cleanly BELOW the glass door header rail (y=309..317) and Chief Dispatcher sits centered inside
    // the clear glass door pane (x=402..464) with zero vertical seam crossing the face; 76px center-to-center spacing
    // keeps seatedHeadBox completely non-overlapping, both behind `v2_war_table` and clear of the back-wall plaque,
    // with distinct reachable Boss walk-up anchors within 96px of each seat (>145px from sibling).
    const leftStage = coList.find((s) => isDispatchSingletonStage(s)) || coList[0];
    const leftRole = isDispatchSingletonStage(leftStage) ? 'dispatcher' : 'commander';
    room.seats.push(
      makeSeatSpec({
        id: `${room.id}:seat:0`,
        tx: 13,
        ty: 10,
        seatWx: 428,
        seatWy: 400,
        entryWx: 332,
        entryWy: 400,
        interactWx: 332,
        interactWy: 400,
        facing: 'down',
        pose: 'work',
        maskId: 'v2_war_table',
        roomId: room.id,
        label: leftStage.label || tr('office.room.dispatch'),
        seatKey: 'v2:war_chair_dispatch',
        chairFacing: 'down',
        chairStyle: 'swivel',
        decoupledChair: false,
        stageKey: leftStage.key,
        seatRole: leftRole,
      }),
      makeSeatSpec({
        id: `${room.id}:seat:1`,
        tx: 16,
        ty: 10,
        seatWx: 504,
        seatWy: 400,
        entryWx: 576,
        entryWy: 400,
        interactWx: 576,
        interactWy: 400,
        facing: 'down',
        pose: 'work',
        maskId: 'v2_war_table',
        roomId: room.id,
        label: stage.label || tr('office.room.war_room'),
        seatKey: 'v2:war_chair_1',
        chairFacing: 'down',
        chairStyle: 'swivel',
        decoupledChair: false,
        stageKey: stage.key,
        seatRole: 'commander',
      }),
      makeSeatSpec({
        id: `${room.id}:seat:2`,
        tx: 14,
        ty: 16,
        seatWx: 448,
        seatWy: 520,
        entryWx: 448,
        entryWy: 548,
        interactWx: 448,
        interactWy: 548,
        facing: 'up',
        pose: 'work',
        maskId: null,
        roomId: room.id,
        seatKey: 'v2:war_chair_0',
        chairFacing: 'up',
        chairStyle: 'swivel',
        decoupledChair: false,
      }),
    );
  } else {
    // Single-exec blueprint (e.g. content-studio, ops-desk, 6-stage legacy):
    // seats[0] sits centered on the inner (north) side of v2_war_table facing out.
    room.seats.push(
      makeSeatSpec({
        id: `${room.id}:seat:0`,
        tx: 14,
        ty: 10,
        seatWx: 448,
        seatWy: 396,
        entryWx: 320,
        entryWy: 360,
        interactWx: 320,
        interactWy: 360,
        facing: 'down',
        pose: 'work',
        maskId: 'v2_war_table',
        roomId: room.id,
        seatKey: 'v2:war_chair_1',
        chairFacing: 'down',
        chairStyle: 'swivel',
        decoupledChair: false,
        stageKey: stage.key,
        seatRole: 'commander',
      }),
      makeSeatSpec({
        id: `${room.id}:seat:1`,
        tx: 14,
        ty: 16,
        seatWx: 448,
        seatWy: 520,
        entryWx: 448,
        entryWy: 548,
        interactWx: 448,
        interactWy: 548,
        facing: 'up',
        pose: 'work',
        maskId: null,
        roomId: room.id,
        seatKey: 'v2:war_chair_0',
        chairFacing: 'up',
        chairStyle: 'swivel',
        decoupledChair: false,
      }),
    );
  }

  room.trayTile = makeAnchoredPoint(17, 16, 560, 524);
  room.docStacks = {
    queued: makeAnchoredPoint(17, 15, 574, 496),
    blocked: makeAnchoredPoint(10, 15, 312, 496),
  };
  // Back-wall nameplate centered directly beneath the wall display; its body ends above both seated heads.
  room.plaqueAnchor = { x: WAR_SCREEN_RECT.x + WAR_SCREEN_RECT.w * 0.5, y: WAR_SCREEN_RECT.y + WAR_SCREEN_RECT.h + 1 };

  return room;
}

function populateReviewStudio(grid, stage, tileSize) {
  // Top-Right Frameless Glass Review & Design Studio: x=1132..1618, y=292..574 (tx=35..49, ty=9..17)
  fillRectGrid(grid, 35, 9, 15, 9, TILE_KIND.ROOM_FLOOR);

  const kind = stage.staffing === 'terminal' ? 'terminal' : 'dept';
  const room = makeRoomBase({
    id: `dept:${stage.key}`,
    kind,
    floor: 1,
    wing: 'top_right',
    stageKey: stage.key,
    stageIndex: stage.index,
    staffing: stage.staffing,
    roomType: stage.room,
    label: stage.label || tr('office.room.review'),
    shortLabel: stage.short_label || tr('office.room.review_short'),
    tx: 35,
    ty: 9,
    tw: 15,
    th: 9,
    wx: 1132,
    wy: 292,
    w: 486,
    h: 282,
    tileSize,
  });

  room.desks.push(makeDeskRect(grid, 39, 12, 7, 3, tileSize));
  room.doors.push(carveDoor(grid, 'south', 41, 17, 5, 1));
  room.whiteboardRect = { ...REVIEW_BOARD_RECT };

  // seats[0] = inner (north) side of the glass review table, facing OUT toward the concourse/camera.
  // seatWy=418 tucks the reviewer against the table: legs show through the semi-transparent v2_review_table glass
  // (y=376.., sortY 488), the upper body rests at the table edge and the face stays below the door header rail
  // (y=309..317). Dept agents always take seats[0]; seats[1] (outer side) draws no standalone empty chair because
  // it sat right behind the door handles. Entry is legal floor west of the table.
  room.seats.push(
    makeSeatSpec({
      id: `${room.id}:seat:0`,
      tx: 42,
      ty: 10,
      seatWx: 1352,
      seatWy: 418,
      entryWx: 1220,
      entryWy: 368,
      facing: 'down',
      pose: 'work',
      maskId: 'v2_review_table',
      roomId: room.id,
      seatKey: 'v2:review_chair_1',
      chairFacing: 'down',
      chairStyle: 'swivel',
      decoupledChair: false,
    }),
    makeSeatSpec({
      id: `${room.id}:seat:1`,
      tx: 42,
      ty: 16,
      seatWx: 1352,
      seatWy: 520,
      entryWx: 1352,
      entryWy: 548,
      facing: 'up',
      pose: 'work',
      maskId: null,
      roomId: room.id,
      seatKey: 'v2:review_chair_0',
      chairFacing: 'up',
      chairStyle: 'swivel',
      decoupledChair: false,
    }),
  );

  room.trayTile = makeAnchoredPoint(46, 16, 1500, 524);
  room.docStacks = {
    queued: makeAnchoredPoint(46, 15, 1528, 496),
    blocked: makeAnchoredPoint(37, 15, 1196, 496),
  };
  // Plaque (18px tall) sits on the table's front edge: below the seated reviewer, above the door handles (y=463..507).
  // Transom bay left of the reviewer, clear of the whiteboard above and of raised arms below
  room.plaqueAnchor = { x: 1228, y: SUITE_PLAQUE_Y };

  return room;
}

function populateSreShowcaseRoom(grid, stage, tileSize) {
  // Bottom-Right Frameless All-Glass Showcase SRE Server Room: x=1398..2152, y=1060..1404 (tx=44..67, ty=33..43)
  fillRectGrid(grid, 44, 33, 24, 11, TILE_KIND.ROOM_FLOOR);

  const kind = stage.staffing === 'terminal' ? 'terminal' : 'dept';
  const room = makeRoomBase({
    id: `dept:${stage.key}`,
    kind,
    floor: 1,
    wing: 'bottom_right',
    stageKey: stage.key,
    stageIndex: stage.index,
    staffing: stage.staffing,
    roomType: stage.room,
    label: stage.label || tr('office.room.sre'),
    shortLabel: stage.short_label || tr('office.room.sre_short'),
    tx: 44,
    ty: 33,
    tw: 24,
    th: 11,
    wx: 1398,
    wy: 1060,
    w: 754,
    h: 344,
    tileSize,
  });

  // Curved 3-Monitor SRE Console & East-Wall Server Racks
  room.desks.push(makeDeskRect(grid, 45, 36, 7, 4, tileSize));
  room.desks.push(makeDeskRect(grid, 63, 35, 5, 9, tileSize));
  // Wide open frameless glass west doorway (y=1168..1344 -> ty=37..42 at tx=43..44)
  room.doors.push(carveDoor(grid, 'west', 43, 38, 2, 5));

  room.seats.push(
    makeSeatSpec({
      id: `${room.id}:seat:0`,
      tx: 48,
      ty: 40,
      seatWx: 1558,
      seatWy: 1272,
      entryWx: 1558,
      entryWy: 1320,
      facing: 'up',
      pose: 'work',
      maskId: null,
      roomId: room.id,
      seatKey: 'v2:sre_chair_0',
      chairFacing: 'up',
      chairStyle: 'swivel',
      decoupledChair: true,
    }),
    makeSeatSpec({
      id: `${room.id}:seat:1`,
      tx: 58,
      ty: 40,
      seatWx: 1896,
      seatWy: 1312,
      entryWx: 1896,
      entryWy: 1312,
      facing: 'right',
      pose: 'idle',
      maskId: null,
      roomId: room.id,
      decoupledChair: false,
    }),
  );

  room.trayTile = makeAnchoredPoint(54, 41, 1744, 1328);
  room.docStacks = {
    queued: makeAnchoredPoint(55, 42, 1786, 1358),
    blocked: makeAnchoredPoint(52, 42, 1684, 1358),
  };
  room.plaqueAnchor = { x: 1775, y: 1066 };

  return room;
}

function populateBreakLoungeAndBalcony(grid, tileSize) {
  // Mid-Right Open Break Lounge, Espresso Island, HUGE 256x144 Cinema TV & Mailroom (tx=40..66, ty=20..32)
  fillRectGrid(grid, 40, 20, 27, 13, TILE_KIND.LOUNGE_FLOOR);
  // Top-Right Outdoor Night Skyline Balcony (tx=51..63, ty=10..17)
  fillRectGrid(grid, 51, 10, 12, 8, TILE_KIND.BALCONY_FLOOR);

  const room = makeRoomBase({
    id: 'lounge',
    kind: 'lounge',
    floor: 1,
    wing: 'atrium',
    roomType: 'atrium_lounge',
    label: tr('office.room.lounge'),
    shortLabel: tr('office.room.lounge'),
    tx: 40,
    ty: 20,
    tw: 27,
    th: 13,
    wx: 1276,
    wy: 640,
    w: 868,
    h: 408,
    tileSize,
  });

  const patioDoor = carveDoor(grid, 'south', 55, 17, 5, 1);
  room.doors.push(patioDoor);

  const furniture = [];
  const addFurn = (kind, fx, fy, fw, fh) => {
    const rect = makeDeskRect(grid, fx, fy, fw, fh, tileSize, false);
    furniture.push({ kind, ...rect });
    room.desks.push(rect);
    return rect;
  };
  addFurn('coffee_bar', 40, 25, 4, 8);
  addFurn('tv_monolith', 49, 18, 10, 8);
  addFurn('sofa', 51, 29, 8, 3);
  addFurn('nap_bed', 61, 23, 4, 6);
  const mailCounter = addFurn('mailroom_counter', 63, 29, 4, 4);

  // Mailroom courier home beside Parcel Desk (1976, 1004)
  const mailroomClerk = makeAnchoredPoint(61, 31, 1976, 1004, {
    id: 'mail_clerk',
    facing: 'left',
    pose: 'mailroom',
    maskId: null,
    interactType: 'mailroom',
    entryPoint: { wx: 1948, wy: 1004 },
    seatPoint: { wx: 1976, wy: 1004 },
    exitPoint: { wx: 1948, wy: 1004 },
  });
  const mailroomTile = makeAnchoredPoint(60, 31, 1948, 1004, {
    facing: 'left',
  });
  room.trayTile = mailroomTile;
  room.docStacks = {
    queued: makeAnchoredPoint(60, 30, 1938, 976),
    blocked: makeAnchoredPoint(60, 32, 1938, 1030),
  };
  room.plaqueAnchor = { x: 1718, y: 614 };

  // Pixel-calibrated Break Lounge + Outdoor Balcony Stations (2240 x 1472)
  const loungeStations = [
    {
      id: 'lounge_coffee_1',
      kind: 'coffee',
      activity: 'coffee',
      interactType: 'coffee',
      roomId: 'lounge',
      label: tr('office.room.coffee'),
      tx: 45,
      ty: 27,
      wx: 1432,
      wy: 862,
      entryPoint: { wx: 1492, wy: 862 },
      seatPoint: { wx: 1432, wy: 862 },
      exitPoint: { wx: 1492, wy: 862 },
      facing: 'left',
      pose: 'coffee',
      maskId: null,
      hitRect: { x: 1408, y: 800, w: 58, h: 66 },
    },
    {
      id: 'lounge_coffee_2',
      kind: 'coffee',
      activity: 'coffee',
      interactType: 'coffee',
      roomId: 'lounge',
      label: tr('office.room.coffee'),
      tx: 45,
      ty: 29,
      wx: 1442,
      wy: 920,
      entryPoint: { wx: 1498, wy: 920 },
      seatPoint: { wx: 1442, wy: 920 },
      exitPoint: { wx: 1498, wy: 920 },
      facing: 'left',
      pose: 'coffee',
      maskId: null,
      hitRect: { x: 1416, y: 860, w: 58, h: 66 },
    },
    {
      id: 'lounge_coffee_3',
      kind: 'coffee',
      activity: 'coffee',
      interactType: 'coffee',
      roomId: 'lounge',
      label: tr('office.room.coffee'),
      tx: 46,
      ty: 31,
      wx: 1452,
      wy: 980,
      entryPoint: { wx: 1508, wy: 980 },
      seatPoint: { wx: 1452, wy: 980 },
      exitPoint: { wx: 1508, wy: 980 },
      facing: 'left',
      pose: 'coffee',
      maskId: null,
      hitRect: { x: 1424, y: 920, w: 58, h: 70 },
    },
    {
      id: 'lounge_tv_1',
      kind: 'tv',
      activity: 'tv',
      interactType: 'tv',
      roomId: 'lounge',
      label: tr('office.room.sofa'),
      tx: 53,
      ty: 30,
      wx: 1696,
      wy: 956,
      entryPoint: { wx: 1696, wy: 1052 },
      seatPoint: { wx: 1696, wy: 956 },
      exitPoint: { wx: 1696, wy: 1052 },
      facing: 'up',
      pose: 'tv',
      maskId: 'v2_sofa_backrest',
      hitRect: { x: 1618, y: 932, w: 136, h: 94 },
    },
    {
      id: 'lounge_tv_2',
      kind: 'tv',
      activity: 'tv',
      interactType: 'tv',
      roomId: 'lounge',
      label: tr('office.room.sofa'),
      tx: 57,
      ty: 30,
      wx: 1812,
      wy: 956,
      entryPoint: { wx: 1812, wy: 1052 },
      seatPoint: { wx: 1812, wy: 956 },
      exitPoint: { wx: 1812, wy: 1052 },
      facing: 'up',
      pose: 'tv',
      maskId: 'v2_sofa_backrest',
      hitRect: { x: 1756, y: 932, w: 144, h: 94 },
    },
    {
      id: 'lounge_nap_1',
      kind: 'nap',
      activity: 'nap',
      interactType: 'nap',
      roomId: 'lounge',
      label: tr('office.room.nap'),
      tx: 63,
      ty: 27,
      wx: 2006,
      wy: 868,
      entryPoint: { wx: 1916, wy: 868 },
      seatPoint: { wx: 2006, wy: 868 },
      exitPoint: { wx: 1916, wy: 868 },
      facing: 'down',
      pose: 'nap',
      maskId: 'v2_nap_blanket',
      hitRect: { x: 1944, y: 744, w: 132, h: 192 },
    },
    {
      id: 'lounge_smoke_1',
      kind: 'smoke',
      activity: 'smoke',
      interactType: 'smoke',
      roomId: 'lounge',
      label: tr('office.room.balcony_night'),
      tx: 58,
      ty: 12,
      wx: 1876,
      wy: 396,
      entryPoint: { wx: 1840, wy: 444 },
      seatPoint: { wx: 1876, wy: 396 },
      exitPoint: { wx: 1840, wy: 444 },
      facing: 'up',
      pose: 'smoke',
      maskId: 'v2_top_glass',
      hitRect: { x: 1826, y: 326, w: 94, h: 140 },
    },
    {
      id: 'lounge_watercooler_1',
      kind: 'watercooler',
      activity: 'watercooler',
      interactType: 'watercooler',
      roomId: 'lounge',
      label: tr('office.room.balcony_bar'),
      tx: 55,
      ty: 13,
      wx: 1770,
      wy: 446,
      entryPoint: { wx: 1800, wy: 496 },
      seatPoint: { wx: 1770, wy: 446 },
      exitPoint: { wx: 1800, wy: 496 },
      facing: 'left',
      pose: 'watercooler',
      maskId: 'v2_top_glass',
      hitRect: { x: 1656, y: 348, w: 146, h: 196 },
    },
  ];

  room.seats = loungeStations.map((s) => ({
    id: s.id,
    tx: s.tx,
    ty: s.ty,
    wx: s.wx,
    wy: s.wy,
    entryPoint: { ...s.entryPoint },
    seatPoint: { ...s.seatPoint },
    exitPoint: { ...s.exitPoint },
    facing: s.facing,
    pose: s.pose,
    maskId: s.maskId,
    interactType: s.interactType,
  }));

  room.balcony = {
    tx: 51,
    ty: 10,
    tw: 12,
    th: 8,
    wx: 1644,
    wy: 316,
    w: 384,
    h: 258,
    door: patioDoor,
    doorWorld: { x: 1836, y: 574, xMin: 1764, xMax: 1908 },
    boothInteriorTile: makeAnchoredPoint(57, 14, 1836, 444),
    plaqueAnchor: { x: 1736, y: SUITE_PLAQUE_Y },
  };

  room.mailroom = {
    id: 'mailroom_1',
    counter: mailCounter,
    tile: mailroomTile,
    clerk: mailroomClerk,
    wx: 1976,
    wy: 1004,
  };
  room.furniture = furniture;
  room.loungeStations = loungeStations;

  return {
    loungeRoom: room,
    loungeSpots: loungeStations,
    loungeStations,
    mailroomTile,
    mailroomClerkAnchor: mailroomClerk,
  };
}

function buildCounterRectForSlot(slot) {
  const stand = slot.facing === 'down' ? POD_COUNTER_STAND.south : POD_COUNTER_STAND.north;
  return { x: slot.x + stand.x, y: slot.y + stand.y, w: stand.w, h: stand.h };
}

function buildSeatSpecForIslandSlot(roomId, seatIdx, slot, tileSize) {
  const sTile = worldToTile(slot.seatWx, slot.seatWy, tileSize);
  return makeSeatSpec({
    id: `${roomId}:seat:${seatIdx}`,
    tx: sTile.tx,
    ty: sTile.ty,
    seatWx: slot.seatWx,
    seatWy: slot.seatWy,
    entryWx: slot.entryWx,
    entryWy: slot.entryWy,
    facing: slot.facing,
    pose: 'work',
    maskId: slot.hasFg ? slot.fgProp : null,
    roomId,
    seatKey: `v2:pod:${slot.slotId}`,
    chairFacing: slot.chairFacing,
    chairStyle: 'swivel',
    decoupledChair: true,
  });
}

function populateOpenPlanPodRoom(grid, entry, assignedSlots, multiPerProjectStage, tileSize) {
  const primarySlot = assignedSlots[0];
  const { row, col, tx, ty, tw, th, x, y, w, h, facing, podStyle, hasFg, fgProp, fgSortY, seatWx, seatWy, entryWx, entryWy } = primarySlot;

  const stage = entry.stage;
  const project = entry.project;
  const podRect = { x, y, w, h };
  const counterRect = buildCounterRectForSlot(primarySlot);

  const isDown = facing === 'down';
  const roomWx = x - 4;
  const roomWy = isDown ? y - 56 : y;
  const roomW = w + 8;
  const roomH = isDown ? h + 42 : h + 42;
  const doorSide = isDown ? 'north' : 'south';
  const trayWx = entryWx;
  const trayWy = entryWy;
  const queuedPt = [x + 28, isDown ? y - 14 : y + h + 16];
  const blockedPt = [x + w - 28, isDown ? y - 14 : y + h + 16];
  const plaqueAnchor = { x: x + w * 0.5, y: isDown ? y - 22 : y - 10 };

  for (const sl of assignedSlots) {
    fillRectGrid(grid, sl.tx, sl.ty, sl.tw, sl.th, TILE_KIND.ROOM_FLOOR);
  }

  const room = makeRoomBase({
    id: `project:${stage.key}:${project.id}`,
    kind: 'project',
    floor: 1,
    wing: 'open_floor',
    stageKey: stage.key,
    stageIndex: stage.index,
    staffing: 'per_project',
    roomType: 'multi_desk',
    projectId: project.id,
    label: multiPerProjectStage ? `${project.label} · ${stage.short_label}` : project.label,
    shortLabel: project.id,
    tx,
    ty,
    tw,
    th,
    wx: roomWx,
    wy: roomWy,
    w: roomW,
    h: roomH,
    tileSize,
  });

  room.podIndex = OPEN_PLAN_POD_SLOTS.indexOf(primarySlot);
  room.slotId = primarySlot.slotId;
  room.podRow = row;
  room.podCol = col;
  room.podFacing = facing;
  room.podStyle = podStyle;
  room.podHasFg = hasFg;
  room.podFgProp = fgProp;
  room.podFgSortY = fgSortY;
  room.podRect = podRect;
  room.extraPodRects = assignedSlots.slice(1).map((sl) => ({
    wx: sl.x - 4,
    wy: sl.facing === 'down' ? sl.y - 56 : sl.y,
    w: sl.w + 8,
    h: sl.h + 42,
  }));
  room.counterRect = counterRect;
  room.seatPoint = { x: seatWx, y: seatWy, wx: seatWx, wy: seatWy };
  room.entryPoint = { x: entryWx, y: entryWy, wx: entryWx, wy: entryWy };

  const entryTile = worldToTile(entryWx, entryWy, tileSize);
  room.doors.push({
    side: doorSide,
    tx: entryTile.tx,
    ty: entryTile.ty,
    tw: 1,
    th: 1,
    tiles: [{ tx: entryTile.tx, ty: entryTile.ty }],
  });

  const trayTilePos = worldToTile(trayWx, trayWy, tileSize);
  room.trayTile = makeAnchoredPoint(trayTilePos.tx, trayTilePos.ty, trayWx, trayWy);
  const qTile = worldToTile(queuedPt[0], queuedPt[1], tileSize);
  const bTile = worldToTile(blockedPt[0], blockedPt[1], tileSize);
  room.docStacks = {
    queued: makeAnchoredPoint(qTile.tx, qTile.ty, queuedPt[0], queuedPt[1]),
    blocked: makeAnchoredPoint(bTile.tx, bTile.ty, blockedPt[0], blockedPt[1]),
  };
  room.plaqueAnchor = plaqueAnchor;

  for (let si = 0; si < assignedSlots.length; si += 1) {
    room.seats.push(buildSeatSpecForIslandSlot(room.id, si, assignedSlots[si], tileSize));
  }

  return room;
}

function buildPrecisionNavLayer(nav, { projectPods }) {
  // =========================================================================
  // A. Exact 2240 x 1472 Walkable Polygons (560 x 368 4px navGrid)
  // =========================================================================

  // 1. Top 4 Glass Suites & Outdoor Night Skyline Balcony + Wide 120..144px Doorways
  // FLOOR north edges follow the painted wall foot (war/boss y=340, review y=356) so nobody stands on wall art.
  nav.fillNavBounds(248, 340, 620, 566, NAV_KIND.FLOOR);
  nav.fillNavBounds(342, 560, 462, 586, NAV_KIND.DOOR); // War Room open double glass door (120px)

  nav.fillNavBounds(636, 340, 1116, 566, NAV_KIND.FLOOR);
  nav.fillNavBounds(804, 560, 948, 586, NAV_KIND.DOOR); // Boss Suite open double glass door (144px)

  nav.fillNavBounds(1134, 356, 1616, 566, NAV_KIND.FLOOR);
  nav.fillNavBounds(1308, 560, 1452, 586, NAV_KIND.DOOR); // Review Studio open double glass door (144px)

  nav.fillNavBounds(1646, 320, 2024, 566, NAV_KIND.FLOOR);
  nav.fillNavBounds(1764, 560, 1908, 586, NAV_KIND.DOOR); // Outdoor Balcony sliding patio door (144px)

  // 2. Dark Charcoal Terrazzo Concourse (connects Scenic Elevator, all 4 top suites, and open lower floor!)
  nav.fillNavPolygon([
    [232, 574],
    [2034, 574],
    [2060, 696],
    [206, 696],
  ], NAV_KIND.CORRIDOR);

  // 3. Main Lower Penthouse Trapezoid (Honey-Walnut Open Floor + Break Lounge + SRE Glass Room)
  nav.fillNavPolygon([
    [248, 692],
    [2054, 692],
    [2152, 1400],
    [76, 1400],
  ], NAV_KIND.FLOOR);

  // Subtle corridor-preference lanes so A* takes crisp natural architectural paths
  // (None of these lanes may overlap the lounge back wall x=1256..2060, y=696..816; the balcony is reached
  //  through the concourse behind the TV monolith, not through a lane painted on the wall.)
  nav.fillNavBounds(240, 696, 1256, 744, NAV_KIND.CORRIDOR);     // Upper open apron (west of lounge back wall)
  nav.fillNavBounds(1176, 696, 1276, 1396, NAV_KIND.CORRIDOR);   // Main central north-south spine (100px!)
  nav.fillNavBounds(1426, 816, 1550, 1182, NAV_KIND.CORRIDOR);   // Lounge-west walkway (124px, south of back wall)
  nav.fillNavBounds(1396, 1032, 1988, 1182, NAV_KIND.CORRIDOR);  // Behind-SRE-glass walkway!
  nav.fillNavBounds(1378, 1204, 1422, 1396, NAV_KIND.DOOR);      // Wide open frameless glass SRE west doorway!

  // =========================================================================
  // B. Exact Polygon Outer Window Walls, Thin Glass Floor Tracks & Furniture
  // =========================================================================

  // 1. Slanted Outer Skyline Window Walls (exact convex polygons -> crisp outward wall-slide normals!)
  nav.stampPolyCollider('outer_left_concourse', [[0, 560], [228, 560], [204, 696], [0, 696]], 'outer_wall');
  nav.stampPolyCollider('outer_left_window', [[0, 692], [248, 692], [74, 1404], [0, 1404]], 'outer_wall');
  nav.stampPolyCollider('outer_right_window', [[2054, 692], [2240, 692], [2240, 1404], [2154, 1404]], 'outer_wall');

  // Slanted Left Planters & Corner Potted Plant
  nav.stampPolyCollider('left_planter_top', [[196, 874], [238, 874], [204, 1020], [162, 1020]], 'furniture');
  nav.stampPolyCollider('left_planter_bot', [[158, 1030], [198, 1030], [162, 1184], [122, 1184]], 'furniture');
  nav.stampBoundsCollider('left_corner_plant', 82, 1264, 166, 1396, 'furniture');

  // 2. Top Suite Interior Dividers & Thin Frameless Glass Floor Tracks (y=566..580 ONLY!)
  nav.stampBoundsCollider('div_war_boss', 622, 292, 634, 580, 'glass_wall');
  nav.stampBoundsCollider('div_boss_review', 1118, 292, 1132, 580, 'glass_wall');
  nav.stampBoundsCollider('div_review_balcony', 1618, 292, 1644, 580, 'glass_wall');

  nav.stampBoundsCollider('top_glass_war_l', 246, 566, 342, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_war_r', 462, 566, 622, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_boss_l', 634, 566, 804, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_boss_r', 948, 566, 1118, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_rev_l', 1132, 566, 1308, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_rev_r', 1452, 566, 1618, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_balc_l', 1644, 566, 1764, 580, 'glass_wall');
  nav.stampBoundsCollider('top_glass_balc_r', 1908, 566, 2028, 580, 'glass_wall');

  // 3. Top Suites & Outdoor Balcony Furniture
  // War table top edge is flush with the wall foot (y=340): the glass top's far edge (art y~330) overlaps the
  // wall, so there is no floor behind it — a 12px strip there was walkable for paths yet unstandable for the Boss.
  // The collider follows the tactical console art (x 354..549, feet at y 468) with the usual few px of skirt.
  nav.stampBoundsCollider('war_table', 354, 340, 550, 476, 'furniture');
  nav.stampBoundsCollider('boss_credenza', 640, 326, 736, 508, 'furniture');
  nav.stampBoundsCollider('boss_desk', 786, 366, 1018, 474, 'furniture');
  nav.stampBoundsCollider('boss_plant', 1044, 306, 1102, 376, 'furniture');
  // Divergence meter side table on the concourse: only the foot of the table blocks (88 x 40). It keeps 38px to the
  // Boss doorway frame (x=948), 44px to the east divider (x=1118) and 76px of concourse to the south.
  nav.stampBoundsCollider('divergence_table', 986, 580, 1074, 620, 'furniture');
  nav.stampBoundsCollider('review_table', 1236, 376, 1468, 488, 'furniture');
  nav.stampBoundsCollider('balcony_bar', 1644, 344, 1744, 544, 'furniture');
  nav.stampBoundsCollider('balcony_ashtray', 1854, 322, 1892, 374, 'furniture');
  nav.stampBoundsCollider('balcony_planter', 1918, 316, 2028, 556, 'furniture');

  // 4. Open Break Lounge, Espresso Island, Cinema TV Monolith, Sofa, Nap Daybed & Mailroom
  nav.stampBoundsCollider('espresso_bar', 1280, 782, 1422, 1036, 'furniture');
  // Cream retaining wall under the raised concourse (art x~1260..2045, y~700..815) is SOLID, not floor.
  nav.stampBoundsCollider('lounge_back_wall', 1256, 696, 2060, 816, 'furniture');
  // TV monolith: top edge y=696 keeps the concourse BEHIND the TV (y=576..696) walkable so the balcony door keeps
  // its full ~130px Boss-passable width; bottom edge y=902 is a front buffer so a ~100px-tall sprite can never
  // stand where the DOM YouTube iframe (LOUNGE_TV_RECT bottom y=802) would cover its upper body.
  // Left edge x=1544 gives 14px buffer before wood slats (x=1558) so Boss standing left of TV never clips face/shoulder.
  nav.stampBoundsCollider('tv_monolith', 1544, 696, 1880, 902, 'furniture');
  // Coffee table bottom y=934 meets the sofa top: no 16px slot between them for a TV-front click to snap into.
  nav.stampBoundsCollider('coffee_table', 1652, 868, 1826, 934, 'furniture');
  nav.stampBoundsCollider('charcoal_sofa', 1612, 934, 1900, 1026, 'furniture');
  // Right edge x=2100 reaches the slanted window wall so no isolated walkable pocket remains east of the bed.
  nav.stampBoundsCollider('nap_daybed', 1944, 744, 2100, 936, 'furniture');
  nav.stampBoundsCollider('mailroom_desk', 2018, 936, 2140, 1068, 'furniture');

  // 5. Frameless All-Glass SRE Room: Thin North Floor Track ONLY (x=1396..2144, y=1186..1200) + Console + Racks!
  nav.stampBoundsCollider('sre_glass_north', 1396, 1186, 2144, 1200, 'glass_wall');
  nav.stampBoundsCollider('sre_console', 1424, 1142, 1672, 1294, 'furniture');
  nav.stampBoundsCollider('sre_racks', 2000, 1094, 2166, 1396, 'furniture');

  // 6. Architectural Back-to-Back 4-Desk Workbench Island Colliders (complete rows, wide aisles!)
  const maxRow = projectPods.reduce((mx, p) => Math.max(mx, Number(p.row) || 0), -1);
  if (maxRow >= 0) {
    // Island 1 solid desk core (x=290..1056, y=782..992) covers the south-row desk art (painted down to y=986).
    // Row 0 entry y=760 and Row 1 entry y=1020 stay walkable; seat points (y=824/976) sit inside the core by design.
    const i1Bottom = maxRow >= 1 ? 992 : 872;
    nav.stampBoundsCollider('island_1_core', 290, 782, 1056, i1Bottom, 'desk');
  }
  if (maxRow >= 2) {
    // Island 2 solid desk core (x=290..1056, y=1114..1324) covers the south-row desk art (painted down to y=1318).
    // Row 2 entry y=1092 and Row 3 entry y=1352 stay walkable; seat points (y=1156/1308) sit inside the core.
    const i2Bottom = maxRow >= 3 ? 1324 : 1204;
    nav.stampBoundsCollider('island_2_core', 290, 1114, 1056, i2Bottom, 'desk');
  }
}

export function computeOfficeFloorplan(blueprint, projects = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const tileSize = Number(opts.tileSize) > 0 ? Number(opts.tileSize) : TILE_SIZE;
  const bp = normalizeBlueprint(blueprint);
  const allProjects = normalizeProjects(projects);
  const workerCountsByProject = (opts.workerCountsByProject && typeof opts.workerCountsByProject === 'object')
    ? opts.workerCountsByProject
    : {};

  const deptStages = bp.stages.filter((s) => s.staffing !== 'per_project');
  const perProjectStages = bp.stages.filter((s) => s.staffing === 'per_project');
  const suites = assignOpenPlanSuites(deptStages);

  // Build project entries with per-project seat demand (parallel workers get adjacent real desk chairs!)
  // and paginate across floors cleanly at MAX_SEATS_PER_FLOOR = 16 (4 rows x 4 desks = 2 islands).
  const multiPerProjectStage = perProjectStages.length > 1;
  const allPodEntries = [];
  for (const stage of perProjectStages) {
    for (const proj of allProjects) {
      const seatsNeeded = Math.max(1, Math.min(MAX_PROJECT_SEATS, Math.floor(Number(workerCountsByProject[proj.id]) || 1)));
      allPodEntries.push({ stage, project: proj, seatsNeeded });
    }
  }

  const floorBuckets = [[]];
  let curFloorUsed = 0;
  const projectFloorMap = Object.create(null);
  for (let i = 0; i < allPodEntries.length; i += 1) {
    const entry = allPodEntries[i];
    if (curFloorUsed > 0 && curFloorUsed + entry.seatsNeeded > MAX_SEATS_PER_FLOOR) {
      floorBuckets.push([]);
      curFloorUsed = 0;
    }
    const fIdx = floorBuckets.length - 1;
    floorBuckets[fIdx].push(entry);
    curFloorUsed += entry.seatsNeeded;
    if (projectFloorMap[entry.project.id] === undefined) {
      projectFloorMap[entry.project.id] = fIdx;
    }
  }

  const totalFloors = Math.max(1, floorBuckets.length);
  const rawFloor = Number.isInteger(opts.floorIndex) ? opts.floorIndex : Math.floor(Number(opts.floorIndex) || 0);
  const floorIndex = Math.max(0, Math.min(totalFloors - 1, rawFloor));
  const floorPodEntries = floorBuckets[floorIndex] || [];
  const floorProjects = floorPodEntries.map((e) => e.project);

  const cols = WORLD_COLS;
  const rows = WORLD_ROWS;
  const grid = Array.from({ length: rows }, () => new Uint8Array(cols));

  const corridors = [];
  const addCorridor = (id, kind, tx, ty, tw, th) => {
    fillRectGrid(grid, tx, ty, tw, th, TILE_KIND.CORRIDOR);
    corridors.push({
      id,
      kind,
      tx,
      ty,
      tw,
      th,
      wx: tx * tileSize,
      wy: ty * tileSize,
      w: tw * tileSize,
      h: th * tileSize,
    });
  };

  // Coarse 32px corridor network seamlessly connecting concourse, open-plan floor, lounge & SRE room
  addCorridor('terrazzo_concourse', 'concourse', 7, 18, 57, 4);
  addCorridor('open_floor_apron', 'open_floor', 6, 22, 34, 22);
  addCorridor('central_spine', 'spine', 37, 22, 3, 22);
  addCorridor('sre_north_walk', 'behind_glass', 40, 33, 22, 5);

  const rooms = [];
  const roomsById = Object.create(null);
  const registerRoom = (room) => {
    rooms.push(room);
    roomsById[room.id] = room;
  };

  // 1. Top-Center Frameless Glass Boss Executive Suite
  const { bossRoom, bossSpawnTile, bossDeskStation } = populateBossSuite(grid, tileSize);
  registerRoom(bossRoom);

  // 2. Open Break Lounge, Espresso Bar, Cinema TV, Mailroom & Outdoor Night Skyline Balcony
  const {
    loungeRoom,
    loungeSpots,
    loungeStations,
    mailroomTile,
    mailroomClerkAnchor,
  } = populateBreakLoungeAndBalcony(grid, tileSize);
  registerRoom(loungeRoom);

  // 3. Dedicated Functional Glass Suites (War Room, Review Studio, SRE All-Glass Server Room)
  const unusedWings = [];
  const wingRooms = Object.create(null);
  if (suites.top_left) {
    const r = populateWarSuite(grid, suites.top_left, tileSize, suites.top_left_co_residents);
    registerRoom(r);
    wingRooms.top_left = r;
  } else {
    unusedWings.push('top_left');
  }
  if (suites.top_right) {
    const r = populateReviewStudio(grid, suites.top_right, tileSize);
    registerRoom(r);
    wingRooms.top_right = r;
  } else {
    unusedWings.push('top_right');
  }
  if (suites.bottom_right) {
    const r = populateSreShowcaseRoom(grid, suites.bottom_right, tileSize);
    registerRoom(r);
    wingRooms.bottom_right = r;
  } else {
    unusedWings.push('bottom_right');
  }

  // Register shared singleton stage aliases (e.g. studio_lab / test -> Review Studio)
  const stageRoomAliases = Object.create(null);
  for (let i = 0; i < suites.sharedStages.length; i += 1) {
    const { stage, targetWing } = suites.sharedStages[i];
    const targetRoom = wingRooms[targetWing] || wingRooms.top_right || wingRooms.top_left || bossRoom;
    if (targetRoom) {
      stageRoomAliases[stage.key] = targetRoom.id;
      if (Array.isArray(targetRoom.sharedStageKeys) && !targetRoom.sharedStageKeys.includes(stage.key)) {
        targetRoom.sharedStageKeys.push(stage.key);
      }
    }
  }

  // 4. Architectural Back-to-Back 4-Desk Workbench Islands (Row-Unit Expansion: 8, 12, or 16 desks!)
  const projectPods = [];
  const extraEmptyChairs = [];
  let slotCursor = 0;

  for (let i = 0; i < floorPodEntries.length; i += 1) {
    const entry = floorPodEntries[i];
    const remaining = MAX_SEATS_PER_FLOOR - slotCursor;
    if (remaining <= 0) break;
    const takeCount = Math.max(1, Math.min(entry.seatsNeeded || 1, remaining));
    const assignedSlots = OPEN_PLAN_POD_SLOTS.slice(slotCursor, slotCursor + takeCount);
    slotCursor += takeCount;

    const room = populateOpenPlanPodRoom(
      grid,
      entry,
      assignedSlots,
      multiPerProjectStage,
      tileSize,
    );
    registerRoom(room);

    for (let si = 0; si < assignedSlots.length; si += 1) {
      const sl = assignedSlots[si];
      const seat = room.seats[si];
      projectPods.push({
        index: projectPods.length,
        slotId: sl.slotId,
        row: sl.row,
        col: sl.col,
        roomId: room.id,
        projectId: room.projectId,
        label: room.label,
        shortLabel: room.shortLabel,
        isPrimary: si === 0,
        seatIndex: si,
        empty: false,
        podStyle: sl.podStyle,
        hasFg: Boolean(sl.hasFg),
        fgProp: sl.fgProp || null,
        fgSortY: Number(sl.fgSortY) || 0,
        layerProp: sl.layerProp || (sl.hasFg ? 'pod_desk_south_fg' : 'pod_desk_north_fg'),
        layerSortY: Number(sl.layerSortY) || (sl.hasFg ? (Number(sl.fgSortY) || (sl.y + 84)) : (sl.y + NORTH_DESK_FG_SORT_OFFSET)),
        podRect: { x: sl.x, y: sl.y, w: sl.w, h: sl.h },
        counterRect: buildCounterRectForSlot(sl),
        seatPoint: { x: sl.seatWx, y: sl.seatWy, wx: sl.seatWx, wy: sl.seatWy },
        entryPoint: { x: sl.entryWx, y: sl.entryWy, wx: sl.entryWx, wy: sl.entryWy },
        seatKey: seat?.seatKey || `v2:pod:${sl.slotId}`,
        facing: sl.facing,
        chairFacing: sl.chairFacing,
      });
    }
  }

  // Row-Unit Expansion: ALWAYS complete full 4-desk rows (min 2 rows = 8 desks, up to 4 rows = 16 desks).
  // Unassigned extra slots render cleanly as sleek empty desks + empty swivel chairs (empty: true)!
  const rowCount = Math.max(2, Math.min(4, Math.ceil(Math.max(1, slotCursor) / 4)));
  const totalDeskSlots = rowCount * 4;
  for (let sIdx = slotCursor; sIdx < totalDeskSlots && sIdx < OPEN_PLAN_POD_SLOTS.length; sIdx += 1) {
    const sl = OPEN_PLAN_POD_SLOTS[sIdx];
    const emptySeatKey = `v2:empty_pod:${sl.slotId}`;
    projectPods.push({
      index: projectPods.length,
      slotId: sl.slotId,
      row: sl.row,
      col: sl.col,
      roomId: null,
      projectId: null,
      label: '',
      shortLabel: '',
      isPrimary: false,
      seatIndex: -1,
      empty: true,
      podStyle: sl.podStyle,
      hasFg: Boolean(sl.hasFg),
      fgProp: sl.fgProp || null,
      fgSortY: Number(sl.fgSortY) || 0,
      layerProp: sl.layerProp || (sl.hasFg ? 'pod_desk_south_fg' : 'pod_desk_north_fg'),
      layerSortY: Number(sl.layerSortY) || (sl.hasFg ? (Number(sl.fgSortY) || (sl.y + 84)) : (sl.y + NORTH_DESK_FG_SORT_OFFSET)),
      podRect: { x: sl.x, y: sl.y, w: sl.w, h: sl.h },
      counterRect: null,
      seatPoint: { x: sl.seatWx, y: sl.seatWy, wx: sl.seatWx, wy: sl.seatWy },
      entryPoint: { x: sl.entryWx, y: sl.entryWy, wx: sl.entryWx, wy: sl.entryWy },
      seatKey: emptySeatKey,
      facing: sl.facing,
      chairFacing: sl.chairFacing,
    });
    extraEmptyChairs.push({
      seatKey: emptySeatKey,
      x: sl.seatWx,
      y: sl.seatWy,
      chairFacing: sl.chairFacing,
      chairStyle: 'swivel',
      decoupledChair: true,
      roomId: null,
    });
  }

  // 5. Glass Scenic Elevator Station (far-left terrazzo concourse)
  const floorLabel = totalFloors > 1 ? tr('office.room.elevator_multi', { total: totalFloors }) : tr('office.room.elevator');
  const elevatorStation = {
    id: 'elevator_1',
    kind: 'elevator',
    activity: 'elevator',
    interactType: 'elevator',
    roomId: null,
    label: floorLabel,
    tx: 8,
    ty: 19,
    wx: 256,
    wy: 624,
    entryPoint: { wx: 256, wy: 624 },
    seatPoint: { wx: 256, wy: 624 },
    exitPoint: { wx: 256, wy: 624 },
    facing: 'left',
    pose: 'idle',
    maskId: null,
    hitRect: { x: 186, y: 540, w: 96, h: 132 },
  };

  // 6. Collect ALL independent decoupled swivel chair seats (War, Review, SRE + all active Open-Plan Pods!)
  const decoupledSeats = [];
  for (let i = 0; i < rooms.length; i += 1) {
    const r = rooms[i];
    if (!Array.isArray(r.seats)) continue;
    for (let s = 0; s < r.seats.length; s += 1) {
      const seat = r.seats[s];
      if (!seat || !seat.decoupledChair || !seat.seatKey) continue;
      decoupledSeats.push({
        seatKey: seat.seatKey,
        x: seat.seatPoint ? seat.seatPoint.wx : seat.wx,
        y: seat.seatPoint ? seat.seatPoint.wy : seat.wy,
        chairFacing: seat.chairFacing || 'up',
        chairStyle: seat.chairStyle || 'swivel',
        decoupledChair: true,
        roomId: r.id,
      });
    }
  }
  for (let i = 0; i < extraEmptyChairs.length; i += 1) {
    decoupledSeats.push(extraEmptyChairs[i]);
  }

  // 7. Build 4x4px Exact Walkmask & Polygon Colliders Layer (560 x 368)
  const navCols = cols * (TILE_SIZE / NAV_CELL);
  const navRows = rows * (TILE_SIZE / NAV_CELL);
  const nav = createNavBuilder(navCols, navRows);
  buildPrecisionNavLayer(nav, { projectPods });

  // 8. Register all Boss-clickable interactive stations & alias lookup table
  const interactiveStations = [
    bossDeskStation,
    elevatorStation,
    ...loungeStations,
  ];
  const stationsById = Object.create(null);
  for (let i = 0; i < interactiveStations.length; i += 1) {
    stationsById[interactiveStations[i].id] = interactiveStations[i];
  }
  // Friendly aliases for balcony chill / legacy watercooler station ids
  if (stationsById.lounge_watercooler_1) {
    stationsById.balcony_chill_1 = stationsById.lounge_watercooler_1;
    stationsById.lounge_watercooler = stationsById.lounge_watercooler_1;
  }
  for (let i = 0; i < rooms.length; i += 1) {
    const r = rooms[i];
    if (Array.isArray(r.seats)) {
      for (let j = 0; j < r.seats.length; j += 1) {
        if (r.seats[j] && r.seats[j].id && !stationsById[r.seats[j].id]) {
          stationsById[r.seats[j].id] = r.seats[j];
        }
      }
    }
  }

  const worldW = cols * tileSize;
  const worldH = rows * tileSize;
  const podColsCount = 4;
  const podRowsCount = rowCount;

  return {
    version: 'v2-openplan',
    tileSize,
    cols,
    rows,
    worldW,
    worldH,
    worldWidth: worldW,
    worldHeight: worldH,
    grid,
    navCell: NAV_CELL,
    navCols,
    navRows,
    navGrid: nav.navGrid,
    polyColliders: nav.polyColliders,
    colliders: nav.colliders,
    stairRamps: [],
    interactiveStations,
    stationsById,
    elevatorStation,
    rooms,
    roomsById,
    stairs: [],
    corridors,
    loungeSpots,
    loungeStations,
    southWingSlots: [],
    projectPods,
    decoupledSeats,
    bossSpawnTile,
    mailroomTile,
    mailroomClerkAnchor,
    floorIndex,
    totalFloors,
    maxProjectsPerFloor: MAX_PROJECTS_PER_FLOOR,
    allProjectCount: allProjects.length,
    floorProjects,
    projectFloorMap,
    stageRoomAliases,
    signboardRect: { ...SIGNBOARD_RECT },
    loungeTvRect: { ...LOUNGE_TV_RECT },
    warScreenRect: { ...WAR_SCREEN_RECT },
    reviewBoardRect: { ...REVIEW_BOARD_RECT },
    divergenceMeterRect: { ...DIVERGENCE_METER_RECT },
    blueprintId: bp.id,
    stageKeys: bp.stages.map((s) => s.key),
    dioramaMeta: {
      version: 'v2-openplan',
      cols,
      rows,
      worldW,
      worldH,
      floorIndex,
      totalFloors,
      maxProjectsPerFloor: MAX_PROJECTS_PER_FLOOR,
      projectRows: podRowsCount,
      projectCols: podColsCount,
      isSingleRow: podRowsCount <= 1,
      signboardRect: { ...SIGNBOARD_RECT },
      loungeTvRect: { ...LOUNGE_TV_RECT },
      warScreenRect: { ...WAR_SCREEN_RECT },
      reviewBoardRect: { ...REVIEW_BOARD_RECT },
      unusedWings,
      projectPods,
      southBaySlots: [],
    },
  };
}

export const buildOfficeLayout = computeOfficeFloorplan;

export function getRoomAtWorldPos(floorplan, wx, wy) {
  if (!floorplan || !Array.isArray(floorplan.rooms)) return null;
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return null;
  for (let i = 0; i < floorplan.rooms.length; i += 1) {
    const r = floorplan.rooms[i];
    if (wx >= r.wx && wx < r.wx + r.w && wy >= r.wy && wy < r.wy + r.h) {
      return r;
    }
    if (Array.isArray(r.extraPodRects)) {
      for (let j = 0; j < r.extraPodRects.length; j += 1) {
        const er = r.extraPodRects[j];
        if (wx >= er.wx && wx < er.wx + er.w && wy >= er.wy && wy < er.wy + er.h) {
          return r;
        }
      }
    }
    if (r.balcony && wx >= r.balcony.wx && wx < r.balcony.wx + r.balcony.w && wy >= r.balcony.wy && wy < r.balcony.wy + r.balcony.h) {
      return r;
    }
  }
  return null;
}

export function getRoomForTask(floorplan, stageKey, projectId = null) {
  if (!floorplan || !floorplan.roomsById || !stageKey) return null;
  const key = String(stageKey).trim();
  const lowerKey = key.toLowerCase();
  const pid = projectId != null ? String(projectId).trim() : '';

  if (pid) {
    const projectRoom = floorplan.roomsById[`project:${key}:${pid}`];
    if (projectRoom) return projectRoom;
    const lowerPid = pid.toLowerCase();
    if (Array.isArray(floorplan.rooms)) {
      const ciRoom = floorplan.rooms.find(
        (r) => r.kind === 'project' && r.stageKey === key && String(r.projectId || '').toLowerCase() === lowerPid,
      );
      if (ciRoom) return ciRoom;
    }
  }

  const deptRoom = floorplan.roomsById[`dept:${key}`];
  if (deptRoom) return deptRoom;

  // Dispatch / triage stages ALWAYS route into the top-left Command Room even when projectId is set!
  const aliasRoomId = floorplan.stageRoomAliases && (floorplan.stageRoomAliases[key] || floorplan.stageRoomAliases[lowerKey]);
  if (DISPATCH_STAGE_KEYS.has(lowerKey)) {
    if (aliasRoomId && floorplan.roomsById[aliasRoomId]) {
      return floorplan.roomsById[aliasRoomId];
    }
    if (Array.isArray(floorplan.rooms)) {
      const warRoom = floorplan.rooms.find(
        (r) => r.wing === 'top_left' || r.roomType === 'exec_suite',
      );
      if (warRoom) return warRoom;
    }
  }

  // Deploy / SRE stages ALWAYS route into the bottom-right SRE Server Room even when projectId is set!
  if (DEPLOY_STAGE_KEYS.has(lowerKey)) {
    if (aliasRoomId && floorplan.roomsById[aliasRoomId]) {
      return floorplan.roomsById[aliasRoomId];
    }
    if (Array.isArray(floorplan.rooms)) {
      const sreRoom = floorplan.rooms.find(
        (r) => r.wing === 'bottom_right' || r.kind === 'terminal' || r.roomType === 'publish_gate',
      );
      if (sreRoom) return sreRoom;
    }
  }

  // Shared/removed stage (e.g. studio_lab / test): project-tagged tasks route to project's Open-Plan pod,
  // unless aliased directly to the top-left Command Room or bottom-right SRE Server Room;
  // untagged tasks route cleanly to the aliased suite!
  if (aliasRoomId) {
    const aliasedRoom = floorplan.roomsById[aliasRoomId];
    if (
      aliasedRoom
      && (
        aliasedRoom.wing === 'bottom_right'
        || aliasedRoom.wing === 'top_left'
        || aliasedRoom.kind === 'terminal'
        || aliasedRoom.roomType === 'publish_gate'
        || aliasedRoom.roomType === 'exec_suite'
      )
    ) {
      return aliasedRoom;
    }
    if (pid && Array.isArray(floorplan.rooms)) {
      const lowerPid = pid.toLowerCase();
      const projPod = floorplan.rooms.find(
        (r) => r.kind === 'project' && (r.projectId === pid || String(r.projectId || '').toLowerCase() === lowerPid),
      );
      if (projPod) return projPod;
    }
    if (aliasedRoom) {
      return aliasedRoom;
    }
  }

  if (key === 'boss' || key === 'lounge') {
    return floorplan.roomsById[key] || null;
  }

  if (!pid && Array.isArray(floorplan.rooms)) {
    const firstForStage = floorplan.rooms.find((r) => r.stageKey === key);
    if (firstForStage) return firstForStage;
  }

  return null;
}

// True when project-tagged work in this stage sits at the project's own pod: the per-project stage itself, and a
// shared stage without a room of its own (test) whose alias is neither the Command Room nor the SRE room. It is the
// same routing getRoomForTask applies, answered without needing the project's room to exist yet, so the sim can
// size a pod for every worker that will sit in it before the floorplan is built.
export function isProjectPodStage(floorplan, stageKey, perProjectStageKeys = null) {
  const key = String(stageKey || '').trim();
  if (!key) return false;
  if (perProjectStageKeys && perProjectStageKeys.has(key)) return true;
  if (!floorplan || !floorplan.roomsById) return false;
  const lowerKey = key.toLowerCase();
  if (floorplan.roomsById[`dept:${key}`]) return false;
  if (DISPATCH_STAGE_KEYS.has(lowerKey) || DEPLOY_STAGE_KEYS.has(lowerKey)) return false;
  const aliasRoomId = floorplan.stageRoomAliases && (floorplan.stageRoomAliases[key] || floorplan.stageRoomAliases[lowerKey]);
  const aliasedRoom = aliasRoomId ? floorplan.roomsById[aliasRoomId] : null;
  if (!aliasedRoom) return false;
  return !(
    aliasedRoom.wing === 'bottom_right'
    || aliasedRoom.wing === 'top_left'
    || aliasedRoom.kind === 'terminal'
    || aliasedRoom.roomType === 'publish_gate'
    || aliasedRoom.roomType === 'exec_suite'
  );
}

export function getStationById(floorplan, stationId) {
  if (!floorplan || !stationId) return null;
  if (floorplan.stationsById && floorplan.stationsById[stationId]) {
    return floorplan.stationsById[stationId];
  }
  if (Array.isArray(floorplan.interactiveStations)) {
    return floorplan.interactiveStations.find((s) => s.id === stationId) || null;
  }
  return null;
}

export function findInteractiveStationAt(floorplan, wx, wy) {
  if (!floorplan || !Array.isArray(floorplan.interactiveStations)) return null;
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return null;
  let best = null;
  let bestArea = Infinity;
  for (let i = 0; i < floorplan.interactiveStations.length; i += 1) {
    const st = floorplan.interactiveStations[i];
    const hr = st && st.hitRect;
    if (!hr) continue;
    if (wx >= hr.x && wx <= hr.x + hr.w && wy >= hr.y && wy <= hr.y + hr.h) {
      const area = hr.w * hr.h;
      if (area < bestArea) {
        bestArea = area;
        best = st;
      }
    }
  }
  return best;
}
