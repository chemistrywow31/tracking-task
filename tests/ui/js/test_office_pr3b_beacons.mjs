// Node unit tests for the PR-3B office slice: unified honey-walnut desks + tabletop props + desk-front counter
// stands, solid walnut war / review tables, architectural room nameplates, zoom tiers with screen-space project
// beacons and off-screen blocked arrows, and live numbers on the in-scene screens.
// Run directly: node --test tests/ui/js/test_office_pr3b_beacons.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { BUILTIN_BLUEPRINTS } from '../../../src/tt/ui/static/studio-scene.js';
import {
  POD_COUNTER_STAND,
  POD_STYLES,
  WAR_SCREEN_RECT,
  REVIEW_BOARD_RECT,
  computeOfficeFloorplan,
} from '../../../src/tt/ui/static/office/office-layout.js';
import { createCameraState } from '../../../src/tt/ui/static/office/office-camera.js';
import {
  BEACON_FONT_PX,
  BEACON_ZOOM_THRESHOLD,
  DIORAMA_MASKS,
  OFFICE_ASSET_MANIFEST,
  OFFICE_EMPTY_HINT,
  REVIEW_BOARD_MAX_ENTRIES,
  ROOM_PLAQUE,
  computeScreenBeacons,
  createOfficeRenderer,
  findBeaconAt,
  getRoomPlaqueRect,
  resolveDeskProps,
  resolveReviewBoardEntries,
  resolveRoomPlaqueVariant,
  resolveWarBoardStats,
  resolveZoomTier,
} from '../../../src/tt/ui/static/office/office-render.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = resolve(HERE, '../../../src/tt/ui/static');
const ASSETS_OFFICE_DIR = resolve(STATIC_DIR, 'assets/office');
const RENDER_SRC = readFileSync(resolve(STATIC_DIR, 'office/office-render.js'), 'utf8');
const VIEW_SRC = readOfficeViewFamily();
const BP = BUILTIN_BLUEPRINTS['software-factory'];

// The 23 delivered art files plus the divergence meter side table (day / night), pinned byte-for-byte:
// [path under assets/office, width, height, sha256]
const ART_FILES = [
  ['props/pod_desk_south_day.png', 184, 100, '24c96881b21c887a8136f29d9d3233e233e319971bb75fc1eaf8c455fa557eea'],
  ['props/pod_desk_south_night.png', 184, 100, '4de489c915ef7e9d6c5bc3abd37d65ed90e504776f36b9d7d510d6d23992aef9'],
  ['props/pod_desk_south_fg_day.png', 184, 100, '715a28825b1fa61dcaa5066bd5bc708f6cf9c4bfc2c336bd0a8d108c4e16dced'],
  ['props/pod_desk_south_fg_night.png', 184, 100, 'cbf8bfd0fb0411b995617d900fdbd9fbfe7c820eeee0b382146d50c1b927f9f9'],
  ['props/pod_desk_north_day.png', 184, 130, '1da157890ace0725ed7fc491659a5f47a53141c48f5c14464af0c73ea5edb426'],
  ['props/pod_desk_north_night.png', 184, 130, '59fb0948ea25e853fff7b3ecb7d9b55586041557263be7d5f6026daac4e7a24e'],
  ['props/pod_desk_north_fg_day.png', 184, 130, '4b36b9c30baa72dfd07b1b6c1e538dc82e9fe149ce0a2d7f5e5ebb40e583e60b'],
  ['props/pod_desk_north_fg_night.png', 184, 130, '0797c95592026bb18375d63ec3c880caf140c65542a38894c919aacc94239f48'],
  ['props/prop_mug.png', 19, 17, '01d8a55bf86e2425a49be6a281781f9ffb9e3ec897ae954866cdd0a50217ed41'],
  ['props/prop_succulent.png', 19, 23, '7e25fcecb953b35cc8be344d1fb29e18eb2fb9e6141b2a24d15ef6988cd03cfd'],
  ['props/prop_lamp_day.png', 28, 36, '6b0cbd75770df245ca5cb7034ae4e1b052c44692fc9dbff0e6a4f33264f7cc5f'],
  ['props/prop_lamp_night.png', 46, 52, 'ba584a99efc20b2078390d63ae2bc66749c2bbfc51716f1acd6b2c7973c3d3cb'],
  ['props/prop_notebook.png', 32, 22, 'e9c240807e2a08fcd7a7c4b508a3d3d9c46d2457cd94e31589d7bedf0e467ce2'],
  ['diorama/hq_openplan_day.png', 2240, 1472, '1b31459048a880fe18870a725fffb4ab031fde457ea6f9de8c9b822341f35e63'],
  ['diorama/hq_openplan_night.png', 2240, 1472, '3bc610d0b5b6aed8df28dbfaf8a576caec35991f302158a6140da1b7fc92b364'],
  // The two table masks are the delivered 2240x1472 frames cropped to the 8px-aligned source box around their
  // DIORAMA_MASKS rectangle (getDioramaMaskSourceBox): same pixels inside the box, pinned here as the cropped files.
  ['diorama/masks/v2_war_table_day.png', 216, 176, 'd64704ee9c1ee8fd80d5f5e684b9ab70cab20c4f3d495b7e30976cc935ae2183'],
  ['diorama/masks/v2_war_table_night.png', 216, 176, 'cbf5d9bb742bd17c77dc1b1325f73a8b0584ee603f4b5f087dab7785d33626e7'],
  ['diorama/masks/v2_review_table_day.png', 256, 136, '9fbb03f5a0678b7d778f59123550641ba2fbbdec18637c992f1463f4d28af657'],
  ['diorama/masks/v2_review_table_night.png', 256, 136, '85dccbaf183febf726b515e9be846457dee153e3f07d7e5a44100ebe8b5c4603'],
  ['props/plaque_compact_day.png', 132, 28, 'b6fe6fa96eb7cbe313a58572788557550082e327dcd23f687e1e49bcca6d049a'],
  ['props/plaque_compact_night.png', 132, 28, '697fa9a01364af76bdeb314105e7cb71ff137c163b118e0cae4058e960bb7843'],
  ['props/plaque_wide_day.png', 176, 28, '8e2bffdb4f226f66e1e54392c6129dfc80506a81e23d79230d70935a44b58343'],
  ['props/plaque_wide_night.png', 176, 28, 'c21845f263416a2101788ad3e1f24256036d67fa3a867a5b46e31b7b36888fb4'],
  ['props/divergence_table_day.png', 96, 84, '5aa7751f84af4cd7075ecab788f14f07e98befe3b0875140d1381a4c521994cc'],
  ['props/divergence_table_night.png', 96, 84, 'd40c2186227d721176b0b81b70835436584b71b3effec419d071f799e061a6af'],
];

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Minimal decoder for the 8-bit RGBA, non-interlaced prop sprites: returns { w, h, alphaAt(x, y) }
function readPngAlpha(rel) {
  const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  assert.deepEqual([buf[24], buf[25], buf[28]], [8, 6, 0], `${rel} must be 8-bit RGBA, non-interlaced`);
  const idat = [];
  for (let off = 8; off < buf.length;) {
    const len = buf.readUInt32BE(off);
    if (buf.toString('latin1', off + 4, off + 8) === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i += 1) {
      const left = i >= 4 ? px[y * stride + i - 4] : 0;
      const up = y > 0 ? px[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= 4 ? px[(y - 1) * stride + i - 4] : 0;
      const pa = Math.abs(up - upLeft);
      const pb = Math.abs(left - upLeft);
      const pc = Math.abs(left + up - 2 * upLeft);
      const paeth = pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft);
      const predictor = [0, left, up, (left + up) >> 1, paeth][filter];
      px[y * stride + i] = (raw[y * (stride + 1) + 1 + i] + predictor) & 0xff;
    }
  }
  return { w, h, alphaAt: (x, y) => px[y * stride + x * 4 + 3] };
}

