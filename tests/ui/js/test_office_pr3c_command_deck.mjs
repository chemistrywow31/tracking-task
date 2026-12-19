// PR-3C zero-radius pixel shell, right-docked Command Deck, seat push-in, docked status card and briefing dialogue
// for tt Office World.
// Run directly: node --test tests/ui/js/test_office_pr3c_command_deck.mjs
//
// Locks the PR-3C conditions that are checkable without a browser:
//   - office.css: no rounded corner outside the two round status dots, no blurred shadow outside the sign-style
//     preview, no backdrop blur, three text sizes only (11 / 12.5 / 14px)
//   - the room drawer and the Command Deck share one flush-right, full-height shell; the deck is 420px wide
//   - the status card is docked by CSS at the numbers office-view.js uses for its own geometry
//   - the pure calculations: dock box, decision digest, talk target order, walk-first distance, seat camera pose,
//     easing, one-line briefing, the E label table
//   - wiring that must not regress: M toggles the minimap (no full-map modal), a click on a character selects it
//     and never opens the dialogue, project cards never close the deck, the dialogue is a draft-keeping textarea
// Pixel-level behaviour (real layout, camera motion, mouse and keyboard) lives in office_e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOT_TALK_REACH_PX,
  BRIEFING_LINE_JOINER,
  BRIEFING_MAX_CHARS,
  COMMAND_DECK_WIDTH_PX,
  DECK_ATTENTION_PREVIEW,
  E_CARD_ACTIONS,
  SEAT_PUSH_MIN_ZOOM,
  SEAT_PUSH_MS,
  STATUS_DOCK,
  easeInOutCubic,
  flattenBriefing,
  formatDecisionSummary,
  resolveBotTalkPlan,
  resolveOfficeEAction,
  resolveSeatCameraPose,
  resolveStatusDockRect,
  resolveTalkTarget,
  unifyStatusTerms,
} from '../../../src/tt/ui/static/office/office-view.js';
import { CAMERA_LIMITS } from '../../../src/tt/ui/static/office/office-camera.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OFFICE_DIR = resolve(HERE, '../../../src/tt/ui/static/office');
const VIEW_SRC = readOfficeViewFamily();
const CARDS_SRC = readFileSync(resolve(OFFICE_DIR, 'office-cards.js'), 'utf8');
const OFFICE_CSS = readFileSync(resolve(OFFICE_DIR, 'office.css'), 'utf8');

// ---------------------------------------------------------------- tiny CSS reader

// Flat list of { selector, decls: [[prop, value]] }, with the rules inside @media blocks lifted to the top level.
function parseCssRules(css) {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const walk = (text) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') depth -= 1;
        j += 1;
      }
      const selector = text.slice(i, open).trim().replace(/\s+/g, ' ');
      const body = text.slice(open + 1, j - 1);
      if (selector.startsWith('@media') || selector.startsWith('@supports')) {
        walk(body);
      } else if (!selector.startsWith('@')) {
        const decls = body.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
          const cut = d.indexOf(':');
          return [d.slice(0, cut).trim(), d.slice(cut + 1).trim().replace(/\s+/g, ' ')];
        });
        rules.push({ selector, decls });
      }
      i = j;
    }
  };
  walk(src);
  return rules;
}

