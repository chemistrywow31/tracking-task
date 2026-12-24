// Node unit tests for the Steins;Gate office slice: two more special characters (kurisu / kyouma) with their
// standing, walking and chair-action sheets, the side table with the divergence meter by the Boss doorway (collider,
// draw pass, live tube digits, hover / click target, walk-up E action, the 0.HHMMSS clock and the world-line reading),
// and the tactical console table of the Command Room (mask rectangle, collider, seats, draw order).
// Run directly: node --test tests/ui/js/test_office_sg_divergence.mjs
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
import { createOfficeSim, createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';
import {
  SPECIAL_CHARACTERS,
  SPECIAL_SPRITE_POSES,
  VALID_CHARACTER_IDS,
  getSpecialCharacter,
  selectSpecialSpritePose,
} from '../../../src/tt/ui/static/office/office-avatar.js';
import {
  CHAIR_ACTION_CHARS,
  CHAIR_ACTION_DIRS,
  CHAIR_ACTION_MANIFEST,
  OFFICE_RIG_SKINS,
  SEAT_EMOTIONS,
} from '../../../src/tt/ui/static/office/office-rig.js';
import {
  DIORAMA_MASKS,
  OFFICE_ASSET_MANIFEST,
  createOfficeRenderer,
  getDioramaMaskSourceBox,
} from '../../../src/tt/ui/static/office/office-render.js';
import {
  DIVERGENCE_METER_REACH_PX,
  DIVERGENCE_ROLL_MS,
  DIVERGENCE_SITE_URL,
  DIVERGENCE_TARGET,
  E_CARD_ACTIONS,
  formatDivergenceTime,
  isBossNearDivergenceMeter,
  rateDivergence,
  resolveDivergenceRoll,
  resolveOfficeEAction,
  sampleDivergenceReading,
} from '../../../src/tt/ui/static/office/office-chrome-defs.js';
import { OFFICE_DIR, readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');
const RENDER_SRC = readFileSync(resolve(STATIC_DIR, 'office/office-render.js'), 'utf8');
const CSS_SRC = readFileSync(resolve(STATIC_DIR, 'office/office.css'), 'utf8');
const OFFICE_PY_SRC = readFileSync(resolve(HERE, '../../../src/tt/ui/office.py'), 'utf8');
const VIEW_SRC = readOfficeViewFamily();
const POPOVERS_SRC = readFileSync(resolve(OFFICE_DIR, 'office-popovers.js'), 'utf8');
const DEFS_SRC = readFileSync(resolve(OFFICE_DIR, 'office-chrome-defs.js'), 'utf8');
const BP = BUILTIN_BLUEPRINTS['software-factory'];
const SG_IDS = ['kurisu', 'kyouma'];
const BOSS_RADIUS = 7;

const pngSize = (rel) => {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  assert.equal(buf.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n', `${rel} is a PNG`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
};
const makeFloorplan = () => computeOfficeFloorplan(BP, ['alpha', 'beta', 'gamma'], { floorIndex: 0 });
const identityCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
const panoramaCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 1404, viewH: 772, x: 1120, y: 736, zoom: 0.5 });

// Canvas spy on an identity camera: world coordinates are the recorded coordinates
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

// One frame of the whole world; returns the spy and the frame telemetry
function renderFrame(ui = {}, { cam = identityCam(), state = bareSimState(), assets = makeMockAssets() } = {}) {
  const renderer = createOfficeRenderer({ assets });
  const ctx = createSpyCtx();
  renderer.renderWorld(ctx, cam.viewW, cam.viewH, state, cam, { theme: 'dark', ...ui });
  return { ctx, frame: renderer.getFrameTelemetry(), renderer, state, cam };
}

// ---------------------------------------------------------------- A. kurisu / kyouma

test('SG characters: kurisu and kyouma are pickable special characters on both sides of the prefs API', () => {
  assert.deepEqual(VALID_CHARACTER_IDS.slice(5, 7), SG_IDS, 'appended after the five earlier characters');
  assert.deepEqual(
    SG_IDS.map((id) => { const c = getSpecialCharacter(id); return [c.label, c.series, c.subtitle]; }),
    [['牧瀨紅莉棲', 'Steins;Gate', 'Makise Kurisu'], ['鳳凰院凶真', 'Steins;Gate', '岡部倫太郎']],
  );
  for (const id of SG_IDS) {
    const c = SPECIAL_CHARACTERS.find((sp) => sp.id === id);
    // The picker card sets <img src> to this path: it has to be a bundled file
    assert.equal(c.preview, `/assets/office/sprites/special/${id}_down_idle.png`);
    assert.equal(existsSync(resolve(STATIC_DIR, c.preview.slice(1))), true, `${id} picker preview is bundled`);
    assert.ok(CHAIR_ACTION_CHARS.includes(id), `${id} has chair actions`);
    assert.ok(OFFICE_RIG_SKINS[id], `${id} has a rig skin`);
  }
  // The server accepts exactly the ids the picker offers, in the same order
  const pyIds = /VALID_CHARACTER_IDS\s*=\s*\(([^)]*)\)/.exec(OFFICE_PY_SRC)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(pyIds, [...VALID_CHARACTER_IDS]);
});

