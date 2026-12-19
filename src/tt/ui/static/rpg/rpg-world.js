// Fixed 2048x1280 Modern Urban Magitech World Schema, 4px Walkmask & 8-Dir A* Pathfinder.
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

export const WORLD_W = 2048;
export const WORLD_H = 1280;
export const NAV_CELL = 4;
export const NAV_COLS = WORLD_W / NAV_CELL; // 512
export const NAV_ROWS = WORLD_H / NAV_CELL; // 320
export const DEFAULT_FOOT_CLEARANCE = 8;

export const NAV_STATE = Object.freeze({
  BLOCKED: 0,
  WALKABLE: 1,
});

// ============================================================================
// Canonical 6 Interconnected Zones, 8 Station Anchors, 5 Wilderness Habitats
// ============================================================================

export const WORLD_ZONES = Object.freeze([
  Object.freeze({
    id: 'demon_citadel',
    name: 'Obsidian Demon Citadel',
    nameZh: '黑曜魔王城',
    kind: 'citadel',
    x: 40,
    y: 40,
    w: 580,
    h: 500,
    ambient: '#3b1d5a',
  }),
  Object.freeze({
    id: 'hunters_guild',
    name: "Magitech Hunters' Guild",
    nameZh: '魔導獵人工會',
    kind: 'guild',
    x: 40,
    y: 560,
    w: 620,
    h: 680,
    ambient: '#1e3a5f',
  }),
  Object.freeze({
    id: 'trial_sanctuary',
    name: 'Sanctum Terrace',
    nameZh: '試煉聖壇區',
    kind: 'sanctuary',
    x: 660,
    y: 700,
    w: 580,
    h: 540,
    ambient: '#2a384c',
  }),
  Object.freeze({
    id: 'arcane_wilds',
    name: 'Crystal & Rune Wilds',
    nameZh: '晶林與符文荒原',
    kind: 'wilderness',
    x: 640,
    y: 40,
    w: 600,
    h: 660,
    ambient: '#153e4d',
  }),
  Object.freeze({
    id: 'rift_frontier',
    name: 'Rift Crossing & Wastes',
    nameZh: '裂隙大橋與黑曜荒原',
    kind: 'wilderness',
    x: 1240,
    y: 40,
    w: 768,
    h: 580,
    ambient: '#2d2240',
  }),
  Object.freeze({
    id: 'abyssal_sanctum',
    name: 'Abyssal Altar Plateau',
    nameZh: '深淵祭壇高地',
    kind: 'wilderness',
    x: 1240,
    y: 620,
    w: 768,
    h: 620,
    ambient: '#291536',
  }),
]);

export const WORLD_STATIONS = Object.freeze({
  citadel_gate: Object.freeze({
    id: 'citadel_gate',
    name: 'Citadel Rift Gate',
    nameZh: '魔王城裂隙門',
    zone: 'demon_citadel',
    role: 'spawn',
    x: 340,
    y: 356,
    standX: 380,
    standY: 388,
    interactRadius: 88,
  }),
  bounty_board: Object.freeze({
    id: 'bounty_board',
    name: 'Holographic Bounty Board',
    nameZh: '全息懸賞看版',
    zone: 'hunters_guild',
    role: 'bounty',
    x: 420,
    y: 740,
    standX: 420,
    standY: 792,
    interactRadius: 84,
  }),
  emergency_beacon: Object.freeze({
    id: 'emergency_beacon',
    name: 'Emergency Bounty Beacon',
    nameZh: '緊急懸賞信標',
    zone: 'hunters_guild',
    role: 'emergency',
    x: 600,
    y: 760,
    standX: 600,
    standY: 806,
    interactRadius: 84,
  }),
  tavern_lounge: Object.freeze({
    id: 'tavern_lounge',
    name: 'Neon Tavern & Campfire',
    nameZh: '工會酒館營火',
    zone: 'hunters_guild',
    role: 'lounge',
    x: 210,
    y: 930,
    standX: 256,
    standY: 944,
    interactRadius: 110,
    loungeSpots: Object.freeze([
      Object.freeze({ x: 164, y: 884, activity: 'coffee' }),
      Object.freeze({ x: 252, y: 884, activity: 'chat' }),
      Object.freeze({ x: 160, y: 978, activity: 'tuning_weapon' }),
      Object.freeze({ x: 266, y: 984, activity: 'campfire' }),
      Object.freeze({ x: 312, y: 924, activity: 'reading_bounty' }),
      Object.freeze({ x: 210, y: 1030, activity: 'music' }),
    ]),
  }),
  reward_counter: Object.freeze({
    id: 'reward_counter',
    name: 'Guild Reward Counter',
    nameZh: '工會結算櫃檯',
    zone: 'hunters_guild',
    role: 'ship',
    x: 472,
    y: 1036,
    standX: 472,
    standY: 988,
    interactRadius: 84,
  }),
  trial_anvil: Object.freeze({
    id: 'trial_anvil',
    name: 'Trial Anvil (CI)',
    nameZh: '試煉鐵砧',
    zone: 'trial_sanctuary',
    role: 'test',
    x: 776,
    y: 888,
    standX: 776,
    standY: 938,
    interactRadius: 84,
  }),
  appraisal_desk: Object.freeze({
    id: 'appraisal_desk',
    name: 'Appraisal Desk (Review)',
    nameZh: '鑑定審核台',
    zone: 'trial_sanctuary',
    role: 'review',
    x: 956,
    y: 888,
    standX: 956,
    standY: 938,
    interactRadius: 84,
  }),
  elder_spire: Object.freeze({
    id: 'elder_spire',
    name: "Elder's High Spire (C3)",
    nameZh: '長老高塔',
    zone: 'trial_sanctuary',
    role: 'c3',
    x: 1116,
    y: 816,
    standX: 1116,
    standY: 874,
    interactRadius: 92,
  }),
  airship_dock: Object.freeze({
    id: 'airship_dock',
    name: 'Magitech Airship Dock',
    nameZh: '飛空艇停泊港',
    zone: 'trial_sanctuary',
    role: 'deploy',
    x: 972,
    y: 1120,
    standX: 972,
    standY: 1068,
    interactRadius: 96,
  }),
});

export const WILDERNESS_HABITATS = Object.freeze({
  crystal_grove: Object.freeze({
    id: 'crystal_grove',
    name: 'Crystal Grove',
    nameZh: '晶光林地',
    zone: 'arcane_wilds',
    tiers: Object.freeze([1, 2]),
    x: 700,
    y: 88,
    w: 460,
    h: 260,
    cx: 930,
    cy: 218,
  }),
  rune_ruins: Object.freeze({
    id: 'rune_ruins',
    name: 'Rune Ruins',
    nameZh: '符文遺跡',
    zone: 'arcane_wilds',
    tiers: Object.freeze([3, 4]),
    x: 700,
    y: 384,
    w: 460,
    h: 268,
    cx: 930,
    cy: 518,
  }),
  rift_bridge: Object.freeze({
    id: 'rift_bridge',
    name: 'Rift Bridge',
    nameZh: '裂隙大橋',
    zone: 'rift_frontier',
    tiers: Object.freeze([5]),
    x: 1232,
    y: 388,
    w: 300,
    h: 216,
    cx: 1382,
    cy: 496,
  }),
  obsidian_wastes: Object.freeze({
    id: 'obsidian_wastes',
    name: 'Obsidian Wastes',
    nameZh: '黑曜荒原',
    zone: 'rift_frontier',
    tiers: Object.freeze([6, 7]),
    x: 1556,
    y: 100,
    w: 420,
    h: 468,
    cx: 1766,
    cy: 334,
  }),
  abyssal_altar: Object.freeze({
    id: 'abyssal_altar',
    name: 'Abyssal Altar',
    nameZh: '深淵祭壇',
    zone: 'abyssal_sanctum',
    tiers: Object.freeze([8]),
    x: 1548,
    y: 704,
    w: 428,
    h: 468,
    cx: 1762,
    cy: 938,
  }),
});

