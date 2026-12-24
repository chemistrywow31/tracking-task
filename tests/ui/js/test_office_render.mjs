// Comprehensive Node unit tests for tt Office World 2.0 Single-Level Cyber-Penthouse Renderer (Wave A).
// Run directly: node tests/ui/js/test_office_render.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  computeOfficeFloorplan,
  getRoomForTask,
} from '../../../src/tt/ui/static/office/office-layout.js';
import {
  composeAvatar,
  SPECIAL_CHARACTERS,
  VALID_CHARACTER_IDS,
  SPECIAL_SPRITE_POSES,
} from '../../../src/tt/ui/static/office/office-avatar.js';
import {
  createCameraState,
  worldToScreen,
  getMinimapViewportRect,
} from '../../../src/tt/ui/static/office/office-camera.js';
import {
  OFFICE_PALETTES,
  OFFICE_ASSET_MANIFEST,
  DIORAMA_MASKS,
  getDioramaMaskSourceBox,
  DEFAULT_COMPANY_SIGN,
  createOfficeRenderer,
} from '../../../src/tt/ui/static/office/office-render.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RENDER_FILE = resolve(__dirname, '../../../src/tt/ui/static/office/office-render.js');
const ASSETS_OFFICE_DIR = resolve(__dirname, '../../../src/tt/ui/static/assets/office');
const TEST_FILE = resolve(__dirname, './test_office_render.mjs');

function createSpyCanvasCtx() {
  const calls = {
    fillRect: [],
    strokeRect: [],
    fillText: [],
    drawImage: [],
    translate: [],
    scale: [],
    gradients: [],
    paths: 0,
    clips: 0,
    saveCount: 0,
    restoreCount: 0,
  };
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '10px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    calls,
    save() {
      calls.saveCount += 1;
    },
    restore() {
      calls.restoreCount += 1;
    },
    translate(x, y) {
      calls.translate.push({ x, y });
    },
    scale(sx, sy) {
      calls.scale.push({ sx, sy });
    },
    fillRect(x, y, w, h) {
      calls.fillRect.push({ x, y, w, h, fillStyle: this.fillStyle });
    },
    strokeRect(x, y, w, h) {
      calls.strokeRect.push({ x, y, w, h, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
    },
    fillText(text, x, y) {
      calls.fillText.push({ text: String(text), x, y, fillStyle: this.fillStyle, font: this.font });
    },
    drawImage(img, ...args) {
      calls.drawImage.push({ name: img?.name || 'unknown', args, quality: this.imageSmoothingQuality });
    },
    measureText(text) {
      return { width: String(text || '').length * 7 };
    },
    beginPath() {
      calls.paths += 1;
    },
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc() {},
    ellipse() {},
    rect() {},
    clip() {
      calls.clips += 1;
    },
    fill() {},
    stroke() {},
    setLineDash() {},
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      const stops = [];
      const grad = {
        x0,
        y0,
        r0,
        x1,
        y1,
        r1,
        stops,
        addColorStop(offset, color) {
          stops.push({ offset, color });
        },
      };
      calls.gradients.push(grad);
      return grad;
    },
  };
  return ctx;
}

function createMinimalFillOnlyCtx() {
  let rects = 0;
  return {
    fillStyle: '',
    fillRect() {
      rects += 1;
    },
    get rectCount() {
      return rects;
    },
  };
}

function makeProjects(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `proj_${String(i + 1).padStart(2, '0')}`,
    label: `專案 ${i + 1}`,
  }));
}

