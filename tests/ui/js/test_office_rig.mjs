import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHAIR_ACTION_CHARS,
  CHAIR_ACTION_DIRS,
  CHAIR_ACTION_MANIFEST,
  CHAIR_ACTOR_SCALE,
  EMPTY_CHAIR_MANIFEST,
  OFFICE_RIG_MANIFEST,
  OFFICE_RIG_SKINS,
  RIG_BASE_SCALE,
  SEAT_EMOTIONS,
  drawEmptyChairProp,
  drawRigCharacter,
  evaluateRigPose,
  recolorChairActorPixels,
  resolveRigSkin,
} from '../../../src/tt/ui/static/office/office-rig.js';
import {
  BOSS_STRIDE_STEP_PX,
  STRIDE_STEP_PX,
  VALID_CHARACTER_IDS,
  composeAvatar,
  computeWalkStridePhase,
  selectSpecialSpritePose,
  selectSpritePose,
  setLocalSkins,
} from '../../../src/tt/ui/static/office/office-avatar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const STATIC_ROOT = path.join(REPO_ROOT, 'src/tt/ui/static');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertValidPng(relUrl) {
  assert.ok(relUrl.startsWith('/assets/office/') && relUrl.endsWith('.png'), `Bad URL: ${relUrl}`);
  const abs = path.join(STATIC_ROOT, relUrl.slice(1));
  assert.ok(fs.existsSync(abs), `Missing PNG on disk: ${abs}`);
  const head = fs.readFileSync(abs).subarray(0, 8);
  assert.ok(head.equals(PNG_SIG), `Invalid PNG signature: ${abs}`);
}

function makeMockRigBank() {
  const bank = Object.create(null);
  for (const key of Object.keys(OFFICE_RIG_MANIFEST)) {
    bank[key] = {
      key,
      complete: true,
      naturalWidth: 78,
      naturalHeight: 126,
      width: 78,
      height: 126,
    };
  }
  return bank;
}

function makeRecordingCtx() {
  const draws = [];
  const rotations = [];
  const ellipses = [];
  const fillRects = [];
  let lastRot = 0;
  return {
    draws,
    rotations,
    ellipses,
    fillRects,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    save() {},
    restore() {},
    translate() {},
    scale() {},
    rotate(rad) {
      lastRot = rad;
      rotations.push(rad);
    },
    fillRect(x, y, w, h) {
      fillRects.push({ x, y, w, h, fillStyle: this.fillStyle });
    },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    ellipse(cx, cy, rx, ry) {
      ellipses.push({ cx, cy, rx, ry });
    },
    closePath() {},
    fill() {},
    stroke() {},
    drawImage(img, x, y, w, h) {
      draws.push({ key: img?.key || 'unknown', x, y, w, h, rot: lastRot });
    },
  };
}

test('office-rig v2: all 35 original chair_actions (20 base up/down + 1 base work_left + 14 Default Boss) + 6 empty chairs exist with valid PNG headers', () => {
  assert.equal(Object.keys(CHAIR_ACTION_MANIFEST).length, 35, 'Expected exact 35 original Chair-Actor PNGs (20 base up/down + 1 base work_left + 14 Default Boss)');
  assert.equal(Object.keys(EMPTY_CHAIR_MANIFEST).length, 6, 'Expected 6 decoupled empty chair furniture PNGs (incl. chair_empty_left)');
  assert.equal(Object.keys(OFFICE_RIG_MANIFEST).length, 41, 'Expected 41 total original rig + chair_actions PNGs');
  assert.deepEqual([...CHAIR_ACTION_CHARS], ['base']);
  assert.deepEqual(Object.keys(OFFICE_RIG_SKINS), []);
  assert.deepEqual([...CHAIR_ACTION_DIRS], ['down', 'up']);
  assert.equal(CHAIR_ACTOR_SCALE, 0.59);
  assert.equal(RIG_BASE_SCALE, 0.415);

  for (const [, url] of Object.entries(OFFICE_RIG_MANIFEST)) {
    assertValidPng(url);
  }

  // Verify bundled IP special sprites directory is absent in clean public repo
  assert.equal(VALID_CHARACTER_IDS.length, 0);
  assert.equal(fs.existsSync(path.join(STATIC_ROOT, 'assets/office/sprites/special')), false);

  // Verify 4 new Base Chibi walk_b PNGs
  for (const name of ['down_walk_b', 'down_walk_b_z', 'up_walk_b', 'up_walk_b_z']) {
    assertValidPng(`/assets/office/sprites/${name}.png`);
  }

  // The 8 standalone monitor / tech prop PNGs were retired with the walnut desk art (monitors are part of the desk
  // sprites now) and no loader references them, so they no longer ship
  for (const prop of [
    'monitor_ultrawide',
    'monitor_dual_front',
    'monitor_side_right',
    'monitor_ceiling',
    'test_tower',
    'holo_pad',
    'monitor_dual_back',
    'bar_stool_empty',
  ]) {
    assert.equal(
      fs.existsSync(path.join(STATIC_ROOT, `assets/office/props/${prop}.png`)),
      false,
      `retired prop ${prop}.png must not ship`,
    );
  }
});