export const STATION_IDS = Object.freeze(Object.keys(WORLD_STATIONS));
export const HABITAT_IDS = Object.freeze(Object.keys(WILDERNESS_HABITATS));

// ============================================================================
// Polygon & Geometry Primitives
// ============================================================================

function normalizePolygon(poly, idx = 0) {
  if (!poly) return null;
  const rawPts = Array.isArray(poly) ? poly : poly.points;
  if (!Array.isArray(rawPts) || rawPts.length < 3) return null;
  const points = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < rawPts.length; i += 1) {
    const p = rawPts[i];
    const x = Array.isArray(p) ? Number(p[0]) : Number(p?.x);
    const y = Array.isArray(p) ? Number(p[1]) : Number(p?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    points.push({ x, y });
  }

  return Object.freeze({
    id: (poly && typeof poly === 'object' && !Array.isArray(poly) && poly.id) || `poly_${idx}`,
    kind: (poly && typeof poly === 'object' && !Array.isArray(poly) && poly.kind) || 'wall',
    points: Object.freeze(points.map((pt) => Object.freeze(pt))),
    bbox: Object.freeze({ minX, minY, maxX, maxY }),
  });
}

export function pointInPolygon(px, py, poly) {
  if (!poly || !poly.points) return false;
  const { bbox, points } = poly;
  if (bbox && (px < bbox.minX || px > bbox.maxX || py < bbox.minY || py > bbox.maxY)) {
    return false;
  }
  let inside = false;
  const n = points.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

export function closestPointOnSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-9) {
    const dx = px - ax;
    const dy = py - ay;
    return { x: ax, y: ay, t: 0, distSq: dx * dx + dy * dy };
  }
  let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const dx = px - cx;
  const dy = py - cy;
  return { x: cx, y: cy, t, distSq: dx * dx + dy * dy };
}

export function distanceToPolygonEdge(px, py, poly) {
  if (!poly || !poly.points || poly.points.length < 2) {
    return { distSq: Infinity, cx: px, cy: py, nx: 0, ny: 0 };
  }
  const pts = poly.points;
  const n = pts.length;
  let bestDistSq = Infinity;
  let bestCx = px;
  let bestCy = py;

  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const res = closestPointOnSegment(px, py, pts[j].x, pts[j].y, pts[i].x, pts[i].y);
    if (res.distSq < bestDistSq) {
      bestDistSq = res.distSq;
      bestCx = res.x;
      bestCy = res.y;
    }
  }

  let nx = px - bestCx;
  let ny = py - bestCy;
  const len = Math.hypot(nx, ny);
  if (len > 1e-6) {
    nx /= len;
    ny /= len;
  } else {
    nx = 0;
    ny = 0;
  }
  return { distSq: bestDistSq, cx: bestCx, cy: bestCy, nx, ny };
}

// ============================================================================
// Procedural Fallback Polygons (Angled Walls, Riverbanks, Cliffs)
// ============================================================================

export const PROCEDURAL_BLOCKED_POLYGONS = Object.freeze([
  // Outer border walls (32px rim on all 4 edges)
  { id: 'border_north', kind: 'cliff', points: [[0, 0], [2048, 0], [2048, 32], [0, 32]] },
  { id: 'border_south', kind: 'cliff', points: [[0, 1248], [2048, 1248], [2048, 1280], [0, 1280]] },
  { id: 'border_west', kind: 'cliff', points: [[0, 32], [32, 32], [32, 1248], [0, 1248]] },
  { id: 'border_east', kind: 'cliff', points: [[2016, 32], [2048, 32], [2048, 1248], [2016, 1248]] },

  // NW Demon Citadel angled obsidian walls (wide SE archway open to Guild & Crystal Grove)
  {
    id: 'citadel_north_wall',
    kind: 'wall',
    points: [[110, 64], [520, 64], [584, 156], [536, 184], [486, 114], [148, 114]],
  },
  {
    id: 'citadel_west_bastion',
    kind: 'wall',
    points: [[60, 120], [134, 120], [134, 412], [188, 466], [148, 502], [60, 424]],
  },
  {
    id: 'citadel_throne_dais',
    kind: 'obstacle',
    points: [[204, 150], [326, 150], [344, 198], [186, 198]],
  },

  // SW Hunters' Guild architectural features (angled courtyard wing + central holographic pillar)
  {
    id: 'guild_tavern_counter',
    kind: 'obstacle',
    points: [[88, 760], [250, 760], [272, 804], [88, 804]],
  },
  {
    id: 'guild_kiosk_pillar',
    kind: 'wall',
    points: [[384, 672], [456, 672], [472, 704], [368, 704]],
  },
  {
    id: 'guild_south_parapet',
    kind: 'wall',
    points: [[80, 1148], [320, 1148], [368, 1204], [80, 1204]],
  },

  // S-Center Sanctuary decorative angled stone terrace separating guild & docks
  {
    id: 'sanctuary_divider_cliff',
    kind: 'cliff',
    points: [[612, 920], [656, 876], [684, 916], [656, 1084], [612, 1044]],
  },

  // Diagonal Magitech Rift River (North & South banks leaving wide 200px Rift Bridge at y=384..596)
  {
    id: 'rift_river_north',
    kind: 'river',
    points: [[1248, 32], [1396, 32], [1458, 344], [1410, 376], [1306, 376], [1220, 210]],
  },
  {
    id: 'rift_river_south',
    kind: 'river',
    points: [[1304, 608], [1448, 608], [1496, 820], [1436, 1248], [1288, 1248], [1336, 840]],
  },

  // Angled Obsidian Cliff Ridge between Obsidian Wastes (T6-7) and Abyssal Altar (T8)
  // Leaves wide passages on both West (x=1470..1620) and East (x=1890..2012)
  {
    id: 'obsidian_cliff_spur',
    kind: 'cliff',
    points: [[1640, 588], [1868, 588], [1892, 648], [1844, 676], [1616, 652]],
  },
]);

// ============================================================================
// Walkmask RLE Encoding / Decoding & Distance Clearance Transform
// ============================================================================

export function encodeWalkmaskRle(grid) {
  if (!grid || grid.length === 0) return [];
  const runs = [];
  let cur = grid[0] ? 1 : 0;
  let count = 1;
  for (let i = 1; i < grid.length; i += 1) {
    const val = grid[i] ? 1 : 0;
    if (val === cur) {
      count += 1;
    } else {
      runs.push([cur, count]);
      cur = val;
      count = 1;
    }
  }
  runs.push([cur, count]);
  return runs;
}