function makeMockDioramaAssets() {
  const out = { diorama: {}, props: {} };
  for (const key of Object.keys(OFFICE_ASSET_MANIFEST.props)) {
    out.props[key] = { complete: true, naturalWidth: 240, naturalHeight: 171, name: `prop:${key}` };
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

function buildRichSimState(blueprint, projectCount, isSoftwareFactory, extraOpts = {}) {
  const projects = makeProjects(projectCount);
  const workerCountsByProject = {};
  for (let i = 0; i < projects.length; i += 1) {
    workerCountsByProject[projects[i].id] = (i % 4) + 1;
  }
  const fplan = computeOfficeFloorplan(blueprint, projects, {
    workerCountsByProject,
    floorIndex: extraOpts.floorIndex || 0,
  });
  const roomMetrics = {};

  for (let i = 0; i < fplan.rooms.length; i += 1) {
    const r = fplan.rooms[i];
    if (r.kind === 'project') {
      const active = i % 2 === 0;
      roomMetrics[r.id] = {
        activeCount: active ? 2 : 0,
        queuedCount: active ? (i % 3 === 0 ? 7 : 3) : 1,
        blockedCount: i % 3 === 0 ? 2 : 0,
        alertCount: i % 3 === 0 ? 1 : 0,
        stackPulse: active ? 0.45 : 0,
        counterPulse: active ? 0.8 : 0,
        isLit: active,
      };
    } else if (r.roomType === 'publish_gate') {
      roomMetrics[r.id] = {
        activeCount: 1,
        queuedCount: 2,
        blockedCount: 0,
        deployFlash: extraOpts.deployFlash ?? 48,
      };
    } else {
      roomMetrics[r.id] = {
        activeCount: 1,
        queuedCount: 4,
        blockedCount: 1,
      };
    }
  }

  const agents = [];
  for (let i = 0; i < Math.min(6, fplan.loungeSpots.length); i += 1) {
    const sp = fplan.loungeSpots[i];
    agents.push({
      id: `agent_lounge_${i}`,
      name: `Worker ${i + 1}`,
      x: sp.wx,
      y: sp.wy,
      facing: sp.facing,
      pose: sp.pose || 'idle',
      activity: sp.activity,
      role: i === 0 ? 'qa' : i === 1 ? 'architect' : 'dev',
      avatar: composeAvatar(`agent_lounge_${i}`, { role: i === 0 ? 'qa' : 'dev' }),
      bubble: i === 0 ? { text: 'CI PASS', tone: 'success' } : i === 4 ? { text: 'ALERT', tone: 'alert' } : '',
    });
  }

  const firstProjRoom = fplan.rooms.find((r) => r.kind === 'project');
  if (firstProjRoom && firstProjRoom.seats[0]) {
    agents.push({
      id: 'agent_proj_active',
      name: 'Dev Lead',
      roomId: firstProjRoom.id,
      x: firstProjRoom.seats[0].wx,
      y: firstProjRoom.seats[0].wy,
      facing: firstProjRoom.seats[0].facing || 'left',
      pose: 'sit_type',
      inChair: true,
      seatKey: firstProjRoom.seats[0].seatKey,
      state: 'working',
      avatar: composeAvatar('agent_proj_active', { role: 'dev' }),
      bubble: 'PR #42',
    });
  }

  const couriers = [
    {
      id: 'courier_clerk',
      name: 'Clerk',
      x: fplan.mailroomClerkAnchor.wx,
      y: fplan.mailroomClerkAnchor.wy,
      facing: 'left',
      pose: 'mailroom',
      phase: 'idle',
      avatar: composeAvatar('courier_clerk', { role: 'courier' }),
    },
    {
      id: 'courier_rework',
      name: 'Courier R',
      x: 1220,
      y: 720,
      facing: 'left',
      pose: 'carry_doc',
      docColor: '#d9483b',
      bundleKind: 'rework',
      bundleCount: 3,
      rework: true,
      direction: 'rework',
      bubble: { text: 'REWORK', tone: 'warn' },
      avatar: composeAvatar('courier_rework', { role: 'courier' }),
    },
  ];

  const particles = [
    { kind: 'smoke', x: fplan.roomsById.lounge.balcony.wx + 120, y: fplan.roomsById.lounge.balcony.wy + 64, alpha: 0.7, size: 5 },
    { kind: 'steam', x: 1324, y: 816, alpha: 0.8, size: 3 },
    { kind: 'spark', x: fplan.bossSpawnTile.wx + 24, y: fplan.bossSpawnTile.wy + 20, alpha: 0.9, size: 3 },
    { kind: 'confetti', x: fplan.roomsById.boss.cx, y: fplan.roomsById.boss.cy, alpha: 1.0, size: 4 },
    { kind: 'zzz', x: 2002, y: 810, alpha: 0.85, size: 4 },
    { kind: 'alert', x: fplan.mailroomTile.wx, y: fplan.mailroomTile.wy - 24, alpha: 1.0, size: 4 },
    { kind: 'toast', text: '送達 +1', x: 484, y: 760, alpha: 0.95, color: '#38bdf8' },
  ];

  return {
    tick: 42,
    floorplan: fplan,
    isSoftwareFactory,
    sreDeployFlash: isSoftwareFactory ? (extraOpts.deployFlash > 0 ? 1.2 : 0) : 0,
    boss: {
      id: 'boss',
      name: 'BOSS',
      x: fplan.bossSpawnTile.wx,
      y: fplan.bossSpawnTile.wy,
      facing: 'down',
      pose: 'idle',
      inBossSuite: true,
      nearRoomId: 'boss',
      avatar: composeAvatar('boss:primary', { role: 'boss' }),
      path: [
        { x: fplan.bossSpawnTile.wx, y: fplan.bossSpawnTile.wy + 60 },
        { x: 876, y: 650 },
        { x: 1220, y: 650 },
      ],
    },
    agents,
    couriers,
    roomMetrics,
    particles,
  };
}

test('office-render: OFFICE_PALETTES dual themes and renderer contract', () => {
  assert.ok(OFFICE_PALETTES.dark && OFFICE_PALETTES.light);
  assert.equal(OFFICE_PALETTES.dark.id, 'dark');
  assert.equal(OFFICE_PALETTES.light.id, 'light');
  assert.equal(OFFICE_PALETTES.dark.backdrop, '#0a101c');
  assert.notEqual(OFFICE_PALETTES.dark.backdrop, OFFICE_PALETTES.light.backdrop);
  assert.notEqual(OFFICE_PALETTES.dark.brickBase, OFFICE_PALETTES.light.brickBase);
  assert.notEqual(OFFICE_PALETTES.dark.corridorBase, OFFICE_PALETTES.light.corridorBase);

  const renderer = createOfficeRenderer();
  assert.equal(typeof renderer.renderWorld, 'function');
  assert.equal(typeof renderer.renderMinimap, 'function');
  assert.equal(typeof renderer.hitTestWorld, 'function');
  assert.equal(typeof renderer.dispose, 'function');
  renderer.dispose();
});

test('office-render v2 Wave A: 2240x1472 openplan masters + 20 v2_* masks + 8 modular props + 217 rig/chair PNGs on disk + 3-orientation pod rendering', () => {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const checkPng = (url, expectedW = null, expectedH = null) => {
    assert.ok(url.startsWith('/assets/office/'), `unexpected URL ${url}`);
    const rel = url.slice('/assets/office/'.length);
    const filePath = resolve(ASSETS_OFFICE_DIR, rel);
    assert.equal(existsSync(filePath), true, `missing bundled PNG: ${filePath}`);
    const buf = readFileSync(filePath);
    assert.ok(buf.length >= 24, `${filePath} truncated`);
    assert.equal(buf.subarray(0, 8).equals(PNG_SIG), true, `${filePath} invalid PNG header`);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    assert.ok(w > 0 && h > 0, `${filePath} invalid dims ${w}x${h}`);
    if (expectedW) assert.equal(w, expectedW, `${rel} width mismatch`);
    if (expectedH) assert.equal(h, expectedH, `${rel} height mismatch`);
  };

  // 8 honey-walnut desk layers + 5 tabletop props + 4 room nameplates + 6 Boss inbox trays + the divergence meter
  // side table (day / night) + 2 legacy wall props, all at native size
  const propDims = {
    boss_inbox_empty_day: [40, 28], boss_inbox_empty_night: [40, 28], boss_inbox_docs_day: [40, 28],
    boss_inbox_docs_night: [40, 28], boss_inbox_alert_day: [40, 28], boss_inbox_alert_night: [40, 28],
    pod_desk_south_day: [184, 100], pod_desk_south_night: [184, 100],
    pod_desk_south_fg_day: [184, 100], pod_desk_south_fg_night: [184, 100],
    pod_desk_north_day: [184, 130], pod_desk_north_night: [184, 130],
    pod_desk_north_fg_day: [184, 130], pod_desk_north_fg_night: [184, 130],
    prop_mug: [19, 17], prop_succulent: [19, 23], prop_lamp_day: [28, 36], prop_lamp_night: [46, 52], prop_notebook: [32, 22],
    plaque_compact_day: [132, 28], plaque_compact_night: [132, 28], plaque_wide_day: [176, 28], plaque_wide_night: [176, 28],
    divergence_table_day: [96, 84], divergence_table_night: [96, 84],
  };
  assert.deepEqual(
    Object.keys(OFFICE_ASSET_MANIFEST.props).sort(),
    [...Object.keys(propDims), 'war_command_screen', 'holo_conference_table'].sort(),
  );
  for (const [key, url] of Object.entries(OFFICE_ASSET_MANIFEST.props)) {
    assert.equal(url, `/assets/office/props/${key}.png`);
    const dims = propDims[key];
    if (dims) checkPng(url, dims[0], dims[1]);
    else checkPng(url);
  }

  // Night & Day 2240x1472 masters + all 10 v2_* masks each (= 20 masks total!)
  assert.equal(DIORAMA_MASKS.length, 10, 'expected exact 10 v2_* frameless glass & furniture masks');
  for (const theme of ['night', 'day']) {
    const d = OFFICE_ASSET_MANIFEST.diorama[theme];
    assert.ok(d, `missing diorama.${theme}`);
    checkPng(d.openplan, 2240, 1472);
    const maskKeys = Object.keys(d.masks);
    assert.equal(maskKeys.length, 10);
    for (const reqMask of [
      'v2_boss_desk',
      'v2_war_table',
      'v2_review_table',
      'v2_top_glass',
      'v2_tv_monolith',
      'v2_coffee_bar',
      'v2_sofa_backrest',
      'v2_nap_blanket',
      'v2_sre_glass',
      'v2_sre_console',
    ]) {
      assert.ok(d.masks[reqMask], `missing v2 mask ${reqMask} (${theme})`);
      // Each mask PNG is stored cropped to the source box around its DIORAMA_MASKS rectangle, never as a full frame
      const box = getDioramaMaskSourceBox(DIORAMA_MASKS.find((m) => m.id === reqMask));
      checkPng(d.masks[reqMask], box.w, box.h);
    }
  }
  // The source box: on the 8px grid (so mip levels line up with the master's), at least 8px around the rectangle
  // wherever the master has room, and inside the 2240 x 1472 master
  for (const m of DIORAMA_MASKS) {
    const box = getDioramaMaskSourceBox(m);
    for (const v of [box.x, box.y, box.w, box.h]) assert.equal(v % 8, 0, `${m.id}: box on the 8px grid`);
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= 2240 && box.y + box.h <= 1472, `${m.id}: box inside the master`);
    assert.ok(m.x - box.x >= 8 && m.y - box.y >= 8, `${m.id}: margin before the rectangle`);
    assert.ok(box.x + box.w - (m.x + m.w) >= 8 && box.y + box.h - (m.y + m.h) >= 8, `${m.id}: margin after the rectangle`);
    assert.ok(box.w - m.w < 32 && box.h - m.h < 32, `${m.id}: the box stays tight`);
  }
  // 20 cropped masks decode to under 8 MB in total (20 full frames were 251 MB)
  const maskDecodedBytes = 2 * DIORAMA_MASKS.reduce((sum, m) => { const box = getDioramaMaskSourceBox(m); return sum + box.w * box.h * 4; }, 0);
  assert.ok(maskDecodedBytes < 8 * 1024 * 1024, `masks decode to ${maskDecodedBytes} bytes`);

  // All 228 rig assets (6 empty chairs incl. chair_empty_left + 208 Chair-Actors incl. 18 *_work_left + 14 Default Boss)
  const rigEntries = Object.entries(OFFICE_ASSET_MANIFEST.rig || {});
  assert.equal(rigEntries.length, 228, 'expected 6 empty chairs + 208 unified Chair-Actor PNGs + 14 Default Boss PNGs');
  for (const [, rigUrl] of rigEntries) checkPng(rigUrl);

  // Base chibi sprites & 17 Special Characters (153 unified 128x136 walk frames + 68 work/coffee)
  const spriteKeys = Object.keys(OFFICE_ASSET_MANIFEST.sprites);
  assert.equal(spriteKeys.length, 35);
  for (const sk of spriteKeys) {
    checkPng(OFFICE_ASSET_MANIFEST.sprites[sk].base);
    checkPng(OFFICE_ASSET_MANIFEST.sprites[sk].zone);
  }
  assert.deepEqual([...VALID_CHARACTER_IDS], [
    'cloud', 'tifa', 'mj', 'heisenberg', 'saul', 'kurisu', 'kyouma',
    'gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji',
    'bikini_fish',
  ]);
  assert.equal(SPECIAL_CHARACTERS.length, 17);
  assert.equal(SPECIAL_SPRITE_POSES.length, 13);
  for (const sp of SPECIAL_CHARACTERS) {
    for (const pose of SPECIAL_SPRITE_POSES) {
      checkPng(`/assets/office/sprites/special/${sp.id}_${pose}.png`);
    }
  }

  // Verify 6-project Night render draws hq_openplan_night, all 10 v2_* masks, Window-Left + South-Front (_fg) + North-Back pods, and clipped War/SRE screens!
  const renderer = createOfficeRenderer({ assets: makeMockDioramaAssets() });
  const sim6 = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 6, true);
  const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2400, viewH: 1600, x: 1120, y: 736, zoom: 1.0 });
  const ctx6 = createSpyCanvasCtx();
  renderer.renderWorld(ctx6, 2400, 1600, sim6, cam, { theme: 'dark' });
  const drawn6 = ctx6.calls.drawImage.map((d) => d.name);

  assert.ok(drawn6.includes('openplan:night'), 'Pass 1 must draw hq_openplan_night');
  for (const m of DIORAMA_MASKS) {
    assert.ok(drawn6.includes(`mask:${m.id}:night`), `Pass 3 must draw ${m.id}`);
  }
  assert.equal(drawn6.filter((n) => n === 'prop:pod_window_left').length, 0, 'far-left slanted window pods must be removed');
  const expectedDown6 = sim6.floorplan.projectPods.filter((p) => p.facing === 'down').length;
  const expectedNorth6 = sim6.floorplan.projectPods.filter((p) => p.facing === 'up').length;
  const countDrawn = (list, name) => list.filter((n) => n === name).length;
  assert.equal(countDrawn(drawn6, 'prop:pod_desk_south_night'), expectedDown6, 'every south desk draws its night base (legs + baked shadow) in Pass 2');
  assert.equal(countDrawn(drawn6, 'prop:pod_desk_south_fg_night'), expectedDown6, '6-project multi-worker floor must draw matching south _fg layers');
  assert.equal(countDrawn(drawn6, 'prop:pod_desk_north_night'), expectedNorth6, '6-project multi-worker floor must draw matching north desks (incl. empty row seats)');
  assert.equal(countDrawn(drawn6, 'prop:pod_desk_north_fg_night'), expectedNorth6, 'every north desk draws its monitor strip in Pass 3');
  assert.equal(drawn6.filter((n) => /^prop:pod_desk_.*_day$/.test(n)).length, 0, 'night render never draws a day desk');
  assert.ok(ctx6.calls.clips >= 6, 'War 0-deg display, Review whiteboard, SRE 3-monitor console & active pods MUST use ctx.clip()');
  assert.equal(ctx6.imageSmoothingEnabled, true);
  assert.equal(ctx6.imageSmoothingQuality, 'high');

  // Also verify single-worker 6-project floor renders exact 2 complete rows (4 South-Front + 4 North-Back = 8 desks, 2 empty!)
  const fp6Single = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], makeProjects(6), { floorIndex: 0 });
  const ctx6Single = createSpyCanvasCtx();
  renderer.renderWorld(ctx6Single, 2400, 1600, { ...sim6, floorplan: fp6Single }, cam, { theme: 'dark' });
  const drawn6Single = ctx6Single.calls.drawImage.map((d) => d.name);
  assert.equal(countDrawn(drawn6Single, 'prop:pod_desk_south_fg_night'), 4, 'single-worker 6-project floor renders 4 south desks (Row 0)');
  assert.equal(countDrawn(drawn6Single, 'prop:pod_desk_north_night'), 4, 'single-worker 6-project floor renders 4 north desks (Row 1, incl. 2 empty)');

  // Verify 16-pod Daylight render (all 4 complete back-to-back rows: 8 South-Front + 8 North-Back!)
  const fp16 = computeOfficeFloorplan(BUILTIN_BLUEPRINTS['software-factory'], makeProjects(16), { floorIndex: 0 });
  const sim16 = { ...buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 16, true), floorplan: fp16 };
  const ctx16 = createSpyCanvasCtx();
  renderer.renderWorld(ctx16, 2400, 1600, sim16, cam, { theme: 'light' });
  const drawn16 = ctx16.calls.drawImage.map((d) => d.name);
  assert.ok(drawn16.includes('openplan:day'), 'Daylight Pass 1 must draw hq_openplan_day');
  assert.equal(drawn16.filter((n) => n === 'prop:pod_window_left').length, 0, '16-pod floor must draw ZERO Window-Left pods');
  assert.equal(countDrawn(drawn16, 'prop:pod_desk_south_day'), 8, '16-pod floor must draw 8 south desk bases (day)');
  assert.equal(countDrawn(drawn16, 'prop:pod_desk_south_fg_day'), 8, '16-pod floor must draw 8 south _fg layers (day)');
  assert.equal(countDrawn(drawn16, 'prop:pod_desk_north_day'), 8, '16-pod floor must draw 8 north desks (day)');
  assert.equal(countDrawn(drawn16, 'prop:pod_desk_north_fg_day'), 8, '16-pod floor must draw 8 north monitor strips (day)');
  assert.equal(drawn16.filter((n) => /^prop:pod_desk_.*_night$/.test(n)).length, 0, 'day render never draws a night desk');
  // Desk-front counter stands draw the project name at zoom >= 0.6
  assert.ok(ctx16.calls.fillText.some((t) => t.text === 'proj_01'), 'desk counter stand must display project id');
  assert.ok(ctx16.calls.fillText.some((t) => t.text === 'F1'), 'Scenic Elevator must display F1 indicator');

  renderer.dispose();
});

