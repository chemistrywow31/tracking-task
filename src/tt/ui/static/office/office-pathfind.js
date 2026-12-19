// 4px Exact Polygon Walkmask, Rotated Circle-vs-Polygon Colliders,
// SDF Edge-Tangent Smooth Wall-Slide & 8-Dir Octile A* + LOS String-Pulling (v6).
// Pure native ES Module (zero external deps, zero DOM/window reads).
// Preserves 100% backward-compatible 32px TILE_SIZE / findTilePath APIs while upgrading
// findWorldPath, canStandAtWorldPos, and moveWithWallSlide to 4px precision NavGrid + polyColliders[].

import {
  TILE_KIND,
  TILE_SIZE,
  NAV_CELL,
  NAV_KIND,
  getRoomAtWorldPos,
} from './office-layout.js';

const WALKABLE_KINDS = new Set([
  TILE_KIND.CORRIDOR,
  TILE_KIND.ROOM_FLOOR,
  TILE_KIND.STAIR,
  TILE_KIND.LOUNGE_FLOOR,
  TILE_KIND.BOSS_FLOOR,
  TILE_KIND.BALCONY_FLOOR,
  TILE_KIND.DOOR,
]);

const CARDINAL_DIRS = Object.freeze([
  Object.freeze([1, 0]),
  Object.freeze([-1, 0]),
  Object.freeze([0, 1]),
  Object.freeze([0, -1]),
]);

const OCTILE_DIRS = Object.freeze([
  Object.freeze([1, 0, 1.0]),
  Object.freeze([-1, 0, 1.0]),
  Object.freeze([0, 1, 1.0]),
  Object.freeze([0, -1, 1.0]),
  Object.freeze([1, 1, Math.SQRT2]),
  Object.freeze([-1, 1, Math.SQRT2]),
  Object.freeze([1, -1, Math.SQRT2]),
  Object.freeze([-1, -1, Math.SQRT2]),
]);

const BOUND_EPS = 1e-4;
// Default search distance when depenetrating an agent whose position is invalid for its own radius
const UNSTUCK_SEARCH_PX = 24;
// Legacy foot radius used to anchor path endpoints when the caller does not pass options.agentRadius
const DEFAULT_ANCHOR_RADIUS = 4;
const OCTILE_D2 = Math.SQRT2 - 1.0;

// ============================================================================
// Exact 2D Polygon & Circle-vs-Polygon Geometry Primitives (v6)
// ============================================================================

export function pointInPolygon(px, py, pts) {
  if (!Array.isArray(pts) || pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    if ((yi > py) !== (yj > py)) {
      const xIntersect = xi + ((py - yi) * (xj - xi)) / (yj - yi);
      if (px < xIntersect) inside = !inside;
    }
  }
  return inside;
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) {
    return { distSq: wx * wx + wy * wy, qx: ax, qy: ay };
  }
  let t = (wx * vx + wy * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + vx * t;
  const qy = ay + vy * t;
  const dx = px - qx;
  const dy = py - qy;
  return { distSq: dx * dx + dy * dy, qx, qy };
}

export function circleIntersectsPolygon(cx, cy, radius, pts) {
  if (!Array.isArray(pts) || pts.length < 3) return false;
  if (pointInPolygon(cx, cy, pts)) return true;
  if (radius <= 0) return false;
  const rSq = radius * radius;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const res = pointToSegmentDistSq(cx, cy, pts[j][0], pts[j][1], pts[i][0], pts[i][1]);
    if (res.distSq < rSq) return true;
  }
  return false;
}

function closestPolygonNormal(cx, cy, pts) {
  const n = pts.length;
  let bestDistSq = Infinity;
  let bestQx = cx;
  let bestQy = cy;
  let bestEx = 1;
  let bestEy = 0;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const ax = pts[j][0];
    const ay = pts[j][1];
    const bx = pts[i][0];
    const by = pts[i][1];
    const res = pointToSegmentDistSq(cx, cy, ax, ay, bx, by);
    if (res.distSq < bestDistSq) {
      bestDistSq = res.distSq;
      bestQx = res.qx;
      bestQy = res.qy;
      bestEx = bx - ax;
      bestEy = by - ay;
    }
  }
  const dx = cx - bestQx;
  const dy = cy - bestQy;
  const d = Math.hypot(dx, dy);
  if (d > 1e-4) {
    const inside = pointInPolygon(cx, cy, pts);
    const sign = inside ? -1 : 1;
    return { nx: (dx / d) * sign, ny: (dy / d) * sign, dist: d };
  }
  const eLen = Math.hypot(bestEx, bestEy) || 1;
  // Perpendicular to edge pointing away from polygon centroid
  let centX = 0;
  let centY = 0;
  for (let i = 0; i < n; i += 1) {
    centX += pts[i][0];
    centY += pts[i][1];
  }
  centX /= n;
  centY /= n;
  let nx = -bestEy / eLen;
  let ny = bestEx / eLen;
  if (nx * (bestQx - centX) + ny * (bestQy - centY) < 0) {
    nx = -nx;
    ny = -ny;
  }
  return { nx, ny, dist: 0 };
}

// ============================================================================
// Legacy 32px Tile Walkability & Cardinal A* (100% backward-compatible)
// ============================================================================

export function isWalkableTile(floorplan, tx, ty) {
  if (!floorplan || !floorplan.grid) return false;
  if (!Number.isInteger(tx) || !Number.isInteger(ty)) return false;
  if (tx < 0 || ty < 0 || ty >= floorplan.rows || tx >= floorplan.cols) return false;
  const row = floorplan.grid[ty];
  if (!row) return false;
  return WALKABLE_KINDS.has(row[tx]);
}

export function findNearestWalkableTile(floorplan, tx, ty, maxRadius = 3) {
  if (!floorplan || !floorplan.grid) return null;
  const baseX = Math.floor(Number(tx));
  const baseY = Math.floor(Number(ty));
  if (!Number.isFinite(baseX) || !Number.isFinite(baseY)) return null;

  if (isWalkableTile(floorplan, baseX, baseY)) {
    return { tx: baseX, ty: baseY };
  }

  const limit = Math.max(0, Math.floor(Number(maxRadius) || 0));
  for (let r = 1; r <= limit; r += 1) {
    let best = null;
    let bestDistSq = Infinity;
    let bestManh = Infinity;

    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const cx = baseX + dx;
        const cy = baseY + dy;
        if (!isWalkableTile(floorplan, cx, cy)) continue;
        const distSq = dx * dx + dy * dy;
        const manh = Math.abs(dx) + Math.abs(dy);
        if (distSq < bestDistSq || (distSq === bestDistSq && manh < bestManh)) {
          bestDistSq = distSq;
          bestManh = manh;
          best = { tx: cx, ty: cy };
        }
      }
    }
    if (best) return best;
  }

  return null;
}

class BinaryMinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  push(node) {
    const arr = this.items;
    arr.push(node);
    let idx = arr.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (arr[parent].f <= arr[idx].f) break;
      const tmp = arr[parent];
      arr[parent] = arr[idx];
      arr[idx] = tmp;
      idx = parent;
    }
  }

  pop() {
    const arr = this.items;
    const len = arr.length;
    if (len === 0) return null;
    const top = arr[0];
    const last = arr.pop();
    if (len > 1) {
      arr[0] = last;
      let idx = 0;
      const n = arr.length;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < n && arr[left].f < arr[smallest].f) smallest = left;
        if (right < n && arr[right].f < arr[smallest].f) smallest = right;
        if (smallest === idx) break;
        const tmp = arr[idx];
        arr[idx] = arr[smallest];
        arr[smallest] = tmp;
        idx = smallest;
      }
    }
    return top;
  }
}

// Fast flat typed-array min-heap for 4px navGrid A* (~1-2ms across 90k+ cells, near-zero GC!)
class FlatNavMinHeap {
  constructor(initialCap = 2048) {
    this.idxs = new Int32Array(initialCap);
    this.fs = new Float32Array(initialCap);
    this.len = 0;
  }

  push(idx, f) {
    let i = this.len;
    if (i >= this.idxs.length) {
      const nextCap = this.idxs.length * 2;
      const nextIdxs = new Int32Array(nextCap);
      const nextFs = new Float32Array(nextCap);
      nextIdxs.set(this.idxs);
      nextFs.set(this.fs);
      this.idxs = nextIdxs;
      this.fs = nextFs;
    }
    this.idxs[i] = idx;
    this.fs[i] = f;
    this.len = i + 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.fs[p] <= this.fs[i]) break;
      const ti = this.idxs[p];
      const tf = this.fs[p];
      this.idxs[p] = this.idxs[i];
      this.fs[p] = this.fs[i];
      this.idxs[i] = ti;
      this.fs[i] = tf;
      i = p;
    }
  }

  pop() {
    if (this.len === 0) return -1;
    const top = this.idxs[0];
    this.len -= 1;
    const n = this.len;
    if (n > 0) {
      this.idxs[0] = this.idxs[n];
      this.fs[0] = this.fs[n];
      let i = 0;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let sm = i;
        if (l < n && this.fs[l] < this.fs[sm]) sm = l;
        if (r < n && this.fs[r] < this.fs[sm]) sm = r;
        if (sm === i) break;
        const ti = this.idxs[i];
        const tf = this.fs[i];
        this.idxs[i] = this.idxs[sm];
        this.fs[i] = this.fs[sm];
        this.idxs[sm] = ti;
        this.fs[sm] = tf;
        i = sm;
      }
    }
    return top;
  }
}

function findRoomContainingTile(floorplan, tx, ty) {
  if (!floorplan || !Array.isArray(floorplan.rooms)) return null;
  for (let i = 0; i < floorplan.rooms.length; i += 1) {
    const r = floorplan.rooms[i];
    if (tx >= r.tx && tx < r.tx + r.tw && ty >= r.ty && ty < r.ty + r.th) {
      return r;
    }
  }
  return null;
}

function tileInRoom(room, tx, ty) {
  if (!room) return false;
  return tx >= room.tx && tx < room.tx + room.tw && ty >= room.ty && ty < room.ty + room.th;
}

function tileStepCost(kind, tx, ty, startRoom, goalRoom) {
  if (kind === TILE_KIND.CORRIDOR || kind === TILE_KIND.STAIR || kind === TILE_KIND.DOOR) {
    return 1.0;
  }
  if (kind === TILE_KIND.LOUNGE_FLOOR || kind === TILE_KIND.BALCONY_FLOOR || kind === TILE_KIND.BOSS_FLOOR) {
    return 1.2;
  }
  if (kind === TILE_KIND.ROOM_FLOOR) {
    if (tileInRoom(startRoom, tx, ty) || tileInRoom(goalRoom, tx, ty)) {
      return 1.1;
    }
    return 2.6;
  }
  return Infinity;
}

export function findTilePath(floorplan, startTile, goalTile, options = {}) {
  if (!floorplan || !floorplan.grid || !startTile || !goalTile) return [];

  let sx = Math.floor(Number(startTile.tx));
  let sy = Math.floor(Number(startTile.ty));
  let gx = Math.floor(Number(goalTile.tx));
  let gy = Math.floor(Number(goalTile.ty));

  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(gx) || !Number.isFinite(gy)) {
    return [];
  }

  if (!isWalkableTile(floorplan, sx, sy)) {
    if (options.snapToWalkable) {
      const snapped = findNearestWalkableTile(floorplan, sx, sy, options.snapRadius ?? 3);
      if (!snapped) return [];
      sx = snapped.tx;
      sy = snapped.ty;
    } else {
      return [];
    }
  }

  if (!isWalkableTile(floorplan, gx, gy)) {
    if (options.snapToWalkable) {
      const snapped = findNearestWalkableTile(floorplan, gx, gy, options.snapRadius ?? 3);
      if (!snapped) return [];
      gx = snapped.tx;
      gy = snapped.ty;
    } else {
      return [];
    }
  }

  if (sx === gx && sy === gy) return [];

  const cols = floorplan.cols;
  const rows = floorplan.rows;
  const total = cols * rows;
  const grid = floorplan.grid;

  const startRoom = findRoomContainingTile(floorplan, sx, sy);
  const goalRoom = findRoomContainingTile(floorplan, gx, gy);

  const gScore = new Float64Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  const startIdx = sy * cols + sx;
  const goalIdx = gy * cols + gx;
  gScore[startIdx] = 0;

  const heap = new BinaryMinHeap();
  const h0 = Math.abs(gx - sx) + Math.abs(gy - sy);
  heap.push({ idx: startIdx, f: h0, g: 0 });

  const maxIterations = Math.max(total * 4, Number(options.maxNodes) || 0);
  let iterations = 0;

  while (heap.size > 0 && iterations < maxIterations) {
    iterations += 1;
    const current = heap.pop();
    const curIdx = current.idx;
    if (closed[curIdx]) continue;
    if (curIdx === goalIdx) {
      const reversed = [];
      let trace = goalIdx;
      while (trace !== -1 && trace !== startIdx) {
        const ty = Math.floor(trace / cols);
        const tx = trace - ty * cols;
        reversed.push({ tx, ty });
        trace = cameFrom[trace];
      }
      reversed.reverse();
      return reversed;
    }
    closed[curIdx] = 1;

    const cy = Math.floor(curIdx / cols);
    const cx = curIdx - cy * cols;
    const curG = gScore[curIdx];

    for (let d = 0; d < 4; d += 1) {
      const nx = cx + CARDINAL_DIRS[d][0];
      const ny = cy + CARDINAL_DIRS[d][1];
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
      const nIdx = ny * cols + nx;
      if (closed[nIdx]) continue;
      const kind = grid[ny][nx];
      if (!WALKABLE_KINDS.has(kind)) continue;

      const step = tileStepCost(kind, nx, ny, startRoom, goalRoom);
      const nextG = curG + step;
      if (nextG < gScore[nIdx]) {
        gScore[nIdx] = nextG;
        cameFrom[nIdx] = curIdx;
        const h = Math.abs(gx - nx) + Math.abs(gy - ny);
        heap.push({ idx: nIdx, f: nextG + h, g: nextG });
      }
    }
  }

  return [];
}

