// Node unit tests for the PR-3E office slice: the Default Boss keeps one face standing, walking and seated
// (8 stand / walk sheets, 7 chair-actors with review / stamp / coffee desk actions, 15 recolor zone maps) and the
// Boss desk carries a 3-state day / night inbox tray.
// Run directly: node --test tests/ui/js/test_office_pr3e_boss_art.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import { createCameraState } from '../../../src/tt/ui/static/office/office-camera.js';
import {
  OFFICE_SPRITE_MANIFEST,
  SPRITE_POSE_NAMES,
  VALID_CHARACTER_IDS,
  composeAvatar,
  recolorPosePixels,
  selectSpecialSpritePose,
  selectSpritePose,
  setLocalSkins,
} from '../../../src/tt/ui/static/office/office-avatar.js';
import {
  BOSS_CHAIR_ACTIONS,
  BOSS_CHAIR_ZONE_REFS,
  CHAIR_ACTION_MANIFEST,
  OFFICE_RIG_MANIFEST,
  SEAT_ACTION_FALLBACKS,
  SEAT_EMOTIONS,
  drawRigCharacter,
  evaluateRigPose,
  recolorChairActorPixels,
} from '../../../src/tt/ui/static/office/office-rig.js';
import {
  BOSS_INBOX_RECT,
  BOSS_INBOX_STATES,
  DIORAMA_MASKS,
  OFFICE_ASSET_MANIFEST,
  createOfficeRenderer,
  resolveBossInboxState,
} from '../../../src/tt/ui/static/office/office-render.js';
import { createOfficeSim, createSeededRng } from '../../../src/tt/ui/static/office/office-sim.js';
import { PR3E_ART_FILES as ART_FILES } from './pr3e_art_files.mjs';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');
const VIEW_SRC = readOfficeViewFamily();
const BP = BUILTIN_BLUEPRINTS['software-factory'];
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const WALK_STEMS = [
  'boss_up_idle', 'boss_right_idle', 'boss_down_walk_a', 'boss_down_walk_b',
  'boss_up_walk_a', 'boss_up_walk_b', 'boss_right_walk_a', 'boss_right_walk_b',
];
const SEAT_ACTIONS = ['rock', 'rush', 'think', 'happy', 'coffee', 'review', 'stamp'];

// Minimal decoder for 8-bit, non-interlaced RGBA (colour type 6) and greyscale (colour type 0) PNGs -> RGBA bytes
function decodePng(rel) {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  const colourType = buf[25];
  assert.deepEqual([buf[24], buf[28]], [8, 0], `${rel} must be 8-bit, non-interlaced`);
  assert.ok(colourType === 6 || colourType === 0, `${rel} must be RGBA or greyscale`);
  const bpp = colourType === 6 ? 4 : 1;
  const idat = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off);
    if (buf.toString('latin1', off + 4, off + 8) === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? px[y * stride + i - bpp] : 0;
      const up = y > 0 ? px[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= bpp ? px[(y - 1) * stride + i - bpp] : 0;
      const pa = Math.abs(up - upLeft);
      const pb = Math.abs(left - upLeft);
      const pc = Math.abs(left + up - 2 * upLeft);
      const paeth = pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft);
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter];
      px[y * stride + i] = (raw[y * (stride + 1) + 1 + i] + predictor) & 0xff;
    }
  }
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    if (bpp === 4) {
      rgba.set(px.subarray(i * 4, i * 4 + 4), i * 4);
    } else {
      rgba.set([px[i], px[i], px[i], 255], i * 4);
    }
  }
  return { w, h, rgba };
}

const ZONE_BANDS = { skin: [35, 65], hair: [85, 115], top: [135, 165], pants: [185, 215], shoes: [235, 255] };
const zoneOf = (z) => Object.keys(ZONE_BANDS).find((k) => z >= ZONE_BANDS[k][0] && z <= ZONE_BANDS[k][1]) || 'none';
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// Median RGB of one zone of a recolored sheet (visible pixels only)
function zoneMedianRgb(outRgba, zoneRgba, zone) {
  const ch = [[], [], []];
  for (let i = 0; i < outRgba.length; i += 4) {
    if (outRgba[i + 3] < 10 || zoneOf(zoneRgba[i]) !== zone) continue;
    for (let c = 0; c < 3; c += 1) ch[c].push(outRgba[i + c]);
  }
  return ch.map(median);
}

function createTrackingCtx() {
  const calls = { drawImage: [] };
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '10px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    calls,
    save() {},
    restore() {},
    translate() {},
    scale() {},
    rotate() {},
    fillRect() {},
    strokeRect() {},
    fillText() {},
    drawImage(img, ...args) {
      const [x, y, w, h] = args.length >= 8 ? args.slice(4, 8) : args;
      calls.drawImage.push({ name: img?.name || 'unknown', x, y, w, h });
    },
    measureText(text) { return { width: String(text).length * 7 }; },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc() {},
    ellipse() {},
    rect() {},
    clip() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    createRadialGradient() { return { addColorStop() {} }; },
  };
}

