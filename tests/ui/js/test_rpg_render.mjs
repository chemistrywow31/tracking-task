// Unit & integration tests for tt RPG Wave 2: walkmask bridge, manifest integrity,
// HD-2D renderer + VFX + occlusion + minimap, Web Audio engine, and interactive view hygiene.
// Run directly: node --test tests/ui/js/test_rpg_render.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WORLD_H,
  WORLD_W,
  findPath,
  getHabitatAt,
  getStation,
  isPointWalkable,
  loadWalkmaskData,
} from '../../../src/tt/ui/static/rpg/rpg-world.js';
import {
  CLASS_IDS,
  MONSTER_SPECIES_IDS,
  getClassMeta,
  getRankForClass,
} from '../../../src/tt/ui/static/rpg/rpg-progression.js';
import {
  AWAKENING_OVERLAYS,
  BOTTOM_STYLES,
  HAIR_STYLES,
  HEADWEAR_STYLES,
  TOP_STYLES,
  WEAPON_STYLES,
  createGuildMasterPaperdoll,
} from '../../../src/tt/ui/static/rpg/rpg-paperdoll.js';
import { createRpgSim } from '../../../src/tt/ui/static/rpg/rpg-sim.js';
import {
  CAMERA_LIMITS,
  createCameraState,
  createRpgRenderer,
  fitWorldCamera,
  minimapPointToWorld,
  panCameraBy,
  resolveAmbientLandmarks,
  resolveManifestAssets,
  screenToWorld,
  stepCamera,
  worldToScreen,
  zoomCameraAt,
} from '../../../src/tt/ui/static/rpg/rpg-render.js';
import { SFX_NAMES, createRpgAudio } from '../../../src/tt/ui/static/rpg/rpg-audio.js';
import {
  WILD_KILL_MAX_RETRIES,
  clampAssistComboPeak,
  clampWildKillCombo,
  createRpgView,
  formatHudRankLine,
  isBusyApiResult,
  newRequestId,
  pickUrgentBounty,
  resolveStationInteraction,
  summarizeGuildWorld,
  taskClassificationSignature,
  wildKillRetryDelayMs,
} from '../../../src/tt/ui/static/rpg/rpg-view.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RPG_DIR = resolve(__dirname, '../../../src/tt/ui/static/rpg');
const ASSETS_DIR = resolve(__dirname, '../../../src/tt/ui/static/assets/rpg');

function createMockCanvasContext() {
  const calls = [];
  const noop = (name) => (...args) => {
    calls.push([name, args.length]);
  };
  const grad = { addColorStop: () => {} };
  return {
    calls,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: noop('save'),
    restore: noop('restore'),
    translate: noop('translate'),
    scale: noop('scale'),
    rotate: noop('rotate'),
    setTransform: noop('setTransform'),
    clearRect: noop('clearRect'),
    fillRect: noop('fillRect'),
    strokeRect: noop('strokeRect'),
    drawImage: noop('drawImage'),
    beginPath: noop('beginPath'),
    closePath: noop('closePath'),
    moveTo: noop('moveTo'),
    lineTo: noop('lineTo'),
    arc: noop('arc'),
    ellipse: noop('ellipse'),
    fill: noop('fill'),
    stroke: noop('stroke'),
    fillText: noop('fillText'),
    strokeText: noop('strokeText'),
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
  };
}

// ============================================================================
// 1. Syntax & Strict Red-Line Hygiene Across ALL RPG JS & CSS Files
// ============================================================================

test('all RPG .js files pass node --check syntax validation', () => {
  const jsFiles = readdirSync(RPG_DIR).filter((f) => f.endsWith('.js')).sort();
  assert.ok(jsFiles.length >= 9, `Expected >= 9 RPG JS files, found ${jsFiles.length}`);
  for (const f of jsFiles) {
    execFileSync(process.execPath, ['--check', resolve(RPG_DIR, f)], { stdio: 'pipe' });
  }
});

test('all RPG JS and CSS files satisfy zero innerHTML, zero <select, zero URLs, zero So emoji', () => {
  const files = readdirSync(RPG_DIR).filter((f) => f.endsWith('.js') || f.endsWith('.css')).sort();
  assert.ok(files.includes('rpg-render.js'));
  assert.ok(files.includes('rpg-audio.js'));
  assert.ok(files.includes('rpg-view.js'));
  assert.ok(files.includes('rpg.css'));

  const emojiRe = /\p{So}/u;
  const innerHtmlRe = new RegExp('inner' + 'HTML', 'i');
  const nativeSelectRe = /<\s*select\b|createElement\(\s*['"]select['"]\s*\)/i;
  const extUrlRe = /https?:\/\//i;
  const svgNsLiteral = 'http://www.w3.org/2000/svg';

  for (const f of files) {
    const src = readFileSync(resolve(RPG_DIR, f), 'utf8');
    const withoutSvgNs = src.replaceAll(svgNsLiteral, '');
    assert.equal(innerHtmlRe.test(src), false, `${f} must not contain innerHTML`);
    assert.equal(nativeSelectRe.test(src), false, `${f} must not use native <select>`);
    assert.equal(extUrlRe.test(withoutSvgNs), false, `${f} must not contain external URLs`);
    assert.equal(emojiRe.test(src), false, `${f} must not contain Unicode So emoji`);
  }
});

// ============================================================================
// 2. Wave 0 walkmask.json Bridge & Full 9-Station + 5-Habitat A* Connectivity
// ============================================================================

test('walkmask.json decodes rle_pairs cleanly and connects all 10 stations & 5 habitats via A*', () => {
  const wmJson = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));
  assert.equal(wmJson.encoding, 'rle_pairs');

  const world = loadWalkmaskData(wmJson);
  assert.equal(world.source, 'walkmask_json');
  assert.equal(world.width, WORLD_W);
  assert.equal(world.height, WORLD_H);
  assert.equal(world.stationIds.length, 10); // nine painted in walkmask.json + the PR-R3 Emergency Bounty Beacon

  // Verify bidirectional station aliases
  assert.equal(getStation(world, 'citadel_portal').x, getStation(world, 'citadel_gate').x);
  assert.equal(getStation(world, 'campfire_lounge').x, getStation(world, 'tavern_lounge').x);

  const origin = getStation(world, 'bounty_board');
  assert.ok(origin, 'bounty_board station must resolve');
  assert.equal(isPointWalkable(world, origin.x, origin.y, 6), true);

  for (const sid of world.stationIds) {
    const st = getStation(world, sid);
    assert.ok(st, `Station ${sid} must exist`);
    assert.equal(isPointWalkable(world, st.x, st.y, 6), true, `Station ${sid} must be walkable`);
    if (sid !== 'bounty_board') {
      const path = findPath(world, origin, st, { clearance: 8 });
      assert.ok(path.length > 0, `Expected A* path from bounty_board to station ${sid}`);
    }
  }

  const habIds = Object.keys(world.habitats);
  assert.equal(habIds.length, 5);
  for (const hid of habIds) {
    const hab = world.habitats[hid];
    assert.ok(Array.isArray(hab.spawnPoints) && hab.spawnPoints.length >= 4, `${hid} must have spawnPoints`);
    assert.equal(getHabitatAt(world, hab.cx, hab.cy)?.id, hid);
    assert.equal(isPointWalkable(world, hab.cx, hab.cy, 6), true, `Habitat ${hid} center must be walkable`);
    for (const sp of hab.spawnPoints) {
      assert.equal(isPointWalkable(world, sp.x, sp.y, 6), true, `Spawn (${sp.x},${sp.y}) in ${hid} must be walkable`);
    }
    const path = findPath(world, origin, { x: hab.cx, y: hab.cy }, { clearance: 8 });
    assert.ok(path.length > 0, `Expected A* path from bounty_board to habitat ${hid}`);
  }
});

// ============================================================================
// 3. Manifest Completeness Across All Paper-Doll Enums, 16 Species & 9 Masks
// ============================================================================

test('manifest.json resolves every paper-doll enum, 16 monster species, overlord, chest, and 9 masks while disabled RPG PNGs are pruned', () => {
  const manifest = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'manifest.json'), 'utf8'));
  const resolved = resolveManifestAssets(manifest);

  assert.equal(resolved.ok, true, `Missing manifest entries: ${resolved.missing.join(', ')}`);
  assert.equal(manifest.masks.length, 9);
  assert.equal(HAIR_STYLES.length, 8);
  assert.equal(HEADWEAR_STYLES.length, 8);
  assert.equal(TOP_STYLES.length, 8);
  assert.equal(BOTTOM_STYLES.length, 6);
  assert.equal(WEAPON_STYLES.length, 6);
  assert.equal(AWAKENING_OVERLAYS.length, 5);
  assert.equal(MONSTER_SPECIES_IDS.length, 16);

  assert.equal(existsSync(resolve(ASSETS_DIR, 'walkmask.json')), true, 'walkmask.json stays intact');
  for (const relFile of resolved.files) {
    if (relFile.endsWith('.png')) {
      assert.equal(existsSync(resolve(ASSETS_DIR, relFile)), false, `Disabled RPG PNG should be pruned: ${relFile}`);
    }
  }
});

// ============================================================================
// 4. Full HD-2D Render Pass During Active 6-Phase Demo Scenario + Camera + Minimap
// ============================================================================

