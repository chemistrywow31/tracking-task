// Node unit tests for nine more special characters: Hunter x Hunter (gon / killua / hisoka / chrollo), Attack on
// Titan (eren / mikasa / levi) and Jujutsu Kaisen (gojo / yuji).
// Run directly: node --test tests/ui/js/test_office_hxh_aot_jjk_cast.mjs
//
//   A. roster: ids, labels, picker previews, swatches, rig skins, and the same id order on the server
//   B. art: 24 sheets per character at the unified sizes, pinned to the delivered bytes
//   C. sheet selection: every pose and facing picks a bundled sheet of the same character
//   D. drawing: standing, walking, lounge poses and all 11 chair actions paint one sheet of the right size
//   E. office floor: cast onto nine staff seats and onto the Boss, they sit, walk axis-aligned legs and rest in the
//      lounge on their own sheets, frame after frame, without one frame failing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');
const OFFICE_PY_SRC = readFileSync(resolve(HERE, '../../../src/tt/ui/office.py'), 'utf8');

const pngSize = (rel) => {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  assert.equal(buf.subarray(0, 8).toString('latin1'), '\x89PNG\r\n\x1a\n', `${rel} is a PNG`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
};

// The office loads every image through `new Image()`. This stand-in is ready at once, at the size of the real file,
// so the draw code below works with the true sheet dimensions.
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

const BP = BUILTIN_BLUEPRINTS['software-factory'];
const CAST = ['gon', 'killua', 'hisoka', 'chrollo', 'eren', 'mikasa', 'levi', 'gojo', 'yuji'];
const ROSTER = [
  ['gon', '小傑', 'Hunter×Hunter', 'Gon Freecss'],
  ['killua', '奇犽', 'Hunter×Hunter', 'Killua Zoldyck'],
  ['hisoka', '西索', 'Hunter×Hunter', 'Hisoka Morow'],
  ['chrollo', '庫洛洛', 'Hunter×Hunter', '幻影旅團團長'],
  ['eren', '艾連', 'Attack on Titan', 'Eren Yeager'],
  ['mikasa', '米卡莎', 'Attack on Titan', 'Mikasa Ackerman'],
  ['levi', '里維', 'Attack on Titan', '兵長'],
  ['gojo', '五條悟', 'Jujutsu Kaisen', 'Gojo Satoru'],
  ['yuji', '虎杖悠仁', 'Jujutsu Kaisen', 'Yuji Itadori'],
];
const CHAIR_POSES = [
  ...SEAT_EMOTIONS.flatMap((emotion) => ['down', 'up'].map((dir) => `${emotion}_${dir}`)),
  'work_left',
];
// sha256 over the sorted "<path> <sha256 of the file>" lines of the 216 delivered sheets
const CAST_ART_DIGEST = '49d72b0bca5ecf98da2afa8abd35e19c12a0ae2e15530e900b49c7e4318757df';

// Canvas spy: one record per drawImage with the image, the size it was painted at, and whether the context was
// mirrored at that moment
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
const castSheets = (ctx, cid) => ctx.draws.filter((d) => sheetOf(d).split('/')[1]?.startsWith(`${cid}_`));

// ---------------------------------------------------------------- A. Roster

test('cast roster: nine characters follow the earlier seven, each with a bundled picker preview, a swatch and a rig skin', () => {
  assert.deepEqual(VALID_CHARACTER_IDS.slice(7, 16), CAST, 'appended after the seven earlier characters, in this order');
  assert.equal(SPECIAL_CHARACTERS.length, 17);
  assert.deepEqual(
    CAST.map((id) => { const c = getSpecialCharacter(id); return [c.id, c.label, c.series, c.subtitle]; }),
    ROSTER,
  );
  for (const id of CAST) {
    const c = getSpecialCharacter(id);
    // The picker card and the status portrait set <img src> to this path: it has to be a bundled file
    assert.equal(c.preview, `/assets/office/sprites/special/${id}_down_idle.png`);
    assert.equal(existsSync(resolve(STATIC_DIR, c.preview.slice(1))), true, `${id} picker preview is bundled`);
    assert.deepEqual(Object.keys(c.palette), ['hair', 'top', 'accent', 'bottom']);
    for (const hex of Object.values(c.palette)) assert.match(hex, /^#[0-9a-f]{6}$/, `${id} swatch ${hex}`);
    assert.equal(Object.isFrozen(c) && Object.isFrozen(c.palette), true);
    assert.ok(CHAIR_ACTION_CHARS.includes(id), `${id} has chair actions`);
    assert.deepEqual({ ...OFFICE_RIG_SKINS[id] }, { id, chairPrefix: `chair_actions/${id}`, spritePrefix: id });
  }
  assert.deepEqual(CHAIR_ACTION_CHARS.slice(1), [...VALID_CHARACTER_IDS], 'every pickable character can sit');
  // The staff-casting menu labels are "<label> (<series>)": all seventeen stay distinct
  assert.equal(new Set(SPECIAL_CHARACTERS.map((c) => `${c.label} (${c.series})`)).size, 17);
  // The server accepts exactly the ids the picker offers, in the same order
  const pyIds = /VALID_CHARACTER_IDS\s*=\s*\(([^)]*)\)/.exec(OFFICE_PY_SRC)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(pyIds, [...VALID_CHARACTER_IDS]);
});

// ---------------------------------------------------------------- B. Art

test('cast art: 24 sheets per character at the unified sizes, byte for byte as delivered', () => {
  const files = [];
  for (const id of CAST) {
    for (const pose of SPECIAL_SPRITE_POSES) {
      const rel = `sprites/special/${id}_${pose}.png`;
      const [w, h] = pngSize(rel);
      if (/^(down|up|right)_(idle|walk_a|walk_b)$/.test(pose)) assert.deepEqual([w, h], [128, 136], `${rel} is 128 x 136`);
      else assert.ok(w >= 40 && w <= 96 && h === 116, `${rel} is a tight 116px work / coffee sheet (${w} x ${h})`);
      files.push(rel);
    }
    for (const pose of CHAIR_POSES) {
      const rel = `sprites/chair_actions/${id}_${pose}.png`;
      const [w, h] = pngSize(rel);
      if (pose === 'work_left') assert.deepEqual([w, h], [128, 136], `${rel} is 128 x 136`);
      else assert.ok(w >= 48 && w <= 128 && h >= 120 && h <= 140, `${rel} is a chair-actor sheet (${w} x ${h})`);
      files.push(rel);
    }
  }
  assert.equal(files.length, 216);
  // Nothing else of these characters sits in the bundle
  for (const dir of ['sprites/special', 'sprites/chair_actions']) {
    const mine = readdirSync(resolve(ASSETS_OFFICE_DIR, dir)).filter((f) => CAST.includes(f.split('_')[0])).map((f) => `${dir}/${f}`);
    assert.deepEqual(mine.filter((f) => !files.includes(f)), [], `${dir} holds no stray sheet`);
  }
  const lines = files.sort().map((rel) => (
    `${rel} ${createHash('sha256').update(readFileSync(resolve(ASSETS_OFFICE_DIR, rel))).digest('hex')}\n`
  ));
  assert.equal(createHash('sha256').update(lines.join('')).digest('hex'), CAST_ART_DIGEST, 'the 216 sheets are the delivered bytes');
});

// ---------------------------------------------------------------- C. Sheet selection

test('cast sheets: every pose and facing selects a bundled sheet; four-phase stride with left as the mirrored right', () => {
  const facings = ['down', 'up', 'left', 'right'];
  const poses = ['idle', 'walk', 'carry_doc', 'sit_type', 'coffee', 'tv', 'nap', 'smoke', 'boss_desk'];
  for (const id of CAST) {
    const selected = new Set();
    for (const facing of facings) {
      for (const pose of poses) {
        for (const step of [0, 1, 2, 3]) {
          const sel = selectSpecialSpritePose(id, { facing, pose, step });
          assert.equal(sel.cid, id);
          assert.ok(SPECIAL_SPRITE_POSES.includes(sel.poseKey), `${id} ${pose}/${facing} selects a known sheet (${sel.poseKey})`);
          selected.add(sel.poseKey);
        }
      }
      const stride = [0, 1, 2, 3].map((step) => selectSpecialSpritePose(id, { facing, pose: 'walk', step }));
      const stem = facing === 'left' ? 'right' : facing;
      assert.deepEqual(stride.map((s) => s.poseKey), [`${stem}_walk_a`, `${stem}_idle`, `${stem}_walk_b`, `${stem}_idle`]);
      assert.ok(stride.every((s) => s.flipX === (facing === 'left')), `${id} walk ${facing} mirror flag`);
      assert.equal(selectSpecialSpritePose(id, { facing, pose: 'idle' }).poseKey, `${stem}_idle`);
    }
    assert.equal(selected.size, SPECIAL_SPRITE_POSES.length, `${id}: all 13 sheets are reachable`);
    assert.equal(selectSpecialSpritePose(id, { pose: 'coffee', facing: 'right' }).flipX, true, 'coffee faces the bar either way');
    assert.equal(selectSpecialSpritePose(id, { pose: 'nap' }).verticalNap, true);
    assert.equal(selectSpecialSpritePose(id, { pose: 'boss_desk' }).poseKey, 'work_down');
    const mine = Object.entries(CHAIR_ACTION_MANIFEST).filter(([key]) => key.startsWith(`chair_actions/${id}_`));
    assert.deepEqual(mine.map(([key]) => key.slice(`chair_actions/${id}_`.length)).sort(), [...CHAIR_POSES].sort());
    for (const [key, url] of mine) assert.equal(url, `/assets/office/sprites/${key}.png`);
  }
});

// ---------------------------------------------------------------- D. Drawing

test('cast drawing: standing and walking paint one own sheet at the stand scale with the feet on the ground, left mirrored', () => {
  assert.equal(preloadAvatarSprites().supported, true);
  const dw = Math.round(128 * CHIBI_SPECIAL_STAND_SCALE);
  const dh = Math.round(136 * CHIBI_SPECIAL_STAND_SCALE);
  for (const id of CAST) {
    for (const facing of ['down', 'up', 'left', 'right']) {
      const stem = facing === 'left' ? 'right' : facing;
      const ctxIdle = createSpyCtx();
      drawPaperDollSprite(ctxIdle, 400, 600, { characterId: id }, { facing, pose: 'idle', timeSec: 0 });
      assert.deepEqual(ctxIdle.draws.map(sheetOf), [`special/${id}_${stem}_idle`], `${id} stands facing ${facing}`);
      assert.deepEqual([ctxIdle.draws[0].w, ctxIdle.draws[0].h, ctxIdle.draws[0].mirrored], [dw, dh, facing === 'left']);
      // The sheet's 4 transparent bottom rows are pushed under the ground line, so the soles land on it
      const soleY = ctxIdle.draws[0].bottomY - SPECIAL_STAND_BOTTOM_PAD_PX * CHIBI_SPECIAL_STAND_SCALE;
      assert.ok(Math.abs(soleY - 600) <= 1, `${id} ${facing}: soles at ${soleY.toFixed(2)}, ground at 600`);

      // One full stride: a, idle, b, idle, each from the sheet of the way walked
      const walked = [];
      for (let phase = 0; phase < 4; phase += 1) {
        const ctxWalk = createSpyCtx();
        drawPaperDollSprite(ctxWalk, 400, 600, { characterId: id }, { facing, pose: 'walk', walkDistPx: phase * 10.5 + 1, timeSec: 0 });
        assert.equal(ctxWalk.draws.length, 1, `${id} walk ${facing} phase ${phase} is one sprite`);
        assert.deepEqual([ctxWalk.draws[0].w, ctxWalk.draws[0].h, ctxWalk.draws[0].mirrored], [dw, dh, facing === 'left']);
        walked.push(sheetOf(ctxWalk.draws[0]));
      }
      assert.deepEqual(
        walked,
        ['walk_a', 'idle', 'walk_b', 'idle'].map((f) => `special/${id}_${stem}_${f}`),
        `${id} strides ${facing}`,
      );
    }
  }
});

test('cast drawing: lounge poses and all 11 chair actions paint one own sheet at its real proportions', () => {
  const lounge = [
    ['coffee', 'left', 'coffee_left', false], ['coffee', 'right', 'coffee_left', true], ['tv', 'up', 'work_up', false],
    ['nap', 'down', 'down_idle', false], ['smoke', 'up', 'up_idle', false], ['carry_doc', 'right', 'right_walk_a', false],
  ];
  for (const id of CAST) {
    for (const [pose, facing, sheet, mirrored] of lounge) {
      const ctx = createSpyCtx();
      drawPaperDollSprite(ctx, 400, 600, { characterId: id }, { facing, pose, walkDistPx: 1, timeSec: 0, inChair: false });
      assert.deepEqual(ctx.draws.map(sheetOf), [`special/${id}_${sheet}`], `${id} ${pose} facing ${facing}`);
      const [w, h] = pngSize(`sprites/special/${id}_${sheet}.png`);
      const d = ctx.draws[0];
      assert.ok(Math.abs(d.w / d.h - w / h) < 0.02, `${id} ${pose}: ${d.w} x ${d.h} keeps the sheet's ${w} x ${h} shape`);
      assert.equal(d.mirrored, mirrored, `${id} ${pose} facing ${facing} mirror`);
    }
    const seated = [
      ...SEAT_EMOTIONS.flatMap((emotion) => ['down', 'up'].map((facing) => [emotion, facing, `${emotion}_${facing}`])),
      ['rush', 'left', 'work_left'],
    ];
    assert.equal(seated.length, 11);
    for (const [emotion, facing, sheet] of seated) {
      const ctx = createSpyCtx();
      const trace = {};
      drawPaperDollSprite(ctx, 400, 600, { characterId: id }, {
        facing, pose: 'sit_type', emotion, inChair: true, timeSec: 0.4, drawTrace: trace,
      });
      assert.deepEqual(ctx.draws.map(sheetOf), [`chair_actions/${id}_${sheet}`], `${id} seated ${emotion} facing ${facing}`);
      assert.deepEqual([trace.layer, trace.stem], ['chair', `${id}_${sheet}`]);
      const [w, h] = pngSize(`sprites/chair_actions/${id}_${sheet}.png`);
      const d = ctx.draws[0];
      assert.ok(d.w > 20 && d.h > 40 && Math.abs(d.w / d.h - w / h) < 0.03, `${id} ${sheet}: ${d.w} x ${d.h} keeps ${w} x ${h}`);
    }
  }
});

// ---------------------------------------------------------------- E. Office floor

const PROJECTS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
const FRESH = Object.freeze({ stale_sensor: false, last_sense_at: 1000, active_workers: [], active_bots: [] });
const liveDev = (project) => ({
  id: `T-${project}`, project, title: `${project} 模組`, state: 'running', stage: 'dev',
  live_state: 'live', live_worker: `${project}-dev-1`,
});

// Seats in the order the sim lists them: dispatch, spec, review, deploy, then the five pods. With two pods live, the
// commander, the architect and the three idle pods are the ones who walk; the two rounds put every character there once.
const FLOOR_ROUNDS = [
  ['gojo', 'gon', 'killua', 'yuji', 'mikasa', 'levi', 'hisoka', 'chrollo', 'eren'],
  ['gon', 'mikasa', 'levi', 'killua', 'hisoka', 'chrollo', 'gojo', 'yuji', 'eren'],
];

// One office shift with the given cast; returns who walked, and what each character was seen doing
function runFloorShift(order) {
  const sim = createOfficeSim({ blueprint: BP, projects: PROJECTS, rng: createSeededRng(564) });
  // Two pods have a live worker (they type); everyone else has nothing live and wanders off to the lounge
  const tasks = [liveDev('alpha'), liveDev('beta')];
  const senseData = { ...FRESH, active_workers: tasks.map((t) => ({ worktree: t.live_worker, project: t.project, stage: 'dev' })) };
  sim.syncWorldData({ blueprint: BP, projects: PROJECTS, tasks, senseData });
  const staff = sim.state.agents.map((a) => a.id);
  assert.equal(staff.length, 9, 'four department seats and five project pods');
  assert.deepEqual([...order].sort(), [...CAST].sort(), 'a shift seats each of the nine once');
  const casting = Object.fromEntries(staff.map((id, i) => [id, order[i]]));
  sim.setAgentCharacters(casting);
  // A later snapshot keeps the cast
  sim.syncWorldData({ blueprint: BP, projects: PROJECTS, tasks, senseData });
  for (const a of sim.state.agents) assert.equal(a.avatar.characterId, casting[a.id], `${a.id} keeps ${casting[a.id]}`);

  const renderer = createOfficeRenderer({});
  const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
  const seen = Object.fromEntries(CAST.map((id) => [id, { sheets: new Set(), states: new Set(), walkFacings: new Set() }]));
  const last = new Map();
  const walked = Object.fromEntries(staff.map((id) => [id, { total: 0, onAxis: 0, facingLeg: 0 }]));
  for (let tick = 0; tick < 9000; tick += 1) {
    sim.step(1000 / 60);
    for (const a of sim.state.agents) {
      const prev = last.get(a.id);
      if (prev && prev.pose === 'walk' && a.pose === 'walk') {
        const ax = Math.abs(a.x - prev.x);
        const ay = Math.abs(a.y - prev.y);
        walked[a.id].total += Math.hypot(ax, ay);
        if ((ax > 1e-6) !== (ay > 1e-6)) {
          // Four-direction sheets: a leg runs along one axis and the character faces down it
          walked[a.id].onAxis += ax + ay;
          const leg = ax > 1e-6 ? (a.x > prev.x ? 'right' : 'left') : (a.y > prev.y ? 'down' : 'up');
          if (a.facing === leg) walked[a.id].facingLeg += ax + ay;
        }
      }
      last.set(a.id, { x: a.x, y: a.y, pose: a.pose });
    }
    if (tick % 6 !== 0) continue;
    const ctx = createSpyCtx();
    renderer.renderWorld(ctx, cam.viewW, cam.viewH, sim.state, cam, { theme: tick % 12 === 0 ? 'dark' : 'light' });
    for (const a of sim.state.agents) {
      const cid = casting[a.id];
      const mine = castSheets(ctx, cid).map(sheetOf);
      assert.equal(mine.length, 1, `${a.id} (${cid}, ${a.mode}/${a.pose}/${a.facing}) is painted once per frame, got ${JSON.stringify(mine)}`);
      const [layer, stem] = mine[0].split('/');
      const frame = stem.slice(cid.length + 1);
      if (a.pose === 'walk') {
        const dir = a.facing === 'left' ? 'right' : a.facing;
        assert.match(frame, new RegExp(`^${dir}_(idle|walk_a|walk_b)$`), `${a.id} walking ${a.facing} uses ${frame}`);
        seen[cid].walkFacings.add(a.facing);
      }
      // Any character occupying a decoupled chair (empty chair hidden) uses a chair-actor sheet;
      // walking / lounging / standing outside a chair uses a standing / lounge sheet.
      if (a.inChair || a.pose === 'sit_type') {
        assert.equal(layer, 'chair_actions', `${a.id} seated in chair is a chair-actor`);
        assert.match(frame, /^((rock|rush|think|frustrated|happy)_(down|up)|work_left)$/, `${a.id} seated uses ${frame}`);
      } else {
        assert.equal(layer, 'special', `${a.id} outside chair is a standing/lounge sheet`);
        assert.ok(SPECIAL_SPRITE_POSES.includes(frame), `${a.id} ${a.pose} uses ${frame}`);
      }
      seen[cid].sheets.add(mine[0]);
      seen[cid].states.add(`${a.mode}/${a.pose}`);
    }
  }
  renderer.dispose();

  const typing = sim.state.agents.filter((a) => a.mode === 'work' && a.pose === 'sit_type').map((a) => a.id).sort();
  assert.deepEqual(typing, ['agent:project:dev:alpha', 'agent:project:dev:beta'], 'only the two live pods type');
  const wanderers = staff.filter((id) => [...seen[casting[id]].states].some((s) => s.startsWith('to_lounge/')));
  assert.ok(wanderers.length >= 5, `idle staff walk to the lounge (${wanderers.length} did)`);
  for (const id of wanderers) {
    // Routes are straight legs; only the corner steps and the short settle at a seat or a lounge spot leave the axes
    const share = walked[id].onAxis / walked[id].total;
    assert.ok(walked[id].total > 2000 && share > 0.9, `${id} walked ${walked[id].total.toFixed(0)}px, ${(share * 100).toFixed(1)}% along an axis`);
    const facingShare = walked[id].facingLeg / walked[id].onAxis;
    assert.ok(facingShare > 0.97, `${id} faced the leg walked for ${(facingShare * 100).toFixed(1)}% of it`);
    const s = seen[casting[id]];
    assert.equal(s.walkFacings.size, 4, `${casting[id]} walked all four directions (${[...s.walkFacings]})`);
    for (const pose of ['coffee', 'tv', 'nap', 'smoke']) {
      assert.ok(s.states.has(`lounge/${pose}`), `${casting[id]} rested: ${pose}`);
    }
  }
  return {
    walkers: wanderers.map((id) => casting[id]),
    typists: typing.map((id) => casting[id]),
    seen,
  };
}

test('cast on the floor: nine staff seats take the nine characters; seated, walking and lounging frames all paint their own sheets', () => {
  const walkers = new Set();
  const typists = new Set();
  for (const order of FLOOR_ROUNDS) {
    const shift = runFloorShift(order);
    for (const cid of shift.walkers) walkers.add(cid);
    for (const cid of shift.typists) {
      typists.add(cid);
      assert.ok([...shift.seen[cid].sheets].every((sheet) => sheet.startsWith(`chair_actions/${cid}_`)), `${cid} typed the whole shift`);
    }
  }
  assert.deepEqual([...walkers].sort(), [...CAST].sort(), 'each of the nine walked the floor and used the lounge as staff');
  assert.deepEqual([...typists].sort(), ['chrollo', 'hisoka', 'levi', 'mikasa']);
});

test('cast as the Boss: each sits at the desk, then walks the four directions and the four diagonals on the floor', () => {
  for (const id of CAST) {
    const sim = createOfficeSim({ blueprint: BP, projects: ['alpha'], rng: createSeededRng(564) });
    sim.syncWorldData({ blueprint: BP, projects: ['alpha'], tasks: [], senseData: null });
    sim.setBossAvatar({ character_id: id });
    assert.equal(sim.state.boss.avatar.characterId, id);
    assert.equal(sim.state.boss.inChair, true, 'boots seated behind the desk');

    const renderer = createOfficeRenderer({});
    const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
    const bossSheet = () => {
      const ctx = createSpyCtx();
      renderer.renderWorld(ctx, cam.viewW, cam.viewH, sim.state, cam, { theme: 'dark' });
      const mine = castSheets(ctx, id).map(sheetOf);
      assert.equal(mine.length, 1, `${id} Boss is painted once, got ${JSON.stringify(mine)}`);
      return mine[0];
    };
    sim.step(25);
    assert.match(bossSheet(), new RegExp(`^chair_actions/${id}_(think|happy|rock|rush|frustrated)_down$`), `${id} seated at the Boss desk`);

    sim.commandBossToWorld(1160, 690);
    for (let i = 0; i < 600 && (sim.state.boss.path.length > 0 || sim.state.boss.inChair); i += 1) sim.step(25);
    assert.ok(Math.hypot(sim.state.boss.x - 1160, sim.state.boss.y - 690) < 12, `${id} reached the concourse`);
    const legs = [
      [{ right: true }, 1, 0, 'right'], [{ left: true }, -1, 0, 'left'], [{ down: true }, 0, 1, 'down'], [{ up: true }, 0, -1, 'up'],
      [{ down: true, right: true }, 1, 1, null], [{ up: true, left: true }, -1, -1, null],
      [{ down: true, left: true }, -1, 1, null], [{ up: true, right: true }, 1, -1, null],
    ];
    for (const [keys, sx, sy, facing] of legs) {
      const from = { x: sim.state.boss.x, y: sim.state.boss.y };
      sim.setBossKeys(keys);
      for (let i = 0; i < 10; i += 1) sim.step(25);
      const label = `${id} ${JSON.stringify(keys)}`;
      assert.equal(sim.state.boss.pose, 'walk', `${label} is walking`);
      const dir = sim.state.boss.facing === 'left' ? 'right' : sim.state.boss.facing;
      assert.match(bossSheet(), new RegExp(`^special/${id}_${dir}_(idle|walk_a|walk_b)$`), `${label} walks on its own sheet`);
      sim.setBossKeys({});
      sim.step(25);
      const dx = sim.state.boss.x - from.x;
      const dy = sim.state.boss.y - from.y;
      if (sx) assert.ok(dx * sx > 18, `${label} moved on x (${dx.toFixed(1)})`); else assert.ok(Math.abs(dx) < 10, `${label} kept x (${dx.toFixed(1)})`);
      if (sy) assert.ok(dy * sy > 18, `${label} moved on y (${dy.toFixed(1)})`); else assert.ok(Math.abs(dy) < 10, `${label} kept y (${dy.toFixed(1)})`);
      if (facing) assert.equal(sim.state.boss.facing, facing, `${label} faces ${facing}`);
    }
    const still = sim.state.boss.facing === 'left' ? 'right' : sim.state.boss.facing;
    assert.equal(bossSheet(), `special/${id}_${still}_idle`, `${id} stands on the idle sheet of the way faced`);
    renderer.dispose();
  }
});
