// Node unit tests for the Office World Studio Nixie Clock side table by the Boss doorway (collider, procedural
// geometric draw pass, live 8-tube pixel numerals, hover / click target, walk-up E action, 0.HHMMSS clock and
// 1.000000 signal calibration) and the Command Room tactical console table (mask rectangle, collider, seats, draw order).
// Run directly: node --test tests/ui/js/test_office_nixie_clock.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  DIVERGENCE_METER_INTERACT_PT,
  DIVERGENCE_METER_RECT,
  WAR_SCREEN_RECT,
  computeOfficeFloorplan,
} from '../../../src/tt/ui/static/office/office-layout.js';
import { canStandAtWorldPos, findWorldPath } from '../../../src/tt/ui/static/office/office-pathfind.js';
import { createCameraState } from '../../../src/tt/ui/static/office/office-camera.js';
import { createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';
import {
  DIORAMA_MASKS,
  OFFICE_ASSET_MANIFEST,
  createOfficeRenderer,
  getDioramaMaskSourceBox,
} from '../../../src/tt/ui/static/office/office-render.js';
import {
  DIVERGENCE_METER_REACH_PX,
  DIVERGENCE_ROLL_MS,
  DIVERGENCE_TARGET,
  E_CARD_ACTIONS,
  formatDivergenceTime,
  isBossNearDivergenceMeter,
  rateDivergence,
  resolveDivergenceRoll,
  resolveOfficeEAction,
  sampleDivergenceReading,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { OFFICE_DIR } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');
const RENDER_SRC = readFileSync(resolve(STATIC_DIR, 'office/office-render.js'), 'utf8');
const CSS_SRC = readFileSync(resolve(STATIC_DIR, 'office/office.css'), 'utf8');
const POPOVERS_SRC = readFileSync(resolve(OFFICE_DIR, 'office-popovers.js'), 'utf8');
const BP = BUILTIN_BLUEPRINTS['software-factory'];
const BOSS_RADIUS = 7;

const pngSize = (rel) => {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  assert.equal(buf.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n', `${rel} is a PNG`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
};
const makeFloorplan = () => computeOfficeFloorplan(BP, ['alpha', 'beta', 'gamma'], { floorIndex: 0 });
const identityCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
const panoramaCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 1404, viewH: 772, x: 1120, y: 736, zoom: 0.5 });

function createSpyCtx() {
  const calls = { drawImage: [], fillRect: [], strokeRect: [], fillText: [], glows: [], ellipses: 0, arcs: [] };
  let seq = 0;
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '10px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    calls,
    save() {},
    restore() {},
    translate() {},
    scale() {},
    fillRect(x, y, w, h) { calls.fillRect.push({ x, y, w, h, fillStyle: this.fillStyle, seq: seq += 1 }); },
    strokeRect(x, y, w, h) { calls.strokeRect.push({ x, y, w, h, strokeStyle: this.strokeStyle }); },
    fillText(text, x, y) { calls.fillText.push({ text: String(text), x, y, font: this.font, fillStyle: this.fillStyle }); },
    drawImage(img, ...args) {
      const [x, y, w, h] = args.length >= 8 ? args.slice(4, 8) : args;
      calls.drawImage.push({ name: img?.name || 'unknown', x, y, w, h, seq: seq += 1 });
    },
    measureText(text) { return { width: String(text).length * 6 }; },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc(cx, cy, r) { calls.arcs.push({ x: cx, y: cy, r }); },
    ellipse() { calls.ellipses += 1; },
    rect() {},
    clip() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    createRadialGradient(cx, cy, r0, cx1, cy1, r1) {
      const glow = { x: cx, y: cy, r: r1, stops: [] };
      calls.glows.push(glow);
      return { addColorStop(at, color) { glow.stops.push(color); } };
    },
  };
}

function makeMockAssets(omitProps = []) {
  const out = { diorama: {}, props: {} };
  for (const key of Object.keys(OFFICE_ASSET_MANIFEST.props)) {
    if (omitProps.includes(key)) continue;
    out.props[key] = { complete: true, naturalWidth: 96, naturalHeight: 84, name: `prop:${key}` };
  }
  for (const theme of ['night', 'day']) {
    const masks = {};
    for (const key of Object.keys(OFFICE_ASSET_MANIFEST.diorama[theme].masks)) {
      masks[key] = { complete: true, naturalWidth: 2240, naturalHeight: 1472, name: `mask:${key}:${theme}` };
    }
    out.diorama[theme] = {
      openplan: { complete: true, naturalWidth: 2240, naturalHeight: 1472, name: `openplan:${theme}` },
      masks,
    };
  }
  return out;
}

