// Comprehensive Node unit tests for tt Office World core frontend modules (Wave 1B).
// Run directly: node tests/ui/js/test_office_core.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  TILE_SIZE,
  TILE_KIND,
  NAV_CELL,
  NAV_KIND,
  MAX_SEATS_PER_FLOOR,
  MAX_PROJECTS_PER_FLOOR,
  computeOfficeFloorplan,
  buildOfficeLayout,
  getRoomAtWorldPos,
  getRoomForTask,
  getStationById,
  findInteractiveStationAt,
  tileCenterToWorld,
} from '../../../src/tt/ui/static/office/office-layout.js';
import {
  isWalkableTile,
  findNearestWalkableTile,
  findTilePath,
  findWorldPath,
  canStandAtWorldPos,
  moveWithWallSlide,
  pointInPolygon,
  circleIntersectsPolygon,
} from '../../../src/tt/ui/static/office/office-pathfind.js';
import {
  SKIN_TONES,
  HAIR_STYLES,
  HAIR_COLORS,
  TOP_STYLES,
  TOP_COLORS,
  PANTS_STYLES,
  PANTS_COLORS,
  SHOE_STYLES,
  SHOE_COLORS,
  ACCESSORIES,
  BOSS_AVATAR_OPTIONS,
  OFFICE_SPRITE_MANIFEST,
  SPRITE_POSE_NAMES,
  SPECIAL_CHARACTERS,
  VALID_CHARACTER_IDS,
  SPECIAL_SPRITE_POSES,
  STRIDE_STEP_PX,
  computeWalkStridePhase,
  getSpecialCharacter,
  preloadAvatarSprites,
  selectSpritePose,
  selectSpecialSpritePose,
  recolorPosePixels,
  composeAvatar,
  validateAvatarPatch,
  drawPaperDollSprite,
} from '../../../src/tt/ui/static/office/office-avatar.js';
import {
  CAMERA_LIMITS,
  createCameraState,
  clampCameraTarget,
  stepCamera,
  zoomCameraAt,
  panCameraBy,
  fitWorldCamera,
  focusRoomCamera,
  worldToScreen,
  screenToWorld,
  worldToMinimap,
  minimapPointToWorld,
  getMinimapViewportRect,
} from '../../../src/tt/ui/static/office/office-camera.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OFFICE_DIR = resolve(__dirname, '../../../src/tt/ui/static/office');

const CUSTOM_6_STAGE_BLUEPRINT = Object.freeze({
  id: 'custom-six-stage',
  name: '六站自訂工程院',
  theme: 'office',
  stages: Object.freeze([
    Object.freeze({ key: 'intake', label: '受理台', short_label: '受理', room: 'exec_suite', staffing: 'singleton' }),
    Object.freeze({ key: 'design', label: '架構室', short_label: '架構', room: 'studio_lab', staffing: 'singleton' }),
    Object.freeze({ key: 'build', label: '專案開發', short_label: '開發', room: 'multi_desk', staffing: 'per_project' }),
    Object.freeze({ key: 'qa', label: '品質實驗室', short_label: '品保', room: 'studio_lab', staffing: 'singleton' }),
    Object.freeze({ key: 'audit', label: '安全審查室', short_label: '安審', room: 'review_gallery', staffing: 'singleton' }),
    Object.freeze({ key: 'release', label: '發版大廳', short_label: '發版', room: 'publish_gate', staffing: 'terminal' }),
  ]),
});

function makeProjects(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `proj_${String(i + 1).padStart(2, '0')}`,
    label: `專案 ${i + 1}`,
  }));
}

function assertValidPath(fplan, startTile, goalTile, label) {
  assert.equal(isWalkableTile(fplan, goalTile.tx, goalTile.ty), true, `${label}: goal tile must be walkable`);
  const path = findTilePath(fplan, startTile, goalTile);
  if (startTile.tx === goalTile.tx && startTile.ty === goalTile.ty) {
    assert.equal(path.length, 0, `${label}: same start and goal should return empty path`);
    return;
  }
  assert.ok(path.length > 0, `${label}: expected reachable path from (${startTile.tx},${startTile.ty}) to (${goalTile.tx},${goalTile.ty})`);

  let prev = startTile;
  for (let i = 0; i < path.length; i += 1) {
    const step = path[i];
    const kind = fplan.grid[step.ty][step.tx];
    assert.notEqual(kind, TILE_KIND.WALL, `${label}: path stepped onto WALL at (${step.tx},${step.ty})`);
    assert.notEqual(kind, TILE_KIND.OBSTACLE, `${label}: path stepped onto OBSTACLE at (${step.tx},${step.ty})`);
    assert.equal(isWalkableTile(fplan, step.tx, step.ty), true, `${label}: non-walkable step at (${step.tx},${step.ty})`);
    const manh = Math.abs(step.tx - prev.tx) + Math.abs(step.ty - prev.ty);
    assert.equal(manh, 1, `${label}: non-cardinal jump (${prev.tx},${prev.ty}) -> (${step.tx},${step.ty})`);
    prev = step;
  }

  const last = path[path.length - 1];
  assert.equal(last.tx, goalTile.tx, `${label}: path must end at goal tx`);
  assert.equal(last.ty, goalTile.ty, `${label}: path must end at goal ty`);
}

function assertZeroRoomOverlaps(fplan, label) {
  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const a = fplan.rooms[i];
    assert.ok(a.tw >= 5 && a.th >= 4, `${label}: room ${a.id} too small (${a.tw}x${a.th})`);
    assert.ok(a.tx >= 1 && a.ty >= 1, `${label}: room ${a.id} breaches outer NW wall`);
    assert.ok(a.tx + a.tw <= fplan.cols - 1 && a.ty + a.th <= fplan.rows - 1, `${label}: room ${a.id} breaches outer SE wall`);

    for (let j = i + 1; j < fplan.rooms.length; j += 1) {
      const b = fplan.rooms[j];
      const overlapX = a.tx < b.tx + b.tw && b.tx < a.tx + a.tw;
      const overlapY = a.ty < b.ty + b.th && b.ty < a.ty + a.th;
      assert.equal(overlapX && overlapY, false, `${label}: rooms ${a.id} and ${b.id} overlap!`);
    }
  }
}