test('office-rig v8: all 5 SEAT_EMOTIONS produce distinct whole-unit 60fps micro-physics without detached bones', () => {
  assert.deepEqual([...SEAT_EMOTIONS], ['rush', 'think', 'frustrated', 'happy', 'rock']);

  const rush = evaluateRigPose({ pose: 'sit_type', emotion: 'rush', timeSec: 0.055, inChair: true });
  const think = evaluateRigPose({ pose: 'sit_type', emotion: 'think', timeSec: 0.75, inChair: true });
  const frustrated = evaluateRigPose({ pose: 'sit_type', emotion: 'frustrated', timeSec: 0.04, inChair: true });
  const happy = evaluateRigPose({ pose: 'sit_type', emotion: 'happy', timeSec: 0.30, inChair: true });
  const rock = evaluateRigPose({ pose: 'sit_type', emotion: 'rock', timeSec: 0.65, inChair: true });

  // Rock: smooth sinusoidal whole-chair rotation around caster pivot
  assert.ok(Math.abs(rock.rotRad) > 0.04, `Expected rock chair rotRad, got ${rock.rotRad}`);
  assert.equal(rock.comicFx, null);

  // Happy: spring bounce (dy <= 0) + celebration tilt + golden stars FX
  assert.ok(happy.dy < -1.0, `Expected upward happy bounce dy, got ${happy.dy}`);
  assert.ok(Math.abs(happy.rotRad) > 0.01);
  assert.equal(happy.comicFx, 'happy');

  // Rush: energetic micro typing jitter + rush spark FX
  assert.ok(Math.abs(rush.dy) > 0.2, `Expected rush typing jitter dy, got ${rush.dy}`);
  assert.equal(rush.comicFx, 'rush');

  // Think: gentle calm breathing scaleY + floating '...' dots FX
  assert.ok(think.scaleY > 1.005 && think.scaleY <= 1.015, `Expected subtle think breath scaleY, got ${think.scaleY}`);
  assert.equal(think.comicFx, 'think');

  // Frustrated: periodic horizontal stress shake dx + overhead comic swirl FX
  assert.ok(Math.abs(frustrated.dx) > 0.4, `Expected frustrated horizontal shake dx, got ${frustrated.dx}`);
  assert.equal(frustrated.comicFx, 'frustrated');

  // Non-chair poses stay neutral
  const stand = evaluateRigPose({ pose: 'walk', emotion: 'rush', timeSec: 0.5, inChair: false });
  assert.equal(stand.inChair, false);
  assert.equal(stand.rotRad, 0);
  assert.equal(stand.dx, 0);
  assert.equal(stand.dy, 0);
});