const bareSimState = () => ({
  floorplan: makeFloorplan(), roomMetrics: {}, tick: 12, agents: [], couriers: [], particles: [], isSoftwareFactory: true,
});

function renderFrame(ui = {}, { cam = identityCam(), state = bareSimState(), assets = makeMockAssets() } = {}) {
  const renderer = createOfficeRenderer({ assets });
  const ctx = createSpyCtx();
  renderer.renderWorld(ctx, cam.viewW, cam.viewH, state, cam, { theme: 'dark', ...ui });
  return { ctx, frame: renderer.getFrameTelemetry(), renderer, state, cam };
}

// ---------------------------------------------------------------- A. Side table + Nixie clock

test('nixie clock table: fixed rect by the Boss doorway, furniture collider under tabletop, doorway left clear', () => {
  assert.deepEqual({ ...DIVERGENCE_METER_RECT }, { x: 982, y: 540, w: 96, h: 84, sortY: 618 });
  assert.deepEqual({ ...DIVERGENCE_METER_INTERACT_PT }, { wx: 1030, wy: 636 });
  const fplan = makeFloorplan();
  assert.deepEqual(fplan.divergenceMeterRect, { ...DIVERGENCE_METER_RECT });
  const can = (x, y) => canStandAtWorldPos(fplan, x, y, BOSS_RADIUS);

  for (const [x, y] of [[990, 584], [1030, 600], [1070, 616], [1030, 584]]) assert.equal(can(x, y), false, `(${x},${y}) is table`);
  assert.equal(can(DIVERGENCE_METER_INTERACT_PT.wx, DIVERGENCE_METER_INTERACT_PT.wy), true, 'interact point is floor');
  for (const [x, y] of [[970, 604], [1090, 604], [1030, 632], [1030, 700]]) assert.equal(can(x, y), true, `(${x},${y}) stays floor`);

  const boss = fplan.roomsById.boss;
  const door = boss.doorway || boss.door || null;
  for (let x = 880; x <= 936; x += 4) assert.equal(can(x, 574), true, `door sill x=${x}`);
  assert.ok(DIVERGENCE_METER_RECT.x - 940 >= 40, 'at least a Boss-and-a-half between the door edge and the table');
  if (door && Number.isFinite(door.wx)) assert.ok(Math.abs(door.wx - 1030) > 96, 'door centre is away from the table');

  const route = (ax, ay, bx, by) => findWorldPath(fplan, { x: ax, y: ay }, { x: bx, y: by }, { radius: BOSS_RADIUS });
  for (const [ax, ay, bx, by] of [
    [908, 520, 1030, 636], [1030, 636, 908, 520], [700, 640, 1400, 640], [1400, 640, 700, 640], [908, 520, 1200, 700],
  ]) {
    const path = route(ax, ay, bx, by);
    assert.ok(Array.isArray(path) && path.length > 0, `route (${ax},${ay}) -> (${bx},${by}) exists`);
    const end = path[path.length - 1];
    assert.ok(Math.hypot(end.x - bx, end.y - by) <= 8, `route (${ax},${ay}) -> (${bx},${by}) arrives`);
    for (const pt of path) assert.equal(can(pt.x, pt.y), true, `route point (${pt.x},${pt.y}) is standable`);
  }
  const lane = route(700, 640, 1400, 640);
  const laneLen = lane.reduce((sum, pt, i) => sum + (i ? Math.hypot(pt.x - lane[i - 1].x, pt.y - lane[i - 1].y) : Math.hypot(pt.x - 700, pt.y - 640)), 0);
  assert.ok(laneLen < 720, `concourse lane stays direct (${laneLen.toFixed(0)}px for 700px)`);
});

