// W1 collision & standing-position invariants for tt Office World (permanent regression net).
// Run directly: node tests/ui/js/test_office_w1_geometry.mjs
//
// Locks the six W1 acceptance conditions so walkable area can never silently drift away from the art again:
//   1) the nav mask is ONE connected region
//   2) every glass doorway keeps >= 100px of Boss-centre passable width
//   3) wall bands / TV front buffer / south-row desk tops / suite north walls hold zero Boss-standable samples
//   4) every station & seat entry + exit is reachable from the Boss spawn in 2 / 3 / 4 desk-row layouts
//   5) any click-to-walk ends where the Boss can stand at BOSS_RADIUS and WASD moves right after
//   6) the reviewer and the commander sit on the INNER side of their tables, facing out
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  NAV_KIND,
  LOUNGE_TV_RECT,
  WAR_SCREEN_RECT,
  REVIEW_BOARD_RECT,
  computeOfficeFloorplan,
  getStationById,
} from '../../../src/tt/ui/static/office/office-layout.js';
import {
  findWorldPath,
  canStandAtWorldPos,
  findNearestStandableWorldPos,
  moveWithWallSlide,
} from '../../../src/tt/ui/static/office/office-pathfind.js';
import {
  GLASS_DOORWAYS,
  createSeededRng,
  createOfficeSim,
} from '../../../src/tt/ui/static/office/office-sim.js';
import {
  DIORAMA_MASKS,
  ROOM_PLAQUE,
  resolveRoomPlaqueVariant,
  getRoomPlaqueRect,
} from '../../../src/tt/ui/static/office/office-render.js';

const BP = BUILTIN_BLUEPRINTS['software-factory'];
const BOSS_RADIUS = 7; // must mirror office-sim.js BOSS_RADIUS (Boss WASD collision radius)
const REACH_TOLERANCE_PX = 12;
// Mirrors of office-render.js draw geometry (not exported there):
const DOOR_HANDLE_TOP_Y = 463; // FRAMELESS_GLASS_DOORS: Math.round(topY 313 + h 268 * 0.56)
// Tallest seated Chair-Actor (136px sprite x 0.59 actor scale x 1.24 world scale) and its head half-width
const SEATED_HEAD_TOP_PX = 100;
const SEATED_HEAD_HALF_W = 34;
const BOSS_SCALE = 1.06; // office-render.js BOSS_PRESENCE_SCALE

const rectsOverlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

// Opaque body of a room nameplate hung from its anchor (the rows below the body are only its cast shadow).
// Full-width glyphs are one em wide, so a CJK room name measures 11px per glyph at the plaque font.
function plaqueBodyRect(anchor, title) {
  const variant = resolveRoomPlaqueVariant([...title].length * ROOM_PLAQUE.fontPx);
  const rect = getRoomPlaqueRect(anchor, variant);
  return { ...rect, h: ROOM_PLAQUE.bodyHeight, variant: variant.id };
}

// Box a seated character's head and raised arms can occupy
function seatedHeadBox(seatWx, seatWy, scale = 1) {
  return {
    x: seatWx - SEATED_HEAD_HALF_W * scale,
    y: seatWy - SEATED_HEAD_TOP_PX * scale,
    w: SEATED_HEAD_HALF_W * 2 * scale,
    h: 60 * scale,
  };
}

const makeProjects = (count) => Array.from({ length: count }, (_, i) => `proj_${String(i + 1).padStart(2, '0')}`);

// 2 / 3 / 4 desk rows on one floor (8 / 12 / 16 desks)
const ROW_LAYOUTS = [
  { rows: 2, projects: 6 },
  { rows: 3, projects: 9 },
  { rows: 4, projects: 16 },
];

function buildFloorplan(projectCount) {
  return computeOfficeFloorplan(BP, makeProjects(projectCount));
}

function rowCount(fplan) {
  return fplan.projectPods.reduce((mx, p) => Math.max(mx, Number(p.row) || 0), -1) + 1;
}

// Connected components with the same 8-neighbour + no-corner-cutting rule the A* uses.
function countComponents(fplan, isOpen) {
  const W = fplan.navCols;
  const H = fplan.navRows;
  const seen = new Uint8Array(W * H);
  const sizes = [];
  for (let i = 0; i < W * H; i += 1) {
    if (seen[i] || !isOpen(i)) continue;
    let n = 0;
    const stack = [i];
    seen[i] = 1;
    while (stack.length > 0) {
      const c = stack.pop();
      n += 1;
      const cy = Math.floor(c / W);
      const cx = c - cy * W;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const ni = ny * W + nx;
          if (seen[ni] || !isOpen(ni)) continue;
          if (dx !== 0 && dy !== 0 && (!isOpen(cy * W + nx) || !isOpen(ny * W + cx))) continue;
          seen[ni] = 1;
          stack.push(ni);
        }
      }
    }
    sizes.push(n);
  }
  return sizes;
}