test('rpg-render.js renders full Demo Scenario with skills, VFX, occlusion masks, preview & minimap cleanly', () => {
  const manifest = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'manifest.json'), 'utf8'));
  const wmJson = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));
  const world = loadWalkmaskData(wmJson);

  const sim = createRpgSim({ world, seed: 4242 });
  const renderer = createRpgRenderer({ manifest });
  const camera = createCameraState({ x: 760, y: 920, zoom: 1.05 });

  // Camera math invariants
  const wPt = screenToWorld(camera, 640, 360, 1280, 720);
  const sPt = worldToScreen(camera, wPt.x, wPt.y, 1280, 720);
  assert.ok(Math.abs(sPt.x - 640) < 0.01 && Math.abs(sPt.y - 360) < 0.01);
  zoomCameraAt(camera, 1.35, 500, 300, 1280, 720);
  assert.ok(camera.zoom >= CAMERA_LIMITS.minZoom && camera.zoom <= CAMERA_LIMITS.maxZoom);
  panCameraBy(camera, 40, -30, 1280, 720);
  assert.equal(camera.followActive, false);
  fitWorldCamera(camera, 1280, 720);
  const mmWorld = minimapPointToWorld(112, 70, 224, 140);
  assert.ok(Math.abs(mmWorld.x - WORLD_W * 0.5) < 1 && Math.abs(mmWorld.y - WORLD_H * 0.5) < 1);

  // Run full 6-phase Demo Scenario and execute render passes with live VFX!
  sim.startDemoScenario();
  const ctx = createMockCanvasContext();
  const mmCtx = createMockCanvasContext();
  let totalVfxIngested = 0;

  // Inject explicit VFX showcase (all VFX types) alongside real sim events
  renderer.ingestEvents([
    { type: 'slash_arc', x: 700, y: 800, angle: 0.4, arcDeg: 140, range: 90, color: '#00e5ff', accent: '#ffffff', durationSec: 0.4 },
    { type: 'beam', x: 700, y: 800, tx: 960, ty: 820, width: 40, color: '#eab308', accent: '#ffffff', durationSec: 0.4 },
    { type: 'lightning_chain', points: [{ x: 700, y: 800 }, { x: 820, y: 780 }, { x: 920, y: 830 }], color: '#8b5cf6', accent: '#67e8f9', durationSec: 0.4 },
    { type: 'ground_ring', phase: 'detonate', x: 820, y: 780, radius: 96, color: '#f97316', accent: '#fef08a', durationSec: 0.5 },
    { type: 'dash_ghost', x: 730, y: 800, facing: 1, color: '#00e5ff', durationSec: 0.4 },
    { type: 'shield_shatter', x: 820, y: 780, radius: 34, color: '#38bdf8', durationSec: 0.5 },
    { type: 'damage_number', x: 820, y: 750, value: 420, shieldHit: true, color: '#38bdf8', durationSec: 0.7 },
    { type: 'level_up_pillar', x: 700, y: 800, newLevel: 15, evolved: true, color: '#eab308', durationSec: 1.2 },
    { type: 'ult_dim', x: 700, y: 800, color: '#00e5ff', durationSec: 0.55 },
    { type: 'screen_shake', intensity: 8, durationSec: 0.2 },
  ]);

  for (let step = 0; step < 190; step += 1) {
    sim.step(0.1);
    const ev = sim.drainEvents();
    totalVfxIngested += ev.vfx.length;
    renderer.ingestEvents(ev.vfx);
    renderer.stepVfx(0.1);

    if (step % 15 === 0) {
      const snap = sim.getSnapshot();
      stepCamera(camera, 0.1, snap.cameraTarget, 1280, 720);
      const stats = renderer.render(ctx, snap, camera, 1280, 720, { hoveredId: snap.player.id });
      assert.ok(stats.drawItems >= 12, `Expected >=12 Y-sorted items (incl. 9 masks), got ${stats.drawItems}`);
      renderer.renderMinimap(mmCtx, snap, camera, 1280, 720, 224, 140);
    }
  }

  assert.equal(sim.demo.completed, true, 'Demo scenario should complete all 6 phases');
  assert.ok(totalVfxIngested > 0, 'Demo scenario must emit combat/skill VFX events');
  assert.ok(ctx.calls.length > 200, 'Main canvas must receive rich render draw calls');
  assert.ok(mmCtx.calls.length > 20, 'Minimap canvas must receive draw calls');

  // Paper-doll preview & hit testing
  const prevCtx = createMockCanvasContext();
  renderer.renderPaperdollPreview(prevCtx, createGuildMasterPaperdoll(), 88, { width: 220, height: 220, pose: 'cast' });
  assert.ok(prevCtx.calls.length > 10);

  const snap = sim.getSnapshot();
  const hitPlayer = renderer.hitTestWorld(snap, snap.player.x, snap.player.y - 24);
  assert.equal(hitPlayer?.kind, 'player');

  renderer.dispose();
});

test('rpg-render.js cleanly renders Airship staging & stagingBlocked pre-launch badges and warm-up glow', () => {
  const manifest = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'manifest.json'), 'utf8'));
  const wmJson = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));
  const world = loadWalkmaskData(wmJson);

  const sim = createRpgSim({ world, seed: 4972, enableWildSpawner: false });
  const renderer = createRpgRenderer({ manifest });
  const camera = createCameraState({ x: sim.airship.x, y: sim.airship.y, zoom: 1.05 });

  const makeSpyTextCtx = () => {
    const base = createMockCanvasContext();
    const texts = [];
    let saves = 0;
    let restores = 0;
    const origSave = base.save;
    const origRestore = base.restore;
    base.save = () => { saves += 1; origSave(); };
    base.restore = () => { restores += 1; origRestore(); };
    base.fillText = (text, x, y) => {
      texts.push(String(text));
      base.calls.push(['fillText', 3]);
    };
    base.texts = texts;
    base.getBalance = () => ({ saves, restores });
    return base;
  };

  // 1. Active deploy staging (2 tasks, unblocked) -> renders "SRE 整備 ×2" badge
  sim.syncTasks([
    { id: 'r_dep_1', project: 'alpha', title: 'Rollout A', state: 'running', stage: 'deploy' },
    { id: 'r_dep_2', project: 'beta', title: 'Rollout B', state: 'running', stage: 'sre' },
  ]);
  const snapStaging = sim.getSnapshot();
  assert.equal(snapStaging.airship.state, 'staging');
  assert.equal(snapStaging.airship.stagingCount, 2);
  assert.equal(snapStaging.airship.stagingBlocked, false);

  const ctxStaging = makeSpyTextCtx();
  renderer.render(ctxStaging, snapStaging, camera, 1280, 720);
  assert.equal(ctxStaging.getBalance().saves, ctxStaging.getBalance().restores);
  assert.ok(ctxStaging.texts.includes('SRE 整備 ×2'), `Expected "SRE 整備 ×2" badge, got ${JSON.stringify(ctxStaging.texts)}`);

  // 2. Blocked deploy staging -> renders "SRE 受阻" badge
  sim.syncTasks([
    { id: 'r_dep_1', project: 'sre', title: 'Blocked rollout', state: 'blocked', stage: 'deploy' },
  ]);
  const snapBlocked = sim.getSnapshot();
  assert.equal(snapBlocked.airship.state, 'staging');
  assert.equal(snapBlocked.airship.stagingBlocked, true);

  const ctxBlocked = makeSpyTextCtx();
  renderer.render(ctxBlocked, snapBlocked, camera, 1280, 720);
  assert.equal(ctxBlocked.getBalance().saves, ctxBlocked.getBalance().restores);
  assert.ok(ctxBlocked.texts.includes('SRE 受阻'), `Expected "SRE 受阻" badge, got ${JSON.stringify(ctxBlocked.texts)}`);

  renderer.dispose();
});

// ============================================================================
// 5. Procedural Web Audio Engine Headless Safety & View Export Smoke
// ============================================================================

test('rpg-audio.js is a clean no-op in headless Node for all canonical cues and rpg-view exports factory', () => {
  const audio = createRpgAudio({ enabled: true, volume: 0.5 });
  assert.equal(audio.isEnabled(), true);
  assert.equal(audio.unlock(), false);
  for (const cue of SFX_NAMES) {
    assert.equal(audio.play(cue), false);
  }
  assert.equal(audio.toggle(), false);
  assert.equal(audio.isEnabled(), false);
  assert.equal(audio.setVolume(0.75), 0.75);
  audio.dispose();

  assert.equal(typeof createRpgView, 'function');
  const view = createRpgView({ container: null });
  assert.equal(typeof view.mount, 'function');
  assert.equal(typeof view.unmount, 'function');
  assert.equal(typeof view.updateData, 'function');
  assert.equal(typeof view.triggerDemo, 'function');
  assert.equal(typeof view.getDebugState, 'function');

  const demoRes = view.triggerDemo();
  assert.equal(demoRes.active, true);
  const dbg = view.getDebugState();
  assert.equal(dbg.demo.active, true);
  assert.ok(dbg.skillsCount >= 20);
  assert.ok(dbg.monstersCount >= 3);
});

// ============================================================================
// 6. Full rpg-view.js DOM Mount, 4 Style C Drawers, Custom Skill & Cleanup Test
// ============================================================================