test('office-rig v8: inChair draws unified Chair-Actor (single cohesive drawImage), while non-chair defers cleanly (zero detached bones / zero double bar stools)', () => {
  const bank = makeMockRigBank();
  const baseAv = composeAvatar('dev-chair-v8', { role: 'dev' });

  // 1. All 16 Special Characters x 5 emotions x down/up draw EXACTLY ONE unified Chair-Actor sprite!
  for (const cid of VALID_CHARACTER_IDS) {
    const skin = resolveRigSkin({ characterId: cid });
    assert.equal(skin.isSpecial, true);
    assert.equal(OFFICE_RIG_SKINS[cid].id, cid);
    for (const emotion of SEAT_EMOTIONS) {
      for (const facing of ['down', 'up']) {
        const ctx = makeRecordingCtx();
        const ok = drawRigCharacter(ctx, 200, 300, { characterId: cid }, {
          facing,
          pose: 'sit_type',
          emotion,
          inChair: true,
          timeSec: 0.45,
          rigAssets: bank,
        });
        assert.equal(ok, true);
        assert.deepEqual(
          ctx.draws.map((d) => d.key),
          [`chair_actions/${cid}_${emotion}_${facing}`],
          `inChair ${cid}/${emotion}/${facing} must draw ONE unified Chair-Actor without detached bones`,
        );
        assert.ok(ctx.ellipses.length >= 1, 'must draw clean elliptical contact shadow');
        assert.equal(ctx.fillRects.length, 0, 'must NOT draw rectangular grey shadow bar');
      }
    }
  }

  // 2. Customizable Base Chibi inChair draws unified base Chair-Actor (up, down & left)!
  const ctxBase = makeRecordingCtx();
  const okBase = drawRigCharacter(ctxBase, 160, 532, baseAv, {
    facing: 'up',
    pose: 'work',
    emotion: 'think',
    inChair: true,
    timeSec: 0.8,
    rigAssets: bank,
  });
  assert.equal(okBase, true);
  assert.deepEqual(ctxBase.draws.map((d) => d.key), ['chair_actions/base_think_up']);

  // 2b. Left-facing Window-Column Chair-Actors (base + all 5 special characters)!
  const ctxLeftBase = makeRecordingCtx();
  assert.equal(
    drawRigCharacter(ctxLeftBase, 330, 832, baseAv, {
      facing: 'left',
      pose: 'sit_type',
      emotion: 'rush',
      inChair: true,
      timeSec: 0.5,
      rigAssets: bank,
    }),
    true,
  );
  assert.deepEqual(ctxLeftBase.draws.map((d) => d.key), ['chair_actions/base_work_left']);
  for (const cid of VALID_CHARACTER_IDS) {
    const ctxLeftSp = makeRecordingCtx();
    assert.equal(
      drawRigCharacter(ctxLeftSp, 330, 832, { characterId: cid }, {
        facing: 'left',
        pose: 'sit_type',
        emotion: 'rush',
        inChair: true,
        timeSec: 0.5,
        rigAssets: bank,
      }),
      true,
    );
    assert.deepEqual(ctxLeftSp.draws.map((d) => d.key), [`chair_actions/${cid}_work_left`]);
  }

  // 3. Non-chair poses (walk, idle, coffee, tv, smoke, nap, carry_doc) MUST return false even if inChair=true is erroneously passed (ZERO office chair on Charcoal Sofa / Espresso Bar!)
  for (const pose of ['walk', 'idle', 'coffee', 'tv', 'smoke', 'nap', 'carry_doc', 'dropoff']) {
    const ctxSofa = makeRecordingCtx();
    assert.equal(
      drawRigCharacter(ctxSofa, 1696, 956, baseAv, {
        facing: 'up',
        pose,
        inChair: true,
        rigAssets: bank,
      }),
      false,
      `pose ${pose} must NEVER render a Chair-Actor office chair even when inChair=true`,
    );
    assert.equal(ctxSofa.draws.length, 0);
  }
  for (const pose of ['walk', 'idle', 'coffee', 'tv', 'smoke', 'nap', 'carry_doc', 'dropoff']) {
    const ctxNonChair = makeRecordingCtx();
    const drawn = drawRigCharacter(ctxNonChair, 120, 180, baseAv, {
      facing: 'left',
      pose,
      inChair: false,
      timeSec: 0.5,
      rigAssets: bank,
    });
    assert.equal(drawn, false, `Non-chair pose ${pose} must NOT draw detached rig bones or bar_stool`);
    assert.equal(ctxNonChair.draws.length, 0);
  }
});