test('nixie clock table: drawn procedurally in day / night themes with zero bundled third-party table PNGs', () => {
  for (const theme of ['day', 'night']) {
    assert.equal(existsSync(resolve(ASSETS_OFFICE_DIR, `props/divergence_table_${theme}.png`)), false);
    assert.equal(`divergence_table_${theme}` in OFFICE_ASSET_MANIFEST.props, false);
  }
  for (const [theme, key] of [['dark', 'nixie_clock_night'], ['light', 'nixie_clock_day']]) {
    const { ctx, frame } = renderFrame({ theme });
    assert.deepEqual(frame.divergenceMeter, {
      key, drawn: true, hovered: false, reading: '', mode: '', x: 982, y: 540, w: 96, h: 84,
    });
    const glass = ctx.calls.drawImage.find((d) => d.name.startsWith('mask:v2_top_glass:'));
    const tableRects = ctx.calls.fillRect.filter((r) => r.x >= 982 && r.x < 1078 && r.y >= 540 && r.y < 624);
    assert.ok(tableRects.length >= 10, `${theme}: procedural side table & 8 tubes drawn`);
    assert.ok(glass && tableRects[0].seq > glass.seq, `${theme}: table draws after the glass wall behind it`);
  }
  const draw = RENDER_SRC.slice(RENDER_SRC.indexOf('function drawDivergenceMeterTable('), RENDER_SRC.indexOf('// Hand-Drawn 2.5D Architectural Automatic Tempered Glass'));
  assert.ok(draw.length > 400);
  assert.doesNotMatch(draw, /\.ellipse\(|\.arc\(|shadowBlur|setInterval|setTimeout|Math\.random/);
  assert.match(RENDER_SRC, /kind: 'divergence_meter', sortY: meterRect\.sortY/);
});

test('nixie clock table: the eight tubes show live 3 x 5 pixel numerals and steady glow under reduced motion', () => {
  const GLYPH_PIXELS = { 0: 12, 1: 8, 2: 11, 3: 11, 4: 9, 5: 11, 6: 12, 7: 7, 8: 13, 9: 12, '.': 1 };
  const numerals = (ctx) => ctx.calls.fillRect.filter((r) => r.w === 1 && r.h === 1 && r.x >= 982 && r.x < 1078 && r.y >= 551 && r.y < 556);
  const lit = renderFrame({ divergenceMeter: { mode: 'worldline', reading: '1.000000', still: false } });
  const px = numerals(lit.ctx);
  assert.equal(px.length, [...'1.000000'].reduce((n, ch) => n + GLYPH_PIXELS[ch], 0), 'pixel count of 1.000000');
  assert.ok(px.every((r) => r.fillStyle === '#ffd9a0'), 'night numerals are warm white');
  assert.equal(lit.frame.divergenceMeter.reading, '1.000000');
  assert.equal(lit.frame.divergenceMeter.mode, 'worldline');
  const columns = [...new Set(px.map((r) => Math.floor((r.x - 982 - 20) / 7.3)))];
  assert.equal(columns.length, 8, 'eight separate tubes are lit');

  const clock = renderFrame({ divergenceMeter: { mode: 'time', reading: '0.235959', still: false } });
  assert.notDeepEqual(numerals(clock.ctx).map((r) => [r.x, r.y]), px.map((r) => [r.x, r.y]));

  for (const reading of ['', '1.00000', 'abc', '12.34567', null]) {
    const off = renderFrame({ divergenceMeter: { mode: 'time', reading, still: false } });
    assert.equal(numerals(off.ctx).length, 0, `no numerals for ${JSON.stringify(reading)}`);
    assert.equal(off.frame.divergenceMeter.reading, '');
  }
  const far = renderFrame({ divergenceMeter: { mode: 'time', reading: '0.123456', still: false } }, { cam: panoramaCam() });
  assert.notEqual(far.frame.tier, 'detail');
  assert.equal(far.ctx.calls.fillRect.filter((r) => r.w === 1 && r.h === 1 && r.fillStyle === '#ffd9a0').length, 0);

  const haloAt = (tick, still) => {
    const state = { ...bareSimState(), tick };
    const { ctx } = renderFrame({ divergenceMeter: { mode: 'time', reading: '0.123456', still } }, { state });
    const halos = ctx.calls.glows.filter((g) => g.x === 1030 && (g.y === 553 || g.y === 565));
    assert.deepEqual(halos.map((g) => g.r), [30, 22], 'two halos, 30px and 22px');
    return halos.map((g) => Number(/([\d.]+)\)$/.exec(g.stops[0])[1]));
  };
  assert.notDeepEqual(haloAt(0, false), haloAt(31, false), 'the glow breathes');
  assert.deepEqual(haloAt(0, true), haloAt(31, true), 'reduced motion: the glow holds still');
  assert.ok(haloAt(31, false).every((a) => a <= 0.26), 'night halo alpha never exceeds 0.26');
});

test('nixie clock table: hovering frames it in warm amber with a tag and hitTestWorld returns divergence_meter', () => {
  const idle = renderFrame({});
  assert.equal(idle.ctx.calls.strokeRect.some((r) => r.strokeStyle === '#ff7418'), false);
  const hot = renderFrame({ hoverDivergenceMeter: true });
  assert.equal(hot.frame.divergenceMeter.hovered, true);
  const frames = hot.ctx.calls.strokeRect.filter((r) => r.strokeStyle === '#ff7418' || r.strokeStyle === '#704126');
  assert.ok(frames.some((r) => r.strokeStyle === '#704126') && frames.some((r) => r.strokeStyle === '#ff7418'));
  const tag = hot.ctx.calls.fillText.find((t) => t.text === '輝光管時鐘');
  assert.ok(tag && tag.fillStyle === '#ffc072' && tag.y < 540, 'tag sits above the table');

  const { renderer, state, cam } = idle;
  const hit = (wx, wy) => renderer.hitTestWorld(state, cam, wx, wy, cam.viewW, cam.viewH);
  for (const [wx, wy] of [[983, 541], [1030, 552], [1030, 600], [1077, 623]]) {
    const h = hit(wx, wy);
    assert.equal(h.kind, 'divergence_meter', `(${wx},${wy}) hits the clock`);
    assert.deepEqual(h.rect, { x: 982, y: 540, w: 96, h: 84 });
  }
  for (const [wx, wy] of [[975, 600], [1085, 600], [1030, 532], [1030, 632], [908, 574]]) {
    assert.notEqual(hit(wx, wy).kind, 'divergence_meter', `(${wx},${wy}) is not the clock`);
  }
});

test('nixie clock: E opens it on concourse within reach, mode 01 shows 0.HHMMSS, mode 02 rates against 1.000000', () => {
  assert.equal(DIVERGENCE_METER_REACH_PX, 115);
  const pt = DIVERGENCE_METER_INTERACT_PT;
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx, y: pt.wy, roomId: null }, pt), true);
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx - 115, y: pt.wy, roomId: null }, pt), true);
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx - 116, y: pt.wy, roomId: null }, pt), false);
  assert.equal(isBossNearDivergenceMeter({ x: 1000, y: 560, roomId: 'boss' }, pt), false);

  assert.deepEqual(resolveOfficeEAction({ nearDivergenceMeter: true, bossNearRoomId: 'boss' }), { type: 'meter', roomId: null });
  assert.equal(resolveOfficeEAction({ nearDivergenceMeter: true, nearBossChair: true }).type, 'sit');
  assert.equal(resolveOfficeEAction({ nearDivergenceMeter: true, nearElevator: true, totalFloors: 2 }).type, 'elevator');
  assert.deepEqual(E_CARD_ACTIONS.meter, { label: '輝光管時鐘 (E)', action: 'card-open-divergence-meter' });

  assert.equal(formatDivergenceTime(new Date(2026, 11, 19, 9, 5, 7)), '0.090507');
  assert.equal(formatDivergenceTime(new Date(2026, 0, 1, 23, 59, 59)), '0.235959');
  assert.equal(formatDivergenceTime(new Date(NaN)), '0.000000');

  assert.equal(DIVERGENCE_TARGET, '1.000000');
  assert.equal(sampleDivergenceReading(() => 0), '0.000000');
  assert.equal(sampleDivergenceReading(() => 0.999999999), '1.999999');
  assert.equal(sampleDivergenceReading(() => 0.5), '1.000000');

  const rng = createSeededRng(1000000);
  for (let i = 0; i < 200; i += 1) {
    const reading = sampleDivergenceReading(rng);
    assert.match(reading, /^[01]\.\d{6}$/);
    const rated = rateDivergence(reading);
    assert.ok(Number.isInteger(rated.score) && rated.score >= 0 && rated.score <= 100);
    assert.equal(rated.score === 100, reading === DIVERGENCE_TARGET);
  }

  assert.deepEqual(
    (({ label, title, score, distance, isTargetMatch }) => ({ label, title, score, distance, isTargetMatch }))(rateDivergence('1.000000')),
    { label: '完全鎖定', title: '基準頻率完全對齊', score: 100, distance: 0, isTargetMatch: true },
  );
  const near = rateDivergence('1.000001');
  assert.deepEqual([near.score, near.label, near.isTargetMatch], [99, '極佳', false]);

  assert.equal(DIVERGENCE_ROLL_MS, 850);
  const seven = () => 0.75;
  assert.equal(resolveDivergenceRoll('1.000000', 0, seven), '7.777777');
  assert.equal(resolveDivergenceRoll('1.000000', 300, seven), '1.777777');
  assert.equal(resolveDivergenceRoll('1.000000', 850, seven), '1.000000');
});

