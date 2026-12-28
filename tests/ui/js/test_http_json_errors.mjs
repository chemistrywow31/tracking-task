// Unit & behavioral tests for safe non-JSON / non-2xx HTTP response parsing and error formatting across
// http-json.js, shared-command-defs.js, office-dialogue.js, office-view.js / office-panels.js, app.js, and rpg-view.js.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildHttpError,
  buildInvalidJsonError,
  formatHttpError,
  readJsonResponse,
  tryReadJsonResponse,
} from '../../../src/tt/ui/static/http-json.js';
import { formatAskErrorDetail } from '../../../src/tt/ui/static/rpg/shared-command-defs.js';
import { createOfficeDialogue } from '../../../src/tt/ui/static/office/office-dialogue.js';
import { createOfficePanels } from '../../../src/tt/ui/static/office/office-panels.js';
import { createFakeDocument, findAll, hasClass } from './rpg_test_dom.mjs';

const STATIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../src/tt/ui/static');

function makeResp({ ok, status, text, headers = {} }) {
  return {
    ok,
    status,
    headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function withDomMutations(doc) {
  const origCreate = doc.createElement;
  doc.createElement = (tag) => {
    const node = origCreate(tag);
    node.prepend = (...items) => {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (!item) continue;
        item.parentNode = node;
        node.children.unshift(item);
      }
    };
    node.replaceWith = (next) => {
      const parent = node.parentNode;
      if (!parent) return;
      const idx = parent.children.indexOf(node);
      if (idx >= 0) {
        parent.children[idx] = next;
        if (next) next.parentNode = parent;
        node.parentNode = null;
      }
    };
    node.after = (next) => {
      const parent = node.parentNode;
      if (!parent || !next) return;
      const idx = parent.children.indexOf(node);
      if (idx >= 0) {
        parent.children.splice(idx + 1, 0, next);
        next.parentNode = parent;
      }
    };
    node.remove = () => {
      const parent = node.parentNode;
      if (!parent) return;
      const idx = parent.children.indexOf(node);
      if (idx >= 0) parent.children.splice(idx, 1);
      node.parentNode = null;
    };
    return node;
  };
  return doc;
}

// Instantiate the real api() and apiTasks() functions directly from app.js against injected fetch/document.
function buildRealAppApi({ fetchImpl, csrf = 'csrf-app' }) {
  const appSrc = readFileSync(resolve(STATIC_DIR, 'app.js'), 'utf8');
  const start = appSrc.indexOf('async function api(path,body){');
  const end = appSrc.indexOf('const url=id=>', start);
  assert.ok(start > 0 && end > start, 'locate api() and apiTasks() in app.js');
  const block = appSrc.slice(start, end);
  const factory = new Function(
    'fetch', 'document', 'readJsonResponse', 'buildHttpError', 'buildInvalidJsonError',
    `${block}\nreturn { api, apiTasks };`,
  );
  return factory(
    fetchImpl,
    { querySelector: () => ({ content: csrf }) },
    readJsonResponse,
    buildHttpError,
    buildInvalidJsonError,
  );
}

test('readJsonResponse & tryReadJsonResponse: handle 501 HTML, 502 empty, 403 text, 200 HTML, and valid JSON without SyntaxError', async () => {
  const html501 = await readJsonResponse(makeResp({
    ok: false,
    status: 501,
    text: '<!DOCTYPE html><html><body><h1>501 Not Implemented</h1></body></html>',
  }));
  assert.deepEqual(html501, {
    ok: false,
    status: 501,
    data: null,
    text: '<!DOCTYPE html><html><body><h1>501 Not Implemented</h1></body></html>',
    invalidJson: true,
  });

  const empty502 = await readJsonResponse(makeResp({ ok: false, status: 502, text: '' }));
  assert.equal(empty502.ok, false);
  assert.equal(empty502.status, 502);
  assert.equal(empty502.data, null);
  assert.equal(empty502.invalidJson, true);

  const plain403 = await readJsonResponse(makeResp({ ok: false, status: 403, text: 'Forbidden' }));
  assert.equal(plain403.status, 403);
  assert.equal(plain403.invalidJson, true);

  const html200 = await readJsonResponse(makeResp({ ok: true, status: 200, text: '<html>Login required</html>' }));
  assert.equal(html200.ok, true);
  assert.equal(html200.status, 200);
  assert.equal(html200.invalidJson, true);
  assert.equal(await tryReadJsonResponse(makeResp({ ok: true, status: 200, text: '<html>Login</html>' })), null);

  const okJson = await readJsonResponse(makeResp({ ok: true, status: 200, text: '{"tasks":[]}' }));
  assert.equal(okJson.ok, true);
  assert.equal(okJson.invalidJson, false);
  assert.deepEqual(okJson.data, { tasks: [] });
  assert.deepEqual(await tryReadJsonResponse(makeResp({ ok: true, status: 200, text: '{"ok":true}' })), { ok: true });

  // Minimal mock implementing only .json() remains compatible.
  const jsonOnly = await readJsonResponse({ ok: true, status: 200, json: async () => ({ rev: 'r1' }) });
  assert.equal(jsonOnly.invalidJson, false);
  assert.deepEqual(jsonOnly.data, { rev: 'r1' });
});

test('formatHttpError / buildHttpError / buildInvalidJsonError: preserve server messages and expose HTTP status on non-JSON or blank-message errors', () => {
  const err501Write = buildHttpError(null, 501, '操作未儲存');
  assert.equal(err501Write.message, '操作未儲存（HTTP 501）');
  assert.equal(err501Write.status, 501);

  const err502Read = buildHttpError(null, 502, '載入失敗');
  assert.equal(err502Read.message, '載入失敗（HTTP 502）');
  assert.equal(err502Read.status, 502);

  // JSON without a message field (or empty message) must NOT erase the formatted fallback + status
  const errNoMsg = buildHttpError({ error: 'Bad Gateway', message: '' }, 502, '操作未儲存');
  assert.equal(errNoMsg.message, '操作未儲存（HTTP 502）');
  assert.equal(errNoMsg.status, 502);
  assert.equal(errNoMsg.error, 'Bad Gateway');

  // Standard tt JSON error preserves message, code, detail, and status
  const errCsrf = buildHttpError({ code: 'csrf', message: '頁面憑證已過期，請重新整理頁面後再送出' }, 403, '操作未儲存');
  assert.equal(errCsrf.message, '頁面憑證已過期，請重新整理頁面後再送出');
  assert.equal(errCsrf.code, 'csrf');
  assert.equal(errCsrf.status, 403);

  // HTTP 200 non-JSON HTML error
  const err200Html = buildInvalidJsonError(200);
  assert.equal(err200Html.message, '伺服器回傳格式異常（HTTP 200）');
  assert.equal(err200Html.code, 'invalid_json');
  assert.equal(err200Html.status, 200);

  // Zero/unknown status omits the HTTP tag
  assert.equal(formatHttpError(null, 0, '操作未儲存'), '操作未儲存');
});

test('formatAskErrorDetail: includes HTTP status inside fallback when body.message is missing and preserves standard JSON messages', () => {
  assert.equal(
    formatAskErrorDetail({}, '回覆送出失敗，請再試一次', 501),
    '回覆送出失敗（HTTP 501），請再試一次',
  );
  assert.equal(
    formatAskErrorDetail(null, '回覆送出失敗，請再試一次', 502),
    '回覆送出失敗（HTTP 502），請再試一次',
  );
  assert.equal(
    formatAskErrorDetail({ error: 'Forbidden' }, '回覆送出失敗，請再試一次', 403),
    '回覆送出失敗（HTTP 403），請再試一次',
  );
  assert.equal(
    formatAskErrorDetail({}, '回覆送出失敗，請再試一次'),
    '回覆送出失敗，請再試一次',
  );
  assert.equal(
    formatAskErrorDetail({ detail: 'upstream_timeout' }, '回覆送出失敗，請再試一次', 504),
    '回覆送出失敗（HTTP 504），請再試一次（upstream_timeout）',
  );
  assert.equal(
    formatAskErrorDetail({ code: 'csrf', message: '頁面憑證已過期，請重新整理頁面後再送出' }, '回覆送出失敗，請再試一次', 403),
    '頁面憑證已過期，請重新整理頁面後再送出',
  );
});

test('app.js real api() and apiTasks() handle 501 HTML, 502 empty, 200 HTML, CSRF JSON, and 304 cache reuse cleanly', async () => {
  const queue = [];
  const { api, apiTasks } = buildRealAppApi({
    fetchImpl: async () => queue.shift()(),
  });

  // POST write with 501 HTML
  queue.push(() => makeResp({ ok: false, status: 501, text: '<!DOCTYPE html><h1>501</h1>' }));
  await assert.rejects(
    () => api('/api/drafts', { project: 'demo', title: 'x' }),
    (err) => err.message === '操作未儲存（HTTP 501）' && err.status === 501,
  );

  // GET read with 502 empty body
  queue.push(() => makeResp({ ok: false, status: 502, text: '' }));
  await assert.rejects(
    () => api('/api/sense'),
    (err) => err.message === '載入失敗（HTTP 502）' && err.status === 502,
  );

  // GET read with 200 HTML login page
  queue.push(() => makeResp({ ok: true, status: 200, text: '<!DOCTYPE html><title>SSO</title>' }));
  await assert.rejects(
    () => api('/api/sense'),
    (err) => err.message === '伺服器回傳格式異常（HTTP 200）' && err.code === 'invalid_json',
  );

  // POST write with standard 403 CSRF JSON
  queue.push(() => makeResp({
    ok: false,
    status: 403,
    text: JSON.stringify({ code: 'csrf', message: '頁面憑證已過期，請重新整理頁面後再送出' }),
  }));
  await assert.rejects(
    () => api('/api/drafts', { project: 'demo', title: 'x' }),
    (err) => err.message === '頁面憑證已過期，請重新整理頁面後再送出' && err.code === 'csrf' && err.status === 403,
  );

  // apiTasks(): 200 valid JSON caches ETag -> 502 HTML fails cleanly without poisoning cache -> 200 HTML fails -> 304 still reuses valid cache
  queue.push(() => makeResp({ ok: true, status: 200, text: JSON.stringify({ tasks: [{ id: 't1' }] }), headers: { etag: '"e1"' } }));
  const first = await apiTasks();
  assert.deepEqual(first, { tasks: [{ id: 't1' }] });

  queue.push(() => makeResp({ ok: false, status: 502, text: '<html>502 Bad Gateway</html>' }));
  await assert.rejects(() => apiTasks(), (err) => err.message === '載入失敗（HTTP 502）' && err.status === 502);

  queue.push(() => makeResp({ ok: true, status: 200, text: '<html>SSO</html>' }));
  await assert.rejects(() => apiTasks(), (err) => err.message === '伺服器回傳格式異常（HTTP 200）' && err.code === 'invalid_json');

  queue.push(() => makeResp({ ok: false, status: 304, text: '' }));
  const cached = await apiTasks();
  assert.deepEqual(cached, { tasks: [{ id: 't1' }] });
});

test('office-dialogue real submitAskAnswerRequest handles 501 HTML, 502 empty, 403 text, 200 HTML, CSRF JSON, and network failure', async () => {
  let nextFetch = async () => makeResp({ ok: true, status: 200, text: '{"ok":true}' });
  let pendingFetch = Promise.resolve();
  const { doc, container: root } = createFakeDocument();
  withDomMutations(doc);
  doc.querySelector = () => ({ content: 'csrf-1' });
  const approvalList = doc.createElement('div');
  const approvalFilters = doc.createElement('div');
  const approvalCount = doc.createElement('span');
  const approvalNote = doc.createElement('p');
  root.append(approvalList, approvalFilters, approvalCount, approvalNote);
  root.querySelectorAll = (sel) => (sel === '.of-ask-card' ? findAll(root, hasClass('of-ask-card')) : []);
  const bossHudEl = {
    hidden: false,
    querySelector: (sel) => {
      if (sel === '[data-role="approval-list"]') return approvalList;
      if (sel === '[data-role="approval-filters"]') return approvalFilters;
      if (sel === '[data-role="approval-count"]') return approvalCount;
      if (sel === '[data-role="approval-note"]') return approvalNote;
      return null;
    },
  };
  const dialogue = createOfficeDialogue({
    state: {
      handlers: {},
      disposed: false,
      tasks: [],
      projects: [],
      bossHudOpen: true,
      drawerRoomId: null,
      approvalFeedUnsub: null,
      bossHudEl,
      roomDrawerEl: null,
      selectedAgentId: null,
      dialogOpen: false,
      pendingTalk: null,
      talkDrafts: new Map(),
      roomCardEl: null,
    },
    doc,
    win: {
      fetch: (...args) => {
        pendingFetch = Promise.resolve().then(() => nextFetch(...args));
        return pendingFetch;
      },
      setTimeout,
      clearTimeout,
    },
    deckFoldOpen: { decide: true },
    selectManager: { closeAll: () => {} },
    sim: { state: { demoMode: false, agents: [] }, setPendingAsks: () => {}, celebrateBossSuccess: () => {} },
    camera: {},
    audio: { unlock: () => {}, playSfx: () => {} },
    getCurrentOfficePack: () => ({}),
    readCsrfToken: () => 'csrf-1',
    submitBotTalkRequest: async () => ({}),
    root,
    stageWrap: { querySelector: () => null },
    showFloorToast: () => {},
    switchOfficeFloor: () => {},
    tickerBtn: null,
    commandStrip: null,
    demoBar: null,
    demoBadge: null,
    demoText: null,
    roomCard: { querySelector: () => null, dataset: {}, hidden: true },
    controlsHint: null,
    helpBtn: null,
    minimapBox: null,
    zoomLabel: null,
    followBtn: null,
    drawerEl: { querySelector: () => null, hidden: true },
    bossHudEl,
    botDialogueEl: { querySelector: () => null, hidden: true },
    syncOverlayVisibility: () => {},
    flyCameraToRoom: () => {},
    roomDisplayLabel: (x) => String(x || ''),
    updateTopHudStates: () => {},
    closeCustomizerPopover: () => {},
    closeSignPopover: () => {},
    closeTvPopover: () => {},
    openRoomDrawer: () => {},
    renderRoomDrawer: () => {},
    toggleBossHud: () => {},
    renderBossHud: () => {},
    openDivergenceMeter: () => {},
    closeDivergenceMeter: () => {},
  });
  dialogue.link();

  // Non-JSON 200 HTML on GET /api/office/blocked-asks must not throw or poison state
  nextFetch = async () => makeResp({ ok: true, status: 200, text: '<!DOCTYPE html><html>Login</html>' });
  await assert.doesNotReject(() => dialogue.api.fetchBlockedAsks({ refresh: true }));

  const cases = [
    ['501 HTML', async () => makeResp({ ok: false, status: 501, text: '<!DOCTYPE html><h1>501 Not Implemented</h1>' }), '回覆送出失敗（HTTP 501），請再試一次'],
    ['502 empty', async () => makeResp({ ok: false, status: 502, text: '' }), '回覆送出失敗（HTTP 502），請再試一次'],
    ['403 plain text', async () => makeResp({ ok: false, status: 403, text: 'Forbidden' }), '回覆送出失敗（HTTP 403），請再試一次'],
    ['200 HTML', async () => makeResp({ ok: true, status: 200, text: '<!DOCTYPE html><html>SSO Login</html>' }), '伺服器回傳格式異常（HTTP 200）'],
    ['403 CSRF JSON', async () => makeResp({ ok: false, status: 403, text: JSON.stringify({ code: 'csrf', message: '頁面憑證已過期，請重新整理頁面後再送出' }) }), '頁面憑證已過期，請重新整理頁面後再送出'],
    ['network error', async () => { throw new TypeError('Failed to fetch'); }, 'Failed to fetch'],
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const [label, responder, expectedMsg] = cases[i];
    nextFetch = responder;
    const ask = {
      kind: 'tt_task',
      ask_id: `tt_task:home-${i}`,
      task_id: `home-${i}`,
      project: 'home',
      title: '遠端審批測試',
      question: '是否繼續？',
      options: [],
      tech_details: [],
    };
    dialogue.api.acceptApprovals({ asks: [ask] });
    dialogue.api.renderApprovals();
    const card = findAll(approvalList, hasClass('of-ask-card'))[0];
    assert.ok(card, `${label}: ask card rendered`);
    const textarea = findAll(card, (n) => n.tagName === 'TEXTAREA')[0];
    const form = findAll(card, (n) => n.tagName === 'FORM')[0];
    textarea.value = 'ok';
    textarea.dispatch('input');
    form.dispatch('submit');
    await pendingFetch.catch(() => {});
    await flushMicrotasks();

    const sendBtn = findAll(approvalList, hasClass('of-ask-send'))[0];
    const errEl = findAll(approvalList, hasClass('of-ask-error'))[0];
    assert.equal(sendBtn?.disabled, false, `${label}: submit button re-enabled`);
    assert.equal(errEl?.hidden, false, `${label}: alert visible`);
    assert.equal(errEl?.textContent, expectedMsg, `${label}: visible alert matches`);
    assert.equal(String(errEl?.textContent || '').includes('Unexpected token'), false, `${label}: no raw SyntaxError`);
  }
});

test('office decisions query: query A success then query B 502/200 HTML preserves HTTP status error, avoids false unmounted-DB, and clears stale results', async () => {
  const viewSrc = readFileSync(resolve(STATIC_DIR, 'office/office-view.js'), 'utf8');
  const start = viewSrc.indexOf('  async function loadDecisionsPage(');
  const end = viewSrc.indexOf('  async function submitBotTalkRequest(', start);
  assert.ok(start > 0 && end > start, 'locate loadDecisionsPage and fetchDecisions in office-view.js');
  const decisionsSrc = viewSrc.slice(start, end);

  for (const mode of ['standalone_fetch', 'injected_app_api']) {
    const { doc, container: root } = createFakeDocument();
    withDomMutations(doc);
    const listWrap = doc.createElement('div');
    const summaryEl = doc.createElement('span');
    const digestEl = doc.createElement('span');
    const badgeEl = doc.createElement('span');
    root.append(listWrap, summaryEl, digestEl, badgeEl);
    const bossHudEl = {
      hidden: false,
      querySelector: (sel) => {
        if (sel === '[data-role="decisions-list"]') return listWrap;
        if (sel === '[data-role="decisions-summary"]') return summaryEl;
        if (sel === '[data-role="decisions-digest"]') return digestEl;
        if (sel === '[data-role="decisions-badge"]') return badgeEl;
        return null;
      },
    };
    const decisionsState = {
      loaded: false,
      loading: false,
      available: true,
      error: '',
      total: 0,
      totalAll: null,
      categories: [],
      scopes: [],
      decisions: [],
      q: '',
      category: '',
    };
    const panels = createOfficePanels({
      state: { handlers: {}, tasks: [], projects: [], prefs: {}, drawerRoomId: null, bossHudOpen: true, disposed: false },
      doc,
      win: { fetch: async () => makeResp({ ok: true, status: 200, text: '{}' }) },
      decisionsState,
      deckFoldOpen: {},
      selectManager: { closeAll: () => {} },
      sim: { state: { demoMode: false, agents: [], floorplan: { rooms: [], roomsById: {} } } },
      camera: {},
      audio: {},
      getCurrentOfficePack: () => ({}),
      fetchDecisions: async () => {},
      persistPrefs: () => {},
      showFloorToast: () => {},
      drawerEl: { querySelector: () => null, hidden: true },
      bossHudEl,
      syncOverlayVisibility: () => {},
      flyCameraToRoom: () => {},
      roomDisplayLabel: (x) => String(x || ''),
      updateTopHudStates: () => {},
      getActiveOfficePack: () => ({}),
      getHiddenEmptyProjects: () => [],
      syncHiddenEmptyProjects: () => {},
      openProjectScroll: () => {},
      closeBotDialogue: () => {},
      closeSignPopover: () => {},
      closeTvPopover: () => {},
      closeCustomizerPopover: () => {},
      closeDivergenceModal: () => {},
      approvals: () => [],
      renderApprovals: () => {},
      renderDeckAsks: () => {},
      renderDrawerAsks: () => {},
      buildTaskReplyControls: () => null,
      ensureBlockedAsksFresh: () => {},
      fetchBlockedAsks: async () => {},
      openBotDialogue: () => {},
      seatBossAtDesk: () => {},
      selectAgent: () => {},
      updateRoomCard: () => {},
    });
    panels.link();

    const queue = [];
    const { api } = buildRealAppApi({ fetchImpl: async () => queue.shift()() });
    const handlers = mode === 'injected_app_api'
      ? {
        onLoadDecisions: ({ q = '', category = '', status = 'active', limit = 100 }) => {
          const p = new URLSearchParams({ status, limit: String(limit) });
          if (q) p.set('q', q);
          if (category) p.set('category', category);
          return api(`/api/office/decisions?${p.toString()}`);
        },
      }
      : {};
    const runner = new Function(
      'handlers', 'win', 'decisionsState', 'state', 'bossHudOpen',
      'readJsonResponse', 'buildHttpError', 'buildInvalidJsonError',
      'updateBossDecisionResults', 'renderRoomDrawer',
      `let decisionsReqSeq = 0;\n${decisionsSrc}\nreturn { fetchDecisions };`,
    )(
      handlers,
      { fetch: async () => queue.shift()() },
      decisionsState,
      { drawerRoomId: null },
      true,
      readJsonResponse,
      buildHttpError,
      buildInvalidJsonError,
      panels.api.updateBossDecisionResults,
      () => {},
    );

    // Query A succeeds: 1 decision card rendered
    queue.push(() => makeResp({
      ok: true,
      status: 200,
      text: JSON.stringify({
        available: true,
        total: 1,
        categories: ['arch'],
        scopes: ['global'],
        decisions: [{ id: 'dec-1', policy_code: 'D01', category: 'arch', scope: 'global', topic: 'SQLite First' }],
      }),
    }));
    await runner.fetchDecisions({ q: 'sqlite' });
    assert.equal(decisionsState.error, '', `${mode}: query A has no error`);
    assert.equal(findAll(listWrap, hasClass('of-dec-card')).length, 1, `${mode}: query A renders card`);

    // Switch to Query B -> 502 HTML: must show HTTP 502 error, NOT unmounted-DB, and clear Query A's card
    queue.push(() => makeResp({ ok: false, status: 502, text: '<!DOCTYPE html><h1>502 Bad Gateway</h1>' }));
    await runner.fetchDecisions({ q: 'proxy' });
    assert.equal(decisionsState.available, true, `${mode}: 502 must not flip available=false`);
    assert.match(decisionsState.error, /HTTP 502/, `${mode}: error preserves HTTP 502`);
    assert.equal(findAll(listWrap, hasClass('of-dec-card')).length, 0, `${mode}: stale query A card cleared`);
    assert.ok(!listWrap.textContent.includes('尚未掛載決策資料庫'), `${mode}: no false unmounted-DB message`);
    assert.match(summaryEl.textContent, /HTTP 502/, `${mode}: summary shows HTTP 502`);
    assert.equal(digestEl.textContent, '決策記憶讀取失敗', `${mode}: digest shows read failure`);

    // Switch to Query C -> 200 HTML: must show HTTP 200 invalid-json error, NOT unmounted-DB, and no stale cards
    queue.push(() => makeResp({ ok: true, status: 200, text: '<!DOCTYPE html><html>SSO Login</html>' }));
    await runner.fetchDecisions({ q: 'sso' });
    assert.equal(decisionsState.available, true, `${mode}: 200 HTML must not flip available=false`);
    assert.equal(decisionsState.error, '伺服器回傳格式異常（HTTP 200）', `${mode}: 200 HTML message matches`);
    assert.equal(findAll(listWrap, hasClass('of-dec-card')).length, 0, `${mode}: no stale cards on 200 HTML`);
    assert.ok(!listWrap.textContent.includes('尚未掛載決策資料庫'), `${mode}: no false unmounted-DB on 200 HTML`);

    // Switch to Query D -> valid JSON available=false: clears error and accurately shows unmounted-DB
    queue.push(() => makeResp({ ok: true, status: 200, text: JSON.stringify({ available: false, total: 0, decisions: [] }) }));
    await runner.fetchDecisions({ q: '' });
    assert.equal(decisionsState.error, '', `${mode}: valid JSON clears error`);
    assert.equal(decisionsState.available, false, `${mode}: valid available=false honored`);
    assert.ok(listWrap.textContent.includes('尚未掛載決策資料庫'), `${mode}: unmounted-DB shown only when valid JSON reports it`);
  }
});

test('rpg-view standalone fetch fallback: preserves ok=false and real HTTP status even when JSON body collides, and handles 501/200 HTML', async () => {
  const queue = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/walkmask.json') || String(url).includes('/manifest.json')) {
      return makeResp({ ok: false, status: 404, text: '' });
    }
    return queue.length ? queue.shift()() : makeResp({ ok: true, status: 200, text: '{"ok":true}' });
  };
  try {
    const { doc } = createFakeDocument();
    const rpgSrc = readFileSync(resolve(STATIC_DIR, 'rpg/rpg-view.js'), 'utf8');
    const start = rpgSrc.indexOf('  async function callApi(path, body = undefined) {');
    const end = rpgSrc.indexOf('  // A sleep that unmount() cuts short', start);
    assert.ok(start > 0 && end > start, 'locate callApi in rpg-view.js');
    const callApi = new Function(
      'api', 'doc',
      `${rpgSrc.slice(start, end)}\nreturn callApi;`,
    )(null, doc);

    // Colliding JSON keys { ok: true, status: 200, message: '' } on HTTP 500 must NOT overwrite ok=false / status=500
    queue.push(() => makeResp({ ok: false, status: 500, text: JSON.stringify({ ok: true, status: 200, message: '', extra: 'kept' }) }));
    const res500 = await callApi('/api/rpg/player', { name: 'Hero' });
    assert.equal(res500.ok, false);
    assert.equal(res500.status, 500);
    assert.equal(res500.message, '操作未儲存（HTTP 500）');
    assert.equal(res500.extra, 'kept');

    // 501 HTML write
    queue.push(() => makeResp({ ok: false, status: 501, text: '<!DOCTYPE html><h1>501</h1>' }));
    const res501 = await callApi('/api/rpg/player', { name: 'Hero' });
    assert.equal(res501.ok, false);
    assert.equal(res501.status, 501);
    assert.equal(res501.message, '操作未儲存（HTTP 501）');

    // 200 HTML login page
    queue.push(() => makeResp({ ok: true, status: 200, text: '<!DOCTYPE html><html>Login</html>' }));
    const res200Html = await callApi('/api/rpg/state');
    assert.equal(res200Html.ok, false);
    assert.equal(res200Html.status, 200);
    assert.equal(res200Html.code, 'invalid_json');
    assert.equal(res200Html.message, '伺服器回傳格式異常（HTTP 200）');
  } finally {
    globalThis.fetch = origFetch;
  }
});