function createMiniMockDocument() {
  const makeClassList = (el) => {
    const set = new Set();
    return {
      add: (...cls) => {
        for (const c of cls) if (c) set.add(c);
        el._className = [...set].join(' ');
      },
      remove: (...cls) => {
        for (const c of cls) set.delete(c);
        el._className = [...set].join(' ');
      },
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) set.delete(c);
          else set.add(c);
        } else if (force) set.add(c);
        else set.delete(c);
        el._className = [...set].join(' ');
        return set.has(c);
      },
      contains: (c) => set.has(c),
    };
  };

  function makeNode(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      children: [],
      childNodes: [],
      parentNode: null,
      ownerDocument: null,
      style: {},
      dataset: {},
      hidden: false,
      disabled: false,
      value: '',
      _textContent: '',
      _className: '',
      clientWidth: 1280,
      clientHeight: 720,
      offsetWidth: 240,
      offsetHeight: 110,
      isConnected: true,
      get className() { return this._className; },
      set className(v) {
        this._className = String(v || '');
        this.classList = makeClassList(this);
        for (const part of this._className.split(/\s+/)) {
          if (part) this.classList.add(part);
        }
      },
      get textContent() { return this._textContent; },
      set textContent(v) { this._textContent = String(v ?? ''); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          n.parentNode = this;
          this.children.push(n);
          this.childNodes.push(n);
        }
      },
      appendChild(n) { this.append(n); return n; },
      removeChild(n) {
        const idx = this.children.indexOf(n);
        if (idx >= 0) this.children.splice(idx, 1);
        const cIdx = this.childNodes.indexOf(n);
        if (cIdx >= 0) this.childNodes.splice(cIdx, 1);
        n.parentNode = null;
        return n;
      },
      replaceChildren(...nodes) {
        this.children.length = 0;
        this.childNodes.length = 0;
        this.append(...nodes);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        const arr = listeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(ev, payload = {}) {
        const arr = listeners.get(ev) || [];
        const evt = {
          type: ev,
          target: this,
          stopPropagation: () => {},
          preventDefault: () => {},
          ...payload,
        };
        for (const fn of arr) fn(evt);
      },
      contains(other) {
        if (other === this) return true;
        for (const c of this.children) {
          if (c.contains && c.contains(other)) return true;
        }
        return false;
      },
      getBoundingClientRect: () => ({ left: 0, top: 80, right: 1280, bottom: 112, width: 1280, height: 32 }),
      getContext: () => createMockCanvasContext(),
      focus: () => {},
    };
    node.classList = makeClassList(node);
    node.ownerDocument = doc;
    return node;
  }

  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    activeElement: null,
    defaultView: {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener: (ev, fn) => {
        if (!winListeners.has(ev)) winListeners.set(ev, []);
        winListeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        const arr = winListeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
    },
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    querySelector: () => null,
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const arr = docListeners.get(ev);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  return { doc, container: makeNode('div') };
}

function findAllNodes(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) {
    findAllNodes(ch, pred, out);
  }
  return out;
}

test('rpg-view.js mounts cleanly, opens all 4 Style C drawers with zero native select elements, and unmounts cleanly', async () => {
  const { container } = createMiniMockDocument();
  const apiCalls = [];
  const mockApi = async (path, body) => {
    apiCalls.push({ path, body });
    if (path === '/api/rpg/state') {
      return { ok: true, player: { name: 'Master', class_id: 'street_blade', xp: 400, gold: 120, crystals: 15 }, adventurers: [], bestiary: { species: [] }, leaderboard: [], recent_ledger: [] };
    }
    if (path === '/api/rpg/skills') {
      return { ok: true, skills: [] };
    }
    if (path === '/api/rpg/bestiary') {
      return { ok: true, species: [] };
    }
    if (path === '/api/rpg/leaderboard') {
      return { ok: true, adventurers: [], recent_ledger: [] };
    }
    if (path === '/api/rpg/skills/custom') {
      return { ok: true, created: true, skill: body };
    }
    return { ok: true };
  };

  const view = createRpgView({
    container,
    api: mockApi,
    getTasks: () => [
      { id: 't1', project: 'demo-proj', title: 'C2 Engine Build', state: 'running', risk_tier: 'C2' },
    ],
  });

  const root = view.mount();
  assert.ok(root, 'mount() must return root element');
  assert.equal(view.getDebugState().mounted, true);

  // Verify ZERO native SELECT elements in mounted tree
  const nativeSelects = findAllNodes(root, (n) => n.tagName === 'SELECT');
  assert.equal(nativeSelects.length, 0, 'Must render zero native <select> elements');

  // Click through all 4 Style C drawer buttons: 更衣室, 技能書, 圖鑑, 戰功榜
  const buttons = findAllNodes(root, (n) => n.tagName === 'BUTTON');
  const findBtnByText = (txt) => buttons.find((b) =>
    b.textContent.includes(txt) || (b.children || []).some((c) => c.textContent === txt));

  for (const [label, drawerId] of [['更衣室', 'wardrobe'], ['技能書', 'skills'], ['圖鑑', 'bestiary'], ['戰功榜', 'guild']]) {
    const btn = findBtnByText(label);
    assert.ok(btn, `Expected toolbar button "${label}"`);
    btn.dispatch('click');
    assert.equal(view.getDebugState().activeDrawer, drawerId);
    const selectsInDrawer = findAllNodes(root, (n) => n.tagName === 'SELECT');
    assert.equal(selectsInDrawer.length, 0, `Drawer ${drawerId} must contain zero native <select> elements`);
  }

  // Test updateData & triggerDemo & unmount cleanly
  view.updateData([
    { id: 't2', project: 'beta', title: 'C3 Dragon Boss', state: 'running', risk_tier: 'C3', priority: 0 },
  ]);
  view.triggerDemo();
  assert.equal(view.getDebugState().demo.active, true);

  view.unmount();
  assert.equal(view.getDebugState().mounted, false);
  assert.equal(container.children.length, 0);
});

test('lounge spots stay >=52px apart on walkmask.json & live post-activation ship auto-syncs idempotently', async () => {
  const wmRaw = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));
  const world = loadWalkmaskData(wmRaw);
  const lounge = getStation(world, 'campfire_lounge');
  assert.ok(Array.isArray(lounge.loungeSpots) && lounge.loungeSpots.length >= 6, 'walkmask loungeSpots must have >=6 patio spots');
  for (let i = 0; i < lounge.loungeSpots.length; i += 1) {
    for (let j = i + 1; j < lounge.loungeSpots.length; j += 1) {
      const d = Math.hypot(
        lounge.loungeSpots[i].x - lounge.loungeSpots[j].x,
        lounge.loungeSpots[i].y - lounge.loungeSpots[j].y,
      );
      assert.ok(d >= 52, `lounge spots ${i} and ${j} too close: ${d.toFixed(1)}px`);
    }
  }

  const { container } = createMiniMockDocument();
  const syncCalls = [];
  const activatedSec = 1_800_000_000;
  let advXp = 0;
  const mockApi = async (path, body) => {
    if (path === '/api/rpg/state') {
      return {
        ok: true,
        prefs: { activated_at_ts: activatedSec },
        player: { name: 'Master', class_id: 'street_blade', xp: 0, gold: 0, crystals: 0, prefs: { activated_at_ts: activatedSec } },
        adventurers: [{ project_id: 'alpha', display_name: 'alpha', class_id: 'street_blade', xp: advXp, level: advXp > 0 ? 3 : 1 }],
        bestiary: { species: [] },
        leaderboard: [],
        recent_ledger: [],
      };
    }
    if (path === '/api/rpg/skills') return { ok: true, skills: [] };
    if (path === '/api/rpg/sync-history') {
      syncCalls.push(body);
      advXp = 550;
      return { ok: true, awarded_count: 1, total_xp_awarded: 550 };
    }
    return { ok: true };
  };

  const view = createRpgView({
    container,
    api: mockApi,
    getTasks: () => [
      { id: 'hist-1', project: 'alpha', title: 'Old shipped', state: 'closed', last_at: activatedSec - 3600 },
      { id: 'live-1', project: 'alpha', title: 'Active task', state: 'running', last_at: activatedSec + 10 },
    ],
  });
  view.mount();
  await new Promise((r) => setTimeout(r, 25));
  // Pre-activation historical task must NOT trigger auto-sync!
  assert.equal(syncCalls.length, 0, 'pre-activation historical closed task must not auto-sync');

  // Now live-1 ships post-activation -> must auto-call POST /api/rpg/sync-history { include_historical: false } ONCE!
  const shippedFeed = [
    { id: 'hist-1', project: 'alpha', title: 'Old shipped', state: 'closed', last_at: activatedSec - 3600 },
    { id: 'live-1', project: 'alpha', title: 'Active task', state: 'closed', last_at: activatedSec + 120 },
  ];
  view.updateData(shippedFeed);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(syncCalls.length, 1);
  assert.deepEqual(syncCalls[0], { include_historical: false });

  // Repeated updateData with same shipped task IDs must stay deduped!
  view.updateData(shippedFeed);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(syncCalls.length, 1, 'repeat updateData with same shipped IDs must be deduped');

  view.unmount();
});

// ============================================================================
// 7. PR-4a F5: an idle HUD writes nothing, and the frame loop no longer measures the stage
// ============================================================================