test('SG characters: every standing / walking / seated sheet a pose can select is bundled at the unified size', () => {
  const facings = ['down', 'up', 'left', 'right'];
  const poses = ['idle', 'walk', 'carry_doc', 'sit_type', 'coffee', 'tv', 'nap', 'smoke', 'boss_desk'];
  for (const id of SG_IDS) {
    const selected = new Set();
    for (const facing of facings) {
      for (const pose of poses) {
        for (const step of [0, 1, 2, 3]) {
          const sel = selectSpecialSpritePose(id, { facing, pose, step });
          assert.equal(sel.cid, id);
          assert.ok(SPECIAL_SPRITE_POSES.includes(sel.poseKey), `${id} ${pose}/${facing} selects a known sheet (${sel.poseKey})`);
          selected.add(sel.poseKey);
        }
      }
      // Four-phase stride in every direction; left is the right sheet mirrored
      const stride = [0, 1, 2, 3].map((step) => selectSpecialSpritePose(id, { facing, pose: 'walk', step }));
      const stem = facing === 'left' ? 'right' : facing;
      assert.deepEqual(stride.map((s) => s.poseKey), [`${stem}_walk_a`, `${stem}_idle`, `${stem}_walk_b`, `${stem}_idle`]);
      assert.ok(stride.every((s) => s.flipX === (facing === 'left')), `${id} walk ${facing} mirror flag`);
      assert.equal(selectSpecialSpritePose(id, { facing, pose: 'idle' }).poseKey, `${stem}_idle`);
    }
    assert.equal(selected.size, SPECIAL_SPRITE_POSES.length, `${id}: all 13 sheets are reachable`);
    for (const pose of SPECIAL_SPRITE_POSES) {
      const size = pngSize(`sprites/special/${id}_${pose}.png`);
      if (/^(down|up|right)_(idle|walk_a|walk_b)$/.test(pose)) assert.deepEqual(size, [128, 136], `${id}_${pose} is 128 x 136`);
      else assert.ok(size[0] > 0 && size[1] > 0);
    }
    assert.equal(selectSpecialSpritePose(id, { pose: 'coffee', facing: 'right' }).flipX, true, 'coffee faces the bar either way');
    assert.equal(selectSpecialSpritePose(id, { pose: 'nap' }).verticalNap, true);
    assert.equal(selectSpecialSpritePose(id, { pose: 'boss_desk' }).poseKey, 'work_down');
  }
});

test('SG characters: five seat emotions in both chair directions plus the side-on work sheet are bundled', () => {
  const entries = Object.entries(CHAIR_ACTION_MANIFEST);
  for (const id of SG_IDS) {
    const mine = entries.filter(([key]) => key.startsWith(`chair_actions/${id}_`) || key.startsWith(`${id}_`));
    assert.equal(mine.length, 11, `${id}: 5 emotions x 2 directions + work_left`);
    for (const emotion of SEAT_EMOTIONS) {
      for (const dir of ['down', 'up']) {
        assert.ok(mine.some(([key]) => key.endsWith(`${id}_${emotion}_${dir}`)), `${id} ${emotion} ${dir}`);
      }
    }
    for (const [, url] of mine) {
      assert.match(url, new RegExp(`^/assets/office/sprites/chair_actions/${id}_[a-z_]+\\.png$`));
      const [w, h] = pngSize(url.replace('/assets/office/', ''));
      assert.ok(w >= 48 && w <= 256 && h >= 96 && h <= 256, `${url} is a chair-actor sheet (${w} x ${h})`);
    }
  }
  assert.ok(CHAIR_ACTION_DIRS.includes('down') && CHAIR_ACTION_DIRS.includes('up'));
});

