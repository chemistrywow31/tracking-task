// PR-R3: Emergency Bounty Beacon, blocked asks answered in place (seal stamp) and the guild's palette verbs.
// Run directly: node --test tests/ui/js/test_rpg_pr_r3_command.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EMERGENCY_BEACON_ANCHOR,
  STATION_IDS,
  WORLD_STATIONS,
  findPath,
  getStation,
  isPointWalkable,
  loadWalkmaskData,
} from '../../../src/tt/ui/static/rpg/rpg-world.js';
import { SEAL_STAMP_DURATION_SEC, createRpgSim } from '../../../src/tt/ui/static/rpg/rpg-sim.js';
import {
  createCameraState,
  createRpgRenderer,
  resolveBeaconGeometry,
  resolveManifestAssets,
  sealIconPoints,
  sealStampFrameIndex,
} from '../../../src/tt/ui/static/rpg/rpg-render.js';
import { SFX_NAMES, createRpgAudio } from '../../../src/tt/ui/static/rpg/rpg-audio.js';
import {
  GUILD_VERB_STATIONS,
  answerableAsks,
  buildGuildCommandVerbs,
  createRpgCommand,
  deriveLocalTaskAsks,
  openTaskProjects,
  summarizePendingAsks,
} from '../../../src/tt/ui/static/rpg/rpg-command.js';
import { createRpgView, resolveStationInteraction } from '../../../src/tt/ui/static/rpg/rpg-view.js';
import { createFakeDocument, findAll, hasClass } from './rpg_test_dom.mjs';
import * as officeDefs from '../../../src/tt/ui/static/office/office-chrome-defs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(__dirname, '../../../src/tt/ui/static');
const RPG_DIR = resolve(STATIC_DIR, 'rpg');
const ASSETS_DIR = resolve(STATIC_DIR, 'assets/rpg');
const MANIFEST = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'manifest.json'), 'utf8'));
const WALKMASK_RAW = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));

// The four approved art files, byte for byte: SHA-256 of the file and the size in its PNG header
const PROP_ART = Object.freeze({
  'props/beacon_idle.png': { sha256: '9082d254570c92e3ea6f20c6b94fa539e5ff3a37d637554f307e82bf277cc0a9', width: 192, height: 320 },
  'props/beacon_alert.png': { sha256: '70b70d23ac5290995aaa2bade18e44dfdad4c9dbb416dd553f5e2b6d86df94f4', width: 192, height: 320 },
  'props/beacon_mask.png': { sha256: '80183c43f803652233953566da44623f13bfd5901fe106e33f50d7c231e0728d', width: 192, height: 320 },
  'props/seal_stamp_sheet.png': { sha256: '6953a2f2dc0af04de3a463917f31daa44419355d14b281257a7877d21c6ec6bc', width: 768, height: 192 },
});

// ---------------------------------------------------------------------------- helpers

function pngSize(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  assert.equal(buf.subarray(12, 16).toString('latin1'), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function recordingCtx() {
  const calls = [];
  const grad = { addColorStop() {} };
  const target = {
    calls,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowBlur: 0,
    shadowColor: '',
    filter: 'none',
    imageSmoothingEnabled: true,
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => grad;
      if (prop === 'measureText') return (s) => ({ width: String(s).length * 6 });
      if (prop === 'getImageData') return (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) });
      return (...args) => {
        calls.push({ name: prop, args, op: t.globalCompositeOperation, alpha: t.globalAlpha });
      };
    },
    set(t, prop, value) {
      t[prop] = value;
      return true;
    },
  });
}

// Images that "load" at once, so the renderer draws the real manifest entries
function withFakeImages(fn) {
  const saved = globalThis.Image;
  globalThis.Image = class FakeImage {
    set src(v) {
      this._src = String(v);
      this._mockReady = true;
      this.complete = true;
      this.width = 1;
      queueMicrotask(() => this.onload && this.onload());
    }

    get src() {
      return this._src;
    }
  };
  return Promise.resolve().then(fn).finally(() => {
    globalThis.Image = saved;
  });
}

const drawsOf = (ctx, suffix) => ctx.calls.filter((c) => c.name === 'drawImage' && String(c.args[0]?.src || '').endsWith(suffix));

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const openTask = (id, project, extra = {}) => ({
  id, project, title: `[C1] ${id}`, state: 'running', priority: 2, complexity: 'C1', stage: 'dev',
  unmet: [], unmet_deps: [], pr_ci: null, live_state: 'live', wait_for: '', ...extra,
});

const taskAsk = (taskId, project, extra = {}) => ({
  ask_id: `tt_task:${taskId}`, kind: 'tt_task', bot_name: '', item_number: null, gate_id: null, task_id: taskId,
  project, title: `Decide ${taskId}`, context: '等你拍板', question: `Which way for ${taskId}?`, options: [],
  updated_at: 100, can_answer: true, snoozed: false, state: 'decision', linked_task_ids: [], ...extra,
});

const itemAsk = (bot, n, project, extra = {}) => ({
  ask_id: `runner_item:${bot}:${n}`, kind: 'runner_item', bot_name: bot, item_number: n, gate_id: null, task_id: null,
  project, title: `Item ${n}`, context: '', question: 'Ship or hold?',
  options: [
    { label: 'Ship it', detail: 'go now', recommended: true, group_index: 0 },
    { label: 'Hold', detail: '', recommended: false, group_index: 0 },
  ],
  updated_at: 200, can_answer: true, snoozed: false, state: 'open', linked_task_ids: [], ...extra,
});

// A blocked-asks backend the tests script by hand: each GET takes the next queued answer (or the live list)
function makeAskBackend(initial = []) {
  const state = { asks: initial.slice(), gets: [], posts: [], getQueue: [], postQueue: [], failGets: false };
  const callApi = async (path, body) => {
    if (path.startsWith('/api/office/blocked-asks/answer')) {
      state.posts.push(JSON.parse(JSON.stringify(body)));
      if (state.postQueue.length > 0) return state.postQueue.shift()(body);
      state.asks = state.asks.filter((a) => a.ask_id !== body.ask_id);
      return { ok: true, ask_id: body.ask_id, kind: body.kind, delivery: 'recorded', bot_name: body.bot_name || '', replayed: false };
    }
    if (path.startsWith('/api/office/blocked-asks')) {
      state.gets.push(path);
      if (state.getQueue.length > 0) return state.getQueue.shift()();
      if (state.failGets) return { ok: false, offline: true, message: 'offline' };
      return { ok: true, runner_available: true, partial: false, asks: state.asks.slice() };
    }
    return { ok: true };
  };
  return { state, callApi };
}

function makeController({ backend, sim = null, tasks = [], clock = null, actions = {} } = {}) {
  const { doc } = createFakeDocument(recordingCtx);
  const toasts = [];
  const worlds = [];
  const stamps = [];
  const fakeSim = sim || {
    setPendingAsks: (s) => worlds.push(s),
    playSealStamp: () => { stamps.push(1); return {}; },
  };
  const changes = [];
  const command = createRpgCommand({
    doc,
    sim: fakeSim,
    callApi: backend.callApi,
    showToast: (msg) => toasts.push(msg),
    getTasks: () => tasks,
    onChange: (n) => changes.push(n),
    actions,
    now: clock ? () => clock.t : undefined,
  });
  const body = doc.createElement('div');
  return { doc, command, toasts, worlds, stamps, changes, body };
}