// The two monitor screens of the north desk, as normalised quads inside the 184 x 130 sprite (TL, TR, BR, BL)
const NORTH_SCREEN_QUADS = [
  [[0.207, 0.077], [0.467, 0.031], [0.467, 0.277], [0.207, 0.308]],
  [[0.527, 0.038], [0.783, 0.077], [0.783, 0.308], [0.527, 0.277]],
];
function pointInScreenQuad(quad, rect, wx, wy) {
  const [tl, tr, br, bl] = quad.map(([nx, ny]) => [rect.x + nx * rect.w, rect.y + ny * rect.h]);
  if (wx < tl[0] || wx > tr[0]) return false;
  const t = (wx - tl[0]) / (tr[0] - tl[0]);
  return wy >= tl[1] + (tr[1] - tl[1]) * t && wy <= bl[1] + (br[1] - bl[1]) * t;
}
const rectsOverlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const makeProjects = (count) => Array.from({ length: count }, (_, i) => `proj_${String(i + 1).padStart(2, '0')}`);
// Full-width glyphs are one em wide; everything else is counted at 0.6 em (matches the mock measureText below)
const textWidth = (text, px) => [...String(text)].reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e7f ? px : px * 0.6), 0);
const fontPx = (font) => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] || 0);

// Canvas spy that tracks the translate / scale transform, so every recorded draw carries its world-space rect.
function createTrackingCtx() {
  const m = { a: 1, d: 1, e: 0, f: 0 };
  const stack = [];
  const calls = { drawImage: [], fillText: [], fillRect: [], strokeRect: [], arcs: [], ellipses: [], clips: 0 };
  let seq = 0;
  const toRect = (x, y, w, h) => {
    const x0 = m.a * x + m.e;
    const x1 = m.a * (x + w) + m.e;
    const y0 = m.d * y + m.f;
    const y1 = m.d * (y + h) + m.f;
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
  };
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '10px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    calls,
    save() { stack.push({ ...m }); },
    restore() { const prev = stack.pop(); if (prev) Object.assign(m, prev); },
    translate(x, y) { m.e += m.a * x; m.f += m.d * y; },
    scale(sx, sy) { m.a *= sx; m.d *= sy; },
    fillRect(x, y, w, h) { calls.fillRect.push({ ...toRect(x, y, w, h), fillStyle: this.fillStyle, seq: seq += 1 }); },
    strokeRect(x, y, w, h) { calls.strokeRect.push({ ...toRect(x, y, w, h), strokeStyle: this.strokeStyle }); },
    fillText(text, x, y) {
      calls.fillText.push({
        text: String(text), x: m.a * x + m.e, y: m.d * y + m.f, font: this.font, px: fontPx(this.font),
        fillStyle: this.fillStyle, textAlign: this.textAlign, textBaseline: this.textBaseline, mirrored: m.a < 0,
      });
    },
    drawImage(img, ...args) {
      // 5-arg form (img, x, y, w, h) or 9-arg crop form (img, sx, sy, sw, sh, dx, dy, dw, dh)
      const [x, y, w, h] = args.length >= 8 ? args.slice(4, 8) : args;
      calls.drawImage.push({ name: img?.name || 'unknown', ...toRect(x, y, w, h), mirrored: m.a < 0, alpha: this.globalAlpha, seq: seq += 1 });
    },
    measureText(text) { return { width: textWidth(text, fontPx(this.font)) }; },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc(cx, cy, r) { calls.arcs.push({ x: m.a * cx + m.e, y: m.d * cy + m.f, r, fillStyle: null }); },
    ellipse(cx, cy) { calls.ellipses.push({ x: m.a * cx + m.e, y: m.d * cy + m.f }); },
    rect() {},
    clip() { calls.clips += 1; },
    fill() { if (calls.arcs.length) calls.arcs[calls.arcs.length - 1].fillStyle ??= this.fillStyle; },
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

// Floorplan + metrics only: enough for every draw pass under test. blockedByProject = { projectId: count }.
function buildSimState(projectIds, blockedByProject = {}, extraMetrics = {}) {
  const fplan = computeOfficeFloorplan(BP, projectIds, { floorIndex: 0 });
  const roomMetrics = {};
  for (const room of fplan.rooms) {
    if (room.kind !== 'project') continue;
    const blocked = blockedByProject[room.projectId] || 0;
    roomMetrics[room.id] = { activeCount: 1, queuedCount: 1, blockedCount: blocked, isLit: true };
  }
  Object.assign(roomMetrics, extraMetrics);
  return { floorplan: fplan, roomMetrics, tick: 12, agents: [], couriers: [], particles: [], isSoftwareFactory: true };
}

// World coordinates == screen coordinates (zoom 1, whole 2240x1472 world in view)
const identityCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 2240, viewH: 1472, x: 1120, y: 736, zoom: 1 });
// What the F key gives on a 1440x900 window: the whole floor at roughly half scale
const panoramaCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 1404, viewH: 772, x: 1120, y: 736, zoom: 0.5 });

test('PR-3B art: all 25 delivered PNGs sit at their target paths, byte-identical to the delivery, at native size', () => {
  assert.equal(ART_FILES.length, 25);
  for (const [rel, w, h, sha] of ART_FILES) {
    const buf = readFileSync(resolve(ASSETS_OFFICE_DIR, rel));
    assert.equal(buf.subarray(0, 8).equals(PNG_SIG), true, `${rel} must have a valid PNG header`);
    assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [w, h], `${rel} must be ${w}x${h}`);
    assert.equal(createHash('sha256').update(buf).digest('hex'), sha, `${rel} pixels must be untouched`);
  }
  // Every desk, prop and nameplate is wired into the loader; the two suite tables and the base ride the diorama set
  for (const [rel] of ART_FILES.filter(([r]) => r.startsWith('props/'))) {
    const key = rel.slice('props/'.length, -'.png'.length);
    assert.equal(OFFICE_ASSET_MANIFEST.props[key], `/assets/office/${rel}`, `${key} must be in the asset manifest`);
  }
  for (const theme of ['day', 'night']) {
    assert.equal(OFFICE_ASSET_MANIFEST.diorama[theme].openplan, `/assets/office/diorama/hq_openplan_${theme}.png`);
    assert.equal(OFFICE_ASSET_MANIFEST.diorama[theme].masks.v2_war_table, `/assets/office/diorama/masks/v2_war_table_${theme}.png`);
    assert.equal(OFFICE_ASSET_MANIFEST.diorama[theme].masks.v2_review_table, `/assets/office/diorama/masks/v2_review_table_${theme}.png`);
  }
  assert.deepEqual([...POD_STYLES], ['pod_desk_south', 'pod_desk_north']);
});