function makeMockAssets() {
  const out = { diorama: {}, props: {} };
  for (const key of Object.keys(OFFICE_ASSET_MANIFEST.props)) {
    out.props[key] = { complete: true, naturalWidth: 184, naturalHeight: 100, name: `prop:${key}` };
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

function makeMockRigBank(omit = []) {
  const bank = Object.create(null);
  for (const key of Object.keys(OFFICE_RIG_MANIFEST)) {
    if (omit.includes(key)) continue;
    bank[key] = { key, name: `rig:${key}`, complete: true, naturalWidth: 66, naturalHeight: 126, width: 66, height: 126 };
  }
  return bank;
}

// Which chair-actor sheet one seated draw paints
function seatedStem(avatar, opts, bank = makeMockRigBank()) {
  const ctx = createTrackingCtx();
  const trace = {};
  const drawn = drawRigCharacter(ctx, 902, 356, avatar, {
    facing: 'down', pose: 'boss_desk', inChair: true, rigAssets: bank, drawTrace: trace, ...opts,
  });
  assert.equal(drawn, true);
  assert.equal(ctx.calls.drawImage.length, 1, 'a chair-actor is one cohesive sprite');
  assert.equal(ctx.calls.drawImage[0].name, `rig:chair_actions/${trace.stem}`, 'the trace names the sheet that was drawn');
  assert.equal(trace.layer, 'chair');
  return trace.stem;
}

const identityCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
const defaultBoss = (overrides = {}) => composeAvatar('boss:primary', { role: 'boss', overrides });

test('PR-3E art: all 36 delivered PNGs sit at their target paths, byte-identical to the delivery, at native size', () => {
  assert.equal(ART_FILES.length, 36);
  assert.equal(new Set(ART_FILES.map(([rel]) => rel)).size, 36);
  for (const [rel, w, h, sha] of ART_FILES) {
    const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
    assert.equal(buf.subarray(0, 8).equals(PNG_SIG), true, `${rel} must have a valid PNG header`);
    assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [w, h], `${rel} must be ${w}x${h}`);
    assert.equal(createHash('sha256').update(buf).digest('hex'), sha, `${rel} pixels must be untouched`);
  }
  assert.equal(ART_FILES.filter(([rel]) => rel.endsWith('_z.png')).length, 15, '8 stand / walk + 7 seated zone maps');
});

test('PR-3E art: every sheet is wired into a loader next to its zone map, feet on the bottom row', () => {
  // Stand / walk: each stem loads its base + _z pair, same canvas, 136 tall like boss_front, no gap under the feet
  for (const stem of WALK_STEMS) {
    assert.ok(SPRITE_POSE_NAMES.includes(stem), `${stem} must be a registered pose`);
    assert.deepEqual({ ...OFFICE_SPRITE_MANIFEST[stem] }, {
      base: `/assets/office/sprites/${stem}.png`,
      zone: `/assets/office/sprites/${stem}_z.png`,
    });
  }
  for (const stem of ['boss_front', ...WALK_STEMS]) {
    const base = decodePng(`sprites/${stem}.png`);
    const zone = decodePng(`sprites/${stem}_z.png`);
    assert.deepEqual([zone.w, zone.h], [base.w, base.h], `${stem} zone map must match its sheet`);
    assert.equal(base.h, 136);
    let feet = 0;
    for (let x = 0; x < base.w; x += 1) feet += base.rgba[((base.h - 1) * base.w + x) * 4 + 3] > 0 ? 1 : 0;
    assert.ok(feet > 0, `${stem} must touch its bottom row (0px bottom margin)`);
  }

  // Seated: 7 actions x (sheet + zone map) in the rig loader, 126 tall like the staff chair-actors
  assert.deepEqual([...BOSS_CHAIR_ACTIONS], SEAT_ACTIONS);
  for (const action of SEAT_ACTIONS) {
    const stem = `boss_${action}_down`;
    assert.equal(CHAIR_ACTION_MANIFEST[`chair_actions/${stem}`], `/assets/office/sprites/chair_actions/${stem}.png`);
    assert.equal(CHAIR_ACTION_MANIFEST[`chair_actions/${stem}_z`], `/assets/office/sprites/chair_actions/${stem}_z.png`);
    const base = decodePng(`sprites/chair_actions/${stem}.png`);
    const zone = decodePng(`sprites/chair_actions/${stem}_z.png`);
    assert.deepEqual([zone.w, zone.h], [base.w, base.h], `${stem} zone map must match its sheet`);
    assert.equal(base.h, 126);
  }
  // The staff emotion list still drives the base / special-character sheets: the Boss actions are not in it
  assert.deepEqual([...SEAT_EMOTIONS], ['rush', 'think', 'frustrated', 'happy', 'rock']);
  assert.equal(Object.keys(OFFICE_RIG_MANIFEST).filter((k) => /review|stamp|coffee/.test(k)).length, 6);

  // Inbox: 3 states x day / night in the prop loader
  assert.deepEqual([...BOSS_INBOX_STATES], ['empty', 'docs', 'alert']);
  for (const state of BOSS_INBOX_STATES) {
    for (const theme of ['day', 'night']) {
      const key = `boss_inbox_${state}_${theme}`;
      assert.equal(OFFICE_ASSET_MANIFEST.props[key], `/assets/office/props/${key}.png`);
    }
  }
});

test('PR-3E stand / walk: the Default Boss picks a boss_* sheet in all four directions, moving or still', () => {
  const boss = defaultBoss();
  const pick = (facing, pose, extra = {}) => selectSpritePose(boss, { facing, pose, ...extra });
  const walkCycle = (av, facing, extra = {}) => [0, 1, 2, 3].map((step) => selectSpritePose(av, { facing, pose: 'walk', step, ...extra }));

  // Still: boss_front is the front idle; up and right have their own sheets; left mirrors right
  assert.deepEqual(pick('down', 'idle'), { poseName: 'boss_front', flipX: false, spriteScale: 0.735 });
  assert.deepEqual(pick('up', 'idle'), { poseName: 'boss_up_idle', fallbackPoseName: 'up_idle', flipX: false, spriteScale: 0.735 });
  assert.deepEqual(pick('right', 'idle'), { poseName: 'boss_right_idle', fallbackPoseName: 'right_idle', flipX: false, spriteScale: 0.735 });
  assert.deepEqual(pick('left', 'idle'), { poseName: 'boss_right_idle', fallbackPoseName: 'right_idle', flipX: true, spriteScale: 0.735 });

  // Walking: walk_a -> idle -> walk_b -> idle, every frame his own, each naming the staff sheet it replaced
  for (const [facing, dir, flipX] of [['down', 'down', false], ['up', 'up', false], ['right', 'right', false], ['left', 'right', true]]) {
    const idle = dir === 'down' ? 'boss_front' : `boss_${dir}_idle`;
    const cycle = walkCycle(boss, facing);
    assert.deepEqual(cycle.map((s) => s.poseName), [`boss_${dir}_walk_a`, idle, `boss_${dir}_walk_b`, idle], `${facing} walk cycle`);
    assert.deepEqual(cycle.map((s) => s.flipX), dir === 'down' ? [false, false, false, false] : [flipX, flipX, flipX, flipX]);
    assert.deepEqual(
      cycle.map((s) => s.fallbackPoseName),
      [`${dir}_walk_a`, dir === 'down' ? undefined : `${dir}_idle`, `${dir}_walk_b`, dir === 'down' ? undefined : `${dir}_idle`],
    );
    assert.ok(cycle.every((s) => s.spriteScale === 0.735), 'same scale as boss_front: no size jump between frames');
    // Other standing activities face the same way on the same sheets
    for (const pose of ['celebrate', 'watercooler', 'alert']) assert.equal(pick(facing, pose).poseName, idle);
  }
  // Distance-driven stride (what the renderer sends for the Boss: 44px per phase) lands on the same sheets
  assert.deepEqual(
    [0, 44, 88, 132].map((walkDistPx) => pick('up', 'walk', { walkDistPx, isBoss: true }).poseName),
    ['boss_up_walk_a', 'boss_up_idle', 'boss_up_walk_b', 'boss_up_idle'],
  );

  // No generic staff sheet is ever chosen for him, whatever hair / top style the customizer holds
  const staffSheets = new Set(['down_idle', 'down_walk_a', 'down_walk_b', 'up_idle', 'up_walk_a', 'up_walk_b', 'right_idle', 'right_walk_a', 'right_walk_b']);
  for (const hairStyle of ['part', 'wavy', 'bob', 'ponytail', 'curly', 'bun']) {
    for (const topStyle of ['blazer', 'hoodie', 'lab_coat']) {
      const styled = defaultBoss({ hairStyle, topStyle });
      for (const facing of ['down', 'up', 'left', 'right']) {
        const names = [selectSpritePose(styled, { facing, pose: 'idle' }), ...walkCycle(styled, facing)].map((s) => s.poseName);
        assert.ok(names.every((n) => n.startsWith('boss_') && !staffSheets.has(n)), `${hairStyle}/${topStyle} ${facing}: ${names}`);
      }
    }
  }
  // isBoss can also come from the caller (the renderer passes it), with the same result
  assert.equal(selectSpritePose(composeAvatar('x'), { facing: 'up', pose: 'walk', step: 0, isBoss: true }).poseName, 'boss_up_walk_a');
});

test('PR-3E stand / walk: staff, special characters and seated / lounge poses keep their own sheets', () => {
  // Staff in a blazer still borrow boss_front for the front idle only, and walk on the staff sheets
  const suit = composeAvatar('staff:suit', { role: 'dev', overrides: { topStyle: 'blazer', hairStyle: 'short' } });
  assert.equal(selectSpritePose(suit, { facing: 'down', pose: 'idle' }).poseName, 'boss_front');
  assert.deepEqual(
    [0, 1, 2, 3].map((step) => selectSpritePose(suit, { facing: 'right', pose: 'walk', step }).poseName),
    ['right_walk_a', 'right_idle', 'right_walk_b', 'right_idle'],
  );
  assert.equal(selectSpritePose(suit, { facing: 'up', pose: 'idle' }).fallbackPoseName, undefined);
  const courier = composeAvatar('courier:1', { role: 'courier' });
  assert.equal(selectSpritePose(courier, { facing: 'up', pose: 'idle', carrying: true }).poseName, 'courier_up');

  // A special character as Boss never takes the Default Boss sheets, on either selector
  for (const cid of VALID_CHARACTER_IDS) {
    const special = composeAvatar('boss:primary', { role: 'boss', characterId: cid });
    for (const facing of ['down', 'up', 'left', 'right']) {
      const dir = facing === 'left' ? 'right' : facing;
      for (const step of [0, 1, 2, 3]) {
        const suffix = ['walk_a', 'idle', 'walk_b', 'idle'][step];
        assert.equal(selectSpecialSpritePose(cid, { facing, pose: 'walk', step }).poseKey, `${dir}_${suffix}`);
        assert.equal(selectSpritePose(special, { facing, pose: 'walk', step }).poseName.startsWith('boss_'), false);
      }
      assert.equal(selectSpritePose(special, { facing, pose: 'idle' }).fallbackPoseName, undefined);
    }
  }

  // The Default Boss off his feet: desk and lounge poses are untouched by the stand / walk mapping
  const boss = defaultBoss();
  assert.equal(selectSpritePose(boss, { facing: 'down', pose: 'boss_desk' }).poseName, 'work_down');
  assert.equal(selectSpritePose(boss, { facing: 'left', pose: 'coffee' }).poseName, 'coffee_left');
  assert.equal(selectSpritePose(boss, { facing: 'down', pose: 'nap' }).poseName, 'nap_sleep');
});

test('PR-3E recolor: custom colors go through the zone maps and never touch glasses, shirt, tie or chair', () => {
  const custom = { skinTone: '#e5b085', hairColor: '#8c3128', topColor: '#243047', pantsColor: '#222b3b', shoeColor: '#22201e' };
  const sheets = [
    ...['boss_front', ...WALK_STEMS].map((stem) => [`sprites/${stem}`, recolorPosePixels]),
    ...SEAT_ACTIONS.map((a) => [`sprites/chair_actions/boss_${a}_down`, (b, z, av) => recolorChairActorPixels(b, z, av, BOSS_CHAIR_ZONE_REFS)]),
  ];
  for (const [rel, recolor] of sheets) {
    const base = decodePng(`${rel}.png`);
    const zone = decodePng(`${rel}_z.png`);
    const out = recolor(base.rgba, zone.rgba, custom);
    const zones = { none: 0, skin: 0, hair: 0, top: 0, pants: 0, shoes: 0 };
    let untouchedBroken = 0;
    let recolored = 0;
    for (let i = 0; i < out.length; i += 4) {
      if (base.rgba[i + 3] < 10) continue;
      const z = zoneOf(zone.rgba[i]);
      zones[z] += 1;
      const same = out[i] === base.rgba[i] && out[i + 1] === base.rgba[i + 1] && out[i + 2] === base.rgba[i + 2];
      if (z === 'none' && !same) untouchedBroken += 1;
      if (z !== 'none' && !same) recolored += 1;
      assert.equal(out[i + 3], base.rgba[i + 3], `${rel}: alpha must be kept`);
    }
    assert.equal(untouchedBroken, 0, `${rel}: zone 0 (ink, glasses, eyes, shirt, tie, chair, props) must stay untouched`);
    for (const z of ['skin', 'hair', 'top', 'pants', 'shoes']) assert.ok(zones[z] > 0, `${rel}: has a ${z} zone`);
    assert.ok(zones.none > 400, `${rel}: keeps a real untouched area (${zones.none}px)`);
    const zoned = zones.skin + zones.hair + zones.top + zones.pants + zones.shoes;
    assert.ok(recolored / zoned > 0.97, `${rel}: the five zones take the custom colors (${recolored}/${zoned})`);
  }
});

test('PR-3E recolor: seated hair matches the standing Boss with the 186 reference, and would not with the staff 140', () => {
  assert.equal(BOSS_CHAIR_ZONE_REFS.hair.refLum, 186);
  assert.deepEqual(
    ['skin', 'top', 'pants', 'shoes'].map((z) => BOSS_CHAIR_ZONE_REFS[z].refLum),
    [220, 218, 118, 114],
    'only the hair reference differs from the staff chair-actors',
  );
  // Synthetic: a hair pixel at luminance 186 comes out exactly as the picked color with the Boss reference
  const basePx = new Uint8ClampedArray([186, 186, 186, 255]);
  const zonePx = new Uint8ClampedArray([100, 100, 100, 255]);
  const av = { hairColor: '#a86d38' };
  assert.deepEqual([...recolorChairActorPixels(basePx, zonePx, av, BOSS_CHAIR_ZONE_REFS)], [0xa8, 0x6d, 0x38, 255]);
  assert.notDeepEqual([...recolorChairActorPixels(basePx, zonePx, av)], [0xa8, 0x6d, 0x38, 255], 'the staff reference would bleach it');

  // Real art: recolor the standing sheet and every seated sheet with the same avatar and compare the hair
  const dist = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  const front = { base: decodePng('sprites/boss_front.png'), zone: decodePng('sprites/boss_front_z.png') };
  for (const hairColor of ['#1e1b18', '#a86d38', '#d6a656', '#8c3128']) {
    const avatar = { skinTone: '#f4c7a1', hairColor, topColor: '#5b21b6', pantsColor: '#1e1b4b', shoeColor: '#451a03' };
    const standing = zoneMedianRgb(recolorPosePixels(front.base.rgba, front.zone.rgba, avatar), front.zone.rgba, 'hair');
    let worstBoss = 0;
    let worstStaff = 0;
    for (const action of SEAT_ACTIONS) {
      const base = decodePng(`sprites/chair_actions/boss_${action}_down.png`);
      const zone = decodePng(`sprites/chair_actions/boss_${action}_down_z.png`);
      const seated = zoneMedianRgb(recolorChairActorPixels(base.rgba, zone.rgba, avatar, BOSS_CHAIR_ZONE_REFS), zone.rgba, 'hair');
      const seatedStaffRef = zoneMedianRgb(recolorChairActorPixels(base.rgba, zone.rgba, avatar), zone.rgba, 'hair');
      worstBoss = Math.max(worstBoss, dist(standing, seated));
      worstStaff = Math.max(worstStaff, dist(standing, seatedStaffRef));
    }
    assert.ok(worstBoss <= 26, `${hairColor}: seated hair within 26/255 of standing on every sheet (worst ${worstBoss})`);
    assert.ok(worstStaff > worstBoss, `${hairColor}: the 140 reference is further off (${worstStaff} vs ${worstBoss})`);
  }
});

test('PR-3E seated: the Default Boss draws his own sheet for all 7 desk actions', () => {
  const boss = defaultBoss();
  for (const action of SEAT_ACTIONS) {
    assert.equal(seatedStem(boss, { isBoss: true, emotion: action }), `boss_${action}_down`);
  }
  // The staff-only frustrated state has no Boss art: he thinks rather than turn into the staff sprite
  assert.equal(seatedStem(boss, { isBoss: true, emotion: 'frustrated' }), 'boss_think_down');
  // Unknown input lands on the default typing rush, still his own sheet
  assert.equal(seatedStem(boss, { isBoss: true, emotion: 'nope' }), 'boss_rush_down');
  // Customized hair / top style is still the same person in the chair
  assert.equal(seatedStem(defaultBoss({ hairStyle: 'ponytail', topStyle: 'hoodie' }), { isBoss: true, emotion: 'review' }), 'boss_review_down');
});

test('PR-3E seated: staff and special characters fall back gracefully (review -> think, stamp -> happy, coffee -> rock)', () => {
  assert.deepEqual({ ...SEAT_ACTION_FALLBACKS }, { review: 'think', stamp: 'happy', coffee: 'rock' });
  const fallbacks = Object.entries(SEAT_ACTION_FALLBACKS);

  // A special character in the Boss chair keeps their own sheets
  for (const cid of VALID_CHARACTER_IDS) {
    const special = composeAvatar('boss:primary', { role: 'boss', characterId: cid });
    for (const [action, staff] of fallbacks) {
      assert.equal(seatedStem(special, { isBoss: true, emotion: action }), `${cid}_${staff}_down`);
    }
    for (const emotion of SEAT_EMOTIONS) {
      assert.equal(seatedStem(special, { isBoss: true, emotion }), `${cid}_${emotion}_down`);
    }
  }

  // Staff never take the Boss sheets, even for a Boss-only action or in a blazer
  const dev = composeAvatar('dev:1', { role: 'dev', overrides: { topStyle: 'blazer' } });
  for (const [action, staff] of fallbacks) {
    assert.equal(seatedStem(dev, { emotion: action }), `base_${staff}_down`);
    assert.equal(seatedStem(dev, { emotion: action, facing: 'up' }), `base_${staff}_up`);
  }
  for (const emotion of SEAT_EMOTIONS) assert.equal(seatedStem(dev, { emotion }), `base_${emotion}_down`);

  // The Boss art is front-facing only: any other direction uses the staff sheets with the same fallbacks
  const boss = defaultBoss();
  assert.equal(seatedStem(boss, { isBoss: true, emotion: 'review', facing: 'up' }), 'base_think_up');
  assert.equal(seatedStem(boss, { isBoss: true, emotion: 'stamp', facing: 'left' }), 'base_work_left');

  // A Boss sheet that failed to load: the previous staff sheet takes over, nothing throws
  for (const [action, staff] of fallbacks) {
    const bank = makeMockRigBank([`chair_actions/boss_${action}_down`]);
    assert.equal(seatedStem(boss, { isBoss: true, emotion: action }, bank), `base_${staff}_down`);
  }
  assert.equal(seatedStem(boss, { isBoss: true, emotion: 'rock' }, makeMockRigBank(['chair_actions/boss_rock_down'])), 'base_rock_down');

  // Headless (no images at all): the rig steps aside for the vector fallback as before
  assert.equal(drawRigCharacter(createTrackingCtx(), 902, 356, boss, { pose: 'boss_desk', inChair: true, isBoss: true, emotion: 'review' }), false);
});

test('PR-3E seated: review, stamp and coffee have their own whole-unit motion, and a fallback moves like what it shows', () => {
  const at = (emotion, timeSec) => evaluateRigPose({ pose: 'boss_desk', emotion, timeSec, inChair: true });
  // review: only a slow breath, nothing overhead
  const review = [0, 0.4, 0.9, 1.7].map((t) => at('review', t));
  assert.ok(review.every((r) => r.emotion === 'review' && r.comicFx === null && r.dx === 0 && r.dy === 0 && r.rotRad === 0));
  assert.ok(review.some((r) => r.scaleY !== 1) && review.every((r) => Math.abs(r.scaleY - 1) <= 0.008));
  // stamp: downward presses (never lifts off the chair) with the approval sparkle
  const stamp = Array.from({ length: 20 }, (_, i) => at('stamp', i * 0.04));
  assert.ok(stamp.every((s) => s.emotion === 'stamp' && s.comicFx === 'happy' && s.dy >= 0 && s.dy <= 1.6 && s.rotRad === 0));
  assert.ok(Math.max(...stamp.map((s) => s.dy)) > 1.2, 'a visible press inside the 0.8s burst');
  // coffee: a gentler sway than rocking
  const coffee = Array.from({ length: 40 }, (_, i) => at('coffee', i * 0.1));
  assert.ok(coffee.every((c) => c.emotion === 'coffee' && c.comicFx === null && Math.abs(c.rotRad) <= 0.04));
  assert.ok(Math.max(...coffee.map((c) => Math.abs(c.rotRad))) > 0.03);
  assert.ok(Math.max(...Array.from({ length: 40 }, (_, i) => Math.abs(at('rock', i * 0.1).rotRad))) > 0.08);
  // Unknown input still lands on rush
  assert.equal(at('nope', 0).emotion, 'rush');

  // A local custom skin showing the think sheet for review gets the think motion and its thought dots, not the review breath
  try {
    setLocalSkins([{
      id: 'sample_guest',
      label: '測試角色',
      series: 'Custom',
      preview: '/assets/local-skins/custom/special/sample_guest_down_idle.png',
      sprites_base: '/assets/local-skins/custom/special',
      chair_actions_base: '/assets/local-skins/custom/chair_actions',
    }]);
    const special = composeAvatar('boss:primary', { role: 'boss', characterId: 'sample_guest' });
    const record = [];
    const ctx = { ...createTrackingCtx(), arc() { record.push('arc'); } };
    const bank = {
      ...makeMockRigBank(),
      'chair_actions/sample_guest_think_down': {
        key: 'chair_actions/sample_guest_think_down', name: 'rig:chair_actions/sample_guest_think_down',
        complete: true, naturalWidth: 66, naturalHeight: 126, width: 66, height: 126,
      },
    };
    drawRigCharacter(ctx, 902, 356, special, { pose: 'boss_desk', inChair: true, isBoss: true, emotion: 'review', rigAssets: bank, timeSec: 1 });
    assert.equal(record.length, 3, 'the three think dots are drawn for the fallback sheet');
    const bossCtx = { ...createTrackingCtx(), arc() { record.push('boss-arc'); } };
    drawRigCharacter(bossCtx, 902, 356, defaultBoss(), { pose: 'boss_desk', inChair: true, isBoss: true, emotion: 'review', rigAssets: bank, timeSec: 1 });
    assert.equal(record.includes('boss-arc'), false, 'the Boss review sheet has no overhead dots');
  } finally {
    setLocalSkins([]);
  }
});

test('PR-3E inbox: alert while a decision waits, documents while any work is open, otherwise empty', () => {
  const state = (sceneStats) => resolveBossInboxState(null, null, { sceneStats });
  assert.equal(state({ active: 0, queued: 0, blocked: 0, review: 0, pending: 0 }), 'empty');
  assert.equal(state({ active: 2, queued: 0, blocked: 0, review: 0, pending: 0 }), 'docs');
  assert.equal(state({ active: 0, queued: 0, blocked: 0, review: 1, pending: 0 }), 'docs');
  assert.equal(state({ active: 0, queued: 3, blocked: 0, review: 0, pending: 0 }), 'docs');
  assert.equal(state({ active: 0, queued: 0, blocked: 1, review: 0, pending: 0 }), 'docs');
  assert.equal(state({ active: 0, queued: 0, blocked: 0, review: 0, pending: 1 }), 'alert');
  assert.equal(state({ active: 4, queued: 2, blocked: 1, review: 3, pending: 2 }), 'alert', 'a waiting decision wins over everything');
  assert.equal(state({ active: -3, queued: 'x', blocked: null, review: NaN, pending: 0 }), 'empty', 'junk counts are not work');
  assert.equal(resolveBossInboxState(null, null, null), 'empty');
  assert.equal(resolveBossInboxState(null, null, { pendingDecisions: 2 }), 'alert', 'no summary yet: the pending count alone lights it');

  // Without a dashboard summary the floor on screen is counted, like the War Room display does
  const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(7) });
  sim.syncWorldData({ blueprint: BP, projects: ['alpha'], tasks: [], senseData: null });
  assert.equal(resolveBossInboxState(sim.state.floorplan, sim.state, {}), 'empty');
  sim.syncWorldData({
    blueprint: BP, projects: ['alpha'], senseData: null,
    tasks: [{ id: 'T1', project: 'alpha', title: 'Build', state: 'running', stage: 'dev', priority: 1 }],
  });
  assert.equal(resolveBossInboxState(sim.state.floorplan, sim.state, {}), 'docs');

  // The view hands the review count over with the other summary numbers
  assert.match(VIEW_SRC, /review: Number\(summary\.review\) \|\| 0,/);
});