function mountView({ tasks = [], asks = [], registered = null } = {}) {
  const { container, doc, winListeners } = createFakeDocument(recordingCtx);
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, fetch: globalThis.fetch };
  let frame = null;
  globalThis.requestAnimationFrame = (fn) => { frame = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = null; };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/walkmask.json')) return { ok: true, json: async () => JSON.parse(JSON.stringify(WALKMASK_RAW)) };
    return { ok: false, json: async () => ({}) };
  };
  const backend = makeAskBackend(asks);
  const calls = [];
  const view = createRpgView({
    container,
    api: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/rpg/state') {
        return { ok: true, player: { name: 'Master', class_id: 'street_blade', xp: 400, gold: 120, crystals: 15 }, adventurers: [], bestiary: { species: [] }, leaderboard: [], recent_ledger: [] };
      }
      if (path.startsWith('/api/office/blocked-asks')) return backend.callApi(path, body);
      return { ok: true, skills: [], species: [], adventurers: [], recent_ledger: [] };
    },
    getTasks: () => tasks,
    onRegisterCommands: registered ? (provider) => registered.push(provider) : null,
  });
  const root = view.mount();
  let ts = 1000;
  let closed = false;
  return {
    view,
    root,
    doc,
    backend,
    calls,
    sim: root._rpgDebug.sim,
    camera: root._rpgDebug.camera,
    command: root._rpgDebug.command,
    settle: () => tick(30),
    frames(n) {
      for (let i = 0; i < n; i += 1) {
        ts += 16.667;
        assert.equal(typeof frame, 'function', 'the frame loop is scheduled');
        frame(ts);
      }
    },
    key(type, code) {
      const ev = { type, code, repeat: false, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {} };
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
    toast: () => findAll(root, hasClass('rpg-toast'))[0]?.textContent || '',
    answerPosts: () => calls.filter((c) => c.path.startsWith('/api/office/blocked-asks/answer')),
    close() {
      if (closed) return;
      closed = true;
      view.unmount();
      globalThis.requestAnimationFrame = saved.raf;
      globalThis.cancelAnimationFrame = saved.caf;
      globalThis.fetch = saved.fetch;
    },
  };
}

// ============================================================================
// 1. Art: four approved files, byte for byte, all registered, none unused
// ============================================================================

test('PR-R3 art: the four prop PNGs are the approved bytes (SHA-256 + header size) and the manifest registers exactly them', () => {
  for (const [rel, want] of Object.entries(PROP_ART)) {
    const buf = readFileSync(resolve(ASSETS_DIR, rel));
    assert.equal(createHash('sha256').update(buf).digest('hex'), want.sha256, `${rel} sha256`);
    assert.deepEqual(pngSize(buf), { width: want.width, height: want.height }, `${rel} size`);
  }
  const onDisk = readdirSync(resolve(ASSETS_DIR, 'props')).sort();
  // (the project banner PR-R4 added is pinned byte for byte in test_rpg_pr_r4_lod_layout.mjs)
  assert.deepEqual(onDisk, ['beacon_alert.png', 'beacon_idle.png', 'beacon_mask.png', 'project_banner_gray.png', 'seal_stamp_sheet.png']);

  const beacon = MANIFEST.props.emergency_beacon;
  const seal = MANIFEST.props.seal_stamp;
  assert.deepEqual([beacon.idle, beacon.alert, beacon.mask, seal.file].sort(), Object.keys(PROP_ART).sort());
  assert.deepEqual([beacon.width, beacon.height, beacon.scale, beacon.anchorY], [192, 320, 0.5, 0.9781]);
  assert.deepEqual([seal.frameWidth, seal.frameHeight, seal.frames, seal.durationSec], [192, 192, 4, 0.65]);
  assert.equal(seal.frameWidth * seal.frames, PROP_ART['props/seal_stamp_sheet.png'].width, 'four frames fill the sheet');
  // The position has one home (rpg-world.js); the manifest does not repeat it
  assert.equal('x' in beacon || 'y' in beacon || 'sortY' in beacon, false);

  const resolved = resolveManifestAssets(MANIFEST);
  assert.equal(resolved.ok, true, resolved.missing.join(','));
  for (const rel of Object.keys(PROP_ART)) assert.ok(resolved.files.includes(rel), `${rel} is loaded`);
  // Every prop on disk is one the manifest loads (no dead PNG), the PR-R4 banner included
  for (const name of onDisk) assert.ok(resolved.files.includes(`props/${name}`), `${name} is used`);
  assert.equal(MANIFEST.props.project_banner.file, 'props/project_banner_gray.png');
  // The nine painted foreground masks are untouched
  assert.equal(MANIFEST.masks.length, 9);
  // A manifest from before PR-R3 (no props section) is still complete
  const { props: _props, ...older } = MANIFEST;
  assert.equal(resolveManifestAssets(older).ok, true);
});

// ============================================================================
// 2. Beacon: one position, on walkable ground, drawn with a Y-sorted foreground
// ============================================================================

test('PR-R3 beacon: the station sits at (956, 932) on the painted map, reachable, with E in reach of its forecourt', () => {
  assert.deepEqual({ ...EMERGENCY_BEACON_ANCHOR }, { x: 956, y: 932 });
  const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
  const beacon = getStation(world, 'emergency_beacon');
  assert.deepEqual([beacon.x, beacon.y], [956, 932]);
  assert.equal(beacon.role, 'emergency');
  assert.equal(beacon.nameZh, '緊急懸賞信標');
  assert.ok(world.stationIds.includes('emergency_beacon'));
  assert.equal(Object.prototype.hasOwnProperty.call(WALKMASK_RAW.stations, 'emergency_beacon'), false, 'walkmask.json itself is unchanged');
  assert.equal(isPointWalkable(world, beacon.standX, beacon.standY, 6), true, 'the forecourt is open ground');
  assert.ok(Math.hypot(beacon.standX - beacon.x, beacon.standY - beacon.y) <= beacon.interactRadius, 'E reaches from the forecourt');
  const board = getStation(world, 'bounty_board');
  const path = findPath(world, { x: board.standX, y: board.standY }, { x: beacon.standX, y: beacon.standY }, { clearance: 6 });
  assert.ok(Array.isArray(path) && path.length > 0, 'a hero can walk from the board to the beacon');

  // The procedural world has one too, so the view works before (or without) the painted walkmask
  assert.ok(STATION_IDS.includes('emergency_beacon'));
  assert.equal(WORLD_STATIONS.emergency_beacon.role, 'emergency');

  // The sprite's base anchor lands on the station point: 96 x 160 on screen, base at 97.81% of its height
  const geo = resolveBeaconGeometry(beacon, MANIFEST.props.emergency_beacon);
  assert.deepEqual([geo.w, geo.h, geo.left], [96, 160, 908]);
  assert.ok(Math.abs(geo.top + 160 * 0.9781 - 932) < 1e-9);
  assert.ok(geo.crystalY > geo.top && geo.crystalY < geo.top + 60, 'the crystal is at the top of the tower');

  // The simulation hands the renderer the same point
  const sim = createRpgSim({ world, seed: 5, enableWildSpawner: false });
  assert.deepEqual(sim.getSnapshot().beacon, { id: 'emergency_beacon', x: 956, y: 932, standX: beacon.standX, standY: beacon.standY, pendingCount: 0, alert: false });
});