// ============================================================================
// 4px Exact Polygon Walkmask & Rotated Collider Collision Queries (v6)
// ============================================================================

function hasNavGrid(floorplan) {
  return Boolean(
    floorplan &&
    floorplan.navGrid &&
    floorplan.navCols > 0 &&
    floorplan.navRows > 0,
  );
}

export function isWalkableNavCell(floorplan, cx, cy) {
  if (!hasNavGrid(floorplan)) return false;
  if (cx < 0 || cy < 0 || cx >= floorplan.navCols || cy >= floorplan.navRows) return false;
  return floorplan.navGrid[cy * floorplan.navCols + cx] !== NAV_KIND.SOLID;
}

export function findNearestWalkableNavCell(floorplan, cx, cy, maxRadius = 16) {
  if (!hasNavGrid(floorplan)) return null;
  const bx = Math.floor(Number(cx));
  const by = Math.floor(Number(cy));
  if (!Number.isFinite(bx) || !Number.isFinite(by)) return null;
  if (isWalkableNavCell(floorplan, bx, by)) return { cx: bx, cy: by };

  const limit = Math.max(0, Math.floor(Number(maxRadius) || 0));
  for (let r = 1; r <= limit; r += 1) {
    let best = null;
    let bestDistSq = Infinity;
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const nx = bx + dx;
        const ny = by + dy;
        if (!isWalkableNavCell(floorplan, nx, ny)) continue;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          best = { cx: nx, cy: ny };
        }
      }
    }
    if (best) return best;
  }
  return null;
}

function circleHitsRect(wx, wy, rEff, rx, ry, rw, rh) {
  if (rEff <= 0) {
    return wx >= rx && wx < rx + rw && wy >= ry && wy < ry + rh;
  }
  const qx = wx < rx ? rx : wx > rx + rw ? rx + rw : wx;
  const qy = wy < ry ? ry : wy > ry + rh ? ry + rh : wy;
  const dx = wx - qx;
  const dy = wy - qy;
  return dx * dx + dy * dy < rEff * rEff;
}

function getPolyColliderList(floorplan) {
  if (Array.isArray(floorplan.polyColliders) && floorplan.polyColliders.length > 0) {
    return floorplan.polyColliders;
  }
  if (Array.isArray(floorplan.colliders) && floorplan.colliders.length > 0) {
    return floorplan.colliders;
  }
  return null;
}

export function canStandAtWorldPos(floorplan, wx, wy, radius = 6) {
  if (!floorplan || !floorplan.grid) return false;
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) return false;

  const r = Math.max(0, Number(radius) || 0);
  if (wx - r < 0 || wy - r < 0 || wx + r > floorplan.worldW || wy + r > floorplan.worldH) {
    return false;
  }

  // High-precision 4px NavGrid + exact rotated 2D polygon colliders[] mode
  if (hasNavGrid(floorplan)) {
    const rEff = Math.max(0, r - 0.25);

    // 1. Exact circle-vs-polygon rejection against every rotated furniture / glass / desk collider
    const polys = getPolyColliderList(floorplan);
    if (polys) {
      for (let i = 0; i < polys.length; i += 1) {
        const c = polys[i];
        if (Array.isArray(c.pts) && c.pts.length >= 3) {
          if (wx + rEff < c.minX || wx - rEff > c.maxX || wy + rEff < c.minY || wy - rEff > c.maxY) {
            continue;
          }
          if (circleIntersectsPolygon(wx, wy, rEff, c.pts)) {
            return false;
          }
        } else if (circleHitsRect(wx, wy, rEff, c.x, c.y, c.w, c.h)) {
          return false;
        }
      }
    }

    // 2. Circle-vs-4px-cell rejection against exact polygon-rasterized SOLID navGrid walls
    const cell = floorplan.navCell || NAV_CELL;
    const navCols = floorplan.navCols;
    const navRows = floorplan.navRows;
    const navGrid = floorplan.navGrid;

    if (r === 0) {
      const cx = Math.floor(wx / cell);
      const cy = Math.floor(wy / cell);
      return cx >= 0 && cy >= 0 && cx < navCols && cy < navRows && navGrid[cy * navCols + cx] !== NAV_KIND.SOLID;
    }

    const minCx = Math.max(0, Math.floor((wx - rEff) / cell));
    const maxCx = Math.min(navCols - 1, Math.floor((wx + rEff - BOUND_EPS) / cell));
    const minCy = Math.max(0, Math.floor((wy - rEff) / cell));
    const maxCy = Math.min(navRows - 1, Math.floor((wy + rEff - BOUND_EPS) / cell));

    for (let cy = minCy; cy <= maxCy; cy += 1) {
      const base = cy * navCols;
      const cellY = cy * cell;
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        if (navGrid[base + cx] === NAV_KIND.SOLID) {
          if (circleHitsRect(wx, wy, rEff, cx * cell, cellY, cell, cell)) {
            return false;
          }
        }
      }
    }
    return true;
  }

  // Legacy coarse 32px grid fallback (for synthetic test floorplans without navGrid)
  const ts = floorplan.tileSize || TILE_SIZE;
  if (r === 0) {
    const tx = Math.floor(wx / ts);
    const ty = Math.floor(wy / ts);
    return isWalkableTile(floorplan, tx, ty);
  }

  const minTx = Math.floor((wx - r) / ts);
  const maxTx = Math.floor((wx + r - BOUND_EPS) / ts);
  const minTy = Math.floor((wy - r) / ts);
  const maxTy = Math.floor((wy + r - BOUND_EPS) / ts);

  for (let ty = minTy; ty <= maxTy; ty += 1) {
    for (let tx = minTx; tx <= maxTx; tx += 1) {
      if (!isWalkableTile(floorplan, tx, ty)) {
        return false;
      }
    }
  }
  return true;
}