test('office-layout: 2240x1472 single-level Cyber-Penthouse invariants, multi-floor pagination & full reachability across 3/4/5/6-stage blueprints', () => {
  assert.equal(TILE_SIZE, 32);
  assert.equal(NAV_CELL, 4);
  assert.equal(MAX_SEATS_PER_FLOOR, 16);
  assert.equal(MAX_PROJECTS_PER_FLOOR, 16);
  assert.equal(buildOfficeLayout, computeOfficeFloorplan);
  assert.deepEqual(TILE_KIND, {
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

  const blueprints = [
    BUILTIN_BLUEPRINTS['software-factory'],
    BUILTIN_BLUEPRINTS['content-studio'],
    BUILTIN_BLUEPRINTS['ops-desk'],
    CUSTOM_6_STAGE_BLUEPRINT,
  ];
  const projectCounts = [0, 1, 3, 5, 8, 12, 15, 18];

  for (const bp of blueprints) {
    for (const count of projectCounts) {
      const label = `${bp.id}[p=${count}]`;
      const projects = makeProjects(count);
      const fplan = computeOfficeFloorplan(bp, projects, { floorIndex: 0 });

      assert.equal(fplan.tileSize, TILE_SIZE);
      assert.equal(fplan.cols, 70, `${label}: penthouse width must equal 70 cols`);
      assert.equal(fplan.rows, 46, `${label}: penthouse height must equal 46 rows`);
      assert.equal(fplan.worldW, 2240, `${label}: worldW must equal 2240px`);
      assert.equal(fplan.worldH, 1472, `${label}: worldH must equal 1472px`);
      assert.equal(fplan.navCols, 560);
      assert.equal(fplan.navRows, 368);
      assert.equal(fplan.blueprintId, bp.id);
      assert.deepEqual(fplan.stageKeys, bp.stages.map((s) => s.key));
      assert.equal(fplan.maxProjectsPerFloor, 16);
      assert.equal(fplan.allProjectCount, count);
      assert.equal(fplan.floorIndex, 0);
      const perProjCount = bp.stages.filter((s) => s.staffing === 'per_project').length;
      const expectedPaginationTotal = perProjCount > 1 ? perProjCount * count : count;
      assert.equal(fplan.totalFloors, Math.max(1, Math.ceil(expectedPaginationTotal / 16)));
      assert.deepEqual(fplan.signboardRect, { x: 768, y: 16, w: 448, h: 52 });
      assert.deepEqual(fplan.loungeTvRect, { x: 1590, y: 658, w: 256, h: 144 });
      assert.ok(fplan.elevatorStation && fplan.elevatorStation.id === 'elevator_1');
      assert.equal(fplan.elevatorStation.wx, 256);
      assert.equal(fplan.elevatorStation.wy, 624);

      // 1. Zero room tile overlaps across every blueprint and density (4x3 & 5x3)!
      assertZeroRoomOverlaps(fplan, label);

      // 2. Single-level Frameless Glass Boss Executive Suite opening straight onto concourse
      const boss = fplan.roomsById.boss;
      const lounge = fplan.roomsById.lounge;
      assert.ok(boss && boss.kind === 'boss' && boss.floor === 1, `${label}: missing 1F Boss Suite`);
      assert.ok(lounge && lounge.kind === 'lounge' && lounge.floor === 1, `${label}: missing Open Break Lounge`);
      assert.equal(fplan.bossSpawnTile.wx, 876);
      assert.equal(fplan.bossSpawnTile.wy, 518);
      assert.equal(canStandAtWorldPos(fplan, 876, 518, 7), true, `${label}: Boss spawn (876, 518) must be walkable`);
      const bossDesk = getStationById(fplan, 'boss_desk');
      assert.ok(bossDesk && bossDesk.seatPoint.wx === 902 && bossDesk.seatPoint.wy === 396);

      // 3. Open Break Lounge + Outdoor Night Skyline Balcony stations (all 5 activities!)
      const activities = new Set(fplan.loungeSpots.map((s) => s.activity));
      for (const act of ['coffee', 'tv', 'nap', 'watercooler', 'smoke']) {
        assert.ok(activities.has(act), `${label}: missing lounge/balcony activity ${act}`);
      }
      assert.ok(lounge.balcony && lounge.balcony.boothInteriorTile);
      assert.equal(
        fplan.grid[lounge.balcony.boothInteriorTile.ty][lounge.balcony.boothInteriorTile.tx],
        TILE_KIND.BALCONY_FLOOR,
      );
      const smokeSpot = fplan.loungeSpots.find((s) => s.id === 'lounge_smoke_1');
      assert.ok(smokeSpot && smokeSpot.seatPoint.wx === 1876 && smokeSpot.seatPoint.wy === 396);
      assert.equal(fplan.grid[smokeSpot.ty][smokeSpot.tx], TILE_KIND.BALCONY_FLOOR);

      // 4. Open-Plan Project Pods count capped cleanly at 16 per floor (4 rows x 4 desks = 2 back-to-back islands)
      const perProjStages = bp.stages.filter((s) => s.staffing === 'per_project');
      const projRooms = fplan.rooms.filter((r) => r.kind === 'project');
      assert.equal(projRooms.length, Math.min(16, perProjStages.length * count), `${label}: floor 0 pod count mismatch`);

      // 5. EVERY room's tray, seat entryPoint, balcony, elevator, and mailroom MUST be 4px-A* reachable from Boss!
      const start = { x: fplan.bossSpawnTile.wx, y: fplan.bossSpawnTile.wy };
      assert.ok(findWorldPath(fplan, start, { x: fplan.elevatorStation.wx, y: fplan.elevatorStation.wy }).length > 0, `${label}: boss->elevator`);
      assert.ok(findWorldPath(fplan, start, { x: fplan.mailroomTile.wx, y: fplan.mailroomTile.wy }).length > 0, `${label}: boss->mailroom`);
      for (const spot of fplan.loungeSpots) {
        const ep = spot.entryPoint || spot;
        assert.ok(findWorldPath(fplan, start, { x: ep.wx, y: ep.wy }).length > 0, `${label}: boss->${spot.id}`);
      }
      for (const room of fplan.rooms) {
        if (room.trayTile) {
          assertValidPath(fplan, fplan.bossSpawnTile, room.trayTile, `${label}:boss->${room.id}:tray`);
        }
        for (const seat of room.seats) {
          const ep = seat.entryPoint || seat;
          assert.equal(canStandAtWorldPos(fplan, ep.wx, ep.wy, 6.5), true, `${label}: ${seat.id} entry walkable`);
          const p = findWorldPath(fplan, start, { x: ep.wx, y: ep.wy });
          assert.ok(p.length > 0, `${label}: boss->${seat.id}`);
        }
      }
    }
  }

  // Multi-floor Scenic Elevator pagination on 18 projects: F1 = 16 desks (4x4), F2 = 2 occupied + 6 empty = 8 desks (2 rows), clamping works!
  const projects18 = makeProjects(18);
  const fpF1 = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], projects18, { floorIndex: 0 });
  const fpF2 = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], projects18, { floorIndex: 1 });
  const fpClamped = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], projects18, { floorIndex: 99 });
  assert.equal(fpF1.totalFloors, 2);
  assert.equal(fpF1.floorIndex, 0);
  assert.equal(fpF1.projectPods.length, 16);
  assert.equal(fpF1.dioramaMeta.projectCols, 4);
  assert.equal(fpF2.totalFloors, 2);
  assert.equal(fpF2.floorIndex, 1);
  assert.equal(fpF2.projectPods.length, 8);
  assert.deepEqual(
    fpF2.projectPods.filter((p) => !p.empty).map((p) => p.projectId),
    ['proj_17', 'proj_18'],
  );
  assert.equal(fpClamped.floorIndex, 1);
  assertZeroRoomOverlaps(fpF1, '18proj-F1');
  assertZeroRoomOverlaps(fpF2, '18proj-F2');

  // Null/invalid blueprint gracefully falls back without crashing.
  const fallbackFp = computeOfficeFloorplan(null, []);
  assert.ok(fallbackFp.roomsById.boss && fallbackFp.roomsById.lounge);
  assertZeroRoomOverlaps(fallbackFp, 'null-fallback');
});