test('office-render PR-4a F1: the base blit and the furniture masks resample at medium, every prop / sprite / rig draw stays at high', () => {
  const mockRigBank = Object.fromEntries(
    Object.keys(OFFICE_ASSET_MANIFEST.rig).map((k) => [k, { name: `rig:${k}`, complete: true, naturalWidth: 80, naturalHeight: 126, width: 80, height: 126 }]),
  );
  // Bundled masks are cropped to their source box; the mock mirrors that so the bundled-file branch is the one under test
  const assets = makeMockDioramaAssets();
  for (const theme of ['night', 'day']) {
    for (const m of DIORAMA_MASKS) {
      const box = getDioramaMaskSourceBox(m);
      assets.diorama[theme].masks[m.id] = { complete: true, naturalWidth: box.w, naturalHeight: box.h, name: `mask:${m.id}:${theme}` };
    }
  }
  // An offscreen surface makes the renderer take its cached-base path (the per-frame blit that used to pin the GPU)
  const offscreenDraws = [];
  class FakeOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this.name = 'base-cache';
    }
    getContext() {
      return {
        fillStyle: '',
        clearRect() {},
        fillRect() {},
        drawImage: (img) => offscreenDraws.push(img?.name || 'unknown'),
      };
    }
  }
  const hadOffscreen = Object.prototype.hasOwnProperty.call(globalThis, 'OffscreenCanvas');
  const prevOffscreen = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = FakeOffscreenCanvas;
  try {
    const renderer = createOfficeRenderer({ assets, rigAssets: mockRigBank });
    const simState = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 6, true);
    const southPod = simState.floorplan.projectPods.find((p) => p.facing === 'down');
    simState.boss.x = 902;
    simState.boss.y = 396;
    simState.boss.inBossSuite = true;
    simState.boss.pose = 'boss_desk';
    simState.boss.inChair = true;
    simState.boss.avatar = composeAvatar('boss:f1', { role: 'boss' });
    simState.agents = [
      { id: 'ag_seat', x: southPod.seatPoint.wx, y: southPod.seatPoint.wy, facing: 'down', pose: 'sit_type', inChair: true, seatEmotion: 'rush', seatKey: southPod.seatKey, avatar: composeAvatar('ag_seat', { overrides: { characterId: 'cloud' } }) },
    ];
    simState.couriers = [];
    const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2400, viewH: 1600, x: 1120, y: 736, zoom: 1.0 });

    for (const [pass, theme] of [['first frame (cache build)', 'dark'], ['second frame (cache hit)', 'dark'], ['day frame', 'light']]) {
      const ctx = createSpyCanvasCtx();
      renderer.renderWorld(ctx, 2400, 1600, simState, cam, { theme });
      const draws = ctx.calls.drawImage;

      const baseDraws = draws.filter((d) => d.name === 'base-cache');
      assert.equal(baseDraws.length, 1, `${pass}: exactly one base blit per frame`);
      assert.equal(draws[0].name, 'base-cache', `${pass}: the base is the first image drawn`);
      assert.equal(baseDraws[0].quality, 'medium', `${pass}: the base blit must not resample at high`);
      assert.deepEqual(baseDraws[0].args, [0, 0], `${pass}: the base lands at the world origin`);

      const maskDraws = draws.filter((d) => d.name.startsWith('mask:'));
      assert.equal(maskDraws.length, DIORAMA_MASKS.length, `${pass}: all 10 masks draw`);
      for (const d of maskDraws) {
        assert.equal(d.quality, 'medium', `${pass}: ${d.name} must resample like the base under it`);
        const m = DIORAMA_MASKS.find((mask) => d.name.startsWith(`mask:${mask.id}:`));
        const box = getDioramaMaskSourceBox(m);
        assert.deepEqual(d.args, [m.x - box.x, m.y - box.y, m.w, m.h, m.x, m.y, m.w, m.h], `${pass}: ${m.id} is read out of its source box and lands 1:1 on its rectangle`);
      }

      const others = draws.filter((d) => d.name !== 'base-cache' && !d.name.startsWith('mask:'));
      assert.ok(others.some((d) => d.name.startsWith('rig:')), `${pass}: seated characters draw through the rig bank`);
      assert.ok(others.some((d) => d.name.startsWith('prop:')), `${pass}: desks and tabletop props draw`);
      for (const d of others) {
        assert.equal(d.quality, 'high', `${pass}: ${d.name} drawn after the base must stay at high`);
      }
      // Every draw after the last mask is back at high: the quality switch never leaks out of the building layer
      const lastMaskIdx = draws.map((d) => d.name.startsWith('mask:')).lastIndexOf(true);
      assert.ok(draws.slice(lastMaskIdx + 1).every((d) => d.quality === 'high'), `${pass}: quality restored after the masks`);
      assert.equal(ctx.imageSmoothingQuality, 'high', `${pass}: the context is left at high`);
    }
    // The master is copied into the cache once per theme, never per frame
    assert.deepEqual(offscreenDraws, ['openplan:night', 'openplan:day']);
    renderer.dispose();

    // Without an offscreen surface the master image itself is the per-frame blit: same rule
    globalThis.OffscreenCanvas = undefined;
    const direct = createOfficeRenderer({ assets, rigAssets: mockRigBank });
    const directCtx = createSpyCanvasCtx();
    direct.renderWorld(directCtx, 2400, 1600, simState, cam, { theme: 'dark' });
    const master = directCtx.calls.drawImage.filter((d) => d.name === 'openplan:night');
    assert.equal(master.length, 1);
    assert.equal(master[0].quality, 'medium');
    assert.ok(directCtx.calls.drawImage.filter((d) => d.name.startsWith('rig:')).every((d) => d.quality === 'high'));
    direct.dispose();
  } finally {
    if (hadOffscreen) globalThis.OffscreenCanvas = prevOffscreen;
    else delete globalThis.OffscreenCanvas;
  }
});