function countStandable(fplan, x0, x1, y0, y1, step = 4) {
  let n = 0;
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      if (canStandAtWorldPos(fplan, x, y, BOSS_RADIUS)) n += 1;
    }
  }
  return n;
}

// Longest CONTINUOUS run of Boss-standable centres across a doorway (min/max alone would overstate a split gap).
function longestStandableRun(fplan, fixed, from, to, horizontal) {
  let best = 0;
  let run = 0;
  for (let v = from; v <= to; v += 1) {
    const ok = horizontal ? canStandAtWorldPos(fplan, v, fixed, BOSS_RADIUS) : canStandAtWorldPos(fplan, fixed, v, BOSS_RADIUS);
    run = ok ? run + 1 : 0;
    if (run > best) best = run;
  }
  return Math.max(0, best - 1);
}

function pathEndsNear(fplan, start, target, options) {
  const path = findWorldPath(fplan, start, { x: target.wx, y: target.wy }, options);
  if (path.length === 0) return Math.hypot(target.wx - start.x, target.wy - start.y) <= REACH_TOLERANCE_PX;
  const end = path[path.length - 1];
  return Math.hypot(end.x - target.wx, end.y - target.wy) <= REACH_TOLERANCE_PX;
}

test('W1-1: the 4px nav mask is exactly one connected region (raw cells and Boss-radius standable cells)', () => {
  for (const { rows, projects } of ROW_LAYOUTS) {
    const fplan = buildFloorplan(projects);
    assert.equal(rowCount(fplan), rows, `layout sanity: ${projects} projects -> ${rows} desk rows`);
    const raw = countComponents(fplan, (i) => fplan.navGrid[i] !== NAV_KIND.SOLID);
    assert.equal(raw.length, 1, `rows=${rows}: raw nav must be 1 region, got sizes ${raw.join(',')}`);

    const cell = fplan.navCell;
    const W = fplan.navCols;
    const stand = new Uint8Array(W * fplan.navRows);
    for (let i = 0; i < stand.length; i += 1) {
      if (fplan.navGrid[i] === NAV_KIND.SOLID) continue;
      const cy = Math.floor(i / W);
      const cx = i - cy * W;
      stand[i] = canStandAtWorldPos(fplan, (cx + 0.5) * cell, (cy + 0.5) * cell, BOSS_RADIUS) ? 1 : 0;
    }
    const bossRegions = countComponents(fplan, (i) => stand[i] === 1);
    assert.equal(bossRegions.length, 1, `rows=${rows}: Boss-standable area must be 1 region, got sizes ${bossRegions.join(',')}`);
  }
});

test('W1-2: all 5 glass doorways keep >= 100px of continuous Boss-centre passable width', () => {
  const fplan = buildFloorplan(16);
  assert.equal(GLASS_DOORWAYS.length, 5);
  for (const d of GLASS_DOORWAYS) {
    const width = d.orientation === 'horizontal'
      ? longestStandableRun(fplan, d.y, d.xMin - 40, d.xMax + 40, true)
      : longestStandableRun(fplan, d.x, d.yMin - 60, d.yMax + 80, false);
    assert.ok(width >= 100, `door ${d.id}: Boss-centre passable width ${width}px must be >= 100px`);
  }
  // The balcony door is reached through the concourse BEHIND the TV monolith, never over the lounge back wall
  assert.equal(canStandAtWorldPos(fplan, 1700, 640, BOSS_RADIUS), true, 'concourse behind the TV must be walkable');
  assert.ok(pathEndsNear(fplan, { x: 876, y: 518 }, { wx: 1700, wy: 640 }, { agentRadius: BOSS_RADIUS }));
});

test('W1-3: wall bands, TV front buffer, south-row desk tops and suite north walls hold zero Boss-standable samples', () => {
  for (const { rows, projects } of ROW_LAYOUTS) {
    const fplan = buildFloorplan(projects);
    const zones = [
      ['lounge back wall band', 1262, 1940, 700, 812],
      ['TV front (covered by the DOM YouTube iframe)', 1561, 1875, 804, 900],
      ['island 1 south-row desk tops', 290, 1056, 948, 986],
      ['war room north wall band', 252, 616, 300, 336],
      ['boss suite north wall band', 640, 1112, 300, 336],
      ['review studio north wall band', 1138, 1612, 300, 352],
    ];
    if (rows >= 4) zones.push(['island 2 south-row desk tops', 290, 1056, 1280, 1318]);
    for (const [name, x0, x1, y0, y1] of zones) {
      assert.equal(countStandable(fplan, x0, x1, y0, y1), 0, `rows=${rows}: ${name} must hold 0 standable samples`);
    }
    // Coffee table meets the sofa: the old 16px slot between them (a ~1px standable band, so sample every px) is gone
    assert.equal(countStandable(fplan, 1652, 1826, 912, 940, 1), 0, `rows=${rows}: no standable slot between coffee table and sofa`);
    // No desk art (any row, any layout) may be standable
    for (const pod of fplan.projectPods) {
      const r = pod.podRect;
      assert.equal(
        countStandable(fplan, r.x + 4, r.x + r.w - 4, r.y + 12, r.y + r.h - 4),
        0,
        `rows=${rows}: desk ${pod.slotId} art must not be standable`,
      );
    }
    // A ~100px sprite standing anywhere in front of the TV keeps its head below the iframe's bottom edge
    const tvBottom = LOUNGE_TV_RECT.y + LOUNGE_TV_RECT.h;
    for (let x = LOUNGE_TV_RECT.x; x <= LOUNGE_TV_RECT.x + LOUNGE_TV_RECT.w; x += 2) {
      for (let y = tvBottom; y < tvBottom + 100; y += 2) {
        assert.equal(canStandAtWorldPos(fplan, x, y, BOSS_RADIUS), false, `(${x},${y}) in front of the TV must be blocked`);
      }
    }
  }
});

