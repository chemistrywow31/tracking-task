// Node unit tests for the special character "比奇堡居民" (bikini_fish).
// Run directly: node --test tests/ui/js/test_office_bikini_fish.mjs
//
//   A. roster: id, label, series, subtitle, picker preview, palette, rig skin, and server id order
//   B. art: all 24 sheets at unified sizes, W2 P0-7 bodyH 119..122px & botPad=4, byte-for-byte SHA-256 digest
//   C. sheet selection & drawing: standing, 4-dir walking, coffee/lounge poses, and all 11 chair actions
//   D. north & south double-row desks: pod_desk_south (facing down) and pod_desk_north (facing up, incl. seated idle
//      unified Chair-Actor) render cleanly by day and night alongside Boss floor walk
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');
const OFFICE_PY_SRC = readFileSync(resolve(HERE, '../../../src/tt/ui/office.py'), 'utf8');

const pngSize = (rel) => {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  assert.equal(buf.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n', `${rel} is a PNG`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
};

function readOpaqueBounds(rel) {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  const idat = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const rows = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y += 1) {
    const f = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 4 ? rows[dstOff + x - 4] : 0;
      const b = y > 0 ? rows[dstOff - stride + x] : 0;
      const c = x >= 4 && y > 0 ? rows[dstOff - stride + x - 4] : 0;
      let val = raw[srcOff + x];
      if (f === 1) val = (val + a) & 255;
      else if (f === 2) val = (val + b) & 255;
      else if (f === 3) val = (val + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        val = (val + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      rows[dstOff + x] = val;
    }
  }
  let top = h;
  let bottom = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (rows[y * stride + x * 4 + 3] >= 24) {
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  return { w, h, top, bottom, bodyH: bottom - top + 1, botPad: h - 1 - bottom };
}

class DiskImage {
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
    const rel = this._src.split('/assets/office/')[1];
    if (!rel || !existsSync(resolve(ASSETS_OFFICE_DIR, rel))) return;
    [this.naturalWidth, this.naturalHeight] = pngSize(rel);
    this.complete = true;
    if (typeof this.onload === 'function') this.onload();
  }

  get src() {
    return this._src;
  }
}
globalThis.Image = DiskImage;

const { BUILTIN_BLUEPRINTS } = await import('../../../src/tt/ui/static/studio-scene.js');
const {
  CHIBI_SPECIAL_STAND_SCALE,
  SPECIAL_CHARACTERS,
  SPECIAL_SPRITE_POSES,
  SPECIAL_STAND_BOTTOM_PAD_PX,
  VALID_CHARACTER_IDS,
  drawPaperDollSprite,
  getSpecialCharacter,
  preloadAvatarSprites,
  selectSpecialSpritePose,
} = await import('../../../src/tt/ui/static/office/office-avatar.js');
const {
  CHAIR_ACTION_CHARS,
  CHAIR_ACTION_MANIFEST,
  OFFICE_RIG_SKINS,
  SEAT_EMOTIONS,
} = await import('../../../src/tt/ui/static/office/office-rig.js');
const { createOfficeSim, createSeededRng } = await import('../../../src/tt/ui/static/office/office-sim.js');
const { createOfficeRenderer } = await import('../../../src/tt/ui/static/office/office-render.js');
const { createCameraState } = await import('../../../src/tt/ui/static/office/office-camera.js');

const CID = 'bikini_fish';
const BP = BUILTIN_BLUEPRINTS['software-factory'];
const CHAIR_POSES = [
  ...SEAT_EMOTIONS.flatMap((emotion) => ['down', 'up'].map((dir) => `${emotion}_${dir}`)),
  'work_left',
];
// sha256 over the sorted "<path> <sha256>" lines of all 24 delivered sheets
const BIKINI_FISH_ART_DIGEST = '7cdbd379315ee70d41a35d0cd1f4449a6c0110332c159521217cc73dfdf8604b';

function createSpyCtx() {
  const draws = [];
  const stack = [];
  let mirrored = false;
  let origin = { x: 0, y: 0 };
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
    save() { stack.push({ mirrored, origin }); },
    restore() { ({ mirrored, origin } = stack.pop() || { mirrored: false, origin: { x: 0, y: 0 } }); },
    translate(x, y) { origin = { x: origin.x + x, y: origin.y + y }; },
    scale(sx) { if (sx < 0) mirrored = !mirrored; },
    rotate: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    setLineDash: noop,
    fillRect: noop,
    strokeRect: noop,
    clearRect: noop,
    fillText: noop,
    strokeText: noop,
    measureText: (text) => ({ width: String(text || '').length * 6 }),
    createRadialGradient: () => ({ addColorStop: noop }),
    createLinearGradient: () => ({ addColorStop: noop }),
    drawImage(img, ...args) {
      const [x, y, w, h] = args.length >= 8 ? args.slice(4, 8) : args;
      draws.push({ src: img?.src || '', x, y, w, h, bottomY: origin.y + y + h, mirrored });
    },
  };
}

