// Regression tests for how the Office staff and couriers walk.
// Keep clear routes straight at any angle and turn only where the floorplan requires it.
// Run directly: node --test tests/ui/js/test_office_npc_routes.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import { computeOfficeFloorplan, NAV_KIND } from '../../../src/tt/ui/static/office/office-layout.js';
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

test('default routes between real targets are clear all the way, without reversals', () => {
  const fplan = realFloorplan();
  const targets = walkTargets(fplan);
  assert.ok(targets.length >= 30, `expected a broad set of real walk targets (got ${targets.length})`);

  let routes = 0;
  let samples = 0;
  let maxLegs = 0;
  for (let ai = 0; ai < targets.length; ai += 1) {
    for (let bi = 0; bi < targets.length; bi += 1) {
      // Every third ordered pair: several hundred routes, both directions, every target as start and as goal
      if ((ai + 2 * bi) % 3 !== 0) continue;
      const a = targets[ai];
      const b = targets[bi];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 2) continue;
      const path = findWorldPath(fplan, a, b, { snapRadius: 3 });
      if (routes % 27 === 0) {
        const ortho = findWorldPath(fplan, a, b, { snapRadius: 3, orthogonal: true });
        assert.ok(ortho.length > 0);
        const corners = legsOf(a, ortho);
        for (const leg of corners.slice(1, -1)) assert.ok(leg.len >= 12, 'no stub between square corners');
        for (const leg of corners) {
          assert.ok(Math.min(Math.abs(leg.ux), Math.abs(leg.uy)) * leg.len <= OFF_AXIS_PX + 1e-6);
        }
        samples += 1;
      }
      assert.ok(path.length > 0, `a route exists from (${a.x},${a.y}) to (${b.x},${b.y})`);
      routes += 1;

      const end = path[path.length - 1];
      assert.ok(Math.hypot(end.x - b.x, end.y - b.y) < 0.01, 'the route ends exactly on its goal');

      let px = a.x;
      let py = a.y;
      for (const p of path) {
        assert.ok(canStandAtWorldPos(fplan, p.x, p.y, 4), `waypoint (${p.x},${p.y}) must be standable`);
        assert.ok(hasLineOfSight(fplan, px, py, p.x, p.y, 4), `step to (${p.x},${p.y}) must not cross an obstacle`);
        assert.ok(Math.hypot(p.x - px, p.y - py) <= 24.001);
        px = p.x;
        py = p.y;
      }

      const legs = legsOf(a, path);
      maxLegs = Math.max(maxLegs, legs.length);
      for (let i = 1; i < legs.length; i += 1) {
        const turn = legs[i - 1].ux * legs[i].ux + legs[i - 1].uy * legs[i].uy;
        assert.ok(turn > -0.9, 'a route never walks out and straight back');
      }
    }
  }

  assert.ok(routes > 400, `expected several hundred routes (got ${routes})`);
  assert.ok(samples >= 20);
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
  const out = { walked: 0, turns: 0, quickTurns: 0, backwards: 0, offFloor: 0, jumps: 0 };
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
      const next = e.path?.[0];
      const moving = next && next === t.next && Math.hypot(e.x - t.x, e.y - t.y) > 0.01;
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
          if (moving) {
            assert.ok(dx * (next.x - t.x) + dy * (next.y - t.y) > 0, 'progress toward waypoint');
            if (t.moving) assert.equal(e.facing, t.facing, 'stable facing along a segment');
          }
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
      t.moving = moving;
      t.next = next;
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

const projects = ['alpha', 'beta', 'gamma', 'delta'];
function office(rng = createSeededRng(404)) {
  const sim = createOfficeSim({ blueprint: BLUEPRINT, projects, rng });
  sim.syncWorldData({ blueprint: BLUEPRINT, projects, tasks: [], senseData: null });
  return sim;
}

function startRoam(x, y, facing, dt, blocked = false) {
  const random = createSeededRng(404);
  let choose = false;
  const sim = office(() => choose ? 0.99 : random());
  choose = true; // choose the real (820, 712) roam waypoint after setup
  const c = sim.state.couriers[0];
  Object.assign(c, { x, y, facing });
  if (blocked) {
    const f = sim.state.floorplan;
    const wall = Math.floor(790 / f.navCell);
    for (let row = 0; row < f.navRows; row += 1) f.navGrid[row * f.navCols + wall] = NAV_KIND.SOLID;
    assert.ok(canStandAtWorldPos(f, 820, 712, 5));
    assert.ok(!hasLineOfSight(f, x, y, 820, 712, 4));
  }
  for (let t = 0; !c.path.length && t < 100; t += 1) sim.step(dt);
  return { sim, c };
}

test('clear courier crossings are continuous, normalized and stable through waypoints', () => {
  for (const [sx, sy] of [[1, -1], [-1, -1], [1, 1], [-1, 1], [1, 0], [0, 1]]) {
    const facing = sx === 1 ? 'right' : sx === -1 ? 'left' : 'down';
    const dt = sy === 0 ? 80 : 1000 / 60; // 9.2px steps cross a 20px waypoint on the third straight step
    const { sim, c } = startRoam(820 - sx * 60, 712 - sy * 60, facing, dt);
    const step = 115 * dt / 1000;
    const count = Math.ceil(Math.hypot(sx * 60, sy * 60) / step);
    assert.ok(c.path.length > 1);
    for (let t = 1; t <= count; t += 1) {
      const { x, y, walkDistPx } = c;
      sim.step(dt);
      const dx = c.x - x;
      const dy = c.y - y;
      assert.deepEqual([Math.sign(dx), Math.sign(dy)], [sx, sy]);
      assert.ok(Math.abs(dx * sy - dy * sx) < 1e-8);
      assert.ok(Math.abs(Math.hypot(dx, dy) - Math.min(step, Math.hypot(820 - x, 712 - y))) < 1e-8);
      assert.equal(c.facing, facing);
      if (t < count) assert.ok(Math.abs(c.walkDistPx - walkDistPx - step) < 1e-8);
      else assert.equal(c.walkDistPx, walkDistPx, 'the final idle step preserves stride');
    }
    assert.deepEqual([c.x, c.y, c.path.length, c.pose], [820, 712, 0, 'idle']);
  }
});

test('a failed search never falls back to gliding through a wall', () => {
  const { c } = startRoam(760, 772, 'right', 1000 / 60, true);
  assert.deepEqual([c.x, c.y, c.path.length], [760, 772, 0]);
});

function walkDetour(sim, actor, speed) {
  const f = sim.state.floorplan;
  const goal = actor.path.at(-1);
  assert.ok(!hasLineOfSight(f, actor.x, actor.y, goal.x, goal.y, 4));
  const facings = new Set();
  for (let i = 0; actor.path.at(-1) === goal && i < 140; i += 1) {
    const { x, y } = actor;
    const next = actor.path[0];
    sim.step(80);
    const dx = actor.x - x;
    const dy = actor.y - y;
    assert.ok(Math.hypot(dx, dy) <= speed * 0.08 + 1e-6);
    assert.ok(dx * (next.x - x) + dy * (next.y - y) > 0, 'advance without reversing');
    assert.ok(canStandAtWorldPos(f, actor.x, actor.y, 4));
    assert.ok(hasLineOfSight(f, x, y, actor.x, actor.y, 4), 'no corner cutting');
    if (actor.path.at(-1) === goal) facings.add(actor.facing);
  }
  assert.deepEqual([actor.x, actor.y], [goal.x, goal.y]);
  assert.ok(facings.size > 1, 'turn at the obstacle');
}

test('staff exit the desk, detour through the doorway and settle at the destination', () => {
  const sim = office();
  const a = sim.state.agents.find((e) => e.id === 'agent:dept:spec');
  for (let i = 0; !a.path.length && i < 150; i += 1) sim.step(80);
  assert.deepEqual([a.interactPhase, a.x, a.y], ['APPROACHING', 576, 400]);
  const spot = sim.state.floorplan.loungeSpots.find((s) => s.id === a.interactStationId);
  walkDetour(sim, a, 185);
  assert.equal(a.interactPhase, 'ENTERING');
  for (let i = 0; a.interactPhase === 'ENTERING' && i < 8; i += 1) sim.step(80);
  assert.deepEqual([a.interactPhase, a.x, a.y], ['PERFORMING', spot.seatPoint.wx, spot.seatPoint.wy]);
});

test('a courier detours to pickup and delivery before dropping the document', () => {
  const sim = office();
  sim.ingestHandoffs([{ id: 1, task_id: 'T-1', project: 'alpha', title: 'walk', priority: 2,
    from_stage: 'spec', to_stage: 'dev', direction: 'split' }]);
  sim.step(80);
  const c = sim.state.couriers.find((e) => e.taskId === 'T-1');
  assert.equal(c.phase, 'pickup');
  walkDetour(sim, c, 340);
  assert.deepEqual([c.phase, c.carrying], ['deliver', true]);
  walkDetour(sim, c, 340);
  assert.deepEqual([c.pose, c.carrying], ['dropoff', false]);
});

test('a wake during lounge exit still reaches the exit point before walking to the tray', () => {
  const sim = office(() => 0); // shortest lounge stay
  const a = sim.state.agents.find((e) => e.id === 'agent:project:dev:alpha');
  while (sim.state.tick < 280 && a.mode !== 'lounge') sim.step(100);
  const spot = sim.state.floorplan.loungeSpots.find((s) => s.id === a.interactStationId);
  while (sim.state.tick < 280 && a.interactPhase !== 'EXITING') sim.step(100);
  assert.deepEqual([a.mode, a.interactPhase], ['to_lounge', 'EXITING']);
  const task = { id: 'T-1', project: 'alpha', title: 'wake', state: 'running', stage: 'dev', live_state: 'live' };
  sim.syncWorldData({ blueprint: BLUEPRINT, projects, tasks: [task], senseData: null });
  assert.deepEqual([a.mode, a.interactPhase], ['to_tray', 'EXITING']);
  for (let i = 0; i < 16 && a.interactPhase === 'EXITING'; i += 1) sim.step(100);
  assert.deepEqual([a.x, a.y], [spot.exitPoint.wx, spot.exitPoint.wy]);
  assert.ok(a.path.length && canStandAtWorldPos(sim.state.floorplan, a.x, a.y, 4));
});

// Decode the 8-bit RGBA and grayscale walk sheets, undoing the PNG row filters.
function walkPixels(frame, channels) {
  const png = readFileSync(new URL(`../../../src/tt/ui/static/assets/office/sprites/right_walk_${frame}.png`, import.meta.url));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25], png[28]], [76, 136, 8, channels === 4 ? 6 : 0, 0]);
  const chunks = [];
  for (let i = 8; i < png.length; i += 12 + png.readUInt32BE(i)) {
    if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + png.readUInt32BE(i)));
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const width = 76 * channels;
  const pixels = Buffer.alloc(width * 136);
  for (let i = 0; i < pixels.length; i += 1) {
    const filter = raw[Math.floor(i / width) * (width + 1)];
    const left = i % width >= channels ? pixels[i - channels] : 0;
    const up = pixels[i - width] || 0;
    const corner = i % width >= channels ? pixels[i - width - channels] || 0 : 0;
    const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
    const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
    pixels[i] = raw[i + Math.floor(i / width) + 1] + [0, left, up, (left + up) >> 1, paeth][filter];
  }
  return pixels;
}

test('side walk keeps the same head, clean color zones and a distinct alternating step', () => {
  const a = walkPixels('a', 4);
  const b = walkPixels('b', 4);
  const zones = walkPixels('b_z', 1);
  assert.deepEqual(b.subarray(0, 64 * 76 * 4), a.subarray(0, 64 * 76 * 4));
  assert.deepEqual(zones.subarray(0, 64 * 76), walkPixels('a_z', 1).subarray(0, 64 * 76));
  assert.deepEqual(new Set(zones), new Set([0, 50, 100, 150, 200, 250]));
  let legDiff = 0;
  let bottom = 0;
  for (let i = 0; i < zones.length; i += 1) {
    const visible = b[i * 4 + 3] >= 128;
    if (visible) bottom = Math.floor(i / 76);
    else assert.equal(zones[i], 0, 'no recoloring outside the outline');
    if (i >= 100 * 76 && visible !== (a[i * 4 + 3] >= 128)) legDiff += 1;
  }
  assert.equal(135 - bottom, 1);
  assert.ok(legDiff > 200, 'leg silhouettes must differ');
});