test('office-rig v8: recolorChairActorPixels recolors skin/hair/top cleanly while leaving zone 0 swivel chair 100% untouched', () => {
  const basePx = new Uint8ClampedArray([
    46, 52, 62, 255,    // px0: zone 0 dark-charcoal swivel chair -> MUST stay untouched!
    220, 220, 220, 255, // px1: zone 50 skin at refLum 220 -> exact skinTone!
    140, 140, 140, 255, // px2: zone 100 hair at refLum 140 -> exact hairColor!
    218, 218, 218, 255, // px3: zone 150 top at refLum 218 -> exact topColor!
  ]);
  const zonePx = new Uint8ClampedArray([
    0, 0, 0, 255,
    50, 50, 50, 255,
    100, 100, 100, 255,
    150, 150, 150, 255,
  ]);
  const out = recolorChairActorPixels(basePx, zonePx, {
    skinTone: '#f5cca9',
    hairColor: '#a86d38',
    topColor: '#267352',
  });
  assert.deepEqual([...out.subarray(0, 4)], [46, 52, 62, 255], 'zone 0 swivel chair must stay 100% untouched');
  assert.deepEqual([...out.subarray(4, 8)], [0xf5, 0xcc, 0xa9, 255], 'zone 50 skin recolor');
  assert.deepEqual([...out.subarray(8, 12)], [0xa8, 0x6d, 0x38, 255], 'zone 100 hair recolor');
  assert.deepEqual([...out.subarray(12, 16)], [0x26, 0x73, 0x52, 255], 'zone 150 top recolor');
});

test('office-rig v8: distance-driven 4-phase stride cycles cleanly through walk_a -> idle -> walk_b -> idle for Base & Special Characters', () => {
  assert.equal(STRIDE_STEP_PX, 10.5);
  const sampleDists = [0, 10.5, 21.0, 31.5, 42.0];
  assert.deepEqual(
    sampleDists.map((d) => computeWalkStridePhase(d, true)),
    ['walk_a', 'idle', 'walk_b', 'idle', 'walk_a'],
  );
  assert.equal(computeWalkStridePhase(25, false), 'idle', 'stopped character snaps instantaneously to idle');

  const av = composeAvatar('walk-cycle');
  for (const facing of ['down', 'up', 'right', 'left']) {
    const dir = facing === 'left' ? 'right' : facing;
    assert.deepEqual(
      sampleDists.slice(0, 4).map((d) => selectSpritePose(av, { facing, pose: 'walk', walkDistPx: d }).poseName),
      [`${dir}_walk_a`, `${dir}_idle`, `${dir}_walk_b`, `${dir}_idle`],
    );
    for (const cid of VALID_CHARACTER_IDS) {
      assert.deepEqual(
        sampleDists.slice(0, 4).map((d) => selectSpecialSpritePose(cid, { facing, pose: 'walk', walkDistPx: d }).poseKey),
        [`${dir}_walk_a`, `${dir}_idle`, `${dir}_walk_b`, `${dir}_idle`],
      );
    }
  }

  // Boss calm stride cadence: BOSS_STRIDE_STEP_PX = 44 (5.00 fps / 200ms per phase at 220 px/s!)
  assert.equal(BOSS_STRIDE_STEP_PX, 44);
  const bossDists = [0, 44, 88, 132, 176];
  assert.deepEqual(
    bossDists.map((d) => computeWalkStridePhase(d, true, BOSS_STRIDE_STEP_PX)),
    ['walk_a', 'idle', 'walk_b', 'idle', 'walk_a'],
  );
  const bossAv = composeAvatar('boss:primary', { role: 'boss' });
  try {
    setLocalSkins([{
      id: 'sample_guest',
      label: '原創客座',
      series: 'Custom',
      preview: '/assets/local-skins/custom/special/sample_guest_down_idle.png',
      sprites_base: '/assets/local-skins/custom/special',
      chair_actions_base: '/assets/local-skins/custom/chair_actions',
    }]);
    for (const facing of ['down', 'up', 'right', 'left']) {
      const dir = facing === 'left' ? 'right' : facing;
      // The Default Boss strides on his own sheets (boss_front is his front idle)
      assert.deepEqual(
        bossDists.slice(0, 4).map((d) => selectSpritePose(bossAv, { facing, pose: 'walk', walkDistPx: d, isBoss: true }).poseName),
        [`boss_${dir}_walk_a`, dir === 'down' ? 'boss_front' : `boss_${dir}_idle`, `boss_${dir}_walk_b`, dir === 'down' ? 'boss_front' : `boss_${dir}_idle`],
      );
      assert.deepEqual(
        bossDists.slice(0, 4).map((d) => selectSpecialSpritePose('sample_guest', { facing, pose: 'walk', walkDistPx: d, isBoss: true }).poseKey),
        [`${dir}_walk_a`, `${dir}_idle`, `${dir}_walk_b`, `${dir}_idle`],
      );
    }
  } finally {
    setLocalSkins([]);
  }
});