const sheetOf = (draw) => (/\/assets\/office\/sprites\/((?:special|chair_actions)\/[a-z0-9_]+)\.png$/.exec(draw.src) || [])[1] || '';

test('bikini_fish roster: registered in SPECIAL_CHARACTERS, CHAIR_ACTION_CHARS, OFFICE_RIG_SKINS and office.py VALID_CHARACTER_IDS', () => {
  assert.equal(VALID_CHARACTER_IDS[VALID_CHARACTER_IDS.length - 1], CID);
  assert.equal(SPECIAL_CHARACTERS.length, 17);
  const c = getSpecialCharacter(CID);
  assert.ok(c);
  assert.equal(c.id, CID);
  assert.equal(c.label, '比奇堡居民');
  assert.equal(c.series, 'SpongeBob');
  assert.equal(c.subtitle, 'Bikini Bottom');
  assert.equal(c.preview, '/assets/office/sprites/special/bikini_fish_down_idle.png');
  assert.equal(existsSync(resolve(STATIC_DIR, c.preview.slice(1))), true);
  assert.deepEqual({ ...c.palette }, { hair: '#4a8576', top: '#6ea66c', accent: '#e3b84c', bottom: '#8c603a' });
  assert.equal(Object.isFrozen(c) && Object.isFrozen(c.palette), true);
  assert.ok(CHAIR_ACTION_CHARS.includes(CID));
  assert.deepEqual({ ...OFFICE_RIG_SKINS[CID] }, { id: CID, chairPrefix: `chair_actions/${CID}`, spritePrefix: CID });
  const pyIds = /VALID_CHARACTER_IDS\s*=\s*\(([^)]*)\)/.exec(OFFICE_PY_SRC)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(pyIds, [...VALID_CHARACTER_IDS]);
});

test('bikini_fish art: 24 PNGs byte-identical to manifest, stand/walk bodyH 119..122px & botPad=4', () => {
  const files = [];
  for (const pose of SPECIAL_SPRITE_POSES) {
    const rel = `sprites/special/${CID}_${pose}.png`;
    const [w, h] = pngSize(rel);
    if (/^(down|up|right)_(idle|walk_a|walk_b)$/.test(pose)) {
      assert.deepEqual([w, h], [128, 136], `${rel} must be 128x136`);
      const bounds = readOpaqueBounds(rel);
      assert.ok(bounds.bodyH >= 119 && bounds.bodyH <= 122, `${rel} bodyH=${bounds.bodyH} (expected 119..122)`);
      assert.equal(bounds.botPad, 4, `${rel} botPad=${bounds.botPad} (expected 4)`);
    } else {
      assert.equal(h, 116, `${rel} tight work/coffee height must be 116`);
    }
    files.push(rel);
  }
  for (const pose of CHAIR_POSES) {
    const rel = `sprites/chair_actions/${CID}_${pose}.png`;
    const [w, h] = pngSize(rel);
    if (pose === 'work_left') {
      assert.deepEqual([w, h], [128, 136], `${rel} must be 128x136`);
      const bounds = readOpaqueBounds(rel);
      assert.ok(bounds.bodyH >= 119 && bounds.bodyH <= 122, `${rel} bodyH=${bounds.bodyH}`);
      assert.equal(bounds.botPad, 4, `${rel} botPad=${bounds.botPad}`);
    } else if (pose.startsWith('happy_')) {
      assert.equal(h, 128, `${rel} happy chair height must be 128`);
    } else {
      assert.equal(h, 126, `${rel} chair height must be 126`);
    }
    files.push(rel);
  }
  assert.equal(files.length, 24);
  for (const dir of ['sprites/special', 'sprites/chair_actions']) {
    const mine = readdirSync(resolve(ASSETS_OFFICE_DIR, dir)).filter((f) => f.startsWith(`${CID}_`)).map((f) => `${dir}/${f}`);
    assert.deepEqual(mine.filter((f) => !files.includes(f)), [], `${dir} holds no stray bikini_fish sheet`);
  }
  const lines = files.sort().map((rel) => (
    `${rel} ${createHash('sha256').update(readFileSync(resolve(ASSETS_OFFICE_DIR, rel))).digest('hex')}\n`
  ));
  assert.equal(createHash('sha256').update(lines.join('')).digest('hex'), BIKINI_FISH_ART_DIGEST);
});

