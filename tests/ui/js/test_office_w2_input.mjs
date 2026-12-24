// W2 input, zoom, DPR-adjacent and special-character scale regressions for tt Office World.
// Run directly: node --test tests/ui/js/test_office_w2_input.mjs
//
// Locks the W2 acceptance conditions that are checkable without a browser:
//   P0-5  E / Enter target priority (hover -> elevator -> Boss room -> last selection -> Boss suite)
//   P0-7  special characters stand as tall as regular staff (measured from the real PNGs) with feet on the shadow
//   P1-3  wheel zoom scales with the scroll amount (trackpad-gentle, ~x1.11 per mouse notch, 4x pinch)
//   P1-9  WASD eases in / out in 80-100 ms, stays diagonal-normalized and stops dead on walls
//   P1-12 single-floor elevator label carries no floor range
//   P2-8  no AudioContext is constructed before a real user gesture
//   U2-3  floor capacity copy derives from MAX_SEATS_PER_FLOOR
//   U2-4  the handoff log never shows the same dispatch twice
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  CHIBI_SPECIAL_STAND_SCALE,
  SPECIAL_STAND_BOTTOM_PAD_PX,
  VALID_CHARACTER_IDS,
  composeAvatar,
  selectSpecialSpritePose,
  selectSpritePose,
} from '../../../src/tt/ui/static/office/office-avatar.js';
import { createOfficeAudio } from '../../../src/tt/ui/static/office/office-audio.js';
import { wheelZoomFactor } from '../../../src/tt/ui/static/office/office-camera.js';
import { MAX_SEATS_PER_FLOOR, computeOfficeFloorplan } from '../../../src/tt/ui/static/office/office-layout.js';
import { canStandAtWorldPos } from '../../../src/tt/ui/static/office/office-pathfind.js';
import { BOSS_PRESENCE_SCALE } from '../../../src/tt/ui/static/office/office-render.js';
import { createOfficeSim, createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';
import { mergeHandoffHistory, resolveOfficeEAction } from '../../../src/tt/ui/static/office/office-view.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const SPRITES_DIR = resolve(STATIC_DIR, 'assets/office/sprites');
const BP = BUILTIN_BLUEPRINTS['software-factory'];
const BOSS_SPEED_PX_S = 220; // must mirror office-sim.js BOSS_SPEED_PX_S
const BOSS_RADIUS = 7; // must mirror office-sim.js BOSS_RADIUS

// Minimal PNG reader (8-bit RGBA, non-interlaced — the format of every office sprite sheet): returns the opaque
// pixel bounding box so the test measures the drawn body, not the canvas.
function readOpaqueBounds(filePath) {
  const buf = readFileSync(filePath);
  assert.equal(buf.readUInt32BE(0), 0x89504e47, `${filePath}: not a PNG`);
  let off = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.deepEqual([data[8], data[9], data[12]], [8, 6, 0], `${filePath}: expected 8-bit RGBA, non-interlaced`);
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let top = -1;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = (line[i] + pred) & 0xff;
    }
    let opaque = false;
    for (let x = 0; x < width && !opaque; x += 1) {
      if (cur[x * bpp + 3] > 24) opaque = true;
    }
    if (opaque) {
      if (top < 0) top = y;
      bottom = y;
    }
    prev.set(cur);
  }
  assert.ok(top >= 0, `${filePath}: fully transparent`);
  return { width, height, bodyH: bottom - top + 1, bottomPad: height - 1 - bottom };
}

// A regular (non-special) employee whose standing sprite is the base down_idle sheet (some seeds roll a variant sheet).
function selectRegularStaffIdle() {
  for (let i = 0; i < 64; i += 1) {
    const sel = selectSpritePose(composeAvatar(`staff:w2:${i}`), { facing: 'down', pose: 'idle', isBoss: false });
    if (sel.poseName === 'down_idle') return sel;
  }
  throw new Error('no avatar seed resolves to the base down_idle sheet');
}