test('office-layout: multi-worker project rooms scale up to 4 unobstructed seats & lookup helpers work', () => {
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const fplan = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], projects, {
    workerCountsByProject: { alpha: 1, beta: 2, gamma: 3, delta: 4, epsilon: 9 },
  });

  const rAlpha = getRoomForTask(fplan, 'dev', 'alpha');
  const rBeta = getRoomForTask(fplan, 'dev', 'beta');
  const rGamma = getRoomForTask(fplan, 'dev', 'gamma');
  const rDelta = getRoomForTask(fplan, 'dev', 'delta');
  const rEpsilon = getRoomForTask(fplan, 'dev', 'epsilon');

  assert.equal(rAlpha.seats.length, 1);
  assert.equal(rBeta.seats.length, 2);
  assert.equal(rGamma.seats.length, 3);
  assert.equal(rDelta.seats.length, 4);
  assert.equal(rEpsilon.seats.length, 4); // capped cleanly at 4

  for (const room of [rAlpha, rBeta, rGamma, rDelta, rEpsilon]) {
    const seen = new Set([`${room.trayTile.tx},${room.trayTile.ty}`]);
    for (const seat of room.seats) {
      const k = `${seat.tx},${seat.ty}`;
      assert.equal(seen.has(k), false, `duplicate seat/tray tile in ${room.id}`);
      seen.add(k);
      assertValidPath(fplan, fplan.bossSpawnTile, seat, `multiworker:${seat.id}`);
    }
    assertValidPath(fplan, fplan.bossSpawnTile, room.trayTile, `multiworker:${room.id}:tray`);
  }

  // Helper lookups: dept, shared test alias, terminal, boss, lounge, unknown, and world-position hit test.
  assert.equal(getRoomForTask(fplan, 'spec', 'alpha').id, 'dept:spec');
  assert.equal(getRoomForTask(fplan, 'test', 'alpha').id, 'project:dev:alpha');
  assert.equal(getRoomForTask(fplan, 'test').id, 'dept:review');
  assert.equal(getRoomForTask(fplan, 'done', 'alpha').id, 'dept:done');
  assert.equal(getRoomForTask(fplan, 'boss').id, 'boss');
  assert.equal(getRoomForTask(fplan, 'lounge').id, 'lounge');
  assert.equal(getRoomForTask(fplan, 'dev', 'unknown_proj'), null);
  assert.equal(getRoomForTask(fplan, 'nonexistent'), null);

  assert.equal(getRoomAtWorldPos(fplan, fplan.bossSpawnTile.wx, fplan.bossSpawnTile.wy)?.id, 'boss');
  assert.equal(getRoomAtWorldPos(fplan, 1876, 396)?.id, 'lounge'); // Outdoor balcony maps to lounge
  assert.equal(getRoomAtWorldPos(fplan, 876, 624), null); // Terrazzo concourse
  assert.equal(findInteractiveStationAt(fplan, 230, 600)?.id, 'elevator_1');
});

test('office-pathfind: strict wall/glass/desk collision, wall-slide smoothness & corridor-preferring A*', () => {
  const fplan = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], ['alpha', 'beta', 'gamma']);
  const boss = fplan.roomsById.boss;

  // 1. Walkable checks on walls, obstacles, out-of-bounds, and valid floor tiles.
  assert.equal(isWalkableTile(fplan, 0, 0), false);
  assert.equal(isWalkableTile(fplan, -1, 5), false);
  assert.equal(isWalkableTile(fplan, fplan.cols, 5), false);
  assert.equal(isWalkableTile(fplan, boss.desks[0].tx, boss.desks[0].ty), false);
  assert.equal(isWalkableTile(fplan, fplan.bossSpawnTile.tx, fplan.bossSpawnTile.ty), true);

  // 2. findNearestWalkableTile snaps obstacles/walls and returns null when none in radius.
  const snapped = findNearestWalkableTile(fplan, boss.desks[0].tx, boss.desks[0].ty, 3);
  assert.ok(snapped && isWalkableTile(fplan, snapped.tx, snapped.ty));
  assert.equal(findNearestWalkableTile(fplan, -10, -10, 2), null);

  // 3. Cannot walk South through Boss Suite glass floor track (x=720, y=566..580) away from doorway!
  const behindBossGlass = { wx: 720, wy: 548 };
  assert.equal(canStandAtWorldPos(fplan, behindBossGlass.wx, behindBossGlass.wy, 7), true);
  const blockedSouth = moveWithWallSlide(fplan, behindBossGlass.wx, behindBossGlass.wy, 0, 120, 7);
  assert.equal(blockedSouth.blockedY, true);
  assert.equal(canStandAtWorldPos(fplan, blockedSouth.x, blockedSouth.y, 7), true);
  assert.ok(blockedSouth.y < 566, 'player must NOT pass through frameless glass floor track');

  // 4. Diagonal push against frameless glass floor track slides smoothly East toward the open glass double doors!
  const slideEast = moveWithWallSlide(fplan, behindBossGlass.wx, behindBossGlass.wy, 48, 48, 7);
  assert.equal(slideEast.moved, true);
  assert.equal(slideEast.blockedY, true);
  assert.ok(slideEast.x > behindBossGlass.wx + 32, 'expected smooth horizontal wall-slide along glass track');
  assert.equal(canStandAtWorldPos(fplan, slideEast.x, slideEast.y, 7), true);

  // 5. Boss holding S directly from Boss spawn (876, 518) walks STRAIGHT out open glass double doors onto concourse & Open-Plan floor!
  let sx = 876;
  let sy = 518;
  for (let i = 0; i < 60; i += 1) {
    const r = moveWithWallSlide(fplan, sx, sy, 0, 4, 7);
    sx = r.x;
    sy = r.y;
  }
  assert.ok(sy > 700, `Boss must exit straight out Boss Suite doors onto Open-Plan floor, got y=${sy}`);

  // 6. Cannot clip into executive desk or outer slanted window wall!
  assert.equal(canStandAtWorldPos(fplan, 900, 420, 7), false);
  assert.equal(canStandAtWorldPos(fplan, 40, 1000, 7), false);
  assert.equal(canStandAtWorldPos(fplan, 2200, 1000, 7), false);

  // 7. Unreachable wall target returns empty path unless snapToWalkable is enabled.
  assert.deepEqual(findTilePath(fplan, fplan.bossSpawnTile, { tx: 0, ty: 0 }), []);

  // 8. Synthetic open-office shortcut test: A* must prefer CORRIDOR (cost 1.0) over cutting through unrelated ROOM_FLOOR!
  const W = TILE_KIND.WALL;
  const C = TILE_KIND.CORRIDOR;
  const R = TILE_KIND.ROOM_FLOOR;
  const D = TILE_KIND.DOOR;
  const synthGrid = [
    new Uint8Array([W, W, W, W, W, W, W, W, W]),
    new Uint8Array([W, C, D, R, R, R, D, C, W]),
    new Uint8Array([W, C, C, C, C, C, C, C, W]),
    new Uint8Array([W, W, W, W, W, W, W, W, W]),
  ];
  const synthFp = {
    tileSize: TILE_SIZE,
    cols: 9,
    rows: 4,
    worldW: 9 * TILE_SIZE,
    worldH: 4 * TILE_SIZE,
    grid: synthGrid,
    rooms: [{ id: 'unrelated', tx: 2, ty: 0, tw: 5, th: 2 }],
  };
  const prefPath = findTilePath(synthFp, { tx: 1, ty: 1 }, { tx: 7, ty: 1 });
  assert.ok(prefPath.length > 0);
  assert.equal(
    prefPath.some((p) => synthGrid[p.ty][p.tx] === R),
    false,
    'A* must prefer corridor detour over cutting through unrelated ROOM_FLOOR',
  );
});

