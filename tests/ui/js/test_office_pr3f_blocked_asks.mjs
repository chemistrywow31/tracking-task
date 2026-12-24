// PR-3F blocked asks: answer a stuck agent from the Command Deck or a project drawer, for tt Office World.
// Run directly: node --test tests/ui/js/test_office_pr3f_blocked_asks.mjs
//
// Locks what is checkable without a browser:
//   - the pure pieces: request id, option grouping, the picked-options line, the POST body per kind and its
//     refusals, the agent-card / task-row split, the per-project filter, the toast wording, the card signature
//   - office.css: the ask card and its option keys are zero-radius with a 2px hard edge and use only 11 / 12.5 / 14px
//   - wiring that must not regress: CSRF header on the POST, a request id on every send, the IME guard, the busy
//     lock, the stamp after a delivered answer, the lists loaded without blocking a render, drafts kept outside
//     the DOM, and no innerHTML / native <select> / pictographic symbol in the new code
// The real flow (mouse, keyboard, network, the Boss stamping) lives in office_e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ASK_ANSWER_MAX_CHARS,
  ASK_OPTION_MAX_CHARS,
  BLOCKED_ASKS_STALE_MS,
  DECK_ASK_PREVIEW,
  askSignature,
  askSourceLabel,
  asksForProject,
  buildAskAnswerPayload,
  describeAskPicks,
  formatAskAnsweredToast,
  groupAskOptions,
  makeAskRequestId,
  splitBlockedAsks,
} from '../../../src/tt/ui/static/office/office-view.js';
import { readOfficeViewFamily } from './office_view_family.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OFFICE_DIR = resolve(HERE, '../../../src/tt/ui/static/office');
const VIEW_SRC = readOfficeViewFamily();
const CARDS_SRC = readFileSync(resolve(OFFICE_DIR, 'office-cards.js'), 'utf8');
const OFFICE_CSS = readFileSync(resolve(OFFICE_DIR, 'office.css'), 'utf8');

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/; // the server's own rule

const ITEM_ASK = {
  ask_id: 'runner_item:413', kind: 'runner_item', bot_name: 'alpha-bot', item_number: 413, gate_id: null,
  task_id: null, project: 'alpha', title: '請決定部署方式', context: '需要你決定下一步', question: '要用哪一種方式上線？',
  options: [
    { label: '直接上線', detail: '最快，但沒有緩衝', recommended: false },
    { label: '先灰度 10%', detail: '多一天，風險最低', recommended: true },
  ],
  updated_at: 1797550000, can_answer: true,
};
const GATE_ASK = {
  ask_id: 'runner_gate:gate_ab12', kind: 'runner_gate', bot_name: '', item_number: null, gate_id: 'gate_ab12',
  task_id: null, project: '', title: '決策關卡', context: '', question: '是否合併？', options: [], updated_at: 0, can_answer: true,
};
const TASK_ASK = {
  ask_id: 'tt_task:gamma-1', kind: 'tt_task', bot_name: '', item_number: null, gate_id: null, task_id: 'gamma-1',
  project: 'gamma', title: '資料保留政策待拍板', context: '等你拍板', question: '保留 30 天還是 90 天？', options: [],
  updated_at: 1797550000, can_answer: true,
};

function sliceBetween(src, startMark, endMark) {
  const start = src.indexOf(startMark);
  assert.ok(start >= 0, `marker not found: ${startMark}`);
  const end = src.indexOf(endMark, start + startMark.length);
  assert.ok(end > start, `end marker not found: ${endMark}`);
  return src.slice(start, end);
}

// The two blocks this PR added to office-view.js: the exported pure helpers and the controller functions
const HELPERS_SRC = sliceBetween(VIEW_SRC, '// ---------------------------------------------------------------- PR-3F blocked asks', 'export function resolveTalkTarget(');
const CONTROLLER_SRC = sliceBetween(VIEW_SRC, '// ---------------- PR-3F blocked asks: load, draw and answer', '  // ---------------- Demo Caption Bar & Ticker & Status Card');
const ASK_CSS = sliceBetween(OFFICE_CSS, 'PR-3F blocked asks: answer a stuck agent in place', '.of-grp-list {');