test('PR-3B desks: day / night bases in Pass 2 without the generic floor ellipse, foreground layers in Pass 3 at 1:1', () => {
  const sim = buildSimState(makeProjects(8));
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  for (const [theme, suffix] of [['dark', 'night'], ['light', 'day']]) {
    const ctx = createTrackingCtx();
    renderer.renderWorld(ctx, 2240, 1472, sim, identityCam(), { theme });
    const drawn = ctx.calls.drawImage;
    for (const pod of sim.floorplan.projectPods) {
      const family = pod.facing === 'down' ? 'pod_desk_south' : 'pod_desk_north';
      const at = (name) => drawn.filter((d) => d.name === `prop:${name}` && d.x === pod.podRect.x && d.y === pod.podRect.y);
      const base = at(`${family}_${suffix}`);
      const fg = at(`${family}_fg_${suffix}`);
      assert.equal(base.length, 1, `${pod.slotId} draws its ${suffix} base once`);
      assert.equal(fg.length, 1, `${pod.slotId} draws its ${suffix} foreground once`);
      const nativeH = pod.facing === 'down' ? 100 : 130;
      assert.deepEqual([base[0].w, base[0].h, fg[0].w, fg[0].h], [184, nativeH, 184, nativeH], `${pod.slotId} draws 1:1`);
      assert.ok(drawn.indexOf(base[0]) < drawn.indexOf(fg[0]), `${pod.slotId} base draws before its foreground`);
    }
    assert.equal(drawn.filter((d) => /^prop:pod_desk_/.test(d.name) && !d.name.endsWith(`_${suffix}`)).length, 0);
  }
  const pass2 = RENDER_SRC.slice(RENDER_SRC.indexOf('function renderOpenPlanDeskPods('), RENDER_SRC.indexOf('function drawDeskForeground('));
  assert.equal(pass2.includes('ellipse'), false, 'renderOpenPlanDeskPods must not draw a floor ellipse');
  // The desk art carries its own contact shadow; the one ellipse left in the renderer is the bot proximity ring
  const ellipseCalls = RENDER_SRC.split('\n').filter((line) => line.includes('.ellipse('));
  assert.equal(ellipseCalls.length, 1);
  assert.ok(ellipseCalls[0].includes('it.bot.x'), 'the remaining ellipse is the bot proximity ring');
  renderer.dispose();
});

test('PR-3B desk props: 1-2 per occupied desk from the project hash, opposite corners, clear of screens and counter stand', () => {
  const kinds = new Set();
  const counts = new Set();
  for (const id of makeProjects(40)) {
    const pod = { projectId: id, seatIndex: 0, empty: false };
    const props = resolveDeskProps(pod);
    assert.deepEqual(resolveDeskProps({ ...pod }), props, 'same project -> same props (deterministic)');
    assert.ok(props.length >= 1 && props.length <= 2, `${id} gets 1-2 props`);
    if (props.length === 2) {
      assert.notEqual(props[0].corner, props[1].corner, 'two props never share a corner');
      assert.notEqual(props[0].kind, props[1].kind, 'two props are never the same item');
    }
    for (const p of props) { kinds.add(p.kind); assert.ok(['left', 'right'].includes(p.corner)); }
    counts.add(props.length);
  }
  assert.deepEqual([...kinds].sort(), ['lamp', 'mug', 'notebook', 'succulent'], 'all four item kinds come up');
  assert.deepEqual([...counts].sort(), [1, 2], 'both one-prop and two-prop desks come up');
  assert.deepEqual(resolveDeskProps({ projectId: null, empty: true }), [], 'empty desks stay bare');
  assert.notDeepEqual(
    resolveDeskProps({ projectId: 'proj_01', seatIndex: 0 }),
    resolveDeskProps({ projectId: 'proj_01', seatIndex: 1 }),
    'a parallel seat of the same project is dealt its own props',
  );

  const sim = buildSimState(makeProjects(16));
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const sprites = {};
  const sizes = { prop_mug: [19, 17], prop_succulent: [19, 23], prop_notebook: [32, 22], prop_lamp_day: [28, 36], prop_lamp_night: [46, 52] };
  for (const theme of ['dark', 'light']) {
    const ctx = createTrackingCtx();
    renderer.renderWorld(ctx, 2240, 1472, sim, identityCam(), { theme });
    const propDraws = ctx.calls.drawImage.filter((d) => /^prop:prop_/.test(d.name));
    assert.equal(propDraws.length, sim.floorplan.projectPods.reduce((n, pod) => n + resolveDeskProps(pod).length, 0));
    assert.equal(propDraws.some((d) => d.name === (theme === 'dark' ? 'prop:prop_lamp_day' : 'prop:prop_lamp_night')), false, 'lamp follows day / night');
    for (const d of propDraws) {
      assert.deepEqual([d.w, d.h], sizes[d.name.slice('prop:'.length)], `${d.name} draws at native size`);
      const pod = sim.floorplan.projectPods.find((p) => rectsOverlap(d, p.podRect) && d.x + d.w * 0.5 >= p.podRect.x && d.x + d.w * 0.5 <= p.podRect.x + p.podRect.w
        && d.y + d.h * 0.5 >= p.podRect.y && d.y + d.h * 0.5 <= p.podRect.y + p.podRect.h && !p.empty);
      assert.ok(pod, `${d.name} sits on an occupied desk`);
      const isLamp = d.name.includes('lamp');
      const onLeft = d.x + d.w * 0.5 < pod.podRect.x + pod.podRect.w * 0.5;
      if (isLamp) assert.equal(d.mirrored, onLeft, 'the lamp is mirrored only in the left corner');
      else assert.equal(d.mirrored, false);
      // Pixel-level: no solid prop pixel lands on the counter stand or on a monitor screen. (The night lamp's
      // faint glow halo, alpha < 128, may reach under the stand; the stand is painted later, on top of it.)
      const sprite = sprites[d.name] || (sprites[d.name] = readPngAlpha(`props/${d.name.slice('prop:'.length)}.png`));
      assert.deepEqual([sprite.w, sprite.h], [d.w, d.h]);
      const cr = pod.counterRect;
      let solid = 0;
      for (let py = 0; py < sprite.h; py += 1) {
        for (let px = 0; px < sprite.w; px += 1) {
          if (sprite.alphaAt(px, py) < 128) continue;
          solid += 1;
          const wx = d.x + (d.mirrored ? sprite.w - 1 - px : px) + 0.5;
          const wy = d.y + py + 0.5;
          const onStand = wx >= cr.x && wx <= cr.x + cr.w && wy >= cr.y && wy <= cr.y + cr.h;
          assert.equal(onStand, false, `${d.name} on ${pod.slotId} must not cover the counter stand`);
          assert.ok(wx >= pod.podRect.x && wx <= pod.podRect.x + pod.podRect.w, `${d.name} stays on its own desk`);
          if (pod.facing !== 'up') continue;
          for (const quad of NORTH_SCREEN_QUADS) {
            assert.equal(pointInScreenQuad(quad, pod.podRect, wx, wy), false, `${d.name} on ${pod.slotId} must not cover a monitor screen`);
          }
        }
      }
      assert.ok(solid > 40, `${d.name} has a solid body`);
      const slab = ctx.calls.fillRect.find((r) => r.x === cr.x && r.y === cr.y && r.w === cr.w && r.h === cr.h);
      assert.ok(slab && slab.seq > d.seq, `${pod.slotId} counter stand is painted after (on top of) the desk props`);
    }
  }
  renderer.dispose();
});