test('PR-R3 beacon: idle draws the idle tower and its mask in the Y-sort; alert draws the alert tower and a mask-shaped cut of it', async () => {
  await withFakeImages(async () => {
    const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
    const sim = createRpgSim({ world, seed: 5, enableWildSpawner: false });
    const renderer = createRpgRenderer({ assetBase: '/static/assets/rpg' });
    renderer.setManifest(JSON.parse(JSON.stringify(MANIFEST)));
    await renderer.loadAssets();
    const camera = createCameraState({ x: 956, y: 900, zoom: 1 });
    const geo = resolveBeaconGeometry(EMERGENCY_BEACON_ANCHOR, MANIFEST.props.emergency_beacon);
    const dest = (c) => c.args.slice(-4);

    // Idle: whole tower first (under the actors), then the mask at the beacon's own place in the Y-sort
    const idleCtx = recordingCtx();
    const idleStats = renderer.render(idleCtx, sim.getSnapshot(), camera, 1280, 720, { world });
    assert.equal(idleStats.beaconAlert, false);
    assert.equal(idleStats.beaconForeground, true);
    const idleBase = drawsOf(idleCtx, 'props/beacon_idle.png');
    const idleMask = drawsOf(idleCtx, 'props/beacon_mask.png');
    assert.equal(idleBase.length, 1);
    assert.equal(idleMask.length, 1);
    assert.deepEqual(dest(idleBase[0]), [geo.left, geo.top, 96, 160]);
    assert.deepEqual(dest(idleMask[0]), [geo.left, geo.top, 96, 160]);
    assert.ok(idleCtx.calls.indexOf(idleBase[0]) < idleCtx.calls.indexOf(idleMask[0]), 'base below, mask above');
    assert.equal(drawsOf(idleCtx, 'props/beacon_alert.png').length, 0);

    // Alert: the mask file carries the idle colours, so it is never drawn over an alert tower. Without an
    // offscreen canvas the rows above the mask's cut line stand in for it.
    sim.setPendingAsks({ count: 2, projectIds: ['alpha'], taskIds: [] });
    const alertCtx = recordingCtx();
    const alertStats = renderer.render(alertCtx, sim.getSnapshot(), camera, 1280, 720, { world });
    assert.equal(alertStats.beaconAlert, true);
    assert.equal(alertStats.beaconForeground, true);
    const alertDraws = drawsOf(alertCtx, 'props/beacon_alert.png');
    assert.equal(alertDraws.length, 2, 'whole alert tower + its upper body in the Y-sort');
    assert.deepEqual(dest(alertDraws[0]), [geo.left, geo.top, 96, 160]);
    assert.deepEqual(alertDraws[1].args.slice(1), [0, 0, 192, 260, geo.left, geo.top, 96, 130]);
    assert.equal(drawsOf(alertCtx, 'props/beacon_mask.png').length, 0, 'no teal crystal over the alert one');
    assert.equal(drawsOf(alertCtx, 'props/beacon_idle.png').length, 0);
    // The count badge is drawn with the number of pending asks
    assert.ok(alertCtx.calls.some((c) => c.name === 'fillText' && c.args[0] === '2'), 'badge shows 2');
    assert.equal(idleCtx.calls.some((c) => c.name === 'fillText' && c.args[0] === '0'), false, 'no badge while idle');

    // With an offscreen canvas: mask first, then the alert sprite kept only where the mask is opaque
    const savedOffscreen = globalThis.OffscreenCanvas;
    const offscreenCtxs = [];
    globalThis.OffscreenCanvas = class {
      constructor(w, h) { this.width = w; this.height = h; }

      getContext() {
        const c = recordingCtx();
        offscreenCtxs.push({ canvas: this, ctx: c });
        return c;
      }
    };
    try {
      const r2 = createRpgRenderer({ assetBase: '/static/assets/rpg' });
      r2.setManifest({ ...JSON.parse(JSON.stringify(MANIFEST)), paperdoll: MANIFEST.paperdoll });
      await r2.loadAssets();
      const ctx2 = recordingCtx();
      // Only the beacon in the scene: nothing else needs an offscreen canvas
      const snap = { ...sim.getSnapshot(), heroes: [], monsters: [], npcs: [], bountyScrolls: [] };
      snap.player = { ...snap.player, alive: false };
      r2.render(ctx2, snap, camera, 1280, 720, { world });
      const cut = offscreenCtxs.find((o) => o.canvas.width === 192 && o.canvas.height === 320);
      assert.ok(cut, 'a 192x320 offscreen canvas was made for the alert foreground');
      const cutDraws = cut.ctx.calls.filter((c) => c.name === 'drawImage');
      assert.equal(cutDraws.length, 2);
      assert.ok(cutDraws[0].args[0].src.endsWith('props/beacon_mask.png'));
      assert.equal(cutDraws[0].op, 'source-over');
      assert.ok(cutDraws[1].args[0].src.endsWith('props/beacon_alert.png'));
      assert.equal(cutDraws[1].op, 'source-in', 'the alert sprite is clipped to the mask');
      const fg = ctx2.calls.filter((c) => c.name === 'drawImage' && c.args[0] === cut.canvas);
      assert.equal(fg.length, 1);
      assert.deepEqual(fg[0].args.slice(1), [geo.left, geo.top, 96, 160]);
      r2.dispose();
    } finally {
      globalThis.OffscreenCanvas = savedOffscreen;
    }

    // A click on the tower hits the beacon; a click on an actor in front of it still hits the actor
    const hitTower = renderer.hitTestWorld(sim.getSnapshot(), 956, 860);
    assert.equal(hitTower?.kind, 'beacon');
    assert.equal(renderer.hitTestWorld(sim.getSnapshot(), 956 + 80, 860), null);
    renderer.dispose();
  });
});

test('PR-R3 beacon: a waiting adventurer keeps its seal icon clear: the next nameplate is placed above the icon, not on it', () => {
  const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
  const beacon = getStation(world, 'emergency_beacon');
  const camera = createCameraState({ x: 956, y: 900, zoom: 1 });
  // The plates of one frame, in draw order: [x, y, w] of every 15 px high nameplate box
  const platesOf = (waiting) => {
    const sim = createRpgSim({ world, seed: 5, enableWildSpawner: false });
    sim.syncTasks([openTask('t-plan', 'alpha', { state: 'ready', stage: 'plan', live_state: 'idle' })]);
    if (waiting) sim.setPendingAsks({ count: 1, projectIds: ['alpha'], taskIds: [] });
    const hero = sim.heroes.get('alpha');
    hero.x = beacon.standX;
    hero.y = beacon.standY;
    // The Guild Master stands right beside it, a little nearer the camera: its plate is placed after the hero's
    sim.player.x = beacon.standX + 12;
    sim.player.y = beacon.standY + 8;
    const renderer = createRpgRenderer({ assetBase: '/static/assets/rpg' });
    const ctx = recordingCtx();
    renderer.render(ctx, sim.getSnapshot(), camera, 1280, 720, { world });
    renderer.dispose();
    const plates = ctx.calls.filter((c) => c.name === 'strokeRect' && c.args[3] === 15 && c.args[2] >= 44 && c.args[2] <= 116);
    const icons = ctx.calls.filter((c) => c.name === 'strokeRect' && c.args[2] === 20 && c.args[3] === 20);
    return { plates: plates.map((c) => c.args), icons: icons.map((c) => c.args) };
  };
  const plain = platesOf(false);
  const waiting = platesOf(true);
  assert.equal(plain.plates.length, 2);
  assert.equal(waiting.plates.length, 2);
  assert.equal(plain.icons.length, 0);
  assert.equal(waiting.icons.length, 1, 'one seal icon, for the adventurer that waits');
  const [heroPlate, masterPlate] = waiting.plates;
  const icon = waiting.icons[0];
  assert.deepEqual(heroPlate, plain.plates[0], 'the waiting adventurer keeps its own plate where it was');
  assert.ok(icon[1] + icon[3] <= heroPlate[1] + 2, 'the icon sits above its plate');
  const overlaps = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  // The icon bobs by up to 2 px: test the box it can ever occupy
  const iconBox = [icon[0], icon[1] - 4, icon[2], icon[3] + 8];
  assert.equal(overlaps(masterPlate, iconBox), false, 'the Guild Master plate does not cover the icon');
  assert.equal(overlaps(masterPlate, heroPlate), false);
  assert.ok(masterPlate[1] < plain.plates[1][1], 'it moved further up to make room');
});

// ============================================================================
// 3. Simulation: who waits by the beacon, and the Guild Master's seal
// ============================================================================

