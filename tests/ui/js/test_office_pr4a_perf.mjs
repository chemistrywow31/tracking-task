// PR-4a performance slice, office side:
//   F7  the office loads the art of one lighting theme only; the other theme is fetched on the first switch and the
//       previous art stays on screen until the new one has fully arrived
//   F7  the asset bundle holds exactly the PNGs a loader can request: no orphan files, no missing files
//   F7  the path finder reuses its A* working buffers without one search leaking into the next
// The base-blit smoothing rule (F1) and the cropped mask sizes live next to the other renderer tests in
// test_office_render.mjs; the deferred audio unlock (F4) lives in test_office_audio.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');

// Every image the office asks for goes through `new Image()`; this stand-in records the URL and lets a test decide
// when (and whether) it finishes loading.
const requested = [];
// The sprite and rig banks are module-level and load once per process, so the bundle check reads this running total
const everRequested = new Set();
class FakeImage {
  constructor() {
    this.complete = false;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.onload = null;
    this.onerror = null;
    this._src = '';
  }

  set src(value) {
    this._src = String(value);
    this.name = this._src;
    requested.push(this);
    everRequested.add(this._src);
  }

  get src() {
    return this._src;
  }

  finish(w = 64, h = 64) {
    this.complete = true;
    this.naturalWidth = w;
    this.naturalHeight = h;
    if (typeof this.onload === 'function') this.onload();
  }
}
globalThis.Image = FakeImage;

const {
  createOfficeRenderer,
  OFFICE_ASSET_MANIFEST,
  DIORAMA_MASKS,
} = await import('../../../src/tt/ui/static/office/office-render.js');
const { preloadSpecialCharacterSprites, SPECIAL_CHARACTERS } = await import('../../../src/tt/ui/static/office/office-avatar.js');
const { computeOfficeFloorplan } = await import('../../../src/tt/ui/static/office/office-layout.js');
const { createCameraState } = await import('../../../src/tt/ui/static/office/office-camera.js');

const officePath = (img) => img.src.split('/assets/office/')[1];
const dioramaRequests = () => requested.filter((img) => img.src.includes('/assets/office/diorama/'));
const themeOf = (img) => (/_day\.png$/.test(img.src) ? 'day' : 'night');