test('PR-3B counter stand: compact desk-front stand at zoom >= 0.6 only, sized to the reserved front-centre strip', () => {
  for (const stand of [POD_COUNTER_STAND.south, POD_COUNTER_STAND.north]) {
    assert.ok(Math.abs(stand.w / stand.h - 64 / 18) < 0.1, 'stand keeps the 64x18 proportions');
    assert.equal(stand.x + stand.w * 0.5, 92, 'stand is centred on the 184px desk');
    assert.ok(stand.w <= 84 && stand.h <= 24, 'stand stays compact');
  }
  const sim = buildSimState(makeProjects(6), { proj_02: 3 });
  for (const pod of sim.floorplan.projectPods) {
    if (pod.empty) { assert.equal(pod.counterRect, null); continue; }
    const stand = pod.facing === 'down' ? POD_COUNTER_STAND.south : POD_COUNTER_STAND.north;
    assert.deepEqual(pod.counterRect, { x: pod.podRect.x + stand.x, y: pod.podRect.y + stand.y, w: stand.w, h: stand.h });
  }

  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const detail = createTrackingCtx();
  renderer.renderWorld(detail, 2240, 1472, sim, identityCam(), { theme: 'dark' });
  for (const pod of sim.floorplan.projectPods.filter((p) => !p.empty)) {
    const name = detail.calls.fillText.find((t) => t.text === pod.projectId);
    assert.ok(name, `${pod.projectId} stand shows the project name`);
    const cr = pod.counterRect;
    assert.ok(name.x >= cr.x && name.x <= cr.x + cr.w && name.y >= cr.y && name.y <= cr.y + cr.h, 'name is drawn inside the stand');
    const digits = detail.calls.fillText.filter((t) => /^\d+$/.test(t.text) && t.x >= cr.x && t.x <= cr.x + cr.w && t.y >= cr.y && t.y <= cr.y + cr.h);
    assert.deepEqual(digits.map((t) => t.text), ['1', '1', pod.projectId === 'proj_02' ? '3' : '0'], 'active / queued / blocked counts');
    // Zero-radius slab: plain rects only
    assert.ok(detail.calls.fillRect.some((r) => r.x === cr.x && r.y === cr.y && r.w === cr.w && r.h === cr.h), 'stand slab is a hard-edged rect');
  }
  assert.equal(renderer.getFrameTelemetry().tier, 'detail');
  assert.deepEqual(renderer.getFrameTelemetry().beacons, [], 'no beacons while every desk is on screen at zoom >= 0.6');

  const pano = createTrackingCtx();
  renderer.renderWorld(pano, 1404, 772, sim, panoramaCam(), { theme: 'dark' });
  assert.equal(renderer.getFrameTelemetry().tier, 'panorama');
  const names = pano.calls.fillText.filter((t) => /^proj_\d+$/.test(t.text));
  assert.equal(names.length, 6, 'each project name is drawn exactly once (its beacon) in the panorama');
  assert.ok(names.every((t) => t.px >= 12), 'no world-space small type for projects below zoom 0.6');
  assert.equal(pano.calls.fillText.some((t) => t.px > 0 && t.px < 10 && /^proj_/.test(t.text)), false);
  renderer.dispose();
});

test('PR-3B tables: war / review table masks stay opaque (alpha 1.0) and still sort in front of the inner seat', () => {
  const sim = buildSimState(makeProjects(3));
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 2240, 1472, sim, identityCam(), { theme: 'light' });
  for (const id of ['v2_war_table', 'v2_review_table']) {
    const mask = DIORAMA_MASKS.find((m) => m.id === id);
    assert.equal(mask.alpha, undefined, `${id} carries no alpha override`);
    const draw = ctx.calls.drawImage.find((d) => d.name === `mask:${id}:day`);
    assert.ok(draw, `${id} is drawn`);
    assert.equal(draw.alpha, 1, `${id} is drawn at full alpha`);
    assert.deepEqual([draw.x, draw.y, draw.w, draw.h], [mask.x, mask.y, mask.w, mask.h], `${id} dirty-rect blit is pixel exact`);
  }
  const fplan = sim.floorplan;
  const cases = [
    ['dept:spec', 'v2_war_table', [[428, 400], [504, 400]]],
    ['dept:review', 'v2_review_table', [[1352, 418]]],
  ];
  for (const [roomId, maskId, expectedSeats] of cases) {
    const mask = DIORAMA_MASKS.find((m) => m.id === maskId);
    for (let si = 0; si < expectedSeats.length; si += 1) {
      const inner = fplan.roomsById[roomId].seats[si];
      assert.deepEqual([inner.seatPoint.wx, inner.seatPoint.wy], expectedSeats[si], `${roomId} inner seat[${si}] anchor`);
      assert.equal(inner.facing, 'down', `${roomId} inner seat[${si}] faces out`);
      assert.ok(inner.seatPoint.wy < mask.sortY, `${roomId} table draws over seated legs[${si}]`);
    }
  }
  assert.equal(RENDER_SRC.includes('globalAlpha = 0.8'), false);
  renderer.dispose();
});

test('PR-3B nameplates: variant by name width, status LED at (22,12), name centred in the slate field, day / night art', () => {
  const widthOf = (name) => textWidth(name, ROOM_PLAQUE.fontPx);
  for (const name of ['老闆室', '收發室', '景觀陽台']) {
    assert.equal(resolveRoomPlaqueVariant(widthOf(name)).id, 'compact', `${name} -> compact`);
  }
  for (const name of ['戰略會議室', '審查設計室', '休憩電視區', 'SRE 玻璃機房']) {
    assert.equal(resolveRoomPlaqueVariant(widthOf(name)).id, 'wide', `${name} -> wide`);
    assert.ok(widthOf(name) <= ROOM_PLAQUE.variants.wide.safeTextWidth, `${name} fits the wide text field`);
  }
  const { compact, wide } = ROOM_PLAQUE.variants;
  assert.deepEqual([compact.width, compact.safeTextWidth, wide.width, wide.safeTextWidth, ROOM_PLAQUE.height], [132, 86, 176, 130, 28]);
  assert.deepEqual([ROOM_PLAQUE.dotCenterX, ROOM_PLAQUE.dotCenterY, ROOM_PLAQUE.dotRadius], [22, 12, 2.3]);
  assert.deepEqual([ROOM_PLAQUE.textPadLeft, ROOM_PLAQUE.textPadRight, ROOM_PLAQUE.textCenterY], [30, 16, 12]);
  assert.ok(ROOM_PLAQUE.font.startsWith('700 11px'));
  assert.deepEqual(getRoomPlaqueRect({ x: 876, y: 298 }, compact), { x: 810, y: 298, w: 132, h: 28 });

  const sim = buildSimState(makeProjects(3));
  const fplan = sim.floorplan;
  const expected = [
    [fplan.roomsById.boss.plaqueAnchor, '老闆室', compact],
    [fplan.roomsById['dept:spec'].plaqueAnchor, '戰略會議室', wide],
    [fplan.roomsById['dept:review'].plaqueAnchor, '審查設計室', wide],
    [fplan.roomsById.lounge.plaqueAnchor, '休憩電視區', wide],
    [fplan.roomsById.lounge.balcony.plaqueAnchor, '景觀陽台', compact],
    [fplan.rooms.find((r) => r.wing === 'bottom_right').plaqueAnchor, 'SRE 玻璃機房', wide],
  ];
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  for (const [theme, suffix, color] of [['light', 'day', '#F8F4EA'], ['dark', 'night', '#F4EFE2']]) {
    const ctx = createTrackingCtx();
    renderer.renderWorld(ctx, 2240, 1472, sim, identityCam(), { theme });
    const plaqueDraws = ctx.calls.drawImage.filter((d) => /^prop:plaque_/.test(d.name));
    assert.equal(plaqueDraws.length, expected.length, 'one nameplate per room, none for project desks');
    for (const [anchor, title, variant] of expected) {
      const rect = getRoomPlaqueRect(anchor, variant);
      const art = plaqueDraws.find((d) => d.x === rect.x && d.y === rect.y);
      assert.ok(art, `${title} nameplate drawn at its anchor`);
      assert.equal(art.name, `prop:${variant.key}_${suffix}`, `${title} uses the ${variant.id} ${suffix} art`);
      assert.deepEqual([art.w, art.h], [variant.width, 28], `${title} art draws 1:1`);
      const text = ctx.calls.fillText.find((t) => t.text === title && t.px === 11);
      assert.ok(text, `${title} is written at 11px`);
      assert.ok(text.font.startsWith('700 11px'));
      assert.equal(text.fillStyle, color);
      assert.deepEqual([text.textAlign, text.textBaseline], ['center', 'middle']);
      assert.equal(text.y, rect.y + 12, `${title} is vertically centred at y = 12`);
      const fieldLeft = rect.x + 30;
      const fieldRight = rect.x + variant.width - 16;
      assert.equal(text.x, (fieldLeft + fieldRight) / 2, `${title} is centred in the text field`);
      const half = widthOf(title) / 2;
      assert.ok(text.x - half >= fieldLeft && text.x + half <= fieldRight, `${title} stays inside the text field`);
      assert.ok(text.x + half <= rect.x + variant.innerSlateRect[2], `${title} stays inside the slate`);
      assert.ok(ctx.calls.arcs.some((a) => a.x === rect.x + 22 && a.y === rect.y + 12 && a.r === 2.3), `${title} status LED sits in the bezel`);
    }
    // The old floating pill tags are gone: no room name is written in the legacy 10px tag font
    assert.equal(ctx.calls.fillText.some((t) => expected.some(([, title]) => title === t.text) && t.px !== 11), false);
  }
  renderer.dispose();

  // Before the art loads the same plaque is drawn as flat hard-edged rects, with the same LED and text placement
  const bare = createOfficeRenderer({ disableHdAssets: true });
  const fallback = createTrackingCtx();
  bare.renderWorld(fallback, 2240, 1472, sim, identityCam(), { theme: 'dark' });
  assert.equal(fallback.calls.drawImage.some((d) => /plaque/.test(d.name)), false);
  for (const [anchor, title, variant] of expected) {
    const rect = getRoomPlaqueRect(anchor, variant);
    const [sx0, sy0, sx1, sy1] = variant.innerSlateRect;
    assert.ok(
      fallback.calls.fillRect.some((r) => r.x === rect.x + sx0 && r.y === rect.y + sy0 && r.w === sx1 - sx0 && r.h === sy1 - sy0),
      `${title} fallback draws the slate field`,
    );
    assert.ok(fallback.calls.fillText.some((t) => t.text === title && t.y === rect.y + 12));
  }
  bare.dispose();

  // An over-long custom room name is cut with an ellipsis and never leaves the wide text field
  const longPack = { id: 'custom', rooms: { war: { label: '跨部門年度策略規劃與資源協調聯合指揮中心' } } };
  const longRenderer = createOfficeRenderer({ assets: makeMockAssets() });
  const longCtx = createTrackingCtx();
  longRenderer.renderWorld(longCtx, 2240, 1472, sim, identityCam(), { theme: 'dark', officePack: longPack });
  const cut = longCtx.calls.fillText.find((t) => t.px === 11 && t.text.startsWith('跨部門'));
  assert.ok(cut && cut.text.endsWith('…') && cut.text.length < longPack.rooms.war.label.length, 'long name is truncated');
  assert.ok(widthOf(cut.text) <= wide.safeTextWidth, 'truncated name fits the safe text width');
  longRenderer.dispose();
});