export function hasLineOfSight(floorplan, ax, ay, bx, by, radius = 6) {
  const dist = Math.hypot(bx - ax, by - ay);
  if (dist <= 1e-4) return canStandAtWorldPos(floorplan, ax, ay, radius);
  const step = 2.0;
  const count = Math.max(1, Math.ceil(dist / step));
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const px = ax + (bx - ax) * t;
    const py = ay + (by - ay) * t;
    if (!canStandAtWorldPos(floorplan, px, py, radius)) {
      return false;
    }
  }
  return true;
}

// Nearest point an agent of `radius` can actually stand on, searched in outward rings around (wx, wy).
// Returns { x, y } (the input itself when already standable) or null when nothing is standable within maxDist.
// Used to (a) resolve click-to-walk goals for the caller's real foot radius, (b) depenetrate an agent whose
// current position became invalid for its radius, (c) rescue the Boss after a floorplan rebuild.
export function findNearestStandableWorldPos(floorplan, wx, wy, radius = 6, maxDist = UNSTUCK_SEARCH_PX) {
  const x0 = Number(wx);
  const y0 = Number(wy);
  if (!floorplan || !Number.isFinite(x0) || !Number.isFinite(y0)) return null;
  if (canStandAtWorldPos(floorplan, x0, y0, radius)) return { x: x0, y: y0 };
  const limit = Math.max(1, Number(maxDist) || 0);
  for (let ring = 1; ring <= limit; ring += ring < UNSTUCK_SEARCH_PX ? 1 : 2) {
    // ~2px arc spacing per ring, starting due south so ties resolve deterministically
    const count = Math.max(8, Math.ceil((Math.PI * ring) / 2) * 2);
    for (let k = 0; k < count; k += 1) {
      const ang = (k / count) * Math.PI * 2;
      const px = x0 + Math.sin(ang) * ring;
      const py = y0 + Math.cos(ang) * ring;
      if (canStandAtWorldPos(floorplan, px, py, radius)) return { x: px, y: py };
    }
  }
  return null;
}

// ============================================================================
// Precomputed 4px Wall-Clearance Penalty Cache & Fast 8-Dir Octile A*
// ============================================================================

function getNavWallPenalty(floorplan) {
  if (floorplan._navWallPenalty && floorplan._navWallPenalty.length === floorplan.navCols * floorplan.navRows) {
    return floorplan._navWallPenalty;
  }
  const navCols = floorplan.navCols;
  const navRows = floorplan.navRows;
  const navGrid = floorplan.navGrid;
  const total = navCols * navRows;
  // Store quantized clearance cost (x10) so corridor centers are strongly preferred over wall edges
  const dist1 = new Uint8Array(total);
  for (let cy = 0; cy < navRows; cy += 1) {
    const base = cy * navCols;
    for (let cx = 0; cx < navCols; cx += 1) {
      const idx = base + cx;
      if (navGrid[idx] === NAV_KIND.SOLID) continue;
      let near1 = false;
      if (cx > 0 && navGrid[idx - 1] === NAV_KIND.SOLID) near1 = true;
      else if (cx + 1 < navCols && navGrid[idx + 1] === NAV_KIND.SOLID) near1 = true;
      else if (cy > 0 && navGrid[idx - navCols] === NAV_KIND.SOLID) near1 = true;
      else if (cy + 1 < navRows && navGrid[idx + navCols] === NAV_KIND.SOLID) near1 = true;
      else if (cx > 0 && cy > 0 && navGrid[idx - navCols - 1] === NAV_KIND.SOLID) near1 = true;
      else if (cx + 1 < navCols && cy > 0 && navGrid[idx - navCols + 1] === NAV_KIND.SOLID) near1 = true;
      else if (cx > 0 && cy + 1 < navRows && navGrid[idx + navCols - 1] === NAV_KIND.SOLID) near1 = true;
      else if (cx + 1 < navCols && cy + 1 < navRows && navGrid[idx + navCols + 1] === NAV_KIND.SOLID) near1 = true;
      if (near1) dist1[idx] = 1;
    }
  }

  const penalty = new Float32Array(total);
  for (let cy = 0; cy < navRows; cy += 1) {
    const base = cy * navCols;
    for (let cx = 0; cx < navCols; cx += 1) {
      const idx = base + cx;
      if (navGrid[idx] === NAV_KIND.SOLID) continue;
      if (dist1[idx]) {
        penalty[idx] = 3.2;
        continue;
      }
      // 2-cell ring (~8px from wall): mild preference for corridor center without blocking narrow doors
      let near2 = false;
      if (cx > 0 && dist1[idx - 1]) near2 = true;
      else if (cx + 1 < navCols && dist1[idx + 1]) near2 = true;
      else if (cy > 0 && dist1[idx - navCols]) near2 = true;
      else if (cy + 1 < navRows && dist1[idx + navCols]) near2 = true;
      if (near2) penalty[idx] = 0.85;
    }
  }
  floorplan._navWallPenalty = penalty;
  return penalty;
}

function readWorldPoint(pt) {
  if (!pt || typeof pt !== 'object') return null;
  const x = Number.isFinite(pt.x) ? pt.x : pt.wx;
  const y = Number.isFinite(pt.y) ? pt.y : pt.wy;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function octileHeuristic(dx, dy) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  return ax > ay ? ax + OCTILE_D2 * ay : ay + OCTILE_D2 * ax;
}

function pointInsideRoom(room, wx, wy) {
  if (!room) return false;
  return wx >= room.wx && wx < room.wx + room.w && wy >= room.wy && wy < room.wy + room.h;
}