export function decodeWalkmaskRle(rle, cols = NAV_COLS, rows = NAV_ROWS, walkableValue = 1) {
  const total = cols * rows;
  const grid = new Uint8Array(total);
  if (!rle) return grid;

  let offset = 0;
  if (typeof rle === 'string') {
    const tokens = rle.split(',');
    for (let i = 0; i < tokens.length && offset < total; i += 1) {
      const part = tokens[i].trim();
      if (!part) continue;
      const sep = part.indexOf(':');
      const rawVal = sep >= 0 ? Number(part.slice(0, sep)) : Number(part);
      const count = sep >= 0 ? Math.max(0, Math.floor(Number(part.slice(sep + 1)) || 0)) : 1;
      const walkable = rawVal === walkableValue ? NAV_STATE.WALKABLE : NAV_STATE.BLOCKED;
      const end = Math.min(total, offset + count);
      if (walkable) grid.fill(NAV_STATE.WALKABLE, offset, end);
      offset = end;
    }
    return grid;
  }

  if (Array.isArray(rle) && rle.length > 0) {
    if (Array.isArray(rle[0])) {
      // [[val, count], ...]
      for (let i = 0; i < rle.length && offset < total; i += 1) {
        const pair = rle[i];
        const walkable = Number(pair[0]) === walkableValue ? NAV_STATE.WALKABLE : NAV_STATE.BLOCKED;
        const count = Math.max(0, Math.floor(Number(pair[1]) || 0));
        const end = Math.min(total, offset + count);
        if (walkable) grid.fill(NAV_STATE.WALKABLE, offset, end);
        offset = end;
      }
      return grid;
    }

    if (typeof rle[0] === 'object' && rle[0] !== null) {
      // [{ v, n }, ...] or [{ value, count }, ...]
      for (let i = 0; i < rle.length && offset < total; i += 1) {
        const item = rle[i];
        const rawVal = item.v ?? item.value ?? item.val ?? 0;
        const count = Math.max(0, Math.floor(Number(item.n ?? item.count ?? item.len ?? 0)));
        const walkable = Number(rawVal) === walkableValue ? NAV_STATE.WALKABLE : NAV_STATE.BLOCKED;
        const end = Math.min(total, offset + count);
        if (walkable) grid.fill(NAV_STATE.WALKABLE, offset, end);
        offset = end;
      }
      return grid;
    }

    // Flat [val, count, val, count, ...]
    for (let i = 0; i + 1 < rle.length && offset < total; i += 2) {
      const walkable = Number(rle[i]) === walkableValue ? NAV_STATE.WALKABLE : NAV_STATE.BLOCKED;
      const count = Math.max(0, Math.floor(Number(rle[i + 1]) || 0));
      const end = Math.min(total, offset + count);
      if (walkable) grid.fill(NAV_STATE.WALKABLE, offset, end);
      offset = end;
    }
  }

  return grid;
}

function rasterizePolygonIntoGrid(grid, cols, rows, cellSize, poly) {
  const { bbox } = poly;
  const minCx = Math.max(0, Math.floor(bbox.minX / cellSize));
  const maxCx = Math.min(cols - 1, Math.floor(bbox.maxX / cellSize));
  const minCy = Math.max(0, Math.floor(bbox.minY / cellSize));
  const maxCy = Math.min(rows - 1, Math.floor(bbox.maxY / cellSize));

  for (let cy = minCy; cy <= maxCy; cy += 1) {
    const wy = (cy + 0.5) * cellSize;
    const rowOff = cy * cols;
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      if (grid[rowOff + cx] === NAV_STATE.BLOCKED) continue;
      const wx = (cx + 0.5) * cellSize;
      if (pointInPolygon(wx, wy, poly)) {
        grid[rowOff + cx] = NAV_STATE.BLOCKED;
      }
    }
  }
}

// Fast 2-pass Chamfer (3-4 approximate Euclidean) distance transform in pixels.
// Slightly conservative (never overestimates clearance), O(W * H) (~2ms on 512x320).
export function computeClearanceGrid(grid, cols = NAV_COLS, rows = NAV_ROWS, cellSize = NAV_CELL) {
  const total = cols * rows;
  const distCells = new Float32Array(total);
  const INF = 1e6;
  const DIAG = Math.SQRT2;

  for (let i = 0; i < total; i += 1) {
    distCells[i] = grid[i] === NAV_STATE.BLOCKED ? 0 : INF;
  }

  // Forward pass (top-left -> bottom-right)
  for (let y = 0; y < rows; y += 1) {
    const row = y * cols;
    for (let x = 0; x < cols; x += 1) {
      const idx = row + x;
      let d = distCells[idx];
      if (d === 0) continue;
      if (x === 0 || y === 0) {
        if (1 < d) d = 1;
      }
      if (x > 0) {
        const cand = distCells[idx - 1] + 1;
        if (cand < d) d = cand;
      }
      if (y > 0) {
        const up = idx - cols;
        let cand = distCells[up] + 1;
        if (cand < d) d = cand;
        if (x > 0) {
          cand = distCells[up - 1] + DIAG;
          if (cand < d) d = cand;
        }
        if (x + 1 < cols) {
          cand = distCells[up + 1] + DIAG;
          if (cand < d) d = cand;
        }
      }
      distCells[idx] = d;
    }
  }

  // Backward pass (bottom-right -> top-left)
  for (let y = rows - 1; y >= 0; y -= 1) {
    const row = y * cols;
    for (let x = cols - 1; x >= 0; x -= 1) {
      const idx = row + x;
      let d = distCells[idx];
      if (d === 0) continue;
      if (x === cols - 1 || y === rows - 1) {
        if (1 < d) d = 1;
      }
      if (x + 1 < cols) {
        const cand = distCells[idx + 1] + 1;
        if (cand < d) d = cand;
      }
      if (y + 1 < rows) {
        const dn = idx + cols;
        let cand = distCells[dn] + 1;
        if (cand < d) d = cand;
        if (x + 1 < cols) {
          cand = distCells[dn + 1] + DIAG;
          if (cand < d) d = cand;
        }
        if (x > 0) {
          cand = distCells[dn - 1] + DIAG;
          if (cand < d) d = cand;
        }
      }
      distCells[idx] = d;
    }
  }

  // Convert cell-center distances into conservative pixel clearance
  const clearancePx = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const dc = distCells[i];
    clearancePx[i] = dc <= 0 ? 0 : Math.max(0, (dc - 0.5) * cellSize);
  }
  return clearancePx;
}

// ============================================================================
// World Creation & Walkmask Loader
// ============================================================================