test('PR-3B zoom tiers: threshold at 0.6, panorama beacons >= 12px for every project, red only when blocked', () => {
  assert.equal(BEACON_ZOOM_THRESHOLD, 0.6);
  assert.ok(BEACON_FONT_PX >= 12);
  assert.equal(resolveZoomTier(0.59), 'panorama');
  assert.equal(resolveZoomTier(0.6), 'detail');
  assert.equal(resolveZoomTier(0.92), 'detail');

  const sim = buildSimState(makeProjects(6), { proj_02: 3, proj_05: 1 });
  const measure = (text) => textWidth(text, BEACON_FONT_PX);
  const layout = computeScreenBeacons({ fplan: sim.floorplan, simState: sim, cam: panoramaCam(), viewW: 1404, viewH: 772, measure });
  assert.equal(layout.tier, 'panorama');
  assert.equal(layout.emptyHint, null);
  assert.deepEqual(layout.beacons.map((b) => b.projectId).sort(), makeProjects(6), 'one beacon per project desk');
  for (const b of layout.beacons) {
    assert.equal(b.kind, 'pod');
    assert.ok(b.fontPx >= 12 && b.h >= 20, 'beacon type is at least 12px');
    assert.equal(b.roomId, `project:dev:${b.projectId}`);
    assert.equal(b.label, b.projectId);
    assert.equal(b.blocked, { proj_02: 3, proj_05: 1 }[b.projectId] || 0);
    assert.equal(b.countText, b.blocked > 0 ? `卡${b.blocked}` : '', 'project name + blocked count');
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1404 && b.y + b.h <= 772, 'beacon stays on screen');
    for (const k of ['x', 'y', 'w', 'h']) assert.equal(Number.isInteger(b[k]), true, 'beacon rect snaps to whole pixels');
  }
  for (let i = 0; i < layout.beacons.length; i += 1) {
    for (let j = i + 1; j < layout.beacons.length; j += 1) {
      assert.equal(rectsOverlap(layout.beacons[i], layout.beacons[j]), false, 'beacons never overlap');
    }
  }

  // At zoom >= 0.6 with every desk on screen nothing is drawn in screen space
  const detail = computeScreenBeacons({ fplan: sim.floorplan, simState: sim, cam: identityCam(), viewW: 2240, viewH: 1472, measure });
  assert.deepEqual([detail.tier, detail.beacons.length], ['detail', 0]);

  // Drawn exactly as laid out: red board + white type when blocked, quiet dark board otherwise, hard rects only
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 1404, 772, sim, panoramaCam(), { theme: 'dark' });
  const frame = renderer.getFrameTelemetry();
  assert.equal(frame.beacons.length, 6);
  for (const b of frame.beacons) {
    const board = ctx.calls.fillRect.find((r) => r.x === b.x && r.y === b.y && r.w === b.w && r.h === b.h);
    assert.ok(board, `${b.projectId} board is a plain rect at its layout position`);
    assert.equal(board.fillStyle, b.blocked > 0 ? '#c81e3a' : 'rgba(15, 21, 33, 0.92)');
    const label = ctx.calls.fillText.find((t) => t.text === b.label && t.px === 12);
    assert.ok(label && label.y > b.y && label.y < b.y + b.h, `${b.projectId} label is drawn inside its board at 12px`);
    assert.equal(label.fillStyle, b.blocked > 0 ? '#ffffff' : '#d5deea');
    if (b.blocked > 0) assert.ok(ctx.calls.fillText.some((t) => t.text === b.countText && t.px === 12 && t.y > b.y && t.y < b.y + b.h));
    assert.deepEqual(renderer.hitTestBeacon(b.x + b.w / 2, b.y + b.h / 2)?.roomId, b.roomId, 'hit-test uses the drawn rect');
  }
  assert.equal(renderer.hitTestBeacon(5, 5), null);
  frame.beacons[0].roomId = 'mutated';
  assert.notEqual(renderer.getFrameTelemetry().beacons[0].roomId, 'mutated', 'telemetry hands out copies');
  renderer.dispose();
  const screenPass = RENDER_SRC.slice(RENDER_SRC.indexOf('function drawScreenBeacons('), RENDER_SRC.indexOf('// Active / Lit Room Resolution Helper'));
  assert.equal(/drawRoundedBox|quadraticCurveTo|arcTo/.test(screenPass), false, 'beacons are zero-radius pixel boards');
});