test('W2 P0-7: special characters stand within 3% of regular staff height, measured from the real down_idle PNGs', () => {
  const regularSel = selectRegularStaffIdle();
  assert.equal(regularSel.poseName, 'down_idle');
  const regular = readOpaqueBounds(resolve(SPRITES_DIR, `${regularSel.poseName}.png`));
  const regularWorldH = regular.bodyH * regularSel.spriteScale;
  assert.ok(regularWorldH > 90 && regularWorldH < 110, `regular staff world height ${regularWorldH}`);

  assert.deepEqual(
    [...VALID_CHARACTER_IDS].sort(),
    ['bikini_fish', 'chrollo', 'cloud', 'eren', 'gojo', 'gon', 'heisenberg', 'hisoka', 'killua', 'kurisu', 'kyouma', 'levi', 'mikasa', 'mj', 'saul', 'tifa', 'yuji'],
  );
  for (const cid of VALID_CHARACTER_IDS) {
    const sel = selectSpecialSpritePose(cid, { facing: 'down', pose: 'idle' });
    assert.equal(sel.poseKey, 'down_idle');
    const png = readOpaqueBounds(resolve(SPRITES_DIR, 'special', `${cid}_${sel.poseKey}.png`));
    const worldH = png.bodyH * sel.spriteScale;
    const variance = Math.abs(worldH / regularWorldH - 1);
    assert.ok(
      variance <= 0.03,
      `${cid}: stands ${worldH.toFixed(1)}px vs staff ${regularWorldH.toFixed(1)}px (${(variance * 100).toFixed(1)}% off, max 3%)`,
    );
    // Feet on the ground: the draw offset (bottomPad * scale) must cancel the sheet's transparent bottom rows
    const floatGapPx = (png.bottomPad - sel.bottomPad) * sel.spriteScale;
    assert.ok(Math.abs(floatGapPx) <= 1, `${cid}: feet float ${floatGapPx.toFixed(2)}px off the ground shadow`);
  }
});

test('W2 P0-7: stand / walk / smoke use the special stand scale + foot pad; seated, coffee, tv and nap are untouched', () => {
  assert.equal(CHIBI_SPECIAL_STAND_SCALE, 0.83);
  assert.equal(BOSS_PRESENCE_SCALE, 1.06);
  const grounded = [];
  for (const facing of ['down', 'up', 'left', 'right']) {
    for (const pose of ['idle', 'walk', 'carry_doc', 'smoke']) {
      grounded.push(selectSpecialSpritePose('tifa', { facing, pose, step: 0 }));
    }
  }
  for (const sel of grounded) {
    assert.equal(sel.spriteScale, CHIBI_SPECIAL_STAND_SCALE, `${sel.poseKey} scale`);
    assert.equal(sel.bottomPad, SPECIAL_STAND_BOTTOM_PAD_PX, `${sel.poseKey} foot pad`);
  }
  // Every walk-cycle frame of every character is drawn within the same 3% band and keeps its feet on the shadow
  const regular = readOpaqueBounds(resolve(SPRITES_DIR, 'down_idle.png'));
  const regularWorldH = regular.bodyH * selectRegularStaffIdle().spriteScale;
  for (const cid of VALID_CHARACTER_IDS) {
    for (const dir of ['down', 'up', 'right']) {
      for (const frame of ['idle', 'walk_a', 'walk_b']) {
        const png = readOpaqueBounds(resolve(SPRITES_DIR, 'special', `${cid}_${dir}_${frame}.png`));
        const variance = Math.abs((png.bodyH * CHIBI_SPECIAL_STAND_SCALE) / regularWorldH - 1);
        assert.ok(variance <= 0.03, `${cid}_${dir}_${frame}: ${(variance * 100).toFixed(1)}% off staff height`);
        const floatGapPx = (png.bottomPad - SPECIAL_STAND_BOTTOM_PAD_PX) * CHIBI_SPECIAL_STAND_SCALE;
        assert.ok(Math.abs(floatGapPx) <= 2, `${cid}_${dir}_${frame}: feet ${floatGapPx.toFixed(2)}px off the ground`);
      }
    }
  }
  for (const pose of ['boss_desk', 'sit_type', 'coffee', 'tv', 'nap']) {
    const sel = selectSpecialSpritePose('tifa', { facing: 'down', pose });
    assert.notEqual(sel.spriteScale, CHIBI_SPECIAL_STAND_SCALE, `${pose} keeps its own scale`);
    assert.equal(sel.bottomPad, undefined, `${pose} gets no foot pad`);
  }
});