test('PR-R3 sim: a project with a pending ask sends its adventurer to the beacon unless it is fighting, and lets it go at once', () => {
  const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
  const sim = createRpgSim({ world, seed: 9, enableWildSpawner: false });
  const tasks = [
    openTask('t-plan', 'alpha', { state: 'ready', stage: 'plan', live_state: 'idle' }),
    openTask('t-dev', 'beta', { state: 'running', stage: 'dev' }),
    openTask('t-none', 'gamma', { state: 'ready', stage: 'plan', live_state: 'idle' }),
  ];
  sim.syncTasks(tasks);
  const hero = (id) => sim.heroes.get(id);
  const before = { alpha: hero('alpha').state, beta: hero('beta').state, gamma: hero('gamma').state };
  assert.equal(before.alpha, 'grab_bounty');

  sim.setPendingAsks({ count: 2, projectIds: ['alpha', 'beta'], taskIds: ['t-plan'] });
  assert.equal(hero('alpha').state, 'await_decision');
  assert.equal(hero('alpha').awaitingAsk, true);
  assert.equal(hero('gamma').state, before.gamma, 'a project nobody asks about carries on');
  assert.equal(hero('gamma').awaitingAsk, false);
  // The seal icon follows the ask, in a fight or not; only the walk to the beacon waits for the fight to end
  assert.equal(hero('beta').awaitingAsk, true);
  if (before.beta === 'fighting') assert.equal(hero('beta').state, 'fighting');
  const monsters = [...sim.monsters.values()].filter((m) => m.track === 'real');
  assert.equal(monsters.find((m) => m.taskId === 't-plan').askPending, true);
  assert.equal(monsters.find((m) => m.taskId === 't-dev').askPending, false);
  assert.deepEqual([sim.getSnapshot().beacon.alert, sim.getSnapshot().beacon.pendingCount], [true, 2]);

  // The task feed rewrites hero.state on every tick: the wait survives it
  sim.syncTasks(tasks);
  assert.equal(hero('alpha').state, 'await_decision');

  // It walks to the forecourt and stands there
  const beacon = getStation(world, 'emergency_beacon');
  for (let i = 0; i < 60 * 40; i += 1) sim.step(1 / 60);
  assert.ok(Math.hypot(hero('alpha').x - beacon.standX, hero('alpha').y - beacon.standY) <= 60, 'alpha waits on the forecourt');

  // Answered: icons off and the adventurer back on its mission in the same call, before any new task feed
  sim.setPendingAsks({ count: 0, projectIds: [], taskIds: [] });
  assert.equal(hero('alpha').awaitingAsk, false);
  assert.equal(hero('alpha').state, before.alpha);
  assert.equal(monsters.find((m) => m.taskId === 't-plan').askPending, false);
  assert.equal(sim.getSnapshot().beacon.alert, false);

  // The demo plays with the real project names: while it runs nobody is pulled out of it, and the beacon still
  // tells the truth about what waits
  const staged = createRpgSim({ world, seed: 9, enableWildSpawner: false });
  staged.syncTasks([openTask('g-1', 'gamma', { state: 'ready', stage: 'plan', live_state: 'idle' })]);
  staged.setPendingAsks({ count: 1, projectIds: ['gamma'], taskIds: ['g-1'] });
  assert.equal(staged.heroes.get('gamma').state, 'await_decision');
  staged.startDemoScenario();
  assert.ok(staged.heroes.get('gamma'), 'the demo has a gamma of its own');
  for (let i = 0; i < 120; i += 1) staged.step(1 / 30);
  staged.setPendingAsks({ count: 1, projectIds: ['gamma'], taskIds: ['g-1'] });
  for (const h of staged.heroes.values()) {
    assert.notEqual(h.state, 'await_decision', `${h.projectId} stays in the demo`);
    assert.equal(h.awaitingAsk, false);
  }
  assert.equal(staged.getSnapshot().beacon.pendingCount, 1);
  staged.stopDemoScenario();
  staged.syncTasks([openTask('g-1', 'gamma', { state: 'ready', stage: 'plan', live_state: 'idle' })]);
  assert.equal(staged.heroes.get('gamma').state, 'await_decision', 'back from the demo, it waits by the beacon again');

  // Before the asks feed has answered, a task's own state decides the monster's icon
  const fresh = createRpgSim({ world, seed: 9, enableWildSpawner: false });
  fresh.syncTasks([openTask('t-own', 'delta', { wait_for: 'owner' })]);
  const own = [...fresh.monsters.values()].find((m) => m.taskId === 't-own');
  assert.equal(own.askPending, Boolean(own.awaitingDecision));
});

test('PR-R3 sim: the seal is one 0.65 s effect with the Guild Master in a cast pose, beside it when near and on the forecourt when far', () => {
  const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
  const sim = createRpgSim({ world, seed: 3, enableWildSpawner: false });
  const beacon = getStation(world, 'emergency_beacon');
  assert.equal(SEAL_STAMP_DURATION_SEC, 0.65);

  sim.player.x = beacon.standX - 40;
  sim.player.y = beacon.standY;
  sim.drainEvents();
  const near = sim.playSealStamp();
  assert.equal(near.near, true);
  assert.equal(sim.player.pose, 'cast');
  assert.equal(sim.player.facing, 1, 'the Guild Master turns to the beacon');
  assert.ok(Math.abs(near.x - (sim.player.x + 58)) < 1e-9 && near.y < sim.player.y, 'the seal lands in front of the Guild Master');
  assert.ok(near.x - 48 > sim.player.x, 'and clear of it: the 96 px seal does not cover the cast pose');
  const ev = sim.drainEvents();
  const stamps = ev.vfx.filter((v) => v.type === 'seal_stamp');
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].durationSec, 0.65);
  assert.equal(ev.sfx.filter((s) => s.type === 'seal_stamp').length, 1);
  for (let i = 0; i < 30; i += 1) sim.step(1 / 60);
  assert.equal(sim.player.pose, 'cast', 'still casting at 0.5 s');
  for (let i = 0; i < 12; i += 1) sim.step(1 / 60);
  assert.equal(sim.player.pose, 'idle', 'back to idle once the seal is done');

  sim.player.x = 300;
  sim.player.y = 1000;
  const far = sim.playSealStamp();
  assert.equal(far.near, false);
  assert.deepEqual([far.x, far.y], [beacon.standX, beacon.standY - 24], 'far away: the seal lands on the beacon forecourt');

  // The sound is one the audio engine knows
  const audio = createRpgAudio({ enabled: false });
  assert.equal(typeof audio.play, 'function');
  assert.ok(SFX_NAMES.includes('rally_chime'));
  assert.match(readFileSync(resolve(RPG_DIR, 'rpg-audio.js'), 'utf8'), /seal_stamp: 'rally_chime'/);
});

// ============================================================================
// 4. A2: the four frames of the seal sheet, in order, in about 0.65 s
// ============================================================================

test('PR-R3 A2: the seal sheet plays frames 0-1-2-3 (source x 0, 192, 384, 576), each for a quarter of 0.65 s, then ends', async () => {
  assert.deepEqual([0, 0.24, 0.25, 0.49, 0.5, 0.74, 0.75, 0.99, 1].map((p) => sealStampFrameIndex(p, 4)), [0, 0, 1, 1, 2, 2, 3, 3, 3]);
  assert.equal(sealIconPoints(10, 10, 7).length, 6, 'the seal icon is a hexagon');

  await withFakeImages(async () => {
    const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
    const sim = createRpgSim({ world, seed: 3, enableWildSpawner: false });
    const renderer = createRpgRenderer({ assetBase: '/static/assets/rpg' });
    renderer.setManifest(JSON.parse(JSON.stringify(MANIFEST)));
    await renderer.loadAssets();
    const camera = createCameraState({ x: 956, y: 900, zoom: 1 });
    const snap = sim.getSnapshot();

    assert.equal(renderer.render(recordingCtx(), snap, camera, 1280, 720, { world }).sealStampFrame, -1, 'nothing plays before an answer');
    renderer.ingestEvents([{ type: 'seal_stamp', x: 956, y: 936, durationSec: SEAL_STAMP_DURATION_SEC }]);

    const dt = 1 / 120;
    const seen = []; // [frame index, source x, elapsed seconds] for every rendered frame of the effect
    let elapsed = 0;
    for (let i = 0; i < 200; i += 1) {
      const ctx = recordingCtx();
      const stats = renderer.render(ctx, snap, camera, 1280, 720, { world });
      const draws = drawsOf(ctx, 'props/seal_stamp_sheet.png');
      if (stats.sealStampFrame < 0) {
        assert.equal(draws.length, 0);
        break;
      }
      assert.equal(draws.length, 1, 'one frame of the sheet per rendered frame');
      const [, sx, sy, sw, sh, dx, dy, dw, dh] = draws[0].args;
      assert.deepEqual([sy, sw, sh, dw, dh], [0, 192, 192, 96, 96], 'a whole 192 px frame at half size');
      assert.deepEqual([dx, dy], [956 - 48, 936 - 48], 'centred on the stamp point');
      assert.equal(sx, stats.sealStampFrame * 192);
      seen.push([stats.sealStampFrame, sx, elapsed]);
      renderer.stepVfx(dt);
      elapsed += dt;
    }
    const order = seen.map((s) => s[1]).filter((sx, i, arr) => i === 0 || arr[i - 1] !== sx);
    assert.deepEqual(order, [0, 192, 384, 576], 'descent, shockwave, crest bloom, embers: in order, each once');
    const lastSeen = seen[seen.length - 1][2];
    assert.ok(lastSeen > 0.6 && lastSeen < 0.66, `the effect lasts about 0.65 s (last frame at ${lastSeen.toFixed(3)} s)`);
    for (const frame of [0, 1, 2, 3]) {
      const span = seen.filter((s) => s[0] === frame).length * dt;
      assert.ok(Math.abs(span - 0.65 / 4) <= 2 * dt, `frame ${frame} is on screen for a quarter of the run (${span.toFixed(3)} s)`);
    }
    renderer.dispose();
  });
});