test('PR-3B panorama: the small world-space type of this slice is hidden below zoom 0.6, the art and the data stay', () => {
  const task = (id, project) => ({ id, project, title: id });
  const review = { activeCount: 2, queuedCount: 0, blockedCount: 0, workingTasks: [task('T-1', 'atlas'), task('T-2', 'paper')], queuedTasks: [], blockedTasks: [] };
  const sim = buildSimState(makeProjects(6), { proj_02: 3 }, { 'dept:review': review });
  const sceneStats = { active: 1, queued: 2, blocked: 5, pending: 2 };
  const roomNames = ['老闆室', '戰略會議室', '審查設計室', '休憩電視區', '景觀陽台', 'SRE 玻璃機房'];
  const screenType = ['進行', '排隊', '卡住', '等你決定', '待審 2', 'atlas', 'paper'];
  const barColors = ['#34d399', '#38bdf8', '#fb7185', '#fbbf24'];
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });

  const detail = createTrackingCtx();
  renderer.renderWorld(detail, 2240, 1472, sim, identityCam(), { theme: 'dark', sceneStats });
  for (const text of [...roomNames, ...screenType]) {
    assert.ok(detail.calls.fillText.some((t) => t.text === text), `"${text}" is written at zoom >= 0.6`);
  }

  const pano = createTrackingCtx();
  renderer.renderWorld(pano, 1404, 772, sim, panoramaCam(), { theme: 'dark', sceneStats });
  for (const text of [...roomNames, ...screenType]) {
    assert.equal(pano.calls.fillText.some((t) => t.text === text), false, `"${text}" is hidden below zoom 0.6`);
  }
  // What is still written under 12px is the older signage only: company sign subtitle, lounge TV, floor tag
  const small = pano.calls.fillText.filter((t) => t.px < 12).map((t) => t.text);
  assert.ok(small.every((text) => /^(F\d+|SOFTWARE FACTORY|LO-FI CINEMA .*|YouTube .*)$/.test(text)), JSON.stringify(small));
  // The building keeps its nameplates (plate + status LED), the display its bars, the whiteboard its chips
  assert.equal(pano.calls.drawImage.filter((d) => /^prop:plaque_/.test(d.name)).length, 6);
  assert.equal(pano.calls.arcs.filter((a) => a.r === 2.3).length, 6);
  // (the spy records screen-space rects: the 4px bars are 2px tall at zoom 0.5)
  const bars = pano.calls.fillRect.filter((r) => Math.abs(r.h - 2) < 1e-9 && barColors.includes(r.fillStyle));
  assert.deepEqual(bars.map((r) => r.fillStyle), barColors);
  assert.deepEqual(bars.map((r) => Math.round(r.w * 2)), [1, 2, 5, 2].map((n) => Math.max(2, Math.round((WAR_SCREEN_RECT.w - 12 - 88) * (n / 10)))));
  assert.equal(pano.calls.strokeRect.length >= 2, true);
  // ... and the numbers are still there for anything that reads the frame
  const frame = renderer.getFrameTelemetry();
  assert.deepEqual(frame.warBoard, { ...sceneStats, total: 10, source: 'summary' });
  assert.deepEqual(frame.reviewBoard.entries.map((e) => e.project), ['atlas', 'paper']);
  renderer.dispose();
});

test('PR-3B beacons: overlapping beacons are staggered vertically instead of piling up', () => {
  const longNames = ['alpha-platform-core', 'alpha-platform-edge', 'alpha-platform-data', 'alpha-platform-mesh', 'beta-console', 'beta-gateway', 'beta-storage', 'beta-runtime'];
  const blocked = Object.fromEntries(longNames.map((n, i) => [n, i + 1]));
  const sim = buildSimState(longNames, blocked);
  const cam = createCameraState({ worldW: 2240, worldH: 1472, viewW: 1100, viewH: 700, x: 1120, y: 736, zoom: 0.4 });
  const measure = (text) => textWidth(text, BEACON_FONT_PX);
  const layout = computeScreenBeacons({ fplan: sim.floorplan, simState: sim, cam, viewW: 1100, viewH: 700, measure });
  assert.equal(layout.beacons.length, 8);
  // Neighbouring desks are ~78px apart on screen here while every board is wider than that
  assert.ok(layout.beacons.every((b) => b.w > 78), 'boards are wider than the desk pitch, so they would collide');
  for (let i = 0; i < layout.beacons.length; i += 1) {
    for (let j = i + 1; j < layout.beacons.length; j += 1) {
      assert.equal(rectsOverlap(layout.beacons[i], layout.beacons[j]), false, `${layout.beacons[i].label} / ${layout.beacons[j].label} must not overlap`);
    }
  }
  assert.ok(new Set(layout.beacons.map((b) => b.y)).size > 2, 'collisions are resolved by moving boards to other rows');
  assert.ok(layout.beacons.every((b) => b.label.endsWith('…') || measure(b.label) <= 96), 'long names are cut to the board width');
});