test('W2 P1-3: wheel zoom follows the scroll amount — gentle trackpad, ~x1.11 mouse notch, 4x pinch, line-mode safe', () => {
  // One mouse-wheel notch (deltaY = +-100 px, clamped to 60) stays ~x1.11 each way
  assert.ok(Math.abs(wheelZoomFactor(-100) - 1.114) < 0.002, `notch in = ${wheelZoomFactor(-100)}`);
  assert.ok(Math.abs(wheelZoomFactor(100) * wheelZoomFactor(-100) - 1) < 1e-12, 'zoom in / out are exact inverses');
  assert.equal(wheelZoomFactor(-60), wheelZoomFactor(-4000), 'delta is clamped to +-60');

  // 12 tiny trackpad events used to jump x3.9 (1.12^12); they now add up to ~x1.04
  let zoom = 1;
  for (let i = 0; i < 12; i += 1) zoom *= wheelZoomFactor(-2);
  assert.ok(zoom > 1.03 && zoom < 1.06, `12 trackpad events zoom x${zoom.toFixed(4)}`);

  // ctrlKey pinch multiplies the exponent by 4
  assert.ok(Math.abs(wheelZoomFactor(-5, { ctrlKey: true }) - Math.exp(5 * 0.0018 * 4)) < 1e-12);
  assert.ok(wheelZoomFactor(-5, { ctrlKey: true }) > wheelZoomFactor(-5));

  // Line-mode wheels (deltaMode 1, +-3 lines per notch) must not collapse to a near no-op
  assert.ok(wheelZoomFactor(-3, { deltaMode: 1 }) > 1.08, `line-mode notch = ${wheelZoomFactor(-3, { deltaMode: 1 })}`);
  assert.equal(wheelZoomFactor(0), 1);
  assert.equal(wheelZoomFactor(Number.NaN), 1);
});

test('W2 P0-5 / P1-12: E resolves hover -> elevator (multi-floor only) -> Boss room -> last selection -> Boss suite', () => {
  const base = { hoverRoomId: null, nearElevator: false, totalFloors: 1, bossNearRoomId: null, bossRoomId: null, selectedRoomId: null };
  assert.deepEqual(resolveOfficeEAction(base), { type: 'room', roomId: 'boss' });
  assert.deepEqual(resolveOfficeEAction({ ...base, selectedRoomId: 'dept:spec' }), { type: 'room', roomId: 'dept:spec' });
  // The stale-target bug: a previously clicked room must lose to the room the Boss is standing in / next to
  assert.deepEqual(
    resolveOfficeEAction({ ...base, selectedRoomId: 'boss', bossRoomId: 'project:dev:paper' }),
    { type: 'room', roomId: 'project:dev:paper' },
  );
  assert.deepEqual(
    resolveOfficeEAction({ ...base, selectedRoomId: 'boss', bossRoomId: 'lounge', bossNearRoomId: 'dept:done' }),
    { type: 'room', roomId: 'dept:done' },
  );
  // Elevator outranks the Boss room only on a multi-floor office; a single floor has nowhere to go
  const atElevator = { ...base, nearElevator: true, bossRoomId: 'lounge' };
  assert.deepEqual(resolveOfficeEAction({ ...atElevator, totalFloors: 2 }), { type: 'elevator', roomId: null });
  assert.deepEqual(resolveOfficeEAction({ ...atElevator, totalFloors: 1 }), { type: 'room', roomId: 'lounge' });
  // Hover always wins
  assert.deepEqual(
    resolveOfficeEAction({ ...atElevator, totalFloors: 2, hoverRoomId: 'dept:review' }),
    { type: 'room', roomId: 'dept:review' },
  );
});