// A* working set for the 4px nav grid, reused from one search to the next instead of allocated per search (about
// 9 bytes per nav cell each time, the bulk of the path-finding garbage when many agents re-plan). A search is
// synchronous and never re-enters, and every buffer is reset to its starting values before use, so results are
// exactly those of freshly allocated buffers.
const navScratch = { total: -1, gScore: null, cameFrom: null, closed: null, heap: new FlatNavMinHeap(2048) };
function takeNavScratch(total) {
  if (navScratch.total !== total) {
    navScratch.total = total;
    navScratch.gScore = new Float32Array(total);
    navScratch.cameFrom = new Int32Array(total);
    navScratch.closed = new Uint8Array(total);
  }
  navScratch.gScore.fill(1e30);
  navScratch.cameFrom.fill(-1);
  navScratch.closed.fill(0);
  navScratch.heap.len = 0;
  return navScratch;
}

function findNavWorldPath(floorplan, start, goalIn, options = {}) {
  let goal = goalIn;
  const cell = floorplan.navCell || NAV_CELL;
  const ts = floorplan.tileSize || TILE_SIZE;
  const navCols = floorplan.navCols;
  const navRows = floorplan.navRows;
  const navGrid = floorplan.navGrid;
  const strict = Boolean(options.strict);
  const snapCells = Math.max(8, Math.round(((options.snapRadius ?? 3) * ts) / cell));

  let sCx = Math.floor(start.x / cell);
  let sCy = Math.floor(start.y / cell);
  let gCx = Math.floor(goal.x / cell);
  let gCy = Math.floor(goal.y / cell);

  if (!isWalkableNavCell(floorplan, sCx, sCy)) {
    if (strict) return [];
    const snapped = findNearestWalkableNavCell(floorplan, sCx, sCy, snapCells);
    if (!snapped) return [];
    sCx = snapped.cx;
    sCy = snapped.cy;
  }
  if (!isWalkableNavCell(floorplan, gCx, gCy)) {
    if (strict) return [];
    const snapped = findNearestWalkableNavCell(floorplan, gCx, gCy, snapCells);
    if (!snapped) return [];
    gCx = snapped.cx;
    gCy = snapped.cy;
  }

  // Caller-supplied foot radius (Boss = 7): the path must END where that agent can really stand, otherwise it
  // arrives at a spot that is valid for the legacy 4px anchor but invalid for its own WASD collision radius
  // and every direction is blocked. Resolved BEFORE all early returns (direct-LOS / same-cell shortcuts).
  const hasAgentRadius = Number.isFinite(options.agentRadius) && Number(options.agentRadius) > 0;
  const agentRadius = hasAgentRadius ? Number(options.agentRadius) : DEFAULT_ANCHOR_RADIUS;
  if (hasAgentRadius && !canStandAtWorldPos(floorplan, goal.x, goal.y, agentRadius)) {
    if (strict) return [];
    // Search from the click when it lies on walkable nav, else from the cell the goal was snapped to
    const onNav = isWalkableNavCell(floorplan, Math.floor(goal.x / cell), Math.floor(goal.y / cell));
    const seedX = onNav ? goal.x : (gCx + 0.5) * cell;
    const seedY = onNav ? goal.y : (gCy + 0.5) * cell;
    const safe = findNearestStandableWorldPos(floorplan, seedX, seedY, agentRadius, snapCells * cell);
    if (!safe) return [];
    goal = safe;
    gCx = Math.floor(goal.x / cell);
    gCy = Math.floor(goal.y / cell);
    if (!isWalkableNavCell(floorplan, gCx, gCy)) return [];
  }

  // Fast direct LOS check when start & goal are already cleanly visible to each other
  const losRadius = Number.isFinite(options.clearanceRadius) ? Number(options.clearanceRadius) : 6;
  const startRoom = getRoomAtWorldPos(floorplan, start.x, start.y);
  const goalRoom = getRoomAtWorldPos(floorplan, goal.x, goal.y);
  const sameContext = (!startRoom && !goalRoom) || (startRoom && goalRoom && startRoom.id === goalRoom.id);

  const orthogonal = Boolean(options.orthogonal);
  if (
    sameContext &&
    Math.hypot(goal.x - start.x, goal.y - start.y) <= 180 &&
    hasLineOfSight(floorplan, start.x, start.y, goal.x, goal.y, losRadius)
  ) {
    if (Math.hypot(goal.x - start.x, goal.y - start.y) <= 1.2) return [];
    if (!orthogonal) {
      return subdivideWaypoints([{ x: start.x, y: start.y }, { x: goal.x, y: goal.y }], ts);
    }
    // Same shortcut walked as one corner when that corner is clear; otherwise the search below finds the way round
    const link = findOrthogonalLink(floorplan, start, goal, losRadius, null);
    if (link) {
      const pts = link.elbow ? [start, link.elbow, goal] : [start, goal];
      return subdivideWaypoints(pts.map((pt) => ({ x: pt.x, y: pt.y })), ts);
    }
  }

  if (sCx === gCx && sCy === gCy) {
    if (Math.hypot(goal.x - start.x, goal.y - start.y) <= 1.2) return [];
    return [{ x: goal.x, y: goal.y, tx: Math.floor(goal.x / ts), ty: Math.floor(goal.y / ts) }];
  }

  // Precompute room-penalty lookup for unrelated offices so paths never cut through other bays
  const rooms = Array.isArray(floorplan.rooms) ? floorplan.rooms : [];
  const otherOffices = [];
  for (let i = 0; i < rooms.length; i += 1) {
    const r = rooms[i];
    if (r.kind === 'boss' || r.kind === 'lounge') continue;
    if (startRoom && r.id === startRoom.id) continue;
    if (goalRoom && r.id === goalRoom.id) continue;
    otherOffices.push(r);
  }

  const wallPenalty = getNavWallPenalty(floorplan);
  const total = navCols * navRows;
  const { gScore, cameFrom, closed, heap } = takeNavScratch(total);

  const startIdx = sCy * navCols + sCx;
  const goalIdx = gCy * navCols + gCx;
  gScore[startIdx] = 0;

  heap.push(startIdx, octileHeuristic(gCx - sCx, gCy - sCy));

  const maxIterations = Math.max(total * 2, Number(options.maxNodes) || 0);
  let iterations = 0;
  let found = false;

  while (heap.len > 0 && iterations < maxIterations) {
    iterations += 1;
    const curIdx = heap.pop();
    if (closed[curIdx]) continue;
    if (curIdx === goalIdx) {
      found = true;
      break;
    }
    closed[curIdx] = 1;

    const cy = Math.floor(curIdx / navCols);
    const cx = curIdx - cy * navCols;
    const curG = gScore[curIdx];

    for (let d = 0; d < 8; d += 1) {
      const dx = OCTILE_DIRS[d][0];
      const dy = OCTILE_DIRS[d][1];
      const baseLen = OCTILE_DIRS[d][2];
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= navCols || ny >= navRows) continue;

      const nIdx = ny * navCols + nx;
      if (closed[nIdx]) continue;
      const nKind = navGrid[nIdx];
      if (nKind === NAV_KIND.SOLID) continue;

      // Strict corner-cutting prevention: diagonal move requires BOTH orthogonal neighbors walkable!
      if (dx !== 0 && dy !== 0) {
        if (navGrid[cy * navCols + nx] === NAV_KIND.SOLID || navGrid[ny * navCols + cx] === NAV_KIND.SOLID) {
          continue;
        }
      }

      let kindMult = 1.0;
      if (nKind === NAV_KIND.FLOOR) {
        const px = (nx + 0.5) * cell;
        const py = (ny + 0.5) * cell;
        let inOther = false;
        for (let oi = 0; oi < otherOffices.length; oi += 1) {
          if (pointInsideRoom(otherOffices[oi], px, py)) {
            inOther = true;
            break;
          }
        }
        kindMult = inOther ? 3.5 : 1.08;
      }

      const stepCost = baseLen * kindMult + wallPenalty[nIdx];
      const nextG = curG + stepCost;
      if (nextG < gScore[nIdx]) {
        gScore[nIdx] = nextG;
        cameFrom[nIdx] = curIdx;
        const h = octileHeuristic(gCx - nx, gCy - ny);
        heap.push(nIdx, nextG + h);
      }
    }
  }

  if (!found) return [];

  // Reconstruct raw 4px center-point path
  const rawPts = [];
  let trace = goalIdx;
  while (trace !== -1) {
    const cy = Math.floor(trace / navCols);
    const cx = trace - cy * navCols;
    rawPts.push({ x: (cx + 0.5) * cell, y: (cy + 0.5) * cell });
    if (trace === startIdx) break;
    trace = cameFrom[trace];
  }
  rawPts.reverse();

  // Anchor true start & goal coordinates if they have clear standing space
  if (canStandAtWorldPos(floorplan, start.x, start.y, 4)) {
    rawPts[0] = { x: start.x, y: start.y };
  }
  if (canStandAtWorldPos(floorplan, goal.x, goal.y, agentRadius)) {
    rawPts[rawPts.length - 1] = { x: goal.x, y: goal.y };
  }

  // Line-of-Sight String-Pulling / Funnel Smoothing with foot-radius clearance!
  const pulled = orthogonal
    ? orthogonalPullPath(floorplan, rawPts, losRadius, agentRadius)
    : stringPullPath(floorplan, rawPts, losRadius, agentRadius);

  // Subdivide long straight segments gently (<=24px) so motion is razor-straight AND path preview stays rich
  return subdivideWaypoints(pulled, ts);
}