test('office-render: renderWorld runs cleanly across dark/light themes, 3 blueprints, 0..18 projects, floorIndex=1, SRE DEPLOYED & Desk Counters', () => {
  const renderer = createOfficeRenderer({ disableHdAssets: true });
  const matrix = [
    { bp: BUILTIN_BLUEPRINTS['software-factory'], isSoftwareFactory: true, counts: [0, 1, 6, 15, 18] },
    { bp: BUILTIN_BLUEPRINTS['ops-desk'], isSoftwareFactory: false, counts: [0, 4, 12] },
    { bp: BUILTIN_BLUEPRINTS['content-studio'], isSoftwareFactory: false, counts: [0, 4, 8] },
  ];

  for (const entry of matrix) {
    for (const count of entry.counts) {
      for (const theme of ['dark', 'light']) {
        const simState = buildRichSimState(entry.bp, count, entry.isSoftwareFactory, {
          deployFlash: entry.isSoftwareFactory ? 50 : 0,
          floorIndex: count > 15 ? 1 : 0,
        });
        const fplan = simState.floorplan;
        const cam = createCameraState({
          worldW: fplan.worldW,
          worldH: fplan.worldH,
          viewW: 1600,
          viewH: 1200,
          x: fplan.worldW * 0.5,
          y: fplan.worldH * 0.5,
          zoom: 0.72,
        });
        const ctx = createSpyCanvasCtx();
        const firstProj = fplan.rooms.find((r) => r.kind === 'project');

        renderer.renderWorld(ctx, 1600, 1200, simState, cam, {
          theme,
          hoverRoomId: 'lounge',
          selectedRoomId: firstProj ? firstProj.id : 'boss',
          showPathPreview: true,
          showWalkways: count === 6,
        });

        assert.ok(ctx.calls.fillRect.length > 60, `${entry.bp.id}[p=${count}][${theme}] drew too few fillRects`);
        assert.equal(ctx.calls.saveCount, ctx.calls.restoreCount, 'save/restore calls must remain balanced');
        assert.ok(ctx.calls.translate.length >= 2, 'camera transform translate must be invoked');
        assert.ok(ctx.calls.scale.length >= 1, 'camera transform scale must be invoked');
        assert.equal(ctx.calls.fillRect[0].fillStyle, OFFICE_PALETTES[theme].backdrop);

        const hasDeployedBanner = ctx.calls.fillText.some((t) => t.text === 'DEPLOYED');
        assert.equal(hasDeployedBanner, entry.isSoftwareFactory, `${entry.bp.id}[p=${count}][${theme}] DEPLOYED banner mismatch`);
        assert.ok(ctx.calls.fillText.some((t) => t.text === '送達 +1'), 'expected floating courier toast particle');
        if (count > 15) {
          assert.ok(ctx.calls.fillText.some((t) => t.text === 'F2'), 'floorIndex=1 must display F2 on Scenic Elevator');
        }
      }
    }
  }

  // Minimal fillRect-only mock canvas context and partial/empty simState must never throw
  const minCtx = createMinimalFillOnlyCtx();
  const minState = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 3, true);
  renderer.renderWorld(minCtx, 1280, 720, minState, null, { theme: 'dark', showPathPreview: false });
  assert.ok(minCtx.rectCount > 40);

  // Zero large colored selection/hover/proximity boxes drawn over rooms or desk pods on the main world canvas
  const noBoxRenderer = createOfficeRenderer({ assets: makeMockDioramaAssets() });
  const noBoxCtx = createSpyCanvasCtx();
  const fpNoBox = minState.floorplan;
  const projRoom = fpNoBox.rooms.find((r) => r.kind === 'project');
  const camNoBox = createCameraState({ worldW: fpNoBox.worldW, worldH: fpNoBox.worldH, viewW: 1600, viewH: 1200, x: fpNoBox.worldW * 0.5, y: fpNoBox.worldH * 0.5, zoom: 0.72 });
  noBoxRenderer.renderWorld(noBoxCtx, 1600, 1200, minState, camNoBox, {
    theme: 'dark',
    hoverRoomId: 'lounge',
    selectedRoomId: projRoom ? projRoom.id : 'boss',
    proximityRoomId: 'review',
    hoverElevator: true,
    hoverLoungeTv: true,
    showPathPreview: false,
  });
  const bigRoomStrokes = noBoxCtx.calls.strokeRect.filter((s) => s.w >= 140 && s.h >= 100);
  assert.equal(bigRoomStrokes.length, 0, `Expected zero large hover/selected/proximity boxes on world canvas, found: ${JSON.stringify(bigRoomStrokes)}`);

  assert.doesNotThrow(() => {
    renderer.renderWorld(createSpyCanvasCtx(), 800, 600, {}, null, {});
    renderer.renderWorld(createSpyCanvasCtx(), 800, 600, null, null, null);
  });

  renderer.dispose();
  const afterDisposeCtx = createSpyCanvasCtx();
  renderer.renderWorld(afterDisposeCtx, 800, 600, minState, null, {});
  assert.equal(afterDisposeCtx.calls.fillRect.length, 0);
});