test('PR-3E inbox: drawn 1:1 at (948, 389) right after the Boss desk and before the suite glass, per state and lighting', () => {
  assert.deepEqual({ ...BOSS_INBOX_RECT }, { x: 948, y: 389, w: 40, h: 28 });
  const desk = DIORAMA_MASKS.find((m) => m.id === 'v2_boss_desk');
  const glass = DIORAMA_MASKS.find((m) => m.id === 'v2_top_glass');
  assert.deepEqual([desk.sortY, glass.sortY], [474, 574]);
  // On the desk top, right of the glass doorway frame (x 938..945), inside the desk mask
  assert.ok(BOSS_INBOX_RECT.x > 945 && BOSS_INBOX_RECT.x + BOSS_INBOX_RECT.w <= desk.x + desk.w);
  assert.ok(BOSS_INBOX_RECT.y >= desk.y && BOSS_INBOX_RECT.y + BOSS_INBOX_RECT.h <= desk.y + desk.h);

  const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(11) });
  sim.syncWorldData({ blueprint: BP, projects: ['alpha'], tasks: [], senseData: null });
  const renderer = createOfficeRenderer({ assets: makeMockAssets(), rigAssets: makeMockRigBank() });
  const statsFor = {
    empty: { active: 0, queued: 0, blocked: 0, review: 0, pending: 0 },
    docs: { active: 1, queued: 0, blocked: 0, review: 2, pending: 0 },
    alert: { active: 1, queued: 0, blocked: 0, review: 2, pending: 3 },
  };
  const rects = [];
  for (const [theme, suffix] of [['dark', 'night'], ['light', 'day']]) {
    for (const state of BOSS_INBOX_STATES) {
      const ctx = createTrackingCtx();
      renderer.renderWorld(ctx, 2240, 1472, sim.state, identityCam(), { theme, sceneStats: statsFor[state] });
      const drawn = ctx.calls.drawImage;
      const trays = drawn.filter((d) => d.name.startsWith('prop:boss_inbox_'));
      assert.deepEqual(trays.map((d) => d.name), [`prop:boss_inbox_${state}_${suffix}`], `${state} / ${suffix}: exactly one tray`);
      rects.push([trays[0].x, trays[0].y, trays[0].w, trays[0].h]);
      const order = (name) => drawn.findIndex((d) => d.name === name);
      assert.equal(order(`prop:boss_inbox_${state}_${suffix}`), order(`mask:v2_boss_desk:${suffix}`) + 1, 'the tray is the very next thing after the desk');
      assert.ok(order(`prop:boss_inbox_${state}_${suffix}`) < order(`mask:v2_top_glass:${suffix}`), 'the suite glass still covers the tray');
      assert.deepEqual(renderer.getFrameTelemetry().bossInbox, {
        state, theme: suffix, key: `boss_inbox_${state}_${suffix}`, x: 948, y: 389, w: 40, h: 28, drawn: true,
      });
    }
  }
  // Zero displacement: all six draws land on the same native-size rect
  assert.deepEqual([...new Set(rects.map(String))], ['948,389,40,28']);

  // A walker in front of the desk (y just past 474) is painted over the tray, never under it
  const walker = { id: 'ag_front', x: 968, y: 480, facing: 'down', pose: 'sit_type', inChair: true, seatEmotion: 'rock', avatar: composeAvatar('ag_front') };
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 2240, 1472, { ...sim.state, agents: [walker] }, identityCam(), { theme: 'dark', sceneStats: statsFor.alert });
  const names = ctx.calls.drawImage.map((d) => d.name);
  assert.ok(names.indexOf('prop:boss_inbox_alert_night') < names.indexOf('rig:chair_actions/base_rock_down'));

  // No art loaded: nothing is drawn for the tray (no placeholder box), and the frame says so
  const bare = createOfficeRenderer({ assets: { diorama: {}, props: {} } });
  const bareCtx = createTrackingCtx();
  bare.renderWorld(bareCtx, 2240, 1472, sim.state, identityCam(), { theme: 'dark', sceneStats: statsFor.alert });
  assert.equal(bareCtx.calls.drawImage.some((d) => d.name.startsWith('prop:boss_inbox_')), false);
  assert.equal(bare.getFrameTelemetry().bossInbox.drawn, false);
});

