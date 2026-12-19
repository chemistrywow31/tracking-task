// Regression tests for how the Office staff and couriers walk.
// Their sprites face four ways only. Routes used to be free-angle lines, so most of a walk showed a character
// facing left or right while drifting up or down. These tests pin the fix: straight legs with square corners,
// one turn per corner, no cut through furniture and no jump, at more than one frame rate.
// Run directly: node --test tests/ui/js/test_office_npc_routes.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import { computeOfficeFloorplan } from '../../../src/tt/ui/static/office/office-layout.js';
import {
  canStandAtWorldPos,
  findWorldPath,
  hasLineOfSight,
} from '../../../src/tt/ui/static/office/office-pathfind.js';
import { createOfficeSim, createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';

const BLUEPRINT = BUILTIN_BLUEPRINTS['software-factory'];
const OFF_AXIS_PX = 4; // a sideways offset this small stays inside a leg instead of costing a corner
const COURIER_ROAM_POINTS = [[1228, 860], [1180, 636], [1520, 864], [680, 636], [1916, 644], [1228, 1080], [1580, 1110], [820, 712]];

function realFloorplan() {
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map((id) => ({ id, label: id }));
  return computeOfficeFloorplan(BLUEPRINT, projects, { floorIndex: 0 });
}

// The places staff and couriers really walk between: room trays, desk and lounge entry points, roam waypoints
function walkTargets(fplan) {
  const pts = [];
  for (const room of fplan.rooms) {
    if (room.trayTile) pts.push({ x: room.trayTile.wx, y: room.trayTile.wy });
    for (const seat of (room.seats || []).slice(0, 2)) {
      if (seat.entryPoint) pts.push({ x: seat.entryPoint.wx, y: seat.entryPoint.wy });
    }
  }
  for (const spot of fplan.loungeSpots || []) {
    if (spot.entryPoint) pts.push({ x: spot.entryPoint.wx, y: spot.entryPoint.wy });
  }
  for (const [x, y] of COURIER_ROAM_POINTS) pts.push({ x, y });
  return pts;
}

// Collapse a waypoint list into legs: runs that keep one heading
function legsOf(start, path) {
  const legs = [];
  let px = start.x;
  let py = start.y;
  let cur = null;
  for (const p of path) {
    const dx = p.x - px;
    const dy = p.y - py;
    const d = Math.hypot(dx, dy);
    if (d < 1e-6) continue;
    const ux = dx / d;
    const uy = dy / d;
    if (cur && cur.ux * ux + cur.uy * uy > 0.999) {
      cur.len += d;
    } else {
      cur = { ux, uy, len: d };
      legs.push(cur);
    }
    px = p.x;
    py = p.y;
  }
  return legs;
}

test('orthogonal routes: every real start/goal pair is walked in straight legs with square corners, clear all the way', () => {
  const fplan = realFloorplan();
  const targets = walkTargets(fplan);
  assert.ok(targets.length >= 30, `expected a broad set of real walk targets (got ${targets.length})`);

  let routes = 0;
  let totalLen = 0;
  let offAxisLen = 0;
  let maxLegs = 0;
  for (let ai = 0; ai < targets.length; ai += 1) {
    for (let bi = 0; bi < targets.length; bi += 1) {
      // Every third ordered pair: several hundred routes, both directions, every target as start and as goal
      if ((ai + 2 * bi) % 3 !== 0) continue;
      const a = targets[ai];
      const b = targets[bi];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 2) continue;
      const path = findWorldPath(fplan, a, b, { snapRadius: 3, orthogonal: true });
      if ((ai + bi) % 5 === 0) {
        const free = findWorldPath(fplan, a, b, { snapRadius: 3 });
        assert.equal(path.length > 0, free.length > 0, 'an orthogonal route exists exactly when a free-angle one does');
      }
      assert.ok(path.length > 0, `a route exists from (${a.x},${a.y}) to (${b.x},${b.y})`);
      routes += 1;

      const end = path[path.length - 1];
      assert.ok(Math.hypot(end.x - b.x, end.y - b.y) < 0.01, 'the route ends exactly on its goal');

      let px = a.x;
      let py = a.y;
      for (const p of path) {
        assert.ok(canStandAtWorldPos(fplan, p.x, p.y, 3.5), `waypoint (${p.x},${p.y}) must be standable`);
        assert.ok(hasLineOfSight(fplan, px, py, p.x, p.y, 3), `step to (${p.x},${p.y}) must not cross an obstacle`);
        const segLen = Math.hypot(p.x - px, p.y - py);
        totalLen += segLen;
        if (Math.min(Math.abs(p.x - px), Math.abs(p.y - py)) > OFF_AXIS_PX) offAxisLen += segLen;
        px = p.x;
        py = p.y;
      }

      const legs = legsOf(a, path);
      maxLegs = Math.max(maxLegs, legs.length);
      for (let i = 1; i < legs.length; i += 1) {
        const turn = legs[i - 1].ux * legs[i].ux + legs[i - 1].uy * legs[i].uy;
        assert.ok(turn > -0.9, 'a route never walks out and straight back');
      }
      for (let i = 1; i < legs.length - 1; i += 1) {
        assert.ok(legs[i].len >= 12, `no stub leg between two corners (got ${legs[i].len.toFixed(1)}px)`);
      }
    }
  }

  assert.ok(routes > 400, `expected several hundred routes (got ${routes})`);
  assert.ok(offAxisLen / totalLen < 0.01, `off-axis share must stay under 1% (got ${(100 * offAxisLen / totalLen).toFixed(2)}%)`);
  assert.ok(maxLegs <= 10, `a route needs few corners (worst had ${maxLegs} legs)`);
});