test('office-render: Pass 3 frameless glass & south-facing pod_desk_south_fg Y-sort occlusion + Empty Chair Swap + Pass 4 256x144 Cinema TV', () => {
  const mockRigBank = Object.fromEntries(
    Object.keys(OFFICE_ASSET_MANIFEST.rig).map((k) => [k, { name: `rig:${k}`, complete: true, naturalWidth: 80, naturalHeight: 126, width: 80, height: 126 }]),
  );
  const renderer = createOfficeRenderer({ assets: makeMockDioramaAssets(), rigAssets: mockRigBank });
  const simState = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 6, true);
  const fplan = simState.floorplan;
  const smokeSpot = fplan.loungeSpots.find((s) => s.id === 'lounge_smoke_1');
  const napSpot = fplan.loungeSpots.find((s) => s.id === 'lounge_nap_1');
  const tvSpot = fplan.loungeSpots.find((s) => s.id === 'lounge_tv_1');
  const southPod = fplan.projectPods.find((p) => p.facing === 'down');
  assert.ok(southPod && southPod.hasFg, 'expected south-facing pod in 6-project office');

  // Boss seated behind Boss Suite desk (y=396 < v2_boss_desk 474 < v2_top_glass 574)
  simState.boss.x = 902;
  simState.boss.y = 396;
  simState.boss.inBossSuite = true;
  simState.boss.pose = 'boss_desk';
  simState.boss.inChair = true;
  simState.boss.avatar = composeAvatar('boss:occ', { role: 'boss', overrides: { topColor: '#aa11aa' } });

  simState.agents = [
    // Character behind frameless north SRE glass (y=1140 < v2_sre_glass 1194!)
    { id: 'ag_behind_sre_glass', x: 1740, y: 1140, facing: 'right', pose: 'walk', avatar: composeAvatar('ag_sre_bg', { overrides: { topColor: '#11ccaa' } }) },
    // Character walking IN FRONT OF TV monolith (y=860 > sortY=834!) — MUST draw AFTER Cinema TV!
    { id: 'ag_infront_tv', x: 1718, y: 860, facing: 'down', pose: 'walk', avatar: composeAvatar('ag_tv_front', { overrides: { topColor: '#ff3366' } }) },
    // Character seated behind the south desk (seat y < pod_desk_south_fg sortY=856!)
    { id: 'ag_south_pod', x: southPod.seatPoint.wx, y: southPod.seatPoint.wy, facing: 'down', pose: 'sit_type', inChair: true, seatEmotion: 'rush', seatKey: southPod.seatKey, avatar: composeAvatar('ag_south', { overrides: { characterId: 'cloud' } }) },
    { id: 'ag_smoke', x: smokeSpot.wx, y: smokeSpot.wy, facing: 'up', pose: 'smoke', avatar: composeAvatar('ag_smoke', { overrides: { topColor: '#11aa11' } }) },
    { id: 'ag_nap', x: napSpot.wx, y: napSpot.wy, facing: 'left', pose: 'nap', avatar: composeAvatar('ag_nap', { overrides: { topColor: '#1122ee' } }) },
    { id: 'ag_tv', x: tvSpot.wx, y: tvSpot.wy, facing: 'up', pose: 'tv', avatar: composeAvatar('ag_tv', { overrides: { topColor: '#ee7711' } }) },
  ];
  simState.doorOpen = { war: 0.9, boss: 0.5, review: 0.0, balcony: 0.2, sre: 1.0 };
  simState.nearbyBot = { id: 'ag_south_pod', name: 'proj_01', x: southPod.seatPoint.wx, y: southPod.seatPoint.wy };
  simState.couriers = [];

  const cam = createCameraState({ worldW: fplan.worldW, worldH: fplan.worldH, viewW: 2400, viewH: 1600, x: 1120, y: 736, zoom: 1.0 });

  const timeline = [];
  const seqCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '10px monospace',
    save() {},
    restore() {},
    translate(x, y) {
      timeline.push({ kind: 'translate', x, y });
    },
    scale() {},
    rotate() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    ellipse() {},
    fill() {
      timeline.push({ kind: 'fill', fill: this.fillStyle });
    },
    stroke() {},
    fillRect(x, y, w, h) {
      timeline.push({ kind: 'rect', fill: this.fillStyle, x, y, w, h });
    },
    drawImage(img, ...args) {
      timeline.push({ kind: 'img', name: img?.name || '', args });
    },
    fillText(text, x, y) {
      timeline.push({ kind: 'text', text: String(text), x, y });
    },
  };

  renderer.renderWorld(seqCtx, 2400, 1600, simState, cam, { theme: 'dark' });

  const maskById = Object.fromEntries(DIORAMA_MASKS.map((m) => [m.id, m]));
  assert.ok(simState.boss.y < maskById.v2_boss_desk.sortY, 'Boss seated behind desk must sort before v2_boss_desk');
  assert.ok(simState.boss.y < maskById.v2_top_glass.sortY, 'Boss inside glass suite must sort before v2_top_glass');
  assert.ok(1140 < maskById.v2_sre_glass.sortY, 'Walker behind SRE glass must sort strictly before v2_sre_glass');
  assert.ok(napSpot.wy < maskById.v2_nap_blanket.sortY, 'Sleeper must sort before v2_nap_blanket');
  assert.ok(tvSpot.wy < maskById.v2_sofa_backrest.sortY, 'TV watcher must sort before v2_sofa_backrest');
  assert.ok(maskById.v2_coffee_bar.sortY < 862, 'v2_coffee_bar must sort behind all 3 coffee barstools (y>=862)');
  assert.ok(southPod.seatPoint.wy < southPod.fgSortY, 'South-front seated agent must sort before pod_desk_south_fg');

  // Verify actual draw timeline order: desk base (Pass 2) -> south-facing Chair-Actor -> pod_desk_south_fg tabletop
  const southAgentIdx = timeline.findIndex((e) => e.kind === 'img' && e.name === 'rig:chair_actions/cloud_rush_down');
  const isSouthPodDraw = (e, name) => e.kind === 'img' && e.name === name
    && e.args[0] === southPod.podRect.x && e.args[1] === southPod.podRect.y;
  const southBaseIdx = timeline.findIndex((e) => isSouthPodDraw(e, 'prop:pod_desk_south_night'));
  const southFgIdx = timeline.findIndex((e) => isSouthPodDraw(e, 'prop:pod_desk_south_fg_night'));
  assert.ok(southBaseIdx >= 0 && southBaseIdx < southAgentIdx, 'South desk base (legs + shadow) must draw BEFORE the seated agent');
  assert.ok(southAgentIdx >= 0 && southFgIdx > southAgentIdx, 'South-front agent must draw strictly BEFORE pod_desk_south_fg');

  // Verify behind-SRE-glass walker at (1740, 1140) draws STRICTLY BEFORE v2_sre_glass (sortY=1194)!
  const behindSreIdx = timeline.findIndex((e) => e.kind === 'rect' && Math.abs(e.x - 1740) <= 24 && e.y >= 1070 && e.y <= 1148);
  const sreGlassIdx = timeline.findIndex((e) => e.kind === 'img' && e.name === 'mask:v2_sre_glass:night');
  assert.ok(behindSreIdx >= 0 && sreGlassIdx > behindSreIdx, 'Walker behind SRE glass must draw strictly BEFORE v2_sre_glass');

  // Verify Cinema TV is Y-sorted in Pass 3 at sortY = 834 so characters walking IN FRONT of the TV wall (y=860 > 834) draw STRICTLY AFTER the TV!
  const tvDrawIdx = timeline.findIndex((e) => e.kind === 'text' && e.text.includes('YouTube 劇院電視'));
  const frontOfTvWalkerIdx = timeline.findIndex((e) => e.kind === 'rect' && Math.abs(e.x - 1718) <= 24 && e.y >= 780 && e.y <= 870);
  const tvMonolithIdx = timeline.findIndex((e) => e.kind === 'img' && e.name === 'mask:v2_tv_monolith:night');
  assert.ok(tvDrawIdx >= 0, 'Cinema TV must be rendered in Pass 3');
  assert.ok(tvMonolithIdx >= 0 && tvDrawIdx > tvMonolithIdx, 'Cinema TV must draw immediately after v2_tv_monolith');
  assert.ok(frontOfTvWalkerIdx > tvDrawIdx, 'Character standing south of TV wall (y=860 > 834) MUST draw IN FRONT OF (after) Cinema TV!');
  // Verify nearbyBot prompt pill draws cleanly
  assert.ok(timeline.some((e) => e.kind === 'text' && e.text.includes('[T]')), 'nearbyBot must display [T] interaction prompt');

  // Verify Independent Empty Chair Prop Swap in Pass 3 (chair_empty_front & chair_empty_back for Back-to-Back 4-Desk Islands!)
  const rigRenderer = createOfficeRenderer({ assets: makeMockDioramaAssets(), rigAssets: mockRigBank });
  const collectChairs = (occSet) => {
    const tlog = [];
    const rCtx = {
      fillStyle: '', strokeStyle: '', lineWidth: 1, font: '10px monospace',
      save() {}, restore() {}, translate() {}, scale() {}, rotate() {},
      beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, ellipse() {}, closePath() {}, fill() {}, stroke() {},
      fillRect() {}, fillText() {},
      drawImage(img) { tlog.push(img?.name || ''); },
    };
    simState.occupiedSeatKeys = occSet;
    rigRenderer.renderWorld(rCtx, 2400, 1600, simState, cam, { theme: 'dark' });
    return tlog.filter((n) => (
      n === 'rig:furniture/chair_empty_back' ||
      n === 'rig:furniture/chair_empty_front' ||
      n === 'rig:furniture/chair_empty_left' ||
      n === 'rig:furniture/exec_backrest'
    ));
  };
  const chairsVacant = collectChairs(new Set());
  assert.equal(chairsVacant.length, fplan.decoupledSeats.length, 'Every vacant decoupled seat (incl. empty row seats) must draw an empty chair prop');
  assert.ok(chairsVacant.includes('rig:furniture/chair_empty_front'), 'South-Front vacant pods must draw chair_empty_front');
  assert.ok(chairsVacant.includes('rig:furniture/chair_empty_back'), 'North-Back vacant pods must draw chair_empty_back');
  const sampleKeys = new Set(fplan.decoupledSeats.slice(0, 3).map((ds) => ds.seatKey));
  assert.equal(collectChairs(sampleKeys).length, chairsVacant.length - 3, 'Occupied decoupled seats must hide empty chair prop');
  rigRenderer.dispose();
  renderer.dispose();
});