test('SG characters: as the Boss they walk the four directions and the four diagonals without leaving the floor', () => {
  for (const id of SG_IDS) {
    const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(558) });
    sim.syncWorldData({ blueprint: BP, projects: ['alpha'], tasks: [], senseData: null });
    sim.setBossAvatar({ character_id: id });
    assert.equal(sim.state.boss.avatar.characterId, id);
    const fplan = sim.state.floorplan;
    // Out of the chair and down to the open concourse first
    sim.commandBossToWorld(1160, 690);
    for (let i = 0; i < 600 && (sim.state.boss.path.length > 0 || sim.state.boss.inChair); i += 1) sim.step(25);
    assert.ok(Math.hypot(sim.state.boss.x - 1160, sim.state.boss.y - 690) < 12, `${id} reached the concourse`);
    const legs = [
      [{ right: true }, 1, 0, 'right'], [{ left: true }, -1, 0, 'left'], [{ down: true }, 0, 1, 'down'], [{ up: true }, 0, -1, 'up'],
      [{ down: true, right: true }, 1, 1, null], [{ up: true, left: true }, -1, -1, null],
      [{ down: true, left: true }, -1, 1, null], [{ up: true, right: true }, 1, -1, null],
    ];
    for (const [keys, sx, sy, facing] of legs) {
      const from = { x: sim.state.boss.x, y: sim.state.boss.y };
      sim.setBossKeys(keys);
      for (let i = 0; i < 10; i += 1) {
        sim.step(25);
        assert.equal(canStandAtWorldPos(fplan, sim.state.boss.x, sim.state.boss.y, BOSS_RADIUS), true);
      }
      const moving = sim.state.boss.pose;
      sim.setBossKeys({});
      sim.step(25);
      const dx = sim.state.boss.x - from.x;
      const dy = sim.state.boss.y - from.y;
      const label = `${id} ${JSON.stringify(keys)}`;
      assert.equal(moving, 'walk', `${label} is walking`);
      // A straight leg may slide a few pixels along furniture, never turn into a diagonal
      if (sx) assert.ok(dx * sx > 18, `${label} moved on x (${dx.toFixed(1)})`); else assert.ok(Math.abs(dx) < 10, `${label} kept x (${dx.toFixed(1)})`);
      if (sy) assert.ok(dy * sy > 18, `${label} moved on y (${dy.toFixed(1)})`); else assert.ok(Math.abs(dy) < 10, `${label} kept y (${dy.toFixed(1)})`);
      if (facing) assert.equal(sim.state.boss.facing, facing, `${label} faces ${facing}`);
      const sel = selectSpecialSpritePose(id, { facing: sim.state.boss.facing, pose: 'walk', step: 0 });
      assert.match(sel.poseKey, /^(down|up|right)_walk_a$/, `${label} has a walk sheet for its facing`);
    }
  }
});

// ---------------------------------------------------------------- B. Side table + divergence meter

test('divergence table: fixed rect by the Boss doorway, a furniture collider under the tabletop, the doorway left clear', () => {
  assert.deepEqual({ ...DIVERGENCE_METER_RECT }, { x: 982, y: 540, w: 96, h: 84, sortY: 618 });
  assert.deepEqual({ ...DIVERGENCE_METER_INTERACT_PT }, { wx: 1030, wy: 636 });
  const fplan = makeFloorplan();
  assert.deepEqual(fplan.divergenceMeterRect, { ...DIVERGENCE_METER_RECT });
  const can = (x, y) => canStandAtWorldPos(fplan, x, y, BOSS_RADIUS);

  // Nobody walks through the table; the floor in front of it is where the Boss stands to read it
  for (const [x, y] of [[990, 584], [1030, 600], [1070, 616], [1030, 584]]) assert.equal(can(x, y), false, `(${x},${y}) is table`);
  assert.equal(can(DIVERGENCE_METER_INTERACT_PT.wx, DIVERGENCE_METER_INTERACT_PT.wy), true, 'interact point is floor');
  for (const [x, y] of [[970, 604], [1090, 604], [1030, 632], [1030, 700]]) assert.equal(can(x, y), true, `(${x},${y}) stays floor`);

  // The Boss suite door keeps its full width, and the table sits clear of it to the east
  const boss = fplan.roomsById.boss;
  const door = boss.doorway || boss.door || null;
  for (let x = 880; x <= 936; x += 4) assert.equal(can(x, 574), true, `door sill x=${x}`);
  assert.ok(DIVERGENCE_METER_RECT.x - 940 >= 40, 'at least a Boss-and-a-half between the door edge and the table');
  if (door && Number.isFinite(door.wx)) assert.ok(Math.abs(door.wx - 1030) > 96, 'door centre is away from the table');

  // Routes: out of the Boss suite to the reading spot, and along the concourse past the table in both directions
  const route = (ax, ay, bx, by) => findWorldPath(fplan, { x: ax, y: ay }, { x: bx, y: by }, { radius: BOSS_RADIUS });
  const routes = [
    [908, 520, 1030, 636], [1030, 636, 908, 520], [700, 640, 1400, 640], [1400, 640, 700, 640], [908, 520, 1200, 700],
  ];
  for (const [ax, ay, bx, by] of routes) {
    const path = route(ax, ay, bx, by);
    assert.ok(Array.isArray(path) && path.length > 0, `route (${ax},${ay}) -> (${bx},${by}) exists`);
    const end = path[path.length - 1];
    assert.ok(Math.hypot(end.x - bx, end.y - by) <= 8, `route (${ax},${ay}) -> (${bx},${by}) arrives`);
    for (const pt of path) assert.equal(can(pt.x, pt.y), true, `route point (${pt.x},${pt.y}) is standable`);
  }
  // Straight along the concourse is no longer than before: the table stands north of that lane
  const lane = route(700, 640, 1400, 640);
  const laneLen = lane.reduce((sum, pt, i) => sum + (i ? Math.hypot(pt.x - lane[i - 1].x, pt.y - lane[i - 1].y) : Math.hypot(pt.x - 700, pt.y - 640)), 0);
  assert.ok(laneLen < 720, `concourse lane stays direct (${laneLen.toFixed(0)}px for 700px)`);
});