test('office-avatar: catalogs, determinism, diversity across 10 projects + siblings, Boss overrides & sprite rendering', () => {
  // Catalog size & enum checks aligned with Wave 1A prefs validation & v8 warm studio skin tones.
  assert.equal(SKIN_TONES.length, 5);
  assert.deepEqual([...SKIN_TONES], ['#fce2ce', '#f5cca9', '#e5b085', '#cb8e62', '#a66c48']);
  assert.equal(SKIN_TONES.includes('#6b3e22'), false, 'must exclude muddy pitch-brown skin tone');
  assert.deepEqual(HAIR_STYLES, ['short', 'part', 'ponytail', 'bun', 'curly', 'spiky', 'bob', 'buzz', 'wavy', 'side_swept']);
  assert.equal(HAIR_COLORS.length, 8);
  assert.deepEqual(TOP_STYLES, ['hoodie', 'shirt', 'blazer', 'sweater', 'vest', 'lab_coat']);
  assert.equal(TOP_COLORS.length, 10);
  assert.deepEqual(PANTS_STYLES, ['slacks', 'jeans', 'chinos', 'shorts']);
  assert.equal(PANTS_COLORS.length, 6);
  assert.deepEqual(SHOE_STYLES, ['sneakers', 'dress', 'canvas', 'slippers']);
  assert.equal(SHOE_COLORS.length, 6);
  assert.deepEqual(ACCESSORIES, ['none', 'glasses', 'round_glasses', 'headphones', 'cap', 'beanie', 'tie', 'badge']);
  assert.equal(BOSS_AVATAR_OPTIONS.hairStyles, HAIR_STYLES);

  // Determinism
  const a1 = composeAvatar('project:alpha', { role: 'dev', accentColor: '#2b5ca8' });
  const a2 = composeAvatar('project:alpha', { role: 'dev', accentColor: '#2b5ca8' });
  assert.deepEqual(a1, a2);
  assert.equal(a1.accentColor, '#2b5ca8');

  // Diversity across 10 projects and 4 sibling slots
  const signatures = new Set();
  for (let i = 1; i <= 10; i += 1) {
    const av = composeAvatar(`project:p${i}`, { role: 'dev' });
    signatures.add(`${av.skinTone}|${av.hairStyle}|${av.hairColor}|${av.topStyle}|${av.topColor}|${av.accessory}`);
  }
  assert.ok(signatures.size >= 9, `expected high visual diversity across 10 projects, got ${signatures.size}`);

  const siblingSigs = new Set();
  for (const key of ['project:alpha', 'project:alpha#2', 'project:alpha#3', 'project:alpha#4']) {
    const av = composeAvatar(key, { role: 'dev' });
    siblingSigs.add(`${av.skinTone}|${av.hairStyle}|${av.hairColor}|${av.topColor}|${av.accessory}`);
  }
  assert.equal(siblingSigs.size, 4, 'sibling workers in same project must look distinct');

  // Boss overrides (camelCase + snake_case) & strict validateAvatarPatch sanitization
  const cleaned = validateAvatarPatch({
    skin_tone: '#ECC29E',
    hairStyle: 'spiky',
    hair_color: '#6e472b',
    topStyle: 'hoodie',
    topColor: 'javascript:alert(1)',
    pantsStyle: 'invalid_pants',
    shoe_style: 'sneakers',
    accessory: 'headphones',
    unknownField: 'drop_me',
  });
  assert.deepEqual(cleaned, {
    skinTone: '#ecc29e',
    hairStyle: 'spiky',
    hairColor: '#6e472b',
    topStyle: 'hoodie',
    shoeStyle: 'sneakers',
    accessory: 'headphones',
  });

  const bossAv = composeAvatar('boss:primary', {
    role: 'boss',
    overrides: { hairStyle: 'bun', topColor: '#7c437f', accessory: 'round_glasses' },
  });
  assert.equal(bossAv.role, 'boss');
  assert.equal(bossAv.hairStyle, 'bun');
  assert.equal(bossAv.topColor, '#7c437f');
  assert.equal(bossAv.accessory, 'round_glasses');
  assert.equal(bossAv.topStyle, 'blazer'); // role preset preserved when not overridden

  // All 7 roles compose cleanly with valid catalog styles.
  for (const role of ['boss', 'courier', 'commander', 'qa', 'architect', 'shipper', 'dev']) {
    const rAv = composeAvatar(`role:${role}`, { role });
    assert.equal(rAv.role, role);
    assert.ok(HAIR_STYLES.includes(rAv.hairStyle));
    assert.ok(TOP_STYLES.includes(rAv.topStyle));
    assert.ok(PANTS_STYLES.includes(rAv.pantsStyle));
    assert.ok(SHOE_STYLES.includes(rAv.shoeStyle));
    assert.ok(ACCESSORIES.includes(rAv.accessory));
  }

  // Pure Canvas 2D renderer smoke test across all facings, poses, styles & accessories (Node mock ctx)
  const makeMockCtx = () => {
    const rects = [];
    return {
      fillStyle: '',
      fillRect(x, y, w, h) {
        rects.push({ x, y, w, h, color: this.fillStyle });
      },
      rects,
    };
  };

  const facings = ['down', 'up', 'left', 'right'];
  const poses = ['idle', 'walk', 'sit_type', 'work', 'boss_desk', 'carry_doc', 'carry', 'coffee', 'watercooler', 'mailroom', 'smoke', 'nap', 'tv', 'celebrate', 'alert'];
  for (const facing of facings) {
    for (const pose of poses) {
      const ctx = makeMockCtx();
      drawPaperDollSprite(ctx, 100, 100, bossAv, {
        facing,
        pose,
        frame: 3,
        scale: 1.4,
        docColor: '#c44133',
        bundleCount: 3,
        bundleKind: 'rework',
        isBoss: true,
        screenGlow: pose === 'sit_type' || pose === 'tv' ? '#38bdf8' : null,
        ambientTint: { color: '#f5b041', strength: 0.14 },
      });
      assert.ok(ctx.rects.length >= 15, `expected rich multi-layer draw for ${facing}/${pose}, got ${ctx.rects.length}`);
    }
  }

  // Verify nap pose renders HORIZONTALLY reclining (wider horizontal body span than vertical height!)
  const napCtx = makeMockCtx();
  drawPaperDollSprite(napCtx, 100, 100, composeAvatar('nap:check'), { facing: 'up', pose: 'nap', frame: 4, scale: 1.5 });
  const napMinX = Math.min(...napCtx.rects.map((r) => r.x));
  const napMaxX = Math.max(...napCtx.rects.map((r) => r.x + r.w));
  const napMinY = Math.min(...napCtx.rects.map((r) => r.y));
  const napMaxY = Math.max(...napCtx.rects.map((r) => r.y + r.h));
  assert.ok((napMaxX - napMinX) > (napMaxY - napMinY), `horizontal nap sprite should span wider than tall (${napMaxX - napMinX} vs ${napMaxY - napMinY})`);

  for (const hairStyle of HAIR_STYLES) {
    const ctx = makeMockCtx();
    drawPaperDollSprite(ctx, 50, 50, composeAvatar('h', { overrides: { hairStyle } }), { facing: 'down', pose: 'idle' });
    assert.ok(ctx.rects.length >= 12);
  }
  for (const topStyle of TOP_STYLES) {
    const ctx = makeMockCtx();
    drawPaperDollSprite(ctx, 50, 50, composeAvatar('t', { overrides: { topStyle } }), { facing: 'down', pose: 'idle' });
    assert.ok(ctx.rects.length >= 12);
  }
  for (const accessory of ACCESSORIES) {
    const ctx = makeMockCtx();
    drawPaperDollSprite(ctx, 50, 50, composeAvatar('a', { overrides: { accessory } }), { facing: 'down', pose: 'idle' });
    assert.ok(ctx.rects.length >= 12);
  }

  // HD vector Canvas 2D path test across all 10 hairstyles, 6 tops, 8 accessories, 4 facings & 8 poses (including blink frames)
  const makeVectorSpyCtx = () => {
    let saves = 0;
    let restores = 0;
    let fills = 0;
    let strokes = 0;
    let curves = 0;
    let ellipses = 0;
    let arcs = 0;
    return {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      lineJoin: 'miter',
      lineCap: 'butt',
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      save() { saves += 1; },
      restore() { restores += 1; },
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() { curves += 1; },
      arc() { arcs += 1; },
      ellipse() { ellipses += 1; },
      fill() { fills += 1; },
      stroke() { strokes += 1; },
      fillRect() {},
      get stats() { return { saves, restores, fills, strokes, curves, ellipses, arcs }; },
    };
  };

  for (const facing of facings) {
    for (const pose of poses) {
      for (const frame of [0, 3, 38]) {
        const vctx = makeVectorSpyCtx();
        drawPaperDollSprite(vctx, 100, 100, bossAv, { facing, pose, frame, scale: 1.5, docColor: '#c44133', isBoss: true });
        assert.equal(vctx.stats.saves, vctx.stats.restores, `unbalanced save/restore for ${facing}/${pose}`);
        assert.equal(vctx.imageSmoothingEnabled, true, 'avatar renderer should use smooth anti-aliasing');
        assert.ok(vctx.stats.fills >= 10, `expected smooth cel-shaded fills for ${facing}/${pose}, got ${vctx.stats.fills}`);
        assert.ok(vctx.stats.strokes >= 8, `expected crisp ink outline strokes for ${facing}/${pose}, got ${vctx.stats.strokes}`);
      }
    }
  }

  for (const hairStyle of HAIR_STYLES) {
    for (const facing of facings) {
      const vctx = makeVectorSpyCtx();
      drawPaperDollSprite(vctx, 60, 60, composeAvatar(`vh:${hairStyle}`, { overrides: { hairStyle } }), { facing, pose: 'idle' });
      assert.equal(vctx.stats.saves, vctx.stats.restores);
      assert.ok(vctx.stats.fills >= 10 && vctx.stats.strokes >= 6);
    }
  }
  for (const topStyle of TOP_STYLES) {
    for (const facing of facings) {
      const vctx = makeVectorSpyCtx();
      drawPaperDollSprite(vctx, 60, 60, composeAvatar(`vt:${topStyle}`, { overrides: { topStyle } }), { facing, pose: 'walk', frame: 1 });
      assert.equal(vctx.stats.saves, vctx.stats.restores);
      assert.ok(vctx.stats.fills >= 10 && vctx.stats.strokes >= 6);
    }
  }
  for (const accessory of ACCESSORIES) {
    for (const facing of facings) {
      const vctx = makeVectorSpyCtx();
      drawPaperDollSprite(vctx, 60, 60, composeAvatar(`va:${accessory}`, { overrides: { accessory } }), { facing, pose: 'idle' });
      assert.equal(vctx.stats.saves, vctx.stats.restores);
      assert.ok(vctx.stats.fills >= 10 && vctx.stats.strokes >= 6);
    }
  }
});