test('rpg-view PR-4a F5: an unchanged HUD costs 0 DOM writes; the stage is measured on resize, not once per frame', async () => {
  const { container, doc } = createMiniMockDocument();
  const win = doc.defaultView;
  const winListeners = {};
  const baseAdd = win.addEventListener;
  const baseRemove = win.removeEventListener;
  win.addEventListener = (ev, fn) => { (winListeners[ev] ||= []).push(fn); baseAdd(ev, fn); };
  win.removeEventListener = (ev, fn) => { winListeners[ev] = (winListeners[ev] || []).filter((f) => f !== fn); baseRemove(ev, fn); };

  // Host pieces the frame loop needs: a frame scheduler we drive by hand and a ResizeObserver we can fire
  const saved = {
    raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame,
    ro: globalThis.ResizeObserver, dpr: Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio'),
  };
  let frame = null;
  let pixelRatio = 1;
  const observers = [];
  globalThis.requestAnimationFrame = (fn) => { frame = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = null; };
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; observers.push(this); }
    observe(t) { this.targets.push(t); }
    disconnect() { this.disconnected = true; }
  };
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, get: () => pixelRatio });

  try {
    const view = createRpgView({
      container,
      api: async (path) => (path === '/api/rpg/state'
        ? { ok: true, player: { name: 'Master', class_id: 'street_blade', xp: 400, gold: 120, crystals: 15 }, adventurers: [], bestiary: { species: [] }, leaderboard: [], recent_ledger: [] }
        : { ok: true, skills: [], species: [], adventurers: [], recent_ledger: [] }),
      getTasks: () => [],
    });
    const root = view.mount();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(observers.length, 1);
    const stage = observers[0].targets[0];
    assert.ok(stage, 'the stage is observed for size changes');
    assert.equal((winListeners.resize || []).length, 1, 'window resize re-measures the stage');
    const canvas = findAllNodes(root, (n) => n.tagName === 'CANVAS' && n.parentNode === stage)[0];
    assert.ok(canvas);
    assert.deepEqual([canvas.width, canvas.height], [1280, 720], 'sized once at mount');

    // Count every DOM write under the view, and every layout read of the stage size
    const writes = [];
    let layoutReads = 0;
    const nodes = findAllNodes(root, () => true);
    for (const node of nodes) {
      for (const prop of ['textContent', 'hidden', 'title', 'className', 'disabled', 'width', 'height']) {
        let value = node[prop];
        Object.defineProperty(node, prop, { configurable: true, get: () => value, set: (v) => { value = v; writes.push(`${node.tagName}.${prop}`); } });
      }
      node.style = new Proxy(node.style, { set: (t, k, v) => { t[k] = v; writes.push(`${node.tagName}.style.${String(k)}`); return true; } });
      const cl = node.classList;
      node.classList = {
        contains: (c) => cl.contains(c),
        add: (...a) => { writes.push(`${node.tagName}.classList.add`); cl.add(...a); },
        remove: (...a) => { writes.push(`${node.tagName}.classList.remove`); cl.remove(...a); },
        toggle: (c, f) => { writes.push(`${node.tagName}.classList.toggle`); return cl.toggle(c, f); },
      };
      for (const fn of ['append', 'appendChild', 'removeChild', 'replaceChildren', 'setAttribute']) {
        const base = node[fn].bind(node);
        node[fn] = (...a) => { writes.push(`${node.tagName}.${fn}`); return base(...a); };
      }
    }
    for (const prop of ['clientWidth', 'clientHeight']) {
      const value = stage[prop];
      Object.defineProperty(stage, prop, { configurable: true, get: () => { layoutReads += 1; return value; } });
    }

    // One second of idle frames: ten HUD passes, the same snapshot every time
    let ts = 1000;
    const runFrames = (n) => { for (let i = 0; i < n; i += 1) { ts += 16.667; const fn = frame; assert.equal(typeof fn, 'function'); fn(ts); } };
    runFrames(12);
    writes.length = 0;
    layoutReads = 0;
    runFrames(60);
    assert.deepEqual(writes, [], 'an unchanged HUD is not rewritten');
    assert.equal(layoutReads, 0, 'the frame loop does not measure the stage');

    // The counters do see real changes: the demo flips the banner and the HUD text
    view.triggerDemo();
    runFrames(12);
    assert.ok(writes.some((w) => w.endsWith('.hidden')), 'a changed field is written');
    assert.ok(writes.some((w) => w.endsWith('.textContent')));

    // A stage resize is picked up from the observer (and from window resize), without any per-frame polling
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => { layoutReads += 1; return 900; } });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => { layoutReads += 1; return 500; } });
    layoutReads = 0;
    runFrames(5);
    assert.equal(layoutReads, 0);
    assert.deepEqual([canvas.width, canvas.height], [1280, 720]);
    observers[0].cb([{ target: stage }]);
    assert.deepEqual([canvas.width, canvas.height], [900, 500]);
    Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => 1000 });
    winListeners.resize[0]({ type: 'resize' });
    assert.deepEqual([canvas.width, canvas.height], [1000, 500]);
    // The window moved to a display with another pixel ratio: the next frame re-sizes the backing store
    pixelRatio = 2;
    runFrames(1);
    assert.deepEqual([canvas.width, canvas.height], [2000, 1000]);

    view.unmount();
    assert.equal(observers[0].disconnected, true, 'unmount disconnects the ResizeObserver');
    assert.equal(winListeners.resize.length, 0, 'unmount drops the window resize listener');
  } finally {
    globalThis.requestAnimationFrame = saved.raf;
    globalThis.cancelAnimationFrame = saved.caf;
    globalThis.ResizeObserver = saved.ro;
    if (saved.dpr) Object.defineProperty(globalThis, 'devicePixelRatio', saved.dpr);
    else delete globalThis.devicePixelRatio;
  }
});

// ============================================================================
// 8. PR-R1: one world for the sim and the renderer, deliberate keys, honest stations, quiet audio
// ============================================================================

const ROOF_BOX = Object.freeze({ x0: 96, x1: 640, y0: 560, y1: 800 });
const inRoofBox = (x, y) => x >= ROOF_BOX.x0 && x <= ROOF_BOX.x1 && y >= ROOF_BOX.y0 && y <= ROOF_BOX.y1;
const WALKMASK_RAW = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));

// A fetch that serves the painted walkmask (at once, or when the test says so) and nothing else
function walkmaskFetch({ deferred = false } = {}) {
  let release = null;
  const gate = deferred ? new Promise((r) => { release = r; }) : Promise.resolve();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/walkmask.json')) {
      await gate;
      return { ok: true, json: async () => JSON.parse(JSON.stringify(WALKMASK_RAW)) };
    }
    return { ok: false, json: async () => ({}) };
  };
  return { fetchImpl, calls, release: () => release && release() };
}