test('bikini_fish drawing: 4-dir stand/walk, coffee/lounge poses, and all 11 chair actions paint cleanly', () => {
  assert.equal(preloadAvatarSprites().supported, true);
  const dw = Math.round(128 * CHIBI_SPECIAL_STAND_SCALE);
  const dh = Math.round(136 * CHIBI_SPECIAL_STAND_SCALE);

  for (const facing of ['down', 'up', 'left', 'right']) {
    const stem = facing === 'left' ? 'right' : facing;
    const ctxIdle = createSpyCtx();
    drawPaperDollSprite(ctxIdle, 400, 600, { characterId: CID }, { facing, pose: 'idle', timeSec: 0 });
    assert.deepEqual(ctxIdle.draws.map(sheetOf), [`special/${CID}_${stem}_idle`]);
    assert.deepEqual([ctxIdle.draws[0].w, ctxIdle.draws[0].h, ctxIdle.draws[0].mirrored], [dw, dh, facing === 'left']);
    const soleY = ctxIdle.draws[0].bottomY - SPECIAL_STAND_BOTTOM_PAD_PX * CHIBI_SPECIAL_STAND_SCALE;
    assert.ok(Math.abs(soleY - 600) <= 1, `facing ${facing} soleY=${soleY}`);

    const walked = [];
    for (let phase = 0; phase < 4; phase += 1) {
      const ctxWalk = createSpyCtx();
      drawPaperDollSprite(ctxWalk, 400, 600, { characterId: CID }, { facing, pose: 'walk', walkDistPx: phase * 10.5 + 1, timeSec: 0 });
      walked.push(sheetOf(ctxWalk.draws[0]));
    }
    assert.deepEqual(walked, ['walk_a', 'idle', 'walk_b', 'idle'].map((f) => `special/${CID}_${stem}_${f}`));
  }

  for (const [pose, facing, sheet, mirrored] of [
    ['coffee', 'left', 'coffee_left', false],
    ['coffee', 'right', 'coffee_left', true],
    ['tv', 'up', 'work_up', false],
    ['nap', 'down', 'down_idle', false],
    ['smoke', 'up', 'up_idle', false],
  ]) {
    const ctx = createSpyCtx();
    drawPaperDollSprite(ctx, 400, 600, { characterId: CID }, { facing, pose, timeSec: 0, inChair: false });
    assert.deepEqual(ctx.draws.map(sheetOf), [`special/${CID}_${sheet}`]);
    assert.equal(ctx.draws[0].mirrored, mirrored);
  }

  const seated = [
    ...SEAT_EMOTIONS.flatMap((emotion) => ['down', 'up'].map((facing) => [emotion, facing, `${emotion}_${facing}`])),
    ['rush', 'left', 'work_left'],
  ];
  assert.equal(seated.length, 11);
  for (const [emotion, facing, sheet] of seated) {
    const ctx = createSpyCtx();
    const trace = {};
    drawPaperDollSprite(ctx, 400, 600, { characterId: CID }, {
      facing, pose: 'sit_type', emotion, inChair: true, timeSec: 0.4, drawTrace: trace,
    });
    assert.deepEqual(ctx.draws.map(sheetOf), [`chair_actions/${CID}_${sheet}`]);
    assert.deepEqual([trace.layer, trace.stem], ['chair', `${CID}_${sheet}`]);
  }

  const mine = Object.entries(CHAIR_ACTION_MANIFEST).filter(([k]) => k.startsWith(`chair_actions/${CID}_`));
  assert.equal(mine.length, 11);
  assert.equal(selectSpecialSpritePose(CID, { pose: 'boss_desk' }).poseKey, 'work_down');
});