function stringPullPath(floorplan, rawPts, losRadius, agentRadius = DEFAULT_ANCHOR_RADIUS) {
  if (rawPts.length <= 2) return rawPts;
  const out = [rawPts[0]];
  let anchor = 0;
  // Tight-spot fallback clearance follows the caller's foot radius (legacy 4px when no agentRadius is passed)
  const fallbackR = Math.min(losRadius, agentRadius);

  while (anchor < rawPts.length - 1) {
    const a = rawPts[anchor];
    const startClear = canStandAtWorldPos(floorplan, a.x, a.y, losRadius) ? losRadius : fallbackR;
    let best = anchor + 1;

    // Look ahead greedily from furthest reachable point back to anchor+1
    for (let j = rawPts.length - 1; j > anchor + 1; j -= 1) {
      const b = rawPts[j];
      const rCheck = Math.min(
        startClear,
        canStandAtWorldPos(floorplan, b.x, b.y, losRadius) ? losRadius : fallbackR,
      );
      if (hasLineOfSight(floorplan, a.x, a.y, b.x, b.y, rCheck)) {
        best = j;
        break;
      }
    }
    out.push(rawPts[best]);
    anchor = best;
  }

  return out;
}

// Orthogonal routes (`options.orthogonal`, used for the staff and the couriers). Their sprites face four ways only,
// so a leg walked at any other angle shows a character facing one way while drifting another. These routes are made
// of horizontal and vertical legs with square corners instead: the same searched path, pulled tight with corners
// rather than with free lines. A sideways offset up to this many px is not worth a corner and stays in the leg.
const ORTHO_JOG_PX = 4;

// How to walk a -> b with at most one corner and `radius` clearance all the way, or null when neither corner is
// clear. `prevAxis` ('h' / 'v') is the axis of the leg walked into `a`: carrying on along it comes first, so two
// links meet in a straight line when they can; a first link starts along its longer side.
function findOrthogonalLink(floorplan, a, b, radius, prevAxis) {
  const adx = Math.abs(b.x - a.x);
  const ady = Math.abs(b.y - a.y);
  if (adx <= ORTHO_JOG_PX || ady <= ORTHO_JOG_PX) {
    if (!hasLineOfSight(floorplan, a.x, a.y, b.x, b.y, radius)) return null;
    return { elbow: null, axis: adx >= ady ? 'h' : 'v' };
  }
  const horizontalFirst = prevAxis ? prevAxis === 'h' : adx >= ady;
  for (let pass = 0; pass < 2; pass += 1) {
    const hFirst = pass === 0 ? horizontalFirst : !horizontalFirst;
    const elbow = hFirst ? { x: b.x, y: a.y } : { x: a.x, y: b.y };
    if (
      canStandAtWorldPos(floorplan, elbow.x, elbow.y, radius) &&
      hasLineOfSight(floorplan, a.x, a.y, elbow.x, elbow.y, radius) &&
      hasLineOfSight(floorplan, elbow.x, elbow.y, b.x, b.y, radius)
    ) {
      return { elbow, axis: hFirst ? 'v' : 'h' };
    }
  }
  return null;
}