test('divergence table: bundled day / night art at the native 96 x 84 and registered as props', () => {
  for (const theme of ['day', 'night']) {
    assert.deepEqual(pngSize(`props/divergence_table_${theme}.png`), [96, 84]);
    assert.equal(OFFICE_ASSET_MANIFEST.props[`divergence_table_${theme}`], `/assets/office/props/divergence_table_${theme}.png`);
  }
});

test('divergence table: drawn once per frame in the theme of the scene, sorted with the people around it', () => {
  for (const [theme, key] of [['dark', 'divergence_table_night'], ['light', 'divergence_table_day']]) {
    const { ctx, frame } = renderFrame({ theme });
    const draws = ctx.calls.drawImage.filter((d) => d.name.startsWith('prop:divergence_table_'));
    assert.deepEqual(draws.map((d) => [d.name, d.x, d.y, d.w, d.h]), [[`prop:${key}`, 982, 540, 96, 84]], `${theme}: one native-size draw`);
    assert.deepEqual(frame.divergenceMeter, {
      key, drawn: true, hovered: false, reading: '', mode: '', x: 982, y: 540, w: 96, h: 84,
    });
    // Behind the top glass wall it stands in front of, never painted over by the Boss suite masks
    const glass = ctx.calls.drawImage.find((d) => d.name.startsWith('mask:v2_top_glass:'));
    assert.ok(glass && glass.seq < draws[0].seq, `${theme}: table is drawn after the glass wall behind it`);
  }
  const draw = RENDER_SRC.slice(RENDER_SRC.indexOf('function drawDivergenceMeterTable('), RENDER_SRC.indexOf('// Hand-Drawn 2.5D Architectural Automatic Tempered Glass'));
  assert.ok(draw.length > 400);
  assert.doesNotMatch(draw, /\.ellipse\(|\.arc\(|shadowBlur|setInterval|setTimeout|Math\.random/, 'no ellipse, arc, blur shadow, timer or random in the table pass');
  assert.match(RENDER_SRC, /kind: 'divergence_meter', sortY: meterRect\.sortY/);
  // Without the art the pass paints nothing (no placeholder box), and says so
  const missing = renderFrame({}, { assets: makeMockAssets(['divergence_table_night', 'divergence_table_day']) });
  assert.equal(missing.frame.divergenceMeter.drawn, false);
  assert.equal(missing.ctx.calls.glows.some((g) => g.x === 1030 && g.y === 553), false, 'no glow without the table');
});

test('divergence table: the eight tubes show the live reading as 3 x 5 pixel numerals, steady under reduced motion', () => {
  const GLYPH_PIXELS = { 0: 12, 1: 8, 4: 9, 5: 11, 6: 12, 8: 13, 9: 12, '.': 1 };
  const numerals = (ctx) => ctx.calls.fillRect.filter((r) => r.w === 1 && r.h === 1 && r.x >= 982 && r.x < 1078 && r.y >= 551 && r.y < 556);
  const lit = renderFrame({ divergenceMeter: { mode: 'worldline', reading: '1.048596', still: false } });
  const px = numerals(lit.ctx);
  assert.equal(px.length, [...'1.048596'].reduce((n, ch) => n + GLYPH_PIXELS[ch], 0), 'pixel count of 1.048596');
  assert.ok(px.every((r) => r.fillStyle === '#ffd9a0'), 'night numerals are warm white');
  assert.equal(lit.frame.divergenceMeter.reading, '1.048596');
  assert.equal(lit.frame.divergenceMeter.mode, 'worldline');
  // One numeral per tube, left to right, inside the table art
  const columns = [...new Set(px.map((r) => Math.floor((r.x - 982 - 20) / 7.3)))];
  assert.equal(columns.length, 8, 'eight separate tubes are lit');
  // The reading changes the tubes: the time 0.HHMMSS draws other pixels
  const clock = renderFrame({ divergenceMeter: { mode: 'time', reading: '0.235959', still: false } });
  assert.notDeepEqual(numerals(clock.ctx).map((r) => [r.x, r.y]), px.map((r) => [r.x, r.y]));
  // Garbage in: nothing but the painted table
  for (const reading of ['', '1.04859', 'abc', '12.34567', null]) {
    const off = renderFrame({ divergenceMeter: { mode: 'time', reading, still: false } });
    assert.equal(numerals(off.ctx).length, 0, `no numerals for ${JSON.stringify(reading)}`);
    assert.equal(off.frame.divergenceMeter.reading, '');
  }
  // Below the detail tier the numerals would be sub-pixel noise: the painted art stands alone
  const far = renderFrame({ divergenceMeter: { mode: 'time', reading: '0.123456', still: false } }, { cam: panoramaCam() });
  assert.notEqual(far.frame.tier, 'detail');
  assert.equal(far.ctx.calls.fillRect.filter((r) => r.w === 1 && r.h === 1 && r.fillStyle === '#ffd9a0').length, 0);

  // Glow: two small warm halos on the tube row; the breath moves with the tick and stops under reduced motion
  const haloAt = (tick, still) => {
    const state = { ...bareSimState(), tick };
    const { ctx } = renderFrame({ divergenceMeter: { mode: 'time', reading: '0.123456', still } }, { state });
    const halos = ctx.calls.glows.filter((g) => g.x === 1030 && (g.y === 553 || g.y === 565));
    assert.deepEqual(halos.map((g) => g.r), [30, 22], 'two halos, 30px and 22px');
    assert.match(halos[0].stops[0], /^rgba\(255, ?116, ?24, ?0\.\d+\)$/, '#ff7418 halo');
    assert.match(halos[1].stops[0], /^rgba\(255, ?192, ?114, ?0\.\d+\)$/, '#ffc072 bounce');
    return halos.map((g) => Number(/([\d.]+)\)$/.exec(g.stops[0])[1]));
  };
  assert.notDeepEqual(haloAt(0, false), haloAt(31, false), 'the glow breathes');
  assert.deepEqual(haloAt(0, true), haloAt(31, true), 'reduced motion: the glow holds still');
  assert.ok(haloAt(31, false).every((a) => a <= 0.26), 'night halo alpha never exceeds 0.26');
});

test('divergence table: hovering frames it in warm amber with a small tag, and it is the hit target on top', () => {
  const idle = renderFrame({});
  assert.equal(idle.ctx.calls.strokeRect.some((r) => r.strokeStyle === '#ff7418'), false);
  const hot = renderFrame({ hoverDivergenceMeter: true });
  assert.equal(hot.frame.divergenceMeter.hovered, true);
  const frames = hot.ctx.calls.strokeRect.filter((r) => r.strokeStyle === '#ff7418' || r.strokeStyle === '#704126');
  assert.ok(frames.some((r) => r.strokeStyle === '#704126') && frames.some((r) => r.strokeStyle === '#ff7418'), 'two-tone frame');
  const tag = hot.ctx.calls.fillText.find((t) => t.text === '世界線探測儀');
  assert.ok(tag && tag.fillStyle === '#ffc072' && tag.y < 540, 'tag sits above the table');

  const { renderer, state, cam } = idle;
  const hit = (wx, wy) => renderer.hitTestWorld(state, cam, wx, wy, cam.viewW, cam.viewH);
  for (const [wx, wy] of [[983, 541], [1030, 552], [1030, 600], [1077, 623]]) {
    const h = hit(wx, wy);
    assert.equal(h.kind, 'divergence_meter', `(${wx},${wy}) hits the meter`);
    assert.deepEqual(h.rect, { x: 982, y: 540, w: 96, h: 84 });
    assert.equal(h.room, null);
    assert.equal(h.agent, null);
  }
  for (const [wx, wy] of [[975, 600], [1085, 600], [1030, 532], [1030, 632], [908, 574]]) {
    assert.notEqual(hit(wx, wy).kind, 'divergence_meter', `(${wx},${wy}) is not the meter`);
  }
});

test('divergence meter: E opens it for a Boss standing on the concourse within reach, after the chair and before the room', () => {
  assert.equal(DIVERGENCE_METER_REACH_PX, 115);
  const pt = DIVERGENCE_METER_INTERACT_PT;
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx, y: pt.wy, roomId: null }, pt), true);
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx - 115, y: pt.wy, roomId: null }, pt), true);
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx - 116, y: pt.wy, roomId: null }, pt), false);
  // Seated or standing inside the Boss suite the meter is behind glass: E keeps its room meaning there
  assert.equal(isBossNearDivergenceMeter({ x: 1000, y: 560, roomId: 'boss' }, pt), false);
  assert.equal(isBossNearDivergenceMeter(null, pt), false);
  assert.equal(isBossNearDivergenceMeter({ x: pt.wx, y: pt.wy, roomId: null }, null), false);

  assert.deepEqual(resolveOfficeEAction({ nearDivergenceMeter: true, bossNearRoomId: 'boss' }), { type: 'meter', roomId: null });
  assert.equal(resolveOfficeEAction({ nearDivergenceMeter: true, nearBossChair: true }).type, 'sit');
  assert.equal(resolveOfficeEAction({ nearDivergenceMeter: true, nearElevator: true, totalFloors: 2 }).type, 'elevator');
  assert.deepEqual(resolveOfficeEAction({ nearDivergenceMeter: true, hoverRoomId: 'dept:review' }), { type: 'room', roomId: 'dept:review' });
  assert.deepEqual(resolveOfficeEAction({ nearDivergenceMeter: false, bossNearRoomId: 'boss' }), { type: 'room', roomId: 'boss' });
  assert.deepEqual(E_CARD_ACTIONS.meter, { label: '觀測世界線 (E)', action: 'card-open-divergence-meter' });
});