test('PR-3E inbox art: all six trays share one footprint, so a state or lighting swap moves nothing', () => {
  const solid = (rel) => {
    const png = decodePng(rel);
    assert.deepEqual([png.w, png.h], [40, 28]);
    const mask = [];
    for (let i = 0; i < png.w * png.h; i += 1) mask.push(png.rgba[i * 4 + 3] >= 128 ? 1 : 0);
    const xs = [];
    const ys = [];
    mask.forEach((on, i) => { if (on) { xs.push(i % png.w); ys.push(Math.floor(i / png.w)); } });
    return { mask, bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], png };
  };
  const ref = solid('props/boss_inbox_empty_day.png');
  for (const state of BOSS_INBOX_STATES) {
    for (const theme of ['day', 'night']) {
      const tray = solid(`props/boss_inbox_${state}_${theme}.png`);
      assert.deepEqual(tray.bbox, ref.bbox, `${state}/${theme}: same solid bounding box`);
      const diff = tray.mask.reduce((n, on, i) => n + (on !== ref.mask[i] ? 1 : 0), 0);
      // Only the alert beacon adds a few pixels of silhouette, on the right half of the rim
      assert.ok(state === 'alert' ? diff <= 16 : diff === 0, `${state}/${theme}: silhouette differs by ${diff}px`);
    }
  }
  // The alert tray is the only one carrying brick red
  const redPixels = (rel) => {
    const { rgba } = decodePng(rel);
    let n = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] >= 128 && rgba[i] >= 140 && rgba[i + 1] <= 90 && rgba[i + 2] <= 90 && rgba[i] - rgba[i + 1] >= 60) n += 1;
    }
    return n;
  };
  for (const theme of ['day', 'night']) {
    assert.ok(redPixels(`props/boss_inbox_alert_${theme}.png`) >= 8, `${theme}: the alert beacon is visibly red`);
    assert.equal(redPixels(`props/boss_inbox_docs_${theme}.png`), 0);
    assert.equal(redPixels(`props/boss_inbox_empty_${theme}.png`), 0);
  }
});

