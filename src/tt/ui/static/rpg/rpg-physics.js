// Zero-Stacking 3-Layer Collision, Angled Wall-Slide, Combat Ring Slots & Boids Separation Engine.
// Pure native ES Module (zero external deps, runs identically in Browser and Node).

import {
  DEFAULT_FOOT_CLEARANCE,
  NAV_STATE,
  distanceToPolygonEdge,
  isPointWalkable,
  pointInPolygon,
} from './rpg-world.js';

// ============================================================================
// Layer 1: 4px Polygon & Walkmask Wall-Slide (0 Wall Clipping)
// ============================================================================

export function canStandAt(world, x, y, radius = DEFAULT_FOOT_CLEARANCE) {
  return isPointWalkable(world, x, y, radius);
}

export function computeWallNormal(world, x, y, radius = DEFAULT_FOOT_CLEARANCE) {
  if (!world) return { nx: 0, ny: 0, found: false };
  const probeR = Math.max(4, Number(radius) || DEFAULT_FOOT_CLEARANCE) + 6;
  let sumX = 0;
  let sumY = 0;
  let weightSum = 0;

  // 1. Exact outward normal from nearby blocked polygons (crisp angled edges!)
  const polys = world.blockedPolygons;
  if (Array.isArray(polys)) {
    const probeSq = probeR * probeR;
    for (let i = 0; i < polys.length; i += 1) {
      const poly = polys[i];
      const b = poly.bbox;
      if (x + probeR < b.minX || x - probeR > b.maxX || y + probeR < b.minY || y - probeR > b.maxY) {
        continue;
      }
      const edge = distanceToPolygonEdge(x, y, poly);
      if (edge.distSq <= probeSq) {
        const inside = pointInPolygon(x, y, poly);
        const sign = inside ? -1 : 1;
        const dist = Math.sqrt(edge.distSq);
        const w = 1 / Math.max(0.5, dist);
        sumX += edge.nx * sign * w * 4;
        sumY += edge.ny * sign * w * 4;
        weightSum += w * 4;
      }
    }
  }

  // 2. Fallback/supplement gradient from nearby 4px blocked walkmask cells
  if (weightSum < 0.01 && world.grid) {
    const cell = world.cellSize;
    const minCx = Math.max(0, Math.floor((x - probeR) / cell));
    const maxCx = Math.min(world.cols - 1, Math.floor((x + probeR) / cell));
    const minCy = Math.max(0, Math.floor((y - probeR) / cell));
    const maxCy = Math.min(world.rows - 1, Math.floor((y + probeR) / cell));

    for (let cy = minCy; cy <= maxCy; cy += 1) {
      const rowOff = cy * world.cols;
      const cellY = (cy + 0.5) * cell;
      for (let cx = minCx; cx <= maxCx; cx += 1) {
        if (world.grid[rowOff + cx] !== NAV_STATE.BLOCKED) continue;
        const cellX = (cx + 0.5) * cell;
        const dx = x - cellX;
        const dy = y - cellY;
        const distSq = dx * dx + dy * dy;
        if (distSq > 1e-4 && distSq <= probeR * probeR) {
          const dist = Math.sqrt(distSq);
          const w = 1 / Math.max(1, dist);
          sumX += (dx / dist) * w;
          sumY += (dy / dist) * w;
          weightSum += w;
        }
      }
    }
  }

  // 3. World boundary fallback
  if (x - radius <= 2) { sumX += 1; weightSum += 1; }
  if (x + radius >= world.width - 2) { sumX -= 1; weightSum += 1; }
  if (y - radius <= 2) { sumY += 1; weightSum += 1; }
  if (y + radius >= world.height - 2) { sumY -= 1; weightSum += 1; }

  const len = Math.hypot(sumX, sumY);
  if (len <= 1e-6) {
    return { nx: 0, ny: 0, found: false };
  }
  return { nx: sumX / len, ny: sumY / len, found: true };
}