test('nixie clock modal: zero external links, zero fetches, original Studio Nixie branding', () => {
  const modalSrc = POPOVERS_SRC.slice(POPOVERS_SRC.indexOf('// ---------------- Divergence meter (worldline detector) modal'));
  assert.ok(modalSrc.length > 5000 && modalSrc.includes('function paintDivergenceTubes('));
  assert.doesNotMatch(modalSrc, /https?:\/\/|fetch\(|XMLHttpRequest|new Image\(|\.src = |window\.open|location\.(href|assign|replace)|iframe|sendBeacon|WebSocket|EventSource/);
  assert.doesNotMatch(modalSrc, /innerHTML|insertAdjacentHTML|document\.write|setInterval\(|setTimeout\(/);
  for (const text of ['STUDIO // 輝光管時鐘', 'NIXIE CHRONOMETER', 'STUDIO // IN-14 x 8']) {
    assert.ok(POPOVERS_SRC.includes(text), `modal copy: ${text}`);
  }
  assert.match(POPOVERS_SRC, /prefers-reduced-motion: reduce/);

  const block = CSS_SRC.slice(CSS_SRC.indexOf('.of-divergence'), CSS_SRC.indexOf('.of-pop-head'));
  assert.match(block, /\.of-dm-card \{[^}]*background: #070807;[^}]*border: 2px solid #ff7418;[^}]*border-radius: 0;/s);
});

// ---------------------------------------------------------------- B. Command Room console table

test('command room: tactical console mask, collider, seats and draw order line up', () => {
  const mask = DIORAMA_MASKS.find((m) => m.id === 'v2_war_table');
  assert.deepEqual({ ...mask }, { id: 'v2_war_table', x: 352, y: 342, w: 196, h: 154, sortY: 476, fallbackColor: '#2b323d' });
  assert.deepEqual(getDioramaMaskSourceBox(mask), { x: 344, y: 328, w: 216, h: 176 });
  for (const theme of ['day', 'night']) assert.deepEqual(pngSize(`diorama/masks/v2_war_table_${theme}.png`), [216, 176]);

  const fplan = makeFloorplan();
  const can = (x, y) => canStandAtWorldPos(fplan, x, y, BOSS_RADIUS);
  const room = fplan.roomsById['dept:spec'];
  assert.equal(room.hasDualSeats, true);
  assert.deepEqual(room.seats.slice(0, 2).map((s) => [s.seatPoint.wx, s.seatPoint.wy, s.facing]), [[428, 400, 'down'], [504, 400, 'down']]);
  for (const seat of room.seats.slice(0, 2)) assert.ok(seat.seatPoint.wy < mask.sortY);

  for (const [x, y] of [[360, 346], [445, 420], [544, 470], [452, 472]]) assert.equal(can(x, y), false);
  for (const [x, y] of [[332, 400], [576, 400], [450, 484], [450, 500], [562, 440], [342, 440]]) assert.equal(can(x, y), true);

  const state = bareSimState();
  const { ctx } = renderFrame({ theme: 'light' }, { state });
  const draw = ctx.calls.drawImage.filter((d) => d.name === 'mask:v2_war_table:day');
  assert.deepEqual(draw.map((d) => [d.x, d.y, d.w, d.h]), [[352, 342, 196, 154]]);
  assert.ok(WAR_SCREEN_RECT.x >= 344 && WAR_SCREEN_RECT.y < 342);
});