// Mount the real view on the mock document with a hand-driven frame clock and the window key listeners in reach.
// `fetchImpl` null leaves the walkmask unreachable, so the view settles on the default world.
function mountGuild({ tasks = [], fetchImpl = null, api = null } = {}) {
  const { container, doc } = createMiniMockDocument();
  const win = doc.defaultView;
  const listeners = {};
  const baseAdd = win.addEventListener;
  const baseRemove = win.removeEventListener;
  win.addEventListener = (ev, fn) => { (listeners[ev] ||= []).push(fn); baseAdd(ev, fn); };
  win.removeEventListener = (ev, fn) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); baseRemove(ev, fn); };

  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, fetch: globalThis.fetch };
  let frame = null;
  globalThis.requestAnimationFrame = (fn) => { frame = fn; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = null; };
  globalThis.fetch = fetchImpl || (async () => { throw new Error('offline'); });

  const apiCalls = [];
  const view = createRpgView({
    container,
    api: async (path, body) => {
      apiCalls.push({ path, body });
      if (api) return api(path, body);
      if (path === '/api/rpg/state') {
        return { ok: true, player: { name: 'Master', class_id: 'street_blade', xp: 400, gold: 120, crystals: 15 }, adventurers: [], bestiary: { species: [] }, leaderboard: [], recent_ledger: [] };
      }
      return { ok: true, skills: [], species: [], adventurers: [], recent_ledger: [] };
    },
    getTasks: () => tasks,
  });
  const root = view.mount();
  const sim = root._rpgDebug.sim;
  let ts = 1000;
  let closed = false;
  return {
    view,
    root,
    doc,
    sim,
    apiCalls,
    listeners,
    settle: () => new Promise((r) => setTimeout(r, 25)),
    frames(n) {
      for (let i = 0; i < n; i += 1) {
        ts += 16.667;
        const fn = frame;
        assert.equal(typeof fn, 'function', 'the frame loop is scheduled');
        fn(ts);
      }
    },
    // Send one key event to the window listeners, the way the browser would
    key(type, code, extra = {}) {
      const ev = { type, code, repeat: false, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, prevented: 0, preventDefault() { this.prevented += 1; }, ...extra };
      for (const fn of [...(listeners[type] || [])]) fn(ev);
      return ev;
    },
    dashCooldown: () => sim.skillEngine.getCooldownRemaining(sim.player.id, sim.player.loadout.Space),
    toast: () => findAllNodes(root, (n) => n.className === 'rpg-toast')[0]?.textContent || '',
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

const openTask = (id, project, extra = {}) => ({
  id, project, title: `[C1] ${id}`, state: 'running', priority: 2, complexity: 'C1', stage: 'dev',
  unmet: [], unmet_deps: [], pr_ci: null, live_state: 'live', wait_for: '', ...extra,
});

test('PR-R1 P0-3: the ambient landmarks come from the world stations and land exactly where the painted map has them', () => {
  const world = loadWalkmaskData(JSON.parse(JSON.stringify(WALKMASK_RAW)));
  // The six focal points the renderer used to hard-code for the painted map, now derived from station + offset
  assert.deepEqual(JSON.parse(JSON.stringify(resolveAmbientLandmarks(world))), {
    portal: { x: 546, y: 356, r: 92 },
    campfire: { x: 204, y: 1152, r: 78 },
    bountyBoard: { x: 712, y: 882, w: 126, h: 98 },
    anvilForge: { x: 822, y: 1126, r: 58 },
    elderSpire: { x: 1148, y: 1002, r: 64 },
    abyssalAltar: { x: 1784, y: 1098, r: 108 },
  });
  assert.equal(resolveAmbientLandmarks(world), resolveAmbientLandmarks(world), 'computed once per world');
  // Not one of them sits on the guild-hall roof
  for (const [key, lm] of Object.entries(resolveAmbientLandmarks(world))) assert.equal(inRoofBox(lm.x, lm.y), false, key);

  // Move a station in the walkmask and the glow follows: there is no second table to forget
  const movedRaw = JSON.parse(JSON.stringify(WALKMASK_RAW));
  const rawBoard = (Array.isArray(movedRaw.stations) ? movedRaw.stations : Object.values(movedRaw.stations)).find((st) => st.id === 'bounty_board')
    || movedRaw.stations.bounty_board;
  rawBoard.x += 40;
  rawBoard.y += 16;
  const moved = loadWalkmaskData(movedRaw);
  assert.deepEqual([getStation(moved, 'bounty_board').x, getStation(moved, 'bounty_board').y], [732, 992]);
  assert.deepEqual([resolveAmbientLandmarks(moved).bountyBoard.x, resolveAmbientLandmarks(moved).bountyBoard.y], [752, 898]);

  // Without a walkmask the default stations answer (they are props, not floor anchors: no offset)
  const plain = resolveAmbientLandmarks(null);
  const defaultBoard = getStation(null, 'bounty_board');
  assert.deepEqual([plain.bountyBoard.x, plain.bountyBoard.y], [defaultBoard.x, defaultBoard.y]);
  assert.equal(plain.portal.r, 92);

  // The renderer draws with the world it is handed
  const src = readFileSync(resolve(RPG_DIR, 'rpg-render.js'), 'utf8');
  assert.ok(src.includes('drawAmbientLife(ctx, t, renderOpts.world || null);'));
  assert.ok(readFileSync(resolve(RPG_DIR, 'rpg-view.js'), 'utf8').includes('world: sim.world,'));
});

test('PR-R1 P0-3 / P2-5: nothing is simulated, synced or drawn until the world is known; then scrolls are born on the painted map', async () => {
  const tasks = [openTask('w-1', 'alpha'), openTask('w-2', 'beta'), openTask('w-3', 'gamma', { complexity: 'C3' }), openTask('w-4', 'delta')];
  const wm = walkmaskFetch({ deferred: true });
  const g = mountGuild({ tasks, fetchImpl: wm.fetchImpl });
  try {
    let steps = 0;
    let syncs = 0;
    let draws = 0;
    const baseStep = g.sim.step.bind(g.sim);
    const baseSync = g.sim.syncTasks.bind(g.sim);
    const baseSnap = g.sim.getSnapshot.bind(g.sim);
    g.sim.step = (dt) => { steps += 1; return baseStep(dt); };
    g.sim.syncTasks = (...a) => { syncs += 1; return baseSync(...a); };

    // The page calls updateData right after mount, long before the walkmask has arrived
    g.view.updateData(tasks, { ok: true, stalled_count: 0 });
    await g.settle();
    assert.ok(wm.calls.some((u) => u.endsWith('/walkmask.json')), 'the walkmask was requested');
    g.sim.getSnapshot = () => { draws += 1; return baseSnap(); };
    g.frames(8);
    assert.equal(g.sim.world.source, 'procedural', 'still waiting for the painted world');
    assert.deepEqual([steps, syncs, draws], [0, 0, 0], 'no step, no task sync, no frame drawn on the placeholder world');
    assert.equal(g.sim.bountyScrolls.length, 0, 'no scroll was born with placeholder coordinates');
    assert.equal([...g.sim.monsters.values()].filter((m) => m.track === 'real').length, 0);

    // The walkmask lands: the sim adopts it, then the tasks kept from updateData are synced on it
    wm.release();
    await g.settle();
    assert.equal(g.sim.world.source, 'walkmask_json');
    assert.ok(syncs >= 1, 'the kept tasks were synced once the world was in place');
    assert.equal(g.sim.bountyScrolls.length, tasks.length);
    for (const sc of g.sim.bountyScrolls) {
      assert.deepEqual([sc.startX, sc.startY, sc.endX, sc.endY], [544, 432, 692, 976], 'born on the painted gate -> board line');
    }
    const world = g.sim.world;
    assert.equal(isPointWalkable(world, g.sim.player.x, g.sim.player.y, g.sim.player.footRadius), true);
    assert.deepEqual([g.sim.airship.x, g.sim.airship.y], [getStation(world, 'airship_dock').x, getStation(world, 'airship_dock').y]);
    for (const m of g.sim.monsters.values()) {
      assert.equal(isPointWalkable(world, m.x, m.y, m.footRadius), true, `${m.id} was born on painted ground`);
    }

    // From the very first drawn frame: no scroll, ring or actor over the guild-hall roof (the cyan dots on the
    // chimney), and every monster moves at walking pace only
    let roofHits = 0;
    const prev = new Map([...g.sim.monsters.values()].map((m) => [m.id, { x: m.x, y: m.y }]));
    let maxMonsterStep = 0;
    for (let f = 0; f < 420; f += 1) {
      // somebody is at the keyboard (a key the guild has no use for): the stage stays at its full frame rate
      // instead of dropping to the idle 30 fps three seconds in
      if (f % 60 === 0) g.key('keydown', 'F13');
      g.frames(1);
      for (const sc of g.sim.bountyScrolls) if (inRoofBox(sc.x, sc.y)) roofHits += 1;
      for (const h of g.sim.heroes.values()) if (inRoofBox(h.x, h.y)) roofHits += 1;
      for (const m of g.sim.monsters.values()) {
        if (inRoofBox(m.x, m.y)) roofHits += 1;
        const p = prev.get(m.id);
        if (p && f >= 2) maxMonsterStep = Math.max(maxMonsterStep, Math.hypot(m.x - p.x, m.y - p.y));
        prev.set(m.id, { x: m.x, y: m.y });
      }
    }
    assert.ok(steps >= 400 && draws >= 400, 'the loop runs normally once the world is settled');
    assert.equal(roofHits, 0, 'nothing over the roof box');
    assert.equal(g.sim.bountyScrolls.length, 0, 'all scrolls pinned');
    assert.ok(maxMonsterStep < 20, `no monster teleports (largest frame step ${maxMonsterStep.toFixed(1)}px)`);
  } finally {
    g.close();
  }

  // The walkmask cannot be loaded: the view settles on the default world and runs, rather than waiting forever
  const off = mountGuild({ tasks });
  try {
    await off.settle();
    assert.equal(off.sim.world.source, 'procedural');
    assert.equal([...off.sim.monsters.values()].filter((m) => m.track === 'real').length, tasks.length);
    const before = off.sim.time;
    off.frames(5);
    assert.ok(off.sim.time > before, 'the simulation is running');
  } finally {
    off.close();
  }
});

test('PR-R1 P1-2: mounted keys - Shift+/ and Shift+Tab do nothing, moving + Shift dashes at once, a clean tap dashes on release', async () => {
  const g = mountGuild();
  try {
    await g.settle();
    g.frames(3);
    const casts = [];
    const baseCast = g.sim.castSlot.bind(g.sim);
    g.sim.castSlot = (slot) => { casts.push(slot); return baseCast(slot); };
    const pos = () => [g.sim.player.x, g.sim.player.y];
    const resetDash = () => { g.sim.skillEngine.cooldowns.clear(); casts.length = 0; };

    // Standing still, Shift + `/` (search) and Shift + Tab (focus back): exact same spot, cooldown untouched
    for (const chordCode of ['Slash', 'Tab']) {
      const at = pos();
      g.key('keydown', 'ShiftLeft', { shiftKey: true });
      g.key('keydown', chordCode, { shiftKey: true });
      g.key('keyup', chordCode, { shiftKey: true });
      g.key('keyup', 'ShiftLeft');
      g.frames(20);
      assert.deepEqual(casts, [], `Shift+${chordCode} casts nothing`);
      assert.deepEqual(pos(), at, `Shift+${chordCode} moves the hero 0px`);
      assert.equal(g.dashCooldown(), 0, `Shift+${chordCode} leaves the dash ready`);
    }

    // Standing still, a clean Shift tap: nothing on the way down, the dash on the way up
    let at = pos();
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    assert.deepEqual(casts, []);
    g.key('keyup', 'ShiftLeft');
    assert.deepEqual(casts, ['Space']);
    assert.ok(g.dashCooldown() > 0);
    g.frames(20);
    assert.ok(Math.hypot(g.sim.player.x - at[0], g.sim.player.y - at[1]) > 4, 'the hero dashed');

    // Holding a direction, then Shift: the dash fires on keydown, with no second one on release
    resetDash();
    g.key('keydown', 'KeyD');
    g.frames(4);
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    assert.deepEqual(casts, ['Space'], 'zero delay while moving');
    for (let i = 0; i < 6; i += 1) g.key('keydown', 'ShiftLeft', { shiftKey: true, repeat: true });
    g.key('keyup', 'ShiftLeft');
    assert.deepEqual(casts, ['Space'], 'holding and releasing Shift does not dash again');
    g.key('keyup', 'KeyD');

    // Shift first, then the direction: the same dash, the moment the direction goes down
    resetDash();
    g.key('keydown', 'ShiftRight', { shiftKey: true });
    assert.deepEqual(casts, []);
    g.key('keydown', 'KeyA', { shiftKey: true });
    assert.deepEqual(casts, ['Space']);
    g.key('keyup', 'ShiftRight');
    g.key('keyup', 'KeyA');
    assert.deepEqual(casts, ['Space']);

    // A standing Shift held down (the OS repeats it), released clean: exactly one dash
    resetDash();
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    for (let i = 0; i < 8; i += 1) g.key('keydown', 'ShiftLeft', { shiftKey: true, repeat: true });
    assert.deepEqual(casts, []);
    g.key('keyup', 'ShiftLeft');
    assert.deepEqual(casts, ['Space']);

    // The window lost focus with Shift down: the late keyup is not a dash
    resetDash();
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    for (const fn of g.listeners.blur) fn({ type: 'blur' });
    g.key('keyup', 'ShiftLeft');
    assert.deepEqual(casts, []);

    // A dialog opened, or a text field took the focus, between Shift down and Shift up: no dash under it
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    g.doc.querySelector = (sel) => (sel === 'dialog[open]' ? { open: true } : null);
    g.key('keyup', 'ShiftLeft');
    g.doc.querySelector = () => null;
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    g.doc.activeElement = { tagName: 'INPUT' };
    g.key('keyup', 'ShiftLeft');
    // ...and typing Shift + a letter into that field is no dash either
    g.key('keydown', 'ShiftLeft', { shiftKey: true });
    g.key('keydown', 'KeyD', { shiftKey: true });
    g.key('keyup', 'KeyD', { shiftKey: true });
    g.key('keyup', 'ShiftLeft');
    g.doc.activeElement = null;
    assert.deepEqual(casts, []);
    assert.equal(g.dashCooldown(), 0);
  } finally {
    g.close();
  }
});

test('PR-R1 P1-2: mounted keys - a held key repeats nothing, and the page still does not scroll under arrows and Space', async () => {
  const g = mountGuild();
  try {
    await g.settle();
    g.frames(3);
    const calls = { cast: [], interact: 0, attack: 0, input: 0 };
    const base = {
      cast: g.sim.castSlot.bind(g.sim),
      interact: g.sim.interactNearest.bind(g.sim),
      attack: g.sim.triggerPrimaryAttack.bind(g.sim),
      input: g.sim.setPlayerInput.bind(g.sim),
    };
    g.sim.castSlot = (slot) => { calls.cast.push(slot); return base.cast(slot); };
    g.sim.interactNearest = (r) => { calls.interact += 1; return base.interact(r); };
    g.sim.triggerPrimaryAttack = () => { calls.attack += 1; return base.attack(); };
    g.sim.setPlayerInput = (m) => { calls.input += 1; return base.input(m); };
    const hold = (code, n = 12) => {
      const first = g.key('keydown', code);
      const repeats = [];
      for (let i = 0; i < n; i += 1) repeats.push(g.key('keydown', code, { repeat: true }));
      g.key('keyup', code);
      return { first, repeats };
    };

    hold('KeyQ');
    hold('Digit2');
    assert.deepEqual(calls.cast, ['Q', 'W'], 'one cast per press, however long the key is held');
    hold('KeyE');
    assert.equal(calls.interact, 1, 'E interacts once');
    hold('KeyJ');
    assert.equal(calls.attack, 1, 'J attacks once');

    // Movement: the first press sets the direction, repeats change nothing, the release stops
    calls.input = 0;
    const arrow = hold('ArrowDown');
    assert.equal(calls.input, 2, 'one input on press, one on release');
    assert.equal(arrow.first.prevented, 1);
    for (const ev of arrow.repeats) assert.equal(ev.prevented, 1, 'a repeated arrow still does not scroll the page');
    const space = hold('Space');
    assert.equal(space.first.prevented, 1);
    for (const ev of space.repeats) assert.equal(ev.prevented, 1, 'a repeated Space still does not scroll the page');
    // Keys the guild does not own are left alone, repeated or not
    const slash = hold('Slash');
    assert.equal(slash.first.prevented + slash.repeats.reduce((n, ev) => n + ev.prevented, 0), 0);
    const wasd = hold('KeyS');
    assert.equal(wasd.first.prevented, 0);
    for (const ev of wasd.repeats) assert.equal(ev.prevented, 0);
  } finally {
    g.close();
  }
});

test('PR-R1 P1-3a: the wild-kill report clamps the combo to 1..99 (and the assist mark its peak to 999)', async () => {
  for (const [raw, want] of [[250, 99], [99, 99], [100, 99], [7, 7], [1, 1], [0, 1], [-3, 1], [NaN, 1], [undefined, 1], ['12', 12], [41.9, 41], [Infinity, 1]]) {
    assert.equal(clampWildKillCombo(raw), want, `combo ${raw}`);
  }

  const g = mountGuild({ tasks: [openTask('boss-1', 'alpha')] });
  try {
    await g.settle();
    const kill = (combo) => {
      const mob = g.sim.spawnWildMonster('crystal_slime', 'crystal_grove');
      g.sim.combo.count = combo;
      g.sim._handleWildMonsterDeath(mob);
      return g.apiCalls.filter((c) => c.path === '/api/rpg/wild-kill').at(-1).body;
    };
    // A combo kept alive on a boss (it has no upper limit in the sim) used to be sent raw and rejected with a 400
    const big = kill(250);
    assert.equal(big.combo, 99);
    assert.equal(big.species_id, 'crystal_slime');
    const small = kill(0);
    assert.ok(Number.isInteger(small.combo) && small.combo >= 1 && small.combo <= 99);
    assert.equal(g.apiCalls.filter((c) => c.path === '/api/rpg/wild-kill').length, 2);

    // The assist mark reports the peak of the same combo; its endpoint takes 0..999
    for (const [raw, want] of [[19985, 999], [999, 999], [1000, 999], [42, 42], [0, 1], [NaN, 1], [undefined, 1]]) {
      assert.equal(clampAssistComboPeak(raw), want, `combo peak ${raw}`);
    }
    g.sim.combo.maxCombo = 19985;
    g.sim.callbacks.onBossMark({ taskId: 'boss-1', bonusPct: 15 });
    const assist = g.apiCalls.filter((c) => c.path === '/api/rpg/assist').at(-1).body;
    assert.equal(assist.task_id, 'boss-1');
    assert.equal(assist.combo_peak, 999);
  } finally {
    g.close();
  }
});

test('PR-R1 P2-6 / P2-7: the HUD names a rank once, and every station answers E with what it really holds', async () => {
  // P2-6: a first rank named after its class is printed once
  assert.equal(formatHudRankLine('符文紳士', '符文紳士'), '符文紳士');
  assert.equal(formatHudRankLine('霓虹刃客', '街頭刀客'), '霓虹刃客 · 街頭刀客');
  assert.equal(formatHudRankLine('符文紳士', ''), '符文紳士');
  assert.equal(formatHudRankLine('', '街頭刀客'), '街頭刀客');
  for (const classId of CLASS_IDS) {
    for (const level of [1, 10, 30, 60, 99]) {
      const line = formatHudRankLine(getClassMeta(classId).nameZh, getRankForClass(classId, level).titleZh);
      const parts = line.split(' · ');
      assert.equal(new Set(parts).size, parts.length, `${classId} Lv.${level}: "${line}"`);
    }
  }

  // P2-7, the answers themselves
  const live = {
    monsters: [
      { track: 'real', alive: true, stage: 'dev', affixes: [], tier: 1, id: 'm1' },
      { track: 'real', alive: true, stage: 'test', affixes: ['cursed'], tier: 2, id: 'm2' },
      { track: 'real', alive: true, stage: 'review', affixes: ['sealed'], tier: 1, id: 'm3' },
      { track: 'real', alive: true, stage: 'c3', affixes: [], tier: 3, awaitingDecision: true, id: 'm4' },
      { track: 'real', alive: true, stage: 'deploy', affixes: ['enraged'], tier: 2, id: 'm5' },
      { track: 'wild', alive: true, stage: 'dev', affixes: [], tier: 3, id: 'w1' },
      { track: 'real', alive: false, stage: 'dev', affixes: ['cursed'], tier: 3, id: 'dead' },
    ],
    heroes: [{ state: 'lounge_idle' }, { state: 'fighting' }, { state: 'lounge_idle' }],
    airship: { stagingCount: 1, stagingBlocked: true },
  };
  const sm = summarizeGuildWorld(live);
  assert.deepEqual(sm, {
    open: 5,
    stages: { plan: 0, dev: 1, test: 1, review: 1, c3: 1, deploy: 1 },
    sealed: 1, cursed: 1, enraged: 1, awaitingDecision: 1, idleHeroes: 2, heroes: 3, stagingCount: 1, stagingBlocked: true,
  });
  assert.equal(pickUrgentBounty(live.monsters).id, 'm4', 'the one waiting on the owner comes first');
  assert.equal(pickUrgentBounty(live.monsters.filter((m) => m.id !== 'm4')).id, 'm2', 'then failed CI');
  assert.equal(pickUrgentBounty([]), null);
  const answer = (role, nameZh = '站') => resolveStationInteraction({ role, nameZh }, sm);
  assert.deepEqual(answer('bounty', '看版'), { drawer: null, openBounty: true, toast: '看版：開啟懸賞 5 張（等你決定 1 · CI 失敗 1 · 停滯 1 · 依賴封印 1）' });
  assert.deepEqual(answer('ship', '櫃檯'), { drawer: 'guild', openBounty: false, toast: '櫃檯：戰功結算帳本' });
  assert.deepEqual(answer('lounge', '營火'), { drawer: null, openBounty: false, toast: '營火：2 名冒險者待命中（共 3 名）' });
  assert.equal(answer('test').toast, '站：1 項任務試煉中 · CI 失敗 1 項');
  assert.equal(answer('review').toast, '站：1 項任務審核中');
  assert.equal(answer('c3').toast, '站：1 項任務終審中 · 等你決定 1 項');
  assert.equal(answer('deploy').toast, '站：SRE 出航整備 1 項（受阻）');
  assert.equal(answer('spawn').toast, '站：已派發 5 張開啟懸賞');
  assert.equal(answer('bridge', '橋').toast, '已檢視據點：橋');
  // Only the counter opens a drawer, and never the wardrobe or the skill book
  for (const role of ['spawn', 'bridge', 'bounty', 'lounge', 'ship', 'test', 'review', 'c3', 'deploy', 'station', '']) {
    const res = resolveStationInteraction({ role, nameZh: 'x' }, sm);
    assert.equal(res.drawer, role === 'ship' ? 'guild' : null, role);
    assert.equal(/\p{So}/u.test(res.toast), false);
  }
  // An empty guild says so instead of pretending
  const empty = summarizeGuildWorld();
  assert.equal(resolveStationInteraction({ role: 'bounty', nameZh: '看版' }, empty).toast, '看版：目前沒有開啟的懸賞');
  assert.equal(resolveStationInteraction({ role: 'bounty', nameZh: '看版' }, empty).openBounty, false);
  assert.equal(resolveStationInteraction({ role: 'lounge', nameZh: '營火' }, empty).toast, '營火：尚無冒險者登記');
  assert.equal(resolveStationInteraction({ role: 'deploy', nameZh: '港' }, empty).toast, '港：目前沒有出航整備');

  // P2-7, through the mounted view on the painted world: walk up, press E
  const tasks = [openTask('st-1', 'alpha'), openTask('st-2', 'beta', { wait_for: 'owner', complexity: 'C3' })];
  const g = mountGuild({ tasks, fetchImpl: walkmaskFetch().fetchImpl });
  try {
    await g.settle();
    assert.equal(g.sim.world.source, 'walkmask_json');
    const pressEAt = (stationId) => {
      const st = getStation(g.sim.world, stationId);
      g.key('keydown', 'Escape');
      g.key('keydown', 'Escape');
      g.sim.player.x = st.standX;
      g.sim.player.y = st.standY;
      g.key('keydown', 'KeyE');
      g.key('keyup', 'KeyE');
      return { st, drawer: g.view.getDebugState().activeDrawer, toast: g.toast() };
    };
    const quest = () => findAllNodes(g.root, (n) => n.className === 'rpg-quest-popover')[0];

    const fire = pressEAt('campfire_lounge');
    assert.equal(fire.drawer, null, 'the campfire does not open the wardrobe');
    assert.equal(fire.toast, `${fire.st.nameZh}：2 名冒險者全員出勤中`);

    const board = pressEAt('bounty_board');
    assert.equal(board.drawer, null, 'the board does not open the skill book');
    assert.equal(board.toast, `${board.st.nameZh}：開啟懸賞 2 張（等你決定 1）`);
    assert.equal(quest().hidden, false, 'the most urgent bounty scroll is unrolled');
    const chips = findAllNodes(quest(), (n) => n.textContent === '等你決定');
    assert.equal(chips.length, 1, 'and it is the one waiting on the owner');

    const counter = pressEAt('reward_counter');
    assert.equal(counter.drawer, 'guild', 'the counter opens the ledger');
    assert.equal(quest().hidden, true);

    const seen = new Set();
    for (const id of g.sim.world.stationIds) {
      const res = pressEAt(id);
      assert.ok(res.toast.includes(res.st.nameZh), `E at ${id}: "${res.toast}"`);
      const expectedDrawer = id === 'reward_counter' ? 'guild' : id === 'emergency_beacon' ? 'bounty' : null;
      assert.equal(res.drawer, expectedDrawer, `E at ${id} opens ${res.drawer}`);
      seen.add(res.toast);
    }
    assert.equal(seen.size, 10, 'ten stations, ten different answers');
    assert.equal(pressEAt('airship_dock').toast, `${getStation(g.sim.world, 'airship_dock').nameZh}：目前沒有出航整備`);
  } finally {
    g.close();
  }
});

test('PR-R1 P2-1: audio never leaves a rejected resume() unhandled, never resumes a closed context, and asks once', async () => {
  const saved = { ac: globalThis.AudioContext, webkit: globalThis.webkitAudioContext };
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const node = () => ({ type: '', buffer: null, frequency: param(), gain: param(), Q: param(), connect() {}, start() {}, stop() {} });
  const made = [];
  let nextState = 'suspended';
  let resumeMode = 'reject';
  class FakeAudioContext {
    constructor() {
      this.state = nextState;
      this.currentTime = 0;
      this.sampleRate = 8000;
      this.destination = {};
      this.resumeCalls = 0;
      this.closeCalls = 0;
      this.nodes = 0;
      made.push(this);
    }
    createGain() { this.nodes += 1; return node(); }
    createOscillator() { this.nodes += 1; return node(); }
    createBufferSource() { this.nodes += 1; return node(); }
    createBiquadFilter() { this.nodes += 1; return node(); }
    createBuffer(_ch, len, rate) { return { sampleRate: rate, getChannelData: () => new Float32Array(len) }; }
    resume() {
      this.resumeCalls += 1;
      if (resumeMode === 'reject') return Promise.reject(new Error('NotAllowedError: no user gesture yet'));
      if (resumeMode === 'throw') throw new Error('InvalidStateError');
      if (resumeMode === 'hang') return new Promise(() => {});
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      this.closeCalls += 1;
      this.state = 'closed';
      return Promise.reject(new Error('InvalidStateError: already closing'));
    }
  }
  globalThis.AudioContext = FakeAudioContext;
  const tick = () => new Promise((r) => setTimeout(r, 5));

  try {
    // (1) resume() rejects (autoplay policy): swallowed, the cue is skipped, and the next gesture may ask again
    const a = createRpgAudio({ enabled: true, volume: 0.5 });
    assert.equal(a.unlock(), true);
    const ctx1 = made[0];
    assert.equal(ctx1.resumeCalls, 1);
    await tick();
    assert.deepEqual(unhandled, [], 'the rejected resume() promise is handled');
    const played = ctx1.nodes;
    assert.equal(a.play('blade_slash'), false, 'a suspended context plays nothing');
    assert.equal(ctx1.nodes, played, 'and no note is queued on it');
    assert.equal(ctx1.resumeCalls, 1, 'play() does not call resume()');
    a.unlock();
    assert.equal(ctx1.resumeCalls, 2, 'a later gesture asks again once the first answer is in');
    await tick();

    // (2) resume() still pending: a burst of cues and gestures asks only once
    resumeMode = 'hang';
    a.unlock();
    for (let i = 0; i < 20; i += 1) { a.unlock(); a.play(SFX_NAMES[i % SFX_NAMES.length]); }
    assert.equal(ctx1.resumeCalls, 3, 'one resume() in flight at a time');

    // (3) resume() throws synchronously: also swallowed
    resumeMode = 'throw';
    const b = createRpgAudio({ enabled: true, volume: 0.5 });
    assert.doesNotThrow(() => b.unlock());
    assert.equal(b.play('loot_chime'), false);

    // (4) a context that resumes plays, and its cues are synthesized
    resumeMode = 'ok';
    const c = createRpgAudio({ enabled: true, volume: 0.5 });
    c.unlock();
    await tick();
    const ctx3 = made.at(-1);
    assert.equal(ctx3.state, 'running');
    assert.equal(c.play('blade_slash'), true);
    assert.ok(ctx3.nodes > 1);
    assert.equal(ctx3.resumeCalls, 1, 'a running context is not resumed again');

    // (5) closed behind its back: no resume() on the dead context; a fresh one takes over
    ctx3.state = 'closed';
    const madeBefore = made.length;
    c.unlock();
    assert.equal(ctx3.resumeCalls, 1, 'resume() is never called on a closed context');
    assert.equal(made.length, madeBefore + 1, 'a new context replaces it');
    await tick();
    assert.equal(c.play('loot_chime'), true);

    // (6) dispose: close() rejecting is swallowed, and an already closed context is not closed again
    const ctx4 = made.at(-1);
    c.dispose();
    assert.equal(ctx4.closeCalls, 1);
    ctx1.state = 'closed';
    a.dispose();
    assert.equal(ctx1.closeCalls, 0);
    b.dispose();
    await tick();
    assert.deepEqual(unhandled, [], 'no unhandled rejection from resume() or close()');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (saved.ac === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = saved.ac;
    if (saved.webkit !== undefined) globalThis.webkitAudioContext = saved.webkit;
  }
});

// ============================================================================
// PR-R2: wild-kill request ids and busy retries (S3), assist marks on real tasks only (S4),
// and the server classification reaching the quest scroll (P1-4)
// ============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('PR-R2 S3: every wild kill carries its own request_id, and a busy answer is re-sent with the very same body', async () => {
  // The id: a UUID with or without crypto.randomUUID, always inside what the server accepts
  const ids = new Set();
  for (let i = 0; i < 200; i += 1) ids.add(newRequestId());
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, UUID_RE);
  const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    for (let i = 0; i < 50; i += 1) assert.match(newRequestId(), UUID_RE, 'fallback keeps the UUID shape');
  } finally {
    Object.defineProperty(globalThis, 'crypto', realCrypto);
  }

  // What counts as "busy", and how long to wait
  assert.equal(isBusyApiResult({ ok: false, status: 503 }), true);
  assert.equal(isBusyApiResult({ ok: false, offline: true, code: 'busy' }), true, 'the host api() throws the JSON body: code survives');
  for (const other of [null, { ok: true }, { ok: false, status: 400, code: 'invalid_tier' }, { ok: false, offline: true }]) {
    assert.equal(isBusyApiResult(other), false, JSON.stringify(other));
  }
  assert.equal(WILD_KILL_MAX_RETRIES, 2);
  assert.deepEqual([wildKillRetryDelayMs({}, 0), wildKillRetryDelayMs({}, 1)], [600, 1200]);
  assert.deepEqual([wildKillRetryDelayMs({ retryAfterSec: 1 }, 0), wildKillRetryDelayMs({ retryAfterSec: 1 }, 1)], [1000, 2000]);
  assert.equal(wildKillRetryDelayMs({ retryAfterSec: 60 }, 1), 3000, 'never a long wait');

  // 503 once, then accepted: two posts, one id, one body
  const answers = [];
  const g = mountGuild({
    api: async (path) => {
      if (path === '/api/rpg/state') return { ok: true, player: { xp: 0 }, adventurers: [], bestiary: { species: [] }, leaderboard: [] };
      if (path === '/api/rpg/wild-kill') {
        const next = answers.shift();
        if (next === 'throw') throw Object.assign(new Error('busy'), { code: 'busy', message: 'busy' });
        return next || { ok: true };
      }
      return { ok: true, skills: [] };
    },
  });
  const posts = () => g.apiCalls.filter((c) => c.path === '/api/rpg/wild-kill').map((c) => c.body);
  const slay = (combo = 3) => {
    const mob = g.sim.spawnWildMonster('crystal_slime', 'crystal_grove');
    g.sim.combo.count = combo;
    g.sim._handleWildMonsterDeath(mob);
  };
  try {
    await g.settle();
    answers.push({ ok: false, status: 503, code: 'busy', retryAfterSec: 0.01 }, { ok: true, replayed: false });
    slay(7);
    g.sim.combo.count = 55; // the combo moves on while the retry waits: the re-sent body must not
    await tick(60);
    assert.equal(posts().length, 2, 'one retry');
    assert.match(posts()[0].request_id, UUID_RE);
    assert.deepEqual(posts()[1], posts()[0], 'same request_id, same combo, same everything');
    assert.deepEqual(posts()[0], { species_id: 'crystal_slime', tier: 1, combo: 7, request_id: posts()[0].request_id });

    // Busy for good: the first post and two retries, then it stops
    g.apiCalls.length = 0;
    for (let i = 0; i < 5; i += 1) answers.push({ ok: false, status: 503, code: 'busy', retryAfterSec: 0.01 });
    slay();
    await tick(120);
    assert.equal(posts().length, 1 + WILD_KILL_MAX_RETRIES);
    assert.equal(new Set(posts().map((b) => b.request_id)).size, 1);
    answers.length = 0;

    // A refusal that is not "busy" is never re-sent, and two kills never share an id
    g.apiCalls.length = 0;
    answers.push({ ok: false, status: 400, code: 'invalid_tier' });
    slay();
    slay();
    await tick(40);
    assert.equal(posts().length, 2);
    assert.notEqual(posts()[0].request_id, posts()[1].request_id);

    // The host api() way: the 503 arrives as a thrown error carrying { code: 'busy' }
    g.apiCalls.length = 0;
    answers.push('throw', { ok: true });
    slay();
    await tick(40);
    assert.equal(posts().length, 1, 'waiting out the fixed 600 ms step');
    await tick(640);
    assert.equal(posts().length, 2, 're-sent once the step is over');
    assert.deepEqual(posts()[1], posts()[0]);

    // Leaving the guild releases the sleeper and sends nothing more
    g.apiCalls.length = 0;
    answers.push('throw', { ok: true });
    slay();
    await tick(20);
    assert.equal(posts().length, 1);
    g.close();
    await tick(30);
    assert.equal(posts().length, 1, 'no post after unmount');
  } finally {
    g.close();
  }
});