function spyCtx() {
  const draws = [];
  const noop = () => {};
  return {
    draws,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '10px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    save: noop,
    restore: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    setLineDash: noop,
    fillRect: noop,
    strokeRect: noop,
    fillText: noop,
    measureText: (text) => ({ width: String(text || '').length * 7 }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createLinearGradient: () => ({ addColorStop: noop }),
    drawImage(img, ...args) {
      draws.push({ src: img?.src || '', args });
    },
  };
}

function simStateFor(projectCount) {
  const projects = Array.from({ length: projectCount }, (_, i) => ({ id: `proj_${i + 1}`, label: `專案 ${i + 1}` }));
  const fplan = computeOfficeFloorplan(null, projects, { floorIndex: 0 });
  return { floorplan: fplan, roomMetrics: {}, tick: 3, agents: [], couriers: [], particles: [], isSoftwareFactory: true };
}

const frameArt = (renderer, simState, theme) => {
  const ctx = spyCtx();
  const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
  renderer.renderWorld(ctx, 2240, 1472, simState, cam, { theme });
  return ctx.draws.filter((d) => d.src.includes('/assets/office/diorama/')).map((d) => d.src.split('/assets/office/')[1]);
};

test('PR-4a F7: the office fetches one lighting theme, switches lazily and never flashes the fallback while switching', () => {
  requested.length = 0;
  const renderer = createOfficeRenderer({});
  assert.equal(dioramaRequests().length, 0, 'building the renderer requests no diorama art at all');
  const propCount = Object.keys(OFFICE_ASSET_MANIFEST.props).length;
  assert.equal(requested.filter((img) => img.src.includes('/assets/office/props/')).length, propCount, 'tabletop props load up front');
  for (const img of requested.filter((i) => i.src.includes('/assets/office/props/'))) img.finish(40, 28);

  const sim = simStateFor(6);

  // First night frame: 1 master + 10 masks of the night set are requested, nothing of the day set
  assert.deepEqual(frameArt(renderer, sim, 'dark'), [], 'nothing to draw while the art is still loading');
  const nightSet = dioramaRequests();
  assert.equal(nightSet.length, 11);
  assert.ok(nightSet.every((img) => themeOf(img) === 'night'), 'a night office never requests day art');
  assert.deepEqual(
    nightSet.map(officePath).sort(),
    ['diorama/hq_openplan_night.png', ...DIORAMA_MASKS.map((m) => `diorama/masks/${m.id}_night.png`)].sort(),
  );
  // More frames never re-request
  frameArt(renderer, sim, 'dark');
  assert.equal(dioramaRequests().length, 11);

  for (const img of nightSet) {
    const mask = DIORAMA_MASKS.find((m) => img.src.includes(`/${m.id}_`));
    img.finish(mask ? mask.w : 2240, mask ? mask.h : 1472);
  }
  const nightFrame = frameArt(renderer, sim, 'dark');
  assert.equal(nightFrame.length, 11, 'master + 10 masks draw once loaded');
  assert.ok(nightFrame.every((p) => p.endsWith('_night.png')));

  // Switch to day: the day set is requested now, and the night art keeps drawing until every day file has arrived
  const switching = frameArt(renderer, sim, 'light');
  const daySet = dioramaRequests().filter((img) => themeOf(img) === 'day');
  assert.equal(daySet.length, 11, 'the day set is requested on the first day frame');
  assert.equal(dioramaRequests().length, 22);
  assert.equal(switching.length, 11, 'the switch frame still draws a full set');
  assert.ok(switching.every((p) => p.endsWith('_night.png')), 'the previous art stays up while the new theme loads');

  // All but one arrived: still the complete night set, never a half-and-half frame
  for (const img of daySet.slice(0, -1)) {
    const mask = DIORAMA_MASKS.find((m) => img.src.includes(`/${m.id}_`));
    img.finish(mask ? mask.w : 2240, mask ? mask.h : 1472);
  }
  const almost = frameArt(renderer, sim, 'light');
  assert.ok(almost.length === 11 && almost.every((p) => p.endsWith('_night.png')), 'no mixed day / night frame');

  const last = daySet[daySet.length - 1];
  const lastMask = DIORAMA_MASKS.find((m) => last.src.includes(`/${m.id}_`));
  last.finish(lastMask ? lastMask.w : 2240, lastMask ? lastMask.h : 1472);
  const dayFrame = frameArt(renderer, sim, 'light');
  assert.ok(dayFrame.length === 11 && dayFrame.every((p) => p.endsWith('_day.png')), 'day art takes over once complete');

  // Back to night: already in memory, instant, no new request
  const backToNight = frameArt(renderer, sim, 'dark');
  assert.ok(backToNight.length === 11 && backToNight.every((p) => p.endsWith('_night.png')));
  assert.equal(dioramaRequests().length, 22, 'a loaded theme is never fetched twice');

  renderer.dispose();
  const after = requested.length;
  frameArt(renderer, sim, 'light');
  assert.equal(requested.length, after, 'a disposed renderer requests nothing');
});

test('PR-4a F7: a failed download still lets the new theme take over (fallback colours instead of a frozen old theme)', () => {
  requested.length = 0;
  const renderer = createOfficeRenderer({});
  const sim = simStateFor(2);
  frameArt(renderer, sim, 'light');
  const daySet = dioramaRequests();
  assert.equal(daySet.length, 11);
  for (const img of daySet) {
    if (img.src.includes('v2_top_glass')) img.onerror();
    else {
      const mask = DIORAMA_MASKS.find((m) => img.src.includes(`/${m.id}_`));
      img.finish(mask ? mask.w : 2240, mask ? mask.h : 1472);
    }
  }
  const frame = frameArt(renderer, sim, 'light');
  assert.equal(frame.length, 10, 'master + the 9 masks that loaded; the failed one falls back to its flat colour');
  assert.equal(frame.includes('diorama/masks/v2_top_glass_day.png'), false);
  renderer.dispose();
});

test('PR-4a F7: the office asset bundle is exactly the set of PNGs a loader can request (no orphans, none missing)', () => {
  const renderer = createOfficeRenderer({});
  const sim = simStateFor(2);
  frameArt(renderer, sim, 'dark');
  frameArt(renderer, sim, 'light');
  preloadSpecialCharacterSprites();
  renderer.dispose();

  const live = new Set([...everRequested].filter((src) => src.includes('/assets/office/')).map((src) => src.split('/assets/office/')[1]));
  // Avatar picker thumbnails are plain <img> URLs, not loader requests
  for (const c of SPECIAL_CHARACTERS) live.add(c.preview.split('/assets/office/')[1]);

  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (
    e.isDirectory() ? walk(join(dir, e.name)) : [relative(ASSETS_OFFICE_DIR, join(dir, e.name)).split('\\').join('/')]
  ));
  const onDisk = walk(ASSETS_OFFICE_DIR).sort();

  assert.ok(onDisk.every((f) => f.endsWith('.png')), 'the office bundle holds PNGs only');
  assert.deepEqual(onDisk.filter((f) => !live.has(f)), [], 'no file on disk that no loader can request');
  assert.deepEqual([...live].filter((f) => !onDisk.includes(f)).sort(), [], 'no loader URL without a file');
  assert.equal(onDisk.length, 568);

  // No office source spells out an asset path outside that set
  const officeSrcDir = resolve(STATIC_DIR, 'office');
  for (const name of readdirSync(officeSrcDir).filter((f) => f.endsWith('.js'))) {
    const src = readFileSync(join(officeSrcDir, name), 'utf8');
    for (const m of src.matchAll(/\/assets\/office\/([A-Za-z0-9_\/.-]+\.png)/g)) {
      assert.ok(live.has(m[1]), `${name} references ${m[1]}, which is not in the bundle`);
    }
  }
});