test('PR-3E frame telemetry: reports the chair-actor sheet the seated Boss really drew, per desk state', () => {
  const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(23) });
  sim.syncWorldData({ blueprint: BP, projects: ['alpha'], tasks: [], senseData: null });
  assert.equal(sim.state.boss.inChair, true);
  const renderer = createOfficeRenderer({ assets: makeMockAssets(), rigAssets: makeMockRigBank() });
  const frameStem = () => {
    const ctx = createTrackingCtx();
    renderer.renderWorld(ctx, 2240, 1472, sim.state, identityCam(), { theme: 'dark' });
    const sprite = renderer.getFrameTelemetry().bossSprite;
    assert.ok(ctx.calls.drawImage.some((d) => d.name === `rig:chair_actions/${sprite.stem}`));
    return sprite;
  };
  assert.deepEqual(frameStem(), { layer: 'chair', stem: 'boss_rock_down', flipX: false });
  sim.setBossDeskState({ hudOpen: true, pendingDecisions: 0 });
  assert.equal(frameStem().stem, 'boss_review_down');
  sim.celebrateBossSuccess();
  assert.equal(frameStem().stem, 'boss_stamp_down');
  sim.setBossDeskState({ hudOpen: false, pendingDecisions: 2 });
  for (let i = 0; i < 40; i += 1) sim.step(25);
  assert.equal(frameStem().stem, 'boss_think_down');

  // A local custom skin in the same seat and state shows its own sheet, and gracefully falls back when uninstalled
  try {
    setLocalSkins([{
      id: 'sample_guest',
      label: '測試角色',
      series: 'Custom',
      preview: '/assets/local-skins/custom/special/sample_guest_down_idle.png',
      sprites_base: '/assets/local-skins/custom/special',
      chair_actions_base: '/assets/local-skins/custom/chair_actions',
    }]);
    const localBank = {
      ...makeMockRigBank(),
      'chair_actions/sample_guest_think_down': {
        key: 'chair_actions/sample_guest_think_down', name: 'rig:chair_actions/sample_guest_think_down',
        complete: true, naturalWidth: 66, naturalHeight: 126, width: 66, height: 126,
      },
      'chair_actions/sample_guest_happy_down': {
        key: 'chair_actions/sample_guest_happy_down', name: 'rig:chair_actions/sample_guest_happy_down',
        complete: true, naturalWidth: 66, naturalHeight: 126, width: 66, height: 126,
      },
    };
    const localRenderer = createOfficeRenderer({ assets: makeMockAssets(), rigAssets: localBank });
    const localFrameStem = () => {
      const ctx = createTrackingCtx();
      localRenderer.renderWorld(ctx, 2240, 1472, sim.state, identityCam(), { theme: 'dark' });
      const sprite = localRenderer.getFrameTelemetry().bossSprite;
      assert.ok(ctx.calls.drawImage.some((d) => d.name === `rig:chair_actions/${sprite.stem}`));
      return sprite;
    };
    sim.setBossAvatar({ characterId: 'sample_guest' });
    sim.setBossDeskState({ hudOpen: true, pendingDecisions: 0 });
    assert.equal(localFrameStem().stem, 'sample_guest_think_down');
    sim.celebrateBossSuccess();
    assert.equal(localFrameStem().stem, 'sample_guest_happy_down');
  } finally {
    setLocalSkins([]);
  }
});