function cssRules(css) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '');
  while ((m = re.exec(body))) {
    const decls = Object.fromEntries(m[2].split(';').map((d) => d.split(':').map((x) => x.trim())).filter((d) => d.length === 2 && d[0]));
    rules.push({ selector: m[1].trim().replace(/\s+/g, ' '), decls });
  }
  return rules;
}

// ---------------------------------------------------------------- pure pieces

test('PR-3F request id: a UUID when the platform has one, otherwise a fallback the server still accepts', () => {
  assert.equal(makeAskRequestId({ randomUUID: () => 'platform-made-id-0001' }), 'platform-made-id-0001');
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const id = makeAskRequestId(null, 1797550000000 + i);
    assert.match(id, REQUEST_ID_RE);
    assert.ok(!id.startsWith('-'));
    seen.add(id);
  }
  assert.equal(seen.size, 200);
  assert.match(makeAskRequestId({}, 0, () => 0), REQUEST_ID_RE); // worst case of the fallback is still long enough
  assert.match(makeAskRequestId(undefined, Number.MAX_SAFE_INTEGER, () => 0.999999), REQUEST_ID_RE);
  assert.match(makeAskRequestId(), REQUEST_ID_RE);
});

test('PR-3F option groups: one group for a single question, one per sub-question otherwise, bad rows skipped', () => {
  const single = groupAskOptions(ITEM_ASK.options);
  assert.equal(single.length, 1);
  assert.deepEqual(single[0].options.map((o) => [o.index, o.label, o.recommended]), [[0, '直接上線', false], [1, '先灰度 10%', true]]);
  assert.equal(single[0].question, '');

  const multi = groupAskOptions([
    { label: 'A1', group: '上線方式', group_index: 0 },
    null,
    { label: '   ' },
    { label: 'B1', group: '通知對象', group_index: 1, recommended: true, detail: '全員' },
    { label: 'A2', group: '上線方式', group_index: 0, recommended: 'yes' },
  ]);
  assert.deepEqual(multi.map((g) => [g.key, g.question, g.options.map((o) => o.index)]), [[0, '上線方式', [0, 4]], [1, '通知對象', [3]]]);
  assert.equal(multi[0].options[1].recommended, false); // only a real true marks a suggestion
  assert.equal(multi[1].options[0].detail, '全員');
  assert.deepEqual(groupAskOptions(undefined), []);
  assert.deepEqual(groupAskOptions('x'), []);
});

test('PR-3F picked options: the label alone for one question, "question：label" joined for several, capped', () => {
  assert.equal(describeAskPicks(ITEM_ASK, { 0: 1 }), '先灰度 10%');
  assert.equal(describeAskPicks(ITEM_ASK, {}), '');
  assert.equal(describeAskPicks(ITEM_ASK, { 0: 9 }), ''); // a pick that is not an option is nothing
  const multi = { options: [
    { label: '直接上線', group: '上線方式', group_index: 0 },
    { label: '先灰度', group: '上線方式', group_index: 0 },
    { label: '全員', group: '通知對象', group_index: 1 },
  ] };
  assert.equal(describeAskPicks(multi, { 0: 1, 1: 2 }), '上線方式：先灰度；通知對象：全員');
  assert.equal(describeAskPicks(multi, { 1: 2 }), '通知對象：全員');
  const long = { options: [{ label: '長'.repeat(ASK_OPTION_MAX_CHARS + 200) }] };
  assert.equal(describeAskPicks(long, { 0: 0 }).length, ASK_OPTION_MAX_CHARS);
  assert.equal(describeAskPicks(null, { 0: 0 }), '');
});