export function createProceduralWorld() {
  const grid = new Uint8Array(NAV_COLS * NAV_ROWS);
  grid.fill(NAV_STATE.WALKABLE);

  const blockedPolygons = PROCEDURAL_BLOCKED_POLYGONS
    .map((p, idx) => normalizePolygon(p, idx))
    .filter(Boolean);

  for (let i = 0; i < blockedPolygons.length; i += 1) {
    rasterizePolygonIntoGrid(grid, NAV_COLS, NAV_ROWS, NAV_CELL, blockedPolygons[i]);
  }

  const clearancePx = computeClearanceGrid(grid, NAV_COLS, NAV_ROWS, NAV_CELL);

  return {
    width: WORLD_W,
    height: WORLD_H,
    cellSize: NAV_CELL,
    cols: NAV_COLS,
    rows: NAV_ROWS,
    grid,
    clearancePx,
    blockedPolygons,
    zones: WORLD_ZONES,
    stations: WORLD_STATIONS,
    habitats: WILDERNESS_HABITATS,
    source: 'procedural',
  };
}

const WALKMASK_ZONE_META = Object.freeze({
  citadel: Object.freeze({ nameZh: '黑曜魔王城', ambient: '#3b1d5a' }),
  guild: Object.freeze({ nameZh: '魔導獵人工會', ambient: '#1e3a5f' }),
  settlement: Object.freeze({ nameZh: '試煉聖壇區', ambient: '#2a384c' }),
  wilderness: Object.freeze({ nameZh: '東方魔導荒野', ambient: '#153e4d' }),
});

const WALKMASK_STATION_ALIAS = Object.freeze({
  citadel_portal: 'citadel_gate',
  citadel_gate: 'citadel_portal',
  campfire_lounge: 'tavern_lounge',
  tavern_lounge: 'campfire_lounge',
});

// The Emergency Bounty Beacon on the hand-painted map: the tower's base sits on the guild plaza's north-east
// gateway, and whoever waits on the owner stands on the open cobbles just in front of it. This is the one place
// that position is written down; the simulation and the renderer both read the station.
export const EMERGENCY_BEACON_ANCHOR = Object.freeze({ x: 956, y: 932 });
const PAINTED_EXTRA_STATIONS = Object.freeze({
  emergency_beacon: Object.freeze({
    label: 'Emergency Bounty Beacon',
    zone: 'guild',
    x: EMERGENCY_BEACON_ANCHOR.x,
    y: EMERGENCY_BEACON_ANCHOR.y,
    standX: EMERGENCY_BEACON_ANCHOR.x,
    standY: EMERGENCY_BEACON_ANCHOR.y + 34,
  }),
});

const WALKMASK_STATION_META = Object.freeze({
  citadel_portal: Object.freeze({ nameZh: '魔王城召喚裂隙', role: 'spawn', interactRadius: 92 }),
  citadel_bridge_exit: Object.freeze({ nameZh: '符文橋出口', role: 'bridge', interactRadius: 80 }),
  bounty_board: Object.freeze({ nameZh: '全息懸賞看版', role: 'bounty', interactRadius: 88 }),
  emergency_beacon: Object.freeze({ nameZh: '緊急懸賞信標', role: 'emergency', interactRadius: 84 }),
  campfire_lounge: Object.freeze({ nameZh: '工會營火休憩區', role: 'lounge', interactRadius: 112 }),
  reward_counter: Object.freeze({ nameZh: '工會結算櫃檯', role: 'ship', interactRadius: 86 }),
  trial_anvil: Object.freeze({ nameZh: '試煉鐵砧', role: 'test', interactRadius: 86 }),
  appraisal_desk: Object.freeze({ nameZh: '鑑定審核台', role: 'review', interactRadius: 86 }),
  elder_spire: Object.freeze({ nameZh: '長老符文高塔', role: 'c3', interactRadius: 94 }),
  airship_dock: Object.freeze({ nameZh: '飛空艇停泊港', role: 'deploy', interactRadius: 96 }),
});

function normalizeWalkmaskZones(rawZones) {
  if (!rawZones) return WORLD_ZONES;
  if (Array.isArray(rawZones) && rawZones.length > 0) {
    return Object.freeze(rawZones.map((z, idx) => Object.freeze({
      id: String(z.id || `zone_${idx}`),
      name: String(z.name || z.label || z.id || `Zone ${idx}`),
      nameZh: String(z.nameZh || WALKMASK_ZONE_META[z.id]?.nameZh || z.label || z.name || z.id),
      kind: String(z.kind || z.id || 'zone'),
      x: Number(z.x) || 0,
      y: Number(z.y) || 0,
      w: Number(z.w) || WORLD_W,
      h: Number(z.h) || WORLD_H,
      ambient: String(z.ambient || WALKMASK_ZONE_META[z.id]?.ambient || '#1e293b'),
    })));
  }
  if (typeof rawZones === 'object') {
    const entries = Object.entries(rawZones);
    if (entries.length === 0) return WORLD_ZONES;
    return Object.freeze(entries.map(([id, z]) => Object.freeze({
      id,
      name: String(z?.label || z?.name || id),
      nameZh: String(z?.nameZh || WALKMASK_ZONE_META[id]?.nameZh || z?.label || id),
      kind: String(z?.kind || id),
      x: Number(z?.x) || 0,
      y: Number(z?.y) || 0,
      w: Number(z?.w) || 0,
      h: Number(z?.h) || 0,
      ambient: String(z?.ambient || WALKMASK_ZONE_META[id]?.ambient || '#1e293b'),
    })));
  }
  return WORLD_ZONES;
}

function buildWalkableLoungeSpots(cx, cy, grid, cols, rows, cellSize) {
  // Spread across the guild campfire & cobblestone tavern patio (>= 64px pairwise clearance)
  const offsets = [
    [0, 0, 'campfire'],
    [152, -76, 'coffee'],
    [164, 32, 'tuning_weapon'],
    [236, -52, 'chat'],
    [284, 32, 'music'],
    [296, -124, 'reading_bounty'],
    [452, -16, 'lantern_watch'],
    [464, -196, 'bounty_watch'],
  ];
  const MIN_PAIR_DIST = 54;
  const spots = [];
  for (let i = 0; i < offsets.length; i += 1) {
    const [dx, dy, activity] = offsets[i];
    const px = Math.max(cellSize, Math.min(cols * cellSize - cellSize, cx + dx));
    const py = Math.max(cellSize, Math.min(rows * cellSize - cellSize, cy + dy));
    const gx = Math.floor(px / cellSize);
    const gy = Math.floor(py / cellSize);
    if (gx >= 0 && gy >= 0 && gx < cols && gy < rows && grid[gy * cols + gx] === NAV_STATE.WALKABLE) {
      const tooClose = spots.some((sp) => Math.hypot(sp.x - px, sp.y - py) < MIN_PAIR_DIST);
      if (!tooClose) {
        spots.push(Object.freeze({ x: px, y: py, activity }));
      }
    }
  }
  if (spots.length === 0) {
    spots.push(Object.freeze({ x: cx, y: cy, activity: 'campfire' }));
  }
  return Object.freeze(spots);
}