test('divergence meter: mode 01 shows the local time as 0.HHMMSS', () => {
  assert.equal(formatDivergenceTime(new Date(2026, 11, 19, 9, 5, 7)), '0.090507');
  assert.equal(formatDivergenceTime(new Date(2026, 0, 1, 23, 59, 59)), '0.235959');
  assert.equal(formatDivergenceTime(new Date(2026, 0, 1, 0, 0, 0)), '0.000000');
  assert.equal(formatDivergenceTime(new Date(NaN)), '0.000000');
  assert.equal(formatDivergenceTime('12:00'), '0.000000');
});

test('divergence meter: mode 02 observes a world line, rates it against 1.048596 and rolls the tubes onto it', () => {
  assert.equal(DIVERGENCE_TARGET, '1.048596');
  assert.equal(sampleDivergenceReading(() => 0), '0.000000');
  assert.equal(sampleDivergenceReading(() => 0.999999999), '1.999999');
  assert.equal(sampleDivergenceReading(() => 0.524298), '1.048596');
  assert.equal(sampleDivergenceReading(() => NaN), '0.000000');
  const rng = createSeededRng(1048596);
  for (let i = 0; i < 500; i += 1) {
    const reading = sampleDivergenceReading(rng);
    assert.match(reading, /^[01]\.\d{6}$/);
    const rated = rateDivergence(reading);
    assert.ok(Number.isInteger(rated.score) && rated.score >= 0 && rated.score <= 100);
    assert.equal(rated.score === 100, reading === DIVERGENCE_TARGET, '100 is reserved for the exact world line');
  }

  // Exact hit: the Steins Gate
  assert.deepEqual(
    (({ label, title, score, distance, isSteinsGate }) => ({ label, title, score, distance, isSteinsGate }))(rateDivergence('1.048596')),
    { label: '命運石之門', title: '境界面上的命運石之門', score: 100, distance: 0, isSteinsGate: true },
  );
  // One step away is 99 at best, never the gate
  const near = rateDivergence('1.048597');
  assert.deepEqual([near.score, near.label, near.isSteinsGate], [99, '極吉', false]);
  // The five tiers, by distance from the target
  const tiers = [['1.130000', '極吉'], ['0.750000', '上吉'], ['0.550000', '安定'], ['0.330000', '偏移'], ['0.100000', '大凶'], ['1.999999', '大凶']];
  for (const [reading, label] of tiers) assert.equal(rateDivergence(reading).label, label, `${reading} is ${label}`);
  const scores = ['1.048000', '0.900000', '0.700000', '0.500000', '0.300000', '0.000000'].map((r) => rateDivergence(r).score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), 'further from the target never scores higher');
  assert.equal(rateDivergence('0.000000').score, 0);
  assert.equal(rateDivergence('not a number').score, 0);
  for (const r of ['1.048596', '0.500000', '1.999999']) {
    const rated = rateDivergence(r);
    assert.ok(rated.title.length > 4 && rated.copy.length > 8, 'every verdict has a title and a line of copy');
    assert.equal(Math.abs(rated.distance - Math.abs(Number(r) - 1.048596)) < 1e-9, true);
  }

  // The roll: tumbling numerals that lock left to right, done in well under a second
  assert.equal(DIVERGENCE_ROLL_MS, 850);
  const seven = () => 0.75;
  assert.equal(resolveDivergenceRoll('1.048596', 0, seven), '7.777777', 'everything tumbles at first, the point stays');
  assert.equal(resolveDivergenceRoll('1.048596', 300, seven), '1.777777', 'first tube locks');
  assert.equal(resolveDivergenceRoll('1.048596', 520, seven), '1.047777');
  assert.equal(resolveDivergenceRoll('1.048596', 849, seven), '1.048596');
  assert.equal(resolveDivergenceRoll('1.048596', 850, seven), '1.048596');
  assert.equal(resolveDivergenceRoll('1.048596', 5000, seven), '1.048596');
  assert.equal(resolveDivergenceRoll('1.048596', NaN, seven), '1.048596', 'no clock, no roll');
  for (let ms = 0; ms < 850; ms += 37) assert.match(resolveDivergenceRoll('0.337187', ms, createSeededRng(ms + 1)), /^\d\.\d{6}$/);
});