// ============================================================================
// 5. rpg-command.js: the office's ask rules, loaded on demand
// ============================================================================

test('PR-R3 command: the guild imports the same pure rules the office exports, without loading the office', async () => {
  const shared = await import('../../../src/tt/ui/static/rpg/shared-command-defs.js');
  assert.equal(shared.BLOCKED_ASKS_STALE_MS, 12000);
  for (const [name, value] of Object.entries(shared)) assert.equal(value, officeDefs[name], name);
  const command = readFileSync(resolve(RPG_DIR, 'rpg-command.js'), 'utf8');
  assert.match(command, /from '\.\/shared-command-defs\.js'/);
  assert.doesNotMatch(command, /import\(|office-chrome-defs/);
});

test('PR-R3 command: asks load into the world, respect the 12 s cache, refresh on demand and fall back to the task feed', async () => {
  const clock = { t: 1_000_000 };
  const backend = makeAskBackend([
    taskAsk('t1', 'alpha'),
    itemAsk('Scout', 7, 'beta', { linked_task_ids: ['t9'] }),
    taskAsk('t2', 'gamma', { can_answer: false }),
    { ask_id: 'weird:1', kind: 'mystery', project: 'zeta', title: 'x', can_answer: true },
  ]);
  const tasks = [
    openTask('t1', 'alpha', { state: 'decision', next_action: 'Pick a plan' }),
    openTask('t5', 'eps', { wait_for: 'owner' }),
    openTask('t6', 'eps', { state: 'blocked', paused: true }),
    openTask('t7', 'eta', { state: 'closed', wait_for: 'owner' }),
    openTask('t8', 'theta'),
  ];
  const c = makeController({ backend, tasks, clock });
  c.command.start();
  await tick(5);
  assert.deepEqual(backend.state.gets, ['/api/office/blocked-asks']);
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['tt_task:t1', 'runner_item:Scout:7'], 'answerable asks of a known kind, in server order');
  const world = c.worlds[c.worlds.length - 1];
  assert.equal(world.loaded, true);
  assert.equal(world.count, 2);
  assert.deepEqual(world.projectIds.sort(), ['alpha', 'beta']);
  assert.deepEqual(world.taskIds.sort(), ['t1', 't9']);
  assert.equal(c.changes[c.changes.length - 1], 2);

  // Inside the cache span nothing is fetched again: not by a task feed, not by opening the drawer
  clock.t += 11_000;
  c.command.ensureFresh();
  c.command.mountDrawer(c.body);
  await tick(5);
  assert.equal(backend.state.gets.length, 1);
  assert.equal(findAll(c.body, hasClass('rpg-ask-card')).length, 2);
  assert.match(findAll(c.body, hasClass('rpg-ask-status'))[0].textContent, /^2 件等你決定/);

  // Past it, the next task feed reads again (plain GET: the server's own cache decides)
  clock.t += 1_500;
  c.command.ensureFresh();
  await tick(5);
  assert.deepEqual(backend.state.gets, ['/api/office/blocked-asks', '/api/office/blocked-asks']);

  // The refresh button skips the server cache
  findAll(c.body, hasClass('rpg-ask-refresh'))[0].click();
  await tick(5);
  assert.equal(backend.state.gets[2], '/api/office/blocked-asks?refresh=1');

  // The asks feed goes away: the open tasks that wait on the owner stand in (decision / blocked / owner wait,
  // never a paused or closed one), and they come back from the server as soon as it answers again
  backend.state.failGets = true;
  await c.command.refresh({ force: true });
  assert.equal(c.command.getDebugState().source, 'local');
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['tt_task:t1', 'tt_task:t5']);
  assert.equal(c.command.getAsks()[0].question, 'Pick a plan');
  assert.match(findAll(c.body, hasClass('rpg-ask-status'))[0].textContent, /改列任務帳本/);
  assert.deepEqual(c.worlds[c.worlds.length - 1].projectIds.sort(), ['alpha', 'eps']);
  backend.state.failGets = false;
  await c.command.refresh();
  assert.equal(c.command.getDebugState().source, 'server');
  assert.equal(c.command.getCount(), 2);

  // Pure helpers
  assert.deepEqual(deriveLocalTaskAsks(tasks).map((a) => [a.task_id, a.kind, a.can_answer]), [['t1', 'tt_task', true], ['t5', 'tt_task', true]]);
  assert.deepEqual(answerableAsks(backend.state.asks), c.command.getAsks());
  assert.deepEqual(summarizePendingAsks([]), { count: 0, projectIds: [], taskIds: [] });
  assert.equal(c.command.asksOfProject('beta').length, 1);
  c.command.dispose();
});

test('PR-R3 command: one request id per draft (a retry reuses it), a second click sends nothing, and only the button sends', async () => {
  const backend = makeAskBackend([itemAsk('Scout', 7, 'beta'), taskAsk('t1', 'alpha')]);
  const c = makeController({ backend });
  c.command.start();
  await tick(5);
  c.command.mountDrawer(c.body);
  const cardOf = (askId) => findAll(c.body, (n) => n.dataset?.askId === askId)[0];
  const sendOf = (askId) => findAll(cardOf(askId), (n) => n.dataset?.askSend === askId)[0];
  const ITEM = 'runner_item:Scout:7';

  // The card: who asks, the question, the options with the recommended one marked, a text box, an explicit button
  const card = cardOf(ITEM);
  assert.equal(findAll(card, hasClass('rpg-ask-who'))[0].textContent, 'Scout');
  assert.equal(findAll(card, hasClass('rpg-ask-meta'))[0].textContent, 'beta · #7');
  assert.equal(findAll(card, hasClass('rpg-ask-question'))[0].textContent, 'Ship or hold?');
  const opts = findAll(card, hasClass('rpg-ask-opt'));
  assert.deepEqual(opts.map((o) => findAll(o, hasClass('rpg-ask-opt-label'))[0].textContent), ['Ship it', 'Hold']);
  assert.deepEqual(opts.map((o) => findAll(o, hasClass('rpg-ask-rec')).map((n) => n.textContent)), [['建議'], []]);
  assert.equal(findAll(card, (n) => n.tagName === 'TEXTAREA').length, 1);
  assert.equal(sendOf(ITEM).textContent, '送出回覆並喚醒');

  // Nothing picked, nothing typed: the office's own validation message, no request
  sendOf(ITEM).click();
  await tick(5);
  assert.equal(backend.state.posts.length, 0);
  assert.equal(findAll(cardOf(ITEM), hasClass('rpg-ask-error'))[0].textContent, '請先選一個選項或輸入回覆');

  // Picking an option marks it and sends nothing; picking again takes it back
  const pick = (i) => findAll(cardOf(ITEM), hasClass('rpg-ask-opt'))[i];
  pick(0).click();
  assert.equal(pick(0).getAttribute('aria-pressed'), 'true');
  pick(1).click();
  assert.deepEqual([pick(0).getAttribute('aria-pressed'), pick(1).getAttribute('aria-pressed')], ['false', 'true']);
  pick(0).click();
  assert.equal(backend.state.posts.length, 0, 'choosing is not sending');
  const text = findAll(cardOf(ITEM), (n) => n.tagName === 'TEXTAREA')[0];
  text.value = 'go ahead';
  text.dispatch('input');
  assert.equal(backend.state.posts.length, 0, 'typing is not sending');

  // First send fails on the network: the card says so and stays; the draft keeps its request id
  let releaseFirst = null;
  backend.state.postQueue.push(() => new Promise((r) => { releaseFirst = () => r({ ok: false, offline: true, message: 'offline' }); }));
  sendOf(ITEM).click();
  await tick(2);
  assert.equal(backend.state.posts.length, 1);
  assert.equal(sendOf(ITEM).disabled, true, 'the card is locked while its answer is on the way');
  assert.equal(sendOf(ITEM).textContent, '送出中');
  // A double click, and a direct second call, while the first is still out: no second request
  sendOf(ITEM).click();
  assert.equal(await c.command.submit(ITEM), false);
  assert.equal(backend.state.posts.length, 1);
  assert.deepEqual(c.command.getDebugState().sending, [ITEM]);
  releaseFirst();
  await tick(5);
  assert.match(findAll(cardOf(ITEM), hasClass('rpg-ask-error'))[0].textContent, /送出失敗/);
  assert.equal(c.command.getCount(), 2, 'a failed answer removes nothing');
  assert.equal(c.stamps.length, 0, 'and stamps nothing');
  assert.equal(findAll(cardOf(ITEM), (n) => n.tagName === 'TEXTAREA')[0].value, 'go ahead', 'the draft is kept');

  // The retry carries the same request id and the same body
  backend.state.postQueue.push(() => ({ ok: false, message: 'still down' }));
  sendOf(ITEM).click();
  await tick(5);
  assert.equal(backend.state.posts.length, 2);
  const first = backend.state.posts[0];
  assert.equal(backend.state.posts[1].request_id, first.request_id);
  assert.match(first.request_id, /^[A-Za-z0-9_][A-Za-z0-9_-]{7,63}$/);
  assert.deepEqual(backend.state.posts[1], first);
  assert.deepEqual(first, {
    kind: 'runner_item', ask_id: ITEM, selected_option: 'Ship it', answer_text: 'go ahead', request_id: first.request_id, bot_name: 'Scout', item_number: 7,
  });
  assert.equal(findAll(cardOf(ITEM), hasClass('rpg-ask-error'))[0].textContent, '送出失敗：still down');

  // A changed answer is a new draft: a new request id
  const text2 = findAll(cardOf(ITEM), (n) => n.tagName === 'TEXTAREA')[0];
  text2.value = 'go ahead, tonight';
  text2.dispatch('input');
  backend.state.postQueue.push(() => ({ ok: false, message: 'nope' }));
  sendOf(ITEM).click();
  await tick(5);
  assert.notEqual(backend.state.posts[2].request_id, first.request_id);
  assert.equal(backend.state.posts[2].answer_text, 'go ahead, tonight');

  // Re-rendering does not rebuild a card that did not change: the other card's node and text box are the same
  const otherBefore = cardOf('tt_task:t1');
  const otherText = findAll(otherBefore, (n) => n.tagName === 'TEXTAREA')[0];
  otherText.value = 'half typed';
  otherText.dispatch('input');
  c.command.renderDrawer();
  c.command.mountDrawer(c.body);
  await c.command.refresh({ force: true });
  assert.equal(cardOf('tt_task:t1'), otherBefore);
  assert.equal(findAll(cardOf('tt_task:t1'), (n) => n.tagName === 'TEXTAREA')[0], otherText);
  assert.equal(otherText.value, 'half typed');
  c.command.dispose();
});