function normalizeWalkmaskStations(rawStations, grid, cols, rows, cellSize) {
  if (!rawStations || typeof rawStations !== 'object' || Array.isArray(rawStations)) {
    return { stations: WORLD_STATIONS, canonicalStationIds: STATION_IDS };
  }
  const entries = Object.entries(rawStations);
  if (entries.length === 0) {
    return { stations: WORLD_STATIONS, canonicalStationIds: STATION_IDS };
  }
  // A painted map whose walkmask was authored before a station existed gets that station from the table above;
  // a walkmask that names it keeps its own entry.
  for (const [id, extra] of Object.entries(PAINTED_EXTRA_STATIONS)) {
    if (!Object.prototype.hasOwnProperty.call(rawStations, id)) entries.push([id, extra]);
  }

  const out = {};
  const canonicalIds = [];
  for (let i = 0; i < entries.length; i += 1) {
    const [id, raw] = entries[i];
    if (!raw || typeof raw !== 'object') continue;
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const aliasId = WALKMASK_STATION_ALIAS[id];
    const fallback = WORLD_STATIONS[id] || (aliasId ? WORLD_STATIONS[aliasId] : null);
    const meta = WALKMASK_STATION_META[id] || (aliasId ? WALKMASK_STATION_META[aliasId] : null);
    const entry = {
      id,
      name: String(raw.label || raw.name || fallback?.name || id),
      nameZh: String(raw.nameZh || meta?.nameZh || fallback?.nameZh || raw.label || id),
      zone: String(raw.zone || fallback?.zone || 'guild'),
      role: String(raw.role || meta?.role || fallback?.role || 'station'),
      x,
      y,
      standX: Number.isFinite(Number(raw.standX)) ? Number(raw.standX) : x,
      standY: Number.isFinite(Number(raw.standY)) ? Number(raw.standY) : y,
      interactRadius: Number.isFinite(Number(raw.interactRadius))
        ? Number(raw.interactRadius)
        : (meta?.interactRadius ?? fallback?.interactRadius ?? 88),
    };
    if (id === 'campfire_lounge' || id === 'tavern_lounge') {
      entry.loungeSpots = Array.isArray(raw.loungeSpots) && raw.loungeSpots.length > 0
        ? Object.freeze(raw.loungeSpots.map((sp) => Object.freeze({ x: Number(sp.x), y: Number(sp.y), activity: String(sp.activity || 'campfire') })))
        : buildWalkableLoungeSpots(x, y, grid, cols, rows, cellSize);
    }
    const frozen = Object.freeze(entry);
    out[id] = frozen;
    canonicalIds.push(id);
  }

  // Add bidirectional compatibility aliases (citadel_portal <-> citadel_gate, campfire_lounge <-> tavern_lounge)
  if (out.citadel_portal && !out.citadel_gate) {
    out.citadel_gate = Object.freeze({ ...out.citadel_portal, id: 'citadel_gate', canonicalId: 'citadel_portal' });
  } else if (out.citadel_gate && !out.citadel_portal) {
    out.citadel_portal = Object.freeze({ ...out.citadel_gate, id: 'citadel_portal', canonicalId: 'citadel_gate' });
  }
  if (out.campfire_lounge && !out.tavern_lounge) {
    out.tavern_lounge = Object.freeze({ ...out.campfire_lounge, id: 'tavern_lounge', canonicalId: 'campfire_lounge' });
  } else if (out.tavern_lounge && !out.campfire_lounge) {
    out.campfire_lounge = Object.freeze({ ...out.tavern_lounge, id: 'campfire_lounge', canonicalId: 'tavern_lounge' });
  }

  return {
    stations: Object.freeze(out),
    canonicalStationIds: Object.freeze(canonicalIds),
  };
}

function normalizeWalkmaskHabitats(rawHabitats) {
  if (!rawHabitats) return WILDERNESS_HABITATS;
  const list = Array.isArray(rawHabitats)
    ? rawHabitats
    : (typeof rawHabitats === 'object' ? Object.entries(rawHabitats).map(([id, h]) => ({ id, ...h })) : []);
  if (list.length === 0) return WILDERNESS_HABITATS;

  const out = {};
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object' || !raw.id) continue;
    const id = String(raw.id);
    const fallback = WILDERNESS_HABITATS[id] || null;
    const cx = Number.isFinite(Number(raw.cx)) ? Number(raw.cx) : Number(raw.x);
    const cy = Number.isFinite(Number(raw.cy)) ? Number(raw.cy) : Number(raw.y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    const radius = Number.isFinite(Number(raw.radius)) ? Number(raw.radius) : 96;
    const w = Number.isFinite(Number(raw.w)) ? Number(raw.w) : radius * 2;
    const h = Number.isFinite(Number(raw.h)) ? Number(raw.h) : radius * 2;
    const x = Number.isFinite(Number(raw.w)) && Number.isFinite(Number(raw.x)) ? Number(raw.x) : cx - radius;
    const y = Number.isFinite(Number(raw.h)) && Number.isFinite(Number(raw.y)) ? Number(raw.y) : cy - radius;

    const rawSpawns = Array.isArray(raw.spawnPoints) ? raw.spawnPoints : [];
    const spawnPoints = rawSpawns
      .map((pt) => {
        if (Array.isArray(pt) && pt.length >= 2) {
          return Object.freeze({ x: Number(pt[0]), y: Number(pt[1]) });
        }
        if (pt && typeof pt === 'object' && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
          return Object.freeze({ x: Number(pt.x), y: Number(pt.y) });
        }
        return null;
      })
      .filter((pt) => pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));

    out[id] = Object.freeze({
      id,
      name: String(raw.name || fallback?.name || id),
      nameZh: String(raw.nameZh || fallback?.nameZh || raw.name || id),
      zone: String(raw.zone || fallback?.zone || 'wilderness'),
      tiers: Object.freeze(Array.isArray(raw.tiers) ? raw.tiers.map(Number) : [...(fallback?.tiers || [1])]),
      x,
      y,
      w,
      h,
      cx,
      cy,
      radius,
      spawnPoints: Object.freeze(spawnPoints.length > 0 ? spawnPoints : [Object.freeze({ x: cx, y: cy })]),
    });
  }

  return Object.keys(out).length > 0 ? Object.freeze(out) : WILDERNESS_HABITATS;
}

