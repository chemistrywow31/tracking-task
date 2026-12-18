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
  MONSTER_SPECIES_IDS,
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
  resolveManifestAssets,
  screenToWorld,
  stepCamera,
  worldToScreen,
  zoomCameraAt,
} from '../../../src/tt/ui/static/rpg/rpg-render.js';
import { SFX_NAMES, createRpgAudio } from '../../../src/tt/ui/static/rpg/rpg-audio.js';
import { createRpgView } from '../../../src/tt/ui/static/rpg/rpg-view.js';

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

test('walkmask.json decodes rle_pairs cleanly and connects all 9 stations & 5 habitats via A*', () => {
  const wmJson = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'walkmask.json'), 'utf8'));
  assert.equal(wmJson.encoding, 'rle_pairs');

  const world = loadWalkmaskData(wmJson);
  assert.equal(world.source, 'walkmask_json');
  assert.equal(world.width, WORLD_W);
  assert.equal(world.height, WORLD_H);
  assert.equal(world.stationIds.length, 9);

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

test('manifest.json resolves every paper-doll enum, 16 monster species, overlord, chest, and 9 masks on disk', () => {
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

  for (const relFile of resolved.files) {
    const full = resolve(ASSETS_DIR, relFile);
    assert.equal(existsSync(full), true, `Manifest asset missing on disk: ${relFile}`);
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