test('office-render: customizable Rooftop Skyline Signboard (768,16,448,52) & 256x144 Cinema TV standby/active modes', () => {
  const renderer = createOfficeRenderer({ disableHdAssets: true });
  const simState = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 3, true);
  const fplan = simState.floorplan;
  const cam = createCameraState({ worldW: fplan.worldW, worldH: fplan.worldH, viewW: 2400, viewH: 1600, x: 1120, y: 736, zoom: 1.0 });

  const signCases = [
    DEFAULT_COMPANY_SIGN,
    { name: 'CYBER FACTORY LAB', subtitle: 'NEXT-GEN OPS', color: '#a855f7', style: 'neon' },
    { name: '星際研發總部 HQ', subtitle: '全自動軟體工廠', color: '#f59e0b', style: 'metallic' },
    { name: 'HYPER-LONG-ENTERPRISE-STUDIO', subtitle: '', color: '#22d3ee', style: 'holo' },
  ];

  for (const theme of ['dark', 'light']) {
    for (const companySign of signCases) {
      const ctx = createSpyCanvasCtx();
      ctx.shadowColor = '';
      ctx.shadowBlur = 0;
      renderer.renderWorld(ctx, 2400, 1600, simState, cam, { theme, companySign });
      assert.equal(ctx.calls.saveCount, ctx.calls.restoreCount);
      const nameCall = ctx.calls.fillText.find((t) => t.text === companySign.name);
      assert.ok(nameCall, `expected company sign name "${companySign.name}" in ${theme}/${companySign.style}`);
      assert.ok(nameCall.x >= 768 && nameCall.x <= 1216 && nameCall.y >= 16 && nameCall.y <= 68);
      if (companySign.subtitle) {
        const subCall = ctx.calls.fillText.find((t) => t.text === companySign.subtitle);
        assert.ok(subCall && subCall.x >= 768 && subCall.x <= 1216 && subCall.y >= 16 && subCall.y <= 68);
      }
      assert.ok(ctx.calls.fillText.some((t) => t.text.includes('YouTube 劇院電視')));
    }
  }

  const activeCtx = createSpyCanvasCtx();
  renderer.renderWorld(activeCtx, 2400, 1600, simState, cam, {
    theme: 'dark',
    loungeTv: { enabled: true, videoId: 'jfKfPfyJRdk', muted: true },
  });
  assert.equal(activeCtx.calls.saveCount, activeCtx.calls.restoreCount);
  assert.ok(activeCtx.calls.fillText.some((t) => t.text === 'YOUTUBE CINEMA LIVE'));
  assert.equal(activeCtx.calls.fillText.some((t) => t.text.includes('YouTube 劇院電視')), false);
  renderer.dispose();
});