export function loadWalkmask(walkmaskJson) {
  if (!walkmaskJson || typeof walkmaskJson !== 'object') {
    return createProceduralWorld();
  }

  const width = Number(walkmaskJson.width) || WORLD_W;
  const height = Number(walkmaskJson.height) || WORLD_H;
  const cellSize = Number(walkmaskJson.cellSize ?? walkmaskJson.cell_size ?? walkmaskJson.navCell) || NAV_CELL;
  const cols = Number(walkmaskJson.cols) || Math.round(width / cellSize);
  const rows = Number(walkmaskJson.rows) || Math.round(height / cellSize);
  const walkableValue = walkmaskJson.walkableValue ?? walkmaskJson.walkable_value ?? 1;
  const encoding = String(walkmaskJson.encoding || '');

  let grid;
  if (walkmaskJson.rle && (encoding === '' || encoding === 'rle_pairs' || encoding === 'rle')) {
    grid = decodeWalkmaskRle(walkmaskJson.rle, cols, rows, walkableValue);
  } else if (walkmaskJson.rle) {
    grid = decodeWalkmaskRle(walkmaskJson.rle, cols, rows, walkableValue);
  } else if (Array.isArray(walkmaskJson.rows_rle)) {
    grid = new Uint8Array(cols * rows);
    for (let y = 0; y < Math.min(rows, walkmaskJson.rows_rle.length); y += 1) {
      const rowGrid = decodeWalkmaskRle(walkmaskJson.rows_rle[y], cols, 1, walkableValue);
      grid.set(rowGrid, y * cols);
    }
  } else if (walkmaskJson.grid instanceof Uint8Array && walkmaskJson.grid.length === cols * rows) {
    grid = new Uint8Array(walkmaskJson.grid);
  } else if (Array.isArray(walkmaskJson.grid)) {
    grid = new Uint8Array(cols * rows);
    if (Array.isArray(walkmaskJson.grid[0])) {
      for (let y = 0; y < Math.min(rows, walkmaskJson.grid.length); y += 1) {
        const row = walkmaskJson.grid[y];
        for (let x = 0; x < Math.min(cols, row.length); x += 1) {
          grid[y * cols + x] = Number(row[x]) === walkableValue ? NAV_STATE.WALKABLE : NAV_STATE.BLOCKED;
        }
      }
    } else {
      for (let i = 0; i < Math.min(grid.length, walkmaskJson.grid.length); i += 1) {
        grid[i] = Number(walkmaskJson.grid[i]) === walkableValue ? NAV_STATE.WALKABLE : NAV_STATE.BLOCKED;
      }
    }
  } else {
    grid = new Uint8Array(cols * rows);
    grid.fill(NAV_STATE.WALKABLE);
  }

  const rawPolys = walkmaskJson.blockedPolygons ?? walkmaskJson.blocked_polygons ?? walkmaskJson.polygons ?? [];
  const blockedPolygons = Array.isArray(rawPolys)
    ? rawPolys.map((p, idx) => normalizePolygon(p, idx)).filter(Boolean)
    : [];

  for (let i = 0; i < blockedPolygons.length; i += 1) {
    rasterizePolygonIntoGrid(grid, cols, rows, cellSize, blockedPolygons[i]);
  }

  const clearancePx = computeClearanceGrid(grid, cols, rows, cellSize);
  const zones = normalizeWalkmaskZones(walkmaskJson.zones);
  const { stations, canonicalStationIds } = normalizeWalkmaskStations(walkmaskJson.stations, grid, cols, rows, cellSize);
  const habitats = normalizeWalkmaskHabitats(walkmaskJson.habitats);

  return {
    width,
    height,
    cellSize,
    cols,
    rows,
    grid,
    clearancePx,
    blockedPolygons,
    zones,
    stations,
    stationIds: canonicalStationIds,
    habitats,
    recommendedFootClearance: walkmaskJson.stations ? 6 : DEFAULT_FOOT_CLEARANCE,
    source: 'walkmask_json',
  };
}

export const loadWalkmaskData = loadWalkmask;

export function exportWalkmaskJson(world) {
  return {
    width: world.width,
    height: world.height,
    cellSize: world.cellSize,
    cols: world.cols,
    rows: world.rows,
    walkableValue: NAV_STATE.WALKABLE,
    rle: encodeWalkmaskRle(world.grid),
    blockedPolygons: world.blockedPolygons.map((p) => ({
      id: p.id,
      kind: p.kind,
      points: p.points.map((pt) => [pt.x, pt.y]),
    })),
  };
}

// ============================================================================
// Spatial Lookups (Zones, Stations, Habitats, Walkability & Nearest Snap)
// ============================================================================

export function getZoneAt(world, x, y) {
  const zones = world?.zones || WORLD_ZONES;
  for (let i = 0; i < zones.length; i += 1) {
    const z = zones[i];
    if (x >= z.x && x < z.x + z.w && y >= z.y && y < z.y + z.h) {
      return z;
    }
  }
  return zones[0] || null;
}

export function getHabitatAt(world, x, y) {
  const habitats = world?.habitats || WILDERNESS_HABITATS;
  const list = Array.isArray(habitats) ? habitats : Object.values(habitats);
  for (let i = 0; i < list.length; i += 1) {
    const h = list[i];
    if (!h) continue;
    if (Number.isFinite(h.radius) && h.radius > 0 && Number.isFinite(h.cx) && Number.isFinite(h.cy)) {
      const dx = x - h.cx;
      const dy = y - h.cy;
      if (dx * dx + dy * dy <= h.radius * h.radius) {
        return h;
      }
    } else if (x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h) {
      return h;
    }
  }
  return null;
}

export function getStation(world, stationId) {
  const stations = world?.stations || WORLD_STATIONS;
  if (stations[stationId]) return stations[stationId];
  const alias = WALKMASK_STATION_ALIAS[stationId];
  if (alias && stations[alias]) return stations[alias];
  return null;
}

export function isCellWalkable(world, cx, cy, clearancePx = 0) {
  if (!world || !world.grid) return false;
  if (cx < 0 || cy < 0 || cx >= world.cols || cy >= world.rows) return false;
  const idx = cy * world.cols + cx;
  if (world.grid[idx] === NAV_STATE.BLOCKED) return false;
  if (clearancePx > 0 && world.clearancePx) {
    return world.clearancePx[idx] >= clearancePx;
  }
  return true;
}

export function isPointWalkable(world, x, y, clearancePx = DEFAULT_FOOT_CLEARANCE) {
  if (!world || !world.grid) return false;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const r = Math.max(0, Number(clearancePx) || 0);
  if (x - r < 0 || y - r < 0 || x + r > world.width || y + r > world.height) return false;

  const cx = Math.floor(x / world.cellSize);
  const cy = Math.floor(y / world.cellSize);
  if (cx < 0 || cy < 0 || cx >= world.cols || cy >= world.rows) return false;
  if (world.grid[cy * world.cols + cx] === NAV_STATE.BLOCKED) return false;

  const rEff = Math.max(0, r - 0.25);
  if (rEff > 0) {
    const cell = world.cellSize;
    const minCx = Math.max(0, Math.floor((x - rEff) / cell));
    const maxCx = Math.min(world.cols - 1, Math.floor((x + rEff - 1e-4) / cell));
    const minCy = Math.max(0, Math.floor((y - rEff) / cell));
    const maxCy = Math.min(world.rows - 1, Math.floor((y + rEff - 1e-4) / cell));
    const rSq = rEff * rEff;

    for (let gy = minCy; gy <= maxCy; gy += 1) {
      const rowOff = gy * world.cols;
      const ry = gy * cell;
      for (let gx = minCx; gx <= maxCx; gx += 1) {
        if (world.grid[rowOff + gx] === NAV_STATE.BLOCKED) {
          const rx = gx * cell;
          const qx = x < rx ? rx : x > rx + cell ? rx + cell : x;
          const qy = y < ry ? ry : y > ry + cell ? ry + cell : y;
          const dx = x - qx;
          const dy = y - qy;
          if (dx * dx + dy * dy < rSq) return false;
        }
      }
    }
  }

  // Exact polygon edge clearance check
  const polys = world.blockedPolygons;
  if (Array.isArray(polys)) {
    const rSq = rEff * rEff;
    for (let i = 0; i < polys.length; i += 1) {
      const poly = polys[i];
      const b = poly.bbox;
      if (x + rEff < b.minX || x - rEff > b.maxX || y + rEff < b.minY || y - rEff > b.maxY) {
        continue;
      }
      if (pointInPolygon(x, y, poly)) return false;
      if (rEff > 0) {
        const edge = distanceToPolygonEdge(x, y, poly);
        if (edge.distSq < rSq) return false;
      }
    }
  }

  return true;
}