test('W1-4: every station / seat entry and exit is reachable from the Boss spawn in 2 / 3 / 4 desk-row layouts', () => {
  for (const { rows, projects } of ROW_LAYOUTS) {
    const fplan = buildFloorplan(projects);
    const start = { x: fplan.bossSpawnTile.wx, y: fplan.bossSpawnTile.wy };
    assert.equal(canStandAtWorldPos(fplan, start.x, start.y, BOSS_RADIUS), true, `rows=${rows}: Boss spawn standable`);

    // Stations the Boss himself walks to: entry AND exit must be genuinely standable for BOSS_RADIUS
    for (const st of fplan.interactiveStations) {
      const entry = st.entryPoint || st;
      const exit = st.exitPoint || entry;
      for (const [kind, pt] of [['entry', entry], ['exit', exit]]) {
        const label = `rows=${rows}: station ${st.id} ${kind} (${pt.wx},${pt.wy})`;
        assert.equal(canStandAtWorldPos(fplan, pt.wx, pt.wy, BOSS_RADIUS), true, `${label} must be Boss-standable`);
        assert.ok(pathEndsNear(fplan, start, pt, { snapRadius: 3, agentRadius: BOSS_RADIUS }), `${label} must be reachable`);
      }
    }

    // Every room seat (dept, terminal, project pods): entry / exit on legal floor and reachable
    let seatCount = 0;
    for (const room of fplan.rooms) {
      for (const seat of room.seats) {
        const entry = seat.entryPoint || seat;
        const exit = seat.exitPoint || entry;
        seatCount += 1;
        for (const [kind, pt] of [['entry', entry], ['exit', exit]]) {
          const label = `rows=${rows}: seat ${seat.id} ${kind} (${pt.wx},${pt.wy})`;
          assert.equal(canStandAtWorldPos(fplan, pt.wx, pt.wy, 6.5), true, `${label} must be on legal floor`);
          assert.ok(pathEndsNear(fplan, start, pt, { snapRadius: 3 }), `${label} must be reachable (agent path)`);
          assert.ok(pathEndsNear(fplan, start, pt, { snapRadius: 3, agentRadius: BOSS_RADIUS }), `${label} must be reachable (Boss path)`);
        }
      }
    }
    assert.ok(seatCount >= 7 + rows * 4 - 2, `rows=${rows}: expected dept + pod seats, got ${seatCount}`);

    // South-row seat entries sit just below the island cores (y=1020 / 1352) and stay open
    for (const pod of fplan.projectPods.filter((p) => p.facing === 'up')) {
      assert.equal(canStandAtWorldPos(fplan, pod.entryPoint.wx, pod.entryPoint.wy, BOSS_RADIUS), true, `${pod.slotId} entry open`);
    }
  }
});