test('W2 P1-12 / U2-3: single-floor elevator label has no floor range; capacity copy derives from MAX_SEATS_PER_FLOOR', () => {
  const single = computeOfficeFloorplan(BP, ['alpha', 'beta']);
  assert.equal(single.totalFloors, 1);
  assert.equal(single.elevatorStation.label, '景觀電梯');

  const many = Array.from({ length: MAX_SEATS_PER_FLOOR + 4 }, (_, i) => `proj_${String(i + 1).padStart(2, '0')}`);
  const multi = computeOfficeFloorplan(BP, many);
  assert.ok(multi.totalFloors > 1);
  assert.equal(multi.elevatorStation.label, `景觀電梯 (F1-F${multi.totalFloors})`);

  const viewSrc = readOfficeViewFamily();
  assert.equal(MAX_SEATS_PER_FLOOR, 16);
  assert.ok(!/(?:最多|超過)\s*\d+\s*(?:個專案|席)/.test(viewSrc), 'floor capacity copy must not hardcode a number');
  // PR-3A removed the lone F1 toolbar badge (and its two capacity strings); the elevator toast is the one left
  assert.equal((viewSrc.match(/每層 \$\{MAX_SEATS_PER_FLOOR\} 席/g) || []).length, 1, 'the capacity string uses the constant');
  assert.ok(!viewSrc.includes('F1/F2'), 'no stale single-floor "F1/F2" label');
});

test('W2 U2-4: the handoff log keeps one row per dispatch even when ids differ, and keeps real repeat transitions', () => {
  const serverRow = { id: 60, task_id: 'nova-1', project: 'nova', direction: 'dispatch', from_stage: 'boss', to_stage: 'dev', happened_at: 1000, title: 'ship it' };

  // The same server row delivered by two overlapping refreshes
  let log = mergeHandoffHistory([], [serverRow]);
  log = mergeHandoffHistory(log, [{ ...serverRow }]);
  assert.equal(log.length, 1);

  // An optimistic local entry (different id, no timestamp) followed by the server row for the same task
  log = mergeHandoffHistory([], [{ id: 'bot-talk:7:agent:1', task_id: 'nova-1', direction: 'dispatch', to_stage: 'dev', title: 'ship it' }]);
  log = mergeHandoffHistory(log, [serverRow]);
  assert.equal(log.length, 1, 'local + server rows of one dispatch collapse by task_id, not by id');

  // Later transitions of the same task are different events and stay visible, newest first
  log = mergeHandoffHistory([serverRow], [
    { id: 61, task_id: 'nova-1', direction: 'advance', from_stage: 'dev', to_stage: 'review', happened_at: 1100 },
    { id: 62, task_id: 'nova-1', direction: 'rework', from_stage: 'review', to_stage: 'dev', happened_at: 1200 },
    { id: 63, task_id: 'nova-1', direction: 'advance', from_stage: 'dev', to_stage: 'review', happened_at: 1300 },
  ]);
  assert.deepEqual(log.map((h) => h.id), [63, 62, 61, 60]);

  // Other tasks, id-only rows and junk
  log = mergeHandoffHistory(log, [{ id: 64, task_id: 'nova-2', direction: 'dispatch', to_stage: 'dev', happened_at: 1300 }, null, 'x']);
  assert.equal(log.length, 5);
  log = mergeHandoffHistory(log, [{ id: 70 }, { id: 70 }, { id: 71 }]);
  assert.deepEqual(log.slice(0, 2).map((h) => h.id), [71, 70]);

  // Capped at the limit, newest first
  const flood = Array.from({ length: 40 }, (_, i) => ({ id: 100 + i, task_id: `t-${i}`, direction: 'dispatch', to_stage: 'dev', happened_at: 2000 + i }));
  const capped = mergeHandoffHistory(log, flood, 30);
  assert.equal(capped.length, 30);
  assert.equal(capped[0].id, 139);
});