export function findNearestWalkablePoint(
  world,
  x,
  y,
  clearancePx = DEFAULT_FOOT_CLEARANCE,
  maxSearchPx = 280,
) {
  if (!world || !world.grid) return null;
  const wx = Number(x);
  const wy = Number(y);
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return null;

  const r = Math.max(0, Number(clearancePx) || 0);
  if (isPointWalkable(world, wx, wy, r)) {
    return { x: wx, y: wy };
  }

  const cell = world.cellSize;
  const baseCx = Math.max(0, Math.min(world.cols - 1, Math.floor(wx / cell)));
  const baseCy = Math.max(0, Math.min(world.rows - 1, Math.floor(wy / cell)));
  const maxRing = Math.max(1, Math.ceil(maxSearchPx / cell));

  for (let ring = 1; ring <= maxRing; ring += 1) {
    let best = null;
    let bestDistSq = Infinity;

    for (let dy = -ring; dy <= ring; dy += 1) {
      const cy = baseCy + dy;
      if (cy < 0 || cy >= world.rows) continue;
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
        const cx = baseCx + dx;
        if (cx < 0 || cx >= world.cols) continue;
        if (!isCellWalkable(world, cx, cy, r)) continue;
        const px = (cx + 0.5) * cell;
        const py = (cy + 0.5) * cell;
        const dSq = (px - wx) * (px - wx) + (py - wy) * (py - wy);
        if (dSq < bestDistSq && isPointWalkable(world, px, py, r)) {
          bestDistSq = dSq;
          best = { x: px, y: py };
        }
      }
    }
    if (best) return best;
  }

  return null;
}

// ============================================================================
// Line-of-Sight & 8-Directional A* + Funnel String-Pulling on 4px Walkmask
// ============================================================================

const OCTILE_DX = new Int8Array([1, -1, 0, 0, 1, -1, 1, -1]);
const OCTILE_DY = new Int8Array([0, 0, 1, -1, 1, 1, -1, -1]);
const OCTILE_COST = new Float32Array([1, 1, 1, 1, Math.SQRT2, Math.SQRT2, Math.SQRT2, Math.SQRT2]);
const OCTILE_D2 = Math.SQRT2 - 1.0;

function octileHeuristic(dx, dy) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  return ax > ay ? ax + OCTILE_D2 * ay : ay + OCTILE_D2 * ax;
}

// Allocation-free typed-array binary min-heap for fast 512x320 A*
class TypedMinHeap {
  constructor(initialCap = 4096) {
    this.cap = initialCap;
    this.size = 0;
    this.idx = new Int32Array(initialCap);
    this.f = new Float32Array(initialCap);
  }

  _grow() {
    const nextCap = this.cap * 2;
    const nextIdx = new Int32Array(nextCap);
    const nextF = new Float32Array(nextCap);
    nextIdx.set(this.idx);
    nextF.set(this.f);
    this.idx = nextIdx;
    this.f = nextF;
    this.cap = nextCap;
  }

  push(nodeIdx, fVal) {
    if (this.size >= this.cap) this._grow();
    let i = this.size;
    this.size += 1;
    const idxArr = this.idx;
    const fArr = this.f;
    idxArr[i] = nodeIdx;
    fArr[i] = fVal;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (fArr[parent] <= fArr[i]) break;
      const ti = idxArr[parent];
      const tf = fArr[parent];
      idxArr[parent] = idxArr[i];
      fArr[parent] = fArr[i];
      idxArr[i] = ti;
      fArr[i] = tf;
      i = parent;
    }
  }

  pop() {
    if (this.size === 0) return -1;
    const idxArr = this.idx;
    const fArr = this.f;
    const top = idxArr[0];
    this.size -= 1;
    const n = this.size;
    if (n > 0) {
      idxArr[0] = idxArr[n];
      fArr[0] = fArr[n];
      let i = 0;
      while (true) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = i;
        if (left < n && fArr[left] < fArr[smallest]) smallest = left;
        if (right < n && fArr[right] < fArr[smallest]) smallest = right;
        if (smallest === i) break;
        const ti = idxArr[i];
        const tf = fArr[i];
        idxArr[i] = idxArr[smallest];
        fArr[i] = fArr[smallest];
        idxArr[smallest] = ti;
        fArr[smallest] = tf;
        i = smallest;
      }
    }
    return top;
  }
}

export function hasLineOfSight(world, ax, ay, bx, by, clearancePx = DEFAULT_FOOT_CLEARANCE) {
  const dist = Math.hypot(bx - ax, by - ay);
  if (dist <= 1e-4) return isPointWalkable(world, ax, ay, clearancePx);
  const step = Math.max(1.5, Math.min(world.cellSize * 0.5, 2.0));
  const count = Math.max(1, Math.ceil(dist / step));
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const px = ax + (bx - ax) * t;
    const py = ay + (by - ay) * t;
    if (!isPointWalkable(world, px, py, clearancePx)) {
      return false;
    }
  }
  return true;
}