test('bikini_fish double-row desks: south row (facing down) and north row (pod_desk_north facing up, active & seated-idle) render unified Chair-Actors', () => {
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
  const sim = createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(633) });
  // Row 0 (south, facing down) has alpha live; Row 1 (north, facing up) has epsilon live and zeta idle-in-chair.
  const tasks = [
    { id: 'T-a', project: 'alpha', title: '南排實作', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'alpha-dev-1' },
    { id: 'T-e', project: 'epsilon', title: '北排實作', state: 'running', stage: 'dev', live_state: 'live', live_worker: 'epsilon-dev-1' },
    { id: 'T-z', project: 'zeta', title: '北排待命', state: 'running', stage: 'dev', live_state: 'waiting' },
  ];
  const senseData = {
    stale_sensor: false,
    last_sense_at: 1000,
    active_workers: [
      { worktree: 'alpha-dev-1', project: 'alpha', stage: 'dev', task_id: 'T-a' },
      { worktree: 'epsilon-dev-1', project: 'epsilon', stage: 'dev', task_id: 'T-e' },
    ],
    active_bots: [],
  };
  sim.syncWorldData({ blueprint: BP, projects, tasks, senseData });
  sim.setBossAvatar({ character_id: CID });
  sim.setAgentCharacters({
    'agent:project:dev:alpha': CID,
    'agent:project:dev:epsilon': CID,
    'agent:project:dev:zeta': CID,
  });

  // Verify north-row agents keep facing='up' and stay seated as unified Chair-Actors even when pose='idle'
  const southAg = sim.state.agents.find((a) => a.id === 'agent:project:dev:alpha');
  const northLive = sim.state.agents.find((a) => a.id === 'agent:project:dev:epsilon');
  const northIdle = sim.state.agents.find((a) => a.id === 'agent:project:dev:zeta');
  assert.equal(southAg.facing, 'down');
  assert.equal(northLive.facing, 'up');
  assert.equal(northIdle.facing, 'up');
  northIdle.inChair = true;
  northIdle.pose = 'idle';

  const renderer = createOfficeRenderer({});
  const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
  for (const theme of ['light', 'dark']) {
    const ctx = createSpyCtx();
    renderer.renderWorld(ctx, cam.viewW, cam.viewH, sim.state, cam, { theme });
    const drawn = ctx.draws.map(sheetOf).filter((s) => s.includes(`${CID}_`));
    // Boss + 3 seated staff = 4 unified Chair-Actor draws (zero chairless standing fallback for seated north idle!)
    assert.equal(drawn.length, 4, `${theme}: expected 4 bikini_fish draws, got ${JSON.stringify(drawn)}`);
    assert.ok(drawn.every((s) => s.startsWith(`chair_actions/${CID}_`)), `${theme}: all 4 seated must draw chair_actions: ${JSON.stringify(drawn)}`);
    assert.equal(drawn.filter((s) => s.endsWith('_down')).length, 2, `${theme}: boss + south row face down`);
    assert.equal(drawn.filter((s) => s.endsWith('_up')).length, 2, `${theme}: north live + north seated-idle face up`);
  }

  // Boss walks out onto concourse and steps in all 4 directions on bikini_fish sheets
  sim.commandBossToWorld(1160, 690);
  for (let i = 0; i < 600 && (sim.state.boss.path.length > 0 || sim.state.boss.inChair); i += 1) sim.step(25);
  assert.equal(sim.state.boss.inChair, false);
  for (const [keys, dir] of [[{ right: true }, 'right'], [{ left: true }, 'right'], [{ down: true }, 'down'], [{ up: true }, 'up']]) {
    sim.setBossKeys(keys);
    for (let i = 0; i < 8; i += 1) sim.step(25);
    const ctx = createSpyCtx();
    renderer.renderWorld(ctx, cam.viewW, cam.viewH, sim.state, cam, { theme: 'light' });
    const bossSp = renderer.getFrameTelemetry().bossSprite;
    assert.ok(bossSp && bossSp.layer === 'sprite', `bossSprite layer should be sprite, got ${JSON.stringify(bossSp)}`);
    assert.match(bossSp.stem, new RegExp(`^${CID}_${dir}_(idle|walk_a|walk_b)$`));
    sim.setBossKeys({});
    sim.step(25);
  }
  renderer.dispose();
});