test('PR-3B beacons: a blocked project outside the view gets an arrow on the nearest edge at any zoom', () => {
  const sim = buildSimState(makeProjects(3), { proj_02: 4 });
  const fplan = sim.floorplan;
  const measure = (text) => textWidth(text, BEACON_FONT_PX);
  const pod = fplan.roomsById['project:dev:proj_02'].podRect;
  const podCx = pod.x + pod.w / 2;
  const podCy = pod.y + pod.h / 2;
  // [camera centre, expected edge]: look away from the desk in each direction at the default 0.92 zoom
  const views = [
    [{ x: podCx + 900, y: podCy }, 'left'],
    [{ x: podCx - 1300, y: podCy }, 'right'],
    [{ x: podCx, y: podCy + 700 }, 'up'],
    [{ x: podCx, y: podCy - 700 }, 'down'],
  ];
  for (const [centre, dir] of views) {
    const cam = { worldW: 2240, worldH: 1472, viewW: 1000, viewH: 600, x: centre.x, y: centre.y, zoom: 0.92 };
    const layout = computeScreenBeacons({ fplan, simState: sim, cam, viewW: 1000, viewH: 600, measure });
    assert.equal(layout.tier, 'detail');
    const edge = layout.beacons.filter((b) => b.kind === 'edge');
    assert.deepEqual(edge.map((b) => [b.projectId, b.dir, b.blocked, b.countText]), [['proj_02', dir, 4, '卡4']], `arrow on the ${dir} edge`);
    const b = edge[0];
    assert.ok(b.fontPx >= 12);
    if (dir === 'left') assert.equal(b.x, 8);
    if (dir === 'right') assert.equal(b.x + b.w, 1000 - 8);
    if (dir === 'up') assert.equal(b.y, 8);
    if (dir === 'down') assert.equal(b.y + b.h, 600 - 8);
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1000 && b.y + b.h <= 600, 'arrow stays on screen');
    // Calm projects that are off screen stay silent
    assert.equal(layout.beacons.some((x) => x.projectId !== 'proj_02' && x.kind === 'edge'), false);
  }

  // Back on screen at zoom >= 0.6: no arrow, no beacon
  const onCam = { worldW: 2240, worldH: 1472, viewW: 1000, viewH: 600, x: podCx, y: podCy, zoom: 0.92 };
  assert.deepEqual(computeScreenBeacons({ fplan, simState: sim, cam: onCam, viewW: 1000, viewH: 600, measure }).beacons, []);

  // An overlay panel that hugs the right edge (an open drawer) pushes the arrow inside it; a corner widget is avoided
  const rightCam = { worldW: 2240, worldH: 1472, viewW: 1000, viewH: 600, x: podCx - 1300, y: podCy, zoom: 0.92 };
  const drawer = { x: 620, y: 0, w: 380, h: 600 };
  const withDrawer = computeScreenBeacons({ fplan, simState: sim, cam: rightCam, viewW: 1000, viewH: 600, measure, obstacles: [drawer] }).beacons[0];
  assert.ok(withDrawer.x + withDrawer.w <= drawer.x, 'arrow sits left of the open drawer');
  const free = computeScreenBeacons({ fplan, simState: sim, cam: rightCam, viewW: 1000, viewH: 600, measure }).beacons[0];
  const widget = { x: free.x - 20, y: free.y - 10, w: free.w + 40, h: free.h + 20 };
  const dodged = computeScreenBeacons({ fplan, simState: sim, cam: rightCam, viewW: 1000, viewH: 600, measure, obstacles: [widget] }).beacons[0];
  assert.equal(rectsOverlap(dodged, widget), false, 'arrow steps off a widget in its way');

  // A real drawer floats a few px off the edge and stops short of the bottom: a bottom-edge arrow whose own spot is
  // in the drawer's column has no free row there, so it slides along the edge to the nearest clear column
  const belowCam = { worldW: 2240, worldH: 1472, viewW: 1404, viewH: 772, x: podCx - 380, y: podCy - 520, zoom: 1.39 };
  const floating = { x: 1004, y: 2, w: 396, h: 768 };
  const natural = computeScreenBeacons({ fplan, simState: sim, cam: belowCam, viewW: 1404, viewH: 772, measure }).beacons[0];
  assert.deepEqual([natural.kind, natural.dir], ['edge', 'down']);
  assert.equal(rectsOverlap(natural, floating), true, 'with nothing in the way the arrow would sit in the drawer column');
  const pushed = computeScreenBeacons({ fplan, simState: sim, cam: belowCam, viewW: 1404, viewH: 772, measure, obstacles: [floating] }).beacons[0];
  assert.deepEqual([pushed.kind, pushed.dir, pushed.y], ['edge', 'down', natural.y], 'still a bottom-edge arrow');
  assert.equal(rectsOverlap(pushed, floating), false, 'pushed clear of the drawer');
  assert.ok(pushed.x + pushed.w <= floating.x && pushed.x + pushed.w >= floating.x - 8, 'right beside the drawer, not across the screen');
  assert.equal(pushed.tipX, Math.round(pushed.x + pushed.w / 2), 'the arrow tip follows the board');
  // A panel on the bottom edge that is not docked to a side (a widget, a popover): the arrow stays on the bottom
  // edge and slides to the nearest clear side of it instead of floating up into the scene
  const midPanel = { x: natural.x - 120, y: 300, w: 320, h: 472 };
  const slid = computeScreenBeacons({ fplan, simState: sim, cam: belowCam, viewW: 1404, viewH: 772, measure, obstacles: [midPanel] }).beacons[0];
  assert.equal(rectsOverlap(slid, midPanel), false);
  assert.deepEqual([slid.dir, slid.y, slid.x], ['down', natural.y, midPanel.x - slid.w - 4]);
  // A side arrow in front of a small widget still steps along its own edge (vertically), as before
  assert.deepEqual([dodged.dir, dodged.x], ['right', free.x]);
  assert.notEqual(dodged.y, free.y);

  // The renderer draws the arrow as a filled path (no glyph) and hit-tests it
  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 1000, 600, sim, rightCam, { theme: 'dark' });
  const drawn = renderer.getFrameTelemetry().beacons;
  assert.deepEqual(drawn.map((b) => [b.kind, b.dir, b.projectId]), [['edge', 'right', 'proj_02']]);
  assert.deepEqual(renderer.hitTestBeacon(drawn[0].x + 4, drawn[0].y + 4)?.roomId, 'project:dev:proj_02');
  assert.equal(findBeaconAt(drawn, drawn[0].x - 3, drawn[0].y), null);
  assert.ok(ctx.calls.fillText.some((t) => t.text === 'proj_02' && t.px === 12));
  renderer.dispose();
});

test('PR-3B empty state: one restrained hint in the middle of the stage only when there is nothing at all', () => {
  const measure = (text) => textWidth(text, BEACON_FONT_PX);
  const empty = buildSimState([]);
  const layout = computeScreenBeacons({ fplan: empty.floorplan, simState: empty, cam: panoramaCam(), viewW: 1404, viewH: 772, measure });
  assert.deepEqual([layout.beacons.length, layout.emptyHint], [0, OFFICE_EMPTY_HINT]);

  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 1404, 772, empty, panoramaCam(), { theme: 'dark' });
  const hint = ctx.calls.fillText.filter((t) => t.text === OFFICE_EMPTY_HINT);
  assert.equal(hint.length, 1, 'a single line');
  assert.deepEqual([hint[0].textAlign, Math.round(hint[0].x), Math.abs(hint[0].y - 386) <= 1], ['center', 702, true], 'centred on the stage');
  assert.equal(renderer.getFrameTelemetry().emptyHint, OFFICE_EMPTY_HINT);

  // An empty office boots at the default 0.92 zoom, not in the panorama: the hint is there too
  const bootCam = () => createCameraState({ worldW: 2240, worldH: 1472, viewW: 1404, viewH: 772, x: 1120, y: 736, zoom: 0.92 });
  const boot = computeScreenBeacons({ fplan: empty.floorplan, simState: empty, cam: bootCam(), viewW: 1404, viewH: 772, measure });
  assert.deepEqual([boot.tier, boot.beacons.length, boot.emptyHint], ['detail', 0, OFFICE_EMPTY_HINT]);
  const bootCtx = createTrackingCtx();
  renderer.renderWorld(bootCtx, 1404, 772, empty, bootCam(), { theme: 'light' });
  const bootHint = bootCtx.calls.fillText.filter((t) => t.text === OFFICE_EMPTY_HINT);
  assert.equal(bootHint.length, 1);
  assert.deepEqual([bootHint[0].textAlign, Math.round(bootHint[0].x), Math.abs(bootHint[0].y - 386) <= 1, bootHint[0].px >= 12], ['center', 702, true, true]);

  // Tasks waiting in a department room, or any project on the floor: no hint
  const deptOnly = buildSimState([], {}, { 'dept:spec': { activeCount: 0, queuedCount: 2, blockedCount: 0 } });
  assert.equal(computeScreenBeacons({ fplan: deptOnly.floorplan, simState: deptOnly, cam: panoramaCam(), viewW: 1404, viewH: 772, measure }).emptyHint, null);
  const idleProject = buildSimState(['solo'], {}, { 'project:dev:solo': { activeCount: 0, queuedCount: 0, blockedCount: 0 } });
  assert.equal(computeScreenBeacons({ fplan: idleProject.floorplan, simState: idleProject, cam: panoramaCam(), viewW: 1404, viewH: 772, measure }).emptyHint, null);
  renderer.dispose();
});