test('PR-R2 S4: an assist mark is only posted for a task the tracker really has', async () => {
  const g = mountGuild({ tasks: [openTask('real-1', 'alpha')] });
  const assists = () => g.apiCalls.filter((c) => c.path === '/api/rpg/assist').map((c) => c.body.task_id);
  try {
    await g.settle();
    g.sim.callbacks.onBossMark({ taskId: 'real-1', bonusPct: 15 });
    assert.deepEqual(assists(), ['real-1']);
    // A task that is not in the feed (it left, or never was one)
    g.sim.callbacks.onBossMark({ taskId: 'ghost-9', bonusPct: 15 });
    assert.deepEqual(assists(), ['real-1']);
    // The demo's bosses are not tasks: breaking one's shield stamps the mark on screen and posts nothing
    g.view.triggerDemo();
    const demoBoss = [...g.sim.monsters.values()].find((m) => m.track === 'real' && String(m.taskId).startsWith('demo_'));
    assert.ok(demoBoss, 'the demo has a boss');
    assert.ok(demoBoss.shieldHp > 30, 'with a shield');
    g.sim._handleSkillHit(demoBoss, { isPlayer: true, hpDamage: 30, shieldDamage: 30 });
    assert.equal(g.sim.bossMarkedTaskIds.has(demoBoss.taskId), false, 'D5-A: a hit that leaves the shield standing marks nothing');
    g.sim._handleSkillHit(demoBoss, { isPlayer: true, hpDamage: 30, shieldDamage: demoBoss.shieldHp });
    assert.equal(demoBoss.shieldHp, 0);
    assert.equal(g.sim.bossMarkedTaskIds.has(demoBoss.taskId), true, 'still marked in the world');
    assert.deepEqual(assists(), ['real-1'], 'but nothing was posted for it');
  } finally {
    g.close();
  }
});