const RULES = parseCssRules(OFFICE_CSS);
const declsOf = (selector) => RULES.filter((r) => r.selector === selector).flatMap((r) => r.decls);
const valueOf = (selector, prop) => {
  const hit = declsOf(selector).filter(([p]) => p === prop);
  return hit.length ? hit[hit.length - 1][1] : undefined;
};
const sliceBetween = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `source has ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `source has ${to} after ${from}`);
  return src.slice(a, b);
};
// Splits "a, b(c, d), e" on the top-level commas only
const splitLayers = (value) => {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
};
// Offset-x, offset-y, blur, spread of one shadow layer, with colours and keywords taken out
const shadowLengths = (layer) => {
  let flat = layer;
  while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, ' ');
  return flat.split(/\s+/).filter((tok) => /^-?\d*\.?\d+(px)?$/.test(tok)).map((tok) => parseFloat(tok));
};

// ---------------------------------------------------------------- 1. zero-radius pixel shell (office.css)

const ROUND_ALLOWED = ['.of-tv-live-dot', '.of-mmatrix-dot']; // pure round status dots
const SOFT_SHADOW_ALLOWED = /^\.of-sign-preview/; // the sign-style preview shows the sign's own neon / metal look

test('PR-3C css: every border-radius is 0 except the two round status dots', () => {
  assert.ok(RULES.length > 400, 'office.css parsed');
  const radiusDecls = RULES.flatMap((r) => r.decls
    .filter(([prop]) => /^border(-(top|bottom)-(left|right))?-radius$/.test(prop))
    .map(([prop, value]) => ({ selector: r.selector, prop, value })));
  assert.ok(radiusDecls.length >= 30, 'the shell states its square corners explicitly');
  const rounded = radiusDecls.filter((d) => !/^0(px)?$/.test(d.value));
  assert.deepEqual(rounded.map((d) => d.selector).sort(), [...ROUND_ALLOWED].sort());
  for (const d of rounded) assert.equal(d.value, '50%', `${d.selector} is a pure round dot`);
  // No rounded shape smuggled in through another property either
  assert.equal(/clip-path\s*:\s*(circle|ellipse|inset\([^)]*round)/.test(OFFICE_CSS), false);
});

test('PR-3C css: hard pixel shadows only: no blur, no backdrop filter, no soft diffuse panel shadow', () => {
  assert.equal(/backdrop-filter/.test(OFFICE_CSS), false, 'no backdrop blur anywhere');
  assert.equal(/filter\s*:\s*[^;]*blur\(/.test(OFFICE_CSS), false, 'no blur filter');
  assert.equal(/0 16px 38px|0 14px 30px/.test(OFFICE_CSS), false, 'the old diffuse panel shadows are gone');
  assert.equal(/--of-popover-shadow|--of-select-shadow/.test(OFFICE_CSS), false, 'soft shadow tokens are gone');
  const shadowDecls = RULES.flatMap((r) => r.decls
    .filter(([prop]) => prop === 'box-shadow' || prop === '--of-shadow' || prop === '--of-shadow-lg')
    .map(([prop, value]) => ({ selector: r.selector, prop, value })));
  assert.ok(shadowDecls.length >= 20);
  const blurred = [];
  for (const d of shadowDecls) {
    if (d.value === 'none' || /^var\(--of-shadow(-lg)?\)$/.test(d.value)) continue;
    if (d.selector.split(',').every((s) => SOFT_SHADOW_ALLOWED.test(s.trim()))) continue;
    for (const layer of splitLayers(d.value)) {
      const lens = shadowLengths(layer);
      if (lens.length >= 3 && lens[2] > 0) blurred.push(`${d.selector} { ${d.prop}: ${d.value} }`);
    }
  }
  assert.deepEqual(blurred, []);
  // The two shadow tokens are offset-only in both themes
  for (const token of ['--of-shadow', '--of-shadow-lg']) {
    const defs = RULES.flatMap((r) => r.decls.filter(([prop]) => prop === token).map(([, value]) => value));
    assert.equal(defs.length, 2, `${token} is defined for the night and the day theme`);
    for (const def of defs) assert.match(def, /^\dpx \dpx 0 rgba\(/);
  }
});

test('PR-3C css: three text sizes only: 11px, 12.5px and 14px', () => {
  const sizes = RULES.flatMap((r) => r.decls.filter(([prop]) => prop === 'font-size').map(([, value]) => ({ selector: r.selector, value })));
  assert.ok(sizes.length >= 100);
  const off = sizes.filter((d) => !['11px', '12.5px', '14px'].includes(d.value));
  assert.deepEqual(off, []);
  assert.equal(/font\s*:\s*[^;]*\d+(\.\d+)?px/.test(OFFICE_CSS), false, 'no size hidden in a font shorthand');
});

// ---------------------------------------------------------------- 2. Command Deck & drawer shell

test('PR-3C css: the room drawer and the Command Deck share one flush-right full-height shell; the deck is 420px wide', () => {
  const SHELL = '.of-drawer, .of-boss-hud';
  assert.equal(valueOf(SHELL, 'position'), 'absolute');
  for (const edge of ['right', 'bottom']) assert.equal(valueOf(SHELL, edge), '0', `${edge}: 0`);
  // PR-3D: the shell starts right under the floating top boards instead of at the very top of the stage
  assert.equal(valueOf(SHELL, 'top'), 'var(--tt-deck-clear, 56px)');
  assert.equal(valueOf(SHELL, 'border-top'), '2px solid var(--of-border-hi)');
  assert.equal(valueOf(SHELL, 'border-left'), '2px solid var(--of-border-hi)');
  assert.equal(valueOf(SHELL, 'border-radius'), '0');
  assert.equal(valueOf(SHELL, 'box-shadow'), 'var(--of-shadow-lg)');
  assert.equal(COMMAND_DECK_WIDTH_PX, 420);
  assert.equal(valueOf('.of-boss-hud', 'width'), `${COMMAND_DECK_WIDTH_PX}px`);
  assert.equal(valueOf('.of-drawer', 'width'), '380px');
  // Neither panel floats any more: no inset, no left dock, no height cap
  for (const sel of ['.of-boss-hud', '.of-drawer']) {
    for (const prop of ['max-height', 'top', 'right', 'bottom', 'transform']) {
      assert.equal(valueOf(sel, prop), undefined, `${sel} does not override ${prop}`);
    }
  }
  assert.equal(/\.of-boss-hud\[data-dock/.test(OFFICE_CSS), false, 'no left / right floating dock variants');
  // Floating pieces step aside by the width of whichever panel is open
  assert.equal(valueOf('.of-stage-wrap', '--of-side-w'), '0px');
  assert.equal(valueOf('.of-stage-wrap.has-drawer', '--of-side-w'), '380px');
  assert.equal(valueOf('.of-stage-wrap.has-boss-hud', '--of-side-w'), `${COMMAND_DECK_WIDTH_PX}px`);
  assert.equal(valueOf('.of-minimap-box', 'right'), 'calc(var(--of-side-w) + 12px)');
  // KPI strip: five tiles on one row, the duration tile a little wider so its unit is never cut
  assert.equal(valueOf('.of-exec-kpis', 'grid-template-columns'), 'repeat(4, minmax(0, 1fr)) minmax(0, 1.35fr)');
});

test('PR-3C view: the deck and the drawer never show together, and nothing in the deck closes it on a project click', () => {
  const openDeck = sliceBetween(VIEW_SRC, 'function openBossHud(', 'function closeBossHud(');
  assert.ok(/drawerRoomId = null;/.test(openDeck), 'opening the deck folds the drawer');
  const openDrawer = sliceBetween(VIEW_SRC, 'function openRoomDrawer(', 'function closeRoomDrawer(');
  assert.ok(/bossHudOpen = false;/.test(openDrawer), 'opening the drawer folds the deck');
  // Project cards, group rows and load rows fly the camera; only the deck's own close button closes it
  const fly = sliceBetween(VIEW_SRC, 'function flyToProjectFromDeck(', 'function renderBossHud(');
  assert.ok(fly.includes('flyCameraToRoom(targetRoom.id'));
  assert.equal(/closeBossHud|openRoomDrawer|bossHudOpen = false/.test(fly), false);
  const deck = sliceBetween(VIEW_SRC, 'function renderBossHud(', '// ---------------- Boss Paper-Doll Customizer Popover');
  assert.equal((deck.match(/closeBossHud/g) || []).length, 1, 'closeBossHud is wired to the close button only');
  assert.ok(deck.includes("closeBtn.addEventListener('click', closeBossHud)"));
  assert.equal(/openRoomDrawer\(/.test(deck), false, 'no deck row opens the drawer (which would fold the deck)');
  assert.ok(deck.includes("btn.addEventListener('click', () => flyToProjectFromDeck(p.id, p.label))"));
  // Three blocks, top to bottom, then the two fold rows and the pinned quick dispatch
  const order = ["makeSection('decide', '等你決定'", "makeSection('health', '專案健康'", "makeFold('groups', '需求群組'", "makeFold('load', '科室負荷'", "'快速開單'"];
  const at = order.map((needle) => deck.indexOf(needle));
  assert.ok(at.every((idx, i) => idx >= 0 && (i === 0 || idx > at[i - 1])), `deck blocks in order: ${at.join(',')}`);
  assert.ok(deck.includes('grid.append(decide.panel, health.panel, groupFold, loadFold)'));
  assert.ok(deck.includes('bossHudEl.append(head, tabBar, kpiStrip, scrollWrap, dispatchForm)'));
  assert.ok(deck.includes("toggle.setAttribute('aria-expanded', String(open))"));
  assert.equal(DECK_ATTENTION_PREVIEW, 4);
  // Quick dispatch names its destinations through the office type, never with the pipeline's default room names
  assert.ok(deck.includes("getRoomPackMeta(activePack, { kind: 'dept', wing: 'top_left', stageKey: 'spec' }).label"));
  assert.ok(deck.includes("getRoomPackMeta(activePack, { kind: 'project' }).label"));
  for (const hardCoded of ['指揮官室', '專案室', '南翼', '全貌地圖', '總控']) {
    assert.equal(VIEW_SRC.includes(hardCoded), false, `office-view.js no longer spells out ${hardCoded}`);
    assert.equal(CARDS_SRC.includes(hardCoded), false, `office-cards.js no longer spells out ${hardCoded}`);
  }
});

test('PR-3C decision digest: "shown / total" keeps the unfiltered total as its denominator', () => {
  assert.equal(formatDecisionSummary(3, 12), '3 / 12');
  assert.equal(formatDecisionSummary(0, 12), '0 / 12');
  assert.equal(formatDecisionSummary(12, 12), '12 / 12');
  assert.equal(formatDecisionSummary(0, 0), '0 / 0');
  // A total not known yet never reads smaller than what is on screen; junk counts as nothing
  assert.equal(formatDecisionSummary(4, null), '4 / 4');
  assert.equal(formatDecisionSummary(5, 3), '5 / 5');
  assert.equal(formatDecisionSummary('x', undefined), '0 / 0');
  assert.equal(formatDecisionSummary(-2, 7), '0 / 7');
  // The view keeps the unfiltered total apart from the filtered one and never lets a stale answer overwrite it
  const fetchSrc = sliceBetween(VIEW_SRC, 'async function fetchDecisions(', 'async function submitBotTalkRequest(');
  assert.ok(fetchSrc.includes('if (!filtered) {') && fetchSrc.includes('decisionsState.totalAll = decisionsState.total;'));
  assert.ok(fetchSrc.includes('if (seq !== decisionsReqSeq) return;'));
  assert.ok(fetchSrc.includes('loadDecisionsPage({ limit: 1 })'), 'a first fetch that is already filtered still learns the total');
  assert.ok(VIEW_SRC.includes('formatDecisionSummary(decisionsState.decisions.length, decisionsState.totalAll ?? decisionsState.total)'));
});

// ---------------------------------------------------------------- 3. Seat push-in camera

test('PR-3C seat camera pose: zoom >= 1.25 and the Boss on the left third of the stage the deck leaves visible', () => {
  assert.equal(SEAT_PUSH_MS, 320);
  assert.equal(SEAT_PUSH_MIN_ZOOM, 1.25);
  const screenX = (pose, bossX, viewW) => (bossX - pose.x) * pose.zoom + viewW / 2;
  // 1440x900: the stage is 1404 wide, the deck takes 420
  const pose = resolveSeatCameraPose({ bossX: 902, bossY: 396, viewW: 1404, deckW: 420, zoom: 0.92 });
  assert.equal(pose.zoom, 1.25);
  assert.equal(pose.freeW, 984);
  assert.equal(pose.anchorX, 328);
  assert.ok(Math.abs(screenX(pose, 902, 1404) - 328) < 1e-9, 'the Boss lands exactly on the one-third line');
  assert.ok(screenX(pose, 902, 1404) < 1404 - 420 - 200, 'well clear of the deck');
  assert.equal(pose.y, 396);
  // A zoom already closer than 1.25 is kept; nothing exceeds the camera's own limit
  assert.equal(resolveSeatCameraPose({ bossX: 0, bossY: 0, viewW: 1404, zoom: 1.6 }).zoom, 1.6);
  assert.equal(resolveSeatCameraPose({ bossX: 0, bossY: 0, viewW: 1404, zoom: 9 }).zoom, CAMERA_LIMITS.maxZoom);
  assert.equal(resolveSeatCameraPose({ bossX: 0, bossY: 0, viewW: 1404, zoom: NaN }).zoom, 1.25);
  // The deck width defaults to the Command Deck's
  assert.equal(resolveSeatCameraPose({ bossX: 0, bossY: 0, viewW: 1404 }).freeW, 1404 - COMMAND_DECK_WIDTH_PX);
  // 1280x800 keeps the same rule; a stage too narrow for a third centres the Boss in what is left, then in the stage
  for (const viewW of [1244, 1024, 800]) {
    const p = resolveSeatCameraPose({ bossX: 500, bossY: 300, viewW, deckW: 420 });
    assert.ok(Math.abs(screenX(p, 500, viewW) - (viewW - 420) / 3) < 1e-9, `one-third line at ${viewW}`);
  }
  const narrow = resolveSeatCameraPose({ bossX: 500, bossY: 300, viewW: 700, deckW: 420 });
  assert.equal(narrow.anchorX, 140, 'less than 360px left: the middle of the free strip');
  const tiny = resolveSeatCameraPose({ bossX: 500, bossY: 300, viewW: 500, deckW: 420 });
  assert.equal(tiny.anchorX, 250, 'no usable strip: the middle of the stage');
  // No panel at all behaves like a plain centred third
  assert.equal(resolveSeatCameraPose({ bossX: 0, bossY: 0, viewW: 900, deckW: 0 }).anchorX, 300);
});

test('PR-3C seat camera easing: starts and ends at rest, never overshoots, symmetric around the midpoint', () => {
  assert.equal(easeInOutCubic(0), 0);
  assert.equal(easeInOutCubic(1), 1);
  assert.equal(easeInOutCubic(0.5), 0.5);
  assert.equal(easeInOutCubic(-3), 0);
  assert.equal(easeInOutCubic(7), 1);
  let prev = 0;
  for (let i = 1; i <= 100; i += 1) {
    const v = easeInOutCubic(i / 100);
    assert.ok(v >= prev && v <= 1, `monotonic at ${i}`);
    assert.ok(Math.abs(v + easeInOutCubic(1 - i / 100) - 1) < 1e-12, `symmetric at ${i}`);
    prev = v;
  }
  assert.ok(easeInOutCubic(0.1) < 0.1 && easeInOutCubic(0.9) > 0.9, 'slow at both ends');
});

test('PR-3C view: the push-in needs seat + open deck, honours reduced motion, and lets go when the user takes the camera', () => {
  const seat = sliceBetween(VIEW_SRC, 'function seatPushWanted()', 'function observeSimTransitions(');
  assert.ok(/boss\.inChair && boss\.interactStationId === 'boss_desk' && bossHudOpen/.test(seat));
  assert.ok(seat.includes('!sim.state.demoMode'));
  const push = sliceBetween(seat, 'function startSeatPush(', 'function startSeatRestore(');
  const restore = sliceBetween(seat, 'function startSeatRestore(', 'function releaseSeatCamera(');
  for (const [name, body] of [['push', push], ['restore', restore]]) {
    assert.ok(body.includes('if (prefersReducedMotion()) {'), `${name} checks prefers-reduced-motion`);
    assert.ok(/camera\.x = camera\.targetX;\s+camera\.y = camera\.targetY;\s+camera\.zoom = camera\.targetZoom;/.test(body), `${name} places the camera directly`);
  }
  assert.ok(push.includes('seatCam.saved = {') && push.includes('zoom: camera.targetZoom') && push.includes('followBoss: Boolean(camera.followBoss)'));
  assert.ok(restore.includes('camera.targetZoom = saved.zoom;') && restore.includes('camera.followBoss = saved.followBoss;'));
  assert.ok(restore.includes('camera.targetX = saved.x;') && restore.includes('camera.targetY = saved.y;'));
  assert.ok(seat.includes('/ SEAT_PUSH_MS') && seat.includes('easeInOutCubic(t)'));
  // A zoom, drag or fly-to while pushed in ("hard") keeps the user's camera; walking off ("soft") restores the framing
  const takeover = sliceBetween(seat, 'function seatCameraTakeover()', 'function stepSeatCamera(');
  assert.ok(takeover.includes("return 'hard'") && takeover.includes("return 'soft'") && takeover.includes("return 'none'"));
  const frame = sliceBetween(VIEW_SRC, 'function renderFrame(', 'function startLoop(');
  const order = ['stepCamera(camera, sim.state.boss', 'observeSimTransitions(nowMs)', 'stepPendingTalk(nowMs)', 'stepSeatCamera(nowMs)'].map((n) => frame.indexOf(n));
  assert.ok(order.every((idx, i) => idx >= 0 && (i === 0 || idx > order[i - 1])), 'the push-in runs after the follow camera each frame');
});

// ---------------------------------------------------------------- 4. Docked status card, selection & walk-up

test('PR-3C status card dock: fixed in the stage bottom-left corner, the same numbers in CSS and in the view', () => {
  assert.deepEqual({ ...STATUS_DOCK }, { left: 12, bottom: 46, width: 320, maxHeight: 172 });
  assert.ok(Object.isFrozen(STATUS_DOCK));
  const CARD = '.of-room-card, .of-status-card';
  assert.equal(valueOf(CARD, 'position'), 'absolute');
  assert.equal(valueOf(CARD, 'left'), `${STATUS_DOCK.left}px`);
  assert.equal(valueOf(CARD, 'bottom'), `${STATUS_DOCK.bottom}px`);
  assert.equal(valueOf(CARD, 'width'), `${STATUS_DOCK.width}px`);
  assert.equal(valueOf(CARD, 'max-height'), `${STATUS_DOCK.maxHeight}px`);
  assert.equal(valueOf(CARD, 'top'), undefined, 'no top: the card hangs from the bottom edge');
  assert.equal(valueOf(CARD, 'transform'), undefined, 'no transform-based positioning');
  assert.equal(valueOf(CARD, 'pointer-events'), 'auto', 'its buttons take clicks');
  // The dock clears the "?" button and the hotkey strip under it (both 28px tall, 10px above the stage bottom)
  assert.equal(valueOf('.of-help-btn', 'bottom'), '10px');
  assert.equal(valueOf('.of-help-btn', 'height'), '28px');
  assert.equal(valueOf('.of-controls-hint', 'bottom'), '10px');
  assert.ok(STATUS_DOCK.bottom >= 10 + 28 + 6, 'at least 6px above the ? button and the strip');
  // Nothing in the view moves the card any more, and the follow-the-cursor / follow-the-Boss modes are gone
  assert.equal(/roomCard\.style\.(left|top|right|bottom|transform)/.test(VIEW_SRC), false);
  for (const gone of ['is-cursor-anchor', 'is-boss-anchor', 'cardAnchorMode', 'lastCardPosSig']) {
    assert.equal(VIEW_SRC.includes(gone), false, `view no longer has ${gone}`);
    assert.equal(OFFICE_CSS.includes(gone), false, `css no longer has ${gone}`);
  }
  // Geometry the view reasons with
  assert.deepEqual(resolveStatusDockRect(1404, 772, 140), { x: 12, y: 772 - 46 - 140, w: 320, h: 140 });
  assert.deepEqual(resolveStatusDockRect(1404, 772), { x: 12, y: 772 - 46 - 172, w: 320, h: 172 });
  assert.equal(resolveStatusDockRect(1404, 772, 999).h, 172, 'never taller than the cap');
  assert.equal(resolveStatusDockRect(300, 600, 100).w, 276, 'a narrow stage keeps a 12px margin on both sides');
  // Bottom-left, far from the bottom-right minimap, at both supported sizes
  for (const [w, h] of [[1404, 772], [1244, 672]]) {
    const dock = resolveStatusDockRect(w, h);
    assert.ok(dock.x + dock.w < w / 2 && dock.y > h / 2, `${w}x${h}: sits in the bottom-left quarter`);
  }
});

test('PR-3C card actions: one row of three keys, and the middle key always names what E does right now', () => {
  assert.deepEqual(Object.keys(E_CARD_ACTIONS).sort(), ['elevator', 'meter', 'room', 'sit']);
  assert.equal(E_CARD_ACTIONS.meter.label, '觀測世界線 (E)');
  assert.equal(E_CARD_ACTIONS.room.label, '詳情 (E)');
  assert.equal(E_CARD_ACTIONS.sit.label, '入座 (E)');
  assert.equal(E_CARD_ACTIONS.elevator.label, '搭電梯 (E)');
  // The label is looked up with the very action type the E key resolves to
  const labelFor = (ctx) => E_CARD_ACTIONS[resolveOfficeEAction(ctx).type].label;
  assert.equal(labelFor({ bossRoomId: 'dept:review' }), '詳情 (E)');
  assert.equal(labelFor({ nearBossChair: true, bossRoomId: 'boss' }), '入座 (E)');
  assert.equal(labelFor({ nearElevator: true, totalFloors: 2, nearBossChair: true }), '搭電梯 (E)');
  assert.equal(labelFor({ nearElevator: true, totalFloors: 1 }), '詳情 (E)', 'a single-floor office has no ride to offer');
  // A selected character (or a card under the pointer) outranks the chair, the elevator and the hover
  assert.deepEqual(
    resolveOfficeEAction({ focusRoomId: 'project:dev:nova', hoverRoomId: 'dept:review', nearBossChair: true, nearElevator: true, totalFloors: 3 }),
    { type: 'room', roomId: 'project:dev:nova' },
  );
  const card = sliceBetween(VIEW_SRC, 'function updateRoomCard(', 'function updateTelemetryAttrs(');
  assert.ok(card.includes('const eActionType = resolveEAction().type;'));
  assert.ok(card.includes('const eCard = E_CARD_ACTIONS[eActionType] || E_CARD_ACTIONS.room;'));
  assert.ok(card.includes("makeAct('detail', eCard.label, eCard.action, () => performEAction())"), 'the button runs the same action as the key');
  assert.ok(card.includes('acts.append(talkBtn, detailBtn, focusBtn)'));
  assert.ok(card.includes("'交辦 (T)'") && card.includes("makeAct('focus', '對焦', 'card-focus'"));
  assert.equal(/el\(doc, '(input|textarea|form)'/.test(card), false, 'the card holds buttons only, never an input');
  assert.equal(valueOf('.of-rc-actions', 'grid-template-columns'), 'repeat(3, minmax(0, 1fr))');
});

test('PR-3C talk target: selected character, then the hovered one, then the Bot nearby', () => {
  const bot = (id) => ({ id, name: id });
  assert.equal(resolveTalkTarget({}), null);
  assert.equal(resolveTalkTarget({ selectedAgent: null, nearbyBot: { name: 'no id' } }), null);
  const all = { selectedAgent: bot('sel'), hoveredAgent: bot('hov'), hoverRoomLead: bot('lead'), nearbyBot: bot('near'), bossRoomLead: bot('room') };
  assert.deepEqual(resolveTalkTarget(all), { source: 'selected', bot: bot('sel') });
  assert.equal(resolveTalkTarget({ ...all, selectedAgent: null }).source, 'hover');
  assert.equal(resolveTalkTarget({ ...all, selectedAgent: null, hoveredAgent: null }).source, 'hover-room');
  assert.equal(resolveTalkTarget({ ...all, selectedAgent: null, hoveredAgent: null, hoverRoomLead: null }).bot.id, 'near');
  assert.equal(resolveTalkTarget({ bossRoomLead: bot('room') }).source, 'boss-room');
  // The T key and the card button share the one resolver
  const keys = sliceBetween(VIEW_SRC, 'function onKeyDown(', 'function onKeyUp(');
  assert.ok(/if \(k === 't'\) \{[\s\S]{0,260}const talk = currentTalkTarget\(\);[\s\S]{0,160}requestBotTalk\(talk\.bot\);/.test(keys));
  const card = sliceBetween(VIEW_SRC, 'function updateRoomCard(', 'function updateTelemetryAttrs(');
  assert.ok(/const live = currentTalkTarget\(\);\s+if \(live\) requestBotTalk\(live\.bot\);/.test(card));
});

test('PR-3C walk-up briefing: further than 115px the Boss walks over first; within it the dialogue opens directly', () => {
  assert.equal(BOT_TALK_REACH_PX, 115);
  const at = (d) => resolveBotTalkPlan({ bossX: 100, bossY: 100, botX: 100 + d, botY: 100 });
  assert.equal(at(0).walkFirst, false);
  assert.equal(at(114.9).walkFirst, false);
  assert.equal(at(115).walkFirst, false, 'exactly at the reach: no walk');
  assert.equal(at(115.1).walkFirst, true);
  assert.equal(at(600).walkFirst, true);
  assert.equal(resolveBotTalkPlan({ bossX: 0, bossY: 0, botX: 69, botY: 92 }).distance, 115, 'distance is the straight line');
  assert.equal(resolveBotTalkPlan({ bossX: 0, bossY: 0, botX: 70, botY: 93 }).walkFirst, true);
  assert.equal(resolveBotTalkPlan({ bossX: 0, bossY: 0, botX: 200, botY: 0, reach: 250 }).walkFirst, false);
  const talk = sliceBetween(VIEW_SRC, 'function requestBotTalk(', 'function renderBotDialogue(');
  assert.ok(talk.includes('if (!plan.walkFirst || sim.state.demoMode) {'));
  assert.ok(talk.includes('sim.commandBossToWorld(desc.x, desc.y)') && talk.includes('pendingTalk = {'));
  assert.ok(talk.includes('const arrived = dist <= BOT_TALK_REACH_PX;') && talk.includes('openBotDialogue(bot);'));
});

test('PR-3C click semantics: a character click selects, the floor still walks, a double-click still opens the drawer', () => {
  const up = sliceBetween(VIEW_SRC, 'function onStagePointerUp(', 'function onStageDblClick(');
  assert.ok(up.includes('if (hit.agent && selectAgent(hit.agent.id)) {'));
  assert.equal(/openBotDialogue\(/.test(up), false, 'no click on the stage opens the dialogue any more');
  assert.ok(up.includes('if (state.botDialogueTarget) closeBotDialogue();'), 'a click on the stage puts an open dialogue away');
  assert.ok(up.includes('sim.commandBossToWorld(hit.wx, hit.wy)'), 'floor click walks');
  assert.ok((up.match(/selectedAgentId = null;/g) || []).length >= 3, 'station, room floor and corridor clicks drop the selection');
  const dbl = sliceBetween(VIEW_SRC, 'function onStageDblClick(', 'function onStagePointerLeave(');
  assert.ok(dbl.includes('openRoomDrawer(hit.room.id)'));
  // Selection is sticky over hover, and Esc gives it up before it closes the deck
  const target = sliceBetween(VIEW_SRC, 'function resolveCardTarget()', 'function currentTalkTarget(');
  assert.ok(target.indexOf("mode: 'select'") < target.indexOf("mode: 'hover'") && target.indexOf("mode: 'hover'") < target.indexOf("mode: 'boss'"));
  const keys = sliceBetween(VIEW_SRC, 'function onKeyDown(', 'function onKeyUp(');
  const esc = ['if (state.pendingTalk) {', 'if (state.drawerRoomId) {', 'if (clearAgentSelection()) {', 'if (state.bossHudOpen) {'].map((n) => keys.indexOf(n));
  assert.ok(esc.every((idx, i) => idx >= 0 && (i === 0 || idx > esc[i - 1])), 'Esc: walk-over, drawer, selection, deck');
});

// ---------------------------------------------------------------- 5. Briefing dialogue

test('PR-3C briefing: several lines are sent as one, joined by a full-width slash, with no control character left', () => {
  assert.equal(BRIEFING_MAX_CHARS, 500);
  assert.equal(BRIEFING_LINE_JOINER, ' ／ ');
  assert.equal(flattenBriefing('只有一行'), '只有一行');
  assert.equal(flattenBriefing('第一行\n第二行\n第三行'), '第一行 ／ 第二行 ／ 第三行');
  assert.equal(flattenBriefing('  a  \r\n\r\n  b\t c \r d  \n'), 'a ／ b c ／ d', 'blank lines dropped, tabs become spaces, ends trimmed');
  assert.equal(flattenBriefing(''), '');
  assert.equal(flattenBriefing('\n \n\t\n'), '', 'only white space counts as empty');
  assert.equal(flattenBriefing(null), '');
  assert.equal(flattenBriefing(undefined), '');
  for (const sample of ['x\u0000y\u0007z', 'a\u0085b', 'tab\there', 'l1\nl2']) {
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(flattenBriefing(sample)), false, `no control character survives in ${JSON.stringify(sample)}`);
  }
  assert.equal(/\p{So}/u.test(BRIEFING_LINE_JOINER), false);
});

test('PR-3C view: the dialogue is a growing textarea with its own validation, Enter / Shift+Enter, a per-Bot draft and a 查看任務 toast', () => {
  const dlg = sliceBetween(VIEW_SRC, 'function renderBotDialogue()', '// ---------------- Room & Document Stack Inspector Drawer');
  assert.ok(dlg.includes("el(doc, 'textarea', 'of-input of-bot-dlg-input')"));
  assert.ok(dlg.includes('msgInp.rows = 2;'));
  assert.ok(dlg.includes("msgInp.placeholder = '交代任務…';"));
  assert.ok(dlg.includes("'Enter 送出 · Shift+Enter 換行'"));
  // Own message instead of the browser bubble
  assert.ok(dlg.includes('form.noValidate = true;'));
  assert.equal(/\.required\s*=|setAttribute\('required'/.test(dlg), false, 'no required attribute');
  assert.ok(dlg.includes("showError('請先輸入要交代的任務內容');"));
  assert.ok(dlg.includes("errLine.setAttribute('role', 'alert');"));
  // Enter sends unless Shift is held or an IME composition is in flight
  assert.ok(/ev\.key !== 'Enter'|ev\.key === 'Enter'/.test(dlg));
  assert.ok(dlg.includes('ev.shiftKey') && dlg.includes('ev.isComposing') && dlg.includes('ev.keyCode === 229'));
  // Draft: saved while typing, restored on open, spent on a successful send (before the dialogue closes)
  assert.ok(dlg.includes('botDialogueDrafts.set(draftKey'));
  const drop = dlg.indexOf('botDialogueDrafts.delete(draftKey);');
  assert.ok(drop >= 0 && drop < dlg.indexOf('closeBotDialogue();', drop), 'the draft is dropped before closing on success');
  assert.ok(VIEW_SRC.includes('const botDialogueDrafts = new Map();'), 'drafts live in memory only');
  assert.equal(/localStorage[^\n]*[dD]raft|[dD]raft[^\n]*localStorage/.test(VIEW_SRC), false);
  // What travels is the flattened briefing; the toast offers the new task through the host's own handler
  assert.ok(dlg.includes('const text = flattenBriefing(msgInp.value);') && dlg.includes('message: text,'));
  assert.ok(dlg.includes("label: '查看任務'") && dlg.includes('handlers.onOpenTask(newTaskId)'));
  // Auto-grow is capped by the same number the stylesheet uses
  assert.ok(dlg.includes('Math.min(152, msgInp.scrollHeight + frame)'));
  assert.equal(valueOf('.of-bot-dlg-input', 'max-height'), '152px');
  assert.equal(valueOf('.of-bot-dlg-input', 'resize'), 'none');
  assert.equal(valueOf('.of-bot-dlg-hint', 'font-size'), '11px');
  assert.equal(valueOf('.of-bot-dlg-err', 'border'), '1px solid var(--of-danger)');
  assert.equal(valueOf('.of-floor-toast.has-action', 'pointer-events'), 'auto');
  assert.equal(valueOf('.of-floor-toast', 'pointer-events'), 'none', 'a plain toast stays click-through');
});

// ---------------------------------------------------------------- 6. Wording, minimap key, drawer order

test('PR-3C wording: stuck work reads 卡住 everywhere; server-made sentences are rewritten on their way to the screen', () => {
  assert.equal(unifyStatusTerms('受阻 2 · 逾期 3'), '卡住 2 · 逾期 3');
  assert.equal(unifyStatusTerms('流程受阻 3 小時'), '流程卡住 3 小時');
  assert.equal(unifyStatusTerms('前置任務阻擋中，受阻已久'), '前置任務卡住中，卡住已久');
  assert.equal(unifyStatusTerms('一切正常'), '一切正常');
  assert.equal(unifyStatusTerms(null), '');
  assert.equal(unifyStatusTerms(undefined), '');
  assert.equal(unifyStatusTerms(42), '42');
  // The only place either old word may appear in the two files is the rewrite rule itself
  const viewHits = VIEW_SRC.split('\n').filter((line) => /受阻|阻擋/.test(line));
  assert.deepEqual(viewHits.map((l) => l.trim()), ["return String(text ?? '').replace(/受阻|阻擋/g, '卡住');"]);
  assert.equal(/受阻|阻擋/.test(CARDS_SRC), false);
  assert.ok(/blocked: '卡住'/.test(CARDS_SRC) && (VIEW_SRC.match(/blocked: '卡住'/g) || []).length >= 2);
  for (const field of ['p.health_reason', "a.reason || ''", 'g.bottleneck.reason_zh', "g.bottleneck_summary || '目前進度正常'"]) {
    assert.ok(VIEW_SRC.includes(`unifyStatusTerms(${field})`), `${field} passes through unifyStatusTerms`);
  }
});

test('PR-3C minimap key: M expands / collapses the minimap; the text-list full-map modal and its Scene entry are gone', () => {
  const keys = sliceBetween(VIEW_SRC, 'function onKeyDown(', 'function onKeyUp(');
  // (PR-4a F4: keyboard paths unlock audio through unlockSoon(), outside the key handler)
  assert.ok(/if \(k === 'm'\) \{\s+ev\.preventDefault\(\);\s+audio\.unlockSoon\(\);\s+toggleMinimap\(\);/.test(keys));
  const toggle = sliceBetween(VIEW_SRC, 'function toggleMinimap()', 'function syncMinimapCollapse()');
  assert.ok(toggle.includes('minimapOpen = !minimapOpen;') && toggle.includes('syncMinimapCollapse();'));
  assert.ok(toggle.includes('minimap_open'), 'the choice is remembered with the other camera preferences');
  for (const gone of ['mapOverlayOpen', 'renderMapOverlay', 'toggleMapOverlay', 'mapModalEl', 'fullMapBtn', 'open-map', 'map-modal']) {
    assert.equal(VIEW_SRC.includes(gone), false, `view no longer has ${gone}`);
  }
  assert.equal(/\.of-map-/.test(OFFICE_CSS), false, 'the modal styles are gone');
  assert.ok(VIEW_SRC.includes('{ items: [activeOnlyBtn] }'), 'Scene > 檢視 keeps only the active-only toggle after the selects');
  assert.ok(VIEW_SRC.includes('M 小地圖'), 'the hotkey strip names the new meaning of M');
});

test('PR-3C drawer: opens on the stuck tab when something is stuck, and its task list tail has its own non-row style', () => {
  const open = sliceBetween(VIEW_SRC, 'function openRoomDrawer(', 'function closeRoomDrawer(');
  const tabs = ["drawerTab = 'blocked';", "drawerTab = 'working';", "drawerTab = 'queued';"].map((n) => open.indexOf(n));
  assert.ok(tabs.every((idx, i) => idx >= 0 && (i === 0 || idx > tabs[i - 1])), 'default tab: blocked, working, queued');
  assert.ok(VIEW_SRC.includes('focusBucket: drawerTab'));
  assert.ok(CARDS_SRC.includes("mk(doc, 'p', 'of-mtask-more', `還有 ${combined.length - limit} 筆`)"));
  assert.equal(valueOf('.of-mtask-more', 'font-size'), '11px');
  assert.ok(RULES.some((r) => r.selector === '.of-mtask-more'));
});