test('office-render: renderMinimap draws 70x46 Cyber-Penthouse, live entity dots & camera viewport rectangle', () => {
  const renderer = createOfficeRenderer({ disableHdAssets: true });
  const simState = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 12, true);
  const fplan = simState.floorplan;
  const cam = createCameraState({ worldW: fplan.worldW, worldH: fplan.worldH, viewW: 1200, viewH: 800, x: 1120, y: 736, zoom: 0.92 });

  for (const theme of ['dark', 'light']) {
    const ctx = createSpyCanvasCtx();
    const mapW = 240;
    const mapH = 160;
    renderer.renderMinimap(ctx, mapW, mapH, simState, cam, { theme, selectedRoomId: 'boss' });

    assert.equal(ctx.calls.fillRect[0].fillStyle, OFFICE_PALETTES[theme].minimapBg);
    assert.ok(ctx.calls.fillRect.length > 25);

    const expectedVp = getMinimapViewportRect(cam, mapW, mapH);
    const vpStroke = ctx.calls.strokeRect.find(
      (s) =>
        s.strokeStyle === OFFICE_PALETTES[theme].minimapViewport &&
        Math.abs((s.x - 0.5) - Math.round(expectedVp.x)) <= 1 &&
        Math.abs((s.y - 0.5) - Math.round(expectedVp.y)) <= 1 &&
        Math.abs((s.w + 1) - Math.max(2, Math.round(expectedVp.w))) <= 2 &&
        Math.abs((s.h + 1) - Math.max(2, Math.round(expectedVp.h))) <= 2,
    );
    assert.ok(vpStroke, `minimap (${theme}) must stroke camera viewport rectangle`);
    assert.ok(ctx.calls.fillRect.some((r) => r.fillStyle === OFFICE_PALETTES[theme].minimapBlocked));
    assert.ok(ctx.calls.fillRect.some((r) => r.fillStyle === '#facc15'));
  }

  assert.doesNotThrow(() => {
    renderer.renderMinimap(createSpyCanvasCtx(), 200, 140, {}, null, {});
  });
  renderer.dispose();
});

test('office-render: hitTestWorld accurately distinguishes rooms, signboard, 256x144 TV, Scenic Elevator, agents, couriers & doc stacks', () => {
  const renderer = createOfficeRenderer({ disableHdAssets: true });
  const simState = buildRichSimState(BUILTIN_BLUEPRINTS['software-factory'], 6, true);
  const fplan = simState.floorplan;
  const canvasW = 1440;
  const canvasH = 900;
  const cam = createCameraState({ worldW: fplan.worldW, worldH: fplan.worldH, viewW: canvasW, viewH: canvasH, x: 1120, y: 736, zoom: 0.72 });
  const toScreen = (wx, wy) => worldToScreen(cam, wx, wy);

  const boss = fplan.roomsById.boss;
  const bossOpenSc = toScreen(boss.wx + 40, boss.wy + 40);
  const bossHit = renderer.hitTestWorld(simState, cam, bossOpenSc.x, bossOpenSc.y, canvasW, canvasH);
  assert.equal(bossHit.room?.id, 'boss');
  assert.equal(bossHit.kind, 'room');
  assert.equal(bossHit.stackKind, null);

  // Rooftop Skyline Signboard
  const signRect = fplan.signboardRect;
  const signSc = toScreen(signRect.x + signRect.w * 0.5, signRect.y + signRect.h * 0.5);
  const signHit = renderer.hitTestWorld(simState, cam, signSc.x, signSc.y, canvasW, canvasH);
  assert.equal(signHit.kind, 'company_sign');
  assert.deepEqual(signHit.rect, signRect);

  // HUGE 256x144 Cinema TV
  const tvRect = fplan.loungeTvRect;
  const tvSc = toScreen(tvRect.x + tvRect.w * 0.5, tvRect.y + tvRect.h * 0.5);
  const tvHit = renderer.hitTestWorld(simState, cam, tvSc.x, tvSc.y, canvasW, canvasH);
  assert.equal(tvHit.kind, 'lounge_tv');
  assert.deepEqual(tvHit.rect, tvRect);

  // Glass Scenic Elevator
  const elevRect = fplan.elevatorStation.hitRect;
  const elevSc = toScreen(elevRect.x + elevRect.w * 0.5, elevRect.y + elevRect.h * 0.5);
  const elevHit = renderer.hitTestWorld(simState, cam, elevSc.x, elevSc.y, canvasW, canvasH);
  assert.equal(elevHit.kind, 'elevator');
  assert.equal(elevHit.station?.id, 'elevator_1');

  // Suite room doc stacks (War Room)
  const warRoom = fplan.roomsById['dept:spec'];
  assert.ok(warRoom && warRoom.docStacks);
  const qSc = toScreen(warRoom.docStacks.queued.wx, warRoom.docStacks.queued.wy);
  const qHit = renderer.hitTestWorld(simState, cam, qSc.x, qSc.y, canvasW, canvasH);
  assert.equal(qHit.room?.id, warRoom.id);
  assert.equal(qHit.stackKind, 'queued');
  assert.equal(qHit.kind, 'queued_stack');

  const bSc = toScreen(warRoom.docStacks.blocked.wx, warRoom.docStacks.blocked.wy);
  const bHit = renderer.hitTestWorld(simState, cam, bSc.x, bSc.y, canvasW, canvasH);
  assert.equal(bHit.room?.id, warRoom.id);
  assert.equal(bHit.stackKind, 'blocked');
  assert.equal(bHit.kind, 'blocked_stack');

  // Open-plan pod project agent hit
  const devAgent = simState.agents.find((a) => a.id === 'agent_proj_active');
  const agSc = toScreen(devAgent.x, devAgent.y - 16);
  const agHit = renderer.hitTestWorld(simState, cam, agSc.x, agSc.y, canvasW, canvasH);
  assert.equal(agHit.agent?.id, 'agent_proj_active');
  assert.equal(agHit.room?.id, devAgent.roomId);

  // Corridor courier hit
  const reworkCourier = simState.couriers.find((c) => c.id === 'courier_rework');
  const cSc = toScreen(reworkCourier.x, reworkCourier.y - 14);
  const cHit = renderer.hitTestWorld(simState, cam, cSc.x, cSc.y, canvasW, canvasH);
  assert.equal(cHit.room, null);
  assert.equal(cHit.courier?.id, 'courier_rework');
  assert.equal(cHit.kind, 'courier');

  const emptyHit = renderer.hitTestWorld({}, cam, 100, 100, canvasW, canvasH);
  assert.equal(emptyHit.room, null);
  assert.equal(emptyHit.kind, null);
  assert.equal(emptyHit.stackKind, null);

  renderer.dispose();
});

test('office-render: SRE Server Room renders live deploy pulse & blocked alert LEDs cleanly in dark/light themes', () => {
  const renderer = createOfficeRenderer({ disableHdAssets: true });
  const bp = BUILTIN_BLUEPRINTS['software-factory'];

  for (const theme of ['dark', 'light']) {
    // 1. Live active deploy (activeCount > 0, deployFlash = 0)
    const activeState = buildRichSimState(bp, 3, true, { deployFlash: 0 });
    const sreRoom = activeState.floorplan.roomsById['dept:done'];
    assert.ok(sreRoom);
    activeState.sreDeployFlash = 0;
    activeState.roomMetrics[sreRoom.id] = {
      activeCount: 1,
      queuedCount: 0,
      blockedCount: 0,
      alertCount: 0,
      deployFlash: 0,
      isLit: true,
    };
    const cam = createCameraState({
      worldW: activeState.floorplan.worldW,
      worldH: activeState.floorplan.worldH,
      viewW: 2240,
      viewH: 1472,
      x: 1120,
      y: 736,
      zoom: 1.0,
    });

    const activeCtx = createSpyCanvasCtx();
    renderer.renderWorld(activeCtx, 2240, 1472, activeState, cam, { theme });
    assert.equal(activeCtx.calls.saveCount, activeCtx.calls.restoreCount, `active deploy (${theme}): balanced save/restore`);
    assert.ok(
      activeCtx.calls.gradients.some((g) => g.stops.some((s) => s.color.includes('34, 211, 238'))),
      `active deploy (${theme}): expected pulsing cyan console glow`,
    );
    assert.ok(
      activeCtx.calls.gradients.some((g) => g.stops.some((s) => s.color.includes('52, 211, 153'))),
      `active deploy (${theme}): expected emerald server rack activity glow`,
    );

    // 2. Blocked deploy (blockedCount > 0, activeCount = 0, deployFlash = 0) across both alert blink phases
    for (const tick of [0, 8]) {
      const blockedState = buildRichSimState(bp, 3, true, { deployFlash: 0 });
      blockedState.tick = tick;
      blockedState.sreDeployFlash = 0;
      blockedState.roomMetrics[sreRoom.id] = {
        activeCount: 0,
        queuedCount: 0,
        blockedCount: 1,
        alertCount: 1,
        deployFlash: 0,
        isLit: true,
      };
      const blockedCtx = createSpyCanvasCtx();
      renderer.renderWorld(blockedCtx, 2240, 1472, blockedState, cam, { theme });
      assert.equal(blockedCtx.calls.saveCount, blockedCtx.calls.restoreCount, `blocked deploy (${theme}, t=${tick}): balanced save/restore`);
      const hasAlertGlow = blockedCtx.calls.gradients.some(
        (g) => g.stops.some((s) => s.color.includes('239, 68, 68') || s.color.includes('245, 158, 11')),
      );
      assert.equal(hasAlertGlow, true, `blocked deploy (${theme}, t=${tick}): expected red/amber server rack alert glow`);
      const hasAlertLeds = blockedCtx.calls.fillRect.some(
        (r) => r.x >= 2000 && r.y >= 1130 && (r.fillStyle === '#ef4444' || r.fillStyle === '#f59e0b' || r.fillStyle === '#f87171'),
      );
      assert.equal(hasAlertLeds, true, `blocked deploy (${theme}, t=${tick}): expected red/amber alert LEDs on east-wall racks`);
    }
  }

  renderer.dispose();
});