test('PR-3F answer body: each kind carries its own identifiers, the picked option, the trimmed text and a request id', () => {
  const item = buildAskAnswerPayload(ITEM_ASK, { text: '  週五前完成  ', picks: { 0: 1 } }, 'req-12345678');
  assert.deepEqual(item, { ok: true, payload: {
    kind: 'runner_item', ask_id: 'runner_item:413', selected_option: '先灰度 10%', answer_text: '週五前完成',
    request_id: 'req-12345678', bot_name: 'alpha-bot', item_number: 413,
  } });
  const gate = buildAskAnswerPayload(GATE_ASK, { text: '同意', picks: {} }, 'req-12345678');
  assert.deepEqual(gate.payload, {
    kind: 'runner_gate', ask_id: 'runner_gate:gate_ab12', selected_option: '', answer_text: '同意',
    request_id: 'req-12345678', gate_id: 'gate_ab12',
  });
  const task = buildAskAnswerPayload(TASK_ASK, { text: '保留 90 天', picks: {} }, 'req-12345678');
  assert.deepEqual(task.payload, {
    kind: 'tt_task', ask_id: 'tt_task:gamma-1', selected_option: '', answer_text: '保留 90 天',
    request_id: 'req-12345678', task_id: 'gamma-1',
  });
  // An option alone is a complete answer
  assert.equal(buildAskAnswerPayload(ITEM_ASK, { text: '', picks: { 0: 0 } }, 'r'.repeat(8)).payload.selected_option, '直接上線');
});

test('PR-3F answer body: nothing to say, too much to say or an unknown kind is refused before any request', () => {
  const empty = buildAskAnswerPayload(ITEM_ASK, { text: '   \n ', picks: {} }, 'req-12345678');
  assert.deepEqual(empty, { ok: false, error: '請先選一個選項或輸入回覆' });
  assert.equal(buildAskAnswerPayload(TASK_ASK, { text: '', picks: {} }, 'req-12345678').error, '請先輸入回覆內容');
  assert.equal(buildAskAnswerPayload(TASK_ASK, undefined, 'req-12345678').ok, false);
  const long = buildAskAnswerPayload(TASK_ASK, { text: '字'.repeat(ASK_ANSWER_MAX_CHARS + 1), picks: {} }, 'req-12345678');
  assert.equal(long.ok, false);
  assert.match(long.error, /2000 字以內（目前 2001 字）/);
  assert.equal(buildAskAnswerPayload(TASK_ASK, { text: '字'.repeat(ASK_ANSWER_MAX_CHARS), picks: {} }, 'req-12345678').ok, true);
  assert.equal(buildAskAnswerPayload({ ask_id: 'x:1', kind: 'other' }, { text: 'hi' }, 'req-12345678').ok, false);
  assert.equal(buildAskAnswerPayload(null, { text: 'hi' }, 'req-12345678').ok, false);
  assert.equal(ASK_ANSWER_MAX_CHARS, 2000);
});

test('PR-3F split: agent questions get cards, tracked tasks are answered from their own row, the rest is dropped', () => {
  const { cards, taskAsks } = splitBlockedAsks([
    ITEM_ASK, TASK_ASK, GATE_ASK, null, { ask_id: 5 }, { ...ITEM_ASK, ask_id: 'runner_item:9', can_answer: false },
    { ask_id: 'other:1', kind: 'other' }, { ...TASK_ASK, ask_id: 'tt_task:', task_id: '' },
  ]);
  assert.deepEqual(cards.map((a) => a.ask_id), ['runner_item:413', 'runner_gate:gate_ab12']);
  assert.deepEqual([...taskAsks.keys()], ['gamma-1']);
  assert.equal(taskAsks.get('gamma-1'), TASK_ASK);
  assert.deepEqual(splitBlockedAsks(undefined), { cards: [], taskAsks: new Map() });

  assert.deepEqual(asksForProject(cards, 'alpha').map((a) => a.ask_id), ['runner_item:413']);
  assert.deepEqual(asksForProject(cards, 'gamma'), []);
  assert.deepEqual(asksForProject(cards, ''), []); // a room that is no project shows none, not the unassigned ones
  assert.deepEqual(asksForProject(null, 'alpha'), []);
});