test('W2 P2-8: no AudioContext is constructed or resumed before a real user gesture', () => {
  let constructed = 0;
  let resumed = 0;
  class CountingAudioContext {
    constructor() {
      constructed += 1;
      this.state = 'suspended';
      this.currentTime = 0;
      this.sampleRate = 44100;
      this.destination = {};
    }
    resume() {
      resumed += 1;
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      this.state = 'closed';
      return Promise.resolve();
    }
  }
  const userActivation = { hasBeenActive: false };
  const win = {
    AudioContext: CountingAudioContext,
    navigator: { userActivation },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    setInterval: () => 1,
    clearInterval() {},
  };
  const audio = createOfficeAudio({ win, sfxEnabled: true, bgmEnabled: false });

  // Scripted SFX (footsteps, doors, couriers) and non-gesture unlock attempts (wheel, synthetic clicks) stay silent
  assert.equal(audio.playSfx('footstep'), false);
  assert.equal(audio.playSfx('door'), false);
  assert.equal(audio.unlock(), false);
  assert.equal(audio.getConfig().unlocked, false);
  assert.equal(audio.playSfx('chime'), false);
  assert.deepEqual([constructed, resumed], [0, 0], 'no context before a user gesture');

  // A real pointerdown / keydown activates the page: unlock now builds and resumes exactly one context
  userActivation.hasBeenActive = true;
  assert.equal(audio.unlock(), true);
  assert.equal(audio.getConfig().unlocked, true);
  assert.deepEqual([constructed, resumed], [1, 1]);
  assert.equal(audio.unlock(), true);
  assert.equal(constructed, 1, 'unlock is idempotent');
  audio.dispose();
});

function settleBossAt(sim, wx, wy) {
  const path = sim.commandBossToWorld(wx, wy);
  assert.ok(path.length > 0, `path to (${wx},${wy})`);
  for (let i = 0; i < 2000 && sim.state.boss.path.length > 0; i += 1) sim.step(25);
  assert.ok(Math.hypot(sim.state.boss.x - wx, sim.state.boss.y - wy) < 3, `Boss settled at (${wx},${wy})`);
}