test('W1-5a: findWorldPath with agentRadius always ends on a Boss-standable point; default options keep legacy anchoring', () => {
  const fplan = buildFloorplan(16);
  const start = { x: fplan.bossSpawnTile.wx, y: fplan.bossSpawnTile.wy };
  let withPath = 0;
  for (let y = 284; y < 1410; y += 64) {
    for (let x = 66; x < 2180; x += 64) {
      const path = findWorldPath(fplan, start, { x, y }, { snapRadius: 3, agentRadius: BOSS_RADIUS });
      if (path.length === 0) continue;
      withPath += 1;
      const end = path[path.length - 1];
      assert.equal(
        canStandAtWorldPos(fplan, end.x, end.y, BOSS_RADIUS),
        true,
        `click (${x},${y}) ended at (${end.x.toFixed(1)},${end.y.toFixed(1)}) which the Boss cannot stand on`,
      );
      // A click on a spot the Boss can already stand on must land exactly there (no needless snapping)
      if (canStandAtWorldPos(fplan, x, y, BOSS_RADIUS)) {
        assert.ok(Math.hypot(end.x - x, end.y - y) < 1e-6, `standable click (${x},${y}) must be the exact path end`);
      }
    }
  }
  assert.ok(withPath > 400, `expected a dense click sample, got ${withPath}`);

  // The three field repro clicks (war table, suite north wall, desk island) each resolve to a legal Boss spot
  for (const [x, y] of [[445, 420], [960, 299], [670, 860]]) {
    const path = findWorldPath(fplan, start, { x, y }, { snapRadius: 3, agentRadius: BOSS_RADIUS });
    assert.ok(path.length > 0, `repro click (${x},${y}) must still produce a path`);
    const end = path[path.length - 1];
    assert.equal(canStandAtWorldPos(fplan, end.x, end.y, BOSS_RADIUS), true, `repro click (${x},${y}) end must be standable`);
  }

  // Default options keep the legacy 4px anchoring (NPC / courier paths are untouched): a spot that is fine for
  // a 4px foot but too tight for the Boss is still the exact end of an agent path, and a resolved end for the Boss
  const tight = { x: 1000, y: 345 }; // 5px below the boss-suite wall foot (y=340)
  assert.equal(canStandAtWorldPos(fplan, tight.x, tight.y, 4), true);
  assert.equal(canStandAtWorldPos(fplan, tight.x, tight.y, BOSS_RADIUS), false);
  const agentPath = findWorldPath(fplan, start, tight, { snapRadius: 3 });
  const bossPath = findWorldPath(fplan, start, tight, { snapRadius: 3, agentRadius: BOSS_RADIUS });
  assert.deepEqual([agentPath[agentPath.length - 1].x, agentPath[agentPath.length - 1].y], [tight.x, tight.y]);
  const bossEnd = bossPath[bossPath.length - 1];
  assert.ok(Math.hypot(bossEnd.x - tight.x, bossEnd.y - tight.y) > 1, 'Boss path end is resolved away from the tight spot');
  assert.equal(canStandAtWorldPos(fplan, bossEnd.x, bossEnd.y, BOSS_RADIUS), true);

  // Far outside the building: still no movement
  assert.deepEqual(findWorldPath(fplan, start, { x: 1100, y: 40 }, { snapRadius: 3, agentRadius: BOSS_RADIUS }), []);

  // Helper contract: identity on a standable point, nearest legal point otherwise, null when nothing is in reach
  assert.deepEqual(findNearestStandableWorldPos(fplan, 876, 518, BOSS_RADIUS), { x: 876, y: 518 });
  const snapped = findNearestStandableWorldPos(fplan, 900, 362, BOSS_RADIUS, 24);
  assert.ok(snapped && canStandAtWorldPos(fplan, snapped.x, snapped.y, BOSS_RADIUS));
  assert.ok(Math.hypot(snapped.x - 900, snapped.y - 362) <= 24);
  assert.equal(findNearestStandableWorldPos(fplan, 1718, 760, BOSS_RADIUS, 24), null, 'middle of the TV monolith has no legal spot within 24px');
});

test('W1-5b: moveWithWallSlide depenetrates an invalid start smoothly instead of locking all four directions', () => {
  const fplan = buildFloorplan(16);
  // 3px inside the boss-desk collider edge: invalid for r=7, a legal point is a few px north
  const stuck = { x: 902, y: 362 };
  assert.equal(canStandAtWorldPos(fplan, stuck.x, stuck.y, BOSS_RADIUS), false);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const stepLen = 3.5;
    const first = moveWithWallSlide(fplan, stuck.x, stuck.y, dx * stepLen, dy * stepLen, BOSS_RADIUS);
    assert.equal(first.moved, true, `dir (${dx},${dy}): first frame must move`);
    assert.ok(Math.hypot(first.x - stuck.x, first.y - stuck.y) <= stepLen + 1e-6, 'depenetration never exceeds the frame step (no teleport)');
    let px = first.x;
    let py = first.y;
    for (let k = 0; k < 12; k += 1) {
      const r = moveWithWallSlide(fplan, px, py, dx * stepLen, dy * stepLen, BOSS_RADIUS);
      px = r.x;
      py = r.y;
    }
    assert.equal(canStandAtWorldPos(fplan, px, py, BOSS_RADIUS), true, `dir (${dx},${dy}): must end on a legal spot`);
  }
  // A valid start is untouched by the depenetration branch
  const free = moveWithWallSlide(fplan, 876, 518, 3, 0, BOSS_RADIUS);
  assert.equal(free.unstuck, undefined);
  assert.ok(Math.abs(free.x - 879) < 1e-6 && Math.abs(free.y - 518) < 1e-6);
});

// --- Sim-level: the real click -> walk -> WASD flow (would stay red if the sim forgot to pass BOSS_RADIUS) ---

const DIRS = [
  ['right', { right: true }],
  ['left', { left: true }],
  ['down', { down: true }],
  ['up', { up: true }],
];

function walkUntilSettled(sim, maxSteps = 1600) {
  for (let i = 0; i < maxSteps; i += 1) {
    const b = sim.state.boss;
    if (b.path.length === 0 && (b.interactPhase === 'NONE' || b.interactPhase === 'PERFORMING')) return true;
    sim.step(25);
  }
  return false;
}