test('orthogonal routes are opt-in: the default (Boss click-walk) keeps its free-angle lines', () => {
  const fplan = realFloorplan();
  const a = { x: 680, y: 636 };
  const b = { x: 1228, y: 860 };
  const free = findWorldPath(fplan, a, b, { snapRadius: 3, agentRadius: 7 });
  const ortho = findWorldPath(fplan, a, b, { snapRadius: 3, orthogonal: true });
  assert.ok(free.length > 0 && ortho.length > 0);

  const offAxisShare = (path) => {
    let px = a.x;
    let py = a.y;
    let total = 0;
    let off = 0;
    for (const p of path) {
      const len = Math.hypot(p.x - px, p.y - py);
      total += len;
      if (Math.min(Math.abs(p.x - px), Math.abs(p.y - py)) > OFF_AXIS_PX) off += len;
      px = p.x;
      py = p.y;
    }
    return off / total;
  };
  assert.ok(offAxisShare(free) > 0.5, 'the free-angle route still cuts across at an angle');
  assert.ok(offAxisShare(ortho) < 0.01, 'the orthogonal route does not');
});

// Drives a busy office and checks every walking frame of every staff member and courier
function measureWalk(dtMs, seconds = 150) {
  const projects = ['alpha', 'beta', 'gamma', 'delta'];
  const sim = createOfficeSim({ blueprint: BLUEPRINT, projects, rng: createSeededRng(404) });
  sim.syncWorldData({ blueprint: BLUEPRINT, projects, tasks: [], senseData: null });
  const fromStages = ['boss', 'spec', 'review', 'dev'];
  const toStages = ['dev', 'dev', 'dev', 'review'];
  const directions = ['dispatch', 'split', 'rework', 'advance'];
  const maxSpeedPxS = 340; // the fastest walker (a courier carrying a delivery)

  const tracked = new Map();
  const out = { walked: 0, lateral: 0, turns: 0, quickTurns: 0, backwards: 0, offFloor: 0, jumps: 0 };
  let handoffId = 1;
  const steps = Math.round((seconds * 1000) / dtMs);
  const handoffEvery = Math.round(6666 / dtMs);
  for (let tick = 0; tick < steps; tick += 1) {
    if (tick % handoffEvery === 10) {
      const k = handoffId % 4;
      sim.ingestHandoffs([{
        id: handoffId,
        task_id: `T-${handoffId}`,
        project: projects[handoffId % projects.length],
        title: 'walk',
        priority: 2,
        from_stage: fromStages[k],
        to_stage: toStages[k],
        direction: directions[k],
      }]);
      handoffId += 1;
    }
    sim.step(dtMs);

    for (const e of [...sim.state.agents, ...sim.state.couriers]) {
      const route = Array.isArray(e.path) && e.path.length > 0 ? e.path[e.path.length - 1] : null;
      const routeKey = route ? `${route.x},${route.y}` : '';
      const prev = tracked.get(e.id);
      tracked.set(e.id, prev || { sinceTurnPx: Infinity });
      const t = tracked.get(e.id);
      if (prev) {
        // A new destination may turn a walker round at once; only turns along one unchanged route count
        if (routeKey !== t.routeKey) t.sinceTurnPx = Infinity;
        const dx = e.x - t.x;
        const dy = e.y - t.y;
        const dist = Math.hypot(dx, dy);
        // Seat glides are scripted hops onto and off furniture, not walking
        const seated = e.interactPhase === 'ENTERING' || e.interactPhase === 'EXITING' || e.interactPhase === 'PERFORMING';
        if (dist > 0.01 && !seated) {
          const horizontal = e.facing === 'left' || e.facing === 'right';
          out.walked += dist;
          out.lateral += horizontal ? Math.abs(dy) : Math.abs(dx);
          const along = horizontal ? dx * (e.facing === 'right' ? 1 : -1) : dy * (e.facing === 'down' ? 1 : -1);
          if (along < -0.5) out.backwards += 1;
          if (!canStandAtWorldPos(sim.state.floorplan, e.x, e.y, 3.5)) out.offFloor += 1;
          if (dist > (maxSpeedPxS * dtMs) / 1000 + 0.01) out.jumps += 1;
          t.sinceTurnPx += dist;
          if (e.facing !== t.facing) {
            out.turns += 1;
            if (t.sinceTurnPx < 8) out.quickTurns += 1;
            t.sinceTurnPx = 0;
          }
        }
      }
      t.x = e.x;
      t.y = e.y;
      t.facing = e.facing;
      t.routeKey = routeKey;
    }
  }
  return out;
}