test('office-render PR-D2: War Room dual desk nameplates, active amber glow vs calm idle & dual-seat hitTestWorld', () => {
  const renderer = createOfficeRenderer({ disableHdAssets: true });
  const bp = BUILTIN_BLUEPRINTS['software-factory'];
  const baseState = buildRichSimState(bp, 3, true, { deployFlash: 0 });
  const warRoom = baseState.floorplan.roomsById['dept:spec'];
  assert.ok(warRoom && warRoom.hasDualSeats);

  const dispSeat = warRoom.seats[0].seatPoint;
  const cmdSeat = warRoom.seats[1].seatPoint;
  const dispAgent = {
    id: 'agent:dept:dispatch',
    label: 'Pilot 總指揮',
    role: 'dispatcher',
    homeRoomId: warRoom.id,
    x: dispSeat.wx,
    y: dispSeat.wy,
    facing: 'down',
    pose: 'idle',
    activity: 'idle',
    inChair: true,
    avatar: composeAvatar('dept:dispatcher:dispatch', { role: 'dispatcher', accentColor: '#f59e0b' }),
  };
  const cmdAgent = {
    id: 'agent:dept:spec',
    label: '指揮官',
    role: 'commander',
    homeRoomId: warRoom.id,
    x: cmdSeat.wx,
    y: cmdSeat.wy,
    facing: 'down',
    pose: 'idle',
    activity: 'idle',
    inChair: true,
    avatar: composeAvatar('dept:commander:spec', { role: 'commander', accentColor: '#38bdf8' }),
  };
  baseState.agents = [dispAgent, cmdAgent];
  baseState.dispatcherLabel = 'Pilot 總指揮';
  baseState.dispatcherActive = false;

  const cam = createCameraState({
    worldW: baseState.floorplan.worldW,
    worldH: baseState.floorplan.worldH,
    viewW: 1200,
    viewH: 800,
    x: 450,
    y: 420,
    zoom: 1.0,
  });

  // 1. Idle state: both nameplates render cleanly, zero active amber tabletop glow
  const idleCtx = createSpyCanvasCtx();
  renderer.renderWorld(idleCtx, 1200, 800, baseState, cam, { theme: 'dark' });
  const idleTexts = idleCtx.calls.fillText.map((t) => t.text);
  assert.ok(idleTexts.some((t) => t.includes('Pilot 總指揮')), 'dispatcher desk nameplate must show dynamic dispatcherLabel');
  assert.ok(idleTexts.some((t) => t.includes('受理・分流・派工')), 'dispatcher desk nameplate must show subtitle');
  assert.ok(idleTexts.some((t) => t.includes('指揮官')), 'commander desk nameplate must show title');
  assert.ok(idleTexts.some((t) => t.includes('規劃・切 PR')), 'commander desk nameplate must show subtitle');
  const hasIdleAmberGlow = idleCtx.calls.gradients.some(
    (g) => Math.abs(g.x0 - 414) <= 4 && Math.abs(g.y0 - 414) <= 4,
  );
  assert.equal(hasIdleAmberGlow, false, 'idle Chief Dispatcher must emit ZERO active amber console glow');

  // 2. Active real signal: warm amber glow lights up Chief Dispatcher side of War Table
  dispAgent.pose = 'sit_type';
  dispAgent.activity = 'working';
  baseState.dispatcherActive = true;
  const activeCtx = createSpyCanvasCtx();
  renderer.renderWorld(activeCtx, 1200, 800, baseState, cam, { theme: 'dark', selectedAgentId: dispAgent.id });
  const hasActiveAmberGlow = activeCtx.calls.gradients.some(
    (g) => Math.abs(g.x0 - 414) <= 4 && Math.abs(g.y0 - 414) <= 4 && g.stops.some((s) => s.color.includes('245, 158, 11')),
  );
  assert.equal(hasActiveAmberGlow, true, 'active Chief Dispatcher must light up warm amber console glow');

  // 3. hitTestWorld cleanly separates both seats and both desk nameplates
  const toSc = (wx, wy) => ({
    x: (wx - cam.x) * cam.zoom + 1200 * 0.5,
    y: (wy - cam.y) * cam.zoom + 800 * 0.5,
  });
  const dSprite = toSc(dispSeat.wx, dispSeat.wy - 36);
  const cSprite = toSc(cmdSeat.wx, cmdSeat.wy - 36);
  const dPlate = toSc(394, 442);
  const cPlate = toSc(474, 442);
  assert.equal(renderer.hitTestWorld(baseState, cam, dSprite.x, dSprite.y, 1200, 800).agent?.id, 'agent:dept:dispatch');
  assert.equal(renderer.hitTestWorld(baseState, cam, cSprite.x, cSprite.y, 1200, 800).agent?.id, 'agent:dept:spec');
  assert.equal(renderer.hitTestWorld(baseState, cam, dPlate.x, dPlate.y, 1200, 800).agent?.id, 'agent:dept:dispatch');
  assert.equal(renderer.hitTestWorld(baseState, cam, cPlate.x, cPlate.y, 1200, 800).agent?.id, 'agent:dept:spec');

  renderer.dispose();
});

test('office-render hygiene: zero innerHTML, zero external URLs, zero Unicode So emoji, zero bare DOM reads', () => {
  const renderSrc = readFileSync(RENDER_FILE, 'utf8');
  assert.equal(/\binnerHTML\b/.test(renderSrc), false, 'office-render.js must not use innerHTML');
  assert.equal(/\bouterHTML\b/.test(renderSrc), false, 'office-render.js must not use outerHTML');
  assert.equal(/https?:\/\//i.test(renderSrc), false, 'office-render.js must not contain external URLs');
  assert.equal(/\p{So}/u.test(renderSrc), false, 'office-render.js must not contain Unicode So emoji/symbols');
  assert.equal(/\b(?:window|document)\./.test(renderSrc), false, 'office-render.js must not reference bare window/document');

  const testSrc = readFileSync(TEST_FILE, 'utf8');
  assert.equal(/\p{So}/u.test(testSrc), false, 'test_office_render.mjs must not contain Unicode So emoji/symbols');
  assert.equal(/https?:\/\//i.test(testSrc), false, 'test_office_render.mjs must not contain external URLs');
});