// Best displacement over the 4 directions, each tried for ~0.3s from wherever the Boss currently stands.
function bestWasdDisplacement(sim) {
  let best = 0;
  for (const [, keys] of DIRS) {
    const x0 = sim.state.boss.x;
    const y0 = sim.state.boss.y;
    sim.setBossKeys(keys);
    for (let i = 0; i < 12; i += 1) sim.step(25);
    sim.setBossKeys({});
    sim.step(25);
    best = Math.max(best, Math.hypot(sim.state.boss.x - x0, sim.state.boss.y - y0));
  }
  return best;
}

test('W1-5c: after any click-to-walk the Boss stands on a legal spot and WASD moves immediately (sim flow)', () => {
  const projects = makeProjects(16);
  const sim = createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(495) });
  sim.syncWorldData({ blueprint: BP, projects, tasks: [], senseData: null });
  const fplan = sim.state.floorplan;
  const rng = createSeededRng(4951);

  const targets = [
    // field repro clicks: war table, suite north wall, desk island
    [445, 420], [960, 299], [670, 860],
    // furniture / wall / glass edges
    [902, 420], [1350, 430], [1488, 760], [1718, 860], [1740, 892], [1350, 900], [2002, 836], [1550, 1210],
    [720, 572], [300, 572], [250, 342], [638, 342], [1114, 342], [1352, 300], [448, 300], [670, 986], [670, 1318],
    [200, 940], [2080, 1250], [1836, 574], [1392, 1256],
  ];
  for (let i = 0; i < 40; i += 1) {
    targets.push([Math.round(80 + rng() * 2080), Math.round(290 + rng() * 1110)]);
  }

  let walked = 0;
  for (const [tx, ty] of targets) {
    const path = sim.commandBossToWorld(tx, ty);
    if (path.length === 0) continue; // unreachable / out of the building: the Boss simply stays put
    walked += 1;
    assert.ok(walkUntilSettled(sim), `click (${tx},${ty}): Boss never settled`);
    const b = sim.state.boss;
    assert.equal(
      canStandAtWorldPos(fplan, b.x, b.y, BOSS_RADIUS),
      true,
      `click (${tx},${ty}): Boss stopped at (${b.x.toFixed(1)},${b.y.toFixed(1)}) which is invalid for BOSS_RADIUS`,
    );
    const moved = bestWasdDisplacement(sim);
    assert.ok(moved > 8, `click (${tx},${ty}): WASD moved only ${moved.toFixed(2)}px in every direction`);
    assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, BOSS_RADIUS), true);
  }
  assert.ok(walked >= 45, `expected most click targets to produce a walk, got ${walked}`);
});

test('W1-5d: interrupting a click-walk mid-path, and standing up from the Boss desk, both hand control to WASD', () => {
  const projects = makeProjects(16);
  const sim = createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(4952) });
  sim.syncWorldData({ blueprint: BP, projects, tasks: [], senseData: null });
  const fplan = sim.state.floorplan;
  const rng = createSeededRng(4953);

  // 1. Mid-path interruption at arbitrary frames along many long routes
  const farTargets = [[1840, 444], [1558, 1320], [320, 360], [1220, 368], [382, 1352], [1916, 868], [256, 624], [1700, 640], [2060, 1100]];
  for (let round = 0; round < 3; round += 1) {
    for (const [tx, ty] of farTargets) {
      const path = sim.commandBossToWorld(tx, ty);
      if (path.length === 0) continue;
      const steps = 4 + Math.floor(rng() * 90);
      for (let i = 0; i < steps && sim.state.boss.path.length > 0; i += 1) sim.step(25);
      const moved = bestWasdDisplacement(sim);
      assert.ok(moved > 8, `mid-path to (${tx},${ty}) after ${steps} frames: WASD moved only ${moved.toFixed(2)}px`);
      assert.equal(sim.state.boss.path.length, 0, 'keyboard input clears the click path');
      // A few more frames of input always leave the Boss on a legal spot (depenetration converged)
      sim.setBossKeys({ down: true });
      for (let i = 0; i < 8; i += 1) sim.step(25);
      sim.setBossKeys({});
      sim.step(25);
      assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, BOSS_RADIUS), true, `mid-path to (${tx},${ty}): must recover a legal spot`);
    }
  }

  // 1b. Interrupt EXACTLY while the Boss is on a spot that is invalid for BOSS_RADIUS. Path following has no
  //     collision (paths are cleared for a 6px line of sight, less in tight spots), so such frames do occur;
  //     WASD must still take over from there and bring the Boss back onto a legal spot.
  let invalidInterrupts = 0;
  for (let i = 0; i < 400 && invalidInterrupts < 6; i += 1) {
    const tx = Math.round(80 + rng() * 2080);
    const ty = Math.round(290 + rng() * 1110);
    if (sim.commandBossToWorld(tx, ty).length === 0) continue;
    let caught = false;
    for (let k = 0; k < 4000 && sim.state.boss.path.length > 0; k += 1) {
      sim.step(8);
      if (sim.state.boss.path.length > 0 && !canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, BOSS_RADIUS)) {
        caught = true;
        break;
      }
    }
    if (!caught) continue;
    invalidInterrupts += 1;
    const from = `(${sim.state.boss.x.toFixed(1)},${sim.state.boss.y.toFixed(1)})`;
    const moved = bestWasdDisplacement(sim);
    assert.ok(moved > 8, `interrupt on invalid spot ${from}: WASD moved only ${moved.toFixed(2)}px`);
    assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, BOSS_RADIUS), true, `interrupt on invalid spot ${from}: must recover`);
  }
  // Not a precondition of the fix: how often such frames occur depends on the current collider layout
  assert.ok(invalidInterrupts >= 1, `expected to catch the Boss mid-path on a BOSS_RADIUS-invalid spot at least once, got ${invalidInterrupts}`);

  // 2. Click the Boss desk: walks to the legal entry (902,352), sits facing out, then WASD stands up and walks
  const desk = getStationById(fplan, 'boss_desk');
  assert.deepEqual([desk.entryPoint.wx, desk.entryPoint.wy], [902, 352]);
  assert.deepEqual([desk.exitPoint.wx, desk.exitPoint.wy], [902, 352]);
  sim.commandBossToWorld(876, 518);
  walkUntilSettled(sim);
  for (let rep = 0; rep < 3; rep += 1) {
    sim.commandBossToStation('boss_desk');
    assert.ok(walkUntilSettled(sim), 'Boss must reach the desk seat');
    assert.equal(sim.state.boss.interactPhase, 'PERFORMING');
    assert.equal(sim.state.boss.interactStationId, 'boss_desk');
    assert.equal(sim.state.boss.facing, 'down', 'Boss sits facing out');
    assert.deepEqual([Math.round(sim.state.boss.x), Math.round(sim.state.boss.y)], [902, 396]);
    const moved = bestWasdDisplacement(sim);
    assert.ok(moved > 8, `leaving the Boss desk (rep ${rep}): WASD moved only ${moved.toFixed(2)}px`);
    assert.equal(sim.state.boss.interactPhase, 'NONE');
    assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, BOSS_RADIUS), true);
  }
});