test('divergence modal: zero-radius obsidian shell, a link that only ever opens in a new tab, nothing fetched', () => {
  assert.equal(DIVERGENCE_SITE_URL, 'https://chemistry-wow.com/worldline-detector/');
  // The address lives in one place and is only ever an href
  assert.equal(VIEW_SRC.split(DIVERGENCE_SITE_URL).length - 1, 1, 'the site address appears once in the view family');
  assert.match(POPOVERS_SRC, /siteLink\.href = DIVERGENCE_SITE_URL;/);
  assert.match(POPOVERS_SRC, /siteLink\.target = '_blank';/);
  assert.match(POPOVERS_SRC, /siteLink\.rel = 'noopener noreferrer';/);
  // The modal's own code: built from DOM nodes and one canvas, no request, no frame, no navigation
  const modalSrc = POPOVERS_SRC.slice(POPOVERS_SRC.indexOf('// ---------------- Divergence meter (worldline detector) modal'));
  assert.ok(modalSrc.length > 6000 && modalSrc.includes('function paintDivergenceTubes('));
  assert.doesNotMatch(modalSrc, /fetch\(|XMLHttpRequest|new Image\(|\.src = |window\.open|location\.(href|assign|replace)|iframe|sendBeacon|WebSocket|EventSource/);
  assert.doesNotMatch(modalSrc, /innerHTML|insertAdjacentHTML|document\.write|setInterval\(|setTimeout\(/);
  assert.match(DEFS_SRC, /^  external: '/m, 'the link carries a pixel icon');
  assert.match(POPOVERS_SRC, /makeIcon\(doc, 'external', \d+\)/);
  assert.doesNotMatch(POPOVERS_SRC, /\u2197/, 'no arrow glyph');
  for (const text of ['FGL // 世界線探測儀', '時序觀測 // El Psy Kongroo', '01 時間', '02 世界線', '重新觀測世界線', '收束至 ', '開啟 FGL 世界線探測儀網站']) {
    assert.ok(POPOVERS_SRC.includes(text), `modal copy: ${text}`);
  }
  assert.match(POPOVERS_SRC, /prefers-reduced-motion: reduce/);
  for (const color of ['#ffe0b5', '#ff7418', '#ec4307']) assert.ok(POPOVERS_SRC.includes(color), `tube colour ${color}`);

  const block = CSS_SRC.slice(CSS_SRC.indexOf('.of-divergence'), CSS_SRC.indexOf('.of-pop-head'));
  assert.ok(block.length > 800, 'the modal has its own CSS block');
  assert.match(block, /\.of-dm-card \{[^}]*background: #070807;[^}]*border: 2px solid #ff7418;[^}]*border-radius: 0;/s);
  assert.ok(block.includes('#704126'), 'dim frame colour');
  const sizes = [...block.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => m[1]);
  assert.ok(sizes.length >= 8 && sizes.every((s) => ['11', '12.5', '14'].includes(s)), `font sizes ${[...new Set(sizes)]}`);
  assert.doesNotMatch(block, /border-radius:\s*[1-9]|backdrop-filter:\s*(?!none)|filter:\s*blur|text-shadow/);
  for (const shadow of block.matchAll(/box-shadow:\s*([^;]+);/g)) {
    assert.match(shadow[1], /^(none|-?\d+px -?\d+px 0(px)? )/, `hard-edged shadow: ${shadow[1]}`);
  }
});

// ---------------------------------------------------------------- C. Command Room console table

test('command room: the tactical console mask, its collider and both seats line up', () => {
  const mask = DIORAMA_MASKS.find((m) => m.id === 'v2_war_table');
  assert.deepEqual({ ...mask }, { id: 'v2_war_table', x: 352, y: 342, w: 196, h: 154, sortY: 476, fallbackColor: '#2b323d' });
  assert.deepEqual(getDioramaMaskSourceBox(mask), { x: 344, y: 328, w: 216, h: 176 });
  for (const theme of ['day', 'night']) assert.deepEqual(pngSize(`diorama/masks/v2_war_table_${theme}.png`), [216, 176]);

  const fplan = makeFloorplan();
  const can = (x, y) => canStandAtWorldPos(fplan, x, y, BOSS_RADIUS);
  const room = fplan.roomsById['dept:spec'];
  assert.equal(room.hasDualSeats, true);
  assert.deepEqual(room.seats.slice(0, 2).map((s) => [s.seatPoint.wx, s.seatPoint.wy, s.facing]), [[428, 400, 'down'], [504, 400, 'down']]);
  for (const seat of room.seats.slice(0, 2)) assert.ok(seat.seatPoint.wy < mask.sortY, 'the console hides seated legs');

  // The console is solid; the floor around it (seat approaches, the south side, the east aisle) is walkable
  for (const [x, y] of [[360, 346], [445, 420], [544, 470], [452, 472]]) assert.equal(can(x, y), false, `(${x},${y}) is console`);
  for (const [x, y] of [[332, 400], [576, 400], [450, 484], [450, 500], [562, 440], [342, 440]]) assert.equal(can(x, y), true, `(${x},${y}) is floor`);
  // Whoever can stand south of the console is drawn in front of it, whoever sits behind it is drawn behind it
  let firstSouth = 0;
  for (let y = 470; y <= 500 && !firstSouth; y += 1) if (can(450, y)) firstSouth = y;
  assert.ok(firstSouth > mask.sortY, `first standable row south of the console (${firstSouth}) sorts in front of it (${mask.sortY})`);

  // Both seats can be reached and left: the room door, each seat's approach, the tray in the corner
  const route = (ax, ay, bx, by) => findWorldPath(fplan, { x: ax, y: ay }, { x: bx, y: by }, { radius: BOSS_RADIUS });
  for (const [ax, ay, bx, by] of [[412, 640, 332, 400], [412, 640, 576, 400], [576, 400, 450, 500], [332, 400, 576, 400]]) {
    const path = route(ax, ay, bx, by);
    assert.ok(Array.isArray(path) && path.length > 0, `route (${ax},${ay}) -> (${bx},${by})`);
  }
  // The wall display and the desk glow are where they were
  assert.ok(WAR_SCREEN_RECT.x >= 344 && WAR_SCREEN_RECT.y < 342, 'war display stays on the north wall');
});

test('command room: the console is drawn as one opaque mask in the new rectangle, in front of the seats and behind a visitor', () => {
  const state = bareSimState();
  const { ctx } = renderFrame({ theme: 'light' }, { state });
  const draw = ctx.calls.drawImage.filter((d) => d.name === 'mask:v2_war_table:day');
  assert.deepEqual(draw.map((d) => [d.x, d.y, d.w, d.h]), [[352, 342, 196, 154]]);
  assert.match(RENDER_SRC, /id: 'v2_war_table', x: 352, y: 342, w: 196, h: 154, sortY: 476, fallbackColor: '#2b323d'/);
  // Nameplates stay on their PR-D2 anchors under the front edge of the console
  const plates = ctx.calls.fillText.filter((t) => t.text === '總指揮' || t.text === '指揮官');
  assert.deepEqual(plates.map((t) => t.text).sort(), ['指揮官', '總指揮']);
  for (const t of plates) assert.ok(t.y > 430 && t.y < 456 && t.x > 356 && t.x < 516, `${t.text} plate at (${t.x},${t.y})`);
});