test('PR-R2 S4: the wardrobe saves an adventurer only for a project the tracker has', async () => {
  const g = mountGuild({ tasks: [openTask('real-1', 'alpha')] });
  const saves = () => g.apiCalls.filter((c) => c.path === '/api/rpg/adventurer').map((c) => c.body.project_id);
  const buttons = () => findAllNodes(g.root, (n) => n.tagName === 'BUTTON');
  const byText = (txt) => buttons().find((b) => b.textContent.includes(txt) || (b.children || []).some((c) => c.textContent === txt));
  const saveAs = async (projectId) => {
    const option = buttons().find((b) => b.textContent.startsWith('專案冒險者') && b.textContent.includes(projectId));
    assert.ok(option, `the wardrobe offers ${projectId}`);
    option.dispatch('click');
    byText('儲存紙娃娃造型').dispatch('click');
    await tick(10);
    return findAllNodes(g.root, (n) => String(n.className || '').includes('rpg-form-status')).map((n) => n.textContent).join('|');
  };
  try {
    await g.settle();
    g.view.triggerDemo(); // the demo adds heroes for beta and gamma: projects this tracker does not have
    byText('更衣室').dispatch('click');
    assert.equal(g.view.getDebugState().activeDrawer, 'wardrobe');
    assert.ok(g.sim.heroes.has('gamma') && g.sim.heroes.has('alpha'));

    assert.match(await saveAs('gamma'), /本機/, 'a demo hero keeps the local preview');
    assert.deepEqual(saves(), [], 'and nothing is posted for it');
    assert.match(await saveAs('alpha'), /已同步儲存/);
    assert.deepEqual(saves(), ['alpha'], 'a real project is saved as before');
  } finally {
    g.close();
  }
});

