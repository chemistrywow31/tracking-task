// PR-R4: a guild that stays readable at real scale. Project banners (D4-A), the stage health bar (D2-A), the
// shield-break assist mark (D5-A), actor scale and queue spacing (D3-A / V4), the layout beside an open drawer
// (P1-8), the pixel shell and status tokens (V5 / V6) and the idle frame rate.
// Run directly: node --test tests/ui/js/test_rpg_pr_r4_lod_layout.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canStandAt } from '../../../src/tt/ui/static/rpg/rpg-physics.js';
import { getStation, isPointWalkable, loadWalkmask } from '../../../src/tt/ui/static/rpg/rpg-world.js';
import { MONSTER_CATALOG } from '../../../src/tt/ui/static/rpg/rpg-progression.js';
import { LOD_REASONS, PROJECT_BANNER_COLORS, createRpgSim } from '../../../src/tt/ui/static/rpg/rpg-sim.js';
import {
  HERO_DRAW_SCALE,
  PERSISTENT_TITLE_LIMIT,
  RPG_STATE_COLORS,
  STAGE_SEGMENTS,
  cameraInsetRight,
  clampCameraTarget,
  createCameraState,
  createRpgRenderer,
  fitWorldCamera,
  monsterStateKey,
  pickPersistentTitles,
  resolveBannerGeometry,
  resolveManifestAssets,
  stageSegmentsLeft,
  stepCamera,
  tintBannerCloth,
} from '../../../src/tt/ui/static/rpg/rpg-render.js';
import {
  RPG_ACTIVE_FPS,
  RPG_IDLE_AFTER_MS,
  RPG_IDLE_FPS,
  createFrameGovernor,
  createRpgView,
  stageStepIndex,
} from '../../../src/tt/ui/static/rpg/rpg-view.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(__dirname, '../../..');
const SRC_DIR = resolve(REPO_DIR, 'src');
const STATIC_DIR = resolve(SRC_DIR, 'tt/ui/static');
const RPG_DIR = resolve(STATIC_DIR, 'rpg');
const ASSETS_DIR = resolve(STATIC_DIR, 'assets/rpg');
const MANIFEST = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'manifest.json'), 'utf8'));
const WALKMASK_RAW = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));
const CSS = readFileSync(resolve(RPG_DIR, 'rpg.css'), 'utf8');

// The approved banner art, byte for byte
const BANNER_FILE = 'props/project_banner_gray.png';
const BANNER_SHA256 = '066294edc535c9cec25ae42ba18a0b5e52f153fad42743c888e57df850606dfc';

// ---------------------------------------------------------------------------- helpers

const paintedWorld = () => loadWalkmask(JSON.parse(JSON.stringify(WALKMASK_RAW)));

// One open row of /api/tasks
function row(id, project, complexity, extra = {}) {
  return {
    id,
    project,
    title: `[${complexity}] ${id}`,
    state: 'running',
    priority: 2,
    complexity,
    stage: 'dev',
    unmet: [],
    unmet_deps: [],
    pr_ci: null,
    live_state: 'live',
    wait_for: '',
    ...extra,
  };
}

// The dense review seed: 68 open tasks in 14 projects (8 named ones, then 10 projects of 6)
function denseTasks() {
  const rows = [
    row('alpha-c0-copy', 'alpha', 'C0', { priority: 3 }),
    row('beta-c1-api', 'beta', 'C1', { state: 'ready', live_state: 'idle' }),
    row('beta-c2-blocked', 'beta', 'C2', { state: 'waiting', priority: 1, unmet_deps: ['beta-c1-api'], live_state: 'queued' }),
    row('delta-c2-fail', 'delta', 'C2', { priority: 1, stage: 'test', pr_ci: 'fail' }),
    row('gamma-c3-boss', 'gamma', 'C3', { priority: 0, stage: 'review' }),
    row('alpha-decision', 'alpha', 'C2', { state: 'decision', priority: 1, wait_for: 'owner' }),
    row('delta-blocked', 'delta', 'C1', { state: 'blocked', priority: 1, live_state: 'stalled' }),
    row('gamma-review', 'gamma', 'C2', { state: 'review', priority: 1, stage: 'review' }),
  ];
  const states = ['running', 'ready', 'review', 'waiting', 'running', 'saved', 'decision', 'blocked'];
  const cx = ['C0', 'C1', 'C2', 'C3'];
  for (let p = 0; p < 10; p += 1) {
    const proj = `proj${String(p).padStart(2, '0')}`;
    for (let i = 0; i < 6; i += 1) {
      const st = states[(p + i) % states.length];
      rows.push(row(`${proj}-t${i}`, proj, cx[(p + i) % 4], {
        title: `[${cx[(p + i) % 4]}] 密集任務 ${p}-${i} 長標題測試用長標題測試用長標題`,
        state: st,
        priority: i % 4,
        live_state: st === 'running' ? 'live' : 'idle',
      }));
    }
  }
  return rows;
}

// What D4-A says about one row, worked out here from the row alone (not from the sim)
const STAGE_RANK = { deploy: 6, c3: 5, review: 4, test: 3, dev: 2, plan: 1 };
function expectedLeads(tasks) {
  const best = new Map();
  for (const t of tasks) {
    const cur = best.get(t.project);
    const rank = STAGE_RANK[t.stage] || 1;
    if (!cur || rank > cur.rank || (rank === cur.rank && t.priority < cur.priority)) {
      best.set(t.project, { id: t.id, rank, priority: t.priority });
    }
  }
  return new Map([...best].map(([project, b]) => [project, b.id]));
}
function expectedReason(t, leads, askIds = new Set()) {
  if (askIds.has(t.id) || t.state === 'decision' || t.wait_for === 'owner') return 'decision';
  if (t.pr_ci === 'fail') return 'cursed';
  if (t.state === 'blocked' || t.live_state === 'stalled' || t.live_state === 'starved') return 'enraged';
  if (t.complexity === 'C3') return 'c3';
  if (leads.get(t.project) === t.id) return 'lead';
  return null;
}

const mobOf = (sim, taskId) => sim.monsters.get(sim.realTaskToMonsterId.get(taskId));

// A 2D context that remembers every call together with the fill, stroke and font it was made with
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
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => grad;
      if (prop === 'measureText') return (s) => ({ width: String(s).length * 6 });
      if (prop === 'getImageData') return (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(1, w * h * 4)) });
      return (...args) => {
        calls.push({ name: prop, args, fill: t.fillStyle, stroke: t.strokeStyle, font: t.font });
      };
    },
    set(t, prop, value) {
      t[prop] = value;
      return true;
    },
  });
}

// Images that "load" at once and an offscreen canvas to tint on, so the renderer draws the real manifest entries
function withFakeCanvasHost(fn) {
  const saved = { Image: globalThis.Image, OffscreenCanvas: globalThis.OffscreenCanvas };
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
  globalThis.OffscreenCanvas = class FakeOffscreen {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this._ctx = recordingCtx();
      this._offscreen = true;
    }

    getContext() {
      return this._ctx;
    }
  };
  return Promise.resolve().then(fn).finally(() => {
    globalThis.Image = saved.Image;
    if (saved.OffscreenCanvas === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = saved.OffscreenCanvas;
  });
}

const rectsOverlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function makeClassList(node) {
  const set = new Set();
  const sync = () => { node._className = [...set].join(' '); };
  return {
    add: (...cls) => { for (const c of cls) set.add(c); sync(); },
    remove: (...cls) => { for (const c of cls) set.delete(c); sync(); },
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : Boolean(force);
      if (on) set.add(c); else set.delete(c);
      sync();
      return on;
    },
    contains: (c) => set.has(c),
  };
}

// A DOM just big enough for the view (the same shape the other view tests use)
function createFakeDocument() {
  const doc = { activeElement: null, hidden: false };
  function makeNode(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      children: [],
      parentNode: null,
      ownerDocument: doc,
      style: {},
      dataset: {},
      hidden: false,
      disabled: false,
      value: '',
      title: '',
      _textContent: '',
      _className: '',
      clientWidth: 1280,
      clientHeight: 744,
      offsetWidth: 400,
      offsetHeight: 110,
      get childNodes() { return this.children; },
      get className() { return this._className; },
      set className(v) {
        this._className = String(v || '');
        this.classList = makeClassList(this);
        for (const part of this._className.split(/\s+/)) if (part) this.classList.add(part);
      },
      get textContent() {
        return this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : this._textContent;
      },
      set textContent(v) {
        for (const c of this.children) c.parentNode = null;
        this.children.length = 0;
        this._textContent = String(v ?? '');
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (n.parentNode) n.parentNode.removeChild(n);
          n.parentNode = this;
          this.children.push(n);
        }
      },
      appendChild(n) { this.append(n); return n; },
      removeChild(n) {
        const idx = this.children.indexOf(n);
        if (idx >= 0) this.children.splice(idx, 1);
        n.parentNode = null;
        return n;
      },
      replaceChildren(...nodes) {
        for (const c of [...this.children]) c.parentNode = null;
        this.children.length = 0;
        this.append(...nodes);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev) || [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(ev, payload = {}) {
        for (const fn of [...(listeners.get(ev) || [])]) {
          fn({ type: ev, target: this, button: 0, stopPropagation() {}, preventDefault() {}, ...payload });
        }
      },
      click() { if (!this.disabled) this.dispatch('click'); },
      contains(other) {
        return other === this || this.children.some((c) => c.contains(other));
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 1280, bottom: 744, width: 1280, height: 744 }),
      getContext: () => recordingCtx(),
      focus() { doc.activeElement = this; },
    };
    node.classList = makeClassList(node);
    return node;
  }
  const winListeners = new Map();
  doc.defaultView = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const arr = winListeners.get(ev) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  doc.createElement = (tag) => makeNode(tag);
  doc.createElementNS = (_ns, tag) => makeNode(tag);
  doc.querySelector = () => null;
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  return { doc, container: makeNode('div'), winListeners };
}

function findAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) findAll(ch, pred, out);
  return out;
}
const hasClass = (cls) => (n) => String(n.className || '').split(/\s+/).includes(cls);
const hasData = (key, value) => (n) => n.dataset && key in n.dataset && (value === undefined || n.dataset[key] === value);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function mountView({ tasks = [], opened = [], projects = null } = {}) {
  const { container, doc, winListeners } = createFakeDocument();
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, fetch: globalThis.fetch };
  let frame = null;
  globalThis.requestAnimationFrame = (fn) => { frame = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = null; };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/walkmask.json')) return { ok: true, json: async () => JSON.parse(JSON.stringify(WALKMASK_RAW)) };
    return { ok: false, json: async () => ({}) };
  };
  const calls = [];
  const view = createRpgView({
    container,
    api: async (path, body) => {
      calls.push({ path, body });
      if (path === '/api/rpg/state') {
        return { ok: true, player: { name: 'Master', class_id: 'street_blade', xp: 400, gold: 120, crystals: 15 }, adventurers: [], bestiary: { species: [] }, leaderboard: [], recent_ledger: [] };
      }
      if (path.startsWith('/api/office/blocked-asks')) return { ok: true, runner_available: true, partial: false, asks: [] };
      return { ok: true, skills: [], species: [], adventurers: [], recent_ledger: [] };
    },
    getTasks: () => tasks,
    onOpenTask: (id) => opened.push(id),
    onOpenProject: projects ? (payload) => projects.push(payload) : null,
  });
  const root = view.mount();
  view.updateData(tasks, null);
  let ts = 1000;
  let closed = false;
  const debug = root._rpgDebug;
  return {
    view,
    root,
    calls,
    debug,
    sim: debug.sim,
    camera: debug.camera,
    settle: () => tick(30),
    frames(n) {
      for (let i = 0; i < n; i += 1) {
        ts += 1000 / 60;
        assert.equal(typeof frame, 'function', 'the frame loop is scheduled');
        frame(ts);
      }
    },
    drawn: () => debug.getDebugState().frame.drawn,
    key(type, code) {
      const ev = { type, code, repeat: false, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {} };
      for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
    },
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

function pngHeader(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  assert.equal(buf.subarray(12, 16).toString('latin1'), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colorType: buf[25] };
}

// ============================================================================
// 1. Art: the approved banner, byte for byte, registered and laid out at half size
// ============================================================================

test('PR-R4 art: project_banner_gray.png is the approved bytes (SHA-256, 128x256 RGBA) and the manifest registers it', () => {
  const buf = readFileSync(resolve(ASSETS_DIR, BANNER_FILE));
  assert.equal(createHash('sha256').update(buf).digest('hex'), BANNER_SHA256, 'not one pixel re-encoded');
  assert.deepEqual(pngHeader(buf), { width: 128, height: 256, bitDepth: 8, colorType: 6 });

  const meta = MANIFEST.props.project_banner;
  assert.deepEqual(
    [meta.file, meta.width, meta.height, meta.scale, meta.anchorX, meta.anchorY],
    [BANNER_FILE, 128, 256, 0.5, 0.5, 0.9766],
  );
  assert.deepEqual(meta.clearZone, { x: 32, y: 82, w: 64, h: 64 }, 'the 64x64 clear zone the count is written in');
  const resolved = resolveManifestAssets(MANIFEST);
  assert.equal(resolved.ok, true, resolved.missing.join(','));
  assert.ok(resolved.files.includes(BANNER_FILE), 'the renderer loads it');
  assert.ok(readdirSync(resolve(ASSETS_DIR, 'props')).includes('project_banner_gray.png'));
  // A manifest that names the banner without a file is incomplete
  const broken = { ...MANIFEST, props: { ...MANIFEST.props, project_banner: { ...meta, file: '' } } };
  assert.deepEqual(resolveManifestAssets(broken).missing, ['props.project_banner.file']);

  // Drawn 64x128 with its base on the ground; the count sits in the middle of the clear zone
  const geo = resolveBannerGeometry({ x: 1000, y: 600 }, meta);
  assert.deepEqual([geo.w, geo.h, geo.left], [64, 128, 968]);
  assert.ok(Math.abs(geo.top + geo.h * 0.9766 - 600) < 1e-6, 'bottom-centre anchor');
  assert.deepEqual([geo.countX, geo.countW, geo.countH], [1000, 32, 32]);
  assert.ok(Math.abs(geo.countY - (geo.top + (82 + 32) * 0.5)) < 1e-6);
  assert.deepEqual(resolveBannerGeometry({ x: 1000, y: 600 }, null), geo, 'the same without a manifest');

  // One public-audit allowance for the new binary, and only one
  const allow = readFileSync(resolve(REPO_DIR, '.audit-allow'), 'utf8').split('\n').filter((l) => l.includes('project_banner_gray.png'));
  assert.equal(allow.length, 1);
  assert.match(allow[0], /^binary\tsrc\/tt\/ui\/static\/assets\/rpg\/props\/project_banner_gray\.png\t/);
});

test('PR-R4 art: the banner cloth takes the project colour, the iron stays iron, and a colour is tinted once', async () => {
  // A 4x4 picture: cloth gray, dark trim, a transparent pixel, and a cloth-gray pixel outside the tint zone
  const w = 4;
  const h = 4;
  const px = new Uint8ClampedArray(w * h * 4);
  const put = (x, y, r, g, b, a) => px.set([r, g, b, a], (y * w + x) * 4);
  put(1, 1, 137, 137, 137, 255); // cloth
  put(2, 1, 40, 40, 40, 255); // trim (dark)
  put(1, 2, 137, 137, 137, 0); // nothing there
  put(0, 0, 137, 137, 137, 255); // bright iron of the cross bar, outside the zone
  const before = Array.from(px);
  tintBannerCloth(px, w, h, '#ef4444', 0.86, { x: 1, y: 1, w: 2, h: 2 });
  const at = (x, y) => Array.from(px.subarray((y * w + x) * 4, (y * w + x) * 4 + 4));
  const cloth = at(1, 1);
  assert.ok(cloth[0] > cloth[1] + 40 && cloth[0] > cloth[2] + 40, `the cloth turned red (${cloth})`);
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  assert.ok(Math.abs(lum(cloth) - 137) < 30, `and kept its shading (${lum(cloth).toFixed(0)} from 137)`);
  assert.deepEqual(at(2, 1), [40, 40, 40, 255], 'dark trim untouched');
  assert.deepEqual(at(1, 2), [137, 137, 137, 0], 'transparent untouched');
  assert.deepEqual(at(0, 0), [137, 137, 137, 255], 'outside the cloth untouched');
  assert.deepEqual(Array.from(px.subarray(12 * 4)), before.slice(12 * 4), 'last row untouched');

  // In the renderer: thirty frames of three banners in two colours build two tinted canvases, not ninety
  await withFakeCanvasHost(async () => {
    const renderer = createRpgRenderer({ manifest: MANIFEST });
    await renderer.loadAssets();
    const sim = createRpgSim({ seed: 3, enableWildSpawner: false, world: paintedWorld() });
    const snap = sim.getSnapshot();
    snap.banners = [
      { id: 'b1', kind: 'banner', projectId: 'a', habitat: 'crystal_grove', x: 900, y: 500, color: '#ef4444', count: 3, tasks: [] },
      { id: 'b2', kind: 'banner', projectId: 'a', habitat: 'rune_ruins', x: 1000, y: 500, color: '#ef4444', count: 12, tasks: [] },
      { id: 'b3', kind: 'banner', projectId: 'b', habitat: 'crystal_grove', x: 1100, y: 500, color: '#22d3ee', count: 1, tasks: [] },
    ];
    const cam = createCameraState({ x: 1000, y: 500, zoom: 1 });
    let ctx = null;
    for (let f = 0; f < 30; f += 1) {
      ctx = recordingCtx();
      renderer.render(ctx, snap, cam, 1280, 720, {});
    }
    const stats = renderer.getStats();
    assert.equal(stats.bannersDrawn, 3);
    assert.equal(stats.bannerTintBuilds, 2, 'one tinted canvas per colour, kept');
    const flags = ctx.calls.filter((c) => c.name === 'drawImage' && c.args[0]?._offscreen && c.args[3] === 64 && c.args[4] === 128);
    assert.equal(flags.length, 3, 'each banner is drawn from a tinted canvas at 64x128');
    // The count, in the clear zone, light on a dark plate
    const counts = ctx.calls.filter((c) => c.name === 'fillText' && /^\u00d7\d+$/.test(String(c.args[0])));
    assert.deepEqual(counts.map((c) => c.args[0]).sort(), ['\u00d71', '\u00d712', '\u00d73']);
    for (const c of counts) assert.equal(c.fill, '#ffffff');
    const geo = resolveBannerGeometry(snap.banners[0], MANIFEST.props.project_banner);
    const c3 = counts.find((c) => c.args[0] === '\u00d73');
    assert.ok(Math.abs(c3.args[1] - geo.countX) <= 1 && Math.abs(c3.args[2] - geo.countY) <= 2, 'centred in the clear zone');
    // Hovering it: the renderer finds the banner under the cursor, and nothing where no banner stands
    assert.equal(renderer.hitTestWorld(snap, 900, 500 - 60)?.kind, 'banner');
    assert.equal(renderer.hitTestWorld(snap, 900, 500 - 60).id, 'b1');
    assert.equal(renderer.hitTestWorld(snap, 900, 500 + 40), null);
  });
});

// ============================================================================
// 2. D4-A: who is a monster of its own, who is counted on a banner
// ============================================================================

test('PR-R4 D4-A: at 68 open tasks only the whitelist stands as individuals; the rest are counted on project banners', () => {
  const tasks = denseTasks();
  assert.equal(tasks.length, 68);
  assert.equal(new Set(tasks.map((t) => t.project)).size, 14);
  const sim = createRpgSim({ seed: 68, enableWildSpawner: false, world: paintedWorld() });
  sim.syncTasks(tasks);
  const leads = expectedLeads(tasks);

  // Every task still has its monster record (rewards, station counts and ship events need all of them) ...
  assert.equal([...sim.monsters.values()].filter((m) => m.track === 'real').length, 68);
  // ... and each one is an individual for exactly the reason the rule gives, or on a banner
  const seen = { decision: 0, cursed: 0, enraged: 0, c3: 0, lead: 0, banner: 0 };
  for (const t of tasks) {
    const m = mobOf(sim, t.id);
    const want = expectedReason(t, leads);
    assert.equal(m.lodReason, want, `${t.id}: ${JSON.stringify({ state: t.state, cx: t.complexity, ci: t.pr_ci, live: t.live_state })}`);
    assert.equal(m.aggregated, want === null, t.id);
    seen[want || 'banner'] += 1;
  }
  assert.deepEqual(Object.keys(seen).slice(0, 5), [...LOD_REASONS]);
  for (const reason of LOD_REASONS) assert.ok(seen[reason] > 0, `the seed has a "${reason}" individual`);
  assert.ok(seen.banner >= 20, `ordinary tasks are aggregated (${seen.banner})`);

  // Every project keeps at least one individual: its lead task, at the very least
  for (const project of leads.keys()) {
    const own = tasks.filter((t) => t.project === project).map((t) => mobOf(sim, t.id));
    assert.ok(own.some((m) => !m.aggregated), `${project} has a representative on the field`);
    assert.equal(mobOf(sim, leads.get(project)).aggregated, false, `${project}'s lead task is drawn`);
    assert.equal(sim.heroes.get(project).assignedMonsterId, mobOf(sim, leads.get(project)).id, `${project}'s adventurer works on it`);
  }

  // The banners: one per project, counting exactly the aggregated tasks
  const snap = sim.getSnapshot();
  assert.equal(snap.banners.length, sim.banners.size);
  assert.equal(snap.banners.reduce((n, b) => n + b.count, 0), seen.banner, 'every aggregated task is on exactly one banner');
  const onBanner = new Set();
  for (const b of snap.banners) {
    assert.equal(b.count, b.tasks.length);
    assert.ok(b.count >= 1);
    assert.match(b.color, /^#[0-9a-f]{6}$/);
    assert.ok(PROJECT_BANNER_COLORS.includes(b.color));
    assert.equal(b.color, sim.heroes.get(b.projectId).bannerColor, 'the flag and its adventurer share the project colour');
    assert.equal(isPointWalkable(sim.world, b.x, b.y, 4), true, `${b.id} stands on walkable ground`);
    const counts = new Map();
    for (const tk of b.tasks) {
      const m = mobOf(sim, tk.taskId);
      assert.deepEqual([m.projectId, m.aggregated], [b.projectId, true], tk.taskId);
      counts.set(m.habitat, (counts.get(m.habitat) || 0) + 1);
      assert.equal(onBanner.has(tk.taskId), false);
      onBanner.add(tk.taskId);
    }
    assert.equal(counts.get(b.habitat), Math.max(...counts.values()));
    assert.ok(!(b.x >= 1260 && b.x <= 1410 && b.y >= 434 && b.y <= 566), 'clear of the stone bridge');
  }
  assert.equal(new Set(snap.banners.map((b) => b.projectId)).size, snap.banners.length);
  // Fourteen projects, fourteen different flag colours
  assert.equal(new Set([...sim.heroes.values()].map((h) => h.bannerColor)).size, 14);
  // No two banners on one spot, none on a station
  for (let i = 0; i < snap.banners.length; i += 1) {
    for (let j = i + 1; j < snap.banners.length; j += 1) {
      const d = Math.hypot(snap.banners[i].x - snap.banners[j].x, snap.banners[i].y - snap.banners[j].y);
      assert.ok(d >= 40, `${snap.banners[i].id} and ${snap.banners[j].id} are ${d.toFixed(0)}px apart`);
    }
    for (const st of Object.values(sim.world.stations)) {
      assert.ok(Math.hypot(st.x - snap.banners[i].x, st.y - snap.banners[i].y) >= 60, `${snap.banners[i].id} clear of ${st.id}`);
    }
  }

  // What is drawn: only individuals (plus wild monsters); the summary says the same
  assert.equal(snap.monsters.filter((m) => m.track === 'real').length, 68 - seen.banner);
  assert.equal(snap.monsters.some((m) => m.aggregated), false);
  assert.deepEqual(snap.lod, {
    realTasks: 68,
    individuals: 68 - seen.banner,
    aggregated: seen.banner,
    banners: snap.banners.length,
    reasons: { decision: seen.decision, cursed: seen.cursed, enraged: seen.enraged, c3: seen.c3, lead: seen.lead },
  });

  // Banners stay where they were planted from one feed to the next
  const planted = new Map(snap.banners.map((b) => [b.id, `${b.x},${b.y}`]));
  for (let i = 0; i < 120; i += 1) sim.step(1 / 30);
  sim.syncTasks(tasks);
  for (const b of sim.getSnapshot().banners) assert.equal(`${b.x},${b.y}`, planted.get(b.id), `${b.id} did not move`);
});

test('PR-R4 D4-A: an ask lifts a task off its banner at once (no new scroll), an answer puts it back; a banner is something E reaches', () => {
  const tasks = denseTasks();
  const sim = createRpgSim({ seed: 68, enableWildSpawner: false, world: paintedWorld() });
  sim.syncTasks(tasks);
  const banner = [...sim.banners.values()].find((b) => b.count >= 2) || [...sim.banners.values()][0];
  const taskId = banner.tasks[0].taskId;
  const key = banner.projectId;
  const mob = mobOf(sim, taskId);
  const before = { count: banner.count, x: mob.x, y: mob.y, id: mob.id };
  assert.equal(mob.aggregated, true);

  // An aggregated task has no body: nothing the Guild Master throws at its spot touches it
  sim.player.x = mob.x - 30;
  sim.player.y = mob.y;
  sim.setPlayerInput({ aimX: mob.x, aimY: mob.y });
  for (let i = 0; i < 12; i += 1) {
    sim.triggerPrimaryAttack();
    for (let s = 0; s < 4; s += 1) sim.step(0.1);
  }
  assert.deepEqual([mob.shieldHp, mob.x, mob.y], [mob.maxShieldHp, before.x, before.y], 'untouched and unmoved');
  assert.equal(sim.getSnapshot().monsters.some((m) => m.id === mob.id), false);

  // E beside the banner reaches the banner
  sim.player.x = banner.x - 24;
  sim.player.y = banner.y + 6;
  const hit = sim.interactNearest(64);
  assert.equal(hit.kind, 'banner');
  assert.deepEqual([hit.id, hit.projectId, hit.count], [banner.id, banner.projectId, before.count]);

  // An ask lands on the task: it stands on the field in the same call, where it was, with no new bounty scroll
  const scrollsBefore = sim.bountyScrolls.length;
  const monstersBefore = sim.monsters.size;
  sim.setPendingAsks({ loaded: true, count: 1, projectIds: [banner.projectId], taskIds: [taskId] });
  assert.deepEqual([mob.aggregated, mob.lodReason, mob.askPending], [false, 'decision', true]);
  assert.deepEqual([mob.id, mob.x, mob.y], [before.id, before.x, before.y]);
  assert.equal(sim.bountyScrolls.length, scrollsBefore, 'a promotion is not a new bounty');
  assert.equal(sim.monsters.size, monstersBefore, 'and not a new monster');
  assert.equal(sim.getSnapshot().monsters.some((m) => m.id === mob.id), true);
  if (before.count > 1) assert.equal(sim.banners.get(key).count, before.count - 1);
  else assert.equal(sim.banners.has(key), false, 'a banner with nothing left is taken down');

  // Answered: back on the banner
  sim.setPendingAsks({ loaded: true, count: 0, projectIds: [], taskIds: [] });
  assert.deepEqual([mob.aggregated, mob.lodReason], [true, null]);
  assert.equal(sim.banners.get(key).count, before.count);
  assert.ok(sim.banners.get(key).tasks.some((tk) => tk.taskId === taskId));
});

test('PR-R4 D4-A labels: at 68 tasks at most 20 titles stay on screen, the most urgent first, clear of the nameplates', () => {
  const tasks = denseTasks();
  const sim = createRpgSim({ seed: 68, enableWildSpawner: false, world: paintedWorld() });
  sim.syncTasks(tasks);
  const snap = sim.getSnapshot();
  const renderer = createRpgRenderer({ manifest: MANIFEST });
  const cam = createCameraState({ x: 1024, y: 640, zoom: 0.6 });

  const titlesOn = (ctx) => ctx.calls.filter((c) => c.name === 'fillText' && /^\[C\d\]/.test(String(c.args[0])));
  const ctx = recordingCtx();
  renderer.render(ctx, snap, cam, 1440, 900, {});
  const stats = renderer.getStats();
  assert.equal(PERSISTENT_TITLE_LIMIT, 20);
  assert.ok(stats.persistentTitles > 0 && stats.persistentTitles <= 20, `persistent titles: ${stats.persistentTitles}`);
  assert.equal(titlesOn(ctx).length, stats.persistentTitles, 'what the stats say is what was drawn');
  assert.equal(stats.transientTitles, 0);
  assert.equal(stats.monsterBars, snap.monsters.length, 'every individual keeps its tier badge and health bar');
  assert.equal(ctx.calls.filter((c) => c.name === 'fillText' && /^T\d$/.test(String(c.args[0]))).length, snap.monsters.length);

  // Who gets one: every task that waits on the owner first, then cursed, enraged, C3. Never an ordinary lead.
  const picked = pickPersistentTitles(snap.monsters);
  const byId = new Map(snap.monsters.map((m) => [m.id, m]));
  const pickedReasons = [...picked].map((id) => byId.get(id).lodReason);
  assert.equal(pickedReasons.includes('lead'), false);
  const decisions = snap.monsters.filter((m) => m.lodReason === 'decision');
  assert.ok(decisions.length >= 1 && decisions.length <= 20);
  for (const m of decisions) assert.equal(picked.has(m.id), true, `${m.taskId} waits on the owner`);
  // (the seed has more individuals than titles: the budget really cuts)
  const eligible = snap.monsters.filter((m) => ['decision', 'cursed', 'enraged', 'c3'].includes(m.lodReason)).length;
  assert.ok(eligible > 20, `eligible ${eligible}`);
  assert.equal(picked.size, 20);

  // Hover or selection shows one more title, and it is not counted as persistent
  const lead = snap.monsters.find((m) => m.lodReason === 'lead');
  const hov = recordingCtx();
  renderer.render(hov, snap, cam, 1440, 900, { hoveredId: lead.id });
  assert.deepEqual([renderer.getStats().persistentTitles, renderer.getStats().transientTitles], [stats.persistentTitles, 1]);
  const sel = recordingCtx();
  renderer.render(sel, snap, cam, 1440, 900, { selectedId: lead.id });
  assert.equal(titlesOn(sel).length, stats.persistentTitles + 1);

  // The cap holds whatever the feed: 68 tasks that all wait on the owner still show 20 titles
  const allAsking = createRpgSim({ seed: 68, enableWildSpawner: false, world: paintedWorld() });
  allAsking.syncTasks(tasks.map((t) => ({ ...t, state: 'decision' })));
  const worst = allAsking.getSnapshot();
  assert.equal(worst.banners.length, 0);
  assert.equal(worst.monsters.length, 68);
  const wctx = recordingCtx();
  renderer.render(wctx, worst, cam, 1440, 900, {});
  assert.equal(renderer.getStats().persistentTitles, 20);
  assert.equal(titlesOn(wctx).length, 20);

  // A title never lands on an adventurer's nameplate: it steps above it
  const one = createRpgSim({ seed: 5, enableWildSpawner: false, world: paintedWorld() });
  one.syncTasks([row('ask-1', 'omega', 'C2', { state: 'decision', title: '[C2] decide the thing now' })]);
  const boss = mobOf(one, 'ask-1');
  const hero = one.heroes.get('omega');
  const probe = recordingCtx();
  renderer.render(probe, one.getSnapshot(), cam, 1440, 900, {});
  const titleRectOf = (c) => c.calls.find((k) => k.name === 'fillRect' && k.fill === 'rgba(8, 12, 22, 0.86)');
  const bare = titleRectOf(probe).args; // where the title sits with nothing in the way
  // put the adventurer so that its nameplate is exactly where that title was
  hero.x = boss.x;
  hero.y = bare[1] + Math.round(100 * HERO_DRAW_SCALE);
  const crowded = recordingCtx();
  renderer.render(crowded, one.getSnapshot(), cam, 1440, 900, {});
  const plate = crowded.calls.find((k) => k.name === 'fillRect' && k.fill === 'rgba(10, 15, 28, 0.82)').args;
  const title = titleRectOf(crowded).args;
  const asRect = (a) => ({ x: a[0], y: a[1], w: a[2], h: a[3] });
  assert.equal(rectsOverlap(asRect(bare), asRect(plate)), true, 'the plate stands where the title would have been');
  assert.equal(rectsOverlap(asRect(title), asRect(plate)), false, 'so the title moved clear of it');
  assert.ok(title[1] + title[3] <= plate[1], 'upwards');
});

// ============================================================================
// 3. D2-A: the health bar is the stage the server reports
// ============================================================================

test('PR-R4 D2-A: a real PR boss shows six stage segments from the server; no hit moves them, and health is never 1 or 0', () => {
  // The server's own classifier (pure function, no database): stage_index and stage_hp_ratio for all six stages
  const stages = ['plan', 'dev', 'test', 'review', 'c3', 'deploy'];
  const tasks = stages.map((stage, i) => row(`st-${stage}`, `p${i}`, 'C2', {
    stage,
    state: stage === 'plan' ? 'ready' : (stage === 'review' || stage === 'c3' ? 'review' : 'running'),
    live_state: 'idle',
  }));
  const code = [
    'import json, sys',
    'from tt.ui import rpg',
    'out = []',
    'for t in json.load(sys.stdin):',
    '    m = rpg.classify_task_monster(t, now=1800000000)',
    '    m["task_id"] = t["id"]',
    '    out.append(m)',
    'json.dump(dict(records=out, stage_order=list(rpg.STAGE_ORDER)), sys.stdout)',
  ].join('\n');
  const run = spawnSync('python3', ['-B', '-c', code], {
    input: JSON.stringify(tasks),
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: SRC_DIR, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(run.status, 0, `python3 classifier failed: ${run.stderr}`);
  const server = JSON.parse(run.stdout);
  assert.deepEqual(server.stage_order, stages);
  assert.equal(STAGE_SEGMENTS, 6);

  const sim = createRpgSim({ seed: 12, enableWildSpawner: false, world: paintedWorld() });
  sim.syncTasks(tasks, null, { classifications: server.records });
  const renderer = createRpgRenderer({ manifest: MANIFEST });
  const cam = createCameraState({ x: 1024, y: 640, zoom: 0.6 });
  stages.forEach((stage, i) => {
    const rec = server.records.find((r) => r.task_id === `st-${stage}`);
    assert.deepEqual([rec.stage_index, rec.stage_hp_ratio], [i, Math.round(((6 - i) / 6) * 10000) / 10000], `server: ${stage}`);
    const m = mobOf(sim, `st-${stage}`);
    assert.equal(m.classifiedBy, 'server');
    assert.deepEqual([m.stageIndex, m.stageHpRatio], [rec.stage_index, rec.stage_hp_ratio]);
    assert.equal(m.hp, Math.round(m.maxHp * rec.stage_hp_ratio), `${stage}: health is the stage share`);
    assert.ok(m.hp > 1, `${stage}: never faked down to 1 (${m.hp}/${m.maxHp})`);
    assert.equal(stageSegmentsLeft(m), 6 - i);
    assert.equal(stageStepIndex(m), i, 'the quest scroll stands on the same step');

    // Drawn: exactly that many segments in the status hue, out of six
    const ctx = recordingCtx();
    renderer.render(ctx, { ...sim.getSnapshot(), monsters: [{ ...m, affixes: [...m.affixes] }], banners: [], heroes: [] }, cam, 1440, 900, {});
    const hue = RPG_STATE_COLORS[monsterStateKey(m)];
    const spent = 'rgba(148, 163, 184, 0.2)';
    const segs = ctx.calls.filter((c) => c.name === 'fillRect' && c.args[3] === 7 && (c.fill === hue || c.fill === spent));
    assert.equal(segs.length, 6, `${stage}: six segments`);
    assert.equal(segs.filter((c) => c.fill === hue).length, 6 - i, `${stage}: ${6 - i} standing`);
    assert.deepEqual(segs.map((c) => c.fill === hue), [0, 1, 2, 3, 4, 5].map((k) => k < 6 - i), `${stage}: standing ones first, left to right`);
    assert.ok(segs.every((c, k) => k === 0 || c.args[0] >= segs[k - 1].args[0] + segs[k - 1].args[2] + 2 - 1e-6), 'with a gap between them');
    assert.equal(new Set(segs.map((c) => c.args[2].toFixed(3))).size, 1, 'all the same width');
  });

  // The server's word wins over what the row looks like: a row that reads "dev" but is reported at stage 4
  const odd = server.records.map((r) => (r.task_id === 'st-dev' ? { ...r, stage_index: 4, stage_hp_ratio: 0.3333 } : r));
  sim.syncTasks(tasks, null, { classifications: odd });
  const dev = mobOf(sim, 'st-dev');
  assert.deepEqual([dev.stageIndex, dev.hp, stageSegmentsLeft(dev), stageStepIndex(dev)], [4, Math.round(dev.maxHp * 0.3333), 2, 4]);
  sim.syncTasks(tasks, null, { classifications: server.records });
  assert.equal(dev.hp, Math.round(dev.maxHp * (5 / 6)), 'and back');

  // Hammering it: the shield goes, the health does not move, the task is as open as it was
  const target = mobOf(sim, 'st-test');
  const hp0 = target.hp;
  let lastResult = null;
  for (let i = 0; i < 200 && target.shieldHp > 0; i += 1) {
    lastResult = sim._handleSkillHit(target, { isPlayer: true, hpDamage: 999999, shieldDamage: 25 });
    assert.equal(lastResult.appliedHpDamage, 0);
    assert.equal(target.hp, hp0);
  }
  assert.equal(target.shieldHp, 0);
  for (let i = 0; i < 50; i += 1) sim._handleSkillHit(target, { isPlayer: true, hpDamage: 999999, shieldDamage: 999999 });
  assert.deepEqual([target.hp, target.alive, target.stage, target.stageIndex], [hp0, true, 'test', 2]);
  assert.equal(sim.realTaskToMonsterId.has('st-test'), true, 'the task is still open');
  // deploy, the last stage: one segment left, and that is the floor (0 only ever comes from the task shipping)
  const last = mobOf(sim, 'st-deploy');
  assert.equal(stageSegmentsLeft(last), 1);
  assert.ok(last.hp >= Math.round(last.maxHp / 6) && last.hp > 1);
  assert.equal(stageSegmentsLeft({ stageHpRatio: 0, hp: 0, maxHp: 100 }), 1, 'an open task never shows an empty bar');

  // The broken shield stays visible as an empty layer under the bar
  const ctx = recordingCtx();
  renderer.render(ctx, { ...sim.getSnapshot(), monsters: [{ ...target, affixes: [] }], banners: [], heroes: [] }, cam, 1440, 900, {});
  const shieldTrack = ctx.calls.filter((c) => c.name === 'fillRect' && c.args[3] === 4 && c.fill === 'rgba(8, 14, 26, 0.88)');
  const shieldFill = ctx.calls.filter((c) => c.name === 'fillRect' && c.fill === '#00e5ff' && c.args[3] === 2);
  assert.equal(shieldTrack.length, 1);
  assert.deepEqual(shieldFill.map((c) => c.args[2]), [0], 'empty');
});

// ============================================================================
// 4. D5-A: the assist mark is earned by breaking the shield, and by nothing else
// ============================================================================

test('PR-R4 D5-A: only the hit that breaks the shield stamps +15%; skills, auras and adventurers never do', () => {
  const marks = [];
  const rewards = [];
  const sim = createRpgSim({
    seed: 21,
    enableWildSpawner: false,
    world: paintedWorld(),
    callbacks: { onBossMark: (ev) => marks.push(ev), onShipReward: (ev) => rewards.push(ev) },
  });
  const tasks = [row('mark-a', 'alpha', 'C2'), row('mark-b', 'beta', 'C2'), row('mark-c', 'gamma', 'C2')];
  sim.syncTasks(tasks);
  const a = mobOf(sim, 'mark-a');
  const b = mobOf(sim, 'mark-b');
  const c = mobOf(sim, 'mark-c');
  const none = () => assert.deepEqual([marks.length, sim.bossMarkedTaskIds.size, sim.stats.bossMarksStamped], [0, 0, 0]);

  // 1. Player hits that leave the shield standing: no mark, however many
  for (let i = 0; i < 5; i += 1) sim._handleSkillHit(a, { isPlayer: true, hpDamage: 50, shieldDamage: 10 });
  assert.ok(a.shieldHp > 0);
  assert.equal(a.bossMark, null);
  none();

  // 2. A skill whose effect is "boss_mark" (and an aura that carries one) marks no real boss
  sim._stampBossMark(a, { bonusPct: 15, durationSec: 20 });
  assert.equal(a.bossMark, null, 'the skill engine asking for a mark gets none');
  const auras = sim.skillRegistry.list().filter((s) => s.delivery === 'aura_buff' && s.effects.some((e) => e.type === 'boss_mark'));
  assert.ok(auras.length >= 1, 'the book has an aura with a boss_mark effect');
  sim.player.x = a.x - 40;
  sim.player.y = a.y;
  sim.setPlayerInput({ aimX: a.x, aimY: a.y });
  sim.setPlayerLoadout('E', auras[0].id);
  assert.equal(sim.castSlot('E').ok, true);
  for (let s = 0; s < 30; s += 1) sim.step(0.1);
  assert.equal(a.bossMark, null, 'standing in a marking aura marks nothing');
  none();
  // ... while a wild monster does take a skill's mark
  const slime = sim.spawnWildMonster('crystal_slime', 'crystal_grove', { x: a.x + 10, y: a.y + 10 });
  sim._stampBossMark(slime, { bonusPct: 15, durationSec: 20 });
  assert.equal(slime.bossMark.bonusPct, 15);
  none();

  // 3. Adventurers wear a shield down to its last quarter and no further: they never break it, never mark
  for (let i = 0; i < 400; i += 1) sim._handleSkillHit(b, { isPlayer: false, hpDamage: 80, shieldDamage: 30 });
  assert.equal(b.shieldHp, Math.round(b.maxShieldHp * 0.25));
  assert.equal(b.bossMark, null);
  none();

  // 4. The Guild Master's breaking hit: the mark, once, for that task only
  const res = sim._handleSkillHit(b, { isPlayer: true, hpDamage: 1, shieldDamage: b.shieldHp });
  assert.deepEqual([res.shieldBroken, b.shieldHp], [true, 0]);
  assert.deepEqual(marks, [{ taskId: 'mark-b', monsterId: b.id, bonusPct: 15 }]);
  assert.deepEqual([b.bossMark.bonusPct, sim.bossMarkedTaskIds.has('mark-b'), sim.stats.bossMarksStamped], [15, true, 1]);
  assert.equal(a.bossMark, null);
  assert.equal(c.bossMark, null);
  // More hits on the broken boss stamp nothing new
  for (let i = 0; i < 10; i += 1) sim._handleSkillHit(b, { isPlayer: true, hpDamage: 1, shieldDamage: 50 });
  assert.equal(marks.length, 1);

  // 5. A shield nobody hits grows back (a sealed boss: its adventurer cannot reach it); breaking it again is no
  //    second mark
  const quietMarks = [];
  const quiet = createRpgSim({ seed: 22, enableWildSpawner: false, world: paintedWorld(), callbacks: { onBossMark: (ev) => quietMarks.push(ev) } });
  quiet.syncTasks([row('mark-q', 'omega', 'C2', { state: 'waiting', unmet_deps: ['other'], live_state: 'queued' })]);
  const q = mobOf(quiet, 'mark-q');
  assert.ok(q.affixes.includes('sealed'));
  assert.equal(quiet._handleSkillHit(q, { isPlayer: false, hpDamage: 80, shieldDamage: 30 }).blocked, true, 'adventurers cannot touch it');
  quiet._handleSkillHit(q, { isPlayer: true, hpDamage: 1, shieldDamage: q.maxShieldHp });
  assert.deepEqual([q.shieldHp, quietMarks.length], [0, 1]);
  for (let s2 = 0; s2 < 110; s2 += 1) quiet.step(0.1);
  assert.equal(q.shieldHp, 0, 'eleven seconds on: still broken');
  for (let s2 = 0; s2 < 30; s2 += 1) quiet.step(0.1);
  assert.ok(q.shieldHp > 0 && q.shieldHp < q.maxShieldHp, `fourteen seconds on: growing back (${q.shieldHp}/${q.maxShieldHp})`);
  for (let s2 = 0; s2 < 40; s2 += 1) quiet.step(0.1);
  assert.equal(q.shieldHp, q.maxShieldHp, 'whole again');
  assert.equal(q.bossMark.bonusPct, 15, 'the mark stays');
  quiet._handleSkillHit(q, { isPlayer: true, hpDamage: 1, shieldDamage: q.maxShieldHp });
  assert.deepEqual([q.shieldHp, quietMarks.length, quiet.stats.bossMarksStamped], [0, 1, 1], 'broken twice, marked once');
  assert.equal(q.hp, Math.round(q.maxHp * q.stageHpRatio), 'and through all of it the health is the stage');

  // 6. The Ship reward: +15% for the task whose shield was broken, plain for the ones that were only hit
  const closed = (id) => ({ ...tasks.find((t) => t.id === id), state: 'closed', stage: 'ship' });
  sim.syncTasks([closed('mark-a'), closed('mark-b'), tasks[2]]);
  const byTask = new Map(rewards.map((r) => [r.taskId, r]));
  assert.equal(byTask.get('mark-b').assistBonusApplied, true);
  assert.equal(byTask.get('mark-a').assistBonusApplied, false, 'hit five times, shield never broken: no bonus');
  assert.ok(byTask.get('mark-a').xpAward > 0);
  assert.equal(byTask.get('mark-b').xpAward, Math.round(byTask.get('mark-a').xpAward * 1.15), 'exactly +15% for the same kind of task');
  assert.equal(byTask.get('mark-b').goldAward, Math.round(byTask.get('mark-a').goldAward * 1.15));
});

// ============================================================================
// 5. D3-A / V4: actor scale, big monsters, and room in the queues
// ============================================================================

test('PR-R4 D3-A / V4: actors are drawn at 0.88, T5+ monsters 15-20% smaller, and no two actors share a place at a station', () => {
  assert.ok(HERO_DRAW_SCALE >= 0.88 && HERO_DRAW_SCALE <= 0.9, String(HERO_DRAW_SCALE));

  // The scales the big monsters had before PR-R4, and what they are now
  const before = {
    abyssal_knight: 0.62, void_warlock: 0.62, thunder_wyvern: 0.68, inferno_mech: 0.66,
    void_dragon: 0.76, crimson_archduke: 0.72, astral_overlord: 0.84, overlord_boss: 0.86,
  };
  const bigSprites = Object.entries(MANIFEST.monsters).filter(([, m]) => m.tier >= 5).map(([id]) => id).sort();
  assert.deepEqual(bigSprites, Object.keys(before).sort(), 'every T5+ sprite in the manifest');
  // (the mimic is a T8 prize in the catalog but a small chest on screen: tier 3 art, left as it was)
  assert.deepEqual([MONSTER_CATALOG.wild_mimic.tier, MANIFEST.monsters.wild_mimic.tier, MANIFEST.monsters.wild_mimic.scale], [8, 3, 0.46]);
  // Smaller monsters are as they were
  const small = {};
  for (const [id, m] of Object.entries(MANIFEST.monsters)) if (m.tier < 5) small[id] = m.scale;
  assert.deepEqual(small, {
    crystal_slime: 0.42, glitch_wisp: 0.42, rift_goblin: 0.48, brass_sapper: 0.48, rune_skeleton: 0.52,
    crystal_wolf: 0.52, obsidian_golem: 0.58, shadow_twinblade: 0.56, wild_mimic: 0.46, loot_chest: 0.4,
  });
  for (const [id, was] of Object.entries(before)) {
    const now = MANIFEST.monsters[id].scale;
    const cut = 1 - now / was;
    assert.ok(cut >= 0.15 && cut <= 0.2, `${id}: ${was} -> ${now} (${(cut * 100).toFixed(1)}% smaller)`);
  }
  // A T8 boss still towers over an adventurer, a T5 no longer dwarfs one
  const tall = (id) => MANIFEST.monsters[id].height * MANIFEST.monsters[id].scale;
  const heroTall = MANIFEST.paperdoll.frameSize.height * HERO_DRAW_SCALE;
  assert.ok(tall('astral_overlord') > heroTall * 1.3);
  assert.ok(tall('abyssal_knight') < heroTall * 1.25);

  // The nameplate, the hit area and the ground ring follow the scale
  const renderer = createRpgRenderer({ manifest: MANIFEST });
  const sim = createRpgSim({ seed: 9, enableWildSpawner: false, world: paintedWorld() });
  sim.syncTasks([row('one', 'alpha', 'C1')]);
  const snap = sim.getSnapshot();
  const ctx = recordingCtx();
  renderer.render(ctx, { ...snap, monsters: [], banners: [], heroes: [] }, createCameraState({ x: snap.player.x, y: snap.player.y, zoom: 1 }), 1280, 720, {});
  const plate = ctx.calls.find((c) => c.name === 'fillRect' && c.fill === 'rgba(8, 22, 38, 0.90)');
  assert.equal(plate.args[1], snap.player.y - Math.round(100 * HERO_DRAW_SCALE), 'the nameplate sits above the taller head');
  assert.equal(renderer.hitTestWorld({ player: snap.player }, snap.player.x, snap.player.y - 60)?.kind, 'player', 'the head is clickable');
  assert.equal(renderer.hitTestWorld({ player: snap.player }, snap.player.x, snap.player.y - 90), null);

  // Queues: at every station the first eight places are a body apart, on walkable ground, in sight of the station
  const world = paintedWorld();
  const q = createRpgSim({ seed: 1, enableWildSpawner: false, world });
  for (const id of ['bounty_board', 'trial_anvil', 'appraisal_desk', 'elder_spire', 'reward_counter', 'emergency_beacon']) {
    if (!getStation(world, id)) continue;
    const spots = [];
    for (let i = 0; i < 8; i += 1) spots.push(q._stationQueuePoint(id, i));
    const distinct = new Set(spots.map((p) => `${p.x},${p.y}`));
    assert.ok(distinct.size >= 6, `${id}: ${distinct.size} distinct places for eight adventurers`);
    const uniq = [...distinct].map((s) => s.split(',').map(Number));
    for (let i = 0; i < uniq.length; i += 1) {
      assert.equal(canStandAt(world, uniq[i][0], uniq[i][1], q._footClearance()), true, `${id} place ${i} is standable`);
      for (let j = i + 1; j < uniq.length; j += 1) {
        const ex = (uniq[i][0] - uniq[j][0]) / 50;
        const ey = (uniq[i][1] - uniq[j][1]) / 38;
        assert.ok(ex * ex + ey * ey >= 0.999, `${id}: places ${i} and ${j} are a body apart`);
      }
    }
  }
  // Eight adventurers sent to read the board end up on eight different places, none inside another or the Guild Master
  const crowd = createRpgSim({ seed: 4, enableWildSpawner: false, world: paintedWorld() });
  const readers = [];
  for (let i = 0; i < 8; i += 1) readers.push(row(`plan-${i}`, `team${i}`, 'C1', { state: 'ready', stage: 'plan', live_state: 'idle' }));
  crowd.syncTasks(readers);
  for (let f = 0; f < 60 * 25; f += 1) crowd.step(1 / 60);
  const standing = [...crowd.heroes.values()];
  assert.equal(standing.length, 8);
  for (const h of standing) assert.equal(h.pose, 'reading', `${h.projectId} reached its place`);
  const bodies = [...standing, crowd.player];
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const d = Math.hypot(bodies[i].x - bodies[j].x, bodies[i].y - bodies[j].y);
      assert.ok(d >= 34, `${bodies[i].projectId || 'master'} and ${bodies[j].projectId || 'master'} stand ${d.toFixed(0)}px apart`);
    }
  }
});

// ============================================================================
// 6. P1-8: the stage beside an open drawer
// ============================================================================

test('PR-R4 P1-8: the camera frames the stage a drawer leaves free, and the CSS moves the dock and the minimap out from under it', () => {
  // Camera: the followed actor sits in the middle of what is left of the canvas
  const cam = createCameraState({ x: 1000, y: 640, zoom: 1 });
  cam.insetRight = 400;
  assert.equal(cameraInsetRight(cam, 1280), 400);
  for (let i = 0; i < 240; i += 1) stepCamera(cam, 1 / 60, { x: 1000, y: 640 }, 1280, 744);
  assert.ok(Math.abs(cam.x - 1200) < 0.5, `camera centre ${cam.x.toFixed(1)}: 200 px right of the actor`);
  const screenX = 1280 * 0.5 + (1000 - cam.x) * cam.zoom;
  assert.ok(Math.abs(screenX - (1280 - 400) / 2) < 0.5, `the actor is drawn at x=${screenX.toFixed(1)}, the middle of the free stage`);
  // Drawer closed: back to the middle of the canvas
  cam.insetRight = 0;
  for (let i = 0; i < 240; i += 1) stepCamera(cam, 1 / 60, { x: 1000, y: 640 }, 1280, 744);
  assert.ok(Math.abs(cam.x - 1000) < 0.5);
  // At the world's right edge the world may slide under the drawer, so the edge stays in view left of it
  const edge = createCameraState({ x: 2000, y: 640, zoom: 1 });
  edge.insetRight = 400;
  edge.targetX = 99999;
  clampCameraTarget(edge, 1280, 744);
  assert.equal(edge.targetX, 2048 - 640 + 400);
  edge.insetRight = 0;
  clampCameraTarget(edge, 1280, 744);
  assert.equal(edge.targetX, 2048 - 640);
  // "Whole map" fits the map into the free stage
  const fit = createCameraState({ zoom: 1 });
  fit.insetRight = 400;
  fitWorldCamera(fit, 1920, 1080, 0.96);
  assert.ok(2048 * fit.targetZoom <= (1920 - 400) + 0.5, `the map is ${(2048 * fit.targetZoom).toFixed(0)}px wide in a 1520px stage`);
  const fitOpen = createCameraState({ zoom: 1 });
  fitWorldCamera(fitOpen, 1920, 1080, 0.96);
  assert.ok(fitOpen.targetZoom > fit.targetZoom + 0.05, 'smaller than with the whole canvas free');
  assert.ok(Math.abs((fit.targetX - fitOpen.targetX) - 200 / fit.targetZoom) < 1, 'and centred 200 screen px to the left');
  assert.equal(cameraInsetRight({ insetRight: 5000 }, 1000), 700, 'never more than 70% of the canvas');
  assert.equal(cameraInsetRight({}, 1000), 0);

  // CSS: one width for the drawer, and the rules that keep the three boards apart
  const rule = (selector) => {
    const at = CSS.indexOf(`${selector} {`);
    assert.ok(at >= 0, `${selector} has a rule`);
    return CSS.slice(at, CSS.indexOf('}', at));
  };
  assert.match(rule('.rpg-root'), /--rpg-drawer-w:\s*min\(400px, 92vw\);/);
  assert.match(rule('.rpg-root'), /--rpg-minimap-w:\s*228px;/);
  assert.match(rule('.rpg-drawer'), /width:\s*var\(--rpg-drawer-w\);/);
  assert.match(rule('.rpg-root.has-drawer .rpg-minimap-box'), /right:\s*calc\(var\(--rpg-drawer-w\) \+ var\(--rpg-stage-gap\)\);/);
  const dock = rule('.rpg-root.has-drawer .rpg-bottom-dock');
  assert.match(dock, /left:\s*calc\(\(100% - var\(--rpg-drawer-w\) - var\(--rpg-minimap-w\) - 2 \* var\(--rpg-stage-gap\)\) \/ 2\);/);
  assert.match(dock, /max-width:\s*calc\(100% - var\(--rpg-drawer-w\) - var\(--rpg-minimap-w\) - 3 \* var\(--rpg-stage-gap\)\);/);
  // The arithmetic of those rules at 1280 and 1440: dock, minimap and drawer never share a pixel
  for (const stageW of [1280, 1440]) {
    const drawerX = stageW - 400;
    const minimapRight = drawerX - 12;
    const minimapX = minimapRight - 228;
    const dockMax = stageW - 400 - 228 - 36;
    const dockCentre = (stageW - 400 - 228 - 24) / 2;
    const dockRight = dockCentre + dockMax / 2;
    assert.ok(dockCentre - dockMax / 2 >= 0, `${stageW}: the dock starts inside the stage`);
    assert.ok(dockRight <= minimapX - 12 + 0.5, `${stageW}: dock ends at ${dockRight}, minimap starts at ${minimapX}`);
    assert.ok(minimapRight <= drawerX - 12, `${stageW}: minimap ends before the drawer`);
    assert.ok(dockMax >= 540, `${stageW}: the seven-slot bar (about 534px) fits in ${dockMax}px`);
  }
});

// ============================================================================
// 7. V5 / V6: opaque hard-edged shell, site fonts, site status hues
// ============================================================================

test('PR-R4 V5 / V6: rpg.css has no glass, no rounded corner, no hard-coded font; the canvas wears the site status hues', () => {
  assert.equal((CSS.match(/backdrop-filter/g) || []).length, 0, 'the six glass panels are gone');
  assert.equal(/blur\(/.test(CSS), false);
  assert.equal(/monospace/.test(CSS), false, 'fonts come from the site tokens');
  assert.ok((CSS.match(/var\(--font-mono\)/g) || []).length >= 12);
  for (const r of CSS.match(/border-radius\s*:\s*[^;]+;/g) || []) assert.match(r, /border-radius\s*:\s*0\s*;/);
  // The six boards that were glass: opaque shell colour, 2px edge, hard offset shadow
  const rule = (selector) => {
    const at = CSS.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, `${selector} has a rule`);
    return CSS.slice(at, CSS.indexOf('}', at));
  };
  assert.match(rule('.rpg-root'), /--rpg-shell:\s*#[0-9a-f]{6};/);
  assert.match(rule('.rpg-root'), /--rpg-hard-shadow:\s*4px 4px 0 /);
  for (const sel of ['.rpg-demo-banner', '.rpg-hover-card', '.rpg-skill-bar', '.rpg-minimap-box', '.rpg-quest-popover']) {
    const body = rule(sel);
    assert.match(body, /background:\s*var\(--rpg-shell\);/, `${sel}: opaque`);
    assert.match(body, /border:\s*2px solid /, `${sel}: 2px edge`);
    assert.match(body, /border-radius:\s*0;/, `${sel}: square`);
    assert.match(body, /box-shadow:\s*var\(--rpg-hard-shadow\);/, `${sel}: hard shadow`);
    assert.equal(/rgba\(/.test(body), false, `${sel}: nothing translucent`);
  }
  const drawer = rule('.rpg-drawer');
  assert.match(drawer, /background:\s*var\(--rpg-shell\);/);
  assert.match(drawer, /border-left:\s*2px solid /);
  assert.match(drawer, /border-radius:\s*0;/);
  // Status hues: the tokens, on the affix chips and (through the view) on the canvas
  assert.match(CSS, /\.rpg-affix-chip\.is-cursed \{[^}]*var\(--state-blocked\)/);
  assert.match(CSS, /\.rpg-affix-chip\.is-sealed \{[^}]*var\(--state-queued\)/);
  assert.match(rule('.rpg-root'), /--state-blocked:\s*var\(--state-blocked-night\);/);
  const appCss = readFileSync(resolve(STATIC_DIR, 'app.css'), 'utf8');
  for (const [key, token] of [['blocked', '--state-blocked-night'], ['active', '--state-active-night'], ['queued', '--state-queued-night'], ['done', '--state-done-night']]) {
    const m = appCss.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6});`));
    assert.ok(m, token);
    assert.equal(RPG_STATE_COLORS[key], m[1].toLowerCase(), `the canvas default for "${key}" is the site's ${token}`);
  }
  assert.equal(/monospace'|"monospace"|px monospace|px sans-serif/.test(readFileSync(resolve(RPG_DIR, 'rpg-render.js'), 'utf8').replace(/mono: '[^']*',|sans: '[^']*',/g, '')), false, 'no canvas font is written out by hand');

  // Which hue a monster wears
  const real = (extra) => ({ track: 'real', affixes: [], stage: 'dev', ...extra });
  assert.equal(monsterStateKey(real({ askPending: true, affixes: ['cursed'] })), 'decision');
  assert.equal(monsterStateKey(real({ awaitingDecision: true })), 'decision');
  assert.equal(monsterStateKey(real({ affixes: ['cursed'] })), 'blocked');
  assert.equal(monsterStateKey(real({ affixes: ['enraged'] })), 'blocked');
  assert.equal(monsterStateKey(real({ affixes: ['sealed'] })), 'queued');
  assert.equal(monsterStateKey(real({ stage: 'plan' })), 'queued');
  assert.equal(monsterStateKey(real({})), 'active');
  assert.equal(monsterStateKey({ track: 'wild', affixes: [] }), 'wild');

  // Minimap: status hues; what is blocked or waits on the owner is larger and has a pulsing ring; a theme the
  // view read off the page replaces the defaults
  const renderer = createRpgRenderer({ manifest: MANIFEST });
  const dots = [
    real({ id: 'm-ask', x: 400, y: 400, askPending: true }),
    real({ id: 'm-ci', x: 800, y: 400, affixes: ['cursed'] }),
    real({ id: 'm-dev', x: 1200, y: 400 }),
    real({ id: 'm-plan', x: 1600, y: 400, stage: 'plan' }),
    { id: 'w1', track: 'wild', affixes: [], x: 300, y: 900 },
  ];
  const snap = { monsters: dots, heroes: [], banners: [{ id: 'b', x: 1000, y: 900, color: '#22d3ee', count: 4 }], player: null };
  const draw = () => {
    const ctx = recordingCtx();
    renderer.renderMinimap(ctx, snap, null, 1280, 720, 224, 140);
    const fills = [];
    const arcs = ctx.calls.filter((c) => c.name === 'arc');
    const ends = ctx.calls.filter((c) => c.name === 'fill' || c.name === 'stroke');
    return { ctx, arcs, ends, fills };
  };
  const first = draw();
  const radiusOf = (hue) => {
    // the arc drawn just before the fill() made with that hue
    const calls = first.ctx.calls;
    for (let i = 0; i < calls.length; i += 1) {
      if (calls[i].name === 'fill' && calls[i].fill === hue) {
        for (let j = i - 1; j >= 0; j -= 1) if (calls[j].name === 'arc') return calls[j].args[2];
      }
    }
    return null;
  };
  assert.equal(radiusOf(RPG_STATE_COLORS.active), 2.8);
  assert.equal(radiusOf(RPG_STATE_COLORS.queued), 2.8);
  assert.equal(radiusOf(RPG_STATE_COLORS.blocked), 4, 'blocked: larger');
  assert.equal(radiusOf(RPG_STATE_COLORS.decision), 4, 'waiting on the owner: larger, amber');
  assert.equal(first.ctx.calls.filter((c) => c.name === 'stroke' && /^rgba\(/.test(String(c.stroke))).length, 2, 'a pulse ring around each of the two');
  assert.ok(first.ctx.calls.some((c) => c.name === 'fillRect' && c.fill === '#22d3ee'), 'the banner is a small flag in its colour');
  renderer.stepVfx(0.35);
  const later = draw();
  const ringOf = (run) => run.ctx.calls.filter((c) => c.name === 'arc' && c.args[2] > 5).map((c) => c.args[2].toFixed(2)).join(',');
  assert.notEqual(ringOf(first), ringOf(later), 'the ring pulses');
  renderer.setTheme({ state: { active: '#123456', blocked: 'not-a-colour' }, fonts: { mono: 'Test Mono' } });
  assert.deepEqual([renderer.getTheme().state.active, renderer.getTheme().state.blocked, renderer.getTheme().fonts.mono], ['#123456', RPG_STATE_COLORS.blocked, 'Test Mono']);
  const themed = recordingCtx();
  renderer.renderMinimap(themed, snap, null, 1280, 720, 224, 140);
  assert.ok(themed.calls.some((c) => c.name === 'fill' && c.fill === '#123456'), 'the token read off the page is the one drawn');
  // ... and the tier badge is set in the font stack the page gave
  const hud = recordingCtx();
  renderer.render(hud, { ...snap, banners: [], monsters: [real({ id: 'x', x: 900, y: 500, tier: 3, hp: 5, maxHp: 6, radius: 20 })] }, createCameraState({ x: 900, y: 500, zoom: 1 }), 1280, 720, {});
  assert.equal(hud.calls.find((c) => c.name === 'fillText' && c.args[0] === 'T3').font, 'bold 9px Test Mono');
});

// ============================================================================
// 8. Idle frame rate
// ============================================================================

test('PR-R4 idle: three quiet seconds and the stage draws at 30 fps; any input or effect brings 60 back at once', () => {
  assert.deepEqual([RPG_IDLE_AFTER_MS, RPG_IDLE_FPS, RPG_ACTIVE_FPS], [3000, 30, 60]);
  const gov = createFrameGovernor();
  const STEP = 1000 / 60;
  let now = 5000;
  const run = (frames, activeEveryFrame = false) => {
    let drawn = 0;
    for (let i = 0; i < frames; i += 1) {
      now += STEP;
      if (activeEveryFrame) gov.noteActivity(now);
      if (gov.shouldDraw(now)) drawn += 1;
    }
    return drawn;
  };
  // The first three seconds after the first frame: every frame
  assert.equal(run(180), 180);
  assert.equal(gov.getStats(now).mode, 'active');
  // Quiet: within a few frames it is every other frame
  run(6);
  assert.equal(gov.isIdle(now), true);
  assert.deepEqual([gov.getStats(now).mode, gov.getStats(now).targetFps], ['idle', 30]);
  assert.equal(run(60), 30, 'one second of idle: 30 frames drawn');
  assert.equal(run(600), 300, 'and it stays there');
  // One input: the very next frame is drawn, and every one after it for three seconds
  gov.noteActivity(now);
  assert.equal(gov.getStats(now).mode, 'active');
  assert.equal(run(60), 60, 'one second after an input: 60 frames drawn');
  assert.equal(run(119), 119);
  run(8);
  assert.equal(run(60), 30, 'quiet again');
  // Something going on every frame (a fight, a camera move): never throttled
  assert.equal(run(600, true), 600);
  // A 120 Hz display idles at 30 too, and runs at its own rate when active
  const fast = createFrameGovernor();
  let t = 0;
  let drawnFast = 0;
  for (let i = 0; i < 120 * 5; i += 1) {
    t += 1000 / 120;
    if (i >= 120 * 4 && fast.shouldDraw(t)) drawnFast += 1;
    else if (i < 120 * 4) fast.shouldDraw(t);
  }
  assert.ok(drawnFast >= 29 && drawnFast <= 31, `120 Hz idle second: ${drawnFast} frames`);
  const stats = gov.getStats(now);
  assert.equal(stats.drawn + stats.skipped, 180 + 6 + 60 + 600 + 60 + 119 + 8 + 60 + 600);
});

test('PR-R4 idle in the view: the loop halves after three quiet seconds, a key or a walking Guild Master restores it, and time is not lost', async () => {
  const g = mountView({ tasks: [row('quiet-1', 'alpha', 'C1')] });
  try {
    await g.settle();
    const perSecond = () => {
      const a = g.drawn();
      g.frames(60);
      return g.drawn() - a;
    };
    g.frames(30);
    g.key('keydown', 'F13'); // somebody is there
    assert.equal(perSecond(), 60);
    // Let everything settle (scrolls land, the camera arrives), then stay quiet
    g.frames(60 * 14);
    assert.equal(g.debug.getDebugState().frame.mode, 'idle');
    assert.equal(g.debug.getDebugState().frame.targetFps, 30);
    assert.equal(perSecond(), 30, 'idle: 30 of 60 animation frames drawn');
    // Sim time still runs at wall-clock speed: a skipped frame is made up by the next one
    const t0 = g.sim.time;
    g.frames(120);
    assert.ok(Math.abs((g.sim.time - t0) - 2) < 0.08, `two seconds of frames advanced the world ${(g.sim.time - t0).toFixed(3)}s`);
    // A key press: full rate from the next frame on
    g.key('keydown', 'F13');
    assert.equal(perSecond(), 60, 'input: 60 again');
    assert.equal(g.debug.getDebugState().frame.mode, 'active');
    // Quiet again, then the Guild Master is sent walking (click-to-move): full rate for as long as it walks
    g.frames(60 * 4);
    assert.equal(perSecond(), 30);
    g.sim.setPlayerInput({ clickTarget: { x: g.sim.player.x + 260, y: g.sim.player.y + 10 } });
    assert.ok(g.sim.player.path.length > 0);
    assert.equal(perSecond(), 60, 'an effect on the stage: 60 again');
    // A blow struck without any input (a palette verb, a script): its pose stays on the actor, the stage still
    // goes quiet; a skill of the owner's still in flight keeps the full rate for as long as it flies
    g.frames(60 * 6);
    g.sim.triggerPrimaryAttack();
    assert.equal(g.sim.player.pose, 'attack');
    g.frames(60 * 5);
    assert.equal(g.sim.player.pose, 'attack', 'the pose is still on the actor');
    assert.equal(perSecond(), 30, 'and the stage is idle all the same');
    g.sim.skillEngine.activeZones.push({ id: 'z-test', isPlayer: true, x: 0, y: 0, radius: 1, remainingSec: 999, tickTimer: 999, hitIds: new Set() });
    const ownZone = g.sim.skillEngine.activeZones[g.sim.skillEngine.activeZones.length - 1];
    g.frames(4);
    assert.equal(g.debug.getDebugState().frame.mode, 'active', "the owner's zone on the field: full rate");
    g.sim.skillEngine.activeZones.splice(g.sim.skillEngine.activeZones.indexOf(ownZone), 1);
    g.sim.skillEngine.activeZones.push({ id: 'z-hero', isPlayer: false, x: 0, y: 0, radius: 1, remainingSec: 999, tickTimer: 999, hitIds: new Set() });
    g.frames(60 * 5);
    assert.equal(perSecond(), 30, "an adventurer's zone does not keep the stage at full rate");
    g.sim.skillEngine.activeZones.length = 0;
    // Nobody at the keyboard and a task ships: its reward burst and the celebration play at the full rate
    g.frames(60 * 4);
    assert.equal(g.debug.getDebugState().frame.mode, 'idle');
    g.view.updateData([row('quiet-1', 'alpha', 'C1', { state: 'closed', stage: 'ship' })], null);
    g.frames(3);
    assert.equal(g.debug.getDebugState().frame.mode, 'active', 'a shipped task wakes the stage');
    assert.equal(perSecond(), 60);
    // (the adventurer walks to the reward counter and may brush past the Guild Master, which moves the camera:
    // give the scene up to twenty seconds to come to rest)
    let quietAfter = null;
    for (let sec = 1; sec <= 20 && quietAfter === null; sec += 1) {
      g.frames(60);
      if (g.debug.getDebugState().frame.mode === 'idle') quietAfter = sec;
    }
    assert.ok(quietAfter !== null, 'the stage settles again');
    assert.equal(perSecond(), 30, 'at the idle rate');
    // The demo keeps it at full rate throughout
    g.frames(60 * 6);
    g.view.triggerDemo();
    g.frames(60 * 4);
    assert.equal(perSecond(), 60);
  } finally {
    g.close();
  }
});

// ============================================================================
// 9. Skill book, dressing room and the banner scroll (the view's DOM)
// ============================================================================

test('PR-R4 drawers: the skill book is a loadout row, tabs and one equip button per card; the dressing room is tabs and thumbnails; no native select', async () => {
  const opened = [];
  const projects = [];
  const g = mountView({ tasks: denseTasks(), opened, projects });
  try {
    await g.settle();
    g.frames(3);
    const all = (pred) => findAll(g.root, pred);
    const drawerBody = () => all(hasClass('rpg-drawer-body'))[0];

    // ---- skill book
    g.debug.showDrawer('skills');
    assert.equal(g.root.classList.contains('has-drawer'), true);
    assert.equal(g.debug.getDebugState().drawerInsetPx, 400, 'the camera is told how wide the drawer is');
    const slots = all(hasData('rpgLoadoutSlot'));
    assert.deepEqual(slots.map((n) => n.dataset.rpgLoadoutSlot), ['Q', 'W', 'E', 'R', 'Space']);
    assert.deepEqual(slots.map((n) => n.children[0].textContent), ['Q/1', '2', '3', 'R/4', 'Shift'], 'each under the key that fires it');
    assert.deepEqual(slots.map((n) => n.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'false'], 'Q is the target at first');
    // the row is the first thing in the book, above the tabs and the cards
    const order = drawerBody().children.map((n) => n.className.split(' ')[0]);
    assert.deepEqual(order, ['rpg-loadout', 'rpg-tab-bar', 'rpg-skill-list']);
    const tabs = all(hasData('rpgSkillTab'));
    assert.deepEqual(tabs.map((n) => n.dataset.rpgSkillTab), ['all', 'mine', 'any', 'plugin']);
    const cards = () => all(hasClass('rpg-skill-card'));
    const total = cards().length;
    assert.equal(total, g.sim.skillRegistry.size, 'every skill is one card');
    for (const card of cards()) {
      const buttons = findAll(card, (n) => n.tagName === 'BUTTON');
      assert.equal(buttons.length, 1, 'one equip button per card (not five)');
      assert.equal(buttons[0].dataset.rpgEquipSlot, 'Q');
      assert.equal(card.children.length, 2, 'name + numbers on the left, the button on the right');
      assert.ok(card.textContent.includes(card.dataset.rpgSkillId), 'the skill id is on the card');
    }
    // pick the R slot, equip the first card that is not worn there: it goes to R and nowhere else
    slots[3].click();
    assert.equal(all(hasData('rpgLoadoutSlot'))[3].getAttribute('aria-checked'), 'true');
    const wornBefore = { ...g.sim.player.loadout };
    const target = cards().find((c) => c.dataset.rpgSkillId !== wornBefore.R);
    const btn = findAll(target, (n) => n.tagName === 'BUTTON')[0];
    assert.equal(btn.dataset.rpgEquipSlot, 'R');
    assert.match(btn.textContent, /^裝備 R\/4$/);
    btn.click();
    await tick(5);
    assert.equal(g.sim.player.loadout.R, target.dataset.rpgSkillId);
    for (const slot of ['Q', 'W', 'E', 'Space']) {
      if (wornBefore[slot] !== target.dataset.rpgSkillId) assert.equal(g.sim.player.loadout[slot], wornBefore[slot], `${slot} untouched`);
    }
    const again = cards().find((c) => c.dataset.rpgSkillId === target.dataset.rpgSkillId);
    assert.match(findAll(again, (n) => n.tagName === 'BUTTON')[0].textContent, /^已在 R\/4$/);
    assert.ok(findAll(again, hasClass('rpg-skill-worn')).some((n) => n.textContent === 'R/4'), 'the card says where it is worn');
    assert.equal(all(hasData('rpgLoadoutSlot'))[3].children[1].textContent, again.children[0].children[0].children[0].textContent, 'and the row shows it');
    // a tab narrows the list
    all(hasData('rpgSkillTab', 'mine'))[0].click();
    const mine = cards();
    assert.ok(mine.length > 0 && mine.length < total);
    for (const c of mine) assert.equal(g.sim.skillRegistry.get(c.dataset.rpgSkillId).classId, g.sim.player.classId);

    // ---- dressing room
    g.debug.showDrawer('wardrobe');
    const partTabs = all(hasData('rpgWardrobeTab'));
    assert.deepEqual(partTabs.map((n) => n.dataset.rpgWardrobeTab), ['class', 'hair', 'head', 'top', 'bottom', 'weapon']);
    const tilesOf = (part) => all(hasData('rpgPart', part));
    assert.equal(tilesOf('hairStyle').length, 8, 'the hair tab is open: eight thumbnails');
    for (const tile of tilesOf('hairStyle')) assert.equal(findAll(tile, (n) => n.tagName === 'CANVAS').length, 1, 'each tile is a picture');
    const wanted = tilesOf('hairStyle').find((n) => n.dataset.value !== g.sim.player.paperdoll.hairStyle);
    wanted.click();
    assert.equal(g.sim.player.paperdoll.hairStyle, wanted.dataset.value, 'what is clicked is what is worn, at once');
    assert.equal(wanted.getAttribute('aria-pressed'), 'true');
    const swatch = all(hasData('rpgSwatch', 'hairColor')).find((n) => n.dataset.value.toLowerCase() !== g.sim.player.paperdoll.hairColor.toLowerCase());
    swatch.click();
    assert.equal(g.sim.player.paperdoll.hairColor.toLowerCase(), swatch.dataset.value.toLowerCase());
    const counts = {};
    for (const [tab, part] of [['head', 'headwear'], ['top', 'topStyle'], ['bottom', 'bottomStyle'], ['weapon', 'weaponStyle'], ['class', 'classId']]) {
      all(hasData('rpgWardrobeTab', tab))[0].click();
      counts[tab] = tilesOf(part).length;
    }
    assert.deepEqual(counts, { head: 9, top: 8, bottom: 6, weapon: 6, class: 6 });
    const cls = tilesOf('classId').find((n) => n.dataset.value !== g.sim.player.classId);
    cls.click();
    assert.equal(g.sim.player.classId, cls.dataset.value);
    assert.ok(all((n) => n.textContent === '儲存紙娃娃造型' && n.tagName === 'BUTTON').length === 1);

    // ---- no native select anywhere in the guild
    for (const kind of ['skills', 'wardrobe', 'bestiary', 'guild', 'bounty']) {
      g.debug.showDrawer(kind);
      assert.equal(all((n) => n.tagName === 'SELECT' || n.tagName === 'OPTION').length, 0, `${kind}: no native select`);
    }
    g.debug.closeDrawer();
    assert.equal(g.root.classList.contains('has-drawer'), false);
    assert.equal(g.debug.getDebugState().drawerInsetPx, 0);

    // ---- a banner unrolled: its tasks, each a row that opens the task; the project callback for the list view
    const state = g.debug.getDebugState();
    assert.ok(state.bannersCount > 0 && state.lod.aggregated > 0);
    assert.equal(state.monstersCount, state.lod.individuals + [...g.sim.monsters.values()].filter((m) => m.track === 'wild').length);
    const banner = [...g.sim.banners.values()].sort((x, y) => y.count - x.count)[0];
    g.sim.player.x = banner.x;
    g.sim.player.y = banner.y;
    assert.equal(g.sim.interactNearest(128).kind, 'banner');
    const pop = all(hasClass('rpg-drawer'))[0];
    assert.equal(pop.hidden, false);
    assert.ok(pop.textContent.includes('專案捲軸') && pop.textContent.includes(banner.projectId));
    const rows = findAll(pop, hasData('rpgTask'));
    const ids = rows.map((n) => n.dataset.rpgTask);
    assert.deepEqual(ids.sort(), [...g.sim.monsters.values()].filter((m) => m.track === 'real' && m.projectId === banner.projectId).map((m) => m.taskId).sort());
    for (const task of banner.tasks) assert.ok(ids.includes(task.taskId));
    rows[0].click();
    assert.deepEqual(opened, [rows[0].dataset.rpgTask]);
    findAll(pop, (n) => n.tagName === 'BUTTON' && n.textContent === '在任務列表篩選此專案')[0].click();
    assert.deepEqual(projects, [{ projectId: banner.projectId, habitat: banner.habitat, taskIds: banner.tasks.map((tk) => tk.taskId) }]);
    g.key('keydown', 'Escape');
    assert.equal(pop.hidden, true);
  } finally {
    g.close();
  }
});

// ============================================================================
// 10. Hygiene: the whole RPG front end
// ============================================================================

test('PR-R4 hygiene: no HTML injection, no native select, no external URL, no So glyph, no personal path in any RPG file', () => {
  const files = readdirSync(RPG_DIR).filter((f) => f.endsWith('.js') || f.endsWith('.css')).sort();
  assert.ok(files.length >= 12, files.join(','));
  for (const must of ['rpg-sim.js', 'rpg-render.js', 'rpg-view.js', 'rpg-drawers.js', 'rpg-command.js', 'rpg.css']) assert.ok(files.includes(must), must);
  const svgNsLiteral = "'http://www.w3.org/2000/svg'";
  const innerHtmlRe = /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write\(/;
  const nativeSelectRe = /createElement\(\s*['"](select|option)['"]|<select\b|<option\b/i;
  const extUrlRe = /https?:\/\/|(^|[^:\w])\/\/[a-z0-9-]+\.[a-z]{2,}/i;
  const personalPathRe = /\/Users\/|\/home\/[a-z]|~\/\.|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}|claude-tmp/;
  const scanned = [...files.map((f) => resolve(RPG_DIR, f)), fileURLToPath(import.meta.url), resolve(__dirname, 'rpg_e2e.mjs')];
  for (const path of scanned) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const src = readFileSync(path, 'utf8');
    const isRpgSource = path.startsWith(RPG_DIR);
    assert.equal(/\p{So}/u.test(src), false, `${name}: no Unicode So glyph`);
    if (!isRpgSource) continue; // the two test files are only held to the glyph rule here (they name the patterns)
    const code = src.replaceAll(svgNsLiteral, '');
    assert.equal(innerHtmlRe.test(src), false, `${name}: no HTML injection`);
    assert.equal(nativeSelectRe.test(src), false, `${name}: no native select`);
    assert.equal(extUrlRe.test(code), false, `${name}: no external URL`);
    assert.equal(personalPathRe.test(src), false, `${name}: no personal path or address`);
  }
  // The manifest and the audit allowance carry no path outside the repo either
  for (const rel of ['src/tt/ui/static/assets/rpg/manifest.json']) {
    assert.equal(personalPathRe.test(readFileSync(resolve(REPO_DIR, rel), 'utf8')), false, rel);
  }
});