test('office-rig v8: drawEmptyChairProp draws north, south swivel, south exec & safe stub fallback with soft elliptical shadow', () => {
  const bank = makeMockRigBank();

  const ctxUp = makeRecordingCtx();
  assert.equal(drawEmptyChairProp(ctxUp, 100, 120, { chairFacing: 'up', chairStyle: 'swivel', rigAssets: bank }), true);
  assert.deepEqual(ctxUp.draws.map((d) => d.key), ['furniture/chair_empty_back']);
  assert.ok(ctxUp.ellipses.length >= 1);
  assert.equal(ctxUp.fillRects.length, 0);

  const ctxDown = makeRecordingCtx();
  assert.equal(drawEmptyChairProp(ctxDown, 100, 120, { chairFacing: 'down', chairStyle: 'swivel', rigAssets: bank }), true);
  assert.deepEqual(ctxDown.draws.map((d) => d.key), ['furniture/chair_empty_front']);

  const ctxLeft = makeRecordingCtx();
  assert.equal(drawEmptyChairProp(ctxLeft, 330, 832, { chairFacing: 'left', chairStyle: 'swivel', rigAssets: bank }), true);
  assert.deepEqual(ctxLeft.draws.map((d) => d.key), ['furniture/chair_empty_left']);

  const ctxExec = makeRecordingCtx();
  assert.equal(drawEmptyChairProp(ctxExec, 100, 120, { chairFacing: 'down', chairStyle: 'exec', rigAssets: bank }), true);
  assert.deepEqual(ctxExec.draws.map((d) => d.key), ['furniture/chair_base', 'furniture/exec_backrest']);

  // Minimal stub ctx without save/translate/scale must not throw
  let rects = 0;
  const minCtx = { fillStyle: '', fillRect() { rects += 1; } };
  assert.equal(drawEmptyChairProp(minCtx, 100, 120, { chairFacing: 'down', chairStyle: 'swivel' }), false);
  assert.ok(rects >= 2);
});

test('office-rig hygiene: zero innerHTML, zero external URLs, zero Unicode So emoji, zero bare DOM reads', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/tt/ui/static/office/office-rig.js'), 'utf8');
  assert.ok(!/innerHTML|outerHTML/i.test(src), 'Found innerHTML/outerHTML in office-rig.js');
  assert.ok(!/https?:\/\//i.test(src), 'Found external URL in office-rig.js');
  assert.ok(!/\p{So}/u.test(src), 'Found Unicode So emoji in office-rig.js');
  assert.ok(!/\bwindow\b|\bdocument\b/.test(src), 'Found bare window/document in office-rig.js');
});