test('PR-R3 command: an accepted answer stamps the seal once, toasts, moves the card to answered and wins over an older fetch', async () => {
  const backend = makeAskBackend([itemAsk('Scout', 7, 'beta'), taskAsk('t1', 'alpha')]);
  const c = makeController({ backend });
  c.command.start();
  await tick(5);
  c.command.mountDrawer(c.body);
  assert.equal(c.command.getCount(), 2);

  // A slow fetch is in the air when the owner answers
  let releaseStale = null;
  backend.state.getQueue.push(() => new Promise((r) => {
    releaseStale = () => r({ ok: true, runner_available: true, asks: [itemAsk('Scout', 7, 'beta'), taskAsk('t1', 'alpha')] });
  }));
  const staleFetch = c.command.refresh();
  await tick(2);

  c.command.getDraft('tt_task:t1').text = 'Plan B';
  backend.state.postQueue.push((body) => {
    backend.state.asks = backend.state.asks.filter((a) => a.ask_id !== body.ask_id);
    return { ok: true, ask_id: body.ask_id, kind: 'tt_task', task_id: 't1', project: 'alpha', delivery: 'dispatched', bot_name: 'Scout', replayed: false };
  });
  const worldsBefore = c.worlds.length;
  assert.equal(await c.command.submit('tt_task:t1'), true);
  assert.deepEqual(backend.state.posts[0], {
    kind: 'tt_task', ask_id: 'tt_task:t1', selected_option: '', answer_text: 'Plan B', request_id: backend.state.posts[0].request_id, task_id: 't1',
  });
  assert.equal(c.stamps.length, 1, 'the seal is stamped once');
  assert.deepEqual(c.toasts, [officeDefs.formatAskAnsweredToast({ delivery: 'dispatched', bot_name: 'Scout' }, taskAsk('t1', 'alpha'))]);
  assert.equal(c.toasts[0], '已回覆 Scout 並喚醒繼續處理');
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['runner_item:Scout:7']);
  assert.equal(c.changes[c.changes.length - 1], 1, 'the count drops by one');
  // The world heard about it in the same turn as the answer (before any fetch came back)
  const told = c.worlds[worldsBefore];
  assert.deepEqual([told.count, told.projectIds, told.taskIds], [1, ['beta'], []]);
  assert.equal(findAll(c.body, (n) => n.dataset?.askId === 'tt_task:t1').length, 0, 'the card left the pending list');
  const done = findAll(c.body, (n) => n.dataset?.askAnswered === 'tt_task:t1');
  assert.equal(done.length, 1);
  assert.equal(findAll(done[0], hasClass('rpg-ask-kind'))[0].textContent, '已回覆');
  assert.equal(backend.state.gets[backend.state.gets.length - 1], '/api/office/blocked-asks?refresh=1', 'and the list is read again past the cache');

  // The older fetch lands now, still listing the answered ask: it is dropped
  releaseStale();
  assert.equal(await staleFetch, false);
  await tick(5);
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['runner_item:Scout:7']);
  assert.equal(c.stamps.length, 1);

  // "recorded" (no wake-up channel) is worded as such, never as a wake-up
  c.command.getDraft('runner_item:Scout:7').picks = { 0: 1 };
  assert.equal(await c.command.submit('runner_item:Scout:7'), true);
  assert.equal(c.toasts[1], officeDefs.formatAskAnsweredToast({ delivery: 'recorded', bot_name: '' }, itemAsk('Scout', 7, 'beta')));
  assert.equal(c.command.getCount(), 0);
  assert.equal(c.stamps.length, 2);
  assert.deepEqual(c.command.getDebugState().answered, ['runner_item:Scout:7', 'tt_task:t1']);
  await tick(5);
  assert.match(findAll(c.body, hasClass('rpg-empty'))[0].textContent, /沒有等你決定的提問/);
  c.command.dispose();
});

test('PR-R3 command: an answered ask does not come back when the asks feed fails and the task feed still shows it waiting', async () => {
  const clock = { t: 1_700_000_000_000 };
  const nowSec = Math.floor(clock.t / 1000);
  // The task feed still says "decision": the task only moves on once the agent picks the answer up
  const tasks = [
    openTask('t1', 'alpha', { state: 'decision', last_at: nowSec - 60 }),
    openTask('t2', 'beta', { wait_for: 'owner', last_at: nowSec - 30 }),
  ];
  const backend = makeAskBackend([taskAsk('t1', 'alpha'), taskAsk('t2', 'beta')]);
  const c = makeController({ backend, tasks, clock });
  c.command.start();
  await tick(5);
  c.command.mountDrawer(c.body);
  assert.equal(c.command.getCount(), 2);

  // The answer is accepted, and the read that follows it fails
  c.command.getDraft('tt_task:t1').text = 'Plan B';
  backend.state.getQueue.push(() => ({ ok: false, offline: true, message: 'offline' }));
  assert.equal(await c.command.submit('tt_task:t1'), true);
  await tick(5);
  assert.equal(c.command.getDebugState().source, 'local');
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['tt_task:t2'], 'the answered ask stays gone');
  assert.equal(c.changes[c.changes.length - 1], 1, 'and the count stays down');
  assert.deepEqual(c.worlds[c.worlds.length - 1].projectIds, ['beta'], 'alpha is not sent back to the beacon');
  assert.equal(findAll(c.body, (n) => n.dataset?.askId === 'tt_task:t1').length, 0);
  assert.equal(backend.state.posts.length, 1);

  // Still away on the next task feeds: still gone, and it cannot be answered a second time
  backend.state.failGets = true;
  clock.t += 13_000;
  c.command.ensureFresh();
  await tick(5);
  clock.t += 13_000;
  c.command.ensureFresh();
  await tick(5);
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['tt_task:t2']);
  assert.equal(await c.command.submit('tt_task:t1'), false);
  assert.equal(backend.state.posts.length, 1);
  assert.equal(c.stamps.length, 1);

  // The task moves on and waits on the owner again (a later last_at): that is a new ask, and it shows
  tasks[0] = openTask('t1', 'alpha', { state: 'decision', last_at: Math.floor(clock.t / 1000) + 5 });
  clock.t += 13_000;
  c.command.ensureFresh();
  await tick(5);
  assert.deepEqual(c.command.getAsks().map((a) => a.ask_id), ['tt_task:t1', 'tt_task:t2']);

  // Pure form of the same rule
  const answeredAt = new Map([['tt_task:t2', nowSec]]);
  assert.deepEqual(deriveLocalTaskAsks(tasks, ['owner'], answeredAt).map((a) => a.task_id), ['t1']);
  c.command.dispose();
});