// Same greedy walk as stringPullPath, but each jump is a clear one-corner link instead of a clear straight line.
function orthogonalPullPath(floorplan, rawPts, losRadius, agentRadius = DEFAULT_ANCHOR_RADIUS) {
  if (rawPts.length <= 1) return rawPts;
  const out = [rawPts[0]];
  const fallbackR = Math.min(losRadius, agentRadius);
  let anchor = 0;
  let prevAxis = null;

  while (anchor < rawPts.length - 1) {
    const a = rawPts[anchor];
    const startClear = canStandAtWorldPos(floorplan, a.x, a.y, losRadius) ? losRadius : fallbackR;
    let best = anchor + 1;
    let link = null;
    for (let j = rawPts.length - 1; j > anchor; j -= 1) {
      const b = rawPts[j];
      const rCheck = Math.min(
        startClear,
        canStandAtWorldPos(floorplan, b.x, b.y, losRadius) ? losRadius : fallbackR,
      );
      link = findOrthogonalLink(floorplan, a, b, rCheck, prevAxis);
      if (link) {
        best = j;
        break;
      }
    }
    if (link) {
      if (link.elbow) out.push(link.elbow);
      prevAxis = link.axis;
    } else {
      prevAxis = null; // a spot too tight for a clear corner: take the searched step itself
    }
    out.push(rawPts[best]);
    anchor = best;
  }

  // A link ends on the searched path, which may run past the line the next link walks back along. Walking out and
  // straight back is never needed: drop the turning point and go directly (a stretch of a leg already checked).
  for (let i = 1; i < out.length - 1; i += 1) {
    const a = out[i - 1];
    const b = out[i];
    const c = out[i + 1];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    const lenProduct = Math.hypot(abx, aby) * Math.hypot(bcx, bcy);
    if (lenProduct <= 1e-6 || (abx * bcx + aby * bcy) / lenProduct > -0.985) continue;
    if (!hasLineOfSight(floorplan, a.x, a.y, c.x, c.y, fallbackR)) continue;
    out.splice(i, 1);
    i = Math.max(0, i - 2);
  }

  return out;
}

function subdivideWaypoints(pulled, ts) {
  if (pulled.length <= 1) return [];
  const maxSegLen = 24;
  const out = [];

  for (let i = 1; i < pulled.length; i += 1) {
    const a = pulled[i - 1];
    const b = pulled[i];
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    if (dist < 1e-4) continue;
    const chunks = Math.max(1, Math.ceil(dist / maxSegLen));
    for (let k = 1; k <= chunks; k += 1) {
      const t = k / chunks;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      out.push({
        x,
        y,
        tx: Math.floor(x / ts),
        ty: Math.floor(y / ts),
      });
    }
  }

  return out;
}

export function findWorldPath(floorplan, startPx, goalPx, options = {}) {
  if (!floorplan || !floorplan.grid) return [];
  const start = readWorldPoint(startPx);
  const goal = readWorldPoint(goalPx);
  if (!start || !goal) return [];

  if (hasNavGrid(floorplan)) {
    return findNavWorldPath(floorplan, start, goal, options);
  }

  // Legacy coarse 32px grid fallback when synthetic test floorplan has no navGrid
  const ts = floorplan.tileSize || TILE_SIZE;
  const snapRadius = options.snapRadius ?? 2;
  const strict = Boolean(options.strict);

  let startTile = { tx: Math.floor(start.x / ts), ty: Math.floor(start.y / ts) };
  let goalTile = { tx: Math.floor(goal.x / ts), ty: Math.floor(goal.y / ts) };

  if (!isWalkableTile(floorplan, startTile.tx, startTile.ty)) {
    if (strict) return [];
    startTile = findNearestWalkableTile(floorplan, startTile.tx, startTile.ty, snapRadius);
    if (!startTile) return [];
  }
  if (!isWalkableTile(floorplan, goalTile.tx, goalTile.ty)) {
    if (strict) return [];
    goalTile = findNearestWalkableTile(floorplan, goalTile.tx, goalTile.ty, snapRadius);
    if (!goalTile) return [];
  }

  const tilePath = findTilePath(floorplan, startTile, goalTile, options);
  return tilePath.map((t) => ({
    x: (t.tx + 0.5) * ts,
    y: (t.ty + 0.5) * ts,
    tx: t.tx,
    ty: t.ty,
  }));
}

// ============================================================================
// Continuous SDF & Exact Polygon Edge-Tangent Smooth Wall-Slide Movement (v6)
// ============================================================================

function computeSurfaceNormal(floorplan, px, py, radius) {
  let sumX = 0;
  let sumY = 0;

  // 1. Exact polygon edge normal if colliding with any rotated polyCollider (sofa, TV, coffee bar, war table!)
  const polys = getPolyColliderList(floorplan);
  if (polys) {
    const rCheck = radius + 2.0;
    for (let i = 0; i < polys.length; i += 1) {
      const c = polys[i];
      if (!Array.isArray(c.pts) || c.pts.length < 3) continue;
      if (px + rCheck < c.minX || px - rCheck > c.maxX || py + rCheck < c.minY || py - rCheck > c.maxY) {
        continue;
      }
      if (circleIntersectsPolygon(px, py, rCheck, c.pts)) {
        const n = closestPolygonNormal(px, py, c.pts);
        const w = 1 / Math.max(0.5, n.dist + 0.5);
        sumX += n.nx * w * 3.0;
        sumY += n.ny * w * 3.0;
      }
    }
  }

  // 2. Local 5x5 SDF gradient on 4px navGrid pointing cleanly from SOLID toward WALKABLE!
  if (hasNavGrid(floorplan)) {
    const cell = floorplan.navCell || NAV_CELL;
    const navCols = floorplan.navCols;
    const navRows = floorplan.navRows;
    const navGrid = floorplan.navGrid;
    const gx = Math.floor(px / cell);
    const gy = Math.floor(py / cell);
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const cx = gx + dx;
        const cy = gy + dy;
        const isSolid =
          cx < 0 || cy < 0 || cx >= navCols || cy >= navRows || navGrid[cy * navCols + cx] === NAV_KIND.SOLID;
        if (isSolid) {
          const dSq = dx * dx + dy * dy;
          sumX -= dx / dSq;
          sumY -= dy / dSq;
        }
      }
    }
  }

  const len = Math.hypot(sumX, sumY);
  if (len < 1e-4) return null;
  return { nx: sumX / len, ny: sumY / len };
}