function binarySearchValidMove(world, cx, cy, dx, dy, r, iters = 5) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < iters; i += 1) {
    const mid = (lo + hi) * 0.5;
    if (canStandAt(world, cx + dx * mid, cy + dy * mid, r)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

export function moveWithWallSlide(world, wx, wy, dx, dy, radius = DEFAULT_FOOT_CLEARANCE) {
  const startX = Number(wx);
  const startY = Number(wy);
  const moveX = Number(dx);
  const moveY = Number(dy);

  if (
    !world ||
    !Number.isFinite(startX) ||
    !Number.isFinite(startY) ||
    !Number.isFinite(moveX) ||
    !Number.isFinite(moveY)
  ) {
    return { x: startX, y: startY, moved: false, collided: false, slid: false, normalX: 0, normalY: 0 };
  }

  const dist = Math.hypot(moveX, moveY);
  if (dist <= 1e-6) {
    return { x: startX, y: startY, moved: false, collided: false, slid: false, normalX: 0, normalY: 0 };
  }

  const r = Math.max(0, Number(radius) || 0);
  const maxStep = Math.max(1.5, Math.min(r > 0 ? r * 0.35 : 3.0, 3.5));
  const steps = Math.max(1, Math.ceil(dist / maxStep));
  const stepX = moveX / steps;
  const stepY = moveY / steps;

  let cx = startX;
  let cy = startY;
  let collided = false;
  let slid = false;
  let lastNx = 0;
  let lastNy = 0;

  for (let i = 0; i < steps; i += 1) {
    const nextX = cx + stepX;
    const nextY = cy + stepY;

    if (canStandAt(world, nextX, nextY, r)) {
      cx = nextX;
      cy = nextY;
      continue;
    }

    collided = true;
    let movedThisStep = false;

    // 1. Tangent slide along angled polygon / riverbank / cliff normal
    const norm = computeWallNormal(world, nextX, nextY, r);
    if (norm.found) {
      lastNx = norm.nx;
      lastNy = norm.ny;
      const dot = stepX * norm.nx + stepY * norm.ny;
      if (dot < 0) {
        const tx = stepX - dot * norm.nx;
        const ty = stepY - dot * norm.ny;
        if (Math.hypot(tx, ty) > 1e-4) {
          if (canStandAt(world, cx + tx, cy + ty, r)) {
            cx += tx;
            cy += ty;
            movedThisStep = true;
            slid = true;
          } else {
            // Try tiny outward nudge along normal so convex angled edges stay buttery smooth
            const epsX = tx + norm.nx * 0.35;
            const epsY = ty + norm.ny * 0.35;
            if (canStandAt(world, cx + epsX, cy + epsY, r)) {
              cx += epsX;
              cy += epsY;
              movedThisStep = true;
              slid = true;
            } else {
              const frac = binarySearchValidMove(world, cx, cy, tx, ty, r, 5);
              if (frac > 0.05) {
                cx += tx * frac;
                cy += ty * frac;
                movedThisStep = true;
                slid = true;
              }
            }
          }
        }
      }
    }

    // 2. Axis-aligned fallback for sharp corners / narrow alcoves
    if (!movedThisStep) {
      if (Math.abs(stepX) > 1e-5) {
        if (canStandAt(world, cx + stepX, cy, r)) {
          cx += stepX;
          movedThisStep = true;
          slid = true;
        } else {
          const fracX = binarySearchValidMove(world, cx, cy, stepX, 0, r, 5);
          if (fracX > 0.02) {
            cx += stepX * fracX;
            movedThisStep = true;
          }
        }
      }
      if (Math.abs(stepY) > 1e-5) {
        if (canStandAt(world, cx, cy + stepY, r)) {
          cy += stepY;
          movedThisStep = true;
          slid = true;
        } else {
          const fracY = binarySearchValidMove(world, cx, cy, 0, stepY, r, 5);
          if (fracY > 0.02) {
            cy += stepY * fracY;
            movedThisStep = true;
          }
        }
      }
    }

    if (!movedThisStep) break;
  }

  return {
    x: cx,
    y: cy,
    moved: Math.abs(cx - startX) > 1e-5 || Math.abs(cy - startY) > 1e-5,
    collided,
    slid,
    normalX: lastNx,
    normalY: lastNy,
  };
}

// ============================================================================
// Layer 2: Combat Ring Slots (Clean Radial Boss Encirclement, Zero Stacking)
// ============================================================================

export function getSlotCountForRadius(monsterRadius) {
  const r = Number(monsterRadius) || 16;
  if (r >= 34) return 12;
  if (r >= 26) return 10;
  if (r >= 20) return 8;
  return 6;
}

export class CombatRingAllocator {
  constructor() {
    // Map<monsterId, Map<attackerId, { slotIndex, ringIndex, angle, mode, x, y }>>
    this._assignments = new Map();
  }

  computeRingSlots(world, monster, options = {}) {
    if (!monster) return [];
    const monsterR = Math.max(10, Number(monster.radius) || 18);
    const attackerR = Math.max(8, Number(options.attackerRadius) || 16);
    const footR = Math.max(4, Number(options.footRadius) || Math.min(DEFAULT_FOOT_CLEARANCE, attackerR * 0.5));
    const mode = options.mode === 'ranged' ? 'ranged' : 'melee';
    const rangeOffset = Number.isFinite(options.rangeOffset)
      ? Number(options.rangeOffset)
      : mode === 'ranged'
        ? 76
        : 8;
    const ringIndex = Math.max(0, Math.floor(Number(options.ringIndex) || 0));
    const requestedCount = Number.isFinite(options.slotCount)
      ? Math.max(6, Math.min(12, Math.floor(Number(options.slotCount))))
      : getSlotCountForRadius(monsterR);

    // Ensure ring circumference comfortably holds all slots without neighbor overlap
    const desiredRingR = monsterR + attackerR + rangeOffset + ringIndex * (attackerR * 2 + 8);
    const minSpacingR = (requestedCount * (attackerR * 2 + 4)) / (Math.PI * 2);
    const ringR = Math.max(desiredRingR, minSpacingR);
    const baseAngle = Number.isFinite(options.baseAngle)
      ? Number(options.baseAngle)
      : ringIndex * (Math.PI / requestedCount);

    const slots = [];
    for (let i = 0; i < requestedCount; i += 1) {
      const baseTheta = baseAngle + (Math.PI * 2 * i) / requestedCount;
      let chosen = null;

      // Try exact angle, then gentle angular/radial micro-nudges if obstructed by wall/river
      const candidateOffsets = [
        [0, 0],
        [0.14, 0],
        [-0.14, 0],
        [0, 10],
        [0.24, 6],
        [-0.24, 6],
      ];

      for (let c = 0; c < candidateOffsets.length; c += 1) {
        const theta = baseTheta + candidateOffsets[c][0];
        const dist = ringR + candidateOffsets[c][1];
        const sx = monster.x + Math.cos(theta) * dist;
        const sy = monster.y + Math.sin(theta) * dist;
        if (!world || canStandAt(world, sx, sy, footR)) {
          chosen = {
            slotIndex: i,
            ringIndex,
            mode,
            angle: theta,
            radius: dist,
            x: sx,
            y: sy,
            walkable: true,
          };
          break;
        }
      }

      if (chosen) {
        slots.push(chosen);
      }
    }

    return slots;
  }

  acquireSlot(world, monster, attackerId, attackerPos, options = {}) {
    if (!monster || !attackerId) return null;
    const mId = String(monster.id);
    const aId = String(attackerId);
    const mode = options.mode === 'ranged' ? 'ranged' : 'melee';

    let byMonster = this._assignments.get(mId);
    if (!byMonster) {
      byMonster = new Map();
      this._assignments.set(mId, byMonster);
    }

    // Try ring 0 first, then spillover ring 1 if inner ring is full
    for (let ringIndex = 0; ringIndex <= 1; ringIndex += 1) {
      const slots = this.computeRingSlots(world, monster, { ...options, mode, ringIndex });
      if (slots.length === 0) continue;

      const existing = byMonster.get(aId);
      if (existing && existing.ringIndex === ringIndex && existing.mode === mode) {
        const match = slots.find((s) => s.slotIndex === existing.slotIndex);
        if (match) {
          const updated = { ...match, attackerId: aId, monsterId: mId };
          byMonster.set(aId, updated);
          return updated;
        }
      }

      const occupiedIndices = new Set();
      const occupiedAngles = [];
      for (const [otherId, entry] of byMonster.entries()) {
        if (otherId === aId) continue;
        if (entry.ringIndex === ringIndex && entry.mode === mode) {
          occupiedIndices.add(entry.slotIndex);
          occupiedAngles.push(entry.angle);
        }
      }

      let bestSlot = null;
      let bestScore = Infinity;
      const ax = attackerPos?.x ?? monster.x;
      const ay = attackerPos?.y ?? monster.y;

      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i];
        if (occupiedIndices.has(slot.slotIndex)) continue;
        const dist = Math.hypot(slot.x - ax, slot.y - ay);

        // Mild angular-spread preference so multiple attackers flank evenly around the boss
        let angleCrowdPenalty = 0;
        for (let k = 0; k < occupiedAngles.length; k += 1) {
          let diff = Math.abs(slot.angle - occupiedAngles[k]);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff < 0.75) {
            angleCrowdPenalty += (0.75 - diff) * 35;
          }
        }

        const score = dist + angleCrowdPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestSlot = slot;
        }
      }

      if (bestSlot) {
        const assigned = { ...bestSlot, attackerId: aId, monsterId: mId };
        byMonster.set(aId, assigned);
        return assigned;
      }
    }

    return null;
  }

  getSlot(monsterId, attackerId) {
    const byMonster = this._assignments.get(String(monsterId));
    return byMonster ? byMonster.get(String(attackerId)) || null : null;
  }

  getMonsterAssignments(monsterId) {
    const byMonster = this._assignments.get(String(monsterId));
    return byMonster ? [...byMonster.values()] : [];
  }

  releaseSlot(monsterId, attackerId) {
    const byMonster = this._assignments.get(String(monsterId));
    if (!byMonster) return;
    byMonster.delete(String(attackerId));
    if (byMonster.size === 0) {
      this._assignments.delete(String(monsterId));
    }
  }

  releaseAllForAttacker(attackerId) {
    const aId = String(attackerId);
    for (const [mId, byMonster] of this._assignments.entries()) {
      if (byMonster.delete(aId) && byMonster.size === 0) {
        this._assignments.delete(mId);
      }
    }
  }

  pruneMonsters(activeMonsterIds) {
    const active = activeMonsterIds instanceof Set ? activeMonsterIds : new Set(activeMonsterIds);
    for (const mId of this._assignments.keys()) {
      if (!active.has(mId)) {
        this._assignments.delete(mId);
      }
    }
  }

  clear() {
    this._assignments.clear();
  }
}