test('PR-3B war display: four labelled live counts from the Boss-console summary, bars sized by share', () => {
  const sim = buildSimState(makeProjects(3), { proj_01: 2 });
  const fplan = sim.floorplan;
  // Without a summary the display totals the rooms on the floor and still shows the pending count it was handed
  assert.deepEqual(resolveWarBoardStats(fplan, sim, { sceneStats: { pending: 4 } }), { active: 3, queued: 3, blocked: 2, pending: 4, total: 12, source: 'floor' });
  assert.deepEqual(resolveWarBoardStats(fplan, sim, {}), { active: 3, queued: 3, blocked: 2, pending: 0, total: 8, source: 'floor' });
  // With the summary the four numbers are exactly the ones the Boss console shows
  const sceneStats = { active: 1, queued: 2, blocked: 5, pending: 2 };
  assert.deepEqual(resolveWarBoardStats(fplan, sim, { sceneStats }), { ...sceneStats, total: 10, source: 'summary' });
  assert.deepEqual(resolveWarBoardStats(fplan, sim, { sceneStats: { active: -3, queued: 'x', blocked: 1, pending: 2.9 } }).source, 'floor', 'a broken summary falls back');

  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 2240, 1472, sim, identityCam(), { theme: 'dark', sceneStats });
  assert.deepEqual(renderer.getFrameTelemetry().warBoard, { ...sceneStats, total: 10, source: 'summary' });
  const inScreen = (t) => t.x >= WAR_SCREEN_RECT.x && t.x <= WAR_SCREEN_RECT.x + WAR_SCREEN_RECT.w
    && t.y >= WAR_SCREEN_RECT.y && t.y <= WAR_SCREEN_RECT.y + WAR_SCREEN_RECT.h;
  const texts = ctx.calls.fillText.filter(inScreen);
  const rows = [['進行', '1'], ['排隊', '2'], ['卡住', '5'], ['等你決定', '2']];
  const labels = texts.filter((t) => rows.some(([l]) => l === t.text));
  assert.deepEqual(labels.map((t) => t.text), rows.map(([l]) => l), 'four labelled rows, top to bottom');
  assert.ok(labels.every((t) => t.px >= 11), 'labels are at least 11px in world space');
  const barTrackW = WAR_SCREEN_RECT.w - 12 - 88;
  for (const [label, value] of rows) {
    const l = labels.find((t) => t.text === label);
    const num = texts.find((t) => t.text === value && Math.abs(t.y - l.y) < 0.01 && t.textAlign === 'right');
    assert.ok(num && num.px >= 11, `${label} shows ${value} on its own row at >= 11px`);
    const fill = ctx.calls.fillRect.find((r) => r.fillStyle === num.fillStyle && r.h === 4 && Math.abs(r.y - (l.y + 7)) < 0.01);
    assert.ok(fill, `${label} bar is drawn under its row`);
    assert.equal(fill.w, Math.max(2, Math.round(barTrackW * (Number(value) / 10))), `${label} bar length is its share of the total`);
  }
  assert.ok(ctx.calls.clips >= 2, 'display content stays clipped inside the bezel');

  // A zero count draws its number but no bar fill
  const zeroCtx = createTrackingCtx();
  renderer.renderWorld(zeroCtx, 2240, 1472, sim, identityCam(), { theme: 'dark', sceneStats: { active: 0, queued: 0, blocked: 0, pending: 0 } });
  assert.equal(zeroCtx.calls.fillText.filter(inScreen).filter((t) => t.text === '0').length, 4);
  assert.equal(zeroCtx.calls.fillRect.some((r) => r.h === 4 && ['#34d399', '#38bdf8', '#fb7185', '#fbbf24'].includes(r.fillStyle)), false);
  renderer.dispose();
});

test('PR-3B review whiteboard: up to five real pending-review tasks by project, in drawer order, with a standby state', () => {
  const task = (id, project) => ({ id, project, title: `task ${id}` });
  const reviewMetrics = {
    activeCount: 2,
    queuedCount: 3,
    blockedCount: 2,
    workingTasks: [task('T-1', 'atlas'), task('T-2', 'paper')],
    queuedTasks: [task('T-3', 'clay'), task('T-4', 'atlas'), task('T-5', '')],
    blockedTasks: [task('T-6', 'orbit'), task('T-7', 'clay')],
  };
  const sim = buildSimState(makeProjects(3), {}, { 'dept:review': reviewMetrics });
  const board = resolveReviewBoardEntries(sim.floorplan, sim);
  assert.equal(REVIEW_BOARD_MAX_ENTRIES, 5);
  assert.deepEqual([board.roomId, board.total], ['dept:review', 7]);
  assert.deepEqual(board.entries, [
    { taskId: 'T-1', project: 'atlas', state: 'working' },
    { taskId: 'T-2', project: 'paper', state: 'working' },
    { taskId: 'T-3', project: 'clay', state: 'queued' },
    { taskId: 'T-4', project: 'atlas', state: 'queued' },
    { taskId: 'T-5', project: '未分類', state: 'queued' },
  ]);

  const renderer = createOfficeRenderer({ assets: makeMockAssets() });
  const ctx = createTrackingCtx();
  renderer.renderWorld(ctx, 2240, 1472, sim, identityCam(), { theme: 'light' });
  const onBoard = (t) => t.x >= REVIEW_BOARD_RECT.x && t.x <= REVIEW_BOARD_RECT.x + REVIEW_BOARD_RECT.w
    && t.y >= REVIEW_BOARD_RECT.y && t.y <= REVIEW_BOARD_RECT.y + REVIEW_BOARD_RECT.h;
  const texts = ctx.calls.fillText.filter(onBoard);
  assert.deepEqual(texts.filter((t) => t.textAlign === 'center').map((t) => t.text), ['atlas', 'paper', 'clay', 'atlas', '未分類']);
  assert.ok(texts.every((t) => t.px >= 11), 'whiteboard type is at least 11px in world space');
  assert.ok(texts.some((t) => t.text === '待審 7 · 顯示 5'), 'header counts every pending task');
  assert.deepEqual(renderer.getFrameTelemetry().reviewBoard, board);

  // Nothing waiting: a short standby line instead of decorative nodes
  const idle = buildSimState(makeProjects(3), {}, { 'dept:review': { activeCount: 0, queuedCount: 0, blockedCount: 0, workingTasks: [], queuedTasks: [], blockedTasks: [] } });
  assert.deepEqual(resolveReviewBoardEntries(idle.floorplan, idle), { roomId: 'dept:review', total: 0, entries: [] });
  const idleCtx = createTrackingCtx();
  renderer.renderWorld(idleCtx, 2240, 1472, idle, identityCam(), { theme: 'light' });
  assert.deepEqual(idleCtx.calls.fillText.filter(onBoard).map((t) => t.text), ['待審 0', '目前無待審 · 待命']);
  assert.deepEqual(resolveReviewBoardEntries(null, null), { roomId: null, total: 0, entries: [] });
  renderer.dispose();
});

test('PR-3B view wiring: beacon hit wins the canvas click, flies to the room and opens the drawer on the blocked tab', () => {
  const pointerUp = VIEW_SRC.slice(VIEW_SRC.indexOf('function onStagePointerUp('), VIEW_SRC.indexOf('function onStageDblClick('));
  const beaconIdx = pointerUp.indexOf('renderer.hitTestBeacon(pt.x, pt.y)');
  const branchIdx = pointerUp.indexOf('if (beacon) {');
  assert.ok(beaconIdx >= 0 && branchIdx > beaconIdx, 'pointer-up looks for a beacon');
  for (const worldBranch of ["hit.kind === 'lounge_tv'", 'hit.stackKind && hit.room', 'hit.station && !hit.agent', 'if (hit.agent && selectAgent(hit.agent.id))', 'if (hit.room)']) {
    assert.ok(pointerUp.indexOf(worldBranch) > branchIdx, `beacon branch runs before the world branch: ${worldBranch}`);
  }
  const branch = pointerUp.slice(branchIdx, pointerUp.indexOf('return;', branchIdx));
  assert.ok(branch.includes('flyCameraToRoom(beacon.roomId)'));
  assert.ok(branch.includes("openRoomDrawer(beacon.roomId, beacon.blocked > 0 ? 'blocked' : undefined)"));
  // ... and the tab the drawer was opened on reaches the task list, which marks it (the row order itself is fixed)
  assert.ok(VIEW_SRC.includes('focusBucket: drawerTab'));
  // The War Room display gets the Boss-console summary, and the snapshot exposes what the frame drew
  assert.ok(VIEW_SRC.includes('sceneStats: resolveSceneStats()'));
  assert.ok(/blocked: Number\(summary\.blocked_total\)/.test(VIEW_SRC) && /pending,\n/.test(VIEW_SRC));
  assert.ok(VIEW_SRC.includes('frame: renderer.getFrameTelemetry()'));
});