test('office-camera: zoom bounds, cursor-anchored zoom, coordinate round-trip, fitWorld, focusRoom & minimap math', () => {
  assert.deepEqual(CAMERA_LIMITS, { minZoom: 0.38, maxZoom: 2.0, defaultZoom: 0.92 });

  const cam = createCameraState({
    worldW: 1728,
    worldH: 1280,
    viewW: 800,
    viewH: 600,
    x: 864,
    y: 640,
    zoom: 1.0,
    followBoss: true,
  });

  // 1. worldToScreen <-> screenToWorld exact round-trip.
  for (const pt of [
    { x: 0, y: 0 },
    { x: 864, y: 640 },
    { x: 1420.5, y: 312.25 },
  ]) {
    const sc = worldToScreen(cam, pt.x, pt.y);
    const back = screenToWorld(cam, sc.x, sc.y);
    assert.ok(Math.abs(back.x - pt.x) < 1e-6);
    assert.ok(Math.abs(back.y - pt.y) < 1e-6);
  }

  // 2. Cursor-anchored zoom preserves world point directly under cursor!
  const cursorX = 560;
  const cursorY = 410;
  const worldBefore = screenToWorld(cam, cursorX, cursorY);
  zoomCameraAt(cam, 1.75, cursorX, cursorY);
  stepCamera(cam, null, 1); // settle immediately without followTarget
  const worldAfterIn = screenToWorld(cam, cursorX, cursorY);
  assert.ok(Math.abs(worldAfterIn.x - worldBefore.x) < 1e-5, 'zoom-in cursor anchor drifted in X');
  assert.ok(Math.abs(worldAfterIn.y - worldBefore.y) < 1e-5, 'zoom-in cursor anchor drifted in Y');

  // Zoom back out across two rapid consecutive wheel ticks before stepCamera.
  zoomCameraAt(cam, 1.4, cursorX, cursorY);
  zoomCameraAt(cam, 1.1, cursorX, cursorY);
  stepCamera(cam, null, 1);
  const worldAfterOut = screenToWorld(cam, cursorX, cursorY);
  assert.ok(Math.abs(worldAfterOut.x - worldBefore.x) < 1e-5, 'zoom-out cursor anchor drifted in X');
  assert.ok(Math.abs(worldAfterOut.y - worldBefore.y) < 1e-5, 'zoom-out cursor anchor drifted in Y');

  // 3. Zoom bounds strictly enforced at [minZoom, maxZoom].
  zoomCameraAt(cam, 9.5, 400, 300);
  assert.equal(cam.targetZoom, CAMERA_LIMITS.maxZoom);
  zoomCameraAt(cam, 0.05, 400, 300);
  assert.equal(cam.targetZoom, CAMERA_LIMITS.minZoom);

  // When zoomed out wider than world, clampCameraTarget centers camera on world middle.
  const wideCam = createCameraState({ worldW: 1000, worldH: 700, viewW: 1200, viewH: 900, zoom: 0.5 });
  clampCameraTarget(wideCam);
  assert.equal(wideCam.targetX, 500);
  assert.equal(wideCam.targetY, 350);

  // 4. panCameraBy disables followBoss and shifts target in world coordinates.
  const panCam = createCameraState({ worldW: 2000, worldH: 1500, viewW: 800, viewH: 600, x: 1000, y: 750, zoom: 1.0, followBoss: true });
  panCameraBy(panCam, 120, -80);
  assert.equal(panCam.followBoss, false);
  assert.equal(panCam.targetX, 880);
  assert.equal(panCam.targetY, 830);

  // 5. stepCamera smoothly follows target when followBoss=true and ignores when false.
  panCam.followBoss = true;
  stepCamera(panCam, { x: 1200, y: 900 }, 0.5);
  assert.equal(panCam.targetX, 1200);
  assert.equal(panCam.x, 1100);
  assert.equal(panCam.y, 825);

  // 6. fitWorldCamera frames full building cleanly.
  const fit = fitWorldCamera(panCam, 0.94);
  assert.equal(panCam.followBoss, false);
  assert.equal(fit.x, 1000);
  assert.equal(fit.y, 750);
  assert.ok(fit.zoom >= CAMERA_LIMITS.minZoom && fit.zoom <= CAMERA_LIMITS.maxZoom);
  // At 2000x1500 in 800x600 with padding 0.94, rawZoom = 0.376 -> clamped to 0.45.
  assert.equal(fit.zoom, CAMERA_LIMITS.minZoom);

  const fitDesktop = createCameraState({ worldW: 2240, worldH: 1472, viewW: 1440, viewH: 900 });
  const deskRes = fitWorldCamera(fitDesktop, 0.96);
  assert.ok(Math.abs(deskRes.zoom - Math.min((1440 * 0.96) / 2240, (900 * 0.96) / 1472)) < 1e-6);

  // 7. focusRoomCamera targets room center & optional zoom.
  focusRoomCamera(fitDesktop, { wx: 200, wy: 300, w: 256, h: 256 }, 1.4);
  assert.equal(fitDesktop.followBoss, false);
  assert.equal(fitDesktop.targetZoom, 1.4);
  stepCamera(fitDesktop, null, 1);
  assert.ok(fitDesktop.x > 0 && fitDesktop.y > 0);

  // 8. Minimap conversions & viewport rect across varied aspect ratios.
  const mmCam = createCameraState({ worldW: 1728, worldH: 1152, viewW: 864, viewH: 576, x: 864, y: 576, zoom: 1.0 });
  const rect = getMinimapViewportRect(mmCam, 240, 180);
  assert.ok(rect.w > 0 && rect.h > 0);
  assert.ok(rect.x >= rect.offsetX - 1e-6 && rect.y >= rect.offsetY - 1e-6);
  // Viewport covers exactly half width and half height of world at zoom=1.0!
  assert.ok(Math.abs(rect.w - rect.worldRectW * 0.5) < 1e-6);
  assert.ok(Math.abs(rect.h - rect.worldRectH * 0.5) < 1e-6);

  const worldSample = { x: 1200, y: 800 };
  const mmPt = worldToMinimap(mmCam, worldSample.x, worldSample.y, 240, 180);
  const mmBack = minimapPointToWorld(mmCam, mmPt.x, mmPt.y, 240, 180);
  assert.ok(Math.abs(mmBack.x - worldSample.x) < 1e-6);
  assert.ok(Math.abs(mmBack.y - worldSample.y) < 1e-6);
});