// Greedy forward-looking funnel string-pulling to remove zig-zags while preserving clearance.
export function stringPullPath(world, rawPoints, clearancePx = DEFAULT_FOOT_CLEARANCE) {
  if (!Array.isArray(rawPoints) || rawPoints.length <= 2) {
    return Array.isArray(rawPoints) ? rawPoints.slice() : [];
  }
  const smoothed = [rawPoints[0]];
  let anchorIdx = 0;
  const lastIdx = rawPoints.length - 1;

  while (anchorIdx < lastIdx) {
    // Binary/backward scan for furthest visible point from anchor
    let nextIdx = anchorIdx + 1;
    // Quick check if final goal is directly visible
    if (hasLineOfSight(world, rawPoints[anchorIdx].x, rawPoints[anchorIdx].y, rawPoints[lastIdx].x, rawPoints[lastIdx].y, clearancePx)) {
      smoothed.push(rawPoints[lastIdx]);
      break;
    }
    // Binary search furthest visible point within window, then verify monotonically
    let lo = anchorIdx + 1;
    let hi = lastIdx - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (hasLineOfSight(world, rawPoints[anchorIdx].x, rawPoints[anchorIdx].y, rawPoints[mid].x, rawPoints[mid].y, clearancePx)) {
        nextIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    // Also check ahead up to 16 points in case non-convex alcove briefly occluded mid
    const lookLimit = Math.min(lastIdx, nextIdx + 16);
    for (let k = lookLimit; k > nextIdx; k -= 1) {
      if (hasLineOfSight(world, rawPoints[anchorIdx].x, rawPoints[anchorIdx].y, rawPoints[k].x, rawPoints[k].y, clearancePx)) {
        nextIdx = k;
        break;
      }
    }
    smoothed.push(rawPoints[nextIdx]);
    anchorIdx = nextIdx;
  }

  return smoothed;
}

function findPathWithClearance(world, startPt, goalPt, clearance, options) {
  const snap = options.snap !== false;
  const maxSnapPx = Number.isFinite(options.maxSnapPx) ? Number(options.maxSnapPx) : 280;

  let start = { x: Number(startPt.x), y: Number(startPt.y) };
  let goal = { x: Number(goalPt.x), y: Number(goalPt.y) };
  if (!Number.isFinite(start.x) || !Number.isFinite(start.y) || !Number.isFinite(goal.x) || !Number.isFinite(goal.y)) {
    return [];
  }

  if (!isPointWalkable(world, start.x, start.y, clearance)) {
    if (!snap) return [];
    const snapped = findNearestWalkablePoint(world, start.x, start.y, clearance, maxSnapPx);
    if (!snapped) return [];
    start = snapped;
  }

  if (!isPointWalkable(world, goal.x, goal.y, clearance)) {
    if (!snap) return [];
    const snapped = findNearestWalkablePoint(world, goal.x, goal.y, clearance, maxSnapPx);
    if (!snapped) return [];
    goal = snapped;
  }

  const directDist = Math.hypot(goal.x - start.x, goal.y - start.y);
  if (directDist <= 1.5) return [];

  // Fast direct Line-of-Sight shortcut
  if (hasLineOfSight(world, start.x, start.y, goal.x, goal.y, clearance)) {
    return [{ x: goal.x, y: goal.y }];
  }

  const cell = world.cellSize;
  const cols = world.cols;
  const rows = world.rows;
  const total = cols * rows;
  const grid = world.grid;
  const clearGrid = world.clearancePx;

  let sCx = Math.max(0, Math.min(cols - 1, Math.floor(start.x / cell)));
  let sCy = Math.max(0, Math.min(rows - 1, Math.floor(start.y / cell)));
  let gCx = Math.max(0, Math.min(cols - 1, Math.floor(goal.x / cell)));
  let gCy = Math.max(0, Math.min(rows - 1, Math.floor(goal.y / cell)));

  // Slightly relax grid clearance check by half a cell to avoid over-blocking narrow passages;
  // string-pulling and wall-slide enforce exact pixel clearance.
  const gridClearMin = Math.max(0, clearance - cell * 0.45);

  if (grid[sCy * cols + sCx] === NAV_STATE.BLOCKED || clearGrid[sCy * cols + sCx] < gridClearMin) {
    const snapped = findNearestWalkablePoint(world, start.x, start.y, clearance, maxSnapPx);
    if (!snapped) return [];
    sCx = Math.floor(snapped.x / cell);
    sCy = Math.floor(snapped.y / cell);
  }
  if (grid[gCy * cols + gCx] === NAV_STATE.BLOCKED || clearGrid[gCy * cols + gCx] < gridClearMin) {
    const snapped = findNearestWalkablePoint(world, goal.x, goal.y, clearance, maxSnapPx);
    if (!snapped) return [];
    gCx = Math.floor(snapped.x / cell);
    gCy = Math.floor(snapped.y / cell);
  }

  if (sCx === gCx && sCy === gCy) {
    return [{ x: goal.x, y: goal.y }];
  }

  const gScore = new Float32Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  const startIdx = sCy * cols + sCx;
  const goalIdx = gCy * cols + gCx;
  gScore[startIdx] = 0;

  const heap = new TypedMinHeap(4096);
  // 1.02 mild weighted tie-breaker speeds up open-field 512x320 search dramatically while staying near-optimal
  const hWeight = Number.isFinite(options.heuristicWeight) ? Number(options.heuristicWeight) : 1.02;
  heap.push(startIdx, octileHeuristic(gCx - sCx, gCy - sCy) * hWeight);

  const maxNodes = Number.isFinite(options.maxNodes) ? Number(options.maxNodes) : total;
  let expanded = 0;
  let found = false;

  while (heap.size > 0 && expanded < maxNodes) {
    const curIdx = heap.pop();
    if (closed[curIdx]) continue;
    if (curIdx === goalIdx) {
      found = true;
      break;
    }
    closed[curIdx] = 1;
    expanded += 1;

    const cy = Math.floor(curIdx / cols);
    const cx = curIdx - cy * cols;
    const curG = gScore[curIdx];

    for (let d = 0; d < 8; d += 1) {
      const dx = OCTILE_DX[d];
      const dy = OCTILE_DY[d];
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;

      const nIdx = ny * cols + nx;
      if (closed[nIdx]) continue;
      if (grid[nIdx] === NAV_STATE.BLOCKED || clearGrid[nIdx] < gridClearMin) continue;

      // Strict corner-cutting guard for diagonal moves
      if (dx !== 0 && dy !== 0) {
        const idxA = cy * cols + nx;
        const idxB = ny * cols + cx;
        if (
          grid[idxA] === NAV_STATE.BLOCKED ||
          grid[idxB] === NAV_STATE.BLOCKED ||
          clearGrid[idxA] < gridClearMin ||
          clearGrid[idxB] < gridClearMin
        ) {
          continue;
        }
      }

      // Mild wall-hugging repulsion penalty so agents prefer natural open paths
      const cVal = clearGrid[nIdx];
      const hugPenalty = cVal < clearance + 6 ? 0.15 : 0;
      const nextG = curG + OCTILE_COST[d] + hugPenalty;

      if (nextG < gScore[nIdx]) {
        gScore[nIdx] = nextG;
        cameFrom[nIdx] = curIdx;
        const h = octileHeuristic(gCx - nx, gCy - ny) * hWeight;
        heap.push(nIdx, nextG + h);
      }
    }
  }

  if (!found) return [];

  // Reconstruct pixel polyline from start -> goal
  const rev = [];
  let trace = goalIdx;
  while (trace !== -1 && trace !== startIdx) {
    const ty = Math.floor(trace / cols);
    const tx = trace - ty * cols;
    rev.push({ x: (tx + 0.5) * cell, y: (ty + 0.5) * cell });
    trace = cameFrom[trace];
  }
  rev.reverse();

  const fullChain = [start, ...rev];
  fullChain[fullChain.length - 1] = goal;

  const pulled = options.smooth === false ? fullChain : stringPullPath(world, fullChain, clearance);
  // Drop the starting point so callers walk directly toward waypoints[0]
  return pulled.length > 1 ? pulled.slice(1) : [{ x: goal.x, y: goal.y }];
}

export function findPath(world, startPt, goalPt, options = {}) {
  if (!world || !world.grid || !startPt || !goalPt) return [];

  const clearance = Number.isFinite(options.clearance)
    ? Math.max(0, Number(options.clearance))
    : DEFAULT_FOOT_CLEARANCE;

  const primary = findPathWithClearance(world, startPt, goalPt, clearance, options);
  if (primary.length > 0) return primary;

  // Narrow-bridge compatibility fallback (e.g., 16px stone trails in hand-painted walkmask.json)
  if (options.allowNarrowFallback !== false && clearance > Math.max(4, world.cellSize * 1.5)) {
    const narrowClear = Math.max(4, world.cellSize * 1.5);
    return findPathWithClearance(world, startPt, goalPt, narrowClear, options);
  }
  return [];
}