test('W1 P1-13: a floorplan rebuild that stamps a desk island onto the Boss rescues him to a legal spot', () => {
  const sim = createOfficeSim({ blueprint: BP, projects: makeProjects(4), rng: createSeededRng(4954) });
  sim.syncWorldData({ blueprint: BP, projects: makeProjects(4), tasks: [], senseData: null });
  assert.equal(rowCount(sim.state.floorplan), 2);

  // Stand in the open floor where island 2's core (x=290..1056, y=1114..1324) appears once a 3rd/4th row exists
  sim.commandBossToWorld(672, 1218);
  assert.ok(walkUntilSettled(sim));
  assert.ok(Math.hypot(sim.state.boss.x - 672, sim.state.boss.y - 1218) < 2, 'Boss reached the future island centre');

  sim.syncWorldData({ blueprint: BP, projects: makeProjects(16), tasks: [], senseData: null });
  const fplan = sim.state.floorplan;
  assert.equal(rowCount(fplan), 4);
  const b = sim.state.boss;
  assert.equal(canStandAtWorldPos(fplan, b.x, b.y, BOSS_RADIUS), true, `Boss left at (${b.x.toFixed(1)},${b.y.toFixed(1)}) inside the new island`);
  assert.equal(b.interactPhase, 'NONE', 'rescue keeps the Boss free-standing (no teleport to the desk)');
  assert.ok(Math.hypot(b.x - 672, b.y - 1218) < 160, 'rescued to the nearest legal spot, not across the map');
  assert.ok(bestWasdDisplacement(sim) > 8, 'WASD works right after the rescue');
});