test('PR-3F toast: names who was answered, and claims a wake-up only when one was dispatched', () => {
  assert.equal(askSourceLabel(ITEM_ASK), 'alpha-bot');
  assert.equal(askSourceLabel(TASK_ASK), 'gamma');
  assert.equal(askSourceLabel(GATE_ASK), '決策關卡');
  assert.equal(formatAskAnsweredToast({ delivery: 'dispatched', bot_name: 'alpha-bot' }, ITEM_ASK), '已回覆 alpha-bot 並喚醒繼續處理');
  assert.equal(formatAskAnsweredToast({ delivery: 'dispatched' }, GATE_ASK), '已回覆 決策關卡 並喚醒繼續處理');
  assert.equal(formatAskAnsweredToast({ delivery: 'dispatched', bot_name: 'relay-target' }, TASK_ASK), '已回覆 relay-target 並喚醒繼續處理');
  const recorded = formatAskAnsweredToast({ delivery: 'recorded', bot_name: '' }, TASK_ASK);
  assert.equal(recorded, '已記錄回覆：資料保留政策待拍板（尚未設定喚醒通道）');
  assert.ok(!recorded.includes('喚醒繼續處理'));
});

test('PR-3F card signature: moves with what the card shows (text, options, sending, error), not with the draft text', () => {
  const base = askSignature(ITEM_ASK, { text: '', submitting: false, error: '' });
  assert.equal(askSignature(ITEM_ASK, { text: '正在打字', submitting: false, error: '' }), base); // typing never rebuilds the card
  assert.notEqual(askSignature({ ...ITEM_ASK, question: '改問別的' }, {}), base);
  assert.notEqual(askSignature({ ...ITEM_ASK, options: ITEM_ASK.options.slice(0, 1) }, {}), base);
  assert.notEqual(askSignature(ITEM_ASK, { submitting: true }), base);
  assert.notEqual(askSignature(ITEM_ASK, { error: '送出失敗' }), base);
  assert.equal(askSignature(ITEM_ASK, undefined), base);
});

// ---------------------------------------------------------------- CSS shell