for (const dtMs of [1000 / 60, 1000 / 30]) {
  test(`walking at ${Math.round(1000 / dtMs)} fps: staff and couriers face where they go, stay on the floor and never jump`, () => {
    const m = measureWalk(dtMs);
    assert.ok(m.walked > 100000, `expected a long observed walk (got ${Math.round(m.walked)}px)`);
    // Was ~20% before the fix: a fifth of all walking was sideways drift
    assert.ok(m.lateral / m.walked < 0.03, `sideways drift must stay under 3% (got ${(100 * m.lateral / m.walked).toFixed(2)}%)`);
    assert.equal(m.backwards, 0, 'nobody walks backwards');
    assert.equal(m.offFloor, 0, 'nobody walks through furniture or walls');
    assert.equal(m.jumps, 0, 'nobody moves faster than a courier runs');
    assert.ok(m.turns > 100, `expected plenty of real corners (got ${m.turns})`);
    assert.equal(m.quickTurns, 0, 'no flicker: a turn is never followed by another within a few px of the same route');
  });
}

test('facing follows the leg, not the waypoint: a small jog is a sidestep, a real leg is a turn', () => {
  const projects = ['alpha'];
  const walkLegs = (legs) => {
    const sim = createOfficeSim({ blueprint: BLUEPRINT, projects, rng: createSeededRng(11) });
    sim.syncWorldData({ blueprint: BLUEPRINT, projects, tasks: [], senseData: null });
    const courier = sim.state.couriers[0];
    courier.facing = 'right';
    let x = courier.x;
    let y = courier.y;
    courier.path = legs.map(([dx, dy]) => {
      x += dx;
      y += dy;
      return { x, y };
    });
    const seen = [courier.facing];
    for (let i = 0; i < 400 && courier.path.length > 0; i += 1) {
      sim.step(1000 / 60);
      if (seen[seen.length - 1] !== courier.facing) seen.push(courier.facing);
    }
    assert.equal(courier.path.length, 0, 'the scripted route is walked to its end');
    return seen;
  };

  // Long right, 8px down, long right: the jog is walked without turning
  assert.deepEqual(walkLegs([[24, 0], [24, 0], [0, 8], [24, 0], [24, 0]]), ['right']);
  // Long right, 48px down (two waypoints), long right: a real corner each way
  assert.deepEqual(walkLegs([[24, 0], [24, 0], [0, 24], [0, 24], [24, 0], [24, 0]]), ['right', 'down', 'right']);
  // A short leg straight back is not a sidestep: turn round rather than walk backwards
  assert.deepEqual(walkLegs([[24, 0], [-8, 0]]), ['right', 'left']);
});

test('woken while stepping out of a lounge seat: the step-out is finished, never a walk through the furniture', () => {
  // At 30 fps this seed wakes an engineer on the very frame the step-out starts. The walk used to start from the
  // seat itself and cross the furniture at an angle.
  const projects = ['alpha', 'beta', 'gamma', 'delta'];
  const sim = createOfficeSim({ blueprint: BLUEPRINT, projects, rng: createSeededRng(404) });
  sim.syncWorldData({ blueprint: BLUEPRINT, projects, tasks: [], senseData: null });
  const dtMs = 1000 / 30;
  const fromStages = ['boss', 'spec', 'review', 'dev'];
  const toStages = ['dev', 'dev', 'dev', 'review'];
  const directions = ['dispatch', 'split', 'rework', 'advance'];
  let handoffId = 1;
  let wokenMidExit = 0;
  const lastPhase = new Map();
  for (let tick = 0; tick < 7200; tick += 1) {
    if (tick % 200 === 10) {
      const k = handoffId % 4;
      sim.ingestHandoffs([{
        id: handoffId,
        task_id: `T-${handoffId}`,
        project: projects[handoffId % projects.length],
        title: 'wake',
        priority: 2,
        from_stage: fromStages[k],
        to_stage: toStages[k],
        direction: directions[k],
      }]);
      handoffId += 1;
    }
    sim.step(dtMs);
    for (const a of sim.state.agents) {
      const was = lastPhase.get(a.id);
      if (was && was.mode === 'to_lounge' && was.phase === 'EXITING' && a.mode === 'to_tray') {
        wokenMidExit += 1;
        assert.equal(a.interactPhase, 'EXITING', 'a wake-up during the step-out keeps stepping out');
      }
      lastPhase.set(a.id, { mode: a.mode, phase: a.interactPhase });
      const walking = a.interactPhase === 'NONE' || a.interactPhase === 'APPROACHING';
      if (walking && a.pose === 'walk') {
        assert.ok(canStandAtWorldPos(sim.state.floorplan, a.x, a.y, 3.5), `${a.id} walks on the floor at tick ${tick}`);
      }
    }
  }
  assert.ok(wokenMidExit >= 1, 'the scenario must really wake someone in the middle of a step-out');
});