// ============================================================================
// 6. The mounted view: toolbar badge, beacon click, E, and the palette verbs
// ============================================================================

test('PR-R3 view: the toolbar shows the count, the beacon and E open the drawer, and neither E nor Space nor standing near ever sends', async () => {
  // alpha's task is at the elders' gate (not a fight), beta's is in the field
  const tasks = [openTask('t1', 'alpha', { state: 'decision', stage: 'c3' }), openTask('t2', 'beta')];
  const g = mountView({ tasks, asks: [taskAsk('t1', 'alpha'), itemAsk('Scout', 7, 'beta')] });
  try {
    await g.settle();
    g.frames(3);
    assert.equal(g.sim.world.source, 'walkmask_json');
    const btn = findAll(g.root, (n) => n.dataset?.rpgTool === 'bounty')[0];
    const badge = findAll(btn, hasClass('rpg-bounty-count'))[0];
    assert.equal(findAll(btn, (n) => n.tagName === 'SPAN' && n.textContent === '緊急懸賞').length, 1);
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, '2');
    assert.equal(btn.classList.contains('has-asks'), true);
    const state = () => g.view.getDebugState();
    assert.deepEqual([state().beacon.alert, state().beacon.pendingCount, state().bounty.count], [true, 2, 2]);
    assert.equal(g.sim.heroes.get('alpha').awaitingAsk, true);
    assert.equal(g.sim.heroes.get('alpha').state, 'await_decision');
    assert.equal(g.sim.heroes.get('beta').awaitingAsk, true, 'beta is asked about too');
    assert.equal(g.sim.heroes.get('beta').state, 'fighting', 'but it is in a fight, so it stays there');

    // The station answers E with the drawer, and says how many wait
    const beacon = getStation(g.sim.world, 'emergency_beacon');
    assert.deepEqual(resolveStationInteraction(beacon, { pendingAsks: 2 }), { drawer: 'bounty', openBounty: false, toast: '緊急懸賞信標：2 件提問等你決定' });
    assert.equal(resolveStationInteraction(beacon, {}).toast, '緊急懸賞信標：目前沒有等你決定的提問');

    // Standing on the forecourt for a while: nothing opens, nothing is sent
    g.sim.player.x = beacon.standX;
    g.sim.player.y = beacon.standY;
    g.frames(30);
    assert.equal(state().activeDrawer, null);
    assert.equal(g.answerPosts().length, 0);

    // E opens the drawer; a second E leaves it open; Space and the skill keys do not send either
    g.key('keydown', 'KeyE');
    g.key('keyup', 'KeyE');
    assert.equal(state().activeDrawer, 'bounty');
    assert.equal(g.toast(), '緊急懸賞信標：2 件提問等你決定');
    const drawer = findAll(g.root, hasClass('rpg-drawer'))[0];
    assert.equal(drawer.hidden, false);
    assert.equal(drawer.classList.contains('is-bounty'), true);
    assert.equal(findAll(drawer, hasClass('rpg-ask-card')).length, 2);
    g.command.getDraft('tt_task:t1').text = 'ready to send, but not sent';
    for (const code of ['KeyE', 'Space', 'KeyQ', 'KeyR', 'Digit1', 'Enter']) {
      g.key('keydown', code);
      g.key('keyup', code);
      g.frames(2);
    }
    assert.equal(state().activeDrawer, 'bounty', 'still open after a second E');
    await tick(5);
    assert.equal(g.answerPosts().length, 0, 'no key and no proximity ever answers');

    // Escape closes; a click on the tower opens it again; the toolbar button toggles
    g.key('keydown', 'Escape');
    assert.equal(state().activeDrawer, null);
    const canvas = findAll(g.root, hasClass('rpg-canvas'))[0];
    g.camera.followActive = false;
    g.camera.x = beacon.x;
    g.camera.y = beacon.y - 60;
    g.camera.targetX = g.camera.x;
    g.camera.targetY = g.camera.y;
    g.camera.zoom = 1;
    g.camera.targetZoom = 1;
    const at = { clientX: 720, clientY: 410 }; // stage centre = the camera point, on the tower
    canvas.dispatch('pointerdown', at);
    canvas.dispatch('pointerup', at);
    assert.equal(state().activeDrawer, 'bounty', 'clicking the beacon opens the drawer');
    assert.equal(g.answerPosts().length, 0);
    btn.click();
    assert.equal(state().activeDrawer, null);
    btn.click();
    assert.equal(state().activeDrawer, 'bounty');

    // The explicit button is the one way to send. It stamps the seal and the badge drops to 1.
    g.sim.drainEvents();
    const send = findAll(drawer, (n) => n.dataset?.askSend === 'tt_task:t1')[0];
    send.click();
    await tick(10);
    assert.equal(g.answerPosts().length, 1);
    assert.equal(g.answerPosts()[0].body.answer_text, 'ready to send, but not sent');
    assert.equal(badge.textContent, '1');
    assert.equal(state().beacon.pendingCount, 1);
    assert.equal(g.sim.heroes.get('alpha').awaitingAsk, false, 'the seal icon is gone at once');
    assert.notEqual(g.sim.heroes.get('alpha').state, 'await_decision');
    assert.equal(g.sim.player.pose, 'cast');
    assert.equal(g.sim.drainEvents().vfx.filter((v) => v.type === 'seal_stamp').length, 1);
    assert.match(g.toast(), /^已記錄回覆：Decide t1/);
    assert.equal(findAll(drawer, (n) => n.dataset?.askAnswered === 'tt_task:t1').length, 1);
    assert.equal(state().bounty.stats.sealStamps, 1);

    // The other drawers still work, and coming back shows the same bounty list
    g.root._rpgDebug.openDrawer('guild');
    assert.equal(drawer.classList.contains('is-bounty'), false);
    g.root._rpgDebug.showDrawer('bounty');
    g.root._rpgDebug.showDrawer('bounty');
    assert.equal(state().activeDrawer, 'bounty');
    assert.equal(findAll(drawer, hasClass('rpg-ask-card')).filter((n) => n.dataset.askId).length, 1);
  } finally {
    g.close();
  }
});