test('PR-R2 P1-4: the quest scroll shows the reward /api/rpg/state settles, and a changed feed fetches it again once', async () => {
  const boss = openTask('gamma-c3-boss', 'gamma', { title: '[C3] core architecture final review', priority: 0, complexity: 'C3', stage: 'review' });
  const record = (extra = {}) => ({
    task_id: 'gamma-c3-boss', project_id: 'gamma', species_id: 'astral_overlord', tier: 8, habitat: 'abyssal_altar',
    complexity: 'C3', xp_reward: 900, reward_xp: 900, gold_reward: 850, crystal_reward: 65, affixes: [],
    awaiting_decision: false, stage: 'review', stage_index: 3, stage_hp_ratio: 0.5, ...extra,
  });
  let monsters = [record()];
  let tasks = [boss];
  const g = mountGuild({
    tasks,
    api: async (path) => {
      if (path === '/api/rpg/state') {
        return { ok: true, player: { xp: 0 }, adventurers: [], bestiary: { species: [] }, leaderboard: [], world_summary: { active_monsters: monsters } };
      }
      return { ok: true, skills: [] };
    },
  });
  const stateCalls = () => g.apiCalls.filter((c) => c.path === '/api/rpg/state').length;
  const bossMob = () => g.sim.monsters.get(g.sim.realTaskToMonsterId.get('gamma-c3-boss'));
  const scrollText = () => {
    const pop = findAllNodes(g.root, (n) => n.className === 'rpg-quest-popover')[0];
    return findAllNodes(pop, (n) => typeof n.className === 'string' && n.className.includes('rpg-qp-line')).map((n) => n.textContent);
  };
  try {
    await g.settle();
    assert.equal(stateCalls(), 1, 'the bootstrap fetch already describes the first feed: no second one');
    const mob = bossMob();
    assert.deepEqual([mob.speciesId, mob.tier, mob.xpReward, mob.classifiedBy], ['astral_overlord', 8, 900, 'server']);

    // The scroll (E on the monster) prints the server's numbers: +900, never the local +550
    g.sim.player.x = mob.x - 40;
    g.sim.player.y = mob.y;
    g.key('keydown', 'KeyE');
    g.key('keyup', 'KeyE');
    const lines = scrollText();
    assert.ok(lines.some((l) => l.includes('+900 XP') && l.includes('+850') && l.includes('+65')), lines.join(' | '));
    assert.equal(lines.some((l) => l.includes('+550 XP')), false);
    assert.ok(lines.some((l) => l.includes('astral_overlord')));

    // Same feed again: nothing to ask the server
    g.view.updateData(tasks, null);
    g.view.updateData([{ ...boss }], null);
    await tick(450);
    assert.equal(stateCalls(), 1);

    // The feed changes (CI fails): one debounced fetch, however many updates arrive, and the server's affix lands
    monsters = [record({ affixes: ['cursed'], stage: 'test', stage_index: 2, stage_hp_ratio: 0.6667 })];
    tasks = [{ ...boss, pr_ci: 'fail', stage: 'test' }];
    g.view.updateData(tasks, null);
    g.view.updateData(tasks, null);
    g.view.updateData(tasks, null);
    assert.equal(stateCalls(), 1, 'debounced');
    await tick(450);
    assert.equal(stateCalls(), 2);
    assert.deepEqual([bossMob().affixes, bossMob().stageIndex, bossMob().stageHpRatio], [['cursed'], 2, 0.6667]);
    await tick(400);
    assert.equal(stateCalls(), 2, 'and it settles');

    // The signature only moves on what the server classifies from
    assert.equal(taskClassificationSignature(tasks), taskClassificationSignature(tasks.map((t) => ({ ...t, ui_rev: 9, idle_mins: 3 }))));
    assert.notEqual(taskClassificationSignature(tasks), taskClassificationSignature([{ ...tasks[0], live_state: 'stalled' }]));
    assert.notEqual(taskClassificationSignature(tasks), taskClassificationSignature([{ ...tasks[0], unmet_deps: ['x'] }]));
    assert.equal(taskClassificationSignature(null), '');

    // Unmounting with a fetch still scheduled cancels it
    g.view.updateData([{ ...tasks[0], state: 'blocked' }], null);
    g.close();
    await tick(450);
    assert.equal(stateCalls(), 2);
  } finally {
    g.close();
  }
});