test('office-pathfind PR-4a F7: reused A* buffers give the same paths as a fresh path finder, in any order and across floor layouts', async () => {
  const { BUILTIN_BLUEPRINTS } = await import('../../../src/tt/ui/static/studio-scene.js');
  const { computeOfficeFloorplan } = await import('../../../src/tt/ui/static/office/office-layout.js');
  const live = await import('../../../src/tt/ui/static/office/office-pathfind.js');
  // A second copy of the module has its own, untouched working buffers
  const fresh = await import('../../../src/tt/ui/static/office/office-pathfind.js?fresh=pr4a');
  assert.notEqual(live.findWorldPath, fresh.findWorldPath);

  const blueprint = BUILTIN_BLUEPRINTS['software-factory'];
  const projects = (count) => Array.from({ length: count }, (_, i) => `proj_${String(i + 1).padStart(2, '0')}`);
  // Three desk layouts on the same nav grid size: every search below shares one set of buffers
  const floors = [computeOfficeFloorplan(blueprint, projects(6)), computeOfficeFloorplan(blueprint, projects(16)), computeOfficeFloorplan(blueprint, projects(24))];
  assert.equal(new Set(floors.map((fplan) => fplan.navCols * fplan.navRows)).size, 1);

  let seed = 20261218;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const options = [{ snapRadius: 3 }, { snapRadius: 3, agentRadius: 7 }, {}, { strict: true }];
  const queries = [];
  for (let i = 0; i < 90; i += 1) {
    const fplan = floors[i % floors.length];
    const cell = fplan.navCell || 4;
    const pt = () => ({ x: rnd() * fplan.navCols * cell, y: rnd() * fplan.navRows * cell });
    queries.push({ fplan, start: pt(), goal: pt(), opts: options[i % options.length] });
  }
  const start = { x: floors[1].bossSpawnTile.wx, y: floors[1].bossSpawnTile.wy };
  queries.push({ fplan: floors[1], start, goal: { x: floors[1].elevatorStation.wx, y: floors[1].elevatorStation.wy }, opts: { snapRadius: 3, agentRadius: 7 } });
  queries.push({ fplan: floors[1], start, goal: { x: floors[1].mailroomTile.wx, y: floors[1].mailroomTile.wy }, opts: { snapRadius: 3 } });

  // Reference: each query answered by the untouched copy, in order
  const expected = queries.map((q) => fresh.findWorldPath(q.fplan, q.start, q.goal, q.opts));
  assert.ok(expected.filter((p) => p.length > 1).length >= 20, 'the sample holds plenty of real searches');

  // Same queries on the live module: forwards, backwards, and each one twice in a row
  queries.forEach((q, i) => assert.deepEqual(live.findWorldPath(q.fplan, q.start, q.goal, q.opts), expected[i], `query ${i} forwards`));
  for (let i = queries.length - 1; i >= 0; i -= 1) {
    const q = queries[i];
    assert.deepEqual(live.findWorldPath(q.fplan, q.start, q.goal, q.opts), expected[i], `query ${i} backwards`);
    assert.deepEqual(live.findWorldPath(q.fplan, q.start, q.goal, q.opts), expected[i], `query ${i} repeated`);
  }
});