export function moveWithWallSlide(floorplan, wx, wy, dx, dy, radius = 6) {
  const startX = Number(wx);
  const startY = Number(wy);
  const moveX = Number(dx);
  const moveY = Number(dy);
  if (
    !floorplan ||
    !Number.isFinite(startX) ||
    !Number.isFinite(startY) ||
    !Number.isFinite(moveX) ||
    !Number.isFinite(moveY)
  ) {
    return { x: startX, y: startY, moved: false, blockedX: false, blockedY: false };
  }

  const dist = Math.hypot(moveX, moveY);
  if (dist === 0) {
    return { x: startX, y: startY, moved: false, blockedX: false, blockedY: false };
  }

  const r = Math.max(0, Number(radius) || 0);
  const maxStep = Math.max(1.5, Math.min(r > 0 ? r * 0.35 : 2.5, 2.5));
  const steps = Math.max(1, Math.ceil(dist / maxStep));
  const stepX = moveX / steps;
  const stepY = moveY / steps;

  let cx = startX;
  let cy = startY;
  let blockedX = false;
  let blockedY = false;

  // Depenetration: when the START is already invalid for this radius (a path end / scripted glide / floorplan
  // rebuild left the agent inside a wall or furniture edge), the slide candidates below can all fail and every
  // direction locks at 0px. Glide toward the nearest standable point instead, capped at this frame's own travel
  // distance (no teleport); the next frame resumes normal wall-slide movement.
  if (!canStandAtWorldPos(floorplan, startX, startY, r)) {
    const safe = findNearestStandableWorldPos(floorplan, startX, startY, r, UNSTUCK_SEARCH_PX);
    if (!safe) {
      return { x: startX, y: startY, moved: false, blockedX: moveX !== 0, blockedY: moveY !== 0 };
    }
    const gap = Math.hypot(safe.x - startX, safe.y - startY);
    const t = gap <= dist ? 1 : dist / gap;
    cx = startX + (safe.x - startX) * t;
    cy = startY + (safe.y - startY) * t;
    return { x: cx, y: cy, moved: cx !== startX || cy !== startY, blockedX: false, blockedY: false, unstuck: true };
  }

  for (let i = 0; i < steps; i += 1) {
    const nextX = cx + stepX;
    const nextY = cy + stepY;

    if (canStandAtWorldPos(floorplan, nextX, nextY, r)) {
      cx = nextX;
      cy = nextY;
      continue;
    }

    let movedThisStep = false;

    // 1. Silky Edge-Tangent & +-18deg Corner-Steering Slide via Polygon Normal + 4px SDF Gradient!
    const norm = computeSurfaceNormal(floorplan, nextX, nextY, r);
    if (norm) {
      // Tangent perpendicular to surface normal
      const tx = -norm.ny;
      const ty = norm.nx;
      const proj = stepX * tx + stepY * ty;
      if (Math.abs(proj) > 1e-3) {
        const slideX = tx * proj;
        const slideY = ty * proj;
        const cos18 = 0.9510565;
        const sin18 = 0.309017;
        // Try full tangent glide first, then tiny outward nudge, then +-18deg gentle steering around wall corners!
        const candidates = [
          [cx + slideX, cy + slideY],
          [cx + slideX + norm.nx * 0.35, cy + slideY + norm.ny * 0.35],
          [cx + stepX * cos18 - stepY * sin18, cy + stepX * sin18 + stepY * cos18],
          [cx + stepX * cos18 + stepY * sin18, cy - stepX * sin18 + stepY * cos18],
        ];
        for (let ci = 0; ci < candidates.length; ci += 1) {
          const [tx2, ty2] = candidates[ci];
          if (canStandAtWorldPos(floorplan, tx2, ty2, r)) {
            if (Math.abs(norm.nx) > 0.35 && stepX * norm.nx < 0) blockedX = true;
            if (Math.abs(norm.ny) > 0.35 && stepY * norm.ny < 0) blockedY = true;
            cx = tx2;
            cy = ty2;
            movedThisStep = true;
            break;
          }
        }
      } else {
        // Nearly perpendicular hit on a corner: try gentle +-18deg corner-steering so movement glides smoothly
        const cos18 = 0.9510565;
        const sin18 = 0.309017;
        const steerCandidates = [
          [cx + stepX * cos18 - stepY * sin18, cy + stepX * sin18 + stepY * cos18],
          [cx + stepX * cos18 + stepY * sin18, cy - stepX * sin18 + stepY * cos18],
        ];
        for (let ci = 0; ci < steerCandidates.length; ci += 1) {
          const [sx2, sy2] = steerCandidates[ci];
          if (canStandAtWorldPos(floorplan, sx2, sy2, r)) {
            if (Math.abs(norm.nx) > 0.35 && stepX * norm.nx < 0) blockedX = true;
            if (Math.abs(norm.ny) > 0.35 && stepY * norm.ny < 0) blockedY = true;
            cx = sx2;
            cy = sy2;
            movedThisStep = true;
            break;
          }
        }
      }
    }

    // 2. Axis-aligned X / Y slide + binary-search contact backoff for crisp 90-degree walls & corners
    if (!movedThisStep) {
      if (stepX !== 0) {
        if (canStandAtWorldPos(floorplan, cx + stepX, cy, r)) {
          cx += stepX;
          movedThisStep = true;
        } else {
          let lo = 0;
          let hi = 1;
          for (let iter = 0; iter < 5; iter += 1) {
            const mid = (lo + hi) * 0.5;
            if (canStandAtWorldPos(floorplan, cx + stepX * mid, cy, r)) {
              lo = mid;
            } else {
              hi = mid;
            }
          }
          if (lo > 0) {
            cx += stepX * lo;
            movedThisStep = true;
          }
          blockedX = true;
        }
      }

      if (stepY !== 0) {
        if (canStandAtWorldPos(floorplan, cx, cy + stepY, r)) {
          cy += stepY;
          movedThisStep = true;
        } else {
          let lo = 0;
          let hi = 1;
          for (let iter = 0; iter < 5; iter += 1) {
            const mid = (lo + hi) * 0.5;
            if (canStandAtWorldPos(floorplan, cx, cy + stepY * mid, r)) {
              lo = mid;
            } else {
              hi = mid;
            }
          }
          if (lo > 0) {
            cy += stepY * lo;
            movedThisStep = true;
          }
          blockedY = true;
        }
      }
    }

    if (!movedThisStep) {
      if (stepX !== 0) blockedX = true;
      if (stepY !== 0) blockedY = true;
      break;
    }
  }

  return {
    x: cx,
    y: cy,
    moved: cx !== startX || cy !== startY,
    blockedX,
    blockedY,
  };
}