test('W1-6: reviewer and dual-seat war room (chief dispatcher + commander) sit tucked inside tables facing out with strict clearance', () => {
  const fplan = buildFloorplan(6);
  // [roomId, table mask, min seatWy, max seatWy, innerSeatCount]
  const cases = [
    ['dept:review', 'v2_review_table', 412, 424, 1],
    ['dept:spec', 'v2_war_table', 396, 412, 2],
  ];
  for (const [roomId, maskId, minSeatWy, maxSeatWy, innerCount] of cases) {
    const room = fplan.roomsById[roomId];
    assert.ok(room, `${roomId} exists`);
    const mask = DIORAMA_MASKS.find((m) => m.id === maskId);
    assert.ok(mask, `${maskId} mask exists`);
    assert.equal(mask.alpha, undefined, `${maskId} draws at full alpha (1.0): the solid-wood table hides the seated legs`);
    const innerSeats = room.seats.slice(0, innerCount);
    const outer = room.seats[innerCount];
    assert.equal(innerSeats.length, innerCount);

    // Nameplate: never over the seated agent's head, the table, the wall screen / whiteboard or the door handles
    const plaque = plaqueBodyRect(room.plaqueAnchor, roomId === 'dept:review' ? '審查設計室' : '戰略會議室');
    assert.equal(plaque.variant, 'wide', `${roomId} five-glyph name takes the wide nameplate`);
    assert.equal(rectsOverlap(plaque, mask), false, `${roomId} nameplate must not cover the table`);
    assert.equal(rectsOverlap(plaque, roomId === 'dept:review' ? REVIEW_BOARD_RECT : WAR_SCREEN_RECT), false, `${roomId} nameplate must not cover the wall screen`);
    assert.ok(plaque.y + ROOM_PLAQUE.height <= DOOR_HANDLE_TOP_Y, `${roomId} nameplate must not press on the door handles`);
    assert.ok(plaque.x >= room.wx && plaque.x + plaque.w <= room.wx + room.w, `${roomId} nameplate stays inside its own suite`);

    const start = { x: fplan.bossSpawnTile.wx, y: fplan.bossSpawnTile.wy };
    const seenSeatKeys = new Set();
    for (let si = 0; si < innerSeats.length; si += 1) {
      const inner = innerSeats[si];
      assert.equal(inner.id, `${roomId}:seat:${si}`);
      assert.equal(inner.facing, 'down', `${roomId} seats[${si}] faces out`);
      assert.equal(inner.chairFacing, 'down');
      const seatWy = inner.seatPoint.wy;
      assert.ok(seatWy >= minSeatWy && seatWy <= maxSeatWy, `${roomId} seats[${si}] seatWy ${seatWy} within ${minSeatWy}..${maxSeatWy}`);
      assert.ok(seatWy > mask.y && seatWy < mask.sortY, `${roomId} seats[${si}] sits inside the table band, strictly behind its mask (sortY ${mask.sortY})`);
      assert.ok(inner.seatPoint.wx > mask.x + 20 && inner.seatPoint.wx < mask.x + mask.w - 20, `${roomId} seats[${si}] stays cleanly inside tabletop width`);
      assert.equal(inner.maskId, maskId, `${roomId} table mask draws over seated lower body[${si}]`);
      assert.equal(inner.decoupledChair, false);
      assert.equal(seenSeatKeys.has(inner.seatKey), false, `${roomId} unique seatKey for seats[${si}]`);
      seenSeatKeys.add(inner.seatKey);
      assert.equal(rectsOverlap(plaque, seatedHeadBox(inner.seatPoint.wx, seatWy)), false, `${roomId} nameplate must not cover seated head[${si}]`);

      for (const pt of [inner.entryPoint, inner.exitPoint || inner.entryPoint, inner.interactPt || inner.entryPoint]) {
        assert.equal(canStandAtWorldPos(fplan, pt.wx, pt.wy, BOSS_RADIUS), true, `${roomId} inner[${si}] entry/exit/interact standable`);
        assert.ok(pathEndsNear(fplan, start, pt, { snapRadius: 3 }), `${roomId} inner[${si}] entry/exit/interact reachable`);
      }
    }

    if (innerCount === 1) {
      assert.ok(Math.abs(innerSeats[0].seatPoint.wx - (mask.x + mask.w / 2)) <= 8, `${roomId} seats[0] is centred on the table`);
    } else {
      // Dual-seat War Room strict clearance & symmetry invariants
      const [leftSeat, rightSeat] = innerSeats;
      const gapX = rightSeat.seatPoint.wx - leftSeat.seatPoint.wx;
      assert.ok(gapX >= 76, `War Room dual-seat horizontal spacing ${gapX}px must be >= 76px`);
      const midX = (leftSeat.seatPoint.wx + rightSeat.seatPoint.wx) * 0.5;
      assert.ok(midX >= 444 && midX <= 472, `War Room dual-seat pair midpoint (${midX}) aligned with tabletop back edge`);
      const leftHead = seatedHeadBox(leftSeat.seatPoint.wx, leftSeat.seatPoint.wy);
      const rightHead = seatedHeadBox(rightSeat.seatPoint.wx, rightSeat.seatPoint.wy);
      assert.equal(rectsOverlap(leftHead, rightHead), false, 'Chief Dispatcher and Commander heads/bodies must NOT overlap');
      assert.ok(leftHead.x >= room.wx + 10 && rightHead.x + rightHead.w <= room.wx + room.w - 10, 'Both War Room seats stay clear of glass walls');
      // Distinct reachable interactPt anchors (each within Boss talk reach of own seat, far from sibling)
      const lp = leftSeat.interactPt;
      const rp = rightSeat.interactPt;
      assert.ok(Math.hypot(lp.wx - rp.wx, lp.wy - rp.wy) >= 160, 'Dual-seat interactPt anchors must be well separated');
      assert.ok(Math.hypot(lp.wx - leftSeat.seatPoint.wx, lp.wy - leftSeat.seatPoint.wy) <= 100);
      assert.ok(Math.hypot(rp.wx - rightSeat.seatPoint.wx, rp.wy - rightSeat.seatPoint.wy) <= 100);
    }

    assert.equal(outer.id, `${roomId}:seat:${innerCount}`);
    assert.equal(outer.facing, 'up');
    assert.equal(outer.decoupledChair, false, `${roomId} outer seat draws no standalone empty chair behind the door handles`);
    assert.equal(seenSeatKeys.has(outer.seatKey), false);
    assert.deepEqual(fplan.decoupledSeats.filter((s) => s.roomId === roomId), [], `${roomId}: no independent empty chair`);
  }
  assert.deepEqual(
    [fplan.roomsById['dept:review'].seats[0].entryPoint.wx, fplan.roomsById['dept:review'].seats[0].entryPoint.wy],
    [1220, 368],
  );

  // The Boss opens the day seated behind the Boss desk: the suite nameplate hangs on the transom beside the seat
  const bossSuite = fplan.roomsById.boss;
  const bossSeat = bossSuite.seats[0].seatPoint;
  const bossPlaque = plaqueBodyRect(bossSuite.plaqueAnchor, '老闆室');
  assert.equal(bossPlaque.variant, 'compact', 'three-glyph name takes the compact nameplate');
  assert.equal(rectsOverlap(bossPlaque, seatedHeadBox(bossSeat.wx, bossSeat.wy, BOSS_SCALE)), false, 'boss nameplate must not cover the seated Boss');
  assert.equal(rectsOverlap(bossPlaque, DIORAMA_MASKS.find((m) => m.id === 'v2_boss_desk')), false, 'boss nameplate must not cover the desk');
  assert.ok(bossPlaque.y + ROOM_PLAQUE.height <= DOOR_HANDLE_TOP_Y, 'boss nameplate must not press on the door handles');
  assert.ok(bossPlaque.x >= bossSuite.wx && bossPlaque.x + bossPlaque.w <= bossSuite.wx + bossSuite.w, 'boss nameplate stays inside the suite');
  assert.equal(bossSuite.plaqueAnchor.y, fplan.roomsById['dept:review'].plaqueAnchor.y, 'boss and review nameplates hang level on the same transom');

  // Balcony, lounge and SRE nameplates clear every seat of their own zone too
  const lounge = fplan.roomsById.lounge;
  const balconyPlaque = plaqueBodyRect(lounge.balcony.plaqueAnchor, '景觀陽台');
  const loungePlaque = plaqueBodyRect(lounge.plaqueAnchor, '休憩電視區');
  assert.equal(balconyPlaque.variant, 'compact');
  assert.equal(loungePlaque.variant, 'wide');
  for (const st of lounge.loungeStations) {
    const head = seatedHeadBox(st.seatPoint.wx, st.seatPoint.wy);
    assert.equal(rectsOverlap(balconyPlaque, head), false, `balcony nameplate must not cover ${st.id}`);
    assert.equal(rectsOverlap(loungePlaque, head), false, `lounge nameplate must not cover ${st.id}`);
  }
  assert.equal(rectsOverlap(loungePlaque, LOUNGE_TV_RECT), false, 'lounge nameplate must not cover the cinema screen');
  const sre = fplan.rooms.find((r) => r.wing === 'bottom_right');
  const srePlaque = plaqueBodyRect(sre.plaqueAnchor, 'SRE 玻璃機房');
  for (const seat of sre.seats) {
    assert.equal(rectsOverlap(srePlaque, seatedHeadBox(seat.seatPoint.wx, seat.seatPoint.wy)), false, 'SRE nameplate must not cover its seats');
  }

  // Dept agents take inner seats: on boot reviewer, chief dispatcher & commander sit inside facing out
  const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(4955) });
  for (let i = 0; i < 10; i += 1) sim.step(25);
  const revAgent = sim.state.agents.find((a) => a.homeRoomId === 'dept:review');
  const revSeat = sim.state.floorplan.roomsById['dept:review'].seats[0];
  assert.deepEqual([Math.round(revAgent.x), Math.round(revAgent.y)], [revSeat.seatPoint.wx, revSeat.seatPoint.wy]);
  assert.equal(revAgent.facing, 'down', 'dept:review agent faces out');

  const warAgents = sim.state.agents.filter((a) => a.homeRoomId === 'dept:spec');
  assert.equal(warAgents.length, 2, 'War Room hosts both Chief Dispatcher and Commander');
  const dispAgent = warAgents.find((a) => a.role === 'dispatcher');
  const cmdAgent = warAgents.find((a) => a.role === 'commander');
  assert.ok(dispAgent && cmdAgent);
  const warSeats = sim.state.floorplan.roomsById['dept:spec'].seats;
  assert.deepEqual([Math.round(dispAgent.x), Math.round(dispAgent.y)], [warSeats[0].seatPoint.wx, warSeats[0].seatPoint.wy]);
  assert.deepEqual([Math.round(cmdAgent.x), Math.round(cmdAgent.y)], [warSeats[1].seatPoint.wx, warSeats[1].seatPoint.wy]);
  assert.equal(dispAgent.facing, 'down');
  assert.equal(cmdAgent.facing, 'down');
});