test('W2 P1-9: WASD eases in and out in 80-100 ms, keeps diagonals normalized and stops dead on a wall', () => {
  const projects = ['alpha', 'beta'];
  const sim = createOfficeSim({ blueprint: BP, projects, rng: createSeededRng(4960) });
  sim.syncWorldData({ blueprint: BP, projects, tasks: [], senseData: null });
  const fplan = sim.state.floorplan;
  const boss = sim.state.boss;
  const DT_MS = 4;
  const fullStepPx = BOSS_SPEED_PX_S * (DT_MS / 1000);

  // Open terrazzo concourse south of the Boss suite doors: free in every direction for this test's travel
  settleBossAt(sim, 876, 640);

  // 1. Ease-in: speed rises monotonically from a soft start to full speed in 80-100 ms
  sim.setBossKeys({ right: true });
  const rampSteps = [];
  let fullSpeedAtMs = 0;
  for (let i = 1; i <= 50; i += 1) {
    const x0 = boss.x;
    sim.step(DT_MS);
    const dx = boss.x - x0;
    rampSteps.push(dx);
    if (!fullSpeedAtMs && dx >= fullStepPx * 0.999) fullSpeedAtMs = i * DT_MS;
  }
  assert.ok(rampSteps[0] > 0 && rampSteps[0] < fullStepPx * 0.25, `soft start: first step ${rampSteps[0].toFixed(3)}px`);
  for (let i = 1; i < rampSteps.length; i += 1) {
    assert.ok(rampSteps[i] >= rampSteps[i - 1] - 1e-9, `speed never dips while accelerating (step ${i})`);
  }
  assert.ok(fullSpeedAtMs >= 80 && fullSpeedAtMs <= 100, `full speed reached after ${fullSpeedAtMs} ms`);
  assert.ok(Math.abs(rampSteps.at(-1) - fullStepPx) < 1e-6, 'top speed is exactly BOSS_SPEED_PX_S');
  assert.equal(boss.pose, 'walk');

  // 2. Ease-out: after release the Boss coasts to a stop in 80-100 ms over a short, bounded distance
  sim.setBossKeys({});
  const releaseX = boss.x;
  let stoppedAtMs = 0;
  for (let i = 1; i <= 50; i += 1) {
    const x0 = boss.x;
    sim.step(DT_MS);
    assert.ok(boss.x >= x0, 'coasting never reverses');
    if (!stoppedAtMs && boss.x === x0) stoppedAtMs = i * DT_MS;
  }
  // The first motionless step is one tick after the velocity hits zero
  assert.ok(stoppedAtMs - DT_MS >= 80 && stoppedAtMs - DT_MS <= 100, `stopped after ${stoppedAtMs - DT_MS} ms`);
  const coastPx = boss.x - releaseX;
  assert.ok(coastPx > 6 && coastPx < 13, `coast distance ${coastPx.toFixed(2)}px`);
  assert.equal(boss.pose, 'idle');

  // 3. Diagonal input is normalized: full speed along the diagonal equals full speed along an axis
  sim.setBossKeys({ down: true, right: true });
  for (let i = 0; i < 40; i += 1) sim.step(DT_MS);
  const d0 = { x: boss.x, y: boss.y };
  sim.step(DT_MS);
  assert.ok(Math.abs(Math.hypot(boss.x - d0.x, boss.y - d0.y) - fullStepPx) < 1e-6, 'diagonal speed is normalized');
  assert.ok(Math.abs((boss.x - d0.x) - (boss.y - d0.y)) < 1e-6, 'diagonal moves equally on both axes');
  sim.setBossKeys({});
  for (let i = 0; i < 40; i += 1) sim.step(DT_MS);

  // 4. Reversing direction passes smoothly through zero (no instant flip)
  sim.setBossKeys({ right: true });
  for (let i = 0; i < 40; i += 1) sim.step(DT_MS);
  sim.setBossKeys({ left: true });
  const r0 = boss.x;
  sim.step(DT_MS);
  assert.ok(boss.x > r0, 'still drifting right on the first frame after reversing');
  for (let i = 0; i < 60; i += 1) sim.step(DT_MS);
  const r1 = boss.x;
  sim.step(DT_MS);
  assert.ok(Math.abs((r1 - boss.x) - fullStepPx) < 1e-6, 'full speed in the new direction');
  sim.setBossKeys({});
  for (let i = 0; i < 40; i += 1) sim.step(DT_MS);

  // 5. Clean stop: holding into a wall ends motionless, on a legal spot, with no momentum left after release
  settleBossAt(sim, 876, 518);
  sim.setBossKeys({ up: true });
  for (let i = 0; i < 400; i += 1) {
    sim.step(16);
    assert.equal(canStandAtWorldPos(fplan, boss.x, boss.y, BOSS_RADIUS), true, `legal spot while pushing the wall (frame ${i})`);
  }
  const wall = { x: boss.x, y: boss.y };
  assert.ok(wall.y < 518 - 20, `Boss walked up to the suite north wall (y=${wall.y.toFixed(1)})`);
  for (let i = 0; i < 20; i += 1) sim.step(16);
  assert.ok(Math.hypot(boss.x - wall.x, boss.y - wall.y) < 0.75, 'no creeping while holding into the wall');
  assert.equal(boss.pose, 'idle');
  sim.setBossKeys({});
  const rest = { x: boss.x, y: boss.y };
  for (let i = 0; i < 20; i += 1) sim.step(16);
  assert.deepEqual({ x: boss.x, y: boss.y }, rest, 'no leftover momentum after releasing against a wall');

  // 6. A click-to-walk issued while coasting takes over at once (momentum never fights the path)
  sim.setBossKeys({ down: true });
  for (let i = 0; i < 30; i += 1) sim.step(16);
  sim.setBossKeys({});
  sim.step(16);
  settleBossAt(sim, 876, 640);
  const settled = { x: boss.x, y: boss.y };
  for (let i = 0; i < 10; i += 1) sim.step(16);
  assert.deepEqual({ x: boss.x, y: boss.y }, settled, 'Boss stays put after a click path ends');
});