test('office-core v2 Wave A: frameless glass behind-walk, exact 4px walkmask, 15-pod Open-Plan floor, unified 128x136 special walks & 4-phase stride', () => {
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  assert.equal(NAV_CELL, 4);

  const hitAnyPoly = (fplan, px, py) => {
    for (const c of fplan.polyColliders) {
      if (px < c.minX || px > c.maxX || py < c.minY || py > c.maxY) continue;
      if (pointInPolygon(px, py, c.pts)) return c.id;
    }
    return null;
  };

  for (const projCount of [5, 15]) {
    const fplan = computeOfficeFloorplan(bp, makeProjects(projCount));
    assert.equal(fplan.navCell, 4);
    assert.equal(fplan.navCols, 560);
    assert.equal(fplan.navRows, 368);
    assert.ok(fplan.navGrid instanceof Uint8Array && fplan.navGrid.length === fplan.navCols * fplan.navRows);
    assert.ok(Array.isArray(fplan.polyColliders) && fplan.polyColliders.length >= 28);
    assert.equal(fplan.colliders.length, fplan.polyColliders.length);

    // 1. Frameless glass behind-walkability in ALL 4 top glass suites & behind SRE north glass wall!
    for (const [name, px, py] of [
      ['behind_war_glass', 310, 544],
      ['behind_boss_glass', 720, 544],
      ['behind_review_glass', 1220, 544],
      ['behind_balcony_glass', 1836, 544],
      ['behind_sre_glass', 1740, 1140],
      // W1: lounge lanes run SOUTH of the cream back wall; the concourse BEHIND the TV monolith is the balcony route
      ['lounge_west_lane', 1488, 840],
      ['lounge_east_lane', 1912, 840],
      ['concourse_behind_tv_left', 1600, 604],
      ['concourse_behind_tv_mid', 1718, 604],
      ['concourse_behind_tv_right', 1836, 604],
    ]) {
      assert.equal(canStandAtWorldPos(fplan, px, py, 7), true, `p=${projCount}: ${name} (${px},${py}) must be walkable`);
    }

    // 2. Thin glass floor tracks, furniture, planters & outer slanted window walls are strictly SOLID!
    const solidProbes = [
      ['outer_left_window', 40, 1000],
      ['outer_right_window', 2200, 1000],
      ['left_planter_top', 200, 940],
      ['left_planter_bot', 162, 1100],
      ['top_glass_boss_track', 720, 572],
      ['top_glass_war_track', 300, 572],
      ['top_glass_rev_track', 1220, 572],
      ['sre_glass_north_track', 1740, 1192],
      ['boss_desk', 900, 420],
      ['war_table', 445, 420],
      ['review_table', 1350, 430],
      ['espresso_bar', 1350, 900],
      ['tv_monolith', 1718, 730],
      // W1: cream lounge back wall (y=696..816) is solid, and so is the TV front buffer down to y=902
      ['lounge_back_wall_west', 1488, 760],
      ['lounge_back_wall_east', 1912, 760],
      ['tv_front_buffer', 1718, 860],
      ['coffee_table', 1740, 892],
      ['charcoal_sofa', 1750, 980],
      ['nap_daybed', 2002, 836],
      ['mailroom_desk', 2080, 1000],
      ['sre_console', 1550, 1210],
      ['sre_racks', 2080, 1250],
    ];
    for (const [name, px, py] of solidProbes) {
      assert.equal(canStandAtWorldPos(fplan, px, py, 6), false, `p=${projCount}: MUST reject ${name} at (${px},${py})`);
    }

    // 3. Boss Suite spawn -> EVERY room, pod, balcony, elevator, lounge & SRE with ZERO polygon collider hits!
    if (projCount === 15) {
      // Verify Back-to-Back 4-Desk Workbench Islands (Row-Unit Expansion: 15 projects -> 16 desks, 15 occupied + 1 empty!)
      assert.equal(fplan.projectPods.length, 16);
      assert.equal(fplan.projectPods.filter((p) => !p.empty).length, 15);
      assert.equal(fplan.projectPods.filter((p) => p.empty).length, 1);
      assert.equal(fplan.projectPods.filter((p) => p.podStyle === 'pod_window_left').length, 0, 'far-left slanted window desks must be removed');
      assert.equal(fplan.projectPods.filter((p) => p.facing === 'down' && p.podStyle === 'pod_desk_south' && p.hasFg === true).length, 8);
      assert.equal(fplan.projectPods.filter((p) => p.facing === 'up' && p.podStyle === 'pod_desk_north' && p.hasFg === false).length, 8);
      for (const pod of fplan.projectPods) {
        assert.ok(pod.podRect.x >= 290, `pod ${pod.slotId} must stay clear of left planters (x >= 290)`);
        if (pod.facing === 'down') {
          assert.equal(pod.fgProp, 'pod_desk_south_fg');
          assert.equal(pod.fgSortY, pod.podRect.y + 84);
          assert.ok(pod.seatPoint.wy < pod.fgSortY, 'south-facing seated character must sort strictly BEFORE pod_desk_south_fg');
          assert.deepEqual([pod.podRect.w, pod.podRect.h], [184, 100], 'south desk draws 1:1 at its native 184x100');
        } else {
          assert.deepEqual([pod.podRect.w, pod.podRect.h], [184, 130], 'north desk draws 1:1 at its native 184x130');
        }
      }
      // Verify Row-Unit Expansion on a 6-project floor -> 2 complete 4-desk rows (8 desks: 6 occupied + 2 empty!)
      const fp6 = computeOfficeFloorplan(bp, makeProjects(6), { floorIndex: 0 });
      assert.equal(fp6.projectPods.length, 8, '6-project floor must render 2 complete 4-desk rows (8 desks)');
      assert.equal(fp6.projectPods.filter((p) => !p.empty).length, 6);
      assert.equal(fp6.projectPods.filter((p) => p.empty).length, 2);
      assert.deepEqual(
        fp6.projectPods.slice(0, 4).map((p) => p.podRect.x),
        [290, 484, 678, 872],
        'Row 0 desks must align cleanly at colXs = [290, 484, 678, 872]',
      );

      // Verify parallel multi-worker seat expansion: project with 3 parallel workers gets 3 adjacent real desk seats!
      const fpParallel = computeOfficeFloorplan(bp, makeProjects(3), {
        floorIndex: 0,
        workerCountsByProject: { proj_01: 3 },
      });
      const p1Room = fpParallel.roomsById['project:dev:proj_01'];
      assert.ok(p1Room);
      assert.equal(p1Room.seats.length, 3, 'proj_01 with 3 parallel workers must claim 3 real desk seats');
      assert.equal(p1Room.extraPodRects.length, 2, 'proj_01 overflow parallel seats must expose hit rects');
      const p1Pods = fpParallel.projectPods.filter((p) => p.projectId === 'proj_01');
      assert.equal(p1Pods.length, 3);
      assert.equal(p1Pods.filter((p) => p.isPrimary).length, 1);
      assert.equal(p1Pods.filter((p) => !p.isPrimary).length, 2);
      assert.equal(fpParallel.projectPods.length, 8, '5 total occupied seats -> 2 complete 4-desk rows (3 empty seats)');
      assert.equal(fpParallel.projectPods.filter((p) => p.empty).length, 3);
    }
    const start = { x: fplan.bossSpawnTile.wx, y: fplan.bossSpawnTile.wy };
    const destinations = [
      ['elevator', fplan.elevatorStation.wx, fplan.elevatorStation.wy],
      ['mailroom', fplan.mailroomTile.wx, fplan.mailroomTile.wy],
      ['behind_sre_glass', 1740, 1140],
      ...fplan.loungeSpots.map((s) => [s.id, s.entryPoint.wx, s.entryPoint.wy]),
    ];
    for (const room of fplan.rooms) {
      if (room.trayTile) destinations.push([`${room.id}:tray`, room.trayTile.wx, room.trayTile.wy]);
      for (const seat of room.seats) {
        const ep = seat.entryPoint || seat;
        destinations.push([seat.id, ep.wx, ep.wy]);
      }
    }
    for (const [label, tx, ty] of destinations) {
      assert.equal(canStandAtWorldPos(fplan, tx, ty, 6.5), true, `p=${projCount} ${label} entry must be walkable`);
      const path = findWorldPath(fplan, start, { x: tx, y: ty });
      if (Math.hypot(tx - start.x, ty - start.y) > 4) {
        assert.ok(path.length > 0, `p=${projCount} ${label} must be reachable from Boss spawn`);
      }
      let pr = start;
      for (const wp of path) {
        for (let k = 1; k <= 8; k += 1) {
          const ix = pr.x + (wp.x - pr.x) * (k / 8);
          const iy = pr.y + (wp.y - pr.y) * (k / 8);
          const hitId = hitAnyPoly(fplan, ix, iy);
          assert.equal(hitId, null, `p=${projCount} ${label} path clipped polygon ${hitId} at (${ix.toFixed(1)},${iy.toFixed(1)})`);
        }
        pr = wp;
      }
    }
  }

  // 4. Verify all 54 base sprites + 45 unified 128x136 Special Character walk frames (0px scale jump!) + 20 work/coffee special frames!
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const spritesDir = resolve(OFFICE_DIR, '../assets/office/sprites');
  assert.equal(SPRITE_POSE_NAMES.length, 35, '27 staff sheets + 8 Default Boss stand / walk sheets');
  assert.equal(Object.keys(OFFICE_SPRITE_MANIFEST).length, 35);
  for (const name of SPRITE_POSE_NAMES) {
    for (const fname of [`${name}.png`, `${name}_z.png`]) {
      const fpath = resolve(spritesDir, fname);
      assert.equal(existsSync(fpath), true, `missing chibi sprite ${fpath}`);
      assert.equal(readFileSync(fpath).subarray(0, 8).equals(PNG_SIG), true, `invalid PNG header ${fpath}`);
    }
  }
  assert.deepEqual([...VALID_CHARACTER_IDS], [
    'cloud', 'tifa', 'mj', 'heisenberg', 'saul', 'kurisu', 'kyouma',
    'gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji',
    'bikini_fish',
  ]);
  assert.equal(SPECIAL_CHARACTERS.length, 17);
  assert.equal(SPECIAL_SPRITE_POSES.length, 13);
  const unifiedWalkPoses = ['down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b', 'right_idle', 'right_walk_a', 'right_walk_b'];
  for (const sp of SPECIAL_CHARACTERS) {
    assert.equal(getSpecialCharacter(sp.id)?.id, sp.id);
    for (const pose of SPECIAL_SPRITE_POSES) {
      const fpath = resolve(spritesDir, 'special', `${sp.id}_${pose}.png`);
      assert.equal(existsSync(fpath), true, `missing special character sprite ${fpath}`);
      const buf = readFileSync(fpath);
      assert.equal(buf.subarray(0, 8).equals(PNG_SIG), true, `invalid PNG header ${fpath}`);
      if (unifiedWalkPoses.includes(pose)) {
        assert.equal(buf.readUInt32BE(16), 128, `${sp.id}_${pose} must be unified 128px wide`);
        assert.equal(buf.readUInt32BE(20), 136, `${sp.id}_${pose} must be unified 136px tall`);
      }
    }
  }
  assert.equal(preloadAvatarSprites().supported, false, 'preloadAvatarSprites is a safe no-op in headless Node');

  // Distance-driven 4-phase stride formula (STRIDE_STEP_PX = 10.5): walk_a -> idle -> walk_b -> idle!
  assert.equal(STRIDE_STEP_PX, 10.5);
  assert.equal(computeWalkStridePhase(0, false), 'idle');
  assert.deepEqual(
    [2, 12, 23, 33].map((d) => computeWalkStridePhase(d, true)),
    ['walk_a', 'idle', 'walk_b', 'idle'],
  );
  const baseWalkAv = composeAvatar('stride:test');
  for (const dir of ['down', 'up', 'right', 'left']) {
    const prefix = dir === 'left' ? 'right' : dir;
    assert.deepEqual(
      [2, 12, 23, 33].map((d) => selectSpritePose(baseWalkAv, { facing: dir, pose: 'walk', walkDistPx: d }).poseName),
      [`${prefix}_walk_a`, `${prefix}_idle`, `${prefix}_walk_b`, `${prefix}_idle`],
    );
    assert.deepEqual(
      [2, 12, 23, 33].map((d) => selectSpecialSpritePose('cloud', { facing: dir, pose: 'walk', walkDistPx: d }).poseKey),
      [`${prefix}_walk_a`, `${prefix}_idle`, `${prefix}_walk_b`, `${prefix}_idle`],
    );
  }

  // Verify pose selection & ~100px world scaling (136 * 0.735 = 99.96px — 1.35x furniture-matched calibration!)
  assert.equal(selectSpritePose(composeAvatar('b', { role: 'boss' }), { facing: 'down', pose: 'boss_desk', isBoss: true }).poseName, 'work_down');
  assert.deepEqual(selectSpritePose(composeAvatar('c', { role: 'courier' }), { facing: 'left', pose: 'carry', carrying: true }), { poseName: 'courier_right', flipX: true, spriteScale: 0.735 });
  assert.deepEqual(selectSpritePose(composeAvatar('c', { role: 'courier' }), { facing: 'left', pose: 'idle', carrying: false }), { poseName: 'right_idle', flipX: true, spriteScale: 0.735 });
  assert.deepEqual(selectSpritePose(composeAvatar('a'), { facing: 'left', pose: 'work' }), { poseName: 'work_right', flipX: true, spriteScale: 0.825 });
  assert.equal(selectSpecialSpritePose('cloud', { facing: 'up', pose: 'smoke' }).poseKey, 'up_idle');
  assert.equal(selectSpecialSpritePose('cloud', { facing: 'down', pose: 'boss_desk' }).poseKey, 'work_down');
  assert.equal(selectSpecialSpritePose('cloud', { facing: 'left', pose: 'nap' }).rotateNap, false);

  // Verify 5-zone luminance-preserving recoloring
  const basePx = new Uint8ClampedArray([
    245, 245, 245, 255,
    214, 214, 214, 255,
    186, 186, 186, 255,
    224, 224, 224, 255,
    118, 118, 118, 255,
    114, 114, 114, 255,
  ]);
  const zonePx = new Uint8ClampedArray([
    0, 0, 0, 255,
    50, 50, 50, 255,
    100, 100, 100, 255,
    150, 150, 150, 255,
    200, 200, 200, 255,
    250, 250, 250, 255,
  ]);
  const recolored = recolorPosePixels(basePx, zonePx, {
    skinTone: '#e0a080',
    hairColor: '#402010',
    topColor: '#2060c0',
    pantsColor: '#304050',
    shoeColor: '#802020',
  });
  assert.deepEqual([...recolored.subarray(0, 4)], [245, 245, 245, 255]);
  assert.deepEqual([...recolored.subarray(4, 8)], [0xe0, 0xa0, 0x80, 255]);
  assert.deepEqual([...recolored.subarray(8, 12)], [0x40, 0x20, 0x10, 255]);
  assert.deepEqual([...recolored.subarray(12, 16)], [0x20, 0x60, 0xc0, 255]);
  assert.deepEqual([...recolored.subarray(16, 20)], [0x30, 0x40, 0x50, 255]);
  assert.deepEqual([...recolored.subarray(20, 24)], [0x80, 0x20, 0x20, 255]);
});