test('PR-R3 Cmd+K: the guild verbs are registered on mount, recomputed on every ask, do what they say, and are cleared on unmount', async () => {
  // Pure builder first
  const verbs = buildGuildCommandVerbs({
    pendingCount: 3,
    tasks: [openTask('a', 'alpha'), openTask('b', 'beta', { state: 'closed' }), openTask('c', 'alpha'), openTask('d', 'gamma', { state: 'decision' }), { id: 'e', project: '' }],
  });
  assert.deepEqual(verbs.map((v) => v.label), [
    '打開緊急懸賞（3）',
    '前往 alpha 冒險者', '前往 gamma 冒險者',
    '前往 懸賞板', '前往 緊急懸賞信標', '前往 試煉鐵砧', '前往 鑑定台', '前往 長老塔', '前往 飛空艇港',
    '開啟更衣室', '開啟技能書', '開啟魔物圖鑑', '開啟戰功榜',
    '全景', '切回會長',
  ]);
  assert.equal(buildGuildCommandVerbs({ pendingCount: 0, tasks: [] }).some((v) => v.kind === 'bounty'), false, 'no bounty verb while nothing waits');
  assert.deepEqual(openTaskProjects([openTask('a', 'alpha'), openTask('b', 'alpha'), openTask('c', 'beta', { state: 'done' })]), ['alpha']);
  for (const v of verbs) assert.equal(/\p{So}/u.test(v.label), false);
  const paintedWorld = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
  for (const st of GUILD_VERB_STATIONS) {
    assert.ok(getStation(paintedWorld, st.id), `${st.id} exists on the painted map`);
    assert.ok(getStation(null, st.id), `${st.id} exists on the default map`);
  }

  const registered = [];
  const tasks = [openTask('t1', 'alpha', { state: 'decision' }), openTask('t2', 'beta')];
  const g = mountView({ tasks, asks: [taskAsk('t1', 'alpha')], registered });
  try {
    assert.equal(registered.length, 1);
    assert.equal(typeof registered[0], 'function', 'a provider, asked each time the palette opens');
    // Before the asks have loaded there is nothing to open
    assert.equal(registered[0]().some((v) => v.label.startsWith('打開緊急懸賞')), false);
    await g.settle();
    g.frames(2);
    const list = () => registered[0]();
    const run = (label) => {
      const cmd = list().find((v) => v.label === label);
      assert.ok(cmd, `palette has "${label}"`);
      assert.equal(typeof cmd.run, 'function');
      assert.equal(cmd.group, '公會');
      return cmd.run();
    };
    const state = () => g.view.getDebugState();
    assert.deepEqual(list().map((v) => v.label).slice(0, 3), ['打開緊急懸賞（1）', '前往 alpha 冒險者', '前往 beta 冒險者']);

    // Open the bounty: drawer open (and still open when asked twice), camera on the beacon
    const beacon = getStation(g.sim.world, 'emergency_beacon');
    run('打開緊急懸賞（1）');
    run('打開緊急懸賞（1）');
    assert.equal(state().activeDrawer, 'bounty');
    assert.equal(g.camera.followActive, false);
    assert.deepEqual([g.camera.targetX, g.camera.targetY], [beacon.x, beacon.y - 36]);

    // Go to a project's adventurer, and to each station
    run('前往 beta 冒險者');
    assert.equal(state().activeDrawer, 'project');
    assert.equal(state().bounty.scroll.projectId, 'beta');
    assert.deepEqual([g.camera.targetX, g.camera.targetY], [g.sim.heroes.get('beta').x, g.sim.heroes.get('beta').y]);
    for (const st of GUILD_VERB_STATIONS) {
      run(`前往 ${st.label}`);
      const want = getStation(g.sim.world, st.id);
      assert.equal(g.camera.targetX, want.x, st.id);
      assert.equal(g.camera.followActive, false);
    }

    // The four drawers, the whole map, and back to the Guild Master
    for (const [label, kind] of [['開啟更衣室', 'wardrobe'], ['開啟技能書', 'skills'], ['開啟魔物圖鑑', 'bestiary'], ['開啟戰功榜', 'guild']]) {
      run(label);
      run(label);
      assert.equal(state().activeDrawer, kind, `${label} leaves ${kind} open`);
    }
    g.camera.targetZoom = 2;
    run('全景');
    assert.ok(g.camera.targetZoom < 1, 'the whole map fits');
    g.sim.possessHero('beta');
    assert.equal(g.sim.controlledId, 'beta');
    run('切回會長');
    assert.equal(g.sim.controlledId, 'player');
    assert.equal(g.camera.followActive, true);
    assert.equal(g.answerPosts().length, 0, 'no verb answers an ask');

    // The list is live: answer the ask and the bounty verb is gone the next time the palette asks
    g.command.getDraft('tt_task:t1').text = 'ok';
    await g.command.submit('tt_task:t1');
    assert.equal(list().some((v) => v.label.startsWith('打開緊急懸賞')), false);

    g.close();
    assert.equal(registered.length, 2);
    assert.equal(registered[1], null, 'unmount hands the palette back');
    await tick(5);
  } finally {
    g.close();
  }

  // The host wires it to the palette under its own source name, and unmounts the view when leaving it
  const app = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  assert.match(app, /onRegisterCommands:provider=>registerPaletteCommands\('rpg',provider\)/);
  assert.match(app, /if\(v!=='rpg'\)\{unmountRpg\(\)\}/);
});

// ============================================================================
// 7. Hygiene across every RPG module
// ============================================================================

test('PR-R3 hygiene: every RPG module keeps the red lines (no HTML injection, no native select, no external URL, no So glyph, hard edges)', () => {
  const files = readdirSync(RPG_DIR).filter((f) => f.endsWith('.js') || f.endsWith('.css')).sort();
  for (const name of ['rpg-command.js', 'rpg-drawers.js', 'rpg-view.js', 'rpg-render.js', 'rpg-sim.js', 'rpg-world.js', 'rpg.css']) {
    assert.ok(files.includes(name), `${name} is scanned`);
  }
  const innerHtmlRe = new RegExp('inner' + 'HTML|outer' + 'HTML|insertAdjacent' + 'HTML|document\\.write', 'i');
  const nativeSelectRe = /<\s*select\b|createElement\(\s*['"]select['"]\s*\)/i;
  const extUrlRe = /(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i;
  const personalPathRe = /\/Users\/|\/home\/[a-z]|[A-Za-z]:\\\\Users|@[a-z0-9.-]+\.(?:com|net|org)\b/i;
  const svgNsLiteral = 'http://www.w3.org/2000/svg';
  for (const f of files) {
    const src = readFileSync(resolve(RPG_DIR, f), 'utf8');
    const code = src.replaceAll(svgNsLiteral, '');
    assert.equal(innerHtmlRe.test(src), false, `${f}: no HTML injection`);
    assert.equal(nativeSelectRe.test(src), false, `${f}: no native select`);
    assert.equal(extUrlRe.test(code), false, `${f}: no external URL`);
    assert.equal(/\p{So}/u.test(src), false, `${f}: no Unicode So glyph (write "Cmd+K", not the key symbol)`);
    assert.equal(personalPathRe.test(src), false, `${f}: no personal path or address`);
    if (f.endsWith('.js')) {
      // No office module belongs in the guild graph.
      assert.equal(/\bfrom\s+['"][^'"]*office[^'"]*['"]/.test(src), false, `${f}: no static import from the office`);
      assert.equal(/import\(\s*['"]/.test(src), false, `${f}: no dynamic import of a literal address`);
    }
  }

  const css = readFileSync(resolve(RPG_DIR, 'rpg.css'), 'utf8');
  // No blur and no rounded corner anywhere: PR-R4 took out the six glass panels the file still had after PR-R3
  assert.equal((css.match(/backdrop-filter/g) || []).length, 0);
  assert.equal(/blur\(/.test(css), false);
  const radii = css.match(/border-radius\s*:\s*[^;]+;/g) || [];
  assert.ok(radii.length >= 2);
  for (const r of radii) assert.match(r, /border-radius\s*:\s*0\s*;/);
  const bounty = css.slice(css.indexOf('Emergency Bounty (asks answered in place)'));
  assert.ok(bounty.length > 500, 'the PR-R3 block is present');
  assert.equal(/backdrop-filter|border-radius|blur\(/.test(bounty), false, 'the PR-R3 styles are hard-edged');
  assert.match(bounty, /\.rpg-btn\.rpg-bounty-btn\.has-asks\s*\{[^}]*border:\s*2px solid var\(--state-queued\)/);
  assert.match(bounty, /\.rpg-bounty-count\s*\{[^}]*border:\s*2px solid/);
  assert.match(bounty, /\.rpg-drawer\.is-bounty\s*\{[^}]*border-left:\s*2px solid var\(--state-queued\)/);

  // The four prop files are the only new assets, and the view family the source tests read includes the new module
  const command = readFileSync(resolve(RPG_DIR, 'rpg-command.js'), 'utf8');
  assert.match(command, /'\/api\/office\/blocked-asks'/);
  assert.match(command, /'\/api\/office\/blocked-asks\/answer'/);
  assert.equal(/fetch\(/.test(command), false, 'the asks go through the host api helper (CSRF and all)');
});