// ============================================================================
// Layer 3: Boids Separation Steering + Soft Circle Resolution
// ============================================================================

function deterministicAnglePair(a, b, idxA, idxB) {
  const s = `${a.id ?? idxA}:${b.id ?? idxB}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 3600) * ((Math.PI * 2) / 3600);
}

function entityMass(e) {
  if (e.immovable || e.static) return Infinity;
  const r = Math.max(8, Number(e.radius) || 16);
  return r * r;
}

function entityFootRadius(e) {
  if (Number.isFinite(e.footRadius)) return Math.max(2, Number(e.footRadius));
  const r = Math.max(8, Number(e.radius) || 16);
  return Math.min(DEFAULT_FOOT_CLEARANCE, Math.max(5, r * 0.45));
}

export function computeBoidsSeparation(entity, neighbors, options = {}) {
  const comfortPad = Number.isFinite(options.comfortPad) ? Number(options.comfortPad) : 6;
  const strength = Number.isFinite(options.strength) ? Number(options.strength) : 240;
  const rA = Math.max(8, Number(entity.radius) || 16);

  let fx = 0;
  let fy = 0;

  for (let i = 0; i < neighbors.length; i += 1) {
    const other = neighbors[i];
    if (!other || other === entity || other.alive === false) continue;
    const rB = Math.max(8, Number(other.radius) || 16);
    const minDist = rA + rB + comfortPad;
    const dx = entity.x - other.x;
    const dy = entity.y - other.y;
    const distSq = dx * dx + dy * dy;
    if (distSq >= minDist * minDist) continue;

    let nx;
    let ny;
    let dist;
    if (distSq <= 1e-6) {
      const ang = deterministicAnglePair(entity, other, 0, i);
      nx = Math.cos(ang);
      ny = Math.sin(ang);
      dist = 0.1;
    } else {
      dist = Math.sqrt(distSq);
      nx = dx / dist;
      ny = dy / dist;
    }

    const overlapRatio = (minDist - dist) / minDist;
    const weight = (rB / (rA + rB)) * 2;
    fx += nx * overlapRatio * strength * weight;
    fy += ny * overlapRatio * strength * weight;
  }

  return { fx, fy };
}

export function countOverlappingPairs(entities, minGap = 0) {
  if (!Array.isArray(entities) || entities.length < 2) return 0;
  let count = 0;
  const eps = 1e-3;
  for (let i = 0; i < entities.length; i += 1) {
    const a = entities[i];
    if (!a || a.alive === false) continue;
    const rA = Math.max(1, Number(a.radius) || 16);
    for (let j = i + 1; j < entities.length; j += 1) {
      const b = entities[j];
      if (!b || b.alive === false) continue;
      const rB = Math.max(1, Number(b.radius) || 16);
      const minDist = rA + rB + minGap - eps;
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      if (dx * dx + dy * dy < minDist * minDist) {
        count += 1;
      }
    }
  }
  return count;
}

export function resolveEntitySeparation(entities, world, dt = 1 / 60, options = {}) {
  if (!Array.isArray(entities) || entities.length < 2) {
    return { overlappingPairs: 0, maxOverlap: 0 };
  }

  const active = [];
  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i];
    if (e && e.alive !== false && Number.isFinite(e.x) && Number.isFinite(e.y)) {
      active.push(e);
    }
  }
  if (active.length < 2) {
    return { overlappingPairs: 0, maxOverlap: 0 };
  }

  const stepDt = Math.max(0.001, Math.min(0.1, Number(dt) || 1 / 60));
  const minGap = Number.isFinite(options.minGap) ? Number(options.minGap) : 1.0;
  const comfortPad = Number.isFinite(options.comfortPad) ? Number(options.comfortPad) : 5.0;
  const boidsStrength = Number.isFinite(options.boidsStrength) ? Number(options.boidsStrength) : 160;
  const iterations = Math.max(1, Math.min(12, Math.floor(Number(options.iterations) || 4)));
  const cellSize = 96;

  // Build spatial hash for O(N) neighbor lookup
  const buildBuckets = () => {
    const buckets = new Map();
    for (let i = 0; i < active.length; i += 1) {
      const e = active[i];
      const gx = Math.floor(e.x / cellSize);
      const gy = Math.floor(e.y / cellSize);
      const key = (gy << 16) ^ gx;
      let list = buckets.get(key);
      if (!list) {
        list = [];
        buckets.set(key, list);
      }
      list.push(i);
    }
    return buckets;
  };

  // Phase A: Smooth Boids separation steering impulse
  {
    const buckets = buildBuckets();
    const steerX = new Float64Array(active.length);
    const steerY = new Float64Array(active.length);

    for (let i = 0; i < active.length; i += 1) {
      const a = active[i];
      if (a.immovable || a.static) continue;
      const rA = Math.max(8, Number(a.radius) || 16);
      const gx = Math.floor(a.x / cellSize);
      const gy = Math.floor(a.y / cellSize);

      for (let oy = -1; oy <= 1; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          const list = buckets.get(((gy + oy) << 16) ^ (gx + ox));
          if (!list) continue;
          for (let k = 0; k < list.length; k += 1) {
            const j = list[k];
            if (j === i) continue;
            const b = active[j];
            const rB = Math.max(8, Number(b.radius) || 16);
            const desired = rA + rB + comfortPad;
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const dSq = dx * dx + dy * dy;
            if (dSq >= desired * desired) continue;

            let nx;
            let ny;
            let dist;
            if (dSq <= 1e-6) {
              const ang = deterministicAnglePair(a, b, i, j);
              nx = Math.cos(ang);
              ny = Math.sin(ang);
              dist = 0.1;
            } else {
              dist = Math.sqrt(dSq);
              nx = dx / dist;
              ny = dy / dist;
            }

            const urgency = (desired - dist) / desired;
            const mA = entityMass(a);
            const mB = entityMass(b);
            const weight = !Number.isFinite(mB) ? 1.0 : mB / (mA + mB);
            steerX[i] += nx * urgency * boidsStrength * (0.4 + weight * 1.2);
            steerY[i] += ny * urgency * boidsStrength * (0.4 + weight * 1.2);
          }
        }
      }
    }

    for (let i = 0; i < active.length; i += 1) {
      const e = active[i];
      if (e.immovable || e.static) continue;
      let moveX = steerX[i] * stepDt;
      let moveY = steerY[i] * stepDt;
      const mag = Math.hypot(moveX, moveY);
      if (mag <= 1e-5) continue;
      const cap = 16;
      if (mag > cap) {
        moveX = (moveX / mag) * cap;
        moveY = (moveY / mag) * cap;
      }
      if (world) {
        const res = moveWithWallSlide(world, e.x, e.y, moveX, moveY, entityFootRadius(e));
        e.x = res.x;
        e.y = res.y;
      } else {
        e.x += moveX;
        e.y += moveY;
      }
    }
  }

  // Phase B: Iterative soft-circle overlap projection respecting walkmask boundaries
  let overlappingPairs = 0;
  let maxOverlap = 0;

  for (let iter = 0; iter < iterations; iter += 1) {
    const buckets = buildBuckets();
    overlappingPairs = 0;
    maxOverlap = 0;

    for (let i = 0; i < active.length; i += 1) {
      const a = active[i];
      const rA = Math.max(8, Number(a.radius) || 16);
      const gx = Math.floor(a.x / cellSize);
      const gy = Math.floor(a.y / cellSize);

      for (let oy = -1; oy <= 1; oy += 1) {
        for (let ox = -1; ox <= 1; ox += 1) {
          const list = buckets.get(((gy + oy) << 16) ^ (gx + ox));
          if (!list) continue;
          for (let k = 0; k < list.length; k += 1) {
            const j = list[k];
            if (j <= i) continue;
            const b = active[j];
            const rB = Math.max(8, Number(b.radius) || 16);
            const minDist = rA + rB + minGap;

            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dSq = dx * dx + dy * dy;
            if (dSq >= minDist * minDist) continue;

            let nx;
            let ny;
            let dist;
            if (dSq <= 1e-6) {
              const ang = deterministicAnglePair(a, b, i, j);
              nx = Math.cos(ang);
              ny = Math.sin(ang);
              dist = 0;
            } else {
              dist = Math.sqrt(dSq);
              nx = dx / dist;
              ny = dy / dist;
            }

            const penetration = minDist - dist;
            overlappingPairs += 1;
            if (penetration > maxOverlap) maxOverlap = penetration;

            const aFixed = Boolean(a.immovable || a.static);
            const bFixed = Boolean(b.immovable || b.static);
            if (aFixed && bFixed) continue;

            let shareA;
            let shareB;
            if (aFixed) {
              shareA = 0;
              shareB = 1;
            } else if (bFixed) {
              shareA = 1;
              shareB = 0;
            } else {
              const mA = entityMass(a);
              const mB = entityMass(b);
              shareA = mB / (mA + mB);
              shareB = mA / (mA + mB);
            }

            // Soft relaxation factor (0.72) keeps convergence crisp without oscillation
            const push = penetration * 0.72;
            const pushAx = -nx * push * shareA;
            const pushAy = -ny * push * shareA;
            const pushBx = nx * push * shareB;
            const pushBy = ny * push * shareB;

            let actualA = 0;
            if (shareA > 0) {
              if (world) {
                const prevX = a.x;
                const prevY = a.y;
                const resA = moveWithWallSlide(world, a.x, a.y, pushAx, pushAy, entityFootRadius(a));
                a.x = resA.x;
                a.y = resA.y;
                actualA = Math.hypot(a.x - prevX, a.y - prevY);
              } else {
                a.x += pushAx;
                a.y += pushAy;
                actualA = push * shareA;
              }
            }

            // If A hit a wall, transfer residual push to B so pairs never jam against cliffs
            const residualForB = !bFixed ? Math.max(0, push * shareA - actualA) : 0;
            const totalPushB = push * shareB + residualForB;
            if (totalPushB > 1e-4 && !bFixed) {
              if (world) {
                const resB = moveWithWallSlide(world, b.x, b.y, nx * totalPushB, ny * totalPushB, entityFootRadius(b));
                b.x = resB.x;
                b.y = resB.y;
              } else {
                b.x += nx * totalPushB;
                b.y += ny * totalPushB;
              }
            }
          }
        }
      }
    }

    if (overlappingPairs === 0) break;
  }

  return { overlappingPairs, maxOverlap };
}