test('PR-3F css: the ask card and its option keys are zero-radius with a 2px hard edge and a hard pixel shadow', () => {
  const rules = cssRules(ASK_CSS);
  const rule = (selector) => rules.find((r) => r.selector === selector);
  for (const selector of ['.of-ask-card', '.of-ask-opt']) {
    const r = rule(selector);
    assert.ok(r, selector);
    assert.equal(r.decls['border-radius'], '0', selector);
    assert.match(r.decls.border, /^2px solid var\(--of-[a-z-]+\)$/, selector);
    assert.match(r.decls['box-shadow'], /^2px 2px 0 rgba\(/, selector);
  }
  for (const r of rules) {
    if (r.decls['border-radius'] !== undefined) assert.equal(r.decls['border-radius'], '0', r.selector);
    if (r.decls['box-shadow'] && r.decls['box-shadow'] !== 'none') assert.match(r.decls['box-shadow'], /^2px 2px 0 /, r.selector);
    assert.equal(r.decls.filter, undefined, r.selector);
    assert.equal(r.decls['backdrop-filter'], undefined, r.selector);
  }
  // The suggested option and the picked one are told apart by their edge colour
  assert.equal(rule('.of-ask-opt.is-recommended').decls['border-color'], 'var(--of-gold)');
  assert.equal(rule('.of-ask-opt[aria-pressed="true"]').decls['border-color'], 'var(--of-accent)');
  assert.ok(rules.indexOf(rule('.of-ask-opt[aria-pressed="true"]')) > rules.indexOf(rule('.of-ask-opt.is-recommended')));
  // A hidden card really leaves the layout although the card itself is a flex box
  assert.equal(rule('.of-ask-zone[hidden], .of-ask-card[hidden], .of-drawer-asks[hidden]').decls.display, 'none');
});

test('PR-3F css: three text sizes only (11 / 12.5 / 14px) and theme colours only through the shared variables', () => {
  const sizes = [...ASK_CSS.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(sizes.length >= 10);
  assert.deepEqual([...new Set(sizes)].sort(), ['11px', '12.5px', '14px']);
  // Day and night share these rules: every colour is a theme variable, the pixel shadow is the only literal
  const literals = [...ASK_CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(literals)], ['rgba(0, 0, 0, 0.26)']);
  assert.ok(!/url\(|https?:/.test(ASK_CSS));
});

// ---------------------------------------------------------------- wiring

test('PR-3F view: the answer goes out as a CSRF-protected JSON POST with a request id bound to the draft, once per click', () => {
  assert.match(CONTROLLER_SRC, /win\.fetch\('\/api\/office\/blocked-asks\/answer', \{\s*method: 'POST',\s*headers: \{\s*'Content-Type': 'application\/json',\s*'X-CSRF-Token': readCsrfToken\(\),/);
  // PR-5a P2-10: the id belongs to the draft (a retry of the same answer reuses it), made by makeAskRequestId
  assert.match(CONTROLLER_SRC, /draft\.request = resolveDraftRequestId\(draft\.request, askAnswerSignature\(probe\.payload\), makeAskRequestId\);/);
  assert.match(CONTROLLER_SRC, /buildAskAnswerPayload\(ask, draft, draft\.request\.requestId\)/);
  // Busy lock: a second submit while one is out returns at once, and the controls are disabled meanwhile
  assert.match(CONTROLLER_SRC, /const submit = async \(\) => \{\s*if \(draft\.submitting\) return;/);
  assert.match(CONTROLLER_SRC, /sendBtn\.disabled = draft\.submitting;/);
  assert.match(CONTROLLER_SRC, /input\.disabled = draft\.submitting;/);
  // Enter sends, Shift+Enter breaks the line, an IME confirmation is neither
  assert.match(CONTROLLER_SRC, /if \(ev\.key !== 'Enter' \|\| ev\.shiftKey\) return;[\s\S]{0,140}if \(ev\.isComposing \|\| ev\.keyCode === 229\) return;/);
  // A failed send keeps the ask and shows why; nothing is removed
  assert.match(CONTROLLER_SRC, /catch \(err\) \{\s*draft\.submitting = false;\s*draft\.error = err\?\.message \|\| '回覆送出失敗，請再試一次';/);
});

test('PR-3F view: a delivered answer stamps the Boss, toasts, removes the card and reloads the list', () => {
  const answered = sliceBetween(CONTROLLER_SRC, 'function handleAskAnswered(ask, result) {', '  // Keeps the cards that are still wanted');
  assert.match(answered, /askDrafts\.delete\(ask\.ask_id\);/);
  assert.match(answered, /node\.remove\(\);/);
  assert.match(answered, /sim\.celebrateBossSuccess\(\);/);
  assert.match(answered, /showFloorToast\(formatAskAnsweredToast\(result, ask\)\);/);
  assert.match(answered, /fetchBlockedAsks\(\{ refresh: true \}\)/);
  assert.ok(answered.indexOf('sim.celebrateBossSuccess()') < answered.indexOf('fetchBlockedAsks('));
});

test('PR-3F view: the list is loaded on demand and never awaited by a render; drafts live outside the DOM', () => {
  assert.match(CONTROLLER_SRC, /win\.fetch\(`\/api\/office\/blocked-asks\$\{refresh \? '\?refresh=1' : ''\}`/);
  // Opening the deck or a drawer only asks for a refresh when the list is stale (same 12 s as the server cache)
  assert.equal(BLOCKED_ASKS_STALE_MS, 12000);
  const openDeck = sliceBetween(VIEW_SRC, '  function openBossHud(', '  function closeBossHud() {');
  const openDrawer = sliceBetween(VIEW_SRC, '  function openRoomDrawer(', '  function closeRoomDrawer() {');
  for (const src of [openDeck, openDrawer]) {
    assert.match(src, /ensureBlockedAsksFresh\(\);/);
    assert.ok(!/await/.test(src));
  }
  assert.ok(openDeck.indexOf('renderBossHud();') < openDeck.indexOf('ensureBlockedAsksFresh();'));
  // The deck's own reload key forces the server past its cache
  assert.match(VIEW_SRC, /if \(!isDemo\) fetchBlockedAsks\(\{ refresh: true \}\)\.catch\(\(\) => \{\}\);/);
  // Picked option and typed text are kept per ask in controller state, so a host refresh rebuilds a card unchanged
  assert.match(VIEW_SRC, /const askDrafts = new Map\(\);/);
  assert.match(CONTROLLER_SRC, /input\.value = draft\.text;/);
  assert.match(CONTROLLER_SRC, /draft\.text = input\.value;/);
  // A card being typed in is never rebuilt by a list refresh
  assert.match(CONTROLLER_SRC, /const typing = Boolean\(node\) && node\.contains\(doc\.activeElement\);/);
  assert.equal(DECK_ASK_PREVIEW, 3);
});

test('PR-3F view: agent cards lead 等你決定 and a project drawer; a tracked task gets a 回覆 key on its own row', () => {
  const deck = sliceBetween(VIEW_SRC, "const decide = makeSection('decide', '等你決定'", '// Section 2: 專案健康');
  assert.ok(deck.indexOf("askZone.dataset.role = 'deck-asks'") > 0);
  assert.ok(deck.indexOf('decide.panel.append(askZone);') < deck.indexOf("el(doc, 'ul', 'of-attn-list')")); // above the rows
  assert.match(deck, /const reply = isDemo \? null : buildTaskReplyControls\(a\.task_id\);/);
  assert.match(deck, /askZone\.hidden = true;/); // empty, it takes no room: the PR-3C deck layout is unchanged

  const drawer = sliceBetween(VIEW_SRC, '  function renderRoomDrawer() {', '  function buildDrawerTaskItem(');
  assert.match(drawer, /drawerAsks\.dataset\.projectId = info\.kind === 'project' \? String\(info\.projectId \|\| ''\) : '';/);
  assert.match(drawer, /drawerEl\.append\(head, quickBar, drawerAsks, rosterBox, mcardsWrap\);/);
  assert.match(drawer, /buildTaskReply: isDemo \? null : \(task\) => buildTaskReplyControls\(task\?\.id\),/);
  // office-cards.js stays declarative: it only places what the host built
  assert.match(CARDS_SRC, /const reply = typeof ctx\.buildTaskReply === 'function' \? ctx\.buildTaskReply\(t\) : null;/);
  assert.match(CARDS_SRC, /if \(reply && reply\.button\) foot\.append\(reply\.button\);/);
  assert.match(CARDS_SRC, /if \(reply && reply\.panel\) row\.append\(reply\.panel\);/);
});

test('PR-3F hygiene: no innerHTML, no native <select>, no external URL and no pictographic symbol in the new code', () => {
  for (const [name, src] of [['helpers', HELPERS_SRC], ['controller', CONTROLLER_SRC], ['css', ASK_CSS]]) {
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), name);
    assert.ok(!/createElement\(\s*['"]select['"]|<select/i.test(src), name);
    assert.ok(!/https?:\/\//.test(src), name);
    assert.ok(!/\p{So}|\p{Extended_Pictographic}/u.test(src), name);
  }
  // Still true for the two whole files
  assert.ok(!/\.innerHTML\s*=/.test(VIEW_SRC));
  assert.ok(!/\.innerHTML\s*=/.test(CARDS_SRC));
  // Text reaches the page through textContent only (the shared el() helper)
  assert.ok(!/\.insertAdjacent/.test(CONTROLLER_SRC));
});