test('office-layout: 6-stage software-factory routes deploy/sre/ship to bottom_right SRE room even with projectId while keeping test & 5-stage legacy intact', () => {
  const bp6 = BUILTIN_BLUEPRINTS['software-factory'];
  const fp6 = computeOfficeFloorplan(bp6, ['alpha', 'beta']);

  const sreRoom6 = fp6.roomsById['dept:done'];
  assert.ok(sreRoom6 && sreRoom6.wing === 'bottom_right');
  assert.equal(fp6.stageRoomAliases.deploy, 'dept:done', '6-stage deploy singleton must alias to bottom_right SRE room');
  assert.equal(fp6.stageRoomAliases.test, 'dept:review', 'test singleton must remain aliased to top_right Review Studio');
  assert.ok(sreRoom6.sharedStageKeys.includes('deploy'));

  // Project-tagged deploy/sre/ship tasks MUST route to SRE Server Room, NOT back to alpha dev pod!
  assert.equal(getRoomForTask(fp6, 'deploy', 'alpha')?.id, 'dept:done');
  assert.equal(getRoomForTask(fp6, 'sre', 'alpha')?.id, 'dept:done');
  assert.equal(getRoomForTask(fp6, 'ship', 'alpha')?.id, 'dept:done');
  assert.equal(getRoomForTask(fp6, 'deploy')?.id, 'dept:done');

  // Non-deploy shared stage "test" preserves project-pod routing when projectId is set
  assert.equal(getRoomForTask(fp6, 'test', 'alpha')?.id, 'project:dev:alpha');
  assert.equal(getRoomForTask(fp6, 'test')?.id, 'dept:review');
  assert.equal(getRoomForTask(fp6, 'dev', 'alpha')?.id, 'project:dev:alpha');

  // PR-D2: canonical 7-stage software-factory seats BOTH dispatch and spec in top_left War Room (never pushing spec to top_right!)
  assert.equal(bp6.stages.length, 7);
  assert.deepEqual(bp6.stages.map((s) => s.key), ['dispatch', 'spec', 'dev', 'test', 'review', 'deploy', 'done']);
  const warRoom7 = fp6.roomsById['dept:spec'];
  const revRoom7 = fp6.roomsById['dept:review'];
  assert.ok(warRoom7 && warRoom7.wing === 'top_left' && warRoom7.hasDualSeats === true);
  assert.ok(revRoom7 && revRoom7.wing === 'top_right' && revRoom7.stageKey === 'review');
  assert.equal(fp6.stageRoomAliases.dispatch, 'dept:spec');
  assert.ok(warRoom7.sharedStageKeys.includes('dispatch'));
  assert.equal(getRoomForTask(fp6, 'dispatch', 'alpha')?.id, 'dept:spec');
  assert.equal(getRoomForTask(fp6, 'triage', 'alpha')?.id, 'dept:spec');
  assert.equal(getRoomForTask(fp6, 'assign', 'alpha')?.id, 'dept:spec');
  assert.equal(getRoomForTask(fp6, 'spec', 'alpha')?.id, 'dept:spec');

  // Distinct visual identities: Chief Dispatcher warm amber (#f59e0b) vs Commander cyan (#38bdf8)
  const dispAv = composeAvatar('dept:dispatcher:dispatch', { role: 'dispatcher' });
  const cmdAv = composeAvatar('dept:commander:spec', { role: 'commander' });
  assert.equal(dispAv.accentColor, '#f59e0b');
  assert.equal(cmdAv.accentColor, '#38bdf8');
  assert.notEqual(dispAv.topColor, cmdAv.topColor);
  assert.notEqual(dispAv.accessory, cmdAv.accessory);

  // Legacy 5-stage software-factory (without explicit deploy stage) still routes cleanly
  const legacy5Bp = {
    id: 'software-factory',
    name: 'Legacy 5-Stage Factory',
    stages: bp6.stages.filter((s) => s.key !== 'deploy'),
  };
  const fp5 = computeOfficeFloorplan(legacy5Bp, ['alpha', 'beta']);
  assert.equal(fp5.stageRoomAliases.test, 'dept:review');
  assert.equal(getRoomForTask(fp5, 'test', 'alpha')?.id, 'project:dev:alpha');
  assert.equal(getRoomForTask(fp5, 'deploy', 'alpha')?.id, 'dept:done');
  assert.equal(getRoomForTask(fp5, 'done', 'alpha')?.id, 'dept:done');

  // Custom 6-stage blueprint with Chinese deploy label also routes to bottom_right terminal room
  const customDeployBp = {
    id: 'custom-ops-flow',
    name: 'Custom Ops Flow',
    stages: [
      { key: 'plan', label: '規劃室', short_label: '規劃', room: 'exec_suite', staffing: 'singleton' },
      { key: 'build', label: '開發線', short_label: '開發', room: 'multi_desk', staffing: 'per_project' },
      { key: 'qa', label: '驗證台', short_label: '驗證', room: 'studio_lab', staffing: 'singleton' },
      { key: 'audit', label: '審查室', short_label: '審查', room: 'review_gallery', staffing: 'singleton' },
      { key: 'ops_rollout', label: '線上部署', short_label: '部署', room: 'studio_lab', staffing: 'singleton' },
      { key: 'release', label: '發版機房', short_label: '發版', room: 'publish_gate', staffing: 'terminal' },
    ],
  };
  const fpCustom = computeOfficeFloorplan(customDeployBp, ['alpha']);
  assert.equal(fpCustom.stageRoomAliases.ops_rollout, 'dept:release');
  assert.equal(getRoomForTask(fpCustom, 'ops_rollout', 'alpha')?.id, 'dept:release');
  assert.equal(getRoomForTask(fpCustom, 'qa', 'alpha')?.id, 'project:build:alpha');
});

test('office-core hygiene: zero innerHTML, zero Unicode So emoji, zero external URLs, zero top-level DOM reads', () => {
  const files = ['office-layout.js', 'office-pathfind.js', 'office-avatar.js', 'office-camera.js'];
  for (const name of files) {
    const src = readFileSync(resolve(OFFICE_DIR, name), 'utf8');
    assert.equal(/\binnerHTML\b/.test(src), false, `${name} must not use innerHTML`);
    assert.equal(/\p{So}/u.test(src), false, `${name} must not contain Unicode So symbols/emoji`);
    assert.equal(/https?:\/\//i.test(src), false, `${name} must not contain external URLs`);
    assert.equal(/\b(?:window|document)\./.test(src), false, `${name} must stay pure without DOM/window reads`);
  }
});
